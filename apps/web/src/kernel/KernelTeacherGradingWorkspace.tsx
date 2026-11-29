/**
 * OwnClass v3 Teacher Manual Grading Workspace (Hardened Split-Pane Editorial Grading Desk)
 *
 * Hardened (Subagent #7 Remediation):
 * - Synchronous `inFlightLocksRef` mutex prevents rapid conflicting verdict submissions.
 * - Full WAI-ARIA landmarks (`<nav aria-label="批改目录">`, descriptive `aria-label` per tile, `role="alert"`).
 */
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import type {
  DeliveryId,
  OperationId,
  ProjectedView,
  RunId,
  SlotDeliveryEntry,
  SlotId,
  VerdictTarget,
} from '@learning-kernel/core';
import {
  parseQuestionSlotMeta,
  type OwnClassKernelClient,
  type PublicRunSpec,
  type RunBootstrapData,
} from '@ownclass/web-sdk';
import { KernelInkViewer } from './KernelInkViewer.js';
import { createReactBlockRegistry } from './react-registries.js';

export interface KernelTeacherGradingWorkspaceProps {
  readonly runId: RunId;
  readonly spec: PublicRunSpec;
  readonly publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>;
  readonly client: OwnClassKernelClient;
  readonly initialView?: ProjectedView | undefined;
}

const SHARED_BLOCK_REGISTRY = createReactBlockRegistry();

function makeStableOpId(prefix: string): OperationId {
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}` as OperationId;
}

export function KernelTeacherGradingWorkspace({
  runId,
  spec,
  publicItems,
  client,
  initialView,
}: KernelTeacherGradingWorkspaceProps) {
  const [view, setView] = useState<ProjectedView | null>(() => (initialView?.runId === runId ? initialView : null));
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const inFlightLocksRef = useRef<Set<string>>(new Set());
  const pendingOpIds = useRef<Map<string, OperationId>>(new Map());
  const activeRunIdRef = useRef<RunId>(runId);

  useEffect(() => {
    activeRunIdRef.current = runId;
    const ac = new AbortController();

    setErrorMsg(null);
    setPendingKeys(new Set());
    inFlightLocksRef.current.clear();
    pendingOpIds.current.clear();

    if (initialView?.runId === runId) {
      setView(initialView);
      return () => ac.abort();
    }
    setView(null);

    void (async () => {
      try {
        const res = await client.getView(runId, ac.signal);
        if (ac.signal.aborted || activeRunIdRef.current !== runId) return;
        if (res.ok) setView(res.value);
        else setErrorMsg(res.error.message);
      } catch (err) {
        if (ac.signal.aborted || activeRunIdRef.current !== runId) return;
        setErrorMsg(err instanceof Error ? err.message : '加载批改视图失败。');
      }
    })();

    return () => ac.abort();
  }, [client, initialView, runId]);

  const handleManualGrade = async (target: Extract<VerdictTarget, { scope: 'slot' }>, outcome: 'correct' | 'incorrect') => {
    const lockKey = `mark:${target.deliveryId}:${target.slotId}`;
    const opMapKey = JSON.stringify([lockKey, target.unitId, target.objectiveId, outcome]);
    if (inFlightLocksRef.current.has(lockKey)) return;
    const capturedRunId = runId;
    inFlightLocksRef.current.add(lockKey);
    setPendingKeys((prev) => new Set(prev).add(lockKey));
    try {
      let opId = pendingOpIds.current.get(opMapKey);
      if (!opId) {
        opId = makeStableOpId('mark');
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
      });
      if (activeRunIdRef.current !== capturedRunId) return;
      if (res.ok) {
        pendingOpIds.current.delete(opMapKey);
        setView(res.value.view);
        setErrorMsg(null);
      } else {
        setErrorMsg(res.error.message);
      }
    } catch (err) {
      if (activeRunIdRef.current !== capturedRunId) return;
      setErrorMsg(err instanceof Error ? err.message : '批改请求异常。');
    } finally {
      inFlightLocksRef.current.delete(lockKey);
      if (activeRunIdRef.current === capturedRunId) {
        setPendingKeys((prev) => {
          const next = new Set(prev);
          next.delete(lockKey);
          return next;
        });
      }
    }
  };

  if (!view) {
    return (
      <div className="mx-auto flex min-h-[60vh] max-w-3xl items-center justify-center p-8 text-sm text-muted-foreground">
        {errorMsg ?? '正在加载教师批改工作区…'}
      </div>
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

  return (
    <div className="space-y-5">
      {/* Sticky Frosted Grading Topbar */}
      <header className="rounded-xl border border-border bg-card shadow-[0_1px_2px_rgba(0,0,0,0.03)]">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <Link
              to="/t/data"
              className="rounded-lg border border-border/80 px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              ← 返回数据页
            </Link>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-semibold tracking-tight sm:text-base">教师批改工作区</h1>
                <span className="rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                  {view.runId}
                </span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
                <span>答对 <b className="text-emerald-600">{correctCount}</b> 题</span>
                <span>答错 <b className="text-rose-600">{wrongCount}</b> 题</span>
                {partialCount > 0 && <span>部分得分 {partialCount} 题</span>}
                <span>待批 <b className="text-amber-600">{pendingCount}</b> 题</span>
                <span>未做 <b className="text-foreground">{unansweredCount}</b> 题</span>
                {view.summary ? (
                  <span className="font-semibold text-foreground">
                    · 达标题数 {view.summary.numerator} / {view.summary.denominator}
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </header>

      <div className="lg:grid lg:grid-cols-[224px_minmax(0,1fr)] lg:items-start lg:gap-6">
        {/* Left Sticky Question Navigator Rail */}
        <aside className="mb-6 lg:sticky lg:top-20 lg:mb-0">
          <nav
            aria-label="批改目录"
            className="rounded-2xl border border-border/80 bg-card p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="text-xs font-semibold tracking-wide text-muted-foreground">批改目录</span>
              <span className="text-[11px] text-muted-foreground tabular-nums">
                {gradedCount}/{spec.nodes.length}
              </span>
            </div>
            <div className="grid grid-cols-5 gap-2 lg:grid-cols-4">
              {spec.nodes.map((nodeSpec, idx) => {
                const nv = view.nodes?.[nodeSpec.nodeId];
                const outcome = nv?.feedback?.verdictFields?.outcome;
                const hasSub = (nv?.attempts?.at(-1)?.deliveries?.length ?? 0) > 0;
                const statusText =
                  outcome === 'correct'
                    ? '已判对'
                    : outcome === 'incorrect'
                      ? '已判错'
                      : outcome === 'partial' ? '部分得分' : hasSub
                        ? '待批改'
                        : '未提交';
                const tone =
                  outcome === 'correct'
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : outcome === 'incorrect'
                      ? 'border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                      : hasSub
                        ? 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        : 'border-border/80 bg-background text-muted-foreground';
                return (
                  <a
                    key={nodeSpec.nodeId}
                    href={`#grade-${nodeSpec.nodeId}`}
                    aria-label={`第 ${idx + 1} 题（${statusText}）`}
                    className={`flex h-9 items-center justify-center rounded-lg border text-xs font-semibold tabular-nums transition-colors ${tone}`}
                  >
                    {String(idx + 1).padStart(2, '0')}
                  </a>
                );
              })}
            </div>
            <div className="mt-4 flex flex-wrap gap-x-3 gap-y-1.5 border-t border-border/60 pt-3 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="h-2 w-2 rounded-full bg-emerald-500" />已判对</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="h-2 w-2 rounded-full bg-rose-500" />已判错</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="h-2 w-2 rounded-full bg-amber-500" />待批改</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="h-2 w-2 rounded-full bg-border" />未交</span>
            </div>
          </nav>
        </aside>

        {/* Right Split-Pane Grading Desk */}
        <main className="space-y-6">
          {errorMsg ? (
            <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
              {errorMsg}
            </div>
          ) : null}

          {answeredCount === 0 ? (
            <div className="flex flex-col gap-1 rounded-xl border border-sky-300/60 bg-sky-50 p-4 text-xs text-sky-800 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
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
            const currentOutcome = nodeView.feedback?.verdictFields?.outcome;

            const latestBySlot = new Map<SlotId, { readonly deliveryId: DeliveryId; readonly entry: SlotDeliveryEntry }>();
            for (let i = deliveries.length - 1; i >= 0; i--) {
              const d = deliveries[i];
              if (!d) continue;
              for (const entry of d.entries) {
                if (!latestBySlot.has(entry.slotId)) {
                  latestBySlot.set(entry.slotId, { deliveryId: d.factId, entry });
                }
              }
            }

            return (
              <section
                id={`grade-${nodeSpec.nodeId}`}
                key={nodeSpec.nodeId}
                className="scroll-mt-24 rounded-2xl border border-border/80 bg-card p-6 shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
              >
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex h-7 min-w-[28px] items-center justify-center rounded-lg bg-foreground px-2 text-xs font-semibold text-background tabular-nums">
                      {String(idx + 1).padStart(2, '0')}
                    </span>
                    <span className="text-sm font-semibold" title={nodeSpec.nodeId}>第 {idx + 1} 题</span>
                    <span className="rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                      {meta.questionType}
                    </span>
                  </div>
                  {currentOutcome ? (
                    <span
                      className={`rounded-md border px-2.5 py-0.5 text-[11px] font-semibold ${
                        currentOutcome === 'correct'
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          : 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                      }`}
                    >
                      当前判定：{String(currentOutcome)}
                      {typeof nodeView.feedback?.verdictFields?.score === 'number' && (
                        <span className="ml-2">本题得分：{nodeView.feedback.verdictFields.score}</span>
                      )}
                    </span>
                  ) : (
                    <span className="rounded-md bg-muted/70 px-2.5 py-0.5 text-[11px] text-muted-foreground">
                      待判定
                    </span>
                  )}
                </div>

                {nodeSpec.materialRefs.length > 0 ? (
                  <div className="mb-4 space-y-2 rounded-xl border-l-2 border-primary/50 bg-muted/30 px-4 py-3 text-sm">
                    {nodeSpec.materialRefs.map((mref) => {
                      const item = publicItems.get(`${mref.itemId}@${mref.version}`);
                      return item ? (
                        <div key={`${mref.itemId}@${mref.version}`}>
                          {SHARED_BLOCK_REGISTRY.render({ item, mode: 'readonly' })}
                        </div>
                      ) : null;
                    })}
                  </div>
                ) : null}

                <div className="space-y-4">
                  {nodeSpec.slots.map((slot) => {
                    const slotItem = slot.itemRef ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : undefined;
                    const sub = latestBySlot.get(slot.slotId);
                    // Preserve the full projected target: lanes compete within a unit, not across units.
                    const projectedUnits = nodeView.feedback?.unitVerdicts;
                    const targets = (projectedUnits ?? []).map(unit => unit.target).filter(
                      (target): target is Extract<VerdictTarget, { scope: 'slot' }> =>
                        target.scope === 'slot' && target.deliveryId === sub?.deliveryId && target.slotId === slot.slotId
                    );
                    if (sub && projectedUnits !== undefined && targets.length === 0 && projectedUnits.length === 0 && !nodeView.hasPendingEval) {
                      targets.push({ scope: 'slot', deliveryId: sub.deliveryId, slotId: slot.slotId, unitId: 'teacher_manual' });
                    }
                    const lockKey = sub ? `mark:${sub.deliveryId}:${slot.slotId}` : '';

                    return (
                      <div
                        key={slot.slotId}
                        className="grid gap-4 xl:grid-cols-[minmax(0,1.25fr)_280px] xl:items-start"
                      >
                        {/* Left Pane: Stem + Student Submission / InkReplay */}
                        <div className="space-y-3 rounded-xl border border-border/70 bg-background p-4">
                          {slotItem ? (
                            <div className="text-sm leading-relaxed">
                              {SHARED_BLOCK_REGISTRY.render({ item: slotItem, mode: 'readonly' })}
                            </div>
                          ) : null}

                          <div className="border-t border-border/60 pt-3">
                            <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                              学生作答（槽位 {slot.slotId}）
                            </div>
                            {!sub ? (
                              <div className="rounded-lg bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
                                学生尚未提交本题作答
                              </div>
                            ) : (() => {
                              const payload =
                                sub.entry.payload.kind === 'reuse_delivery'
                                  ? sub.entry.payload.frozenPayload
                                  : sub.entry.payload;
                              if (payload?.kind === 'artifact_ref') {
                                return payload.ref.driverId === 'ownclass.ink' ? (
                                  <KernelInkViewer runId={runId} artifactRef={payload.ref} client={client} />
                                ) : (
                                  <div className="rounded-lg bg-muted/30 px-3 py-2 font-mono text-xs">
                                    产物引用 {payload.ref.artifactId} (rev {payload.ref.revision})
                                  </div>
                                );
                              }
                              if (payload?.kind === 'scalar') {
                                return (
                                  <div className="rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5 text-sm font-medium">
                                    {String(payload.value || '（空答案）')}
                                  </div>
                                );
                              }
                              return (
                                <pre className="overflow-x-auto rounded-lg bg-muted/30 p-3 font-mono text-xs">
                                  {JSON.stringify(payload, null, 2)}
                                </pre>
                              );
                            })()}
                          </div>
                        </div>

                        {/* Right Pane: Dedicated Manual Rubric Rail */}
                        <div className="space-y-3 rounded-xl border border-border/70 bg-muted/25 p-4">
                          <div className="text-xs font-semibold text-foreground">人工判分操作</div>
                          {!sub ? (
                            <p className="text-xs text-muted-foreground">等待学生提交后即可在此判分。</p>
                          ) : canRecordVerdict && targets.length > 0 ? targets.map(target => (
                            <div key={JSON.stringify([target.unitId, target.objectiveId])} className="space-y-2.5">
                              {targets.length > 1 && <p>评分项：{target.unitId} {target.objectiveId}</p>}
                              <button
                                type="button"
                                disabled={pendingKeys.has(lockKey)}
                                onClick={() => void handleManualGrade(target, 'correct')}
                                className="min-h-[44px] w-full rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white shadow-xs transition-opacity hover:opacity-95 disabled:opacity-50"
                              >
                                判对（manual · 1 分）
                              </button>
                              <button
                                type="button"
                                disabled={pendingKeys.has(lockKey)}
                                onClick={() => void handleManualGrade(target, 'incorrect')}
                                className="min-h-[44px] w-full rounded-xl bg-rose-600 px-4 text-xs font-semibold text-white shadow-xs transition-opacity hover:opacity-95 disabled:opacity-50"
                              >
                                判错（manual · 0 分）
                              </button>
                              <p className="text-[11px] leading-relaxed text-muted-foreground">
                                判分结果会实时写入内核事件日志并同步更新错题本投影。
                              </p>
                            </div>
                          )) : (
                            <p className="text-xs text-muted-foreground">当前没有可手动录分的评分项。</p>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </main>
      </div>
    </div>
  );
}
