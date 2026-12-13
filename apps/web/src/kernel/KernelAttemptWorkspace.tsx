/**
 * OwnClass v3 Student Attempt Workspace (1120px Focus Cabin + V2 Minimal Header + Wide 196px Left Rail + Unified Bottom Bar)
 * - Zero transform / filter / backdrop-filter / contain on any ancestor of handwriting canvases.
 */
import type {
  ActorOpaqueId, NamespaceId, NodeId, PrincipalId, ProjectedNodeView, ProjectedView, RunId,
} from '@learning-kernel/core';
import { KERNEL_ID_PATTERN } from '@learning-kernel/core';
import {
  type OwnClassKernelClient, type PublicRunSpec, parseQuestionSlotMeta,
  type RunBootstrapData, ToolActivationController, type ToolPlacementConfig,
} from '@ownclass/web-sdk';
import { orderingAnswersSchema, releasedKernelReviewSchema } from '@tutor/contract';
import { Sparkles } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { FocusCabinHeader } from '@/components/patterns/FocusCabinHeader';
import { SelectionTutorPopover } from '@/components/patterns/SelectionTutorPopover';
import { Button } from '@/components/ui/button';
import { useMemoQuickCaptureScope } from '@/features/memos/MemoQuickCapture';
import {
  updateWorkspacePracticePreference, useExtendedPracticePreference,
} from '@/features/practice-prefs/practice-preference-store';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import { useReadingToolbar } from '@/features/student/use-reading-toolbar';
import { UI_COPY } from '@/lib/copy';
import { usePwaUpdateGuard } from '@/lib/pwa-update-safety';
import type { AttemptSubmitTrigger, KernelWorkspaceDraftBridge } from './attempt-session-adapter.js';
import { type PreservedHintCacheEntry, preserveSameVersionPreSubmitHints } from './host-projection-gate.js';
import {
  type AnswerCardDraftSnapshot, type AnswerCardQuestionItem, buildQuestionStatusItems,
  hasNonBlankNodeDelivery, KernelAttemptAnswerCard, nodeHasEffectiveAnswer,
} from './KernelAttemptAnswerCard.js';
import { KernelAttemptBottomBar, type PostFlushInspectionResult } from './KernelAttemptBottomBar.js';
import type { AttemptResultFilterKey, AttemptReviewSupplementalState } from './KernelAttemptResultSummary.js';
import {
  KernelAttemptMoreMenu, KernelDesktopAnswerRail, OptionalAiQueueButton,
} from './KernelAttemptShellParts.js';
import { type HistoricalDeadlineInfo, KernelAttemptTimerPill } from './KernelAttemptTimerPill.js';
import {
  KernelReviewWorkspaceContext,
  type KernelReviewWorkspaceContextValue,
} from './KernelCorrectionWorkspace.js';
import { useSafeLocationSearch } from './KernelFormalQuestionAiSection.js';
import type { KernelInkDoc } from './KernelInkPad.js';
import { KernelMaterialSegmentSection, useMaterialInkControllers } from './KernelMaterialSplitSection.js';
import { KernelQuestionNodeCard, type KernelWorkspaceSharedProps, SHARED_TOOL_REGISTRY } from './KernelQuestionNodeCard.js';
import { useStudentSubmittedEvidence } from './KernelScratchpadPanel.js';
import {
  buildToolPlacement, extractScalarDraftsFromView, groupNodeSegments,
  makeStableOpId, resolveWorkspaceSaveIndicator, SINGLE_CHOICE_TYPES,
} from './kernel-attempt-formatters.js';
import { hasActiveInkStrokes, type KernelDraftJournalController, useKernelDraftJournal } from './kernel-draft-journal.js';
import { fixedOrderingScalar } from './OrderingSlotInput.js';
import type { KernelToolExtra } from './react-registries.js';
import { ToolMountHost } from './ToolMountHost.js';
import { useAttemptQuestionFlags } from './use-attempt-question-flags.js';
import {
  isInteractiveTypingElement, useLazyQuestionMount, useVisualViewportKeyboardOpen,
} from './use-attempt-viewport-guards.js';
import { useKernelAttemptTelemetry } from './use-kernel-attempt-telemetry.js';
import { useKernelProjectionState, useKernelSubmissionActions } from './use-kernel-submission-actions.js';

export type { KernelWorkspaceDraftBridge };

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
  readonly reviewAttemptId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly historicalDeadline?: HistoricalDeadlineInfo | undefined;
  readonly startedAt?: string | undefined;
  readonly feedbackMode?: 'per_question' | 'after_attempt' | undefined;
  readonly isLesson?: boolean | undefined;
  readonly wrapMain?: ((mainContent: ReactNode) => ReactNode) | undefined;
  readonly resultSummarySlot?: ReactNode | undefined;
  readonly resultFilterKey?: AttemptResultFilterKey | undefined;
  readonly reviewSupplemental?: AttemptReviewSupplementalState | undefined;
  readonly onSubmitAttempt?: (() => Promise<void>) | undefined;
  readonly onHostRequestSubmit?: ((trigger: AttemptSubmitTrigger) => Promise<boolean>) | undefined;
  readonly hostSubmitting?: boolean | undefined;
  readonly onRedoAttempt?: (() => void) | undefined;
  readonly extraBottomActions?: ReactNode | undefined;
  readonly bottomNoticesSlot?: ReactNode | undefined;
}

function isValidIdentitySegment(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    value !== 'undefined' &&
    value !== 'null' &&
    KERNEL_ID_PATTERN.test(value)
  );
}

export function resolveValidatedLocalScope(input: {
  readonly namespaceId?: NamespaceId | undefined;
  readonly principalId?: PrincipalId | undefined;
  readonly authContextEpoch?: number | undefined;
  readonly runId: RunId;
  readonly restoreIncarnation?: number | undefined;
  readonly learnerOpaqueId?: ActorOpaqueId | undefined;
  readonly originErasureSeq?: number | undefined;
  readonly initialViewRunId?: RunId | undefined;
  readonly latestServerViewRunId?: RunId | undefined;
  readonly sessionAborted?: boolean | undefined;
}): string | undefined {
  if (input.sessionAborted) return undefined;
  if (!isValidIdentitySegment(input.namespaceId)) return undefined;
  if (!isValidIdentitySegment(input.principalId)) return undefined;
  if (!isValidIdentitySegment(input.runId)) return undefined;
  if (input.initialViewRunId !== undefined && input.initialViewRunId !== input.runId) return undefined;
  if (input.latestServerViewRunId !== undefined && input.latestServerViewRunId !== input.runId) return undefined;

  const authEpoch = input.authContextEpoch ?? 1;
  const incarnation = input.restoreIncarnation ?? 1;
  if (!Number.isSafeInteger(authEpoch) || authEpoch < 1) return undefined;
  if (!Number.isSafeInteger(incarnation) || incarnation < 1) return undefined;

  const hasOpaque = input.learnerOpaqueId !== undefined;
  const hasErasureSeq = input.originErasureSeq !== undefined;
  if (hasOpaque !== hasErasureSeq) return undefined;
  if (
    hasOpaque &&
    (!isValidIdentitySegment(input.learnerOpaqueId) ||
      typeof input.originErasureSeq !== 'number' ||
      !Number.isSafeInteger(input.originErasureSeq) ||
      input.originErasureSeq < 0)
  ) {
    return undefined;
  }

  return JSON.stringify([input.namespaceId, input.principalId, authEpoch, input.runId, incarnation]);
}

function countNodeDeliveries(nodeView: ProjectedNodeView | undefined): number {
  return nodeView?.attempts?.at(-1)?.deliveries?.length ?? 0;
}

function hasNodeLocalDraft(
  nodeSpec: PublicRunSpec['nodes'][number],
  publicItems: KernelAttemptWorkspaceProps['publicItems'],
  drafts: Pick<AnswerCardDraftSnapshot, 'scalarDrafts' | 'inkDrafts' | 'frozenInk'>,
): boolean {
  return nodeSpec.slots.some((slot) => {
    const key = `${nodeSpec.nodeId}:${slot.slotId}`;
    if (slot.acceptKinds.includes('artifact_ref') && slot.artifactDriverId === 'ownclass.ink' && Boolean(drafts.frozenInk[key] || hasActiveInkStrokes(drafts.inkDrafts[key]))) {
      return true;
    }
    if (!slot.acceptKinds.includes('scalar')) return false;
    const item = slot.itemRef ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : undefined;
    return Boolean(fixedOrderingScalar(item) ?? drafts.scalarDrafts[key]?.trim());
  });
}

export function collectNodesNeedingSubmissionFlush(
  spec: PublicRunSpec, view: ProjectedView | null,
  publicItems: KernelAttemptWorkspaceProps['publicItems'], drafts: AnswerCardDraftSnapshot,
): PublicRunSpec['nodes'][number][] {
  if (!view) return [];
  const deliveredScalars = extractScalarDraftsFromView(view);
  const dirtyNodes: PublicRunSpec['nodes'][number][] = [];
  for (const nodeSpec of spec.nodes) {
    const nodeView = view.nodes?.[nodeSpec.nodeId];
    if (!nodeView) continue;
    if (!nodeView.allowedCommands.includes('submit_delivery') && !nodeView.allowedCommands.includes('amend_delivery')) continue;
    if (countNodeDeliveries(nodeView) === 0) {
      if (hasNodeLocalDraft(nodeSpec, publicItems, drafts)) dirtyNodes.push(nodeSpec);
      continue;
    }
    const hasAmendedSlot = nodeSpec.slots.some((slot) => {
      const key = `${nodeSpec.nodeId}:${slot.slotId}`;
      if (slot.acceptKinds.includes('artifact_ref') && slot.artifactDriverId === 'ownclass.ink' && drafts.dirtyInkKeys.has(key)) return true;
      if (!slot.acceptKinds.includes('scalar')) return false;
      const item = slot.itemRef ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : undefined;
      if (fixedOrderingScalar(item) !== undefined) return false;
      return (drafts.scalarDrafts[key] ?? '') !== (deliveredScalars[key] ?? '');
    });
    if (hasAmendedSlot) dirtyNodes.push(nodeSpec);
  }
  return dirtyNodes;
}

function isFocusedNodeWritable(focusedSpec: PublicRunSpec['nodes'][number] | undefined, view: ProjectedView): boolean {
  const nv = focusedSpec ? view.nodes?.[focusedSpec.nodeId] : undefined;
  return Boolean(nv && (nv.allowedCommands.includes('submit_delivery') || nv.allowedCommands.includes('amend_delivery')));
}

function matchesReviewFilter(
  filterKey: AttemptResultFilterKey, nodeId: string, cardItem: AnswerCardQuestionItem | undefined,
  unsureSet: ReadonlySet<string>, supplemental: AttemptReviewSupplementalState | undefined,
): boolean {
  switch (filterKey) {
    case 'all': return true;
    case 'wrong': return cardItem?.outcome === 'incorrect';
    case 'unanswered': return cardItem ? !cardItem.answered : false;
    case 'pending': return cardItem?.outcome === 'pending';
    case 'unsure': return unsureSet.has(nodeId) || Boolean(supplemental?.unsureFromFacts.has(nodeId));
    case 'corrected': return Boolean(supplemental?.correctedNodeIds.has(nodeId));
  }
}

export function KernelAttemptWorkspace(props: KernelAttemptWorkspaceProps) {
  const runtime = useOptionalPortalRuntime();
  const restoreIncarnation = props.initialView?.projectionVersion?.restoreIncarnation ?? 1;
  const contextIdentity = JSON.stringify([
    props.namespaceId, props.principalId, props.authContextEpoch ?? 1, props.runId, restoreIncarnation,
  ]);
  const localScope = resolveValidatedLocalScope({
    namespaceId: props.namespaceId,
    principalId: props.principalId,
    authContextEpoch: props.authContextEpoch,
    runId: props.runId,
    restoreIncarnation,
    learnerOpaqueId: props.learnerOpaqueId,
    originErasureSeq: props.originErasureSeq,
    initialViewRunId: props.initialView?.runId,
    latestServerViewRunId: props.latestServerView?.runId,
    sessionAborted: runtime?.signal.aborted,
  });
  return <AttemptWorkspace key={contextIdentity} {...props} localScope={localScope} />;
}

function AttemptWorkspace(p: KernelAttemptWorkspaceProps & { readonly localScope: string | undefined }) {
  const readOnly = p.readOnly ?? false;
  const isLesson = p.isLesson ?? false;
  const locationSearch = useSafeLocationSearch();
  const extendedPref = useExtendedPracticePreference();
  const keyboardOpen = useVisualViewportKeyboardOpen();
  const memoScope = useMemoQuickCaptureScope();

  const urlLayout = useMemo<'single' | 'list' | null>(() => {
    const raw = new URLSearchParams(locationSearch).get('layout');
    return raw === 'single' || raw === 'list' ? raw : null;
  }, [locationSearch]);
  const [sessionLayout, setSessionLayout] = useState<'single' | 'list' | null>(null);
  const layoutMode: 'single' | 'list' = isLesson ? 'list' : (sessionLayout ?? urlLayout ?? extendedPref.layout ?? 'list');

  const [activeNodeId, setActiveNodeId] = useState<NodeId | undefined>(() => p.spec.nodes[0]?.nodeId);
  const [answerCardOpen, setAnswerCardOpen] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [moreOverlayOpen, setMoreOverlayOpen] = useState(false);
  const [splitMaterialKeys, setSplitMaterialKeys] = useState<Readonly<Record<string, boolean>>>({});
  const [externalSubmitSeq, setExternalSubmitSeq] = useState(0);
  const [lessonSubmitting, setLessonSubmitting] = useState(false);
  const [quotedExcerpt, setQuotedExcerpt] = useState<{ readonly nodeId: NodeId; readonly text: string } | null>(null);
  const [companionDrafts, setCompanionDrafts] = useState<Record<string, { readonly text: string; readonly seq: number }>>({});
  const companionSeqRef = useRef(0);
  const mainColumnRef = useRef<HTMLElement>(null);
  const preservedHintCacheRef = useRef<PreservedHintCacheEntry | null>(null);

  const readingToolbar = useReadingToolbar({ blocked: answerCardOpen || moreOverlayOpen });

  const projection = useKernelProjectionState({ runId: p.runId, namespaceId: p.namespaceId, principalId: p.principalId, authContextEpoch: p.authContextEpoch, initialView: p.initialView });
  const drafts = useKernelDraftJournal({ runId: p.runId, localScope: p.localScope, readOnly, spec: p.spec, publicItems: p.publicItems, client: p.client, initialView: p.initialView, view: projection.view, activeNodeId });
  const telemetry = useKernelAttemptTelemetry({ runId: p.runId, readOnly, activeNodeId, spec: p.spec, client: p.client });
  const submission = useKernelSubmissionActions({ runId: p.runId, localScope: p.localScope, readOnly, client: p.client, publicItems: p.publicItems, initialView: p.initialView, projection, drafts, telemetry, onCommandComplete: p.onCommandComplete });
  const flags = useAttemptQuestionFlags({ runId: p.runId, accountId: p.principalId ?? extendedPref.accountId, reviewAttemptId: p.reviewAttemptId, baseUrl: p.baseUrl, enabled: !isLesson });

  const onActiveViewChangeRef = useRef(p.onActiveViewChange);
  onActiveViewChangeRef.current = p.onActiveViewChange;
  const onDraftBridgeChangeRef = useRef(p.onDraftBridgeChange);
  onDraftBridgeChangeRef.current = p.onDraftBridgeChange;
  const onSubmitAttemptRef = useRef(p.onSubmitAttempt);
  onSubmitAttemptRef.current = p.onSubmitAttempt;
  const onHostRequestSubmitRef = useRef(p.onHostRequestSubmit);
  onHostRequestSubmitRef.current = p.onHostRequestSubmit;

  useEffect(() => {
    if (p.latestServerView && p.latestServerView.runId === p.runId) {
      const nextView = preserveSameVersionPreSubmitHints(
        p.latestServerView,
        projection.latestViewRef.current ?? projection.view,
        preservedHintCacheRef,
      );
      if (nextView) projection.acceptServerProjection(nextView);
    }
  }, [p.latestServerView, p.runId]);
  useEffect(() => { if (projection.view) onActiveViewChangeRef.current?.(projection.view); }, [projection.view]);

  const draftReady = readOnly || (drafts.draftReceipt !== 'loading' && drafts.draftReceipt !== 'read_error');
  const currentDraftSnapshot = (): AnswerCardDraftSnapshot => ({
    scalarDrafts: drafts.latestScalarDraftsRef?.current ?? drafts.scalarDrafts,
    inkDrafts: drafts.latestInkDraftsRef?.current ?? drafts.inkDrafts,
    frozenInk: drafts.latestFrozenInkRef?.current ?? drafts.frozenInk,
    dirtyInkKeys: drafts.dirtyInkKeysRef.current,
  });
  const snapshotRef = useRef({ readOnly, draftReady, spec: p.spec, publicItems: p.publicItems, projection, drafts, submission, telemetry, flagged: flags.flagged });
  snapshotRef.current = { readOnly, draftReady, spec: p.spec, publicItems: p.publicItems, projection, drafts, submission, telemetry, flagged: flags.flagged };

  const activateNodeInPlace = useCallback((nextNodeId: NodeId) => {
    setActiveNodeId((prev) => {
      if (prev && prev !== nextNodeId && !snapshotRef.current.readOnly) {
        void snapshotRef.current.drafts.cloudDrafts.flush(prev);
        void snapshotRef.current.submission.scratchFlushers.current.get(prev)?.();
      }
      return nextNodeId;
    });
  }, []);

  const selectAndFocusNode = useCallback((nextNodeId: NodeId) => {
    activateNodeInPlace(nextNodeId);
    if (layoutMode === 'list' && typeof document !== 'undefined') {
      requestAnimationFrame(() => { document.getElementById(`node-${nextNodeId}`)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }); });
    }
  }, [activateNodeInPlace, layoutMode]);

  const choiceDraftCtxRef = useRef({
    drafts,
    readOnly,
    autoNextOnChoice: extendedPref.autoNextOnChoice,
    nodes: p.spec.nodes,
    publicItems: p.publicItems,
    selectAndFocusNode,
  });
  choiceDraftCtxRef.current = {
    drafts,
    readOnly,
    autoNextOnChoice: extendedPref.autoNextOnChoice,
    nodes: p.spec.nodes,
    publicItems: p.publicItems,
    selectAndFocusNode,
  };

  const handleWorkspaceScalarChange = useCallback<KernelDraftJournalController['changeScalarDraft']>(
    (nodeId, slot, nextVal) => {
      const ctx = choiceDraftCtxRef.current;
      const latestScalars = ctx.drafts.latestScalarDraftsRef?.current ?? ctx.drafts.scalarDrafts;
      const prevVal = latestScalars[`${nodeId}:${slot.slotId}`] ?? '';
      ctx.drafts.changeScalarDraft(nodeId, slot, nextVal);
      if (ctx.readOnly || !ctx.autoNextOnChoice || nextVal.trim().length === 0 || nextVal === prevVal) return;
      const nodeSpec = ctx.nodes.find((n) => n.nodeId === nodeId);
      const primaryRef = slot.itemRef ?? nodeSpec?.slots[0]?.itemRef;
      const slotItem = primaryRef ? ctx.publicItems.get(`${primaryRef.itemId}@${primaryRef.version}`) : undefined;
      if (SINGLE_CHOICE_TYPES.has(parseQuestionSlotMeta(slotItem).questionType)) {
        const idx = ctx.nodes.findIndex((n) => n.nodeId === nodeId);
        const nextNode = idx >= 0 ? ctx.nodes[idx + 1] : undefined;
        if (nextNode) ctx.selectAndFocusNode(nextNode.nodeId);
      }
    },
    [],
  );

  const workspaceDrafts = useMemo<KernelDraftJournalController>(
    () => ({ ...drafts, changeScalarDraft: handleWorkspaceScalarChange }),
    [drafts, handleWorkspaceScalarChange],
  );

  const flushUnsubmittedDraftsRef = useRef(async (): Promise<boolean> => {
    await snapshotRef.current.drafts.drainVaultWrites?.();
    await snapshotRef.current.submission.waitForInFlight();
    const snap = snapshotRef.current;
    if (snap.readOnly || !snap.draftReady) return true;
    const latestView = snap.projection.latestViewRef.current ?? snap.projection.view;
    if (!latestView) return false;
    const latestDrafts: AnswerCardDraftSnapshot = {
      scalarDrafts: snap.drafts.latestScalarDraftsRef?.current ?? snap.drafts.scalarDrafts,
      inkDrafts: snap.drafts.latestInkDraftsRef?.current ?? snap.drafts.inkDrafts,
      frozenInk: snap.drafts.latestFrozenInkRef?.current ?? snap.drafts.frozenInk,
      dirtyInkKeys: snap.drafts.dirtyInkKeysRef.current,
    };
    const nodesToFlush = collectNodesNeedingSubmissionFlush(snap.spec, latestView, snap.publicItems, latestDrafts);
    if (nodesToFlush.length === 0) return true;
    const deliveredScalars = extractScalarDraftsFromView(latestView);
    for (const nodeSpec of nodesToFlush) {
      if (!nodeHasEffectiveAnswer(nodeSpec, latestView.nodes?.[nodeSpec.nodeId], deliveredScalars, snap.publicItems, latestDrafts)) {
        snap.submission.setErrorMsg('请先填写答案或完成手写作答后再提交。');
        return false;
      }
    }
    for (const nodeSpec of nodesToFlush) {
      if (!(await snap.submission.submitOrAmendNodeStrict(nodeSpec))) return false;
    }
    return true;
  });

  const inspectPostFlushState = useCallback((): PostFlushInspectionResult => {
    const snap = snapshotRef.current;
    const latestView = snap.projection.latestViewRef.current ?? snap.projection.view;
    const latestDrafts: AnswerCardDraftSnapshot = {
      scalarDrafts: snap.drafts.latestScalarDraftsRef?.current ?? snap.drafts.scalarDrafts,
      inkDrafts: snap.drafts.latestInkDraftsRef?.current ?? snap.drafts.inkDrafts,
      frozenInk: snap.drafts.latestFrozenInkRef?.current ?? snap.drafts.frozenInk,
      dirtyInkKeys: snap.drafts.dirtyInkKeysRef.current,
    };
    const deliveredScalars = latestView ? extractScalarDraftsFromView(latestView) : {};
    const unansweredQuestionNos: number[] = [];
    const flaggedQuestionNos: number[] = [];
    snap.spec.nodes.forEach((nodeSpec, idx) => {
      const nv = latestView?.nodes?.[nodeSpec.nodeId];
      if (!(hasNonBlankNodeDelivery(nv) || nodeHasEffectiveAnswer(nodeSpec, nv, deliveredScalars, snap.publicItems, latestDrafts))) unansweredQuestionNos.push(idx + 1);
      if (snap.flagged.has(nodeSpec.nodeId)) flaggedQuestionNos.push(idx + 1);
    });
    return { unansweredQuestionNos, flaggedQuestionNos };
  }, []);

  const sealBlankNodesOnly = useCallback(async (): Promise<boolean> => {
    const snap = snapshotRef.current;
    await snap.submission.waitForInFlight();
    let latestView = snap.projection.latestViewRef.current ?? snap.projection.view;
    if (!latestView) return false;
    for (const nodeSpec of snap.spec.nodes) {
      const nv = latestView.nodes?.[nodeSpec.nodeId];
      if (!nv || countNodeDeliveries(nv) > 0 || !nv.allowedCommands.includes('submit_delivery')) continue;
      const res = await p.client.executeCommand(p.runId, {
        kind: 'submit_delivery', runId: p.runId, nodeId: nodeSpec.nodeId, operationId: makeStableOpId('blk'),
        attemptIntent: nv.currentOpenAttemptId ? { mode: 'continue', attemptId: nv.currentOpenAttemptId } : { mode: 'start_new', expectedAttemptCount: nv.attemptCount },
        entries: nodeSpec.slots.map((slot) => ({ slotId: slot.slotId, payload: { kind: 'explicit_blank' as const } })),
      });
      if (!res.ok) { snap.submission.setErrorMsg(res.error.message); return false; }
      latestView = res.value.view;
      snap.projection.acceptServerProjection(res.value.view);
      p.onCommandComplete?.();
    }
    await snap.telemetry.flushBeforeAttemptSubmit?.();
    return true;
  }, [p.client, p.onCommandComplete, p.runId]);

  const sealBlankNodesAndSubmit = useCallback(async (): Promise<boolean> => {
    if (!(await flushUnsubmittedDraftsRef.current())) return false;
    if (!(await sealBlankNodesOnly())) return false;
    const snap = snapshotRef.current;
    if (!onSubmitAttemptRef.current) return true;
    try { await onSubmitAttemptRef.current(); return true; }
    catch (err) { snap.submission.setErrorMsg(err instanceof Error ? err.message : UI_COPY.attemptGuards.submitFailureFallback); return false; }
  }, [sealBlankNodesOnly]);

  const { dirtyNodeIds, hasUnsubmittedDraftChanges, canSatisfyAllRequiredOnFlush } = useMemo(() => {
    if (readOnly || !draftReady || !projection.view) {
      return { dirtyNodeIds: new Set<string>(), hasUnsubmittedDraftChanges: false, canSatisfyAllRequiredOnFlush: false };
    }
    const latestDraftSnap = currentDraftSnapshot();
    const dirtyNodes = collectNodesNeedingSubmissionFlush(p.spec, projection.view, p.publicItems, latestDraftSnap);
    const ids = new Set<string>(dirtyNodes.map((n) => n.nodeId));
    const deliveredScalars = extractScalarDraftsFromView(projection.view);
    const canSatisfy = p.spec.nodes.length > 0 && p.spec.nodes.every((n) => {
      const nv = projection.view?.nodes?.[n.nodeId];
      return ids.has(n.nodeId)
        ? nodeHasEffectiveAnswer(n, nv, deliveredScalars, p.publicItems, latestDraftSnap)
        : countNodeDeliveries(nv) > 0 && nodeHasEffectiveAnswer(n, nv, deliveredScalars, p.publicItems, latestDraftSnap);
    });
    return { dirtyNodeIds: ids, hasUnsubmittedDraftChanges: dirtyNodes.length > 0, canSatisfyAllRequiredOnFlush: canSatisfy };
  }, [draftReady, drafts.dirtyInkKeys, drafts.frozenInk, drafts.inkDrafts, drafts.scalarDrafts, p.publicItems, p.spec, projection.view, readOnly]);

  useLayoutEffect(() => {
    if (readOnly) { onDraftBridgeChangeRef.current?.(null); return; }
    onDraftBridgeChangeRef.current?.({
      runId: p.runId,
      hasUnsubmittedDraftChanges,
      canSatisfyAllRequiredOnFlush,
      drainVaultWrites: async () => { await snapshotRef.current.drafts.drainVaultWrites?.(); },
      flushAllDrafts: () => flushUnsubmittedDraftsRef.current(),
      flushUnsubmittedDrafts: () => flushUnsubmittedDraftsRef.current(),
      inspectPostFlushState,
      sealBlankNodes: sealBlankNodesOnly,
    });
  }, [canSatisfyAllRequiredOnFlush, hasUnsubmittedDraftChanges, inspectPostFlushState, p.runId, readOnly, sealBlankNodesOnly]);
  useLayoutEffect(() => () => { onDraftBridgeChangeRef.current?.(null); }, []);

  usePwaUpdateGuard(async () => {
    if (!readOnly && p.localScope) { await submission.waitForInFlight(); await drafts.prepareForPwaUpdate(); }
  }, p.localScope ?? p.runId);

  const nodeIds = useMemo(() => p.spec.nodes.map((n) => n.nodeId), [p.spec.nodes]);
  const questionNoByNodeId = useMemo(() => new Map(p.spec.nodes.map((n, idx) => [n.nodeId, idx + 1] as const)), [p.spec.nodes]);
  const focusedSpec = p.spec.nodes.find((n) => n.nodeId === activeNodeId) ?? p.spec.nodes[0];
  const focusedIdx = focusedSpec ? p.spec.nodes.findIndex((n) => n.nodeId === focusedSpec.nodeId) : 0;
  const lazyMount = useLazyQuestionMount(nodeIds, focusedSpec?.nodeId, dirtyNodeIds, layoutMode);

  useEffect(() => {
    if (layoutMode !== 'single' || !extendedPref.keyboardShortcuts || answerCardOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if (isInteractiveTypingElement(event.target) || isInteractiveTypingElement(document.activeElement)) return;
      const target = event.key === 'ArrowLeft' ? p.spec.nodes[focusedIdx - 1] : p.spec.nodes[focusedIdx + 1];
      if (target) { event.preventDefault(); selectAndFocusNode(target.nodeId); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [answerCardOpen, extendedPref.keyboardShortcuts, focusedIdx, layoutMode, p.spec.nodes, selectAndFocusNode]);

  const reviewData = useMemo(() => releasedKernelReviewSchema.safeParse(submission.reviewUpdate ?? p.releasedReviews), [submission.reviewUpdate, p.releasedReviews]);
  const orderingReferences = useMemo(() => z.record(z.string(), orderingAnswersSchema).safeParse(p.releasedOrderingReferences), [p.releasedOrderingReferences]);
  const deliveryIds = useMemo(() => !projection.view?.nodes ? [] : p.spec.nodes.flatMap(({ nodeId }) => projection.view?.nodes?.[nodeId]?.attempts?.at(-1)?.deliveries.map((d) => d.factId) ?? []), [p.spec.nodes, projection.view]);
  const submittedEvidence = useStudentSubmittedEvidence(p.runId, readOnly || deliveryIds.length > 0 ? JSON.stringify(deliveryIds) : null);
  const toolController = useMemo(() => new ToolActivationController(SHARED_TOOL_REGISTRY), []);
  const materialScopedIdentity = p.localScope
    ? { namespaceId: p.namespaceId, principalId: p.principalId, learnerOpaqueId: p.learnerOpaqueId, originErasureSeq: p.originErasureSeq }
    : { namespaceId: undefined, principalId: undefined, learnerOpaqueId: undefined, originErasureSeq: undefined };
  const materialInkControllers = useMaterialInkControllers({
    runId: p.runId,
    namespaceId: materialScopedIdentity.namespaceId,
    principalId: materialScopedIdentity.principalId,
    learnerOpaqueId: materialScopedIdentity.learnerOpaqueId,
    originErasureSeq: materialScopedIdentity.originErasureSeq,
    readOnly,
    nodes: p.spec.nodes,
    publicItems: p.publicItems,
    toolController,
  });
  const allScopeKeys = useMemo(
    () => [
      ...nodeIds,
      ...[...materialInkControllers.keys()].map((k) => `material:${k}`),
    ],
    [materialInkControllers, nodeIds],
  );
  const registeredToolIds = useMemo(() => SHARED_TOOL_REGISTRY.listAll().map((t) => t.toolId), []);
  const effectivePlacement = useMemo(() => buildToolPlacement(p.toolPlacement, registeredToolIds), [registeredToolIds, p.toolPlacement]);

  const handleMaterialSplitChange = useCallback((materialKey: string, isSplit: boolean) => {
    setSplitMaterialKeys((prev) => (prev[materialKey] === isSplit ? prev : { ...prev, [materialKey]: isSplit }));
  }, []);

  const effectiveAnswersReleased = useMemo(() => {
    if (p.reviewSupplemental?.contextMeta) {
      return p.reviewSupplemental.contextMeta.answersReleased;
    }
    const v = projection.view;
    if (!v) return false;
    return p.spec.nodes.some((n) => v.nodes?.[n.nodeId]?.feedback !== undefined);
  }, [p.reviewSupplemental?.contextMeta, p.spec.nodes, projection.view]);

  const reviewContextValue = useMemo<KernelReviewWorkspaceContextValue>(() => ({
    runId: p.runId, reviewAttemptId: p.reviewAttemptId, baseUrl: p.baseUrl ?? '', readOnly,
    answersReleased: effectiveAnswersReleased, questionNoByNodeId,
    reviewFactByNodeId: p.reviewSupplemental?.reviewFactByNodeId ?? new Map(),
    rubricByNodeId: p.reviewSupplemental?.rubricByNodeId ?? new Map(),
    onCorrectionSaved: (nid, note) => p.reviewSupplemental?.updateCorrectionNote(nid, note),
    onRubricUpdated: (nid, rev) => p.reviewSupplemental?.updateRubricReview(nid, rev),
  }), [effectiveAnswersReleased, p.baseUrl, p.reviewAttemptId, p.reviewSupplemental, p.runId, questionNoByNodeId, readOnly]);

  const deliveredScalars = useMemo(
    () => (projection.view ? extractScalarDraftsFromView(projection.view) : {}),
    [projection.view],
  );
  const rawSegments = useMemo(
    () => groupNodeSegments(p.spec.nodes, p.publicItems),
    [p.spec.nodes, p.publicItems],
  );

  if (!readOnly && (drafts.draftReceipt === 'loading' || drafts.draftReceipt === 'read_error')) {
    return <div role="status" className="w-full py-8 text-sm">{drafts.draftReceipt === 'loading' ? '正在读取本机草稿…' : <button type="button" onClick={drafts.retryDraftRead}>本机草稿读取失败 · 重试</button>}</div>;
  }
  if (!projection.view) {
    return <div className="flex min-h-[55vh] w-full items-center justify-center py-8 text-sm text-muted-foreground">{submission.errorMsg ? `加载失败：${submission.errorMsg}` : '正在打开练习工作区…'}</div>;
  }

  const view = projection.view;
  const canWholeSubmit = Boolean(p.onHostRequestSubmit || p.onSubmitAttempt);
  const { cards } = buildQuestionStatusItems(p.spec, view, p.publicItems, drafts, focusedSpec?.nodeId, readOnly, flags.flagged, flags.unsure, layoutMode, effectiveAnswersReleased);
  const cardByNodeId = new Map(cards.map((c) => [c.nodeId, c]));
  const answeredCount = cards.filter((c) => c.answered).length;
  const submittedCount = cards.filter((c) => c.submitted).length;
  const unansweredCount = cards.length - answeredCount;
  const hasUnlockedNodeFeedback = p.spec.nodes.some((n) => {
    const fb = view.nodes?.[n.nodeId]?.feedback;
    if (!fb) return false;
    return fb.verdictFields !== undefined || p.feedbackMode !== 'after_attempt';
  });
  const isPerQuestionMode =
    isLesson ||
    p.feedbackMode === 'per_question' ||
    hasUnlockedNodeFeedback ||
    (p.feedbackMode === undefined && !canWholeSubmit);
  const showCardSubmitBar = isPerQuestionMode && (isLesson || layoutMode === 'list');
  const jumpNextUnanswered = () => {
    for (let offset = 1; offset <= cards.length; offset += 1) {
      const candidate = cards[(Math.max(0, focusedIdx) + offset) % cards.length];
      if (candidate && (candidate.completionState !== 'filled' || !candidate.answered)) {
        selectAndFocusNode(candidate.nodeId as NodeId);
        return;
      }
    }
  };

  const inkSlot = focusedSpec ? (focusedSpec.slots.find((s) => s.artifactDriverId === 'ownclass.ink') ?? focusedSpec.slots[0]) : undefined;
  const inkKey = focusedSpec && inkSlot ? `${focusedSpec.nodeId}:${inkSlot.slotId}` : undefined;
  const focusedWritable = isFocusedNodeWritable(focusedSpec, view);
  const pageHeaderContext = {
    scopeKey: focusedSpec ? focusedSpec.nodeId : 'page',
    ...(focusedSpec ? { nodeId: focusedSpec.nodeId, companionDraft: companionDrafts[focusedSpec.nodeId] } : {}),
    slotDriverIds: focusedSpec ? focusedSpec.slots.map((s) => s.artifactDriverId).filter((d): d is string => typeof d === 'string') : [],
    readOnly: readOnly || !focusedWritable, role: 'student' as const,
  };
  const pageHeaderExtra: KernelToolExtra = {
    runId: p.runId, client: p.client, workspaceReadOnly: readOnly,
    ...(focusedSpec ? { nodeId: focusedSpec.nodeId } : {}),
    ...(inkKey && drafts.inkDrafts[inkKey] ? { initialInkDoc: drafts.inkDrafts[inkKey] } : {}),
    ...(inkKey ? { onInkChange: (doc: KernelInkDoc) => drafts.changeInkDraft(inkKey, doc) } : {}),
  };
  const hasPageHeaderTools =
    SHARED_TOOL_REGISTRY.resolveTriggersForMount('page-header', pageHeaderContext, effectivePlacement).length > 0;
  const shared: KernelWorkspaceSharedProps = {
    runId: p.runId, localScope: p.localScope, readOnly, answersReleased: effectiveAnswersReleased, showCardSubmitBar, isLesson,
    reviewAttemptId: p.reviewAttemptId, allScopeKeys, deliveredScalars, view, publicItems: p.publicItems, client: p.client, focusedNodeId: focusedSpec?.nodeId,
    onSelectNode: activateNodeInPlace, toolController, effectivePlacement, companionDrafts,
    drafts: workspaceDrafts, pendingKeys: submission.pendingKeys, scratchFlushers: submission.scratchFlushers, submittedEvidence,
    orderingMap: orderingReferences.success ? orderingReferences.data : undefined, reviewMap: reviewData.success ? reviewData.data : undefined,
    onSaveOrderingReview: submission.saveOrderingReview, onSubmitOrAmendNode: submission.handleSubmitOrAmendNode, onRequestHint: submission.handleRequestHint,
  };

  const activeResultFilter = readOnly && !isLesson ? (p.resultFilterKey ?? 'all') : 'all';
  const layoutSegments = layoutMode === 'single' && focusedSpec && activeResultFilter === 'all'
    ? rawSegments.map((seg) => ({ ...seg, items: seg.items.filter((item) => item.nodeSpec.nodeId === focusedSpec.nodeId) })).filter((seg) => seg.items.length > 0)
    : rawSegments;
  const visibleSegments = activeResultFilter === 'all'
    ? layoutSegments
    : layoutSegments.map((seg) => ({
        ...seg,
        items: seg.items.filter((item) => matchesReviewFilter(activeResultFilter, item.nodeSpec.nodeId, cardByNodeId.get(item.nodeSpec.nodeId), flags.unsure, p.reviewSupplemental)),
      })).filter((seg) => seg.items.length > 0);

  const focusedSegment = focusedSpec
    ? visibleSegments.find((seg) => seg.items.some((it) => it.nodeSpec.nodeId === focusedSpec.nodeId))
    : undefined;
  const activeSegmentHasMaterialSplit = Boolean(
    focusedSegment &&
      focusedSegment.materialRefs.length > 0 &&
      (splitMaterialKeys[focusedSegment.materialKey] ?? true),
  );

  const showDesktopRail = !isLesson && layoutMode === 'list';
  const effectiveRailCollapsed = railCollapsed || activeSegmentHasMaterialSplit;
  const wideRailExpanded = showDesktopRail && !effectiveRailCollapsed;

  const saveIndicator = resolveWorkspaceSaveIndicator(
    readOnly,
    submission.pendingKeys.size > 0,
    drafts.draftReceipt,
  );
  const inferredLectureTitle = (() => {
    if (!isLesson) return undefined;
    for (const item of p.publicItems.values()) {
      if (item.kind !== 'ownclass.lecture' || typeof item.publicPayload !== 'object' || item.publicPayload === null) continue;
      const payload = item.publicPayload as Record<string, unknown>;
      const md = typeof payload['markdown'] === 'string' ? payload['markdown'] : '';
      const h1 = md.match(/^#\s+(.+)$/m)?.[1]?.trim();
      if (h1) return h1;
      const rawTitle = typeof payload['title'] === 'string' ? payload['title'].trim() : '';
      if (rawTitle) return rawTitle;
    }
    return undefined;
  })();
  const resolvedTitle =
    isLesson && (!p.headerTitle || p.headerTitle === '边学边练')
      ? (inferredLectureTitle ?? p.headerTitle ?? '边学边练')
      : (p.headerTitle ?? '专注练习');
  const subtitleNode = (
    <>
      {p.headerSubtitle ? <span>{p.headerSubtitle}</span> : null}
      {!isLesson ? <span>共 {p.spec.nodes.length} 题</span> : null}
      {!readOnly && submittedCount > 0 ? (
        <span>已提交 {submittedCount} / {p.spec.nodes.length} 题</span>
      ) : null}
      {view.summary && (readOnly || submittedCount > 0) ? (
        <span className="font-medium text-foreground">
          答对 {view.summary.numerator} / {view.summary.denominator}
        </span>
      ) : null}
    </>
  );

  const lessonBusy = lessonSubmitting || Boolean(p.hostSubmitting);

  const mainColumn = (
    <main ref={mainColumnRef} className="min-w-0 space-y-4">
      {p.resultSummarySlot ? <div className="w-full">{p.resultSummarySlot}</div> : null}

      {quotedExcerpt ? (
        <div role="region" aria-label="题面摘录提示" className="flex w-full flex-wrap items-start justify-between gap-3 rounded-xl border border-[var(--status-info-border)] bg-[var(--status-info-bg)] px-4 py-3 text-xs leading-relaxed">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="font-semibold text-[var(--status-info-fg)]">已摘录题面片段（可对照下方提示或手写演算）</p>
            <blockquote className="border-l-2 border-[var(--status-info-border)] pl-2.5 text-muted-foreground">{quotedExcerpt.text}</blockquote>
          </div>
          <button type="button" onClick={() => setQuotedExcerpt(null)} className="min-h-8 max-md:min-h-11 pointer-coarse:min-h-11 rounded-lg border border-[var(--border-control)] bg-card px-2.5 text-xs text-muted-foreground hover:text-foreground">收起摘录</button>
        </div>
      ) : null}
      {submission.errorMsg ? <div role="alert" className="w-full rounded-xl border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-4 py-3 text-xs font-medium text-[var(--status-danger-fg)]">{submission.errorMsg}</div> : null}

      {visibleSegments.length === 0 ? (
        isLesson && p.spec.nodes.length === 0 ? (
          <p className="w-full rounded-2xl border border-dashed border-border bg-card px-4 py-3 text-sm text-muted-foreground">
            这份讲练页暂时没有题目，可以先阅读讲义内容。
          </p>
        ) : (
          <div className="w-full rounded-xl border border-dashed border-[var(--border-subtle)] bg-card px-6 py-10 text-center text-sm text-muted-foreground">当前筛选条件下没有对应题目</div>
        )
      ) : (
        visibleSegments.map((seg, segIdx) => (
          <KernelMaterialSegmentSection
            key={seg.materialRefs.length === 0 ? (seg.items[0]?.nodeSpec.nodeId ?? `solo-${segIdx}`) : `mat-seg-${seg.items[0]?.nodeSpec.nodeId ?? segIdx}`}
            seg={seg} publicItems={p.publicItems} readOnly={readOnly}
            materialInkControllers={materialInkControllers} toolController={toolController}
            onSplitArrangementChange={handleMaterialSplitChange}
            renderQuestionCard={(entry, inMaterialSplit) => {
              const nid = entry.nodeSpec.nodeId;
              if (activeResultFilter === 'all' && !lazyMount.isNodeMounted(nid)) {
                return <div key={nid} id={`node-${nid}`} ref={lazyMount.observeNodeSlot(nid)} data-lazy-placeholder={nid} className="min-h-[220px] w-full rounded-[8px] border border-border bg-card p-5 text-xs text-muted-foreground">第 {entry.idx + 1} 题加载中…</div>;
              }
              const nodeFlagged = flags.flagged.has(nid);
              const nodeUnsure = flags.unsure.has(nid) || Boolean(p.reviewSupplemental?.unsureFromFacts.has(nid));
              const reviewFact = p.reviewSupplemental?.reviewFactByNodeId.get(nid);
              const allowUnsureToggle = !isLesson && (!readOnly || reviewFact?.canFlag !== false);
              return (
                <div key={nid} ref={lazyMount.isLazyEnabled && activeResultFilter === 'all' ? lazyMount.observeNodeSlot(nid) : undefined}>
                  <KernelQuestionNodeCard
                    entry={entry} inMaterialSplit={inMaterialSplit} shared={shared}
                    isFlagged={!isLesson ? nodeFlagged : undefined} isUnsure={!isLesson ? nodeUnsure : undefined}
                    onToggleFlagged={!isLesson && !readOnly ? () => flags.toggleFlagged(nid) : undefined}
                    onToggleUnsure={allowUnsureToggle ? () => flags.toggleUnsure(nid) : undefined}
                  />
                </div>
              );
            }}
          />
        ))
      )}

      {isLesson && (canWholeSubmit || readOnly || p.bottomNoticesSlot) ? (
        <div data-slot="lesson-inline-completion" className="flex w-full flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-card px-5 py-4 text-sm shadow-[var(--card-shadow)]">
          <div className="space-y-1">
            {readOnly ? <span role="status" className="font-medium text-foreground">已交卷，当前为只读结果</span> : <span className="text-xs text-muted-foreground">阅读完本节讲义并完成随堂练习后，点击右侧按钮保存本轮讲练记录</span>}
            {p.bottomNoticesSlot}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!readOnly && canWholeSubmit ? (
              <Button
                type="button"
                disabled={lessonBusy}
                className="min-h-11 px-4 font-semibold"
                onClick={() => {
                  if (lessonBusy) return;
                  setLessonSubmitting(true);
                  const runSubmit = onHostRequestSubmitRef.current
                    ? () => onHostRequestSubmitRef.current!('manual')
                    : () => sealBlankNodesAndSubmit();
                  void runSubmit().finally(() => setLessonSubmitting(false));
                }}
              >
                {lessonBusy ? UI_COPY.attemptGuards.submittingAction : UI_COPY.attemptGuards.confirmSubmitAction}
              </Button>
            ) : null}
            {readOnly && p.onRedoAttempt ? <Button type="button" variant="outline" className="min-h-11 px-4" onClick={p.onRedoAttempt}>再做一次</Button> : null}
          </div>
        </div>
      ) : null}

      <SelectionTutorPopover
        containerRef={mainColumnRef} disabled={false}
        allowAskTutor={effectivePlacement['ownclass.ai_companion']?.enabled !== false}
        onAskTutor={({ selectedText, questionId }) => {
          const targetNode = questionId && KERNEL_ID_PATTERN.test(questionId) ? (questionId as NodeId) : (activeNodeId ?? p.spec.nodes[0]?.nodeId);
          if (!targetNode) return;
          activateNodeInPlace(targetNode); setQuotedExcerpt({ nodeId: targetNode, text: selectedText });
          companionSeqRef.current += 1;
          setCompanionDrafts((prev) => ({ ...prev, [targetNode]: { text: `> ${selectedText.slice(0, 280)}\n\n针对这段题面内容，我想请教：`, seq: companionSeqRef.current } }));
          toolController.activate(targetNode, 'ownclass.ai_companion');
        }}
        onQuoteMemo={
          memoScope
            ? ({ selectedText, questionId }) => {
                const qNo = questionId ? questionNoByNodeId.get(questionId as NodeId) : undefined;
                const prefix = qNo
                  ? `【${resolvedTitle} · 第 ${qNo} 题】\n`
                  : `【${resolvedTitle}】\n`;
                memoScope.openCapture({ initialText: `${prefix}> ${selectedText}\n\n` });
              }
            : undefined
        }
      />
    </main>
  );

  return (
    <KernelReviewWorkspaceContext.Provider value={reviewContextValue}>
      <div data-slot="kernel-attempt-workspace" data-keyboard-open={keyboardOpen ? 'true' : undefined} className="group/workspace space-y-5">
        {drafts.draftReceipt === 'write_error' ? <button type="button" onClick={drafts.retryLocalDraftWrites} className="max-md:min-h-11 pointer-coarse:min-h-11 text-sm underline">重试保存草稿</button> : null}

        <FocusCabinHeader
          headerRef={readingToolbar.ref}
          readingHidden={readingToolbar.hidden}
          title={resolvedTitle}
          badge={isLesson ? <Sparkles aria-hidden className="size-4 text-primary" /> : undefined}
          subtitle={subtitleNode}
          backHref={p.backHref ?? '/s/home'}
          backLabel={p.backLabel ?? '返回首页'}
          leadingActionsSlot={<OptionalAiQueueButton currentAttemptId={p.reviewAttemptId} />}
          saveStatus={saveIndicator}
          timerSlot={
            !isLesson ? (
              <KernelAttemptTimerPill
                compactHidden
                effectiveDeadline={view.effectiveDeadline}
                historicalDeadline={p.historicalDeadline}
                startedAt={p.startedAt}
                readOnly={readOnly}
                onExpireAutoSubmit={
                  canWholeSubmit
                    ? () => {
                        if (onHostRequestSubmitRef.current) {
                          void onHostRequestSubmitRef.current('auto_deadline');
                        } else {
                          void sealBlankNodesAndSubmit();
                        }
                      }
                    : undefined
                }
              />
            ) : undefined
          }
          onOpenAnswerCard={!isLesson ? () => setAnswerCardOpen((v) => !v) : undefined}
          answerCardOpen={!isLesson ? answerCardOpen : undefined}
          actionsSlot={
            <>
              {hasPageHeaderTools ? (
                <ToolMountHost<KernelToolExtra> mount="page-header" registry={SHARED_TOOL_REGISTRY} controller={toolController} placement={effectivePlacement} context={pageHeaderContext} extra={pageHeaderExtra} />
              ) : null}
              {!isLesson ? (
                <KernelAttemptMoreMenu
                  title={resolvedTitle}
                  infoSummary={
                    <>
                      <p className="flex flex-wrap items-center gap-x-3 gap-y-1">{subtitleNode}</p>
                      {saveIndicator ? <p>保存状态：{saveIndicator.label}</p> : null}
                    </>
                  }
                  isLesson={isLesson}
                  readOnly={readOnly}
                  layoutMode={layoutMode}
                  onLayoutModeChange={(next) => {
                    setSessionLayout(next);
                    updateWorkspacePracticePreference({ layout: next });
                  }}
                  autoNextOnChoice={extendedPref.autoNextOnChoice}
                  onToggleAutoNextOnChoice={(next) => updateWorkspacePracticePreference({ autoNextOnChoice: next })}
                  keyboardShortcuts={extendedPref.keyboardShortcuts !== false}
                  onToggleKeyboardShortcuts={(next) => updateWorkspacePracticePreference({ keyboardShortcuts: next })}
                  onOverlayOpenChange={setMoreOverlayOpen}
                />
              ) : null}
            </>
          }
          className="-mx-3 -mt-4 sm:-mx-6"
        />

        {p.wrapMain ? (
          p.wrapMain(mainColumn)
        ) : showDesktopRail ? (
          <div
            className={`grid min-w-0 grid-cols-1 gap-6 ${
              effectiveRailCollapsed
                ? 'lg:grid-cols-[44px_minmax(0,1fr)]'
                : 'lg:grid-cols-[196px_minmax(0,1fr)]'
            }`}
          >
            <KernelDesktopAnswerRail
              items={cards}
              readOnly={readOnly}
              collapsed={effectiveRailCollapsed}
              onToggleCollapsed={() => {
                if (activeSegmentHasMaterialSplit) return;
                setRailCollapsed((v) => !v);
              }}
              onSelectQuestion={(id) => selectAndFocusNode(id as NodeId)}
              onJumpNextUnanswered={jumpNextUnanswered}
            />
            {mainColumn}
          </div>
        ) : (
          mainColumn
        )}

        {!isLesson ? (
          <>
            <KernelAttemptAnswerCard
              open={answerCardOpen} onClose={() => setAnswerCardOpen(false)} items={cards} readOnly={readOnly}
              onSelectQuestion={(id) => selectAndFocusNode(id as NodeId)} onJumpNextUnanswered={jumpNextUnanswered}
              onRequestSubmit={!readOnly && canWholeSubmit ? () => setExternalSubmitSeq((s) => s + 1) : undefined}
              autoNextOnChoice={extendedPref.autoNextOnChoice} onToggleAutoNextOnChoice={(next) => updateWorkspacePracticePreference({ autoNextOnChoice: next })}
              keyboardShortcuts={extendedPref.keyboardShortcuts} onToggleKeyboardShortcuts={(next) => updateWorkspacePracticePreference({ keyboardShortcuts: next })}
            />
            <KernelAttemptBottomBar
              layoutMode={layoutMode} readOnly={readOnly} totalCount={p.spec.nodes.length}
              answeredCount={answeredCount} submittedCount={submittedCount} unansweredCount={unansweredCount} flaggedCount={flags.flagged.size}
              showSubmittedProgress={isPerQuestionMode || submittedCount > 0} activeIndex={Math.max(0, focusedIdx)}
              answerCardOpen={answerCardOpen} wideRailExpanded={wideRailExpanded}
              onToggleAnswerCard={() => setAnswerCardOpen((v) => !v)}
              onPrevQuestion={() => { const prev = p.spec.nodes[focusedIdx - 1]; if (prev) selectAndFocusNode(prev.nodeId); }}
              onNextQuestion={() => { const next = p.spec.nodes[focusedIdx + 1]; if (next) selectAndFocusNode(next.nodeId); }}
              onJumpNextUnanswered={jumpNextUnanswered} showPerQuestionSubmit={isPerQuestionMode}
              canSubmitCurrentNode={Boolean(focusedSpec && focusedWritable)}
              isCurrentNodeSubmitting={Boolean(focusedSpec && submission.pendingKeys.has(`submit:${focusedSpec.nodeId}`))}
              onSubmitCurrentNode={() => { if (focusedSpec) void submission.handleSubmitOrAmendNode(focusedSpec); }}
              onFlushDirtyNodes={() => flushUnsubmittedDraftsRef.current()} onInspectPostFlushState={inspectPostFlushState}
              onSealBlankNodesAndSubmit={p.onSubmitAttempt ? sealBlankNodesAndSubmit : undefined}
              onHostRequestSubmit={p.onHostRequestSubmit}
              hostSubmitting={p.hostSubmitting}
              onRedoAttempt={p.onRedoAttempt} extraBottomActions={p.extraBottomActions}
              noticesSlot={p.bottomNoticesSlot} externalSubmitRequestSeq={externalSubmitSeq} toolController={toolController} nodeIds={nodeIds}
            />
          </>
        ) : null}
      </div>
    </KernelReviewWorkspaceContext.Provider>
  );
}
