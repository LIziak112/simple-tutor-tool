/**
 * OwnClass v3 Student Attempt Workspace (v11 Focus Cabin + Pluggable Slot Inputs + Dynamic Tool Mounts)
 *
 * - FocusCabinHeader + QuestionPillStrip top chrome (eliminating redundant 224px left rail)
 * - Automatic 42% / 58% desktop split workbench when reading materials exist (`nodeSpec.materialRefs.length > 0`),
 *   and centered max-w-[880px] focus card for standalone questions
 * - Preserves custom tool placement and server-projected command availability.
 * - Zero transform / filter / backdrop-filter / contain on any ancestor of handwriting canvases
 */
import type {
  ActorOpaqueId, NamespaceId, NodeId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import { KERNEL_ID_PATTERN } from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import { ToolActivationController, type ToolPlacementConfig } from '@ownclass/web-sdk';
import { orderingAnswersSchema, releasedKernelReviewSchema } from '@tutor/contract';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { FocusCabinHeader } from '@/components/patterns/FocusCabinHeader';
import { type QuestionPillItem, QuestionPillStrip } from '@/components/patterns/QuestionPillStrip';
import { SelectionTutorPopover } from '@/components/patterns/SelectionTutorPopover';
import { usePwaUpdateGuard } from '@/lib/pwa-update-safety';
import type { KernelInkDoc } from './KernelInkPad.js';
import { KernelMaterialSegmentSection, useMaterialInkControllers } from './KernelMaterialSplitSection.js';
import { KernelQuestionNodeCard, type KernelWorkspaceSharedProps, SHARED_TOOL_REGISTRY } from './KernelQuestionNodeCard.js';
import { useStudentSubmittedEvidence } from './KernelScratchpadPanel.js';
import {
  buildToolPlacement, extractScalarDraftsFromView, groupNodeSegments, inferInitialToolMode,
  resolveQuestionPillStatus, resolveWorkspaceSaveIndicator, type ToolPresetMode,
} from './kernel-attempt-formatters.js';
import { hasActiveInkStrokes, type KernelDraftJournalController, useKernelDraftJournal } from './kernel-draft-journal.js';
import { fixedOrderingScalar } from './OrderingSlotInput.js';
import type { KernelToolExtra } from './react-registries.js';
import { ToolMountHost } from './ToolMountHost.js';
import { useKernelAttemptTelemetry } from './use-kernel-attempt-telemetry.js';
import { useKernelProjectionState, useKernelSubmissionActions } from './use-kernel-submission-actions.js';

export interface KernelWorkspaceDraftBridge {
  readonly hasUnsubmittedDraftChanges: boolean;
  readonly canSatisfyAllRequiredOnFlush: boolean;
  readonly flushUnsubmittedDrafts: () => Promise<boolean>;
}

export interface KernelAttemptWorkspaceProps {
  readonly runId: RunId;
  readonly namespaceId?: NamespaceId | undefined;
  readonly principalId?: PrincipalId | undefined;
  readonly learnerOpaqueId?: ActorOpaqueId | undefined;
  readonly originErasureSeq?: number | undefined;
  readonly authContextEpoch?: number | undefined;
  readonly spec: PublicRunSpec;
  readonly publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>;
  readonly client: OwnClassKernelClient;
  readonly toolPlacement?: ToolPlacementConfig | undefined;
  readonly readOnly?: boolean | undefined;
  readonly initialView?: ProjectedView | undefined;
  readonly latestServerView?: ProjectedView | undefined;
  readonly onActiveViewChange?: ((view: ProjectedView) => void) | undefined;
  readonly onDraftBridgeChange?: ((bridge: KernelWorkspaceDraftBridge | null) => void) | undefined;
  readonly releasedOrderingReferences?: unknown;
  readonly releasedReviews?: unknown;
  readonly onCommandComplete?: (() => void) | undefined;
  readonly headerTitle?: string | undefined;
  readonly headerSubtitle?: ReactNode | undefined;
  readonly backHref?: string | undefined;
  readonly backLabel?: string | undefined;
}

const TOOL_MODE_OPTIONS = [['block-header', '题头工具'], ['page-header', '顶栏工具'], ['hidden', '简洁']] as const;

type DraftSnapshotFields = Pick<KernelDraftJournalController, 'scalarDrafts' | 'inkDrafts' | 'frozenInk' | 'dirtyInkKeys'>;

function countNodeDeliveries(nodeView: ProjectedNodeView | undefined): number {
  return nodeView?.attempts?.at(-1)?.deliveries?.length ?? 0;
}

function countSubmittedNodes(nodes: PublicRunSpec['nodes'], view: ProjectedView): number {
  return nodes.reduce((acc, n) => acc + (countNodeDeliveries(view.nodes?.[n.nodeId]) > 0 ? 1 : 0), 0);
}

function hasNodeLocalDraft(
  nodeSpec: PublicRunSpec['nodes'][number],
  publicItems: KernelAttemptWorkspaceProps['publicItems'],
  drafts: Pick<DraftSnapshotFields, 'scalarDrafts' | 'inkDrafts' | 'frozenInk'>,
): boolean {
  return nodeSpec.slots.some((slot) => {
    const key = `${nodeSpec.nodeId}:${slot.slotId}`;
    const hasInk =
      slot.acceptKinds.includes('artifact_ref') &&
      slot.artifactDriverId === 'ownclass.ink' &&
      Boolean(drafts.frozenInk[key] || hasActiveInkStrokes(drafts.inkDrafts[key]));
    if (hasInk) return true;
    if (!slot.acceptKinds.includes('scalar')) return false;
    const item = slot.itemRef ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : undefined;
    const scalar = fixedOrderingScalar(item) ?? drafts.scalarDrafts[key]?.trim();
    return Boolean(scalar);
  });
}

function nodeHasDeliveredArtifact(nodeView: ProjectedNodeView | undefined, targetSlotId: SlotId): boolean {
  const deliveries = nodeView?.attempts?.at(-1)?.deliveries ?? [];
  for (let i = deliveries.length - 1; i >= 0; i--) {
    const delivery = deliveries[i];
    if (!delivery) continue;
    for (const entry of delivery.entries) {
      if (entry.slotId !== targetSlotId) continue;
      const payload = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
      return payload?.kind === 'artifact_ref';
    }
  }
  return false;
}

function hasNonEmptyEffectiveAnswer(
  nodeSpec: PublicRunSpec['nodes'][number],
  nodeView: ProjectedNodeView | undefined,
  deliveredScalars: Readonly<Record<string, string>>,
  publicItems: KernelAttemptWorkspaceProps['publicItems'],
  drafts: DraftSnapshotFields,
): boolean {
  return nodeSpec.slots.some((slot) => {
    const key = `${nodeSpec.nodeId}:${slot.slotId}`;
    if (slot.acceptKinds.includes('scalar')) {
      const item = slot.itemRef ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : undefined;
      const effectiveScalar = fixedOrderingScalar(item) ?? drafts.scalarDrafts[key] ?? deliveredScalars[key] ?? '';
      if (effectiveScalar.trim().length > 0) return true;
    }
    if (slot.acceptKinds.includes('artifact_ref') && slot.artifactDriverId === 'ownclass.ink') {
      const localInkPresent = Boolean(drafts.frozenInk[key] || hasActiveInkStrokes(drafts.inkDrafts[key]));
      if (drafts.dirtyInkKeys.has(key)) return localInkPresent;
      if (localInkPresent || nodeHasDeliveredArtifact(nodeView, slot.slotId)) return true;
    }
    return false;
  });
}

export function collectNodesNeedingSubmissionFlush(
  spec: PublicRunSpec,
  view: ProjectedView | null,
  publicItems: KernelAttemptWorkspaceProps['publicItems'],
  drafts: DraftSnapshotFields,
): PublicRunSpec['nodes'][number][] {
  if (!view) return [];
  const deliveredScalars = extractScalarDraftsFromView(view);
  const dirtyNodes: PublicRunSpec['nodes'][number][] = [];
  for (const nodeSpec of spec.nodes) {
    const nodeView = view.nodes?.[nodeSpec.nodeId];
    if (!nodeView) continue;
    const writable = nodeView.allowedCommands.includes('submit_delivery') || nodeView.allowedCommands.includes('amend_delivery');
    if (!writable) continue;
    if (countNodeDeliveries(nodeView) === 0) {
      if (hasNodeLocalDraft(nodeSpec, publicItems, drafts)) dirtyNodes.push(nodeSpec);
      continue;
    }
    const hasAmendedSlot = nodeSpec.slots.some((slot) => {
      const key = `${nodeSpec.nodeId}:${slot.slotId}`;
      if (slot.acceptKinds.includes('artifact_ref') && slot.artifactDriverId === 'ownclass.ink' && drafts.dirtyInkKeys.has(key)) {
        return true;
      }
      if (!slot.acceptKinds.includes('scalar')) return false;
      const item = slot.itemRef ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : undefined;
      if (fixedOrderingScalar(item) !== undefined) return false;
      return (drafts.scalarDrafts[key] ?? '') !== (deliveredScalars[key] ?? '');
    });
    if (hasAmendedSlot) dirtyNodes.push(nodeSpec);
  }
  return dirtyNodes;
}

function buildPillItems(
  spec: PublicRunSpec, view: ProjectedView, publicItems: KernelAttemptWorkspaceProps['publicItems'],
  drafts: KernelDraftJournalController, focusedNodeId: NodeId | undefined,
): QuestionPillItem[] {
  return spec.nodes.map((nodeSpec, idx) => {
    const nv = view.nodes?.[nodeSpec.nodeId];
    const { status, statusText } = resolveQuestionPillStatus(
      nv?.feedback?.verdictFields?.outcome,
      countNodeDeliveries(nv) > 0,
      hasNodeLocalDraft(nodeSpec, publicItems, drafts),
    );
    return {
      id: nodeSpec.nodeId, index: idx, href: `#node-${nodeSpec.nodeId}`,
      ariaLabel: `第 ${idx + 1} 题（${statusText}）`, current: focusedNodeId === nodeSpec.nodeId, status,
    };
  });
}

function resolveTutorTargetNode(questionId: string | undefined, activeNodeId: NodeId | undefined, fallbackNodeId: NodeId | undefined): NodeId | undefined {
  if (questionId && KERNEL_ID_PATTERN.test(questionId)) return questionId as NodeId;
  return activeNodeId ?? fallbackNodeId;
}

function isFocusedNodeWritable(focusedSpec: PublicRunSpec['nodes'][number] | undefined, view: ProjectedView): boolean {
  const nv = focusedSpec ? view.nodes?.[focusedSpec.nodeId] : undefined;
  if (!nv) return false;
  return nv.allowedCommands.includes('submit_delivery') || nv.allowedCommands.includes('amend_delivery');
}

function resolveFocusedInkKey(focusedSpec: PublicRunSpec['nodes'][number] | undefined): string | undefined {
  if (!focusedSpec) return undefined;
  const inkSlot = focusedSpec.slots.find((s) => s.artifactDriverId === 'ownclass.ink') ?? focusedSpec.slots[0];
  return inkSlot ? `${focusedSpec.nodeId}:${inkSlot.slotId}` : undefined;
}

function buildPageHeaderContext(
  focusedSpec: PublicRunSpec['nodes'][number] | undefined,
  readOnly: boolean,
  canWrite: boolean,
  companionDrafts: Readonly<Record<string, { readonly text: string; readonly seq: number }>>,
) {
  const slotDriverIds = focusedSpec ? focusedSpec.slots.map((s) => s.artifactDriverId).filter((d): d is string => typeof d === 'string') : [];
  return {
    scopeKey: focusedSpec ? focusedSpec.nodeId : 'page',
    ...(focusedSpec ? { nodeId: focusedSpec.nodeId, companionDraft: companionDrafts[focusedSpec.nodeId] } : {}),
    slotDriverIds,
    readOnly: readOnly || !canWrite,
    role: 'student' as const,
  };
}

function buildPageHeaderExtra(
  runId: RunId, client: OwnClassKernelClient, readOnly: boolean,
  focusedSpec: PublicRunSpec['nodes'][number] | undefined, inkKey: string | undefined, drafts: KernelDraftJournalController,
): KernelToolExtra {
  const initialInk = inkKey ? drafts.inkDrafts[inkKey] : undefined;
  return {
    runId, client, workspaceReadOnly: readOnly,
    ...(focusedSpec ? { nodeId: focusedSpec.nodeId } : {}),
    ...(initialInk ? { initialInkDoc: initialInk } : {}),
    ...(inkKey ? { onInkChange: (doc: KernelInkDoc) => drafts.changeInkDraft(inkKey, doc) } : {}),
  };
}

function FocusWorkspaceBanners({
  quotedExcerpt, onDismissQuote, errorMsg,
}: {
  readonly quotedExcerpt: { readonly nodeId: NodeId; readonly text: string } | null;
  readonly onDismissQuote: () => void;
  readonly errorMsg: string | null;
}) {
  return (
    <>
      {quotedExcerpt ? (
        <div role="region" aria-label="题面摘录提示" className="mx-auto flex max-w-[880px] flex-wrap items-start justify-between gap-3 rounded-xl border border-[var(--status-info-border)] bg-[var(--status-info-bg)] px-4 py-3 text-xs leading-relaxed">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="font-semibold text-[var(--status-info-fg)]">已摘录题面片段（可对照下方提示或手写演算）</p>
            <blockquote className="border-l-2 border-[var(--status-info-border)] pl-2.5 text-muted-foreground">{quotedExcerpt.text}</blockquote>
          </div>
          <button type="button" onClick={onDismissQuote} className="min-h-8 max-md:min-h-11 pointer-coarse:min-h-11 rounded-lg border border-[var(--border-control)] bg-card px-2.5 text-xs text-muted-foreground hover:text-foreground">
            收起摘录
          </button>
        </div>
      ) : null}
      {errorMsg ? (
        <div role="alert" className="mx-auto max-w-[880px] rounded-xl border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-4 py-3 text-xs font-medium text-[var(--status-danger-fg)]">
          {errorMsg}
        </div>
      ) : null}
    </>
  );
}

function FocusTopHeader(p: {
  readonly headerTitle: string | undefined; readonly headerSubtitle: ReactNode | undefined;
  readonly submittedCount: number; readonly totalCount: number; readonly summary: ProjectedView['summary'];
  readonly backHref: string; readonly backLabel: string;
  readonly saveIndicator: ReturnType<typeof resolveWorkspaceSaveIndicator>;
  readonly pillItems: QuestionPillItem[]; readonly onSelectNode: (id: NodeId) => void;
  readonly toolMode: ToolPresetMode; readonly onToolModeChange: (m: ToolPresetMode) => void;
  readonly toolController: ToolActivationController; readonly effectivePlacement: ToolPlacementConfig;
  readonly pageHeaderContext: ReturnType<typeof buildPageHeaderContext>; readonly pageHeaderExtra: KernelToolExtra;
}) {
  return (
    <FocusCabinHeader
      title={p.headerTitle ?? '专注练习'}
      subtitle={
        <>
          {p.headerSubtitle ? <span>{p.headerSubtitle} · </span> : null}
          <span>已提交 {p.submittedCount} / {p.totalCount} 题</span>
          {p.summary ? <span className="font-medium text-foreground">· 答对 {p.summary.numerator} / {p.summary.denominator}</span> : null}
        </>
      }
      backHref={p.backHref} backLabel={p.backLabel} saveStatus={p.saveIndicator}
      centerSlot={<QuestionPillStrip items={p.pillItems} onSelect={(id) => p.onSelectNode(id as NodeId)} />}
      actionsSlot={
        <div className="flex flex-wrap items-center gap-1.5">
          <div role="group" aria-label="工具栏位置" className="hidden items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] p-0.5 text-[11px] sm:inline-flex">
            {TOOL_MODE_OPTIONS.map(([mode, label]) => (
              <button key={mode} type="button" aria-pressed={p.toolMode === mode} onClick={() => p.onToolModeChange(mode)}
                className={`max-md:min-h-11 pointer-coarse:min-h-11 rounded-md px-2 py-1 font-medium transition-colors ${p.toolMode === mode ? 'bg-card text-foreground shadow-2xs' : 'text-muted-foreground hover:text-foreground'}`}>
                {label}
              </button>
            ))}
          </div>
          <ToolMountHost<KernelToolExtra> mount="page-header" registry={SHARED_TOOL_REGISTRY} controller={p.toolController} placement={p.effectivePlacement} context={p.pageHeaderContext} extra={p.pageHeaderExtra} />
        </div>
      }
      className="-mx-3 sm:-mx-6"
    />
  );
}

export function KernelAttemptWorkspace(props: KernelAttemptWorkspaceProps) {
  const contextIdentity = JSON.stringify([
    props.namespaceId, props.principalId, props.authContextEpoch ?? 1, props.runId,
    props.initialView?.projectionVersion?.restoreIncarnation ?? 1,
  ]);
  const localScope = props.namespaceId && props.principalId ? contextIdentity : undefined;
  return <AttemptWorkspace key={contextIdentity} {...props} localScope={localScope} />;
}

function collectRunDeliveryIds(nodes: PublicRunSpec['nodes'], view: ProjectedView | null) {
  if (!view || !view.nodes) return [];
  return nodes.flatMap(({ nodeId }) => view.nodes?.[nodeId]?.attempts?.at(-1)?.deliveries.map((d) => d.factId) ?? []);
}

function renderEarlyWorkspaceGate(
  readOnly: boolean, receipt: string, retryDraftRead: () => void, view: ProjectedView | null, errorMsg: string | null,
): ReactNode | null {
  if (!readOnly && (receipt === 'loading' || receipt === 'read_error')) {
    return (
      <div role="status" className="mx-auto max-w-3xl p-8 text-sm">
        {receipt === 'loading' ? '正在读取本机草稿…' : <button type="button" onClick={retryDraftRead}>本机草稿读取失败 · 重试</button>}
      </div>
    );
  }
  if (!view) {
    return (
      <div className="mx-auto flex min-h-[55vh] max-w-3xl items-center justify-center p-8 text-sm text-muted-foreground">
        {errorMsg ? `加载失败：${errorMsg}` : '正在打开练习工作区…'}
      </div>
    );
  }
  return null;
}

function AttemptWorkspace(p: KernelAttemptWorkspaceProps & { readonly localScope: string | undefined }) {
  const readOnly = p.readOnly ?? false;
  const [activeNodeId, setActiveNodeId] = useState<NodeId | undefined>(() => p.spec.nodes[0]?.nodeId);
  const [quotedExcerpt, setQuotedExcerpt] = useState<{ readonly nodeId: NodeId; readonly text: string } | null>(null);
  const [companionDrafts, setCompanionDrafts] = useState<Record<string, { readonly text: string; readonly seq: number }>>({});
  const companionSeqRef = useRef(0);
  const mainColumnRef = useRef<HTMLElement>(null);
  const [toolMode, setToolMode] = useState<ToolPresetMode>(() => inferInitialToolMode(p.toolPlacement));

  const projection = useKernelProjectionState({ runId: p.runId, namespaceId: p.namespaceId, principalId: p.principalId, authContextEpoch: p.authContextEpoch, initialView: p.initialView });
  const drafts = useKernelDraftJournal({ runId: p.runId, localScope: p.localScope, readOnly, spec: p.spec, publicItems: p.publicItems, client: p.client, initialView: p.initialView, view: projection.view, activeNodeId });
  const telemetry = useKernelAttemptTelemetry({ runId: p.runId, readOnly, activeNodeId, spec: p.spec, client: p.client });
  const submission = useKernelSubmissionActions({ runId: p.runId, localScope: p.localScope, readOnly, client: p.client, publicItems: p.publicItems, initialView: p.initialView, projection, drafts, telemetry, onCommandComplete: p.onCommandComplete });

  const onActiveViewChangeRef = useRef(p.onActiveViewChange);
  onActiveViewChangeRef.current = p.onActiveViewChange;
  const onDraftBridgeChangeRef = useRef(p.onDraftBridgeChange);
  onDraftBridgeChangeRef.current = p.onDraftBridgeChange;

  useEffect(() => {
    if (p.latestServerView && p.latestServerView.runId === p.runId) {
      projection.acceptServerProjection(p.latestServerView);
    }
  }, [p.latestServerView, p.runId]);

  useEffect(() => {
    if (projection.view) onActiveViewChangeRef.current?.(projection.view);
  }, [projection.view]);

  const draftReady = readOnly || (drafts.draftReceipt !== 'loading' && drafts.draftReceipt !== 'read_error');
  const snapshotRef = useRef({ readOnly, draftReady, spec: p.spec, publicItems: p.publicItems, projection, drafts, submission });
  snapshotRef.current = { readOnly, draftReady, spec: p.spec, publicItems: p.publicItems, projection, drafts, submission };

  const flushUnsubmittedDraftsRef = useRef(async (): Promise<boolean> => {
    await snapshotRef.current.submission.waitForInFlight();
    const snap = snapshotRef.current;
    if (snap.readOnly || !snap.draftReady) return true;
    const latestView = snap.projection.latestViewRef.current ?? snap.projection.view;
    if (!latestView) return false;
    const latestDrafts: DraftSnapshotFields = {
      scalarDrafts: snap.drafts.scalarDrafts,
      inkDrafts: snap.drafts.inkDrafts,
      frozenInk: snap.drafts.frozenInk,
      dirtyInkKeys: snap.drafts.dirtyInkKeysRef.current,
    };
    const nodesToFlush = collectNodesNeedingSubmissionFlush(snap.spec, latestView, snap.publicItems, latestDrafts);
    if (nodesToFlush.length === 0) return true;
    const deliveredScalars = extractScalarDraftsFromView(latestView);
    for (const nodeSpec of nodesToFlush) {
      if (!hasNonEmptyEffectiveAnswer(nodeSpec, latestView.nodes?.[nodeSpec.nodeId], deliveredScalars, snap.publicItems, latestDrafts)) {
        snap.submission.setErrorMsg('请先填写答案或完成手写作答后再提交。');
        return false;
      }
    }
    for (const nodeSpec of nodesToFlush) {
      if (!(await snap.submission.submitOrAmendNodeStrict(nodeSpec))) return false;
    }
    return true;
  });

  const { hasUnsubmittedDraftChanges, canSatisfyAllRequiredOnFlush } = useMemo(() => {
    if (readOnly || !draftReady || !projection.view) {
      return { hasUnsubmittedDraftChanges: false, canSatisfyAllRequiredOnFlush: false };
    }
    const dirtyNodes = collectNodesNeedingSubmissionFlush(p.spec, projection.view, p.publicItems, drafts);
    const dirtyNodeIds = new Set(dirtyNodes.map((n) => n.nodeId));
    const deliveredScalars = extractScalarDraftsFromView(projection.view);
    const canSatisfy =
      p.spec.nodes.length > 0 &&
      p.spec.nodes.every((n) => {
        const nv = projection.view?.nodes?.[n.nodeId];
        if (dirtyNodeIds.has(n.nodeId)) {
          return hasNonEmptyEffectiveAnswer(n, nv, deliveredScalars, p.publicItems, drafts);
        }
        return countNodeDeliveries(nv) > 0 && hasNonEmptyEffectiveAnswer(n, nv, deliveredScalars, p.publicItems, drafts);
      });
    return {
      hasUnsubmittedDraftChanges: dirtyNodes.length > 0,
      canSatisfyAllRequiredOnFlush: canSatisfy,
    };
  }, [draftReady, drafts.dirtyInkKeys, drafts.frozenInk, drafts.inkDrafts, drafts.scalarDrafts, p.publicItems, p.spec, projection.view, readOnly]);

  useEffect(() => {
    if (readOnly) { onDraftBridgeChangeRef.current?.(null); return; }
    onDraftBridgeChangeRef.current?.({ hasUnsubmittedDraftChanges, canSatisfyAllRequiredOnFlush, flushUnsubmittedDrafts: () => flushUnsubmittedDraftsRef.current() });
  }, [canSatisfyAllRequiredOnFlush, hasUnsubmittedDraftChanges, readOnly]);

  useEffect(() => () => {
    onDraftBridgeChangeRef.current?.(null);
  }, []);

  usePwaUpdateGuard(async () => {
    if (!readOnly) { await submission.waitForInFlight(); await drafts.prepareForPwaUpdate(); }
  }, p.localScope ?? p.runId);

  const reviewData = useMemo(() => releasedKernelReviewSchema.safeParse(submission.reviewUpdate ?? p.releasedReviews), [submission.reviewUpdate, p.releasedReviews]);
  const orderingReferences = useMemo(() => z.record(z.string(), orderingAnswersSchema).safeParse(p.releasedOrderingReferences), [p.releasedOrderingReferences]);
  const deliveryIds = collectRunDeliveryIds(p.spec.nodes, projection.view);
  const submittedEvidence = useStudentSubmittedEvidence(p.runId, readOnly || deliveryIds.length > 0 ? JSON.stringify(deliveryIds) : null);
  const toolController = useMemo(() => new ToolActivationController(SHARED_TOOL_REGISTRY), []);
  const materialInkControllers = useMaterialInkControllers({ runId: p.runId, namespaceId: p.namespaceId, principalId: p.principalId, learnerOpaqueId: p.learnerOpaqueId, originErasureSeq: p.originErasureSeq, readOnly, nodes: p.spec.nodes, publicItems: p.publicItems, toolController });

  const registeredToolIds = useMemo(() => SHARED_TOOL_REGISTRY.listAll().map((t) => t.toolId), []);
  const effectivePlacement = useMemo(() => buildToolPlacement(p.toolPlacement, toolMode, registeredToolIds), [registeredToolIds, toolMode, p.toolPlacement]);

  const earlyGate = renderEarlyWorkspaceGate(readOnly, drafts.draftReceipt, drafts.retryDraftRead, projection.view, submission.errorMsg);
  if (earlyGate || !projection.view) return <>{earlyGate}</>;
  const view = projection.view;
  const focusedSpec = p.spec.nodes.find((n) => n.nodeId === activeNodeId) ?? p.spec.nodes[0];
  const inkKey = resolveFocusedInkKey(focusedSpec);
  const pageHeaderContext = buildPageHeaderContext(focusedSpec, readOnly, isFocusedNodeWritable(focusedSpec, view), companionDrafts);
  const pageHeaderExtra = buildPageHeaderExtra(p.runId, p.client, readOnly, focusedSpec, inkKey, drafts);
  const shared: KernelWorkspaceSharedProps = {
    runId: p.runId, localScope: p.localScope, readOnly, view, publicItems: p.publicItems, client: p.client, focusedNodeId: focusedSpec?.nodeId,
    onSelectNode: setActiveNodeId, toolMode, toolController, effectivePlacement, companionDrafts,
    drafts, pendingKeys: submission.pendingKeys, scratchFlushers: submission.scratchFlushers, submittedEvidence,
    orderingMap: orderingReferences.success ? orderingReferences.data : undefined, reviewMap: reviewData.success ? reviewData.data : undefined,
    onSaveOrderingReview: submission.saveOrderingReview, onSubmitOrAmendNode: submission.handleSubmitOrAmendNode, onRequestHint: submission.handleRequestHint,
  };

  return (
    <div className="space-y-6">
      {drafts.draftReceipt === 'write_error' ? <button type="button" onClick={drafts.retryLocalDraftWrites} className="max-md:min-h-11 pointer-coarse:min-h-11 text-sm underline">重试保存草稿</button> : null}
      <FocusTopHeader
        headerTitle={p.headerTitle} headerSubtitle={p.headerSubtitle} submittedCount={countSubmittedNodes(p.spec.nodes, view)} totalCount={p.spec.nodes.length} summary={view.summary}
        backHref={p.backHref ?? '/s/home'} backLabel={p.backLabel ?? '返回首页'} saveIndicator={resolveWorkspaceSaveIndicator(readOnly, submission.pendingKeys.size > 0, drafts.draftReceipt)}
        pillItems={buildPillItems(p.spec, view, p.publicItems, drafts, focusedSpec?.nodeId)} onSelectNode={setActiveNodeId} toolMode={toolMode}
        onToolModeChange={(m) => { setToolMode(m); if (m === 'hidden') { toolController.resetAll(); } }}
        toolController={toolController} effectivePlacement={effectivePlacement} pageHeaderContext={pageHeaderContext} pageHeaderExtra={pageHeaderExtra}
      />
      <main ref={mainColumnRef} className="space-y-6">
        <FocusWorkspaceBanners quotedExcerpt={quotedExcerpt} onDismissQuote={() => setQuotedExcerpt(null)} errorMsg={submission.errorMsg} />
        {groupNodeSegments(p.spec.nodes, p.publicItems).map((seg, segIdx) => (
          <KernelMaterialSegmentSection
            key={seg.materialRefs.length === 0 ? (seg.items[0]?.nodeSpec.nodeId ?? `solo-${segIdx}`) : `mat-seg-${seg.items[0]?.nodeSpec.nodeId ?? segIdx}`}
            seg={seg} publicItems={p.publicItems} readOnly={readOnly} toolMode={toolMode}
            materialInkControllers={materialInkControllers} toolController={toolController}
            renderQuestionCard={(entry, inMaterialSplit) => (
              <KernelQuestionNodeCard key={entry.nodeSpec.nodeId} entry={entry} inMaterialSplit={inMaterialSplit} shared={shared} />
            )}
          />
        ))}
        <SelectionTutorPopover
          containerRef={mainColumnRef} disabled={false}
          allowAskTutor={toolMode !== 'hidden' && effectivePlacement['ownclass.ai_companion']?.enabled !== false}
          onAskTutor={({ selectedText, questionId }) => {
            const targetNode = resolveTutorTargetNode(questionId, activeNodeId, p.spec.nodes[0]?.nodeId);
            if (!targetNode) return;
            setActiveNodeId(targetNode); setQuotedExcerpt({ nodeId: targetNode, text: selectedText });
            companionSeqRef.current += 1;
            setCompanionDrafts((prev) => ({ ...prev, [targetNode]: { text: `> ${selectedText.slice(0, 280)}\n\n针对这段题面内容，我想请教：`, seq: companionSeqRef.current } }));
            toolController.activate(targetNode, 'ownclass.ai_companion');
          }}
        />
      </main>
    </div>
  );
}
