/**
 * P0-2: Route-Level Kernel Run Page (v11 Focus Cabin & Teacher Grading Desk)
 *
 * - Passes `initialView={state.data.initialView}` directly to workspace (single roundtrip!)
 * - Memoizes `publicItemMap` via `useMemo`
 * - Enters `useStudentWorkspace()` on standalone student `/s/runs/:runId` and `/p/learn/runs/:runId` routes
 */
import { KERNEL_ID_PATTERN, type RunId } from '@learning-kernel/core';
import { OwnClassKernelClient, type RunBootstrapData, type ToolPlacementConfig } from '@ownclass/web-sdk';
import type { TeacherAttemptDetailData } from '@tutor/contract';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { PageShellContainer } from '@/components/patterns/PageShellContainer';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import { useStudentWorkspace } from '@/features/student/student-workspace-layout';
import { KernelAttemptReviewPanel } from './KernelAttemptReviewPanel.js';
import { KernelAttemptWorkspace } from './KernelAttemptWorkspace.js';
import { KernelTeacherGradingWorkspace } from './KernelTeacherGradingWorkspace.js';
import { purgeBrowserOfflineTombstone } from './indexeddb-offline-adapter.js';

type BootstrapState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready'; readonly data: RunBootstrapData };

function isValidRunId(raw: string | undefined): raw is RunId {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 128 && KERNEL_ID_PATTERN.test(raw);
}

export interface KernelRunPageProps {
  readonly portal: 'student' | 'teacher';
  readonly baseUrl?: string | undefined;
  readonly toolPlacement?: ToolPlacementConfig | undefined;
  readonly runIdOverride?: string | undefined;
  readonly attemptMeta?: TeacherAttemptDetailData | null | undefined;
  readonly onCommandComplete?: (() => void) | undefined;
  readonly readOnly?: boolean | undefined;
  readonly reviewAttemptId?: string | undefined;
  readonly headerTitle?: string | undefined;
  readonly headerSubtitle?: ReactNode | undefined;
  readonly backHref?: string | undefined;
  readonly backLabel?: string | undefined;
  readonly pendingQueueHref?: string | undefined;
  readonly hasFixedBottomBar?: boolean | undefined;
}

export function KernelRunPage({
  portal,
  baseUrl = '',
  toolPlacement,
  runIdOverride,
  attemptMeta,
  onCommandComplete,
  readOnly,
  reviewAttemptId,
  headerTitle,
  headerSubtitle,
  backHref,
  backLabel,
  pendingQueueHref,
  hasFixedBottomBar,
}: KernelRunPageProps) {
  const { runId: routeRunId } = useParams<{ runId: string }>();
  const runtime = useOptionalPortalRuntime();
  const rawRunId = runIdOverride ?? routeRunId;
  const [state, setState] = useState<BootstrapState>({ kind: 'loading' });

  const resolvedBackHref =
    backHref ??
    (portal === 'teacher'
      ? (runtime?.routes.management('data') ?? '/t/data')
      : (runtime?.routes.learning('home') ?? '/s/home'));
  const resolvedPendingQueueHref =
    pendingQueueHref ??
    (portal === 'teacher' ? runtime?.routes.management('data/pending') : undefined);

  const client = useMemo(
    () =>
      new OwnClassKernelClient({
        baseUrl,
        headers: { 'x-portal': portal },
        onTombstone: purgeBrowserOfflineTombstone,
      }),
    [baseUrl, portal]
  );

  useEffect(() => {
    if (!isValidRunId(rawRunId)) {
      setState({ kind: 'error', message: '无效的练习标识格式。' });
      return;
    }
    const ac = new AbortController();
    setState({ kind: 'loading' });
    void (async () => {
      try {
        const res = await client.getBootstrap(rawRunId, ac.signal);
        if (ac.signal.aborted) return;
        if (res.ok) {
          setState({ kind: 'ready', data: res.value });
        } else {
          setState({ kind: 'error', message: res.error.message });
        }
      } catch (err) {
        if (ac.signal.aborted) return;
        setState({
          kind: 'error',
          message: err instanceof Error ? err.message : '加载练习内容失败。',
        });
      }
    })();
    return () => ac.abort();
  }, [client, rawRunId]);

  const publicItemMap = useMemo(
    () =>
      state.kind === 'ready'
        ? new Map(state.data.publicItems.map((item) => [`${item.itemId}@${item.version}`, item]))
        : new Map<string, RunBootstrapData['publicItems'][number]>(),
    [state]
  );

  switch (state.kind) {
    case 'loading':
      return portal === 'teacher' ? (
        <PageShellContainer width="wide" className="gap-4">
          <div role="status" className="space-y-4">
            <p className="text-sm text-muted-foreground">正在打开批改工作台…</p>
            <Skeleton className="h-24 w-full rounded-xl" />
            <Skeleton className="h-52 w-full rounded-xl" />
          </div>
        </PageShellContainer>
      ) : (
        <div className="mx-auto max-w-[880px] space-y-4 py-8" role="status">
          <p className="text-sm text-muted-foreground">正在打开练习内容…</p>
          <Skeleton className="h-36 w-full rounded-xl" />
          <Skeleton className="h-44 w-full rounded-xl" />
        </div>
      );
    case 'error':
      return portal === 'teacher' ? (
        <PageShellContainer width="wide" className="gap-4">
          <div className="space-y-3 rounded-xl border border-[var(--status-danger-border)] bg-card p-6 text-sm shadow-[var(--card-shadow)]">
            <p role="alert" className="font-medium text-destructive">
              加载失败：{state.message}
            </p>
            <Button asChild variant="outline" size="sm">
              <Link to={resolvedBackHref}>{backLabel ?? '返回数据页'}</Link>
            </Button>
          </div>
        </PageShellContainer>
      ) : (
        <div className="mx-auto max-w-[680px] space-y-3 rounded-xl border border-[var(--status-danger-border)] bg-card p-6 text-sm shadow-[var(--card-shadow)]">
          <p role="alert" className="font-medium text-destructive">
            加载失败：{state.message}
          </p>
          <Button asChild variant="outline" size="sm">
            <Link to={resolvedBackHref}>{backLabel ?? '返回首页'}</Link>
          </Button>
        </div>
      );
    case 'ready': {
      if (portal === 'teacher') {
        return (
          <KernelTeacherGradingWorkspace
            runId={state.data.runId}
            spec={state.data.spec}
            publicItems={publicItemMap}
            client={client}
            initialView={state.data.initialView}
            teacherReview={state.data.teacherReview}
            onCommandComplete={onCommandComplete}
            attemptMeta={attemptMeta}
            backHref={resolvedBackHref}
            backLabel={backLabel}
            pendingQueueHref={resolvedPendingQueueHref}
          />
        );
      }
      return (
        <div className={hasFixedBottomBar ? 'pb-24' : 'pb-10'}>
          <KernelAttemptWorkspace
            runId={state.data.runId}
            namespaceId={state.data.namespaceId}
            principalId={state.data.principalId}
            learnerOpaqueId={state.data.learnerOpaqueId}
            originErasureSeq={state.data.originErasureSeq}
            spec={state.data.spec}
            publicItems={publicItemMap}
            client={client}
            initialView={state.data.initialView}
            toolPlacement={toolPlacement}
            releasedOrderingReferences={state.data.orderingReferences}
            releasedReviews={state.data.historicalReview}
            onCommandComplete={onCommandComplete}
            readOnly={readOnly}
            headerTitle={headerTitle}
            headerSubtitle={headerSubtitle}
            backHref={resolvedBackHref}
            backLabel={backLabel}
          />
          {readOnly && reviewAttemptId ? (
            <div className="mx-auto mt-6 max-w-[880px]">
              <KernelAttemptReviewPanel
                attemptId={reviewAttemptId}
                ownerKey={`${state.data.namespaceId}:${state.data.principalId}`}
                released={state.data.initialView.summary !== undefined}
                baseUrl={baseUrl}
              />
            </div>
          ) : null}
        </div>
      );
    }
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export function StudentKernelRunPage() {
  useStudentWorkspace();
  return <KernelRunPage portal="student" />;
}

export function TeacherKernelRunPage() {
  return <KernelRunPage portal="teacher" />;
}
