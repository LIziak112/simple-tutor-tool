/**
 * Question node card (stem with inline DirectiveSessionProvider blanks,
 * non-exclusive three-canvas layout, optional flag/unsure toggles, feedback, and conditional per-question action bar).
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
  type releasedKernelReviewSchema,
  studentAnswerFromScalar,
} from '@tutor/contract';
import { Flag, HelpCircle } from 'lucide-react';
import {
  type MutableRefObject,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { z } from 'zod';
import {
  type DirectiveFillState,
  DirectiveSessionProvider,
} from '@/features/markdown/directives/session-context';
import { BlockHost } from './BlockHost.js';
import { KernelAiCompanionDock, useAiCompanionDisplayMode } from './KernelAiCompanionDock.js';
import { KernelFormalInkWorkspace } from './KernelFormalInkWorkspace.js';
import { useSafeLocationSearch } from './KernelFormalQuestionAiSection.js';
import { KernelInkViewer, submittedInkLocator } from './KernelInkViewer.js';
import {
  KernelCloudDraftBanners, KernelNodeFeedbackSection, KernelOrderingSelfReviewSection,
} from './KernelNodeFeedbackSection.js';
import type { ScratchpadLayoutMode } from './KernelNoteScratchpad.js';
import {
  KernelSealedScratchpad,
  readStoredScratchStrokeCount,
  type useStudentSubmittedEvidence,
} from './KernelScratchpadPanel.js';
import {
  formatOutcomeBadge, type IndexedNode, KERNEL_QUESTION_TYPE_LABELS,
  OPTION_CARD_TYPES, type OutcomeBadge,
} from './kernel-attempt-formatters.js';
import type { KernelDraftJournalController } from './kernel-draft-journal.js';
import { fixedOrderingScalar } from './OrderingSlotInput.js';
import {
  createReactBlockRegistry, createReactToolMountRegistry, type KernelToolExtra,
} from './react-registries.js';
import {
  countInlineStemBlanks,
  createReactSlotInputRegistry,
  type FormalInkSlotMountProps,
  type OwnClassSlotInputContext,
  readMatchingInput,
} from './slot-input-renderers.js';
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
  readonly showCardSubmitBar: boolean;
  readonly view: ProjectedView; readonly publicItems: PublicItemMap; readonly client: OwnClassKernelClient;
  readonly focusedNodeId: NodeId | undefined; readonly onSelectNode: (nodeId: NodeId) => void;
  readonly toolController: ToolActivationController;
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

const FLAG_BTN_BASE =
  'inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-lg border px-2.5 text-xs font-medium transition-colors';

const HINT_BTN_CLASS =
  'min-h-11 pointer-coarse:min-h-11 rounded-lg border border-[var(--border-control)] bg-card px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50';

function QuestionCardHeader(p: {
  readonly idx: number; readonly typeLabel: string; readonly meta: ReturnType<typeof parseQuestionSlotMeta>;
  readonly outcomeBadge: OutcomeBadge | null; readonly toolController: ToolActivationController;
  readonly effectivePlacement: ToolPlacementConfig;
  readonly toolCtx: { readonly scopeKey: string; readonly nodeId: NodeId; readonly slotDriverIds: string[]; readonly readOnly: boolean; readonly role: 'student' };
  readonly toolExtra: KernelToolExtra;
  readonly isFlagged?: boolean | undefined;
  readonly isUnsure?: boolean | undefined;
  readonly onToggleFlagged?: (() => void) | undefined;
  readonly onToggleUnsure?: (() => void) | undefined;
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
      <div className="flex flex-wrap items-center gap-1.5">
        {p.onToggleFlagged ? (
          <button
            type="button"
            aria-pressed={Boolean(p.isFlagged)}
            onClick={(e) => {
              e.stopPropagation();
              p.onToggleFlagged?.();
            }}
            className={`${FLAG_BTN_BASE} ${
              p.isFlagged
                ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]'
                : 'border-[var(--border-control)] bg-card text-foreground hover:bg-[var(--surface-hover)]'
            }`}
          >
            <Flag aria-hidden className="size-3.5 shrink-0" />
            <span>待检查</span>
          </button>
        ) : null}
        {p.onToggleUnsure ? (
          <button
            type="button"
            aria-pressed={Boolean(p.isUnsure)}
            onClick={(e) => {
              e.stopPropagation();
              p.onToggleUnsure?.();
            }}
            className={`${FLAG_BTN_BASE} ${
              p.isUnsure
                ? 'border-primary bg-[var(--surface-selected)] text-primary'
                : 'border-[var(--border-control)] bg-card text-foreground hover:bg-[var(--surface-hover)]'
            }`}
          >
            <HelpCircle aria-hidden className="size-3.5 shrink-0" />
            <span>不会</span>
          </button>
        ) : null}
        <ToolMountHost<KernelToolExtra>
          mount="block-header"
          registry={SHARED_TOOL_REGISTRY}
          controller={p.toolController}
          placement={p.effectivePlacement}
          context={p.toolCtx}
          extra={p.toolExtra}
        />
      </div>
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
  readonly inlineBlankCount: number;
  readonly fillSessionState: DirectiveFillState | undefined;
  readonly stemPreviewNode: ReactNode;
  readonly formalInkExpanded: boolean;
  readonly onFormalInkExpandedChange: (expanded: boolean) => void;
}) {
  const scalarSlots = p.nodeSpec.slots.filter((s) => s.acceptKinds.includes('scalar'));
  const pureInkSlots = p.nodeSpec.slots.filter(
    (s) => s.artifactDriverId === 'ownclass.ink' && !s.acceptKinds.includes('scalar'),
  );
  const stemNode = p.stemItem ? (
    <BlockHost itemId={p.stemItem.itemId} itemVersion={p.stemItem.version} className="relative text-[15px] leading-[1.7] text-foreground">
      {SHARED_BLOCK_REGISTRY.render({ item: p.stemItem, mode: p.readOnly ? 'readonly' : 'interactive' })}
    </BlockHost>
  ) : null;

  return (
    <div id={p.annotationTargetId} className="relative space-y-4">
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
      <div className="space-y-4 pt-1">
        {scalarSlots.map((slot) => {
          const draftKey = `${p.nodeSpec.nodeId}:${slot.slotId}`;
          const slotItem = slot.itemRef ? p.publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : p.primaryItem;
          const parsedMeta = parseQuestionSlotMeta(slotItem);
          const hasFormalInkOnSlot =
            !p.readOnly &&
            p.canWrite &&
            (slot.artifactDriverId === 'ownclass.ink' || parsedMeta.questionType === 'response');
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
          const slotCtx: OwnClassSlotInputContext = {
            nodeId: p.nodeSpec.nodeId,
            slot,
            item: slotItem,
            meta: {
              ...parsedMeta,
              matching: readMatchingInput(slotItem, p.nodeSpec.materialRefs, p.publicItems),
              inlineBlankCount: p.inlineBlankCount,
              ...(formalInkProps ? { formalInk: formalInkProps } : {}),
            },
            value: fixedOrderingScalar(slotItem) ?? p.drafts.scalarDrafts[draftKey] ?? '',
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
        {!p.readOnly && p.canWrite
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

function QuestionActionBar(p: {
  readonly readOnly: boolean; readonly showSubmitBar: boolean;
  readonly canWrite: boolean; readonly canAmendWithOpenAttempt: boolean;
  readonly canHint: boolean; readonly isHintPending: boolean; readonly isSubmitPending: boolean;
  readonly onRequestHint: () => void; readonly onSubmit: () => void;
}) {
  if (p.readOnly) return null;
  if (!p.showSubmitBar) {
    if (!p.canHint) return null;
    return (
      <div className="flex items-center justify-start pt-1">
        <button type="button" disabled={p.isHintPending} onClick={p.onRequestHint} className={HINT_BTN_CLASS}>
          查看思路提示
        </button>
      </div>
    );
  }
  const submitLabel = p.isSubmitPending ? '正在保存…' : p.canAmendWithOpenAttempt ? '保存修改' : '提交本题';
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3.5">
      <span className="text-xs text-muted-foreground">{p.canWrite ? '支持随时修改重交，保存后自动同步本轮结果' : '本题已锁定提交'}</span>
      <div className="flex items-center gap-2">
        {p.canHint ? (
          <button type="button" disabled={p.isHintPending} onClick={p.onRequestHint} className={HINT_BTN_CLASS}>
            查看思路提示
          </button>
        ) : null}
        <button type="button" disabled={!p.canWrite || p.isSubmitPending} onClick={p.onSubmit}
          className="min-h-11 pointer-coarse:min-h-11 rounded-lg bg-primary px-4 text-xs font-semibold text-primary-foreground shadow-2xs transition-colors hover:bg-primary/90 disabled:opacity-50">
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

function resolveCardClassNames(
  inMaterialSplit: boolean,
  isFocused: boolean,
  sideBySideScratch: boolean,
  isDockedOpen: boolean,
) {
  const dockWidth = inMaterialSplit
    ? 'w-full'
    : isDockedOpen
      ? sideBySideScratch
        ? 'mx-auto w-full max-w-[1680px]'
        : 'mx-auto w-full max-w-[1280px]'
      : sideBySideScratch
        ? 'mx-auto w-full max-w-[1360px]'
        : 'mx-auto w-full max-w-[880px]';
  return {
    wrapper: 'scroll-mt-20 w-full',
    dock: dockWidth,
    card: `min-w-0 w-full space-y-5 rounded-xl border bg-card p-5 text-card-foreground shadow-[var(--card-shadow)] transition-colors sm:p-6 ${
      isFocused ? 'border-[var(--border-strong)]' : 'border-[var(--border-hairline)]'
    }`,
  };
}

export function KernelQuestionNodeCard({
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
  const [companionDisplayMode] = useAiCompanionDisplayMode();
  const handledAiQuestionRef = useRef<string | null>(null);
  const nodeView = shared.view.nodes?.[nodeSpec.nodeId];
  const primarySlot = nodeSpec.slots[0];

  const [formalInkExpanded, setFormalInkExpanded] = useState(true);
  const [scratchLayout, setScratchLayout] = useState<ScratchpadLayoutMode>('bottom');
  const [scratchStrokeCount, setScratchStrokeCount] = useState<number>(() =>
    readStoredScratchStrokeCount(shared.localScope, nodeSpec.nodeId),
  );

  useEffect(() => {
    setScratchStrokeCount(readStoredScratchStrokeCount(shared.localScope, nodeSpec.nodeId));
  }, [nodeSpec.nodeId, shared.localScope]);

  const subscribeScope = useCallback(
    (cb: () => void) => shared.toolController.subscribeScope(nodeSpec.nodeId, cb),
    [nodeSpec.nodeId, shared.toolController],
  );
  const getScopeVersion = useCallback(
    () => shared.toolController.getScopeVersion(nodeSpec.nodeId),
    [nodeSpec.nodeId, shared.toolController],
  );
  useSyncExternalStore(subscribeScope, getScopeVersion, getScopeVersion);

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

  const primaryItem = primarySlot?.itemRef
    ? shared.publicItems.get(`${primarySlot.itemRef.itemId}@${primarySlot.itemRef.version}`)
    : undefined;
  const meta = useMemo(() => parseQuestionSlotMeta(primaryItem), [primaryItem]);
  const stemItem = useMemo(() => buildStemBlockItem(primaryItem, meta), [meta, primaryItem]);
  const stemMd = isPlainObject(primaryItem?.publicPayload) && typeof primaryItem.publicPayload['stemMd'] === 'string'
    ? primaryItem.publicPayload['stemMd']
    : '';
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

  const hasFormalInkInline =
    !shared.readOnly &&
    flags.canWrite &&
    (slotDriverIds.includes('ownclass.ink') || meta.questionType === 'response');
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
    scratchScope: shared.localScope,
    scratchBusy: isSubmitPending,
    scratchStrokeCount,
    onScratchStrokeCountChange: setScratchStrokeCount,
    scratchLayout,
    onScratchLayoutChange: setScratchLayout,
    stemPreviewNode,
    formalInkManagedInline: hasFormalInkInline,
    formalInkExpanded,
    onExpandFormalInk: () => setFormalInkExpanded(true),
    onCollapseFormalInk: () => setFormalInkExpanded(false),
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

  const isScratchActive = shared.toolController.isActive(nodeSpec.nodeId, 'ownclass.scratchpad');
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
  const cls = resolveCardClassNames(
    inMaterialSplit,
    shared.focusedNodeId === nodeSpec.nodeId,
    sideBySideScratch,
    isDockedOpen,
  );

  return (
    <div
      id={`node-${nodeSpec.nodeId}`}
      data-question-id={nodeSpec.nodeId}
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
          <QuestionCardHeader
            idx={idx}
            typeLabel={typeLabel}
            meta={meta}
            outcomeBadge={outcomeBadge}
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
            className={sideBySideScratch ? 'grid gap-5 md:grid-cols-2 md:items-start' : 'space-y-4'}
          >
            <div className="min-w-0 space-y-4">
              <QuestionStemAndSlots
                runId={shared.runId}
                nodeSpec={nodeSpec}
                stemItem={stemItem}
                primaryItem={primaryItem}
                publicItems={shared.publicItems}
                client={shared.client}
                readOnly={shared.readOnly}
                canWrite={flags.canWrite}
                isSubmitPending={isSubmitPending}
                annotationTargetId={annotationTargetId}
                submittedInk={submittedInk}
                drafts={shared.drafts}
                inlineBlankCount={inlineBlankCount}
                fillSessionState={fillSessionState}
                stemPreviewNode={stemPreviewNode}
                formalInkExpanded={formalInkExpanded}
                onFormalInkExpandedChange={(next) => {
                  setFormalInkExpanded(next);
                  if (!next) shared.toolController.deactivate(nodeSpec.nodeId, 'ownclass.ink');
                }}
              />
            </div>
            <div className="min-w-0 space-y-4">
              <ToolSurfaceHost<KernelToolExtra>
                mount="slot-inline"
                registry={SHARED_TOOL_REGISTRY}
                controller={shared.toolController}
                placement={shared.effectivePlacement}
                context={toolCtx}
                extra={toolExtra}
              />
            </div>
          </div>
          <ToolSurfaceHost<KernelToolExtra>
            mount="block-overlay"
            registry={SHARED_TOOL_REGISTRY}
            controller={shared.toolController}
            placement={shared.effectivePlacement}
            context={toolCtx}
            extra={toolExtra}
          />
          <QuestionEvidenceStatus
            idx={idx}
            evidence={evidence}
            showSealedScratch={flags.showSealedScratch}
            evidenceError={Boolean(shared.submittedEvidence.error)}
          />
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
          />
          <QuestionActionBar
            readOnly={shared.readOnly}
            showSubmitBar={shared.showCardSubmitBar}
            canWrite={flags.canWrite}
            canAmendWithOpenAttempt={flags.canAmendOpen}
            canHint={flags.canHint}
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
