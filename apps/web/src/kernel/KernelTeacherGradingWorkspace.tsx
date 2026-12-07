/**
 * OwnClass v3 Teacher Manual Grading Workspace (v11 Split-Pane De-Glare Grading Desk)
 *
 * - Aligned with `PageShellContainer width="wide"` (16/24/32px horizontal axis)
 * - Enriched with student/course/assignment metadata, reference answers & collapsible solutions when available
 * - Monotonic `HostProjectionGate` rejects out-of-order stale `ProjectedView` responses and eliminates dual-source outcome tear
 * - Synchronous `inFlightLocksRef` mutex prevents rapid conflicting verdict submissions
 * - Full WAI-ARIA landmarks (`<nav aria-label="批改目录">`, descriptive `aria-label` per tile, `role="alert"`)
 * - Zero dependency on `features/{attempt,answering,teacher-attempts,ink,annotation,student-ai}` (check-deps Rule 5)
 */
import type {
  DeliveryId,
  NodeId,
  OperationId,
  ProjectedView,
  RunId,
  SlotDeliveryEntry,
  SlotId,
  VerdictTarget,
} from '@learning-kernel/core';
import {
  type OwnClassKernelClient,
  type PublicRunSpec,
  parseQuestionSlotMeta,
  type RunBootstrapData,
} from '@ownclass/web-sdk';
import { formatQuestionAnswers, structuredStudentAnswerFromScalar, type TeacherAttemptDetailData } from '@tutor/contract';
import { mathifyAiReferenceAnswer } from '@tutor/md-dsl';
import { ArrowLeft, ClipboardCheck, Download } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { PageShellContainer } from '@/components/patterns/PageShellContainer';
import { Button } from '@/components/ui/button';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { formatCnTime } from '@/lib/time';
import { HostProjectionGate, makeHostProjectionContext } from './host-projection-gate.js';
import { KernelAnnotationPanel } from './KernelAnnotationPanel.js';
import { KernelInkViewer, submittedInkLocator } from './KernelInkViewer.js';
import { KernelSealedScratchpad } from './KernelScratchpadPanel.js';
import {
  applyManualAssertReceipt,
  extractVerdictReceipt,
  KernelTeacherSlotGradingPanel,
  makeTeacherOpId,
  parseTeacherReviewMap,
  resolveInitialSlotLedger,
  revokeSlotManualLedger,
  type SlotManualLedgerState,
  type SlotReceiptMeta,
} from './KernelTeacherSlotGradingPanel.js';
import { readOrderingInput } from './OrderingSlotInput.js';
import { createReactBlockRegistry } from './react-registries.js';
import { readMatchingInput } from './slot-input-renderers.js';

export interface KernelTeacherGradingWorkspaceProps {
  readonly runId: RunId;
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

const SHARED_BLOCK_REGISTRY = createReactBlockRegistry();

const KERNEL_QUESTION_TYPE_LABELS: Readonly<Record<string, string>> = {
  choice: '单选', 'single-choice': '单选', multi: '多选', 'multi-choice': '多选', 'multiple-choice': '多选',
  judge: '判断', 'true-false': '判断', fill: '填空', solve: '手写演算', apply: '应用题',
  'find-error': '找错题', findError: '找错题', response: '简答', matching: '连线配对', ordering: '排序',
};

const OUTCOME_LABELS: Readonly<Record<string, string>> = {
  correct: '已判对',
  incorrect: '已判错',
  partial: '部分得分',
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Unwraps scalar payloads (including historical migrated JSON strings) without touching .kind/.type */
function formatSubmittedScalarValue(
  raw: unknown,
  questionType: string,
  labels?: NonNullable<Parameters<typeof formatQuestionAnswers>[1]>['labels'],
): string {
  const answer = structuredStudentAnswerFromScalar(questionType, raw);
  if (answer) {
    return formatQuestionAnswers(answer, labels ? { labels } : undefined) || '（未填写）';
  }
  if (typeof raw === 'boolean') return raw ? '正确' : '错误';
  const str = String(raw ?? '').trim();
  if (!str) return '（未填写）';
  if (str === 'true') return '正确';
  if (str === 'false') return '错误';
  if (str.startsWith('{') && str.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(str);
      if (isPlainRecord(parsed)) {
        if (typeof parsed['finalAnswer'] === 'string') return parsed['finalAnswer'] || '（未填写）';
        if (typeof parsed['answer'] === 'string') return parsed['answer'] || '（未填写）';
        if (typeof parsed['text'] === 'string') return parsed['text'] || '（未填写）';
        if (typeof parsed['content'] === 'string') return parsed['content'] || '（未填写）';
        if (typeof parsed['value'] === 'boolean') return parsed['value'] ? '正确' : '错误';
        if (typeof parsed['index'] === 'number') return String.fromCharCode(65 + parsed['index']);
        const idxArr = Array.isArray(parsed['indices']) ? parsed['indices'] : Array.isArray(parsed['indexes']) ? parsed['indexes'] : null;
        if (idxArr) {
          const letters = idxArr.filter((n): n is number => typeof n === 'number').map((n) => String.fromCharCode(65 + n));
          return letters.length > 0 ? letters.join('、') : '（未选择）';
        }
        if (Array.isArray(parsed['values'])) {
          const vals = parsed['values'].map((v, i) => `(${i + 1}) ${String(v ?? '') || '—'}`);
          return vals.length > 0 ? vals.join('；') : '（未填写）';
        }
      }
    } catch {
      return str;
    }
  }
  return str;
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

function TeacherQuestionAnnotation({ runId, nodeId, client, targetId }: {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly client: OwnClassKernelClient;
  readonly targetId: string;
}) {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  return (
    <div className="space-y-2">
      <Button type="button" variant="outline" size="sm" aria-expanded={open} onClick={() => { setOpened(true); setOpen(!open); }}>
        {open ? '收起圈画' : '查看题干圈画'}
      </Button>
      {opened ? (
        <KernelAnnotationPanel runId={runId} nodeId={nodeId} client={client} targetId={targetId} readOnly active={open} onClose={() => setOpen(false)} />
      ) : null}
    </div>
  );
}

export function KernelTeacherGradingWorkspace({
  runId, spec, publicItems, client, initialView, teacherReview, onCommandComplete, attemptMeta, backHref, backLabel, pendingQueueHref,
}: KernelTeacherGradingWorkspaceProps) {
  const parsedTeacherReview = useMemo(() => parseTeacherReviewMap(teacherReview), [teacherReview]);
  const projectionGateRef = useRef<HostProjectionGate>(new HostProjectionGate());
  const [view, setView] = useState<ProjectedView | null>(() => {
    if (initialView?.runId !== runId) return null;
    projectionGateRef.current.acceptServerProjection({
      contextKey: makeHostProjectionContext({ runId }),
      view: initialView,
    });
    return initialView;
  });
  const [receiptMetaBySlot, setReceiptMetaBySlot] = useState<Readonly<Record<string, SlotReceiptMeta>>>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const inFlightLocksRef = useRef<Set<string>>(new Set());
  const pendingOpIds = useRef<Map<string, OperationId>>(new Map());
  const activeRunIdRef = useRef<RunId>(runId);
  const gateBoundRunIdRef = useRef<RunId>(runId);

  const acceptServerProjection = (nextView: ProjectedView): boolean => {
    if (nextView.runId !== activeRunIdRef.current) return false;
    const decision = projectionGateRef.current.acceptServerProjection({
      contextKey: makeHostProjectionContext({ runId: nextView.runId }),
      view: nextView,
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
      pendingOpIds.current.clear();
    }

    if (initialView?.runId === runId) {
      acceptServerProjection(initialView);
      return () => ac.abort();
    }
    if (switchedRun) {
      setView(null);
    }
    void (async () => {
      try {
        const res = await client.getView(runId, ac.signal);
        if (ac.signal.aborted || activeRunIdRef.current !== runId) return;
        if (res.ok) acceptServerProjection(res.value);
        else setErrorMsg(res.error.message);
      } catch (err) {
        if (ac.signal.aborted || activeRunIdRef.current !== runId) return;
        setErrorMsg(err instanceof Error ? err.message : '加载批改视图失败。');
      }
    })();
    return () => ac.abort();
  }, [client, initialView, runId]);

  const releaseLock = (lockKey: string, capturedRunId: RunId) => {
    inFlightLocksRef.current.delete(lockKey);
    if (activeRunIdRef.current === capturedRunId) {
      setPendingKeys((prev) => {
        const next = new Set(prev);
        next.delete(lockKey);
        return next;
      });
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
      }
      const res = await client.executeCommand(capturedRunId, {
        kind: 'record_verdict',
        action: 'assert',
        operationId: opId,
        runId: capturedRunId,
        target,
        lane: 'manual',
        expectedRevision: 'append_only',
        outcome,
        score: outcome === 'correct' ? 1 : 0,
        ...(trimmed.length > 0 ? { rationale: trimmed } : {}),
      });
      if (activeRunIdRef.current !== capturedRunId) return;
      if (res.ok) {
        pendingOpIds.current.delete(opMapKey);
        const receipt = extractVerdictReceipt(res.value.fact);
        const accepted = acceptServerProjection(res.value.view);
        setReceiptMetaBySlot((prev) => ({
          ...prev,
          [slotKey]: applyManualAssertReceipt(prev[slotKey], currentLedger.manualTargets, target, trimmed, receipt, accepted),
        }));
        setErrorMsg(null);
        onCommandComplete?.();
      } else {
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
    nodeId: NodeId,
    slotId: SlotId,
    deliveryId: DeliveryId,
    currentLedger: SlotManualLedgerState,
  ) => {
    const slotKey = `${deliveryId}:${slotId}`;
    const lockKey = `mark:${slotKey}`;
    if (inFlightLocksRef.current.has(lockKey)) return;
    const capturedRunId = runId;
    inFlightLocksRef.current.add(lockKey);
    setPendingKeys((prev) => new Set(prev).add(lockKey));
    try {
      const out = await revokeSlotManualLedger({
        client, runId: capturedRunId, nodeId, slotId, deliveryId, currentLedger, initialView: view,
        isCurrentRun: () => activeRunIdRef.current === capturedRunId,
        onStepView: (nextView) => { acceptServerProjection(nextView); },
        pendingOpIds: pendingOpIds.current,
      });
      if ('aborted' in out) return;
      if (out.ok) {
        setReceiptMetaBySlot((prev) => ({ ...prev, [slotKey]: out.clearedMeta }));
        setErrorMsg(null);
        onCommandComplete?.();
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

  let correctCount = 0;
  let wrongCount = 0;
  let partialCount = 0;
  let pendingCount = 0;
  let unansweredCount = 0;
  for (const n of spec.nodes) {
    const nv = view.nodes?.[n.nodeId];
    const outcome = nv?.feedback?.verdictFields?.outcome;
    const hasSub = (nv?.attempts?.at(-1)?.deliveries?.length ?? 0) > 0;
    if (outcome === 'correct') correctCount += 1;
    else if (outcome === 'incorrect') wrongCount += 1;
    else if (outcome === 'partial') partialCount += 1;
    else if (hasSub) pendingCount += 1;
    else unansweredCount += 1;
  }
  const gradedCount = correctCount + wrongCount + partialCount;
  const answeredCount = spec.nodes.length - unansweredCount;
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
            <ArrowLeft aria-hidden className="size-3.5" />
            {backLabel ?? '返回数据页'}
          </Link>
          <div className="flex flex-wrap items-center gap-2">
            {attemptMeta ? (
              <Button variant="outline" className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 text-xs" asChild>
                <a href={buildCsvExportHref(attemptMeta)} download>
                  <Download aria-hidden className="size-3.5" />
                  导出 CSV
                </a>
              </Button>
            ) : null}
            <Button variant="outline" className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 text-xs" asChild>
              <Link to={pendingQueueHref ?? '/t/data/pending'}>
                <ClipboardCheck aria-hidden className="size-3.5" />
                进入跨卷待批队列
              </Link>
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold tracking-tight text-foreground">{headingTitle}</h1>
              {!attemptMeta ? (
                <span className="rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">{view.runId}</span>
              ) : null}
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
                const hasSub = (nv?.attempts?.at(-1)?.deliveries?.length ?? 0) > 0;
                const statusText = outcome === 'correct' ? '已判对' : outcome === 'incorrect' ? '已判错' : outcome === 'partial' ? '部分得分' : hasSub ? '待批改' : '未提交';
                const tone = outcome === 'correct'
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : outcome === 'incorrect'
                    ? 'border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                    : outcome === 'partial'
                      ? 'border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300'
                      : hasSub
                        ? 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        : 'border-[var(--border-hairline)] bg-background text-muted-foreground hover:text-foreground';
                return (
                  <a
                    key={nodeSpec.nodeId}
                    href={`#grade-${nodeSpec.nodeId}`}
                    aria-label={`第 ${idx + 1} 题（${statusText}）`}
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
            <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
              {errorMsg}
            </div>
          ) : null}

          {answeredCount === 0 ? (
            <div className="flex flex-col gap-1 rounded-xl border border-[var(--status-info-border)] bg-[var(--status-info-bg)] p-4 text-xs text-[var(--status-info-fg)]">
              <p className="font-semibold">进行中：学生尚未提交作答</p>
              <p>已答 {answeredCount} / 共 {spec.nodes.length} 题；学生逐题提交后刷新页面即可在此批改与回放手写笔迹。</p>
            </div>
          ) : null}

          {spec.nodes.map((nodeSpec, idx) => {
            const nodeView = view.nodes?.[nodeSpec.nodeId];
            if (!nodeView) return null;
            const canRecordVerdict = nodeView.allowedCommands.includes('record_verdict');
            const deliveries = nodeView.attempts?.at(-1)?.deliveries ?? [];
            const primaryItem = nodeSpec.slots[0]?.itemRef
              ? publicItems.get(`${nodeSpec.slots[0].itemRef.itemId}@${nodeSpec.slots[0].itemRef.version}`)
              : undefined;
            const meta = parseQuestionSlotMeta(primaryItem);
            const matching = readMatchingInput(primaryItem, nodeSpec.materialRefs, publicItems);
            const ordering = readOrderingInput(primaryItem);
            const answerLabels = matching ? {
              slot: (id: string) => {
                const slot = matching.slots.find((slot) => slot.id === id);
                return slot ? `第 ${slot.ordinal} 空` : id;
              },
              option: (id: string) => matching.pool.options.find((option) => option.id === id)?.text ?? id,
            } : ordering ? {
              item: (id: string) => ordering.orderingItems?.find((candidate) => candidate.id === id)?.text ?? id,
            } : undefined;
            const currentOutcome = nodeView.feedback?.verdictFields?.outcome;
            const questionMetaRow = attemptMeta?.questions.find(
              (q) => q.questionId === nodeSpec.nodeId || (meta.questionType !== 'matching' && q.no === idx + 1)
            );
            const scratchEvidence = attemptMeta?.questions.find((question) => question.questionId === nodeSpec.nodeId)?.scratchEvidence;
            const annotationTargetId = 'grade-annotation-target-' + nodeSpec.nodeId;
            const refAnswerSummary =
              questionMetaRow?.answers !== null && questionMetaRow?.answers !== undefined
                ? formatQuestionAnswers(questionMetaRow.answers, {
                    mathify: mathifyAiReferenceAnswer,
                    ...(answerLabels ? { labels: answerLabels } : {}),
                  })
                : null;

            const latestBySlot = new Map<SlotId, { readonly deliveryId: DeliveryId; readonly entry: SlotDeliveryEntry }>();
            for (let i = deliveries.length - 1; i >= 0; i--) {
              const d = deliveries[i];
              if (!d) continue;
              for (const entry of d.entries) {
                if (!latestBySlot.has(entry.slotId)) latestBySlot.set(entry.slotId, { deliveryId: d.factId, entry });
              }
            }

            return (
              <section
                id={`grade-${nodeSpec.nodeId}`}
                key={nodeSpec.nodeId}
                className="scroll-mt-20 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]"
              >
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-md bg-foreground px-1.5 text-xs font-semibold text-background tabular-nums">
                      {String(idx + 1).padStart(2, '0')}
                    </span>
                    <span className="text-sm font-semibold" title={nodeSpec.nodeId}>第 {idx + 1} 题</span>
                    <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                      {KERNEL_QUESTION_TYPE_LABELS[meta.questionType] ?? meta.questionType}
                    </span>
                    {questionMetaRow?.knowledge.map((k) => (
                      <span key={k} className="rounded-md bg-muted/70 px-2 py-0.5 text-[11px] text-muted-foreground">{k}</span>
                    ))}
                  </div>
                  {currentOutcome ? (
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                        currentOutcome === 'correct'
                          ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                          : currentOutcome === 'partial'
                            ? 'bg-sky-500/12 text-sky-700 dark:text-sky-300'
                            : 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                      }`}
                    >
                      {OUTCOME_LABELS[String(currentOutcome)] ?? String(currentOutcome)}
                      {typeof nodeView.feedback?.verdictFields?.score === 'number' && (
                        <span className="ml-1.5 tabular-nums">· {nodeView.feedback.verdictFields.score} 分</span>
                      )}
                    </span>
                  ) : (
                    <span className="rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-800 dark:text-amber-300">
                      {deliveries.length > 0 ? '待人工批改' : '未提交'}
                    </span>
                  )}
                </div>

                {nodeSpec.materialRefs.length > 0 ? (
                  <div className="mb-4 space-y-2 rounded-xl border-l-2 border-primary/50 bg-[var(--surface-sunken)]/50 px-4 py-3 text-sm">
                    {nodeSpec.materialRefs.map((mref) => {
                      const item = publicItems.get(`${mref.itemId}@${mref.version}`);
                      return item ? (
                        <div key={`${mref.itemId}@${mref.version}`} className="space-y-1">
                          <p className="text-[11px] font-semibold text-muted-foreground">
                            {item.kind === 'ownclass.lecture' ? '讲义正文' : '关联阅读材料'}
                          </p>
                          {SHARED_BLOCK_REGISTRY.render({ item, mode: 'readonly' })}
                        </div>
                      ) : null;
                    })}
                  </div>
                ) : null}

                <div className="space-y-4">
                  {scratchEvidence ? <KernelSealedScratchpad evidence={scratchEvidence} /> : null}
                  {nodeSpec.slots.map((slot, slotIndex) => {
                    const slotItem = slot.itemRef
                      ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`)
                      : undefined;
                    const sub = latestBySlot.get(slot.slotId);
                    const slotKey = sub ? `${sub.deliveryId}:${slot.slotId}` : '';
                    const lockKey = sub ? `mark:${slotKey}` : '';
                    const effectiveLedger = resolveInitialSlotLedger(
                      slot.slotId,
                      sub?.deliveryId,
                      parsedTeacherReview,
                      nodeView,
                      questionMetaRow,
                      slotKey ? receiptMetaBySlot[slotKey] : undefined,
                    );

                    return (
                      <div key={slot.slotId} className="space-y-3.5">
                        {slotItem ? (
                          <div id={slotIndex === 0 ? annotationTargetId : undefined} className="relative text-sm leading-relaxed">
                            {SHARED_BLOCK_REGISTRY.render({ item: slotItem, mode: 'readonly' })}
                          </div>
                        ) : null}
                        {slotIndex === 0 ? (
                          <TeacherQuestionAnnotation
                            runId={runId} nodeId={nodeSpec.nodeId} client={client} targetId={annotationTargetId}
                          />
                        ) : null}

                        {/* v11 双栏对照批改：左「学生作答与笔迹原稿」 vs 右「参考答案与人工批改」 */}
                        <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
                          <div className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-4">
                            <div className="flex items-center justify-between gap-2 text-xs font-semibold text-foreground">
                              <span>学生正式手写快照与答案</span>
                              {nodeSpec.slots.length > 1 ? (
                                <span className="font-mono text-[11px] font-normal text-muted-foreground">
                                  {slot.slotId}
                                </span>
                              ) : null}
                            </div>
                            {slotIndex === 0 && questionMetaRow?.inkState === 'legacy_unverified' && !questionMetaRow.ink ? (
                              <p role="status" className="text-xs text-muted-foreground">正式手写作答 · 历史原稿待核验</p>
                            ) : null}

                            {!sub ? (
                              <div className="rounded-lg border border-dashed border-[var(--border-hairline)] bg-card px-3 py-3 text-xs text-muted-foreground">
                                学生尚未提交本题作答
                              </div>
                            ) : (() => {
                              const payload =
                                sub.entry.payload.kind === 'reuse_delivery'
                                  ? sub.entry.payload.frozenPayload
                                  : sub.entry.payload;
                              if (payload?.kind === 'artifact_ref') {
                                return payload.ref.driverId === 'ownclass.ink' ? (
                                  <KernelInkViewer
                                    runId={runId}
                                    nodeId={nodeSpec.nodeId}
                                    artifactRef={payload.ref}
                                    client={client}
                                  />
                                ) : (
                                  <div className="rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2 font-mono text-xs">
                                    作答附件 {payload.ref.artifactId}（第 {payload.ref.revision} 版）
                                  </div>
                                );
                              }
                              if (payload?.kind === 'scalar') {
                                const companion = slotIndex === 0 ? submittedInkLocator(questionMetaRow?.ink?.documentUrl, runId, nodeSpec.nodeId) : undefined;
                                return (
                                  <>
                                    <div className="rounded-lg border border-[var(--border-hairline)] bg-card px-3.5 py-2.5 text-sm font-medium text-foreground">
                                      <RichMarkdown
                                        source={formatSubmittedScalarValue(payload.value, meta.questionType, answerLabels)}
                                        className="min-w-0 [&_p]:my-0"
                                      />
                                    </div>
                                    {companion ? (
                                      <KernelInkViewer runId={runId} nodeId={nodeSpec.nodeId} client={client} artifactRef={companion} />
                                    ) : null}
                                  </>
                                );
                              }
                              return (
                                <pre className="overflow-x-auto rounded-lg border border-[var(--border-hairline)] bg-card p-3 font-mono text-xs">
                                  {JSON.stringify(payload, null, 2)}
                                </pre>
                              );
                            })()}
                          </div>

                          <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-4">
                            <KernelTeacherSlotGradingPanel
                              slotId={slot.slotId}
                              deliveryId={sub?.deliveryId}
                              nodeView={nodeView}
                              canRecordVerdict={canRecordVerdict}
                              isPending={Boolean(lockKey && pendingKeys.has(lockKey))}
                              refAnswerSummary={refAnswerSummary}
                              questionMetaRow={questionMetaRow}
                              ledger={effectiveLedger}
                              onGrade={(target, outcome, comment) =>
                                void handleManualGrade(effectiveLedger, target, outcome, comment)
                              }
                              onRevoke={() => {
                                if (sub) void handleRevokeManualGrade(nodeSpec.nodeId, slot.slotId, sub.deliveryId, effectiveLedger);
                              }}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      </div>
    </PageShellContainer>
  );
}
