/**
 * Route-Level Kernel Run Page (Focus Cabin, Unified Result Summary & Teacher Grading Desk)
 * - 受保护手写祖先容器：严禁引入任何位移缩放滤镜或布局隔离类。
 */
import {
  KERNEL_ID_PATTERN,
  type NodeId,
  type ProjectedView,
  type RunId,
} from '@learning-kernel/core';
import {
  OwnClassKernelClient,
  type RunBootstrapData,
  type ToolPlacementConfig,
} from '@ownclass/web-sdk';
import type { TeacherAttemptDetailData } from '@tutor/contract';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { z } from 'zod';
import { AttemptStickyActionBar } from '@/components/patterns/AttemptStickyActionBar';
import { PageShellContainer } from '@/components/patterns/PageShellContainer';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import {
  ResultReviewLocationContext,
  useResultReviewLocation,
} from '@/features/student/result-review-location-store';
import { useStudentWorkspace } from '@/features/student/student-workspace-layout';
import { isV22Runtime } from '@/portals/runtime-mode';
import type { AttemptSubmitTrigger } from './attempt-session-adapter.js';
import { deriveComparableVersion } from './host-projection-gate.js';
import { purgeBrowserOfflineTombstone } from './indexeddb-offline-adapter.js';
import {
  KernelAttemptResultSummary,
  useAttemptReviewSupplementalData,
} from './KernelAttemptResultSummary.js';
import { KernelAttemptReviewPanel } from './KernelAttemptReviewPanel.js';
import type { HistoricalDeadlineInfo } from './KernelAttemptTimerPill.js';
import { KernelAttemptWorkspace, type KernelWorkspaceDraftBridge } from './KernelAttemptWorkspace.js';
import { KernelLessonOutlineFrame } from './KernelLessonOutlineFrame.js';
import { KernelTeacherGradingWorkspace } from './KernelTeacherGradingWorkspace.js';
import { kernelEvidenceSyncLedger } from './kernel-evidence-sync-ledger.js';
import {
  isProjectedViewPayload,
  type KernelWorkspaceFrameContext,
  projectedViewPayloadSchema,
} from './kernel-view-schema.js';

import { DirectStudentRun, isLearningSession, publicQuestionIds, StudentQuestionContext } from './student-run-access.js';

export {
  isProjectedViewPayload,
  type KernelWorkspaceFrameContext,
  projectedViewPayloadSchema,
};

const historicalDeadlineSchema = z.object({
  at: z.string(),
  graceSeconds: z.number().optional(),
});

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function extractHistoricalDeadline(data: RunBootstrapData): HistoricalDeadlineInfo | undefined {
  const parsed = historicalDeadlineSchema.safeParse(data.historicalDeadline);
  return parsed.success ? parsed.data : undefined;
}

type BootstrapState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready'; readonly data: RunBootstrapData };

function isValidRunId(raw: string | undefined): raw is RunId {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 128 && KERNEL_ID_PATTERN.test(raw);
}

function countNodesWithFeedback(view: ProjectedView): number {
  if (!view.nodes) return 0;
  let count = 0;
  for (const nv of Object.values(view.nodes)) {
    if (nv.feedback !== undefined) count += 1;
  }
  return count;
}

function shouldPreferCandidateView(current: ProjectedView, candidate: ProjectedView): boolean {
  const vc = deriveComparableVersion(current);
  const vn = deriveComparableVersion(candidate);
  if (vn.restoreIncarnation !== vc.restoreIncarnation) {
    return vn.restoreIncarnation > vc.restoreIncarnation;
  }
  if (vn.authContextEpoch !== vc.authContextEpoch) {
    return vn.authContextEpoch > vc.authContextEpoch;
  }
  if (
    vn.runSeq < vc.runSeq ||
    vn.policyRevision < vc.policyRevision ||
    vn.deadlineRevision < vc.deadlineRevision
  ) {
    return false;
  }
  if (
    vn.runSeq > vc.runSeq ||
    vn.policyRevision > vc.policyRevision ||
    vn.deadlineRevision > vc.deadlineRevision
  ) {
    return true;
  }
  // 到点不会新增作答记录。相同版本下，旧的可写视图不能覆盖已截止或已封卷的视图。
  if (isV22Runtime()) {
    if (candidate.runCompleted !== current.runCompleted) return candidate.runCompleted;
    if (!candidate.runCompleted && candidate.deadlinePassed !== current.deadlinePassed) return candidate.deadlinePassed;
  }
  if (candidate.summary !== undefined && current.summary === undefined) {
    return true;
  }
  return countNodesWithFeedback(candidate) > countNodesWithFeedback(current);
}

function selectFreshestViewForRun(
  runId: RunId,
  ...candidates: readonly (ProjectedView | null | undefined)[]
): ProjectedView | undefined {
  let best: ProjectedView | undefined;
  for (const candidate of candidates) {
    if (!candidate || candidate.runId !== runId) continue;
    if (!best || shouldPreferCandidateView(best, candidate)) {
      best = candidate;
    }
  }
  return best;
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
  readonly onDeadlineBlock?: ((blocked: boolean) => void) | undefined;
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

export function KernelRunPage(props: KernelRunPageProps) {
  const { runId: routeRunId } = useParams<{ runId: string }>();
  const runtime = useOptionalPortalRuntime();
  const runId = props.runIdOverride ?? routeRunId;
  const key = JSON.stringify([props.portal, runtime?.portal, runtime?.view, runtime?.subject, props.baseUrl, runId]);
  if (props.portal === 'student') {
    if (runtime && !isLearningSession(runtime)) {
      return <p role="alert">请在学习空间登录后查看这份答卷。</p>;
    }
    if (isValidRunId(runId) && !props.readOnly && !props.reviewAttemptId && !props.onHostRequestSubmit && !props.isLesson) {
      const header = {
        headerTitle: props.headerTitle ?? '专注练习',
        backHref: props.backHref ?? runtime?.routes.learning('home') ?? '/s/home',
        backLabel: props.backLabel ?? '返回首页',
      };
      return (
        <DirectStudentRun key={key} runId={runId} baseUrl={props.baseUrl ?? ''} {...header}>
          {access => (
            <RunContent
              key={access.phase} {...props} {...header} runIdOverride={runId}
              readOnly={access.phase === 'SUBMITTED_FROZEN' || access.phase === 'RELEASED'}
              expired={access.phase === 'LOCKED_EXPIRED'}
            />
          )}
        </DirectStudentRun>
      );
    }
  }
  return <RunContent key={key} {...props} />;
}

function RunContent({
  expired = false,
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
  onDeadlineBlock,
  hostSubmitting,
  onRedoAttempt,
  isLesson,
  wrapWorkspace,
  resultSummarySlot,
  extraBottomActions,
  bottomNoticesSlot,
  feedbackMode,
  startedAt,
}: KernelRunPageProps & { readonly expired?: boolean }) {
  const { runId: routeRunId } = useParams<{ runId: string }>();
  const runtime = useOptionalPortalRuntime();
  const rawRunId = runIdOverride ?? routeRunId;
  const [state, setState] = useState<BootstrapState>({ kind: 'loading' });
  const [activeView, setActiveView] = useState<ProjectedView | null>(null);
  const serverDeadline = portal === 'student' && isV22Runtime();
  const [deadlineView, setDeadlineView] = useState<ProjectedView>();
  const [deadlineCheck, setDeadlineCheck] = useState<'idle' | 'checking' | 'failed' | 'open'>('idle');
  const deadlineRequest = useRef<AbortController | null>(null);
  const prevReadOnlyRef = useRef(Boolean(readOnly));
  const syncedReleaseBootRef = useRef<string | null>(null);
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
    syncedReleaseBootRef.current = null;
  }, [rawRunId, reviewAttemptId]);

  useEffect(() => () => {
    deadlineRequest.current?.abort();
    deadlineRequest.current = null;
  }, [client, rawRunId]);

  // 浏览器只负责提醒。到点和手动刷新都只读当前场次，延期、截止和封卷由服务器判定。
  const checkDeadline = useCallback(async () => {
    if (!serverDeadline || !isValidRunId(rawRunId) || deadlineRequest.current || runtime?.signal.aborted) return;
    const request = new AbortController();
    deadlineRequest.current = request;
    setDeadlineCheck('checking');
    try {
      const result = await client.getView(rawRunId, request.signal);
      if (request.signal.aborted || runtime?.signal.aborted) return;
      if (!result.ok || result.value.runId !== rawRunId) {
        setDeadlineCheck('failed');
        return;
      }
      const view = result.value;
      setDeadlineView(prev => selectFreshestViewForRun(rawRunId, prev, view));
      setDeadlineCheck(!view.runCompleted && !view.deadlinePassed && view.effectiveDeadline &&
        Date.parse(view.effectiveDeadline) <= Date.now() ? 'open' : 'idle');
    } catch {
      if (!request.signal.aborted && !runtime?.signal.aborted) setDeadlineCheck('failed');
    } finally {
      if (deadlineRequest.current === request) deadlineRequest.current = null;
    }
  }, [client, rawRunId, runtime, serverDeadline]);

  const [reload, setReload] = useState(0);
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
  }, [client, rawRunId, reload]);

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
                  initialView:
                    selectFreshestViewForRun(cur.data.runId, cur.data.initialView, res.value.initialView) ??
                    res.value.initialView,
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

  const studentQuestions = useMemo(() => {
    if (portal !== 'student' || state.kind !== 'ready') return null;
    return {
      runId: state.data.runId,
      questionByNode: publicQuestionIds(state.data.spec.nodes, state.data.publicItems),
    };
  }, [portal, state]);

  const effectiveReviewAttemptId =
    reviewAttemptId ??
    (portal === 'student' && Boolean(readOnly) && isValidRunId(rawRunId) ? rawRunId : undefined);

  const shouldLoadReviewSupplemental =
    portal === 'student' && Boolean(readOnly) && Boolean(effectiveReviewAttemptId);

  const shouldInjectResultSummary =
    shouldLoadReviewSupplemental &&
    !isLesson &&
    resultSummarySlot === undefined;

  const supplementalRunId =
    state.kind === 'ready' ? state.data.runId : isValidRunId(rawRunId) ? rawRunId : undefined;

  const reviewSupplemental = useAttemptReviewSupplementalData({
    attemptId: effectiveReviewAttemptId,
    runId: supplementalRunId,
    publicItems: publicItemMap,
    baseUrl,
    enabled: shouldLoadReviewSupplemental && state.kind === 'ready',
  });

  useEffect(() => {
    if (portal !== 'student' || state.kind !== 'ready') return;
    const refreshed = reviewSupplemental.refreshedView;
    if (!refreshed || refreshed.runId !== state.data.runId) return;
    const initialWasUnreleased =
      state.data.initialView.summary === undefined &&
      countNodesWithFeedback(state.data.initialView) === 0;
    const refreshedIsReleased =
      refreshed.summary !== undefined || countNodesWithFeedback(refreshed) > 0;
    const syncKey = `${state.data.runId}:${refreshed.policyRevision ?? 0}`;
    if (!initialWasUnreleased || !refreshedIsReleased || syncedReleaseBootRef.current === syncKey) {
      return;
    }
    syncedReleaseBootRef.current = syncKey;
    const ac = new AbortController();
    const targetRunId = state.data.runId;
    void (async () => {
      try {
        const res = await client.getBootstrap(targetRunId, ac.signal);
        if (ac.signal.aborted || !res.ok) return;
        setState((cur) =>
          cur.kind === 'ready' && cur.data.runId === res.value.runId
            ? {
                kind: 'ready',
                data: {
                  ...cur.data,
                  initialView:
                    selectFreshestViewForRun(cur.data.runId, cur.data.initialView, refreshed, res.value.initialView) ??
                    cur.data.initialView,
                  historicalReview: res.value.historicalReview ?? cur.data.historicalReview,
                  orderingReferences: res.value.orderingReferences ?? cur.data.orderingReferences,
                },
              }
            : cur,
        );
      } catch {
        // 放榜后后台补拉排序参考与历史批阅失败时保留当前已公布的 refreshedView。
      }
    })();
    return () => ac.abort();
  }, [client, portal, reviewSupplemental.refreshedView, state]);

  const workspaceReviewAttemptId =
    reviewAttemptId ?? reviewSupplemental.contextMeta?.attemptId ?? effectiveReviewAttemptId;

  const workspaceLatestServerView = useMemo(() => {
    if (state.kind !== 'ready' || portal !== 'student') return latestServerView;
    return selectFreshestViewForRun(
      state.data.runId,
      latestServerView,
      reviewSupplemental.refreshedView,
      deadlineView,
    );
  }, [deadlineView, latestServerView, portal, reviewSupplemental.refreshedView, state]);

  const currentView = state.kind === 'ready'
    ? selectFreshestViewForRun(state.data.runId, state.data.initialView, activeView, workspaceLatestServerView)
    : undefined;
  const deadlineUnconfirmed = deadlineCheck === 'checking' || deadlineCheck === 'failed';
  const blockSubmit = serverDeadline && Boolean(deadlineUnconfirmed || expired || currentView?.deadlinePassed || currentView?.runCompleted);
  useLayoutEffect(() => {
    onDeadlineBlock?.(blockSubmit);
  }, [blockSubmit, onDeadlineBlock]);

  const breakdownReleased = useMemo(() => {
    if (portal !== 'student' || state.kind !== 'ready') return false;
    if (reviewSupplemental.contextMeta !== null) {
      return reviewSupplemental.contextMeta.answersReleased;
    }
    const candidateView =
      selectFreshestViewForRun(
        state.data.runId,
        state.data.initialView,
        activeView,
        workspaceLatestServerView,
      ) ?? state.data.initialView;
    return state.data.spec.nodes.some((n) => candidateView.nodes?.[n.nodeId]?.feedback !== undefined);
  }, [activeView, portal, reviewSupplemental.contextMeta, state, workspaceLatestServerView]);

  const resolveTargetNodeId = useCallback(
    (targetQuestion: string): string | undefined => {
      if (state.kind !== 'ready') return undefined;
      const trimmed = targetQuestion.trim();
      if (!trimmed) return undefined;
      for (const node of state.data.spec.nodes) {
        if (node.nodeId === trimmed) return node.nodeId;
        if (reviewSupplemental.questionKeyByNodeId.get(node.nodeId) === trimmed) return node.nodeId;
        if (reviewSupplemental.reviewFactByNodeId.get(node.nodeId)?.questionKey === trimmed) return node.nodeId;
        const ref = node.slots[0]?.itemRef;
        const item = ref ? publicItemMap.get(`${ref.itemId}@${ref.version}`) : undefined;
        const payload = item?.publicPayload;
        if (isPlainRecord(payload)) {
          const qid = payload['id'];
          if (typeof qid === 'string' && qid.trim() === trimmed) return node.nodeId;
        }
      }
      return undefined;
    },
    [publicItemMap, reviewSupplemental.questionKeyByNodeId, reviewSupplemental.reviewFactByNodeId, state],
  );

  const reviewLocation = useResultReviewLocation({
    enabled: portal === 'student' && Boolean(readOnly) && !isLesson,
    ready: state.kind === 'ready',
    runId: supplementalRunId,
    attemptId: workspaceReviewAttemptId,
    accountId: (state.kind === 'ready' ? state.data.principalId : undefined) ?? runtime?.subject?.id,
    namespaceId: state.kind === 'ready' ? state.data.namespaceId : undefined,
    sessionAborted: runtime?.signal.aborted,
    breakdownReleased,
    resolveTargetNodeId,
    onAutoFocusNode: (targetNodeId) => {
      if (state.kind === 'ready' && KERNEL_ID_PATTERN.test(targetNodeId)) {
        kernelEvidenceSyncLedger.getSession(state.data.runId)?.selectNode?.(targetNodeId as NodeId);
      }
    },
  });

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
            <Button type="button" onClick={() => setReload(value => value + 1)}>重试</Button>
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
          <Button type="button" onClick={() => setReload(value => value + 1)}>重试</Button>
          <Button asChild variant="outline" size="sm">
            <Link to={resolvedBackHref}>{backLabel ?? '返回首页'}</Link>
          </Button>
        </div>
      );
    case 'ready': {
      if (portal === 'teacher') {
        return (
          <KernelTeacherGradingWorkspace
            baseUrl={baseUrl}
            runId={state.data.runId}
            namespaceId={state.data.namespaceId}
            principalId={state.data.principalId}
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
      const effectiveView = currentView ?? state.data.initialView;
      if (state.data.runId !== rawRunId || state.data.initialView.runId !== state.data.runId) {
        return <p role="alert">打开的答卷与当前作答记录不符，请返回重试。</p>;
      }
      const expiredBeforeSubmit = !readOnly && !effectiveView.runCompleted && Boolean(expired || effectiveView.deadlinePassed);
      const readOnlyWorkspace = Boolean(readOnly || effectiveView.runCompleted || expiredBeforeSubmit);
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
          releasedReviews={state.data.historicalReview}
          activeFilter={reviewLocation.reviewScope}
          onFilterChange={reviewLocation.setReviewScope}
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
        <StudentQuestionContext.Provider value={studentQuestions}>
        <ResultReviewLocationContext.Provider value={reviewLocation}>
          {serverDeadline && !expired && !readOnly && !effectiveView.runCompleted && (expiredBeforeSubmit || deadlineCheck !== 'idle') && (
            <div className="mx-auto my-6 flex max-w-2xl flex-wrap items-center gap-3 rounded-xl border bg-card p-5">
              {deadlineCheck === 'failed' ? <p role="alert">暂时无法确认作答状态，请重试。</p> : (
                <p role="status">{deadlineCheck === 'checking' ? '正在确认作答状态…' : expiredBeforeSubmit
                  ? '作答已截止，目前只能查看。老师延期后可刷新状态。'
                  : '服务器显示仍可作答，请以服务器时间为准。'}</p>
              )}
              <Button type="button" disabled={deadlineCheck === 'checking'} onClick={() => void checkDeadline()} className="pointer-coarse:min-h-11">
                {deadlineCheck === 'failed' ? '重试' : '刷新作答状态'}
              </Button>
            </div>
          )}
          <div className={showBottomClearance ? 'pb-24' : 'pb-10'} inert={deadlineUnconfirmed && !readOnlyWorkspace}>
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
              latestServerView={workspaceLatestServerView}
              onActiveViewChange={setActiveView}
              onDraftBridgeChange={onDraftBridgeChange}
              toolPlacement={toolPlacement}
              releasedOrderingReferences={state.data.orderingReferences}
              releasedReviews={state.data.historicalReview}
              onCommandComplete={onCommandComplete}
              readOnly={readOnlyWorkspace}
              expired={expiredBeforeSubmit}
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
              resultFilterKey={reviewLocation.reviewScope}
              reviewSupplemental={reviewSupplemental}
              onSubmitAttempt={readOnlyWorkspace ? undefined : onSubmitAttempt}
              onHostRequestSubmit={readOnlyWorkspace ? undefined : onHostRequestSubmit}
              onCheckDeadline={serverDeadline ? checkDeadline : undefined}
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
                  released={effectiveView.summary !== undefined || Boolean(reviewSupplemental.contextMeta?.answersReleased)}
                  baseUrl={baseUrl}
                />
              </div>
            ) : null}
          </div>
        </ResultReviewLocationContext.Provider>
        </StudentQuestionContext.Provider>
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
