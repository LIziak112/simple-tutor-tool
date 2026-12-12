/**
 * Question node card (V2 AttemptQuestionCard parity: anti-spoiler header, single-canvas
 * scratchpad vs formal-ink division, inline DirectiveSessionProvider blanks, hints, and conditional per-question action bar).
 *
 * Protected handwriting ancestor container: zero transform / filter / backdrop-filter / contain.
 */
import type {
  NodeId, ProjectedNodeView, ProjectedView, RunId, VerdictTarget,
} from '@learning-kernel/core';
import {
  type OwnClassKernelClient, type PublicRunSpec, parseQuestionSlotMeta,
  type RunBootstrapData, type ToolActivationController, type ToolPlacementConfig,
} from '@ownclass/web-sdk';
import {
  type orderingAnswersSchema,
  type QuestionType,
  type releasedKernelReviewSchema,
  selectEffectiveNodeDelivery,
  studentAnswerFromScalar,
} from '@tutor/contract';
import { Lightbulb, LoaderCircle } from 'lucide-react';
import {
  memo,
  type MutableRefObject,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { z } from 'zod';
import { Button } from '@/components/ui/button';
import { LearningHostContext } from '@/features/learning-context/learning-context-store';
import {
  type DirectiveFillState,
  DirectiveSessionProvider,
} from '@/features/markdown/directives/session-context';
import { HANDWRITTEN_TYPES } from '@/features/question-display/answer-format';
import { BlockHost } from './BlockHost.js';
import { KernelAiCompanionDock, useAiCompanionDisplayMode } from './KernelAiCompanionDock.js';
import { hasNonBlankNodeDelivery, resolveNodeCompletion } from './KernelAttemptAnswerCard.js';
import { KernelFormalInkWorkspace } from './KernelFormalInkWorkspace.js';
import { useSafeLocationSearch } from './KernelFormalQuestionAiSection.js';
import { KernelInkViewer, submittedInkLocator } from './KernelInkViewer.js';
import {
  KernelCloudDraftBanners,
  KernelNodeFeedbackSection,
  KernelOrderingSelfReviewSection,
  resolveChoiceReviewComparison,
} from './KernelNodeFeedbackSection.js';
import type { ScratchpadLayoutMode } from './KernelNoteScratchpad.js';
import { KernelQuestionCardHeader } from './KernelQuestionCardHeader.js';
import {
  KernelSealedScratchpad,
  readStoredScratchStrokeCount,
  type useStudentSubmittedEvidence,
} from './KernelScratchpadPanel.js';
import {
  classifySettledNodeOutcome,
  deriveNodeFlags,
  extractScalarDraftsFromView,
  formatOutcomeBadge,
  resolveCardClassNames,
  resolveReviewStripeClass,
  type IndexedNode,
  OPTION_CARD_TYPES,
  type OutcomeBadge,
} from './kernel-attempt-formatters.js';
import { hasActiveInkStrokes, type KernelDraftJournalController } from './kernel-draft-journal.js';
import { fixedOrderingScalar } from './OrderingSlotInput.js';
import {
  createReactBlockRegistry, createReactToolMountRegistry, type KernelToolExtra,
} from './react-registries.js';
import {
  type ChoiceReviewComparisonMeta,
  countInlineStemBlanks,
  createReactSlotInputRegistry,
  type FormalInkSlotMountProps,
  type OwnClassSlotInputContext,
  readMatchingInput,
} from './slot-input-renderers.js';
import { ToolSurfaceHost } from './ToolMountHost.js';

export const SHARED_BLOCK_REGISTRY = createReactBlockRegistry();
export const SHARED_TOOL_REGISTRY = createReactToolMountRegistry();
const SHARED_SLOT_INPUT_REGISTRY = createReactSlotInputRegistry();

const NON_HANDWRITTEN_TYPES = new Set([
  'judge',
  'true-false',
  'choice',
  'single-choice',
  'multi',
  'multi-choice',
  'multiple-choice',
  'fill',
  'matching',
  'ordering',
]);

type SpecNode = PublicRunSpec['nodes'][number];
type PublicItem = RunBootstrapData['publicItems'][number];
type PublicItemMap = ReadonlyMap<string, PublicItem>;
type SubmittedEvidenceResult = ReturnType<typeof useStudentSubmittedEvidence>;
type OrderingMap = Record<string, z.infer<typeof orderingAnswersSchema>>;
type ReviewMap = z.infer<typeof releasedKernelReviewSchema>;

export interface KernelWorkspaceSharedProps {
  readonly runId: RunId;
  readonly localScope: string | undefined;
  readonly readOnly: boolean;
  readonly answersReleased?: boolean | undefined;
  readonly showCardSubmitBar: boolean;
  readonly isLesson?: boolean | undefined;
  readonly reviewAttemptId?: string | undefined;
  readonly allScopeKeys?: readonly string[] | undefined;
  readonly deliveredScalars?: Readonly<Record<string, string>> | undefined;
  readonly view: ProjectedView;
  readonly publicItems: PublicItemMap;
  readonly client: OwnClassKernelClient;
  readonly focusedNodeId: NodeId | undefined;
  readonly onSelectNode: (nodeId: NodeId) => void;
  readonly toolController: ToolActivationController;
  readonly effectivePlacement: ToolPlacementConfig;
  readonly companionDrafts: Readonly<Record<string, { readonly text: string; readonly seq: number }>>;
  readonly drafts: KernelDraftJournalController;
  readonly pendingKeys: ReadonlySet<string>;
  readonly scratchFlushers: MutableRefObject<Map<string, () => Promise<boolean>>>;
  readonly submittedEvidence: SubmittedEvidenceResult;
  readonly orderingMap: OrderingMap | undefined;
  readonly reviewMap: ReviewMap | undefined;
  readonly onSaveOrderingReview: (
    nodeId: NodeId, target: Extract<VerdictTarget, { scope: 'slot' }>, revision: number, outcome: 'correct' | 'incorrect',
  ) => Promise<void>;
  readonly onSubmitOrAmendNode: (nodeSpec: SpecNode) => Promise<void>;
  readonly onRequestHint: (nodeId: NodeId) => Promise<void>;
}

export interface KernelQuestionNodeCardProps {
  readonly entry: IndexedNode;
  readonly inMaterialSplit: boolean;
  readonly shared: KernelWorkspaceSharedProps;
  readonly isFlagged?: boolean | undefined;
  readonly isUnsure?: boolean | undefined;
  readonly onToggleFlagged?: (() => void) | undefined;
  readonly onToggleUnsure?: (() => void) | undefined;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function parseFillDraftValues(rawScalar: string, blankCount: number): string[] {
  const trimmed = rawScalar.trim();
  if (!trimmed) return Array.from({ length: blankCount }, () => '');
  if (trimmed.startsWith('{')) {
    const parsed = studentAnswerFromScalar('fill', trimmed);
    if (parsed) {
      return Array.from(
        { length: Math.max(blankCount, parsed.values.length) },
        (_, idx) => parsed.values[idx] ?? '',
      );
    }
  }
  if (blankCount <= 1) return [rawScalar];
  const parts = rawScalar.split(/[，；]/);
  return Array.from({ length: Math.max(blankCount, parts.length) }, (_, idx) => parts[idx] ?? '');
}

export function serializeFillDraftValues(values: readonly string[]): string {
  if (values.every((v) => v === '')) return '';
  return JSON.stringify({ kind: 'fill', values: [...values] });
}

function buildStemBlockItem(primaryItem: PublicItem | undefined, meta: ReturnType<typeof parseQuestionSlotMeta>): PublicItem | undefined {
  const hasOptionCards = OPTION_CARD_TYPES.has(meta.questionType) && meta.options.length > 0;
  if (!primaryItem || !hasOptionCards || !isPlainObject(primaryItem.publicPayload)) return primaryItem;
  return { ...primaryItem, publicPayload: { ...primaryItem.publicPayload, options: undefined } };
}

function isHandwrittenQuestionNode(questionType: string, rawSlotDriverIds: readonly string[]): boolean {
  if (NON_HANDWRITTEN_TYPES.has(questionType)) return false;
  if (HANDWRITTEN_TYPES.has(questionType as QuestionType)) return true;
  return rawSlotDriverIds.includes('ownclass.ink');
}

function resolveFallbackDeliveredInk(nodeView: ProjectedNodeView): import('@learning-kernel/core').ArtifactRef | undefined {
  const effective = selectEffectiveNodeDelivery(nodeView);
  if (!effective) return undefined;
  for (const e of effective.entries) {
    const direct = e.payload.kind === 'reuse_delivery' ? e.payload.frozenPayload : e.payload;
    if (direct?.kind === 'artifact_ref' && direct.ref.driverId === 'ownclass.ink') return direct.ref;
  }
  return undefined;
}

function QuestionInkPreviewList({
  runId, nodeSpec, client, canWrite, submittedInk, frozenInk, inkDrafts,
}: {
  readonly runId: RunId; readonly nodeSpec: SpecNode; readonly client: OwnClassKernelClient;
  readonly canWrite: boolean; readonly submittedInk: ReturnType<typeof submittedInkLocator>;
  readonly frozenInk: Record<string, import('@learning-kernel/core').ArtifactRef | undefined>;
  readonly inkDrafts: KernelDraftJournalController['inkDrafts'];
}) {
  if (submittedInk && !canWrite) {
    return <KernelInkViewer runId={runId} nodeId={nodeSpec.nodeId} artifactRef={submittedInk} client={client} />;
  }
  const localRefs = nodeSpec.slots
    .map((slot) => ({ slotId: slot.slotId, ref: frozenInk[`${nodeSpec.nodeId}:${slot.slotId}`] }))
    .filter((x): x is { slotId: typeof x.slotId; ref: NonNullable<typeof x.ref> } => x.ref !== undefined);
  if (localRefs.length > 0) {
    return (
      <>
        {localRefs.map(({ slotId, ref }) => (
          <KernelInkViewer key={slotId} runId={runId} nodeId={nodeSpec.nodeId} artifactRef={ref} client={client} />
        ))}
      </>
    );
  }
  const hasAnyLocalStrokeHistory = nodeSpec.slots.some(
    (slot) => (inkDrafts[`${nodeSpec.nodeId}:${slot.slotId}`]?.strokes.length ?? 0) > 0,
  );
  if (submittedInk && !hasAnyLocalStrokeHistory) {
    return <KernelInkViewer runId={runId} nodeId={nodeSpec.nodeId} artifactRef={submittedInk} client={client} />;
  }
  return null;
}

function QuestionStemAndSlots(p: {
  readonly runId: RunId; readonly nodeSpec: SpecNode; readonly stemItem: PublicItem | undefined;
  readonly primaryItem: PublicItem | undefined; readonly publicItems: PublicItemMap; readonly client: OwnClassKernelClient;
  readonly readOnly: boolean; readonly canWrite: boolean; readonly isHandwritten: boolean; readonly isSubmitPending: boolean;
  readonly annotationTargetId: string; readonly submittedInk: ReturnType<typeof submittedInkLocator>;
  readonly drafts: KernelDraftJournalController;
  readonly inlineBlankCount: number;
  readonly fillSessionState: DirectiveFillState | undefined;
  readonly stemPreviewNode: ReactNode;
  readonly formalInkExpanded: boolean;
  readonly onFormalInkExpandedChange: (expanded: boolean) => void;
  readonly reviewComparison?: ChoiceReviewComparisonMeta | undefined;
  readonly hideReviewSpoilers?: boolean | undefined;
}) {
  const scalarSlots = p.nodeSpec.slots.filter((s) => s.acceptKinds.includes('scalar'));
  const pureInkSlots = p.nodeSpec.slots.filter(
    (s) => s.artifactDriverId === 'ownclass.ink' && !s.acceptKinds.includes('scalar'),
  );
  const stemNode = p.stemItem ? (
    <BlockHost itemId={p.stemItem.itemId} itemVersion={p.stemItem.version} className="relative text-base leading-[1.75] text-foreground">
      {SHARED_BLOCK_REGISTRY.render({ item: p.stemItem, mode: p.readOnly ? 'readonly' : 'interactive' })}
    </BlockHost>
  ) : null;

  return (
    <div id={p.annotationTargetId} className="relative space-y-3">
      {stemNode ? (
        p.fillSessionState ? (
          <DirectiveSessionProvider fill={p.fillSessionState}>{stemNode}</DirectiveSessionProvider>
        ) : (
          stemNode
        )
      ) : null}
      <QuestionInkPreviewList
        runId={p.runId}
        nodeSpec={p.nodeSpec}
        client={p.client}
        canWrite={p.canWrite}
        submittedInk={p.submittedInk}
        frozenInk={p.drafts.frozenInk}
        inkDrafts={p.drafts.inkDrafts}
      />
      <div className="space-y-3">
        {scalarSlots.map((slot) => {
          const draftKey = `${p.nodeSpec.nodeId}:${slot.slotId}`;
          const slotItem = slot.itemRef ? p.publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : p.primaryItem;
          const parsedMeta = parseQuestionSlotMeta(slotItem);
          const hasFormalInkOnSlot = !p.readOnly && p.canWrite && p.isHandwritten;
          const formalInkProps: FormalInkSlotMountProps | undefined = hasFormalInkOnSlot
            ? {
                draftKey,
                inputEnabled: p.canWrite && !p.isSubmitPending,
                initial: p.drafts.inkDrafts[draftKey],
                onInkChange: (doc) => p.drafts.changeInkDraft(draftKey, doc),
                stemPreview: p.stemPreviewNode,
                expanded: p.formalInkExpanded,
                onExpandedChange: p.onFormalInkExpandedChange,
              }
            : undefined;
          const slotReviewComparison =
            OPTION_CARD_TYPES.has(parsedMeta.questionType) && parsedMeta.options.length > 0
              ? (p.hideReviewSpoilers
                  ? { released: false, pickedIndexes: [], correctIndexes: [] }
                  : p.reviewComparison)
              : undefined;
          const rawValue = (p.readOnly ? undefined : fixedOrderingScalar(slotItem)) ?? p.drafts.scalarDrafts[draftKey] ?? '';
          const slotCtx: OwnClassSlotInputContext = {
            nodeId: p.nodeSpec.nodeId,
            slot,
            item: slotItem,
            meta: {
              ...parsedMeta,
              matching: readMatchingInput(slotItem, p.nodeSpec.materialRefs, p.publicItems),
              inlineBlankCount: p.inlineBlankCount,
              ...(formalInkProps ? { formalInk: formalInkProps } : {}),
              ...(slotReviewComparison ? { reviewComparison: slotReviewComparison } : {}),
            },
            value: p.hideReviewSpoilers ? '' : rawValue,
            disabled: !p.canWrite || p.isSubmitPending,
            onChange: (nextVal) => p.drafts.changeScalarDraft(p.nodeSpec.nodeId, slot, nextVal),
          };
          const renderedSlot = SHARED_SLOT_INPUT_REGISTRY.render(slotCtx);
          if (renderedSlot === null) return null;
          return (
            <div key={slot.slotId} onBlur={() => void p.drafts.cloudDrafts.flush(p.nodeSpec.nodeId)}>
              {renderedSlot}
            </div>
          );
        })}
        {!p.readOnly && p.canWrite && p.isHandwritten
          ? pureInkSlots.map((slot) => {
              const draftKey = `${p.nodeSpec.nodeId}:${slot.slotId}`;
              return (
                <KernelFormalInkWorkspace
                  key={slot.slotId}
                  draftKey={draftKey}
                  inputEnabled={p.canWrite && !p.isSubmitPending}
                  initial={p.drafts.inkDrafts[draftKey]}
                  onInkChange={(doc) => p.drafts.changeInkDraft(draftKey, doc)}
                  stemPreview={p.stemPreviewNode}
                  expanded={p.formalInkExpanded}
                  onExpandedChange={p.onFormalInkExpandedChange}
                />
              );
            })
          : null}
      </div>
    </div>
  );
}

function HintTriggerButton({
  remainingHints,
  isHintPending,
  onRequestHint,
}: {
  readonly remainingHints: number;
  readonly isHintPending: boolean;
  readonly onRequestHint: () => void;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      disabled={isHintPending}
      onClick={onRequestHint}
      className="min-h-11 pointer-coarse:min-h-11 w-fit gap-2 rounded-lg text-sm font-medium"
    >
      {isHintPending ? (
        <LoaderCircle aria-hidden className="size-4 animate-spin" />
      ) : (
        <Lightbulb aria-hidden className="size-4" />
      )}
      <span>
        {isHintPending ? '正在获取提示…' : `给我一点提示（剩余 ${remainingHints} 条）`}
      </span>
    </Button>
  );
}

function QuestionActionBar(p: {
  readonly readOnly: boolean;
  readonly showSubmitBar: boolean;
  readonly canWrite: boolean;
  readonly canAmendWithOpenAttempt: boolean;
  readonly canHint: boolean;
  readonly remainingHints: number;
  readonly isHintPending: boolean;
  readonly isSubmitPending: boolean;
  readonly onRequestHint: () => void;
  readonly onSubmit: () => void;
}) {
  if (p.readOnly) return null;
  if (!p.showSubmitBar) {
    if (!p.canHint) return null;
    return (
      <div className="flex items-center justify-start">
        <HintTriggerButton
          remainingHints={p.remainingHints}
          isHintPending={p.isHintPending}
          onRequestHint={p.onRequestHint}
        />
      </div>
    );
  }
  const submitLabel = p.isSubmitPending ? '正在保存…' : p.canAmendWithOpenAttempt ? '保存修改' : '提交本题';
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
      <span className="text-xs text-muted-foreground">
        {p.canWrite ? '支持随时修改重交，保存后自动同步本轮结果' : '本题已锁定提交'}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        {p.canHint ? (
          <HintTriggerButton
            remainingHints={p.remainingHints}
            isHintPending={p.isHintPending}
            onRequestHint={p.onRequestHint}
          />
        ) : null}
        <button
          type="button"
          disabled={!p.canWrite || p.isSubmitPending}
          onClick={p.onSubmit}
          className="min-h-11 pointer-coarse:min-h-11 rounded-lg bg-primary px-4 text-xs font-semibold text-primary-foreground shadow-2xs transition-colors hover:bg-primary/90 disabled:opacity-50"
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

function resolveNodeOutcomeBadge(input: {
  readonly nodeView: ProjectedNodeView;
  readonly readOnly: boolean;
  readonly answersReleased: boolean;
  readonly isBlindNode: boolean;
  readonly gradingPolicy: string | undefined;
}): OutcomeBadge | null {
  const rawOutcome = input.nodeView.feedback?.verdictFields?.outcome;
  if (!input.readOnly) {
    if (rawOutcome === undefined) return null;
    if (rawOutcome !== 'correct' && !hasNonBlankNodeDelivery(input.nodeView)) {
      return formatOutcomeBadge('unanswered');
    }
    return formatOutcomeBadge(rawOutcome);
  }
  const kind = classifySettledNodeOutcome(input);
  switch (kind) {
    case 'unreleased':
    case 'blind_hidden':
      return null;
    case 'unanswered':
      return formatOutcomeBadge('unanswered');
    case 'correct':
      return formatOutcomeBadge('correct');
    case 'wrong':
      return formatOutcomeBadge(typeof rawOutcome === 'string' ? rawOutcome : 'incorrect');
    case 'pending_self_review':
      return formatOutcomeBadge('pending_self_review');
    case 'pending_teacher':
      return formatOutcomeBadge('pending_teacher');
  }
}

function areQuestionNodeCardPropsEqual(
  prev: KernelQuestionNodeCardProps,
  next: KernelQuestionNodeCardProps,
): boolean {
  if (
    prev.entry.nodeSpec !== next.entry.nodeSpec ||
    prev.entry.idx !== next.entry.idx ||
    prev.inMaterialSplit !== next.inMaterialSplit ||
    prev.isFlagged !== next.isFlagged ||
    prev.isUnsure !== next.isUnsure ||
    Boolean(prev.onToggleFlagged) !== Boolean(next.onToggleFlagged) ||
    Boolean(prev.onToggleUnsure) !== Boolean(next.onToggleUnsure)
  ) {
    return false;
  }
  const ps = prev.shared;
  const ns = next.shared;
  if (ps === ns) return true;
  const nid = next.entry.nodeSpec.nodeId;
  if (
    ps.runId !== ns.runId ||
    ps.localScope !== ns.localScope ||
    ps.readOnly !== ns.readOnly ||
    ps.answersReleased !== ns.answersReleased ||
    ps.showCardSubmitBar !== ns.showCardSubmitBar ||
    ps.isLesson !== ns.isLesson ||
    ps.reviewAttemptId !== ns.reviewAttemptId ||
    ps.allScopeKeys !== ns.allScopeKeys ||
    ps.view !== ns.view ||
    ps.publicItems !== ns.publicItems ||
    ps.client !== ns.client ||
    ps.toolController !== ns.toolController ||
    ps.effectivePlacement !== ns.effectivePlacement ||
    ps.submittedEvidence.evidence !== ns.submittedEvidence.evidence ||
    ps.submittedEvidence.error !== ns.submittedEvidence.error ||
    ps.orderingMap?.[nid] !== ns.orderingMap?.[nid] ||
    ps.reviewMap?.[nid] !== ns.reviewMap?.[nid] ||
    ps.onSelectNode !== ns.onSelectNode ||
    ps.onSaveOrderingReview !== ns.onSaveOrderingReview ||
    ps.onSubmitOrAmendNode !== ns.onSubmitOrAmendNode ||
    ps.onRequestHint !== ns.onRequestHint ||
    ps.drafts.changeScalarDraft !== ns.drafts.changeScalarDraft ||
    (ps.drafts.draftReceipt === 'loading') !== (ns.drafts.draftReceipt === 'loading') ||
    ps.drafts.cloudDrafts.bannerDigestByNode?.[nid] !== ns.drafts.cloudDrafts.bannerDigestByNode?.[nid] ||
    (ps.focusedNodeId === nid) !== (ns.focusedNodeId === nid) ||
    ps.companionDrafts[nid] !== ns.companionDrafts[nid] ||
    ps.pendingKeys.has(`submit:${nid}`) !== ns.pendingKeys.has(`submit:${nid}`) ||
    ps.pendingKeys.has(`hint:${nid}`) !== ns.pendingKeys.has(`hint:${nid}`) ||
    ps.pendingKeys.has(`ordering-self:${nid}`) !== ns.pendingKeys.has(`ordering-self:${nid}`)
  ) {
    return false;
  }
  for (const slot of next.entry.nodeSpec.slots) {
    const key = `${nid}:${slot.slotId}`;
    if (
      ps.drafts.scalarDrafts[key] !== ns.drafts.scalarDrafts[key] ||
      ps.drafts.inkDrafts[key] !== ns.drafts.inkDrafts[key] ||
      ps.drafts.frozenInk[key] !== ns.drafts.frozenInk[key] ||
      ps.drafts.dirtyInkKeys.has(key) !== ns.drafts.dirtyInkKeys.has(key) ||
      ps.deliveredScalars?.[key] !== ns.deliveredScalars?.[key]
    ) {
      return false;
    }
  }
  return true;
}

function KernelQuestionNodeCardImpl({
  entry,
  inMaterialSplit,
  shared,
  isFlagged,
  isUnsure,
  onToggleFlagged,
  onToggleUnsure,
}: KernelQuestionNodeCardProps) {
  const { nodeSpec, idx } = entry;
  const locationSearch = useSafeLocationSearch();
  const learningLease = useContext(LearningHostContext);
  const [companionDisplayMode] = useAiCompanionDisplayMode();
  const handledAiQuestionRef = useRef<string | null>(null);
  const userToggledFormalInkRef = useRef(false);
  const nodeView = shared.view.nodes?.[nodeSpec.nodeId];
  const primarySlot = nodeSpec.slots[0];

  const evidence = shared.submittedEvidence.evidence?.get(nodeSpec.nodeId);
  const submittedInk = useMemo(
    () =>
      nodeView
        ? evidence !== undefined
          ? submittedInkLocator(evidence.ink?.documentUrl, shared.runId, nodeSpec.nodeId)
          : resolveFallbackDeliveredInk(nodeView)
        : undefined,
    [evidence, nodeSpec.nodeId, nodeView, shared.runId],
  );

  const hasExistingFormalInk = useMemo(
    () =>
      Boolean(submittedInk) ||
      nodeSpec.slots.some((slot) => {
        const key = `${nodeSpec.nodeId}:${slot.slotId}`;
        return Boolean(shared.drafts.frozenInk[key] || hasActiveInkStrokes(shared.drafts.inkDrafts[key]));
      }),
    [nodeSpec.nodeId, nodeSpec.slots, shared.drafts.frozenInk, shared.drafts.inkDrafts, submittedInk],
  );

  const [formalInkExpanded, setFormalInkExpanded] = useState<boolean>(() => hasExistingFormalInk);
  const [annotationStrokeCount, setAnnotationStrokeCount] = useState(0);
  const [annotationHidden, setAnnotationHidden] = useState(false);
  const [hideReviewSpoilers, setHideReviewSpoilers] = useState(false);
  const [scratchLayout, setScratchLayout] = useState<ScratchpadLayoutMode>('bottom');
  const [scratchStrokeCount, setScratchStrokeCount] = useState<number>(() =>
    readStoredScratchStrokeCount(shared.localScope, nodeSpec.nodeId),
  );

  useEffect(() => {
    userToggledFormalInkRef.current = false;
    setFormalInkExpanded(hasExistingFormalInk);
    setAnnotationHidden(false);
    setHideReviewSpoilers(false);
    setScratchStrokeCount(readStoredScratchStrokeCount(shared.localScope, nodeSpec.nodeId));
  }, [nodeSpec.nodeId, shared.localScope]);

  useEffect(() => {
    if (shared.drafts.draftReceipt === 'loading') return;
    setScratchStrokeCount((cur) => cur || readStoredScratchStrokeCount(shared.localScope, nodeSpec.nodeId));
  }, [nodeSpec.nodeId, shared.drafts.draftReceipt, shared.localScope]);

  useEffect(() => {
    if (hasExistingFormalInk && !userToggledFormalInkRef.current) {
      setFormalInkExpanded(true);
    }
  }, [hasExistingFormalInk]);

  const subscribeScope = useCallback(
    (cb: () => void) => shared.toolController.subscribeScope(nodeSpec.nodeId, cb),
    [nodeSpec.nodeId, shared.toolController],
  );
  const getScopeVersion = useCallback(
    () => shared.toolController.getScopeVersion(nodeSpec.nodeId),
    [nodeSpec.nodeId, shared.toolController],
  );
  useSyncExternalStore(subscribeScope, getScopeVersion, getScopeVersion);

  const subscribeAllScopes = useCallback(
    (cb: () => void) => shared.toolController.subscribeAll(cb),
    [shared.toolController],
  );
  const getOtherScopePointerActive = useCallback(
    () =>
      Boolean(
        shared.allScopeKeys?.some(
          (key) =>
            key !== nodeSpec.nodeId &&
            (shared.toolController.isActive(key, 'ownclass.annotation') ||
              shared.toolController.isActive(key, 'ownclass.ink') ||
              shared.toolController.isActive(key, 'ownclass.scratchpad') ||
              shared.toolController.isActive(key, 'ownclass.material_ink')),
        ),
      ),
    [nodeSpec.nodeId, shared.allScopeKeys, shared.toolController],
  );
  const hasOtherScopePointerActive = useSyncExternalStore(
    subscribeAllScopes,
    getOtherScopePointerActive,
    getOtherScopePointerActive,
  );

  useEffect(() => {
    if (!nodeView || !primarySlot) return;
    const targetQuestion = new URLSearchParams(locationSearch).get('aiQuestion');
    const key = `${locationSearch}::${nodeSpec.nodeId}`;
    if (!targetQuestion || targetQuestion !== nodeSpec.nodeId || handledAiQuestionRef.current === key) return;
    handledAiQuestionRef.current = key;
    shared.onSelectNode(nodeSpec.nodeId);
    shared.toolController.activate(nodeSpec.nodeId, 'ownclass.ai_companion');
    if (typeof document !== 'undefined') {
      document.getElementById(`node-${nodeSpec.nodeId}`)?.scrollIntoView?.({ block: 'center' });
    }
  }, [locationSearch, nodeSpec.nodeId, nodeView, primarySlot, shared.onSelectNode, shared.toolController]);

  const primaryItem = primarySlot?.itemRef
    ? shared.publicItems.get(`${primarySlot.itemRef.itemId}@${primarySlot.itemRef.version}`)
    : undefined;
  const meta = useMemo(() => parseQuestionSlotMeta(primaryItem), [primaryItem]);
  const stemItem = useMemo(() => buildStemBlockItem(primaryItem, meta), [meta, primaryItem]);
  const stemMd = isPlainObject(primaryItem?.publicPayload) && typeof primaryItem.publicPayload['stemMd'] === 'string'
    ? primaryItem.publicPayload['stemMd']
    : '';
  const gradingPolicy = isPlainObject(primaryItem?.publicPayload) && typeof primaryItem.publicPayload['gradingPolicy'] === 'string'
    ? primaryItem.publicPayload['gradingPolicy']
    : undefined;
  const inlineBlankCount = useMemo(
    () => (meta.questionType === 'fill' ? countInlineStemBlanks(stemMd) : 0),
    [meta.questionType, stemMd],
  );

  const stemPreviewNode = useMemo(
    () =>
      stemItem ? (
        <DirectiveSessionProvider fill={null}>
          {SHARED_BLOCK_REGISTRY.render({ item: stemItem, mode: 'readonly' })}
        </DirectiveSessionProvider>
      ) : null,
    [stemItem],
  );

  if (!nodeView || !primarySlot) return null;

  const inkSlot = nodeSpec.slots.find((s) => s.artifactDriverId === 'ownclass.ink') ?? primarySlot;
  const rawSlotDriverIds = nodeSpec.slots.map((s) => s.artifactDriverId).filter((d): d is string => typeof d === 'string');
  const isHandwritten = isHandwrittenQuestionNode(meta.questionType, rawSlotDriverIds);
  const slotDriverIds = isHandwritten
    ? (rawSlotDriverIds.includes('ownclass.ink') ? rawSlotDriverIds : [...rawSlotDriverIds, 'ownclass.ink'])
    : rawSlotDriverIds.filter((d) => d !== 'ownclass.ink');

  const flags = deriveNodeFlags(nodeView, shared.readOnly, meta.hintCount);
  const answersReleased = shared.answersReleased ?? (nodeView.feedback !== undefined);
  const isBlindNode =
    shared.readOnly &&
    shared.view.summary !== undefined &&
    !answersReleased &&
    nodeView.feedback === undefined;
  const outcomeBadge = resolveNodeOutcomeBadge({
    nodeView,
    readOnly: shared.readOnly,
    answersReleased,
    isBlindNode,
    gradingPolicy,
  });
  const completion = resolveNodeCompletion(
    nodeSpec,
    nodeView,
    shared.deliveredScalars ?? extractScalarDraftsFromView(shared.view),
    shared.publicItems,
    shared.drafts,
    shared.readOnly,
  );
  const annotationTargetId = `question-annotation-target-${nodeSpec.nodeId}`;
  const isSubmitPending = shared.pendingKeys.has(`submit:${nodeSpec.nodeId}`);

  const primaryScalarSlot = nodeSpec.slots.find((s) => s.acceptKinds.includes('scalar'));
  const fillDraftKey = primaryScalarSlot ? `${nodeSpec.nodeId}:${primaryScalarSlot.slotId}` : '';
  const fillSessionState: DirectiveFillState | undefined =
    meta.questionType === 'fill' && inlineBlankCount > 0 && primaryScalarSlot
      ? {
          values: parseFillDraftValues(shared.drafts.scalarDrafts[fillDraftKey] ?? '', inlineBlankCount),
          disabled: !flags.canWrite || isSubmitPending,
          onChange: (blankIdx, nextVal) => {
            const curValues = parseFillDraftValues(
              shared.drafts.scalarDrafts[fillDraftKey] ?? '',
              inlineBlankCount,
            );
            const nextValues = Array.from(
              { length: Math.max(inlineBlankCount, curValues.length, blankIdx + 1) },
              (_, i) => (i === blankIdx ? nextVal : (curValues[i] ?? '')),
            );
            shared.drafts.changeScalarDraft(
              nodeSpec.nodeId,
              primaryScalarSlot,
              serializeFillDraftValues(nextValues),
            );
          },
        }
      : undefined;

  const hasFormalInkInline = !shared.readOnly && flags.canWrite && isHandwritten;
  const inkDraftKey = `${nodeSpec.nodeId}:${inkSlot.slotId}`;

  const toolCtx = {
    scopeKey: nodeSpec.nodeId,
    nodeId: nodeSpec.nodeId,
    slotDriverIds,
    readOnly: !flags.canWrite,
    role: 'student' as const,
  };
  const toolExtra: KernelToolExtra = {
    runId: shared.runId,
    client: shared.client,
    annotationTargetId,
    annotationDraftScope: shared.localScope,
    annotationVisible: !annotationHidden,
    annotationStrokeCount,
    onAnnotationStrokeCountChange: setAnnotationStrokeCount,
    onShowAnnotation: () => setAnnotationHidden(false),
    scratchScope: shared.localScope,
    scratchBusy: isSubmitPending,
    scratchStrokeCount,
    onScratchStrokeCountChange: setScratchStrokeCount,
    scratchLayout,
    onScratchLayoutChange: setScratchLayout,
    stemPreviewNode,
    formalInkManagedInline: hasFormalInkInline,
    formalInkExpanded,
    formalInkHasStrokes: hasExistingFormalInk,
    hasOtherScopePointerActive,
    onExpandFormalInk: () => {
      userToggledFormalInkRef.current = true;
      setFormalInkExpanded(true);
    },
    onCollapseFormalInk: () => {
      userToggledFormalInkRef.current = true;
      setFormalInkExpanded(false);
    },
    onScratchSettling: (flush) => {
      if (flush) shared.scratchFlushers.current.set(nodeSpec.nodeId, flush);
      else shared.scratchFlushers.current.delete(nodeSpec.nodeId);
    },
    workspaceReadOnly: shared.readOnly,
    nodeId: nodeSpec.nodeId,
    initialInkDoc: shared.drafts.inkDrafts[inkDraftKey],
    companionDraft: shared.companionDrafts[nodeSpec.nodeId],
    onInkChange: (doc) => shared.drafts.changeInkDraft(inkDraftKey, doc),
  };

  const isScratchActive = !isHandwritten && shared.toolController.isActive(nodeSpec.nodeId, 'ownclass.scratchpad');
  const sideBySideScratch = isScratchActive && scratchLayout === 'side';
  const hasOpenFloatingPanel = SHARED_TOOL_REGISTRY.resolveSurfacesForMount(
    'floating-panel',
    toolCtx,
    shared.effectivePlacement,
  ).some(
    (plugin) =>
      shared.toolController.shouldMountSurface(toolCtx.scopeKey, plugin.toolId) &&
      (shared.toolController.isActive(toolCtx.scopeKey, plugin.toolId) ||
        plugin.keepSurfaceVisibleWhenInactive === true),
  );
  const isDockedOpen = hasOpenFloatingPanel && companionDisplayMode === 'docked';
  const effectiveAnswered = shared.readOnly
    ? hasNonBlankNodeDelivery(nodeView)
    : (completion.state !== 'empty' || Boolean(submittedInk));
  const reviewStripeClass = resolveReviewStripeClass(nodeView, answersReleased, shared.readOnly, effectiveAnswered);
  const choiceReviewComparison = OPTION_CARD_TYPES.has(meta.questionType)
    ? resolveChoiceReviewComparison(nodeView, primarySlot.slotId, meta.options.length, shared.readOnly)
    : undefined;
  const cls = resolveCardClassNames(inMaterialSplit, sideBySideScratch, isDockedOpen, reviewStripeClass);
  const surfaceKind = shared.isLesson ? 'lesson' : shared.readOnly ? 'result' : 'attempt';

  return (
    <div
      id={`node-${nodeSpec.nodeId}`}
      data-question-id={nodeSpec.nodeId}
      data-learning-attempt={shared.reviewAttemptId}
      data-learning-view={learningLease?.viewId}
      data-learning-surface={surfaceKind}
      onFocusCapture={() => shared.onSelectNode(nodeSpec.nodeId)}
      onClick={() => shared.onSelectNode(nodeSpec.nodeId)}
      className={cls.wrapper}
    >
      <KernelAiCompanionDock
        open={hasOpenFloatingPanel}
        mode={companionDisplayMode}
        className={cls.dock}
        companion={
          <ToolSurfaceHost<KernelToolExtra>
            mount="floating-panel"
            registry={SHARED_TOOL_REGISTRY}
            controller={shared.toolController}
            placement={shared.effectivePlacement}
            context={toolCtx}
            extra={toolExtra}
            className="w-full"
          />
        }
      >
        <div className={cls.card}>
          <KernelQuestionCardHeader
            idx={idx}
            nodeId={nodeSpec.nodeId}
            meta={meta}
            stemMd={stemMd}
            readOnly={shared.readOnly}
            isLesson={Boolean(shared.isLesson)}
            reviewAttemptId={shared.reviewAttemptId}
            completionLabel={completion.label}
            outcomeBadge={outcomeBadge}
            annotationStrokeCount={annotationStrokeCount}
            annotationHidden={annotationHidden}
            onToggleAnnotationHidden={() => {
              if (shared.toolController.isActive(nodeSpec.nodeId, 'ownclass.annotation')) {
                shared.toolController.deactivate(nodeSpec.nodeId, 'ownclass.annotation');
              }
              setAnnotationHidden((v) => !v);
            }}
            toolRegistry={SHARED_TOOL_REGISTRY}
            toolController={shared.toolController}
            effectivePlacement={shared.effectivePlacement}
            toolCtx={toolCtx}
            toolExtra={toolExtra}
            isFlagged={isFlagged}
            isUnsure={isUnsure}
            onToggleFlagged={onToggleFlagged}
            onToggleUnsure={onToggleUnsure}
          />
          <div
            data-three-canvas-layout={sideBySideScratch ? 'side' : 'stack'}
            className={sideBySideScratch ? 'grid gap-5 md:grid-cols-2 md:items-start' : 'space-y-3'}
          >
            <div className="min-w-0 space-y-3">
              <QuestionStemAndSlots
                runId={shared.runId}
                nodeSpec={nodeSpec}
                stemItem={stemItem}
                primaryItem={primaryItem}
                publicItems={shared.publicItems}
                client={shared.client}
                readOnly={shared.readOnly}
                canWrite={flags.canWrite}
                isHandwritten={isHandwritten}
                isSubmitPending={isSubmitPending}
                annotationTargetId={annotationTargetId}
                submittedInk={submittedInk}
                drafts={shared.drafts}
                inlineBlankCount={inlineBlankCount}
                fillSessionState={fillSessionState}
                stemPreviewNode={stemPreviewNode}
                formalInkExpanded={formalInkExpanded}
                reviewComparison={choiceReviewComparison}
                hideReviewSpoilers={hideReviewSpoilers}
                onFormalInkExpandedChange={(next) => {
                  userToggledFormalInkRef.current = true;
                  setFormalInkExpanded(next);
                  if (!next) shared.toolController.deactivate(nodeSpec.nodeId, 'ownclass.ink');
                }}
              />
            </div>
            {!isHandwritten ? (
              <div className="min-w-0 space-y-3">
                <ToolSurfaceHost<KernelToolExtra>
                  mount="slot-inline"
                  registry={SHARED_TOOL_REGISTRY}
                  controller={shared.toolController}
                  placement={shared.effectivePlacement}
                  context={toolCtx}
                  extra={toolExtra}
                />
              </div>
            ) : null}
          </div>
          <ToolSurfaceHost<KernelToolExtra>
            mount="block-overlay"
            registry={SHARED_TOOL_REGISTRY}
            controller={shared.toolController}
            placement={shared.effectivePlacement}
            context={toolCtx}
            extra={toolExtra}
          />
          {evidence?.scratchEvidence && evidence.scratchEvidence.state !== 'none' && flags.showSealedScratch ? (
            <KernelSealedScratchpad evidence={evidence.scratchEvidence} />
          ) : null}
          {evidence?.inkState === 'legacy_unverified' && !evidence.ink ? (
            <p role="status" className="text-xs text-muted-foreground">正式手写作答 · 历史原稿待核验</p>
          ) : null}
          {idx === 0 && Boolean(shared.submittedEvidence.error) ? (
            <p role="status" className="text-xs text-muted-foreground">随交记录暂时无法读取。</p>
          ) : null}
          <KernelCloudDraftBanners nodeId={nodeSpec.nodeId} readOnly={shared.readOnly} cloudDrafts={shared.drafts.cloudDrafts} />
          <KernelOrderingSelfReviewSection
            nodeId={nodeSpec.nodeId}
            primarySlotId={primarySlot.slotId}
            primaryItem={primaryItem}
            nodeView={nodeView}
            reference={shared.orderingMap?.[nodeSpec.nodeId]}
            selfReview={shared.reviewMap?.[nodeSpec.nodeId]}
            pendingKeys={shared.pendingKeys}
            onSaveOrderingReview={shared.onSaveOrderingReview}
          />
          <KernelNodeFeedbackSection
            nodeSpec={nodeSpec}
            nodeView={nodeView}
            primarySlot={primarySlot}
            primaryItem={primaryItem}
            publicItems={shared.publicItems}
            outcomeBadge={outcomeBadge}
            reviewEntry={shared.reviewMap?.[nodeSpec.nodeId]}
            onHideSpoilersChange={setHideReviewSpoilers}
          />
          <QuestionActionBar
            readOnly={shared.readOnly}
            showSubmitBar={shared.showCardSubmitBar}
            canWrite={flags.canWrite}
            canAmendWithOpenAttempt={flags.canAmendOpen}
            canHint={flags.canHint}
            remainingHints={flags.remainingHints}
            isHintPending={shared.pendingKeys.has(`hint:${nodeSpec.nodeId}`)}
            isSubmitPending={isSubmitPending}
            onRequestHint={() => void shared.onRequestHint(nodeSpec.nodeId)}
            onSubmit={() => void shared.onSubmitOrAmendNode(nodeSpec)}
          />
        </div>
      </KernelAiCompanionDock>
    </div>
  );
}

export const KernelQuestionNodeCard = memo(KernelQuestionNodeCardImpl, areQuestionNodeCardPropsEqual);
