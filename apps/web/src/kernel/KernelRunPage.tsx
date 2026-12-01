/**
 * P0-2: Route-Level Kernel Run Page (v11 Focus Cabin)
 *
 * - Passes `initialView={state.data.initialView}` directly to workspace (single roundtrip!)
 * - Memoizes `publicItemMap` via `useMemo`
 * - Enters `useStudentWorkspace()` on standalone student `/s/runs/:runId` route
 */
import { KERNEL_ID_PATTERN, type RunId } from '@learning-kernel/core';
import { OwnClassKernelClient, type RunBootstrapData, type ToolPlacementConfig } from '@ownclass/web-sdk';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useStudentWorkspace } from '@/features/student/student-workspace-layout';
import { KernelAttemptReviewPanel } from './KernelAttemptReviewPanel.js';
import { KernelAttemptWorkspace } from './KernelAttemptWorkspace.js';
import { KernelTeacherGradingWorkspace } from './KernelTeacherGradingWorkspace.js';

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
  readonly onCommandComplete?: (() => void) | undefined;
  readonly readOnly?: boolean | undefined;
  readonly reviewAttemptId?: string | undefined;
  readonly headerTitle?: string | undefined;
  readonly headerSubtitle?: ReactNode | undefined;
  readonly backHref?: string | undefined;
  readonly backLabel?: string | undefined;
  readonly hasFixedBottomBar?: boolean | undefined;
}

export function KernelRunPage({
  portal,
  baseUrl = '',
  toolPlacement,
  runIdOverride,
  onCommandComplete,
  readOnly,
  reviewAttemptId,
  headerTitle,
  headerSubtitle,
  backHref,
  backLabel,
  hasFixedBottomBar,
}: KernelRunPageProps) {
  const { runId: routeRunId } = useParams<{ runId: string }>();
  const rawRunId = runIdOverride ?? routeRunId;
  const [state, setState] = useState<BootstrapState>({ kind: 'loading' });

  const client = useMemo(
    () =>
      new OwnClassKernelClient({
        baseUrl,
        headers: { 'x-portal': portal },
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
      const res = await client.getBootstrap(rawRunId, ac.signal);
      if (ac.signal.aborted) return;
      if (res.ok) {
        setState({ kind: 'ready', data: res.value });
      } else {
        setState({ kind: 'error', message: res.error.message });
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
      return (
        <div className="mx-auto max-w-[880px] space-y-4 py-8" role="status">
          <p className="text-sm text-muted-foreground">正在打开练习内容…</p>
          <Skeleton className="h-36 w-full rounded-xl" />
          <Skeleton className="h-44 w-full rounded-xl" />
        </div>
      );
    case 'error':
      return (
        <div className="mx-auto max-w-[680px] space-y-3 rounded-xl border border-[var(--status-danger-border)] bg-card p-6 text-sm shadow-[var(--card-shadow)]">
          <p role="alert" className="font-medium text-destructive">
            加载失败：{state.message}
          </p>
          {portal === 'student' ? (
            <Button asChild variant="outline" size="sm">
              <Link to={backHref ?? '/s/home'}>{backLabel ?? '返回首页'}</Link>
            </Button>
          ) : null}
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
          />
        );
      }
      return (
        <div className={hasFixedBottomBar ? 'pb-24' : 'pb-10'}>
          <KernelAttemptWorkspace
            runId={state.data.runId}
            namespaceId={state.data.namespaceId}
            principalId={state.data.principalId}
            spec={state.data.spec}
            publicItems={publicItemMap}
            client={client}
            initialView={state.data.initialView}
            toolPlacement={toolPlacement}
            onCommandComplete={onCommandComplete}
            readOnly={readOnly}
            headerTitle={headerTitle}
            headerSubtitle={headerSubtitle}
            backHref={backHref}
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
