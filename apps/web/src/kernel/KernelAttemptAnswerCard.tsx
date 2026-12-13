import type { NodeId, ProjectedNodeView, ProjectedView } from '@learning-kernel/core';
import { parseQuestionSlotMeta, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import {
  isGradeableDeliveryPayload,
  selectEffectiveNodeDelivery,
  studentAnswerFromScalar,
} from '@tutor/contract';
import { X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { z } from 'zod';
import type { QuestionPillItem, QuestionPillStatus } from '@/components/patterns/QuestionPillStrip';
import { Button } from '@/components/ui/button';
import {
  classifySettledNodeOutcome,
  extractScalarDraftsFromView,
  resolveQuestionPillStatus,
  type SettledReviewOverrideInput,
} from './kernel-attempt-formatters.js';
import { hasActiveInkStrokes, type KernelDraftJournalController } from './kernel-draft-journal.js';
import { fixedOrderingScalar } from './OrderingSlotInput.js';
import { countInlineStemBlanks } from './slot-input-renderers.js';

export type AnswerCardFilterKey =
  | 'all'
  | 'unanswered'
  | 'answered'
  | 'flagged'
  | 'unsure'
  | 'wrong_or_pending';

export interface AnswerCardQuestionItem {
  readonly nodeId: string;
  readonly index: number;
  readonly status: QuestionPillStatus;
  readonly statusLabel: string;
  readonly completionState: 'empty' | 'partial' | 'filled';
  readonly completionLabel: string;
  readonly answered: boolean;
  readonly submitted: boolean;
  readonly outcome?: 'correct' | 'incorrect' | 'pending' | undefined;
  readonly flagged: boolean;
  readonly unsure: boolean;
  readonly current: boolean;
}

export type AnswerCardDraftSnapshot = Pick<
  KernelDraftJournalController,
  'scalarDrafts' | 'inkDrafts' | 'frozenInk' | 'dirtyInkKeys'
>;

const settledReviewCandidateSchema = z.object({
  teacherMark: z.enum(['correct', 'wrong', 'incorrect', 'partial']).nullable().optional(),
  selfReview: z
    .union([
      z.enum(['correct', 'wrong', 'incorrect']),
      z.object({ verdict: z.enum(['correct', 'wrong', 'incorrect']) }),
    ])
    .nullable()
    .optional(),
});

export function resolveNodeSettledReviewEntry(input: {
  readonly nodeId: string;
  readonly nodeView: ProjectedNodeView | undefined;
  readonly gradingPolicy?: string | undefined;
  readonly releasedReviews?: unknown;
  readonly reviewFact?: unknown;
}): SettledReviewOverrideInput | undefined {
  let teacherMark: SettledReviewOverrideInput['teacherMark'];
  let selfReview: SettledReviewOverrideInput['selfReview'];

  const applyCandidate = (raw: unknown): void => {
    const parsed = settledReviewCandidateSchema.safeParse(raw);
    if (!parsed.success) return;
    if (teacherMark == null && parsed.data.teacherMark != null) {
      teacherMark = parsed.data.teacherMark;
    }
    if (selfReview == null && parsed.data.selfReview != null) {
      selfReview = parsed.data.selfReview;
    }
  };

  if (typeof input.releasedReviews === 'object' && input.releasedReviews !== null) {
    applyCandidate(Reflect.get(input.releasedReviews, input.nodeId));
  }
  if (input.nodeView?.feedback) {
    applyCandidate(Reflect.get(input.nodeView.feedback, 'review'));
  }
  if (input.reviewFact !== undefined) {
    applyCandidate(input.reviewFact);
  }

  if (teacherMark == null && selfReview == null) {
    const rawOutcome = input.nodeView?.feedback?.verdictFields?.outcome;
    if (input.gradingPolicy === 'manual_only') {
      if (rawOutcome === 'correct') teacherMark = 'correct';
      else if (rawOutcome === 'incorrect' || rawOutcome === 'wrong' || rawOutcome === 'partial') {
        teacherMark = 'wrong';
      }
    } else if (input.gradingPolicy === 'reference_self') {
      if (rawOutcome === 'correct') selfReview = 'correct';
      else if (rawOutcome === 'incorrect' || rawOutcome === 'wrong') selfReview = 'wrong';
      else if (rawOutcome === 'partial') teacherMark = 'partial';
    }
  }

  if (teacherMark == null && selfReview == null) return undefined;
  return {
    ...(teacherMark != null ? { teacherMark } : {}),
    ...(selfReview != null ? { selfReview } : {}),
  };
}

export function hasNonBlankNodeDelivery(nodeView: ProjectedNodeView | undefined): boolean {
  const deliveries = nodeView?.attempts?.at(-1)?.deliveries;
  if (!deliveries || deliveries.length === 0) return false;
  const latestBySlot = new Map<string, (typeof deliveries)[number]['entries'][number]['payload']>();
  for (let i = deliveries.length - 1; i >= 0; i--) {
    const delivery = deliveries[i];
    if (!delivery) continue;
    for (const entry of delivery.entries) {
      if (!latestBySlot.has(entry.slotId)) {
        latestBySlot.set(entry.slotId, entry.payload);
      }
    }
  }
  for (const payload of latestBySlot.values()) {
    if (isGradeableDeliveryPayload(payload)) return true;
  }
  return false;
}

function slotHasSealedInk(
  slot: PublicRunSpec['nodes'][number]['slots'][number],
  nodeView: ProjectedNodeView | undefined,
): boolean {
  if (!slot.acceptKinds.includes('artifact_ref') || slot.artifactDriverId !== 'ownclass.ink') {
    return false;
  }
  const effective = selectEffectiveNodeDelivery(nodeView);
  if (effective) {
    const entry = effective.entries.find((e) => e.slotId === slot.slotId);
    if (entry) {
      const payload = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
      return payload?.kind === 'artifact_ref';
    }
  }
  const deliveries = nodeView?.attempts?.at(-1)?.deliveries ?? [];
  for (let i = deliveries.length - 1; i >= 0; i--) {
    const delivery = deliveries[i];
    if (!delivery) continue;
    for (const entry of delivery.entries) {
      if (entry.slotId !== slot.slotId) continue;
      const payload = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
      return payload?.kind === 'artifact_ref';
    }
  }
  return false;
}

function slotHasEffectiveInk(
  nodeSpec: PublicRunSpec['nodes'][number],
  slot: PublicRunSpec['nodes'][number]['slots'][number],
  nodeView: ProjectedNodeView | undefined,
  drafts: AnswerCardDraftSnapshot,
  readOnly = false,
): boolean {
  if (!slot.acceptKinds.includes('artifact_ref') || slot.artifactDriverId !== 'ownclass.ink') {
    return false;
  }
  if (readOnly) {
    return slotHasSealedInk(slot, nodeView);
  }
  const key = `${nodeSpec.nodeId}:${slot.slotId}`;
  const localInkPresent = Boolean(drafts.frozenInk[key] || hasActiveInkStrokes(drafts.inkDrafts[key]));
  if (drafts.dirtyInkKeys.has(key)) return localInkPresent;
  if (localInkPresent) return true;
  return slotHasSealedInk(slot, nodeView);
}

export function nodeHasEffectiveAnswer(
  nodeSpec: PublicRunSpec['nodes'][number],
  nodeView: ProjectedNodeView | undefined,
  deliveredScalars: Readonly<Record<string, string>>,
  publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>,
  drafts: AnswerCardDraftSnapshot,
  readOnly = false,
): boolean {
  if (readOnly) {
    return hasNonBlankNodeDelivery(nodeView);
  }
  return nodeSpec.slots.some((slot) => {
    const key = `${nodeSpec.nodeId}:${slot.slotId}`;
    if (slot.acceptKinds.includes('scalar')) {
      const item = slot.itemRef ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : undefined;
      const effectiveScalar = fixedOrderingScalar(item) ?? drafts.scalarDrafts[key] ?? deliveredScalars[key] ?? '';
      if (effectiveScalar.trim().length > 0) return true;
    }
    if (slotHasEffectiveInk(nodeSpec, slot, nodeView, drafts, false)) {
      return true;
    }
    return false;
  });
}

const FINAL_ANSWER_INK_TYPES = new Set(['solve', 'apply', 'find-error']);

export function resolveNodeCompletion(
  nodeSpec: PublicRunSpec['nodes'][number],
  nodeView: ProjectedNodeView | undefined,
  deliveredScalars: Readonly<Record<string, string>>,
  publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>,
  drafts: AnswerCardDraftSnapshot,
  readOnly = false,
): { readonly state: 'empty' | 'partial' | 'filled'; readonly label: string } {
  const primaryRef = nodeSpec.slots[0]?.itemRef;
  const primaryItem = primaryRef ? publicItems.get(`${primaryRef.itemId}@${primaryRef.version}`) : undefined;
  const qType = parseQuestionSlotMeta(primaryItem).questionType;
  const rawPayload =
    typeof primaryItem?.publicPayload === 'object' && primaryItem.publicPayload !== null
      ? (primaryItem.publicPayload as Record<string, unknown>)
      : undefined;
  const stemMd = typeof rawPayload?.['stemMd'] === 'string' ? rawPayload['stemMd'] : '';

  let scalarValue = '';
  let hasInk = false;
  for (const slot of nodeSpec.slots) {
    const key = `${nodeSpec.nodeId}:${slot.slotId}`;
    if (slot.acceptKinds.includes('scalar')) {
      const item = slot.itemRef ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : undefined;
      const val = readOnly
        ? (deliveredScalars[key] ?? '')
        : (fixedOrderingScalar(item) ?? drafts.scalarDrafts[key] ?? deliveredScalars[key] ?? '');
      if (val.trim().length > 0 && scalarValue.length === 0) scalarValue = val;
    }
    if (slotHasEffectiveInk(nodeSpec, slot, nodeView, drafts, readOnly)) {
      hasInk = true;
    }
  }

  const multiSlotResolvers: Readonly<
    Record<string, () => { readonly state: 'empty' | 'partial' | 'filled'; readonly label: string } | null>
  > = {
    fill: () => {
      const blankCount = Math.max(1, countInlineStemBlanks(stemMd));
      if (blankCount <= 1) return null;
      if (scalarValue.trim().length === 0) return { state: 'empty', label: readOnly ? '未作答' : '未填写' };
      const parsed = studentAnswerFromScalar('fill', scalarValue);
      const values = parsed ? parsed.values : [scalarValue];
      const filledCount = values.slice(0, blankCount).filter((v) => v.trim().length > 0).length;
      if (filledCount <= 0) return { state: 'empty', label: readOnly ? '未作答' : '未填写' };
      if (filledCount < blankCount) return { state: 'partial', label: `已填 ${filledCount}/${blankCount} 空` };
      return { state: 'filled', label: '已填写' };
    },
    matching: () => {
      if (!Array.isArray(rawPayload?.['matchingSlots'])) return null;
      const totalSlots = rawPayload['matchingSlots'].length;
      if (totalSlots <= 1) return null;
      if (scalarValue.trim().length === 0) return { state: 'empty', label: readOnly ? '未作答' : '未填写' };
      const parsed = studentAnswerFromScalar('matching', scalarValue);
      const filledCount = parsed
        ? Object.values(parsed.pairs).filter((v) => typeof v === 'string' && v.trim().length > 0).length
        : 0;
      if (filledCount <= 0) return { state: 'empty', label: readOnly ? '未作答' : '未填写' };
      if (filledCount < totalSlots) return { state: 'partial', label: `已填 ${filledCount}/${totalSlots} 空` };
      return { state: 'filled', label: '已填写' };
    },
  };
  const multiSlotResolved = multiSlotResolvers[qType]?.();
  if (multiSlotResolved) return multiSlotResolved;

  if (FINAL_ANSWER_INK_TYPES.has(qType)) {
    if (scalarValue.trim().length > 0) return { state: 'filled', label: '已填写' };
    if (hasInk) return { state: 'partial', label: '已写过程，未填最终答案' };
    return { state: 'empty', label: readOnly ? '未作答' : '未填写' };
  }

  if (scalarValue.trim().length > 0 || hasInk) {
    return { state: 'filled', label: '已填写' };
  }
  return { state: 'empty', label: readOnly ? '未作答' : '未填写' };
}

function readNodeGradingPolicy(
  nodeSpec: PublicRunSpec['nodes'][number],
  publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>,
): string | undefined {
  const ref = nodeSpec.slots[0]?.itemRef;
  const item = ref ? publicItems.get(`${ref.itemId}@${ref.version}`) : undefined;
  const payload =
    typeof item?.publicPayload === 'object' && item.publicPayload !== null && !Array.isArray(item.publicPayload)
      ? (item.publicPayload as Record<string, unknown>)
      : null;
  return typeof payload?.['gradingPolicy'] === 'string' ? payload['gradingPolicy'] : undefined;
}

export function buildQuestionStatusItems(
  spec: PublicRunSpec,
  view: ProjectedView,
  publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>,
  drafts: AnswerCardDraftSnapshot,
  focusedNodeId: NodeId | undefined,
  readOnly: boolean,
  flagged: ReadonlySet<string>,
  unsure: ReadonlySet<string>,
  layoutMode: 'single' | 'list',
  answersReleased?: boolean,
  releasedReviews?: unknown,
  reviewFactByNodeId?: ReadonlyMap<string, unknown>,
): { readonly pills: QuestionPillItem[]; readonly cards: AnswerCardQuestionItem[] } {
  const deliveredScalars = extractScalarDraftsFromView(view);
  const hasAnyNodeFeedback = spec.nodes.some((n) => view.nodes?.[n.nodeId]?.feedback !== undefined);
  const effectiveAnswersReleased = answersReleased !== undefined ? answersReleased : hasAnyNodeFeedback;
  const pills: QuestionPillItem[] = [];
  const cards: AnswerCardQuestionItem[] = [];
  spec.nodes.forEach((nodeSpec, idx) => {
    const nv = view.nodes?.[nodeSpec.nodeId];
    const submitted = hasNonBlankNodeDelivery(nv);
    const answered = readOnly
      ? submitted
      : (submitted || nodeHasEffectiveAnswer(nodeSpec, nv, deliveredScalars, publicItems, drafts, false));
    const completion = resolveNodeCompletion(nodeSpec, nv, deliveredScalars, publicItems, drafts, readOnly);
    const effectiveCompletionState =
      completion.state === 'empty' && submitted ? ('filled' as const) : completion.state;
    const effectiveCompletionLabel =
      completion.state === 'empty' && submitted ? '已填写' : completion.label;

    let outcome: AnswerCardQuestionItem['outcome'];
    let resolved: { readonly status: QuestionPillStatus; readonly statusText: string };

    if (readOnly) {
      const isBlindNode =
        view.summary !== undefined && !effectiveAnswersReleased && nv?.feedback === undefined;
      const gradingPolicy = readNodeGradingPolicy(nodeSpec, publicItems);
      const reviewEntry = resolveNodeSettledReviewEntry({
        nodeId: nodeSpec.nodeId,
        nodeView: nv,
        gradingPolicy,
        releasedReviews,
        reviewFact: reviewFactByNodeId?.get(nodeSpec.nodeId),
      });
      const settledKind = classifySettledNodeOutcome({
        nodeView: nv,
        readOnly: true,
        answersReleased: effectiveAnswersReleased,
        isBlindNode,
        gradingPolicy,
        reviewEntry,
      });
      switch (settledKind) {
        case 'correct':
          outcome = 'correct';
          resolved = { status: 'correct', statusText: '回答正确' };
          break;
        case 'wrong':
          outcome = 'incorrect';
          resolved = { status: 'incorrect', statusText: '待订正' };
          break;
        case 'pending_teacher':
          outcome = 'pending';
          resolved = { status: 'pending', statusText: '待老师批改' };
          break;
        case 'pending_self_review':
          outcome = undefined;
          resolved = { status: 'pending', statusText: '待自评' };
          break;
        case 'unanswered':
          outcome = undefined;
          resolved = { status: 'empty', statusText: '未作答' };
          break;
        case 'unreleased':
        case 'blind_hidden':
          outcome = undefined;
          resolved = submitted
            ? { status: 'submitted', statusText: '已提交' }
            : { status: 'empty', statusText: '未作答' };
          break;
      }
    } else {
      const rawOutcome = nv?.feedback?.verdictFields?.outcome;
      const nodeUnlocked = nv?.feedback !== undefined;
      outcome =
        rawOutcome === 'correct'
          ? 'correct'
          : submitted &&
              typeof rawOutcome === 'string' &&
              ['incorrect', 'partial', 'incomplete', 'uncertain', 'unscorable'].includes(rawOutcome)
            ? 'incorrect'
            : rawOutcome === 'pending' || rawOutcome === 'pending_review' || (submitted && nv?.hasPendingEval && nodeUnlocked)
              ? 'pending'
              : undefined;
      resolved =
        outcome === 'pending'
          ? { status: 'pending' as const, statusText: '待老师批改' }
          : resolveQuestionPillStatus(
              submitted || rawOutcome === 'correct' ? rawOutcome : undefined,
              submitted,
              effectiveCompletionState,
              effectiveCompletionLabel,
            );
    }

    const isFlagged = flagged.has(nodeSpec.nodeId);
    const isUnsure = unsure.has(nodeSpec.nodeId);
    const current = focusedNodeId === nodeSpec.nodeId;
    pills.push({
      id: nodeSpec.nodeId,
      index: idx,
      ...(layoutMode === 'list' ? { href: `#node-${nodeSpec.nodeId}` } : {}),
      ariaLabel: `第 ${idx + 1} 题（${resolved.statusText}）`,
      current,
      status: resolved.status,
      flagged: isFlagged,
      unsure: isUnsure,
    });
    cards.push({
      nodeId: nodeSpec.nodeId,
      index: idx,
      status: resolved.status,
      statusLabel: resolved.statusText,
      completionState: effectiveCompletionState,
      completionLabel: effectiveCompletionLabel,
      answered,
      submitted,
      outcome,
      flagged: isFlagged,
      unsure: isUnsure,
      current,
    });
  });
  return { pills, cards };
}

export interface KernelAttemptAnswerCardProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly items: readonly AnswerCardQuestionItem[];
  readonly readOnly: boolean;
  readonly onSelectQuestion: (nodeId: string) => void;
  readonly onJumpNextUnanswered: () => void;
  readonly onRequestSubmit?: (() => void) | undefined;
  readonly autoNextOnChoice?: boolean | undefined;
  readonly onToggleAutoNextOnChoice?: ((next: boolean) => void) | undefined;
  readonly keyboardShortcuts?: boolean | undefined;
  readonly onToggleKeyboardShortcuts?: ((next: boolean) => void) | undefined;
}

const FILTER_TABS: readonly { readonly key: AnswerCardFilterKey; readonly label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'unanswered', label: '未答' },
  { key: 'answered', label: '已答' },
  { key: 'flagged', label: '待检查' },
  { key: 'unsure', label: '不会' },
  { key: 'wrong_or_pending', label: '错题或待批' },
];

function matchesFilter(item: AnswerCardQuestionItem, filter: AnswerCardFilterKey): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'unanswered':
      return !item.answered;
    case 'answered':
      return item.answered;
    case 'flagged':
      return item.flagged;
    case 'unsure':
      return item.unsure;
    case 'wrong_or_pending':
      return item.outcome === 'incorrect' || item.outcome === 'pending';
  }
}

function resolveGridCellTone(item: AnswerCardQuestionItem): string {
  if (item.current) return 'border-primary bg-primary font-semibold text-primary-foreground ring-2 ring-primary/30';
  switch (item.status) {
    case 'correct':
      return 'border-[var(--status-success-border)] bg-[var(--status-success-bg)] font-semibold text-[var(--status-success-fg)] hover:opacity-90';
    case 'incorrect':
      return 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] font-semibold text-[var(--status-danger-fg)] hover:opacity-90';
    case 'pending':
      return 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] font-semibold text-[var(--status-warning-fg)]';
    case 'submitted':
    case 'answered':
      return 'border-primary bg-primary font-semibold text-primary-foreground hover:opacity-95';
    case 'partial':
      return 'border-primary bg-primary/10 font-medium text-primary hover:bg-primary/15';
    case 'empty':
    default:
      return 'border-[var(--border-hairline)] bg-card font-medium text-foreground hover:border-[var(--border-control)]';
  }
}

function buildItemAriaLabel(item: AnswerCardQuestionItem): string {
  const tags = [item.statusLabel];
  if (item.flagged) tags.push('待检查');
  if (item.unsure) tags.push('不会');
  return `第 ${item.index + 1} 题（${tags.join('，')}）`;
}

export function KernelAttemptAnswerCard({
  open,
  onClose,
  items,
  readOnly,
  onSelectQuestion,
  onJumpNextUnanswered,
  onRequestSubmit,
  autoNextOnChoice,
  onToggleAutoNextOnChoice,
  keyboardShortcuts,
  onToggleKeyboardShortcuts,
}: KernelAttemptAnswerCardProps) {
  const [activeFilter, setActiveFilter] = useState<AnswerCardFilterKey>('all');

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open]);

  const counts = useMemo(() => {
    const map: Record<AnswerCardFilterKey, number> = {
      all: items.length, unanswered: 0, answered: 0, flagged: 0, unsure: 0, wrong_or_pending: 0,
    };
    for (const item of items) {
      if (item.answered) map.answered += 1;
      else map.unanswered += 1;
      if (item.flagged) map.flagged += 1;
      if (item.unsure) map.unsure += 1;
      if (item.outcome === 'incorrect' || item.outcome === 'pending') map.wrong_or_pending += 1;
    }
    return map;
  }, [items]);

  const filteredItems = useMemo(() => items.filter((item) => matchesFilter(item, activeFilter)), [activeFilter, items]);

  if (!open) return null;

  return (
    <div
      data-slot="kernel-answer-card-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 sm:items-stretch sm:justify-end"
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label="答题卡"
        className="flex max-h-[86vh] w-full flex-col rounded-t-2xl border-t border-[var(--border-subtle)] bg-card text-card-foreground shadow-[var(--overlay-shadow)] sm:h-full sm:max-h-none sm:w-[400px] sm:rounded-none sm:border-t-0 sm:border-l"
      >
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-4 py-3">
          <div>
            <h2 className="text-base font-semibold text-foreground">答题卡</h2>
            <p className="text-xs text-muted-foreground tabular-nums">
              共 {items.length} 题 · 已答 {counts.answered} · 未答 {counts.unanswered}
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭答题卡"
            onClick={onClose}
            className="inline-flex size-11 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
          >
            <X aria-hidden className="size-4" />
          </button>
        </div>

        <div className="space-y-3 border-b border-[var(--border-hairline)] px-4 py-3">
          <div role="group" aria-label="答题卡状态筛选" className="flex flex-wrap items-center gap-1.5">
            {FILTER_TABS.map(({ key, label }) => {
              const selected = activeFilter === key;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setActiveFilter(key)}
                  className={`inline-flex min-h-11 items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium tabular-nums transition-colors ${
                    selected
                      ? 'border-primary bg-[var(--surface-selected)] font-semibold text-foreground'
                      : 'border-[var(--border-hairline)] bg-[var(--surface-subtle)]/65 text-muted-foreground hover:bg-card hover:text-foreground'
                  }`}
                >
                  <span>{label}</span>
                  <span className="text-[11px] opacity-80">({counts[key]})</span>
                </button>
              );
            })}
          </div>

          <div aria-label="答题卡图例" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-muted-foreground">
            <span>○ 未填写</span>
            <span>◐ 部分填写</span>
            <span>● 已填写</span>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {filteredItems.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">当前筛选条件下没有对应题目</p>
          ) : (
            <div role="group" aria-label="答题卡题号网格" className="grid grid-cols-5 gap-2.5">
              {filteredItems.map((item) => (
                <button
                  key={item.nodeId}
                  type="button"
                  aria-label={buildItemAriaLabel(item)}
                  aria-current={item.current ? 'location' : undefined}
                  onClick={() => {
                    onSelectQuestion(item.nodeId);
                    onClose();
                  }}
                  className={`relative inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl border text-sm tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring/45 focus-visible:outline-none ${resolveGridCellTone(item)}`}
                >
                  <span>{item.index + 1}</span>
                  {item.flagged ? (
                    <span aria-hidden="true" title="待检查" className="absolute -top-1 -right-1 size-2.5 rounded-full border border-card bg-[var(--status-warning-fg)]" />
                  ) : null}
                  {item.unsure ? (
                    <span aria-hidden="true" title="不会" className="absolute -bottom-1 -right-1 inline-flex size-4 items-center justify-center rounded-full border border-card bg-[var(--status-info-bg)] text-[10px] font-bold text-[var(--status-info-fg)]">?</span>
                  ) : null}
                </button>
              ))}
            </div>
          )}
        </div>

        {!readOnly && (onToggleAutoNextOnChoice || onToggleKeyboardShortcuts) ? (
          <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40 px-4 py-2 text-xs">
            {onToggleAutoNextOnChoice ? (
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-foreground">
                <input type="checkbox" checked={Boolean(autoNextOnChoice)} onChange={(e) => onToggleAutoNextOnChoice(e.target.checked)} className="size-4 accent-primary" />
                <span>单选点选后自动切下一题</span>
              </label>
            ) : null}
            {onToggleKeyboardShortcuts ? (
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-foreground">
                <input type="checkbox" checked={keyboardShortcuts !== false} onChange={(e) => onToggleKeyboardShortcuts(e.target.checked)} className="size-4 accent-primary" />
                <span>左右方向键切题</span>
              </label>
            ) : null}
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-2.5 border-t border-[var(--border-hairline)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <Button
            type="button"
            variant="outline"
            disabled={counts.unanswered === 0}
            onClick={() => {
              onJumpNextUnanswered();
              onClose();
            }}
            className="min-h-11 flex-1"
          >
            跳至下一未答
          </Button>
          {!readOnly && onRequestSubmit ? (
            <Button
              type="button"
              onClick={() => {
                onClose();
                onRequestSubmit();
              }}
              className="min-h-11 flex-1"
            >
              交卷
            </Button>
          ) : null}
        </div>
      </section>
    </div>
  );
}
