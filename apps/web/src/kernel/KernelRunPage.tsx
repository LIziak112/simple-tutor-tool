/**
 * Route-Level Kernel Run Page (Focus Cabin, Unified Result Summary & Teacher Grading Desk)
 * - 受保护手写祖先容器：严禁引入任何位移缩放滤镜或布局隔离类。
 */
import { KERNEL_ID_PATTERN, type ProjectedView, type RunId } from '@learning-kernel/core';
import {
  OwnClassKernelClient,
  type PublicRunSpec,
  type RunBootstrapData,
  type ToolPlacementConfig,
} from '@ownclass/web-sdk';
import type { TeacherAttemptDetailData } from '@tutor/contract';
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { z } from 'zod';
import { AttemptStickyActionBar } from '@/components/patterns/AttemptStickyActionBar';
import { PageShellContainer } from '@/components/patterns/PageShellContainer';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import { useStudentWorkspace } from '@/features/student/student-workspace-layout';
import type { AttemptSubmitTrigger } from './attempt-session-adapter.js';
import {
  type AttemptResultFilterKey,
  KernelAttemptResultSummary,
  useAttemptReviewSupplementalData,
} from './KernelAttemptResultSummary.js';
import { KernelAttemptReviewPanel } from './KernelAttemptReviewPanel.js';
import type { HistoricalDeadlineInfo } from './KernelAttemptTimerPill.js';
import { KernelAttemptWorkspace, type KernelWorkspaceDraftBridge } from './KernelAttemptWorkspace.js';
import { KernelLessonOutlineFrame } from './KernelLessonOutlineFrame.js';
import { KernelTeacherGradingWorkspace } from './KernelTeacherGradingWorkspace.js';
import { purgeBrowserOfflineTombstone } from './indexeddb-offline-adapter.js';

export function isProjectedViewPayload(raw: unknown): raw is ProjectedView {
  if (typeof raw !== 'object' || raw === null) return false;
  const runId = Reflect.get(raw, 'runId');
  return (
    typeof runId === 'string' &&
    KERNEL_ID_PATTERN.test(runId) &&
    typeof Reflect.get(raw, 'runCompleted') === 'boolean' &&
    typeof Reflect.get(raw, 'deadlinePassed') === 'boolean' &&
    typeof Reflect.get(raw, 'policyRevision') === 'number' &&
    typeof Reflect.get(raw, 'deadlineRevision') === 'number'
  );
}

export const projectedViewPayloadSchema = z.custom<ProjectedView>(isProjectedViewPayload);

const historicalDeadlineSchema = z.object({
  at: z.string(),
  graceSeconds: z.number().optional(),
});

function extractHistoricalDeadline(data: RunBootstrapData): HistoricalDeadlineInfo | undefined {
  const raw: unknown = Reflect.get(data, 'historicalDeadline');
  const parsed = historicalDeadlineSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

type BootstrapState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready'; readonly data: RunBootstrapData };

function isValidRunId(raw: string | undefined): raw is RunId {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 128 && KERNEL_ID_PATTERN.test(raw);
}

export interface KernelWorkspaceFrameContext {
  readonly runId: RunId;
  readonly spec: PublicRunSpec;
  readonly publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>;
  readonly children: ReactNode;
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
  readonly latestServerView?: ProjectedView | undefined;
  readonly onDraftBridgeChange?: ((bridge: KernelWorkspaceDraftBridge | null) => void) | undefined;
  readonly headerTitle?: string | undefined;
  readonly headerSubtitle?: ReactNode | undefined;
  readonly backHref?: string | undefined;
  readonly backLabel?: string | undefined;
  readonly pendingQueueHref?: string | undefined;
  readonly hasFixedBottomBar?: boolean | undefined;
  readonly onSubmitAttempt?: (() => Promise<void>) | undefined;
  readonly onHostRequestSubmit?: ((trigger: AttemptSubmitTrigger) => Promise<boolean>) | undefined;
  readonly hostSubmitting?: boolean | undefined;
  readonly onRedoAttempt?: (() => void) | undefined;
  readonly isLesson?: boolean | undefined;
  readonly wrapWorkspace?: ((ctx: KernelWorkspaceFrameContext) => ReactNode) | undefined;
  readonly resultSummarySlot?: ReactNode | undefined;
  readonly extraBottomActions?: ReactNode | undefined;
  readonly bottomNoticesSlot?: ReactNode | undefined;
  readonly feedbackMode?: 'per_question' | 'after_attempt' | undefined;
  readonly startedAt?: string | undefined;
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
  latestServerView,
  onDraftBridgeChange,
  headerTitle,
  headerSubtitle,
  backHref,
  backLabel,
  pendingQueueHref,
  hasFixedBottomBar,
  onSubmitAttempt,
  onHostRequestSubmit,
  hostSubmitting,
  onRedoAttempt,
  isLesson,
  wrapWorkspace,
  resultSummarySlot,
  extraBottomActions,
  bottomNoticesSlot,
  feedbackMode,
  startedAt,
}: KernelRunPageProps) {
  const { runId: routeRunId } = useParams<{ runId: string }>();
  const runtime = useOptionalPortalRuntime();
  const rawRunId = runIdOverride ?? routeRunId;
  const [state, setState] = useState<BootstrapState>({ kind: 'loading' });
  const [activeView, setActiveView] = useState<ProjectedView | null>(null);
  const [resultFilterKey, setResultFilterKey] = useState<AttemptResultFilterKey>('all');
  const prevReadOnlyRef = useRef(Boolean(readOnly));
  const onDraftBridgeChangeRef = useRef(onDraftBridgeChange);
  onDraftBridgeChangeRef.current = onDraftBridgeChange;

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
    [baseUrl, portal],
  );

  useEffect(() => {
    setResultFilterKey('all');
  }, [rawRunId, reviewAttemptId]);

  useEffect(() => {
    setActiveView(null);
    prevReadOnlyRef.current = Boolean(readOnly);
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

  useLayoutEffect(() => {
    if (portal !== 'student' || state.kind !== 'ready') {
      onDraftBridgeChangeRef.current?.(null);
    }
  }, [portal, state.kind]);

  useLayoutEffect(() => () => {
    onDraftBridgeChangeRef.current?.(null);
  }, []);

  useEffect(() => {
    const nextReadOnly = Boolean(readOnly);
    const transitionedToReadOnly = !prevReadOnlyRef.current && nextReadOnly;
    prevReadOnlyRef.current = nextReadOnly;
    if (!transitionedToReadOnly || portal !== 'student' || state.kind !== 'ready' || !isValidRunId(rawRunId)) {
      return;
    }
    const ac = new AbortController();
    void (async () => {
      try {
        const res = await client.getBootstrap(rawRunId, ac.signal);
        if (ac.signal.aborted || !res.ok) return;
        setState((cur) =>
          cur.kind === 'ready' && cur.data.runId === res.value.runId
            ? {
                kind: 'ready',
                data: {
                  ...cur.data,
                  initialView: res.value.initialView,
                  historicalReview: res.value.historicalReview,
                  orderingReferences: res.value.orderingReferences,
                },
              }
            : cur,
        );
      } catch {
        // 交卷后后台静默补拉复盘与排序参考数据失败时保持原位只读视图，不覆盖为加载错误页。
      }
    })();
    return () => ac.abort();
  }, [client, portal, rawRunId, readOnly, state.kind]);

  const publicItemMap = useMemo(
    () =>
      state.kind === 'ready'
        ? new Map(state.data.publicItems.map((item) => [`${item.itemId}@${item.version}`, item]))
        : new Map<string, RunBootstrapData['publicItems'][number]>(),
    [state],
  );

  const effectiveReviewAttemptId =
    reviewAttemptId ??
    (portal === 'student' && Boolean(readOnly) && isValidRunId(rawRunId) ? rawRunId : undefined);

  const shouldLoadReviewSupplemental =
    portal === 'student' && Boolean(readOnly) && Boolean(effectiveReviewAttemptId);

  const shouldInjectResultSummary =
    shouldLoadReviewSupplemental &&
    !isLesson &&
    resultSummarySlot === undefined;

  const reviewSupplemental = useAttemptReviewSupplementalData({
    attemptId: effectiveReviewAttemptId,
    publicItems: publicItemMap,
    baseUrl,
    enabled: shouldLoadReviewSupplemental && state.kind === 'ready',
  });

  const workspaceReviewAttemptId =
    reviewAttemptId ?? reviewSupplemental.contextMeta?.attemptId ?? effectiveReviewAttemptId;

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
        <>
          <div className="w-full space-y-4 py-8" role="status">
            <p className="text-sm text-muted-foreground">正在打开练习内容…</p>
            <Skeleton className="h-36 w-full rounded-xl" />
            <Skeleton className="h-44 w-full rounded-xl" />
          </div>
          {readOnly && onRedoAttempt ? (
            <AttemptStickyActionBar
              variant="fixed-bottom"
              progressText={<span role="status" className="font-medium text-foreground">已交卷，当前为只读结果</span>}
              noticesSlot={bottomNoticesSlot}
              actionsSlot={
                <Button type="button" variant="outline" onClick={onRedoAttempt}>
                  再做一次
                </Button>
              }
            />
          ) : null}
        </>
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
      const effectiveView = activeView ?? latestServerView ?? state.data.initialView;
      const hasReadOnlyBottomActions = Boolean(onRedoAttempt || extraBottomActions || bottomNoticesSlot);
      const showBottomClearance = isLesson
        ? false
        : readOnly && !hasReadOnlyBottomActions
          ? false
          : (hasFixedBottomBar ?? true);
      const effectiveResultSummary = shouldInjectResultSummary ? (
        <KernelAttemptResultSummary
          spec={state.data.spec}
          publicItems={publicItemMap}
          view={effectiveView}
          supplemental={reviewSupplemental}
          activeFilter={resultFilterKey}
          onFilterChange={setResultFilterKey}
          headerTitle={headerTitle}
          startedAt={startedAt}
          baseUrl={baseUrl}
          onRedoAttempt={onRedoAttempt}
          redoLabel="再练一遍"
        />
      ) : (
        resultSummarySlot
      );

      const wrapMain = wrapWorkspace
        ? (mainContent: ReactNode) =>
            wrapWorkspace({
              runId: state.data.runId,
              spec: state.data.spec,
              publicItems: publicItemMap,
              children: mainContent,
            })
        : isLesson
          ? (mainContent: ReactNode) => (
              <KernelLessonOutlineFrame
                runId={state.data.runId}
                spec={state.data.spec}
                publicItems={publicItemMap}
              >
                {mainContent}
              </KernelLessonOutlineFrame>
            )
          : undefined;

      return (
        <div className={showBottomClearance ? 'pb-24' : 'pb-10'}>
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
            latestServerView={latestServerView}
            onActiveViewChange={setActiveView}
            onDraftBridgeChange={onDraftBridgeChange}
            toolPlacement={toolPlacement}
            releasedOrderingReferences={state.data.orderingReferences}
            releasedReviews={state.data.historicalReview}
            onCommandComplete={onCommandComplete}
            readOnly={readOnly}
            headerTitle={headerTitle}
            headerSubtitle={headerSubtitle}
            backHref={resolvedBackHref}
            backLabel={backLabel}
            reviewAttemptId={workspaceReviewAttemptId}
            baseUrl={baseUrl}
            historicalDeadline={extractHistoricalDeadline(state.data)}
            startedAt={startedAt}
            feedbackMode={feedbackMode}
            isLesson={isLesson}
            wrapMain={wrapMain}
            resultSummarySlot={effectiveResultSummary}
            resultFilterKey={resultFilterKey}
            reviewSupplemental={reviewSupplemental}
            onSubmitAttempt={onSubmitAttempt}
            onHostRequestSubmit={onHostRequestSubmit}
            hostSubmitting={hostSubmitting}
            onRedoAttempt={onRedoAttempt}
            extraBottomActions={extraBottomActions}
            bottomNoticesSlot={bottomNoticesSlot}
          />
          {readOnly && reviewAttemptId ? (
            <div className="mt-6 w-full">
              <KernelAttemptReviewPanel
                attemptId={reviewAttemptId}
                ownerKey={`${state.data.namespaceId}:${state.data.principalId}`}
                released={effectiveView.summary !== undefined}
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
