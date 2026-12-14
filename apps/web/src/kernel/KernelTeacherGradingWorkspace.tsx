/**
 * OwnClass v3 Teacher Manual Grading Workspace (v11 Split-Pane De-Glare Grading Desk)
 * Protected handwriting ancestor container: zero transform / filter / backdrop-filter / contain.
 */
import type {
  DeliveryId, NamespaceId, NodeId, OperationId, PrincipalId, ProjectedView, RunId, SlotId, VerdictTarget,
} from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import type { TeacherAttemptDetailData } from '@tutor/contract';
import { ArrowLeft, ClipboardCheck, Download } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { PageShellContainer } from '@/components/patterns/PageShellContainer';
import { Button } from '@/components/ui/button';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import { formatCnTime } from '@/lib/time';
import { HostProjectionGate, makeHostProjectionContext } from './host-projection-gate.js';
import { hasNonBlankNodeDelivery } from './KernelAttemptAnswerCard.js';
import { KernelTeacherQuestionCard } from './KernelTeacherQuestionCard.js';
import {
  applyManualAssertReceipt, extractVerdictReceipt, makeTeacherOpId, parseTeacherReviewMap,
  readPersistedTeacherOpIds, revokeSlotManualLedger, type SlotManualLedgerState, type SlotReceiptMeta,
  writePersistedTeacherOpIds,
} from './KernelTeacherSlotGradingPanel.js';

export interface KernelTeacherGradingWorkspaceProps {
  readonly runId: RunId;
  readonly namespaceId?: NamespaceId | string | undefined;
  readonly principalId?: PrincipalId | string | undefined;
  readonly spec: PublicRunSpec;
  readonly publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>;
  readonly client: OwnClassKernelClient;
  readonly initialView?: ProjectedView | undefined;
  readonly teacherReview?: unknown;
  readonly onCommandComplete?: (() => void) | undefined;
  readonly attemptMeta?: TeacherAttemptDetailData | null | undefined;
  readonly backHref?: string | undefined;
  readonly backLabel?: string | undefined;
  readonly pendingQueueHref?: string | undefined;
}

function buildMetaSubtitle(meta: TeacherAttemptDetailData): string {
  const parts: string[] = [];
  if (meta.assignmentTitle) parts.push(`作业：${meta.assignmentTitle}`);
  else if (meta.unitTitle) parts.push(`${meta.unitTitle} · 第 ${meta.attemptNo} 次`);
  if (meta.courseName) parts.push(meta.courseName);
  if (meta.submittedAt) parts.push(`交卷：${formatCnTime(meta.submittedAt)}`);
  else parts.push(`开始：${formatCnTime(meta.startedAt)}`);
  if (typeof meta.activeSec === 'number' && meta.activeSec > 0) {
    parts.push(`有效用时 ${Math.max(1, Math.round(meta.activeSec / 60))} 分钟`);
  }
  return parts.join(' · ');
}

function buildCsvExportHref(meta: TeacherAttemptDetailData): string {
  const qs = new URLSearchParams({ studentId: meta.studentId });
  if (meta.assignmentId) qs.set('assignmentId', meta.assignmentId);
  else if (meta.courseId) qs.set('courseId', meta.courseId);
  return `/api/teacher/export/csv?${qs.toString()}`;
}

export function KernelTeacherGradingWorkspace({
  runId, namespaceId, principalId, spec, publicItems, client, initialView, teacherReview,
  onCommandComplete, attemptMeta, backHref, backLabel, pendingQueueHref,
}: KernelTeacherGradingWorkspaceProps) {
  const runtime = useOptionalPortalRuntime();
  const runtimeAccountId = runtime?.subject
    ? `${runtime.subject.type}:${runtime.subject.id}`
    : undefined;
  const opStorageScope = useMemo(
    () => ({ namespaceId, accountId: principalId ?? runtimeAccountId }),
    [namespaceId, principalId, runtimeAccountId],
  );
  const parsedTeacherReview = useMemo(() => parseTeacherReviewMap(teacherReview), [teacherReview]);
  const projectionGateRef = useRef<HostProjectionGate>(new HostProjectionGate());
  const [view, setView] = useState<ProjectedView | null>(() => {
    if (initialView?.runId !== runId) return null;
    const decision = projectionGateRef.current.acceptServerProjection({
      contextKey: makeHostProjectionContext({ runId }), view: initialView,
    });
    return decision.accepted ? initialView : null;
  });
  const [receiptMetaBySlot, setReceiptMetaBySlot] = useState<Readonly<Record<string, SlotReceiptMeta>>>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const inFlightLocksRef = useRef<Set<string>>(new Set());
  const pendingOpIds = useRef<Map<string, OperationId>>(readPersistedTeacherOpIds(runId, opStorageScope));
  const activeRunIdRef = useRef<RunId>(runId);
  const gateBoundRunIdRef = useRef<RunId>(runId);

  const acceptServerProjection = (nextView: ProjectedView): boolean => {
    if (nextView.runId !== activeRunIdRef.current) return false;
    const decision = projectionGateRef.current.acceptServerProjection({
      contextKey: makeHostProjectionContext({ runId: nextView.runId }), view: nextView,
    });
    if (!decision.accepted) return false;
    setView(nextView);
    return true;
  };

  useEffect(() => {
    activeRunIdRef.current = runId;
    const ac = new AbortController();
    const switchedRun = gateBoundRunIdRef.current !== runId;
    if (switchedRun) {
      gateBoundRunIdRef.current = runId;
      projectionGateRef.current.resetAll();
      setErrorMsg(null);
      setReceiptMetaBySlot({});
      setPendingKeys(new Set());
      inFlightLocksRef.current.clear();
      pendingOpIds.current = readPersistedTeacherOpIds(runId, opStorageScope);
    }
    if (initialView?.runId === runId) {
      acceptServerProjection(initialView);
      return () => ac.abort();
    }
    if (switchedRun) setView(null);
    void (async () => {
      try {
        const res = await client.getView(runId, ac.signal);
        if (ac.signal.aborted || activeRunIdRef.current !== runId) return;
        if (res.ok) {
          acceptServerProjection(res.value);
        } else {
          setErrorMsg(res.error.message);
        }
      } catch (err) {
        if (ac.signal.aborted || activeRunIdRef.current !== runId) return;
        setErrorMsg(err instanceof Error ? err.message : '加载批改视图失败。');
      }
    })();
    return () => ac.abort();
  }, [client, initialView, opStorageScope, runId]);

  const releaseLock = (lockKey: string, capturedRunId: RunId) => {
    inFlightLocksRef.current.delete(lockKey);
    if (activeRunIdRef.current === capturedRunId) {
      setPendingKeys((prev) => { const next = new Set(prev); next.delete(lockKey); return next; });
    }
  };

  const handleManualGrade = async (
    currentLedger: SlotManualLedgerState,
    target: Extract<VerdictTarget, { scope: 'slot' }>,
    outcome: 'correct' | 'incorrect',
    rawComment: string,
  ) => {
    const slotKey = `${target.deliveryId}:${target.slotId}`;
    const lockKey = `mark:${slotKey}`;
    const trimmed = rawComment.trim();
    const opMapKey = JSON.stringify([lockKey, target.unitId, target.objectiveId ?? null, outcome, trimmed]);
    if (inFlightLocksRef.current.has(lockKey)) return;
    const capturedRunId = runId;
    inFlightLocksRef.current.add(lockKey);
    setPendingKeys((prev) => new Set(prev).add(lockKey));
    try {
      let opId = pendingOpIds.current.get(opMapKey);
      if (!opId) {
        opId = makeTeacherOpId('mark');
        pendingOpIds.current.set(opMapKey, opId);
        writePersistedTeacherOpIds(capturedRunId, pendingOpIds.current, opStorageScope);
      }
      const res = await client.executeCommand(capturedRunId, {
        kind: 'record_verdict', action: 'assert', operationId: opId, runId: capturedRunId,
        target, lane: 'manual', expectedRevision: 'append_only', outcome,
        score: outcome === 'correct' ? 1 : 0, ...(trimmed.length > 0 ? { rationale: trimmed } : {}),
      });
      if (activeRunIdRef.current !== capturedRunId) return;
      if (res.ok) {
        pendingOpIds.current.delete(opMapKey);
        writePersistedTeacherOpIds(capturedRunId, pendingOpIds.current, opStorageScope);
        const receipt = extractVerdictReceipt(res.value.fact);
        const projectionAccepted = acceptServerProjection(res.value.view);
        setReceiptMetaBySlot((prev) => ({
          ...prev, [slotKey]: applyManualAssertReceipt(prev[slotKey], currentLedger, target, trimmed, receipt),
        }));
        setErrorMsg(null);
        if (projectionAccepted) {
          onCommandComplete?.();
        }
      } else {
        if (!res.error.retryable && res.error.code !== 'CAPABILITY_UNAVAILABLE') {
          pendingOpIds.current.delete(opMapKey);
          writePersistedTeacherOpIds(capturedRunId, pendingOpIds.current, opStorageScope);
        }
        setErrorMsg(res.error.message);
      }
    } catch (err) {
      if (activeRunIdRef.current !== capturedRunId) return;
      setErrorMsg(err instanceof Error ? err.message : '批改请求异常。');
    } finally {
      releaseLock(lockKey, capturedRunId);
    }
  };

  const handleRevokeManualGrade = async (
    nodeId: NodeId, slotId: SlotId, deliveryId: DeliveryId, currentLedger: SlotManualLedgerState,
  ) => {
    const slotKey = `${deliveryId}:${slotId}`;
    const lockKey = `mark:${slotKey}`;
    if (inFlightLocksRef.current.has(lockKey)) return;
    const capturedRunId = runId;
    inFlightLocksRef.current.add(lockKey);
    setPendingKeys((prev) => new Set(prev).add(lockKey));
    try {
      let anyProjectionAccepted = false;
      const out = await revokeSlotManualLedger({
        client, runId: capturedRunId, nodeId, slotId, deliveryId, currentLedger, initialView: view,
        isCurrentRun: () => activeRunIdRef.current === capturedRunId,
        onStepView: (nextView) => {
          const accepted = acceptServerProjection(nextView);
          if (accepted) anyProjectionAccepted = true;
          return accepted;
        },
        pendingOpIds: pendingOpIds.current,
        onPersistPendingOpIds: () => writePersistedTeacherOpIds(capturedRunId, pendingOpIds.current, opStorageScope),
      });
      if ('aborted' in out) return;
      if (out.ok) {
        setReceiptMetaBySlot((prev) => ({ ...prev, [slotKey]: out.clearedMeta }));
        setErrorMsg(null);
        if (anyProjectionAccepted) {
          onCommandComplete?.();
        }
      } else {
        setReceiptMetaBySlot((prev) => ({ ...prev, [slotKey]: out.partialMeta }));
        setErrorMsg(out.message);
      }
    } catch (err) {
      if (activeRunIdRef.current !== capturedRunId) return;
      setErrorMsg(err instanceof Error ? err.message : '撤回批改异常。');
    } finally {
      releaseLock(lockKey, capturedRunId);
    }
  };

  if (!view) {
    return (
      <PageShellContainer width="wide">
        <div className="mx-auto flex min-h-[50vh] max-w-3xl items-center justify-center p-8 text-sm text-muted-foreground">
          {errorMsg ?? '正在加载教师批改工作区…'}
        </div>
      </PageShellContainer>
    );
  }

  const WRONG_OUTCOMES = new Set(['incorrect', 'incomplete', 'uncertain', 'unscorable']);
  let correctCount = 0, wrongCount = 0, partialCount = 0, pendingCount = 0, unansweredCount = 0;
  for (const n of spec.nodes) {
    const nv = view.nodes?.[n.nodeId];
    const outcome = nv?.feedback?.verdictFields?.outcome;
    const hasSub = hasNonBlankNodeDelivery(nv);
    if (outcome === 'correct') correctCount += 1;
    else if (!hasSub) unansweredCount += 1;
    else if (outcome === 'partial') partialCount += 1;
    else if (typeof outcome === 'string' && WRONG_OUTCOMES.has(outcome)) wrongCount += 1;
    else pendingCount += 1;
  }
  const gradedCount = correctCount + wrongCount + partialCount;
  const answeredCount = spec.nodes.length - unansweredCount;
  const isSubmittedAttempt =
    Boolean(attemptMeta?.submittedAt) ||
    view.runCompleted === true ||
    spec.nodes.some((n) => (view.nodes?.[n.nodeId]?.attempts?.at(-1)?.deliveries?.length ?? 0) > 0);
  const headingTitle = attemptMeta
    ? `${attemptMeta.studentName} · ${attemptMeta.assignmentTitle ?? attemptMeta.unitTitle ?? attemptMeta.courseName ?? '单卷批改详情'}`
    : '教师批改工作区';

  return (
    <PageShellContainer as="section" width="wide" className="gap-5">
      <header className="flex flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)] sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link
            to={backHref ?? '/t/data'}
            className="inline-flex h-8 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg border border-[var(--border-control)] bg-background px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            <ArrowLeft aria-hidden className="size-3.5" />{backLabel ?? '返回数据页'}
          </Link>
          <div className="flex flex-wrap items-center gap-2">
            {attemptMeta ? (
              <Button variant="outline" className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 text-xs" asChild>
                <a href={buildCsvExportHref(attemptMeta)} download><Download aria-hidden className="size-3.5" />导出 CSV</a>
              </Button>
            ) : null}
            <Button variant="outline" className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 text-xs" asChild>
              <Link to={pendingQueueHref ?? '/t/data/pending'}><ClipboardCheck aria-hidden className="size-3.5" />进入跨卷待批队列</Link>
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold tracking-tight text-foreground">{headingTitle}</h1>
              {!attemptMeta ? <span className="rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">{view.runId}</span> : null}
            </div>
            {attemptMeta ? <p className="text-xs text-muted-foreground tabular-nums">{buildMetaSubtitle(attemptMeta)}</p> : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span>答对 <b className="text-emerald-600">{correctCount}</b> 题</span>
            <span>答错 <b className="text-rose-600">{wrongCount}</b> 题</span>
            {partialCount > 0 && <span>部分得分 <b className="text-sky-600">{partialCount}</b> 题</span>}
            <span>待批 <b className="text-amber-600">{pendingCount}</b> 题</span>
            <span>未做 <b className="text-foreground">{unansweredCount}</b> 题</span>
            {view.summary ? <span className="font-semibold text-foreground">· 达标题数 {view.summary.numerator} / {view.summary.denominator}</span> : null}
          </div>
        </div>
      </header>

      <div className="lg:grid lg:grid-cols-[224px_minmax(0,1fr)] lg:items-start lg:gap-5">
        <aside className="mb-5 lg:sticky lg:top-16 lg:mb-0">
          <nav aria-label="批改目录" className="rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
            <div className="mb-3 flex items-center justify-between">
              <span className="text-xs font-semibold text-foreground">批改目录</span>
              <span className="text-xs text-muted-foreground tabular-nums">{gradedCount}/{spec.nodes.length}</span>
            </div>
            <div className="grid grid-cols-6 gap-1.5 sm:grid-cols-8 lg:grid-cols-4">
              {spec.nodes.map((nodeSpec, idx) => {
                const nv = view.nodes?.[nodeSpec.nodeId];
                const outcome = nv?.feedback?.verdictFields?.outcome;
                const hasSub = hasNonBlankNodeDelivery(nv);
                const isWrong = hasSub && typeof outcome === 'string' && WRONG_OUTCOMES.has(outcome);
                const isPartial = hasSub && outcome === 'partial';
                const statusText = outcome === 'correct'
                  ? '已判对'
                  : !hasSub
                    ? '未提交'
                    : isPartial
                      ? '部分得分'
                      : isWrong
                        ? '已判错'
                        : '待批改';
                const tone = outcome === 'correct' ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : !hasSub ? 'border-[var(--border-hairline)] bg-background text-muted-foreground hover:text-foreground'
                    : isPartial ? 'border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300'
                      : isWrong ? 'border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                        : 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300';
                return (
                  <a
                    key={nodeSpec.nodeId} href={`#grade-${nodeSpec.nodeId}`} aria-label={`第 ${idx + 1} 题（${statusText}）`}
                    className={`flex h-9 max-md:min-h-11 pointer-coarse:min-h-11 items-center justify-center rounded-lg border text-xs font-semibold tabular-nums transition-colors ${tone}`}
                  >
                    {String(idx + 1).padStart(2, '0')}
                  </a>
                );
              })}
            </div>
            <div className="mt-3.5 flex flex-wrap gap-x-3 gap-y-1.5 border-t border-[var(--border-hairline)] pt-3 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="size-2 rounded-full bg-emerald-500" />已判对</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="size-2 rounded-full bg-rose-500" />已判错</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="size-2 rounded-full bg-sky-500" />部分得分</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="size-2 rounded-full bg-amber-500" />待批改</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="size-2 rounded-full bg-border" />未交</span>
            </div>
          </nav>
        </aside>

        <div className="min-w-0 space-y-5">
          {errorMsg ? (
            <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">{errorMsg}</div>
          ) : null}
          {answeredCount === 0 ? (
            isSubmittedAttempt ? (
              <div className="flex flex-col gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)] p-4 text-xs text-muted-foreground">
                <p className="font-semibold text-foreground">已交卷：全卷未作答</p>
                <p>本卷共 {spec.nodes.length} 题均为交卷留空（未作答，0 分），不计入本卷错题，也不会加入学生错题本。</p>
              </div>
            ) : (
              <div className="flex flex-col gap-1 rounded-xl border border-[var(--status-info-border)] bg-[var(--status-info-bg)] p-4 text-xs text-[var(--status-info-fg)]">
                <p className="font-semibold">进行中：学生尚未提交作答</p>
                <p>已答 {answeredCount} / 共 {spec.nodes.length} 题；学生逐题提交后刷新页面即可在此批改与回放手写笔迹。</p>
              </div>
            )
          ) : null}
          {spec.nodes.map((nodeSpec, idx) => {
            const nodeView = view.nodes?.[nodeSpec.nodeId];
            if (!nodeView) return null;
            return (
              <KernelTeacherQuestionCard
                key={nodeSpec.nodeId} runId={runId} idx={idx} nodeSpec={nodeSpec} nodeView={nodeView}
                publicItems={publicItems} client={client} attemptMeta={attemptMeta}
                parsedTeacherReview={parsedTeacherReview} receiptMetaBySlot={receiptMetaBySlot} pendingKeys={pendingKeys}
                onManualGrade={(ledger, target, outcome, comment) => void handleManualGrade(ledger, target, outcome, comment)}
                onRevokeManualGrade={(nId, sId, dId, ledger) => void handleRevokeManualGrade(nId, sId, dId, ledger)}
              />
            );
          })}
        </div>
      </div>
    </PageShellContainer>
  );
}
