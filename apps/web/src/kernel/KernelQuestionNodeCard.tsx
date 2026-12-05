/**
 * Question node card (stem, SHARED_SLOT_INPUT_REGISTRY, annotation/ink/scratchpad surfaces,
 * feedback, and action bar) for KernelAttemptWorkspace.
 */
import type {
  NodeId, ProjectedNodeView, ProjectedView, RunId, VerdictTarget,
} from '@learning-kernel/core';
import {
  type OwnClassKernelClient, type PublicRunSpec, parseQuestionSlotMeta,
  type RunBootstrapData, type ToolActivationController, type ToolPlacementConfig,
} from '@ownclass/web-sdk';
import type { orderingAnswersSchema, releasedKernelReviewSchema } from '@tutor/contract';
import { type MutableRefObject, useEffect, useRef } from 'react';
import type { z } from 'zod';
import { BlockHost } from './BlockHost.js';
import { useSafeLocationSearch } from './KernelFormalQuestionAiSection.js';
import { KernelInkViewer, submittedInkLocator } from './KernelInkViewer.js';
import {
  KernelCloudDraftBanners, KernelNodeFeedbackSection, KernelOrderingSelfReviewSection,
} from './KernelNodeFeedbackSection.js';
import {
  formatOutcomeBadge, type IndexedNode, KERNEL_QUESTION_TYPE_LABELS,
  OPTION_CARD_TYPES, type OutcomeBadge, type ToolPresetMode,
} from './kernel-attempt-formatters.js';
import type { KernelDraftJournalController } from './kernel-draft-journal.js';
import { KernelSealedScratchpad, type useStudentSubmittedEvidence } from './KernelScratchpadPanel.js';
import { fixedOrderingScalar } from './OrderingSlotInput.js';
import {
  createReactBlockRegistry, createReactToolMountRegistry, type KernelToolExtra,
} from './react-registries.js';
import { createReactSlotInputRegistry, readMatchingInput } from './slot-input-renderers.js';
import { ToolMountHost, ToolSurfaceHost } from './ToolMountHost.js';

export const SHARED_BLOCK_REGISTRY = createReactBlockRegistry();
export const SHARED_TOOL_REGISTRY = createReactToolMountRegistry();
const SHARED_SLOT_INPUT_REGISTRY = createReactSlotInputRegistry();

type SpecNode = PublicRunSpec['nodes'][number];
type PublicItem = RunBootstrapData['publicItems'][number];
type PublicItemMap = ReadonlyMap<string, PublicItem>;
type SubmittedEvidenceResult = ReturnType<typeof useStudentSubmittedEvidence>;
type OrderingMap = Record<string, z.infer<typeof orderingAnswersSchema>>;
type ReviewMap = z.infer<typeof releasedKernelReviewSchema>;

export interface KernelWorkspaceSharedProps {
  readonly runId: RunId; readonly localScope: string | undefined; readonly readOnly: boolean;
  readonly view: ProjectedView; readonly publicItems: PublicItemMap; readonly client: OwnClassKernelClient;
  readonly focusedNodeId: NodeId | undefined; readonly onSelectNode: (nodeId: NodeId) => void;
  readonly toolMode: ToolPresetMode; readonly toolController: ToolActivationController;
  readonly effectivePlacement: ToolPlacementConfig;
  readonly companionDrafts: Readonly<Record<string, { readonly text: string; readonly seq: number }>>;
  readonly drafts: KernelDraftJournalController; readonly pendingKeys: ReadonlySet<string>;
  readonly scratchFlushers: MutableRefObject<Map<string, () => Promise<boolean>>>;
  readonly submittedEvidence: SubmittedEvidenceResult;
  readonly orderingMap: OrderingMap | undefined; readonly reviewMap: ReviewMap | undefined;
  readonly onSaveOrderingReview: (
    nodeId: NodeId, target: Extract<VerdictTarget, { scope: 'slot' }>, revision: number, outcome: 'correct' | 'incorrect'
  ) => Promise<void>;
  readonly onSubmitOrAmendNode: (nodeSpec: SpecNode) => Promise<void>;
  readonly onRequestHint: (nodeId: NodeId) => Promise<void>;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function buildStemBlockItem(primaryItem: PublicItem | undefined, meta: ReturnType<typeof parseQuestionSlotMeta>): PublicItem | undefined {
  const hasOptionCards = OPTION_CARD_TYPES.has(meta.questionType) && meta.options.length > 0;
  if (!primaryItem || !hasOptionCards || !isPlainObject(primaryItem.publicPayload)) return primaryItem;
  return { ...primaryItem, publicPayload: { ...primaryItem.publicPayload, options: undefined } };
}

function QuestionCardHeader(p: {
  readonly idx: number; readonly typeLabel: string; readonly meta: ReturnType<typeof parseQuestionSlotMeta>;
  readonly outcomeBadge: OutcomeBadge | null; readonly toolController: ToolActivationController;
  readonly effectivePlacement: ToolPlacementConfig;
  readonly toolCtx: { readonly scopeKey: string; readonly nodeId: NodeId; readonly slotDriverIds: string[]; readonly readOnly: boolean; readonly role: 'student' };
  readonly toolExtra: KernelToolExtra;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--border-hairline)] pb-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center rounded-md bg-[var(--surface-subtle)] px-2.5 py-1 text-xs font-semibold text-foreground tabular-nums">
          第 {p.idx + 1} 题 · {p.typeLabel}
        </span>
        {p.meta.difficulty !== undefined ? (
          <span className="rounded-md bg-[var(--surface-subtle)]/70 px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums">难度 {p.meta.difficulty}</span>
        ) : null}
        {p.meta.knowledge.slice(0, 3).map((tag) => (
          <span key={tag} className="rounded-md border border-[var(--border-hairline)] px-2 py-0.5 text-[11px] text-muted-foreground">#{tag}</span>
        ))}
        {p.outcomeBadge ? (
          <span className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold ${p.outcomeBadge.tone}`}>{p.outcomeBadge.label}</span>
        ) : null}
      </div>
      <ToolMountHost<KernelToolExtra> mount="block-header" registry={SHARED_TOOL_REGISTRY} controller={p.toolController} placement={p.effectivePlacement} context={p.toolCtx} extra={p.toolExtra} />
    </div>
  );
}

function resolveFallbackDeliveredInk(nodeView: ProjectedNodeView): import('@learning-kernel/core').ArtifactRef | undefined {
  const deliveries = nodeView.attempts?.at(-1)?.deliveries;
  if (!deliveries?.length) return undefined;
  const latestBySlot = new Map<string, (typeof deliveries)[number]['entries'][number]['payload']>();
  for (const d of deliveries) {
    for (const e of d.entries) latestBySlot.set(e.slotId, e.payload);
  }
  for (const payload of latestBySlot.values()) {
    const direct = payload.kind === 'reuse_delivery' ? payload.frozenPayload : payload;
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
  readonly readOnly: boolean; readonly canWrite: boolean; readonly isSubmitPending: boolean;
  readonly annotationTargetId: string; readonly submittedInk: ReturnType<typeof submittedInkLocator>;
  readonly drafts: KernelDraftJournalController;
}) {
  const scalarSlots = p.nodeSpec.slots.filter((s) => s.acceptKinds.includes('scalar'));
  return (
    <div id={p.annotationTargetId} className="relative space-y-4">
      {p.stemItem ? (
        <BlockHost itemId={p.stemItem.itemId} itemVersion={p.stemItem.version} className="relative text-[15px] leading-[1.7] text-foreground">
          {SHARED_BLOCK_REGISTRY.render({ item: p.stemItem, mode: p.readOnly ? 'readonly' : 'interactive' })}
        </BlockHost>
      ) : null}
      <QuestionInkPreviewList runId={p.runId} nodeSpec={p.nodeSpec} client={p.client} canWrite={p.canWrite} submittedInk={p.submittedInk} frozenInk={p.drafts.frozenInk} inkDrafts={p.drafts.inkDrafts} />
      <div className="space-y-4 pt-1">
        {scalarSlots.map((slot) => {
          const draftKey = `${p.nodeSpec.nodeId}:${slot.slotId}`;
          const slotItem = slot.itemRef ? p.publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : p.primaryItem;
          const slotMeta = { ...parseQuestionSlotMeta(slotItem), matching: readMatchingInput(slotItem, p.nodeSpec.materialRefs, p.publicItems) };
          return (
            <div key={slot.slotId} onBlur={() => void p.drafts.cloudDrafts.flush(p.nodeSpec.nodeId)}>
              {SHARED_SLOT_INPUT_REGISTRY.render({
                nodeId: p.nodeSpec.nodeId, slot, item: slotItem, meta: slotMeta,
                value: fixedOrderingScalar(slotItem) ?? p.drafts.scalarDrafts[draftKey] ?? '',
                disabled: !p.canWrite || p.isSubmitPending,
                onChange: (nextVal) => p.drafts.changeScalarDraft(p.nodeSpec.nodeId, slot, nextVal),
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function QuestionActionBar(p: {
  readonly readOnly: boolean; readonly canWrite: boolean; readonly canAmendWithOpenAttempt: boolean;
  readonly canHint: boolean; readonly isHintPending: boolean; readonly isSubmitPending: boolean;
  readonly onRequestHint: () => void; readonly onSubmit: () => void;
}) {
  if (p.readOnly) return null;
  const submitLabel = p.isSubmitPending ? '正在保存…' : p.canAmendWithOpenAttempt ? '保存修改' : '提交本题';
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3.5">
      <span className="text-xs text-muted-foreground">{p.canWrite ? '支持随时修改重交，保存后自动同步本轮结果' : '本题已锁定提交'}</span>
      <div className="flex items-center gap-2">
        {p.canHint ? (
          <button type="button" disabled={p.isHintPending} onClick={p.onRequestHint}
            className="min-h-9 max-md:min-h-11 pointer-coarse:min-h-11 rounded-lg border border-[var(--border-control)] bg-card px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50">
            查看思路提示
          </button>
        ) : null}
        <button type="button" disabled={!p.canWrite || p.isSubmitPending} onClick={p.onSubmit}
          className="min-h-9 max-md:min-h-11 pointer-coarse:min-h-11 rounded-lg bg-primary px-4 text-xs font-semibold text-primary-foreground shadow-2xs transition-colors hover:bg-primary/90 disabled:opacity-50">
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

function deriveNodeFlags(nodeView: ProjectedNodeView, readOnly: boolean, hintCount: number) {
  const canSubmit = !readOnly && nodeView.allowedCommands.includes('submit_delivery');
  const canAmend = !readOnly && nodeView.allowedCommands.includes('amend_delivery');
  const hasDeliveries = (nodeView.attempts?.at(-1)?.deliveries.length ?? 0) > 0;
  const unlockedHintCount = Object.keys(nodeView.feedback?.assets ?? {}).filter((k) => /^hint_\d+$/.test(k)).length;
  return {
    canWrite: canSubmit || canAmend,
    canAmendOpen: canAmend && Boolean(nodeView.currentOpenAttemptId),
    canHint: !readOnly && nodeView.allowedCommands.includes('request_hint') && hintCount > unlockedHintCount,
    showSealedScratch: readOnly || hasDeliveries,
  };
}

function buildNodeToolExtra(
  shared: KernelWorkspaceSharedProps, nodeId: NodeId, inkDraftKey: string, annotationTargetId: string, isSubmitPending: boolean
): KernelToolExtra {
  return {
    runId: shared.runId, client: shared.client, annotationTargetId, annotationDraftScope: shared.localScope,
    scratchScope: shared.localScope, scratchBusy: isSubmitPending,
    onScratchSettling: (flush) => {
      if (flush) shared.scratchFlushers.current.set(nodeId, flush);
      else shared.scratchFlushers.current.delete(nodeId);
    },
    workspaceReadOnly: shared.readOnly, nodeId,
    initialInkDoc: shared.drafts.inkDrafts[inkDraftKey], companionDraft: shared.companionDrafts[nodeId],
    onInkChange: (doc) => shared.drafts.changeInkDraft(inkDraftKey, doc),
  };
}

function QuestionEvidenceStatus({
  idx, evidence, showSealedScratch, evidenceError,
}: {
  readonly idx: number;
  readonly evidence: NonNullable<SubmittedEvidenceResult['evidence']> extends ReadonlyMap<string, infer V> ? V | undefined : never;
  readonly showSealedScratch: boolean;
  readonly evidenceError: boolean;
}) {
  return (
    <>
      {evidence?.scratchEvidence && showSealedScratch ? <KernelSealedScratchpad evidence={evidence.scratchEvidence} /> : null}
      {evidence?.inkState === 'legacy_unverified' && !evidence.ink ? (
        <p role="status" className="text-xs text-muted-foreground">正式手写作答 · 历史原稿待核验</p>
      ) : null}
      {idx === 0 && evidenceError ? <p role="status" className="text-xs text-muted-foreground">随交记录暂时无法读取。</p> : null}
    </>
  );
}

function resolveCardClassNames(inMaterialSplit: boolean, isFocused: boolean) {
  return {
    wrapper: inMaterialSplit ? 'scroll-mt-20 space-y-4' : 'scroll-mt-20 flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-center',
    card: `min-w-0 flex-1 space-y-5 rounded-xl border bg-card p-5 text-card-foreground shadow-[var(--card-shadow)] transition-colors sm:p-6 ${
      inMaterialSplit ? 'w-full' : 'w-full max-w-[880px]'
    } ${isFocused ? 'border-[var(--border-strong)]' : 'border-[var(--border-hairline)]'}`,
    floating: inMaterialSplit ? 'w-full' : 'w-full shrink-0 lg:sticky lg:top-18 lg:w-[360px]',
  };
}

export function KernelQuestionNodeCard({
  entry, inMaterialSplit, shared,
}: {
  readonly entry: IndexedNode; readonly inMaterialSplit: boolean; readonly shared: KernelWorkspaceSharedProps;
}) {
  const { nodeSpec, idx } = entry;
  const locationSearch = useSafeLocationSearch();
  const handledAiQuestionRef = useRef<string | null>(null);
  const nodeView = shared.view.nodes?.[nodeSpec.nodeId];
  const primarySlot = nodeSpec.slots[0];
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
  }, [locationSearch, nodeSpec.nodeId, nodeView, primarySlot, shared]);
  if (!nodeView || !primarySlot) return null;

  const primaryItem = primarySlot.itemRef ? shared.publicItems.get(`${primarySlot.itemRef.itemId}@${primarySlot.itemRef.version}`) : undefined;
  const meta = parseQuestionSlotMeta(primaryItem);
  const inkSlot = nodeSpec.slots.find((s) => s.artifactDriverId === 'ownclass.ink') ?? primarySlot;
  const slotDriverIds = nodeSpec.slots.map((s) => s.artifactDriverId).filter((d): d is string => typeof d === 'string');
  const flags = deriveNodeFlags(nodeView, shared.readOnly, meta.hintCount);
  const outcomeBadge = formatOutcomeBadge(nodeView.feedback?.verdictFields?.outcome);
  const typeLabel = KERNEL_QUESTION_TYPE_LABELS[meta.questionType] || meta.questionType || '题目';
  const annotationTargetId = `question-annotation-target-${nodeSpec.nodeId}`;
  const evidence = shared.submittedEvidence.evidence?.get(nodeSpec.nodeId);
  const submittedInk = evidence !== undefined
    ? submittedInkLocator(evidence.ink?.documentUrl, shared.runId, nodeSpec.nodeId)
    : resolveFallbackDeliveredInk(nodeView);
  const isSubmitPending = shared.pendingKeys.has(`submit:${nodeSpec.nodeId}`);
  const toolCtx = { scopeKey: nodeSpec.nodeId, nodeId: nodeSpec.nodeId, slotDriverIds, readOnly: !flags.canWrite, role: 'student' as const };
  const toolExtra = buildNodeToolExtra(shared, nodeSpec.nodeId, `${nodeSpec.nodeId}:${inkSlot.slotId}`, annotationTargetId, isSubmitPending);
  const cls = resolveCardClassNames(inMaterialSplit, shared.focusedNodeId === nodeSpec.nodeId);

  return (
    <div id={`node-${nodeSpec.nodeId}`} data-question-id={nodeSpec.nodeId} onFocusCapture={() => shared.onSelectNode(nodeSpec.nodeId)} onClick={() => shared.onSelectNode(nodeSpec.nodeId)} className={cls.wrapper}>
      <div className={cls.card}>
        <QuestionCardHeader idx={idx} typeLabel={typeLabel} meta={meta} outcomeBadge={outcomeBadge} toolController={shared.toolController} effectivePlacement={shared.effectivePlacement} toolCtx={toolCtx} toolExtra={toolExtra} />
        <QuestionStemAndSlots runId={shared.runId} nodeSpec={nodeSpec} stemItem={buildStemBlockItem(primaryItem, meta)} primaryItem={primaryItem} publicItems={shared.publicItems} client={shared.client} readOnly={shared.readOnly} canWrite={flags.canWrite} isSubmitPending={isSubmitPending} annotationTargetId={annotationTargetId} submittedInk={submittedInk} drafts={shared.drafts} />
        <ToolSurfaceHost<KernelToolExtra> mount="block-overlay" registry={SHARED_TOOL_REGISTRY} controller={shared.toolController} placement={shared.effectivePlacement} context={toolCtx} extra={toolExtra} />
        <div className="space-y-4">
          <ToolSurfaceHost<KernelToolExtra> mount="slot-inline" registry={SHARED_TOOL_REGISTRY} controller={shared.toolController} placement={shared.effectivePlacement} context={toolCtx} extra={toolExtra} />
        </div>
        <QuestionEvidenceStatus idx={idx} evidence={evidence} showSealedScratch={flags.showSealedScratch} evidenceError={Boolean(shared.submittedEvidence.error)} />
        <KernelCloudDraftBanners nodeId={nodeSpec.nodeId} readOnly={shared.readOnly} cloudDrafts={shared.drafts.cloudDrafts} />
        <KernelOrderingSelfReviewSection nodeId={nodeSpec.nodeId} primarySlotId={primarySlot.slotId} primaryItem={primaryItem} nodeView={nodeView} reference={shared.orderingMap?.[nodeSpec.nodeId]} selfReview={shared.reviewMap?.[nodeSpec.nodeId]} pendingKeys={shared.pendingKeys} onSaveOrderingReview={shared.onSaveOrderingReview} />
        <KernelNodeFeedbackSection nodeSpec={nodeSpec} nodeView={nodeView} primarySlot={primarySlot} primaryItem={primaryItem} publicItems={shared.publicItems} outcomeBadge={outcomeBadge} reviewEntry={shared.reviewMap?.[nodeSpec.nodeId]} />
        <QuestionActionBar readOnly={shared.readOnly} canWrite={flags.canWrite} canAmendWithOpenAttempt={flags.canAmendOpen} canHint={flags.canHint} isHintPending={shared.pendingKeys.has(`hint:${nodeSpec.nodeId}`)} isSubmitPending={isSubmitPending} onRequestHint={() => void shared.onRequestHint(nodeSpec.nodeId)} onSubmit={() => void shared.onSubmitOrAmendNode(nodeSpec)} />
      </div>
      <ToolSurfaceHost<KernelToolExtra> mount="floating-panel" registry={SHARED_TOOL_REGISTRY} controller={shared.toolController} placement={shared.effectivePlacement} context={toolCtx} extra={toolExtra} className={cls.floating} />
    </div>
  );
}
