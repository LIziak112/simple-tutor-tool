import type { NodeId, ProjectedNodeView, ProjectedView, RunId } from '@learning-kernel/core';
import { parseQuestionSlotMeta, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import {
  isGradeableDeliveryPayload,
  materialPublicSchema,
  questionPublicSchema,
  selectEffectiveNodeDelivery,
  studentAnswerFromScalar,
} from '@tutor/contract';
import { expandSelectionIds } from '@tutor/md-dsl';
import { z } from 'zod';
import type { QuestionPillItem, QuestionPillStatus } from '@/components/patterns/QuestionPillStrip';
import { getAnnotationSyncStatus, getNodeActiveAnnotationFlag } from './annotation-sync-registry.js';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';
import { readStoredScratchStrokeCount } from './KernelScratchpadPanel.js';
import {
  classifySettledNodeOutcome,
  extractScalarDraftsFromView,
  resolveQuestionPillStatus,
  type SettledReviewOverrideInput,
} from './kernel-attempt-formatters.js';
import { hasActiveInkStrokes, type KernelDraftJournalController } from './kernel-draft-journal.js';
import { questionAnnotationDraftKey } from './kernel-evidence-flushers.js';
import { kernelEvidenceSyncLedger } from './kernel-evidence-sync-ledger.js';
import { fixedOrderingScalar } from './OrderingSlotInput.js';
import { countInlineStemBlanks, readMatchingInput } from './slot-input-renderers.js';

export type AnswerCardFilterKey =
  | 'all'
  | 'unanswered'
  | 'partial'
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
  readonly hasScratch?: boolean | undefined;
  readonly hasAnnotation?: boolean | undefined;
}

export type AnswerCardDraftSnapshot = Pick<
  KernelDraftJournalController,
  'scalarDrafts' | 'inkDrafts' | 'frozenInk' | 'dirtyInkKeys'
>;

export interface BuildQuestionStatusExtraOptions {
  readonly localScope?: string | undefined;
  readonly runId?: RunId | string | undefined;
  readonly sealedScratchNodeIds?: ReadonlySet<string> | undefined;
}

const orderingCompletionSchema = questionPublicSchema.pick({
  orderingItems: true,
  sortableCount: true,
});

const matchingRefsFallbackSchema = questionPublicSchema.pick({
  matchingSlots: true,
  materialRefs: true,
});

const settledReviewCandidateSchema = z.object({
  teacherMark: z.enum(['correct', 'wrong', 'incorrect', 'partial']).nullable().optional(),
  selfReviewAllowed: z.boolean().optional(),
  selfReview: z
    .union([
      z.enum(['correct', 'wrong', 'incorrect']),
      z.object({ verdict: z.enum(['correct', 'wrong', 'incorrect']) }),
    ])
    .nullable()
    .optional(),
});

const HANDWRITTEN_FINAL_TYPES = new Set(['solve', 'apply', 'find-error', 'final']);

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function hasActiveStrokeList(rawStrokes: unknown): boolean {
  if (!Array.isArray(rawStrokes)) return false;
  return rawStrokes.some(
    (s) =>
      isPlainRecord(s) &&
      s['deleted'] !== true &&
      Array.isArray(s['points']) &&
      s['points'].length > 0,
  );
}

export function readStoredAnnotationIndicator(
  localScope: string | undefined,
  runId: string | undefined,
  nodeId: string,
): boolean {
  if (!runId) return false;
  const activeFlag = getNodeActiveAnnotationFlag(runId, nodeId, localScope);
  const liveActive = activeFlag === true;
  const hasLiveUnsynced =
    activeFlag === undefined &&
    getAnnotationSyncStatus(runId, nodeId, localScope) !== 'synced';
  if (!localScope) return liveActive || hasLiveUnsynced;
  try {
    const key = questionAnnotationDraftKey(localScope, runId, nodeId);
    const raw = inkDraftVault.readSync(key);
    if (!raw) return liveActive || hasLiveUnsynced;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return false;
    const pending = isPlainRecord(parsed['pending']) ? parsed['pending'] : null;
    const pendingDraft = pending && isPlainRecord(pending['draft']) ? pending['draft'] : null;
    if (pendingDraft) {
      return (
        liveActive ||
        hasActiveStrokeList(pendingDraft['strokes']) ||
        (Array.isArray(pendingDraft['marks']) && pendingDraft['marks'].length > 0)
      );
    }
    const confirmed = isPlainRecord(parsed['confirmed']) ? parsed['confirmed'] : null;
    if (confirmed) {
      return (
        liveActive ||
        hasActiveStrokeList(confirmed['strokes']) ||
        (Array.isArray(confirmed['marks']) && confirmed['marks'].length > 0)
      );
    }
    return (
      liveActive ||
      hasActiveStrokeList(parsed['strokes']) ||
      (Array.isArray(parsed['marks']) && parsed['marks'].length > 0)
    );
  } catch {
    return liveActive || hasLiveUnsynced;
  }
}

export function resolveNodeSettledReviewEntry(input: {
  readonly nodeId: string;
  readonly nodeView: ProjectedNodeView | undefined;
  readonly gradingPolicy?: string | undefined;
  readonly releasedReviews?: unknown;
}): SettledReviewOverrideInput | undefined {
  if (isPlainRecord(input.releasedReviews) && Object.hasOwn(input.releasedReviews, input.nodeId)) {
    const parsed = settledReviewCandidateSchema.safeParse(input.releasedReviews[input.nodeId]);
    if (
      parsed.success &&
      (parsed.data.teacherMark !== undefined ||
        parsed.data.selfReview !== undefined ||
        parsed.data.selfReviewAllowed !== undefined)
    ) {
      return {
        ...(parsed.data.teacherMark !== undefined ? { teacherMark: parsed.data.teacherMark } : {}),
        ...(parsed.data.selfReviewAllowed !== undefined
          ? { selfReviewAllowed: parsed.data.selfReviewAllowed }
          : {}),
        ...(parsed.data.selfReview !== undefined ? { selfReview: parsed.data.selfReview } : {}),
      };
    }
  }

  let teacherMark: SettledReviewOverrideInput['teacherMark'];
  let selfReview: SettledReviewOverrideInput['selfReview'];
  let selfReviewAllowed: SettledReviewOverrideInput['selfReviewAllowed'];

  if (input.nodeView?.feedback) {
    const parsed = settledReviewCandidateSchema.safeParse(
      Reflect.get(input.nodeView.feedback, 'review'),
    );
    if (parsed.success) {
      teacherMark = parsed.data.teacherMark;
      selfReview = parsed.data.selfReview;
      selfReviewAllowed = parsed.data.selfReviewAllowed;
    }
  }

  if (teacherMark == null && selfReview == null) {
    const rawOutcome = input.nodeView?.feedback?.verdictFields?.outcome;
    if (input.gradingPolicy === 'manual_only') {
      if (rawOutcome === 'correct') teacherMark = 'correct';
      else if (rawOutcome === 'incorrect' || rawOutcome === 'wrong' || rawOutcome === 'partial') {
        teacherMark = 'wrong';
      }
    } else if (input.gradingPolicy === 'reference_self' && selfReview === undefined) {
      if (rawOutcome === 'correct') selfReview = 'correct';
      else if (rawOutcome === 'incorrect' || rawOutcome === 'wrong') selfReview = 'wrong';
      else if (rawOutcome === 'partial') teacherMark = 'partial';
    }
  }

  if (teacherMark === undefined && selfReview === undefined && selfReviewAllowed === undefined) {
    return undefined;
  }
  return {
    ...(teacherMark !== undefined ? { teacherMark } : {}),
    ...(selfReviewAllowed !== undefined ? { selfReviewAllowed } : {}),
    ...(selfReview !== undefined ? { selfReview } : {}),
  };
}

export function hasNonBlankNodeDelivery(nodeView: ProjectedNodeView | undefined): boolean {
  const deliveries = nodeView?.attempts?.at(-1)?.deliveries;
  if (!deliveries || deliveries.length === 0) return false;
  const latestBySlot = new Map<string, (typeof deliveries)[number]['entries'][number]['payload']>();
  for (let i = deliveries.length - 1; i >= 0; i--) {
    const delivery = deliveries[i];
    if (!delivery) continue;
    if (isPlainRecord(Reflect.get(delivery, 'companionInk'))) {
      return true;
    }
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

function slotAcceptsFormalInk(
  slot: PublicRunSpec['nodes'][number]['slots'][number],
  allowHandwrittenFallback: boolean,
): boolean {
  if (slot.acceptKinds.includes('artifact_ref') && slot.artifactDriverId === 'ownclass.ink') {
    return true;
  }
  return slot.artifactDriverId === 'ownclass.ink' || allowHandwrittenFallback;
}

function slotHasSealedInk(
  slot: PublicRunSpec['nodes'][number]['slots'][number],
  nodeView: ProjectedNodeView | undefined,
  allowHandwrittenFallback = false,
): boolean {
  if (!slotAcceptsFormalInk(slot, allowHandwrittenFallback)) {
    return false;
  }
  const effective = selectEffectiveNodeDelivery(nodeView);
  if (effective) {
    if (isPlainRecord(Reflect.get(effective, 'companionInk'))) return true;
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
    if (isPlainRecord(Reflect.get(delivery, 'companionInk'))) return true;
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
  allowHandwrittenFallback = false,
): boolean {
  if (!slotAcceptsFormalInk(slot, allowHandwrittenFallback)) {
    return false;
  }
  if (readOnly) {
    return slotHasSealedInk(slot, nodeView, allowHandwrittenFallback);
  }
  const key = `${nodeSpec.nodeId}:${slot.slotId}`;
  const localInkPresent = Boolean(drafts.frozenInk[key] || hasActiveInkStrokes(drafts.inkDrafts[key]));
  if (drafts.dirtyInkKeys.has(key)) return localInkPresent;
  if (localInkPresent) return true;
  return slotHasSealedInk(slot, nodeView, allowHandwrittenFallback);
}

function resolveAllMatchingSlotIds(
  primaryItem: RunBootstrapData['publicItems'][number] | undefined,
  nodeSpec: PublicRunSpec['nodes'][number],
  publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>,
): readonly string[] | null {
  const fromStandard = readMatchingInput(primaryItem, nodeSpec.materialRefs, publicItems);
  if (fromStandard && fromStandard.slots.length > 0) {
    return fromStandard.slots.map((s) => s.id);
  }
  const parsed = matchingRefsFallbackSchema.safeParse(primaryItem?.publicPayload);
  if (!parsed.success) return null;
  if (parsed.data.matchingSlots && parsed.data.matchingSlots.length > 0) {
    return parsed.data.matchingSlots.map((s) => s.id);
  }
  const questionRefs = parsed.data.materialRefs ?? [];
  if (questionRefs.length === 0) return null;

  const materials = new Map<string, readonly string[]>();
  for (const { itemId, version } of nodeSpec.materialRefs) {
    const mat = publicItems.get(`${itemId}@${version}`);
    if (mat?.kind !== 'ownclass.material') continue;
    const projected = materialPublicSchema.safeParse(mat.publicPayload);
    if (projected.success) {
      materials.set(projected.data.id, projected.data.slots.map((s) => s.id));
    }
  }
  const selectedIds: string[] = [];
  const seen = new Set<string>();
  for (const ref of questionRefs) {
    const orderedIds = materials.get(ref.material);
    if (!orderedIds) continue;
    const ids = ref.slots === undefined ? [] : expandSelectionIds(ref.slots, orderedIds);
    if (ref.slot !== undefined) ids.push(ref.slot);
    for (const id of ids) {
      if (orderedIds.includes(id) && !seen.has(id)) {
        seen.add(id);
        selectedIds.push(id);
      }
    }
  }
  return selectedIds.length > 0 ? selectedIds : null;
}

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
  const rawPayload = isPlainRecord(primaryItem?.publicPayload) ? primaryItem.publicPayload : undefined;
  const explicitType = typeof rawPayload?.['type'] === 'string' ? rawPayload['type'] : undefined;
  const qType = parseQuestionSlotMeta(primaryItem).questionType || explicitType || '';
  const stemMd = typeof rawPayload?.['stemMd'] === 'string' ? rawPayload['stemMd'] : '';
  const isHandwrittenFinal = HANDWRITTEN_FINAL_TYPES.has(qType) || explicitType === 'final';
  const emptyLabel = readOnly ? '未作答' : '未填写';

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
    if (slotHasEffectiveInk(nodeSpec, slot, nodeView, drafts, readOnly, isHandwrittenFinal)) {
      hasInk = true;
    }
  }

  if (qType === 'fill') {
    const blankCount = Math.max(1, countInlineStemBlanks(stemMd));
    if (scalarValue.trim().length === 0) return { state: 'empty', label: emptyLabel };
    const parsed = studentAnswerFromScalar('fill', scalarValue);
    if (blankCount <= 1) {
      const singleVal = parsed ? (parsed.values[0] ?? '') : scalarValue;
      return singleVal.trim().length > 0
        ? { state: 'filled', label: '已填写' }
        : { state: 'empty', label: emptyLabel };
    }
    const values = parsed ? parsed.values : [scalarValue];
    const filledCount = values.slice(0, blankCount).filter((v) => v.trim().length > 0).length;
    if (filledCount <= 0) return { state: 'empty', label: emptyLabel };
    if (filledCount < blankCount) return { state: 'partial', label: `已填 ${filledCount}/${blankCount} 空` };
    return { state: 'filled', label: '已填写' };
  }

  if (qType === 'matching' || primaryItem?.kind === 'ownclass.question.matching') {
    const slotIds = resolveAllMatchingSlotIds(primaryItem, nodeSpec, publicItems);
    if (slotIds && slotIds.length > 0) {
      const totalSlots = slotIds.length;
      if (scalarValue.trim().length === 0) return { state: 'empty', label: emptyLabel };
      const parsed = studentAnswerFromScalar('matching', scalarValue);
      const validIds = new Set(slotIds);
      const filledCount = parsed
        ? Object.entries(parsed.pairs).filter(
            ([slotId, val]) =>
              validIds.has(slotId) && typeof val === 'string' && val.trim().length > 0,
          ).length
        : 0;
      if (filledCount <= 0) return { state: 'empty', label: emptyLabel };
      if (filledCount < totalSlots) return { state: 'partial', label: `已填 ${filledCount}/${totalSlots} 空` };
      return { state: 'filled', label: '已填写' };
    }
  }

  if (qType === 'ordering' || primaryItem?.kind === 'ownclass.question.ordering') {
    const parsedOrdering = orderingCompletionSchema.safeParse(primaryItem?.publicPayload);
    if (parsedOrdering.success && parsedOrdering.data.orderingItems?.length) {
      const candidates = parsedOrdering.data.orderingItems;
      const movable = candidates.filter((c) => c.fixedPosition === null);
      const movableCount = Math.min(parsedOrdering.data.sortableCount ?? movable.length, movable.length);
      if (movableCount <= 0) {
        return scalarValue.trim().length > 0
          ? { state: 'filled', label: '已填写' }
          : { state: 'empty', label: emptyLabel };
      }
      if (scalarValue.trim().length === 0) return { state: 'empty', label: emptyLabel };
      const parsed = studentAnswerFromScalar('ordering', scalarValue);
      if (!parsed) return { state: 'empty', label: emptyLabel };
      const movableIdSet = new Set(movable.map((c) => c.id));
      const placedMovableIds = new Set<string>();
      for (const token of parsed.sequence) {
        if (movableIdSet.has(token) && placedMovableIds.size < movableCount) {
          placedMovableIds.add(token);
        }
      }
      const placedCount = placedMovableIds.size;
      if (placedCount <= 0) return { state: 'empty', label: emptyLabel };
      if (placedCount < movableCount) return { state: 'partial', label: `已排 ${placedCount}/${movableCount} 项` };
      return { state: 'filled', label: '已填写' };
    }
  }

  if (scalarValue.trim().length > 0 || hasInk) {
    return { state: 'filled', label: '已填写' };
  }
  return { state: 'empty', label: emptyLabel };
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
  const completion = resolveNodeCompletion(
    nodeSpec,
    nodeView,
    deliveredScalars,
    publicItems,
    drafts,
    false,
  );
  return completion.state !== 'empty';
}

function readNodeGradingPolicy(
  nodeSpec: PublicRunSpec['nodes'][number],
  publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>,
): string | undefined {
  const ref = nodeSpec.slots[0]?.itemRef;
  const item = ref ? publicItems.get(`${ref.itemId}@${ref.version}`) : undefined;
  const payload = isPlainRecord(item?.publicPayload) ? item.publicPayload : null;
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
  _reviewFactByNodeId?: ReadonlyMap<string, unknown>,
  extra?: BuildQuestionStatusExtraOptions,
): { readonly pills: QuestionPillItem[]; readonly cards: AnswerCardQuestionItem[] } {
  const deliveredScalars = extractScalarDraftsFromView(view);
  const hasAnyNodeFeedback = spec.nodes.some((n) => view.nodes?.[n.nodeId]?.feedback !== undefined);
  const effectiveAnswersReleased = answersReleased !== undefined ? answersReleased : hasAnyNodeFeedback;
  const localScope = extra?.localScope;
  const effectiveRunId = extra?.runId ?? view.runId;
  const pills: QuestionPillItem[] = [];
  const cards: AnswerCardQuestionItem[] = [];
  spec.nodes.forEach((nodeSpec, idx) => {
    const nv = view.nodes?.[nodeSpec.nodeId];
    const submitted = hasNonBlankNodeDelivery(nv);
    const completion = resolveNodeCompletion(nodeSpec, nv, deliveredScalars, publicItems, drafts, readOnly);
    const answered = readOnly ? submitted : (submitted || completion.state !== 'empty');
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
    const liveScratch =
      !readOnly && effectiveRunId
        ? kernelEvidenceSyncLedger.getScratchpadLiveStatus(effectiveRunId, nodeSpec.nodeId)
        : undefined;
    const hasScratch =
      Boolean(extra?.sealedScratchNodeIds?.has(nodeSpec.nodeId)) ||
      (!readOnly &&
        (liveScratch !== undefined
          ? liveScratch.strokeCount > 0
          : readStoredScratchStrokeCount(localScope, nodeSpec.nodeId) > 0));
    const hasAnnotation = readStoredAnnotationIndicator(localScope, effectiveRunId, nodeSpec.nodeId);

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
      hasScratch,
      hasAnnotation,
    });
  });
  return { pills, cards };
}
