/**
 * OwnClass v3 Student Attempt Workspace (Full-Width Focus Cabin + V2 Minimal Header + On-Demand Modal Answer Card + Unified Bottom Bar)
 * - Zero transform / filter / backdrop-filter / contain on any ancestor of handwriting canvases.
 */
import {
  KERNEL_ID_PATTERN,
  type ActorOpaqueId,
  type NamespaceId,
  type NodeId,
  type PrincipalId,
  type ProjectedView,
  type RunId,
} from '@learning-kernel/core';
import {
  type OwnClassKernelClient, type PublicRunSpec, parseQuestionSlotMeta,
  type RunBootstrapData, ToolActivationController, type ToolPlacementConfig,
} from '@ownclass/web-sdk';
import { orderingAnswersSchema, releasedKernelReviewSchema } from '@tutor/contract';
import { Sparkles } from 'lucide-react';
import { type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { UNSAFE_LocationContext } from 'react-router';
import { z } from 'zod';
import { FocusCabinHeader } from '@/components/patterns/FocusCabinHeader';
import { SelectionTutorPopover } from '@/components/patterns/SelectionTutorPopover';
import { Button } from '@/components/ui/button';
import { ShortcutsCheatSheetDialog } from '@/features/command-palette/ShortcutsCheatSheetDialog';
import { useMemoQuickCaptureScope } from '@/features/memos/MemoQuickCapture';
import {
  consumeOneTimeLaunchLayoutIntent,
  setRunLaunchLayoutOverride,
  updateWorkspacePracticePreference,
  useExtendedPracticePreference,
} from '@/features/practice-prefs/practice-preference-store';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import { useReadingToolbar } from '@/features/student/use-reading-toolbar';
import { UI_COPY } from '@/lib/copy';
import { getAnnotationSyncEntry } from './annotation-sync-registry.js';
import type { AttemptSubmitTrigger, KernelWorkspaceDraftBridge } from './attempt-session-adapter.js';
import {
  buildQuestionStatusItems,
  hasNonBlankNodeDelivery,
  KernelAttemptAnswerCard,
  nodeHasEffectiveAnswer,
} from './KernelAttemptAnswerCard.js';
import { KernelAttemptBottomBar } from './KernelAttemptBottomBar.js';
import type { AttemptResultFilterKey, AttemptReviewSupplementalState } from './KernelAttemptResultSummary.js';
import { KernelAttemptMoreMenu, OptionalAiQueueButton } from './KernelAttemptShellParts.js';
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
  resolveWorkspaceSaveIndicator, SINGLE_CHOICE_TYPES,
} from './kernel-attempt-formatters.js';
import { type KernelDraftJournalController, useKernelDraftJournal } from './kernel-draft-journal.js';
import { kernelEvidenceSyncLedger, useEvidenceLedgerVersion } from './kernel-evidence-sync-ledger.js';
import type { KernelToolExtra } from './react-registries.js';
import { ToolMountHost } from './ToolMountHost.js';
import {
  collectNodesNeedingSubmissionFlush,
  inferLessonLectureTitle,
  isFocusedNodeWritable,
  matchesReviewFilter,
  resolveValidatedLocalScope,
  useAttemptDraftFlushBridge,
} from './use-attempt-draft-flush-bridge.js';
import { useAttemptQuestionFlags } from './use-attempt-question-flags.js';
import {
  resolveInitialAttemptNodeId,
  useActiveToolNodeState,
  useAttemptReadingPosition,
  useVaultExternalRevision,
} from './use-attempt-reading-position.js';
import { useLazyQuestionMount, useVisualViewportKeyboardOpen } from './use-attempt-viewport-guards.js';
import { useKernelAttemptShortcuts } from './use-kernel-attempt-shortcuts.js';
import { useKernelAttemptTelemetry } from './use-kernel-attempt-telemetry.js';
import { useKernelProjectionState, useKernelSubmissionActions } from './use-kernel-submission-actions.js';

export type { KernelWorkspaceDraftBridge };
export { collectNodesNeedingSubmissionFlush, resolveValidatedLocalScope };

function parseCourseUnitFromPathname(pathname: string): { readonly courseId: string; readonly unitId: string } | null {
  const m = pathname.match(/\/courses\/([^/?#]+)\/units\/([^/?#]+)/);
  if (!m || !m[1] || !m[2]) return null;
  try {
    return { courseId: decodeURIComponent(m[1]), unitId: decodeURIComponent(m[2]) };
  } catch {
    return { courseId: m[1], unitId: m[2] };
  }
}

export interface KernelAttemptWorkspaceProps {
  readonly runId: RunId;
  readonly courseId?: string | undefined;
  readonly unitId?: string | undefined;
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
  readonly expired?: boolean | undefined;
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
  readonly onCheckDeadline?: (() => void) | undefined;
  readonly hostSubmitting?: boolean | undefined;
  readonly onRedoAttempt?: (() => void) | undefined;
  readonly extraBottomActions?: ReactNode | undefined;
  readonly bottomNoticesSlot?: ReactNode | undefined;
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
  const runtime = useOptionalPortalRuntime();
  const locCtx = useContext(UNSAFE_LocationContext);
  const locationPathname = locCtx?.location.pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '');
  const locationSearch = useSafeLocationSearch();
  const extendedPref = useExtendedPracticePreference();
  const keyboardOpen = useVisualViewportKeyboardOpen();
  const memoScope = useMemoQuickCaptureScope();

  const urlLayout = useMemo<'single' | 'list' | null>(() => {
    const raw = new URLSearchParams(locationSearch).get('layout');
    return raw === 'single' || raw === 'list' ? raw : null;
  }, [locationSearch]);
  const [sessionLayout, setSessionLayout] = useState<'single' | 'list' | null>(() => {
    if (isLesson || readOnly) return null;
    const routeUnit = parseCourseUnitFromPathname(locationPathname);
    return consumeOneTimeLaunchLayoutIntent({
      runId: p.runId,
      accountId: extendedPref.accountId ?? p.principalId,
      courseId: p.courseId ?? routeUnit?.courseId,
      unitId: p.unitId ?? routeUnit?.unitId,
    });
  });
  const layoutMode: 'single' | 'list' = isLesson ? 'list' : (sessionLayout ?? urlLayout ?? extendedPref.layout ?? 'list');

  const initialReadingRef = useRef<ReturnType<typeof resolveInitialAttemptNodeId> | null>(null);
  if (initialReadingRef.current === null) {
    initialReadingRef.current = resolveInitialAttemptNodeId({
      runId: p.runId,
      accountId: p.principalId ?? extendedPref.accountId,
      namespaceId: p.namespaceId,
      sessionAborted: runtime?.signal.aborted,
      enabled: !isLesson && !readOnly,
      nodes: p.spec.nodes,
      locationSearch,
    });
  }
  const [activeNodeId, setActiveNodeId] = useState<NodeId | undefined>(() => initialReadingRef.current?.initialNodeId);
  const [answerCardOpen, setAnswerCardOpen] = useState(false);
  const [moreOverlayOpen, setMoreOverlayOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [externalSubmitSeq, setExternalSubmitSeq] = useState(0);
  const [lessonSubmitting, setLessonSubmitting] = useState(false);
  const [quotedExcerpt, setQuotedExcerpt] = useState<{ readonly nodeId: NodeId; readonly text: string } | null>(null);
  const [companionDrafts, setCompanionDrafts] = useState<Record<string, { readonly text: string; readonly seq: number }>>({});
  const companionSeqRef = useRef(0);
  const mainColumnRef = useRef<HTMLElement>(null);

  const readingToolbar = useReadingToolbar({ blocked: answerCardOpen || moreOverlayOpen || shortcutsOpen });

  const projection = useKernelProjectionState({ runId: p.runId, namespaceId: p.namespaceId, principalId: p.principalId, authContextEpoch: p.authContextEpoch, initialView: p.initialView });
  const drafts = useKernelDraftJournal({ runId: p.runId, localScope: p.localScope, readOnly, spec: p.spec, publicItems: p.publicItems, client: p.client, initialView: p.initialView, view: projection.view, activeNodeId });
  const telemetry = useKernelAttemptTelemetry({ runId: p.runId, readOnly, activeNodeId, spec: p.spec, client: p.client });
  const submission = useKernelSubmissionActions({ runId: p.runId, localScope: p.localScope, readOnly, client: p.client, publicItems: p.publicItems, initialView: p.initialView, projection, drafts, telemetry, onCommandComplete: p.onCommandComplete, isLesson });
  const flags = useAttemptQuestionFlags({ runId: p.runId, accountId: p.principalId ?? extendedPref.accountId, reviewAttemptId: p.reviewAttemptId, baseUrl: p.baseUrl, enabled: !isLesson });

  const onActiveViewChangeRef = useRef(p.onActiveViewChange);
  onActiveViewChangeRef.current = p.onActiveViewChange;
  const onHostRequestSubmitRef = useRef(p.onHostRequestSubmit);
  onHostRequestSubmitRef.current = p.onHostRequestSubmit;

  useEffect(() => {
    if (p.latestServerView && p.latestServerView.runId === p.runId) {
      projection.acceptServerProjection(p.latestServerView);
    }
  }, [p.latestServerView, p.runId]);
  useEffect(() => { if (projection.view) onActiveViewChangeRef.current?.(projection.view); }, [projection.view]);

  const draftReady = readOnly || (drafts.draftReceipt !== 'loading' && drafts.draftReceipt !== 'read_error');
  const readingPos = useAttemptReadingPosition({
    runId: p.runId,
    accountId: p.principalId ?? extendedPref.accountId,
    namespaceId: p.namespaceId,
    sessionAborted: runtime?.signal.aborted,
    enabled: !isLesson && !readOnly,
    ready: draftReady && Boolean(projection.view),
    layoutMode,
    nodes: p.spec.nodes,
    locationSearch,
    activeNodeId,
    setActiveNodeId,
    initialRestoredSnapshot: initialReadingRef.current?.restoredSnapshot ?? null,
  });

  const flushBridge = useAttemptDraftFlushBridge({
    runId: p.runId,
    localScope: p.localScope,
    readOnly,
    draftReady,
    spec: p.spec,
    publicItems: p.publicItems,
    client: p.client,
    projection,
    drafts,
    submission,
    telemetry,
    flagged: flags.flagged,
    onCommandComplete: p.onCommandComplete,
    onSubmitAttempt: p.onSubmitAttempt,
    onDraftBridgeChange: p.onDraftBridgeChange,
  });

  const activeNodeIdRef = useRef(activeNodeId);
  activeNodeIdRef.current = activeNodeId;
  const transitionRef = useRef({ runId: p.runId, localScope: p.localScope, readOnly, drafts, submission });
  transitionRef.current = { runId: p.runId, localScope: p.localScope, readOnly, drafts, submission };

  const activateNodeInPlace = useCallback((nextNodeId: NodeId) => {
    const prev = activeNodeIdRef.current;
    if (prev === nextNodeId) return;
    activeNodeIdRef.current = nextNodeId;
    if (prev && !transitionRef.current.readOnly) {
      void transitionRef.current.drafts.cloudDrafts.flush(prev);
      void transitionRef.current.submission.scratchFlushers.current.get(prev)?.();
      const prevAnn = getAnnotationSyncEntry(transitionRef.current.runId, prev, transitionRef.current.localScope);
      if (prevAnn?.status === 'pending') {
        void prevAnn.flush?.();
      }
    }
    setActiveNodeId(nextNodeId);
  }, []);

  const selectAndFocusNode = useCallback((nextNodeId: NodeId) => {
    readingPos.notifyUserNavigation(nextNodeId);
    activateNodeInPlace(nextNodeId);
    if (layoutMode === 'list' && typeof document !== 'undefined') {
      requestAnimationFrame(() => { document.getElementById(`node-${nextNodeId}`)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }); });
    }
  }, [activateNodeInPlace, layoutMode, readingPos.notifyUserNavigation]);

  useEffect(() => {
    kernelEvidenceSyncLedger.bindSelectNode(p.runId, selectAndFocusNode, true);
  }, [p.runId, selectAndFocusNode]);

  const choiceDraftCtxRef = useRef({
    drafts, readOnly, autoNextOnChoice: extendedPref.autoNextOnChoice,
    nodes: p.spec.nodes, publicItems: p.publicItems, selectAndFocusNode,
  });
  choiceDraftCtxRef.current = {
    drafts, readOnly, autoNextOnChoice: extendedPref.autoNextOnChoice,
    nodes: p.spec.nodes, publicItems: p.publicItems, selectAndFocusNode,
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

  const nodeIds = useMemo(() => p.spec.nodes.map((n) => n.nodeId), [p.spec.nodes]);
  const questionNoByNodeId = useMemo(() => new Map(p.spec.nodes.map((n, idx) => [n.nodeId, idx + 1] as const)), [p.spec.nodes]);
  const focusedSpec = p.spec.nodes.find((n) => n.nodeId === activeNodeId) ?? p.spec.nodes[0];
  const focusedIdx = focusedSpec ? p.spec.nodes.findIndex((n) => n.nodeId === focusedSpec.nodeId) : 0;

  const toolController = useMemo(() => new ToolActivationController(SHARED_TOOL_REGISTRY), []);
  const { activeToolNodeIds, activeInkEditorNodeIds } = useActiveToolNodeState(toolController, nodeIds);
  const lazyMount = useLazyQuestionMount(nodeIds, focusedSpec?.nodeId, flushBridge.dirtyNodeIds, layoutMode, activeToolNodeIds);
  const vaultRevision = useVaultExternalRevision(answerCardOpen);
  const evidenceLedgerVersion = useEvidenceLedgerVersion();

  const reviewData = useMemo(() => releasedKernelReviewSchema.safeParse(submission.reviewUpdate ?? p.releasedReviews), [submission.reviewUpdate, p.releasedReviews]);
  const orderingReferences = useMemo(() => z.record(z.string(), orderingAnswersSchema).safeParse(p.releasedOrderingReferences), [p.releasedOrderingReferences]);
  const deliveryIds = useMemo(() => !projection.view?.nodes ? [] : p.spec.nodes.flatMap(({ nodeId }) => projection.view?.nodes?.[nodeId]?.attempts?.at(-1)?.deliveries.map((d) => d.factId) ?? []), [p.spec.nodes, projection.view]);
  const submittedEvidence = useStudentSubmittedEvidence(p.runId, readOnly || deliveryIds.length > 0 ? JSON.stringify(deliveryIds) : null);
  const sealedScratchNodeIds = useMemo(() => {
    const ids = new Set<string>();
    if (!submittedEvidence.evidence) return ids;
    for (const [nid, entry] of submittedEvidence.evidence) {
      if (entry.scratchEvidence?.state === 'frozen') ids.add(nid);
    }
    return ids;
  }, [submittedEvidence.evidence]);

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
    () => [...nodeIds, ...[...materialInkControllers.keys()].map((k) => `material:${k}`)],
    [materialInkControllers, nodeIds],
  );
  const registeredToolIds = useMemo(() => SHARED_TOOL_REGISTRY.listAll().map((t) => t.toolId), []);
  const effectivePlacement = useMemo(() => buildToolPlacement(p.toolPlacement, registeredToolIds), [registeredToolIds, p.toolPlacement]);

  const effectiveAnswersReleased = useMemo(() => {
    if (p.reviewSupplemental?.contextMeta) return p.reviewSupplemental.contextMeta.answersReleased;
    const v = projection.view;
    if (!v) return false;
    return p.spec.nodes.some((n) => v.nodes?.[n.nodeId]?.feedback !== undefined);
  }, [p.reviewSupplemental?.contextMeta, p.spec.nodes, projection.view]);

  const reviewContextValue = useMemo<KernelReviewWorkspaceContextValue>(() => ({
    runId: p.runId,
    localScope: p.localScope,
    namespaceId: p.namespaceId,
    accountId: p.principalId ?? extendedPref.accountId ?? runtime?.subject?.id,
    learnerOpaqueId: p.learnerOpaqueId,
    originErasureSeq: p.originErasureSeq,
    client: p.client,
    reviewAttemptId: p.reviewAttemptId,
    baseUrl: p.baseUrl ?? '',
    readOnly,
    answersReleased: effectiveAnswersReleased,
    questionNoByNodeId,
    reviewFactByNodeId: p.reviewSupplemental?.reviewFactByNodeId ?? new Map(),
    rubricByNodeId: p.reviewSupplemental?.rubricByNodeId ?? new Map(),
    onCorrectionSaved: (nid, note) => p.reviewSupplemental?.updateCorrectionNote(nid, note),
    onRubricUpdated: (nid, rev) => p.reviewSupplemental?.updateRubricReview(nid, rev),
  }), [
    effectiveAnswersReleased,
    extendedPref.accountId,
    p.baseUrl,
    p.client,
    p.learnerOpaqueId,
    p.localScope,
    p.namespaceId,
    p.originErasureSeq,
    p.principalId,
    p.reviewAttemptId,
    p.reviewSupplemental,
    p.runId,
    questionNoByNodeId,
    readOnly,
    runtime?.subject?.id,
  ]);

  const deliveredScalars = useMemo(
    () => (projection.view ? extractScalarDraftsFromView(projection.view) : {}),
    [projection.view],
  );
  const rawSegments = useMemo(() => groupNodeSegments(p.spec.nodes, p.publicItems), [p.spec.nodes, p.publicItems]);

  const canWholeSubmit = Boolean(p.onHostRequestSubmit || p.onSubmitAttempt);
  const hasUnlockedNodeFeedback = Boolean(
    projection.view &&
      p.spec.nodes.some((n) => {
        const fb = projection.view?.nodes?.[n.nodeId]?.feedback;
        return Boolean(fb && (fb.verdictFields !== undefined || p.feedbackMode !== 'after_attempt'));
      }),
  );
  const isPerQuestionMode =
    isLesson ||
    p.feedbackMode === 'per_question' ||
    hasUnlockedNodeFeedback ||
    (p.feedbackMode === undefined && !canWholeSubmit);

  const focusedWritable = projection.view ? isFocusedNodeWritable(focusedSpec, projection.view) : false;
  const focusedSubmitting = Boolean(focusedSpec && submission.pendingKeys.has(`submit:${focusedSpec.nodeId}`));
  const focusedDelivered = Boolean(focusedSpec && hasNonBlankNodeDelivery(projection.view?.nodes?.[focusedSpec.nodeId]));
  const focusedHasEffectiveAnswer = Boolean(
    projection.view &&
      focusedSpec &&
      nodeHasEffectiveAnswer(focusedSpec, projection.view.nodes?.[focusedSpec.nodeId], deliveredScalars, p.publicItems, flushBridge.readDraftSnapshot(), readOnly),
  );

  useKernelAttemptShortcuts({
    enabled: !isLesson && extendedPref.keyboardShortcuts !== false,
    isLesson,
    readOnly,
    layoutMode,
    overlayOpen: answerCardOpen || moreOverlayOpen || shortcutsOpen || !draftReady || !projection.view,
    nodes: p.spec.nodes,
    publicItems: p.publicItems,
    focusedIdx,
    focusedSpec,
    focusedWritable,
    isFocusedSubmitting: focusedSubmitting,
    focusedHasEffectiveAnswer,
    focusedDelivered,
    focusedDirty: Boolean(focusedSpec && flushBridge.dirtyNodeIds.has(focusedSpec.nodeId)),
    isPerQuestionMode,
    deliveredScalars,
    drafts: workspaceDrafts,
    onChangeScalarDraft: handleWorkspaceScalarChange,
    onSelectAndFocusNode: selectAndFocusNode,
    onSubmitCurrentNode: () => { if (focusedSpec) void submission.handleSubmitOrAmendNode(focusedSpec); },
    onOpenShortcutsDialog: () => setShortcutsOpen(true),
  });

  const memoizedQuestionStatus = useMemo(() => {
    void vaultRevision;
    void evidenceLedgerVersion;
    if (!projection.view) {
      return {
        cards: [] as ReturnType<typeof buildQuestionStatusItems>['cards'],
        cardByNodeId: new Map<string, ReturnType<typeof buildQuestionStatusItems>['cards'][number]>(),
        answeredCount: 0,
        submittedCount: 0,
      };
    }
    const draftSnap = {
      scalarDrafts: drafts.scalarDrafts,
      inkDrafts: drafts.inkDrafts,
      frozenInk: drafts.frozenInk,
      dirtyInkKeys: drafts.dirtyInkKeys,
    };
    const { cards } = buildQuestionStatusItems(
      p.spec,
      projection.view,
      p.publicItems,
      draftSnap,
      focusedSpec?.nodeId,
      readOnly,
      flags.flagged,
      flags.unsure,
      layoutMode,
      effectiveAnswersReleased,
      submission.reviewUpdate ?? p.releasedReviews,
      p.reviewSupplemental?.reviewFactByNodeId,
      { localScope: p.localScope, runId: p.runId, sealedScratchNodeIds },
    );
    return {
      cards,
      cardByNodeId: new Map(cards.map((c) => [c.nodeId, c])),
      answeredCount: cards.filter((c) => c.answered).length,
      submittedCount: cards.filter((c) => c.submitted).length,
    };
  }, [
    drafts.dirtyInkKeys,
    drafts.frozenInk,
    drafts.inkDrafts,
    drafts.scalarDrafts,
    effectiveAnswersReleased,
    evidenceLedgerVersion,
    flags.flagged,
    flags.unsure,
    focusedSpec?.nodeId,
    layoutMode,
    p.localScope,
    p.publicItems,
    p.releasedReviews,
    p.reviewSupplemental?.reviewFactByNodeId,
    p.runId,
    p.spec,
    projection.view,
    readOnly,
    sealedScratchNodeIds,
    submission.reviewUpdate,
    vaultRevision,
  ]);

  if (!readOnly && (drafts.draftReceipt === 'loading' || drafts.draftReceipt === 'read_error')) {
    return <div role="status" className="w-full py-8 text-sm">{drafts.draftReceipt === 'loading' ? '正在读取本机草稿…' : <button type="button" onClick={drafts.retryDraftRead}>本机草稿读取失败 · 重试</button>}</div>;
  }
  if (!projection.view) {
    return <div className="flex min-h-[55vh] w-full items-center justify-center py-8 text-sm text-muted-foreground">{submission.errorMsg ? `加载失败：${submission.errorMsg}` : '正在打开练习工作区…'}</div>;
  }

  const view = projection.view;
  const expired = readOnly && (p.expired ?? (view.deadlinePassed === true && !view.runCompleted));
  const onRedoAttempt = expired ? undefined : p.onRedoAttempt;
  const { cards, cardByNodeId, answeredCount, submittedCount } = memoizedQuestionStatus;
  const unansweredCount = cards.length - answeredCount;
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

  const saveIndicator = resolveWorkspaceSaveIndicator(readOnly, submission.pendingKeys.size > 0, drafts.draftReceipt, expired);
  const resolvedTitle =
    isLesson && (!p.headerTitle || p.headerTitle === '边学边练')
      ? (inferLessonLectureTitle(isLesson, p.publicItems) ?? p.headerTitle ?? '边学边练')
      : (p.headerTitle ?? '专注练习');
  const subtitleNode = (
    <>
      {p.headerSubtitle ? <span>{p.headerSubtitle}</span> : null}
      {!isLesson ? <span>共 {p.spec.nodes.length} 题</span> : null}
      {!readOnly && submittedCount > 0 ? <span>已提交 {submittedCount} / {p.spec.nodes.length} 题</span> : null}
      {view.summary && (readOnly || submittedCount > 0) ? (
        <span className="font-medium text-foreground">答对 {view.summary.numerator} / {view.summary.denominator}</span>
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
          <p className="w-full rounded-2xl border border-dashed border-border bg-card px-4 py-3 text-sm text-muted-foreground">这份讲练页暂时没有题目，可以先阅读讲义内容。</p>
        ) : (
          <div className="w-full rounded-xl border border-dashed border-[var(--border-subtle)] bg-card px-6 py-10 text-center text-sm text-muted-foreground">当前筛选条件下没有对应题目</div>
        )
      ) : (
        visibleSegments.map((seg, segIdx) => (
          <KernelMaterialSegmentSection
            key={seg.materialRefs.length === 0 ? (seg.items[0]?.nodeSpec.nodeId ?? `solo-${segIdx}`) : `mat-seg-${seg.items[0]?.nodeSpec.nodeId ?? segIdx}`}
            seg={seg} publicItems={p.publicItems} readOnly={readOnly}
            materialInkControllers={materialInkControllers} toolController={toolController}
            renderQuestionCard={(entry, inMaterialSplit) => {
              const nid = entry.nodeSpec.nodeId;
              if (activeResultFilter === 'all' && !lazyMount.isNodeMounted(nid)) {
                const cachedHeight = lazyMount.getMeasuredHeight(nid);
                return (
                  <div
                    key={nid}
                    id={`node-${nid}`}
                    ref={lazyMount.observeNodeSlot(nid)}
                    data-lazy-placeholder={nid}
                    style={cachedHeight ? { minHeight: `${cachedHeight}px`, height: `${cachedHeight}px` } : undefined}
                    className="min-h-[220px] w-full rounded-[8px] border border-border bg-card p-5 text-xs text-muted-foreground"
                  >
                    第 {entry.idx + 1} 题加载中…
                  </div>
                );
              }
              const nodeFlagged = flags.flagged.has(nid);
              const nodeUnsure = flags.unsure.has(nid) || Boolean(p.reviewSupplemental?.unsureFromFacts.has(nid));
              const reviewFact = p.reviewSupplemental?.reviewFactByNodeId.get(nid);
              const allowUnsureToggle = !isLesson && !expired && (!readOnly || reviewFact?.canFlag !== false);
              return (
                <div
                  key={nid}
                  data-active-ink-editor={activeInkEditorNodeIds.has(nid) ? 'true' : undefined}
                  ref={lazyMount.isLazyEnabled && activeResultFilter === 'all' ? lazyMount.observeNodeSlot(nid) : undefined}
                >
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
            {readOnly ? (
              <span role="status" className="font-medium text-foreground">
                {expired ? '作答已截止，目前只能查看' : '已交卷，当前为只读结果'}
              </span>
            ) : <span className="text-xs text-muted-foreground">阅读完本节讲义并完成随堂练习后，点击右侧按钮保存本轮讲练记录</span>}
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
                    : () => flushBridge.sealBlankNodesAndSubmit();
                  void runSubmit().finally(() => setLessonSubmitting(false));
                }}
              >
                {lessonBusy ? UI_COPY.attemptGuards.submittingAction : UI_COPY.attemptGuards.confirmSubmitAction}
              </Button>
            ) : null}
            {readOnly && onRedoAttempt ? <Button type="button" variant="outline" className="min-h-11 px-4" onClick={onRedoAttempt}>再做一次</Button> : null}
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
                const prefix = qNo ? `【${resolvedTitle} · 第 ${qNo} 题】\n` : `【${resolvedTitle}】\n`;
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
            !isLesson || (p.onCheckDeadline && view.effectiveDeadline) ? (
              <KernelAttemptTimerPill
                key={p.onCheckDeadline ? view.deadlineRevision : undefined}
                compactHidden
                effectiveDeadline={view.effectiveDeadline}
                historicalDeadline={p.onCheckDeadline ? undefined : p.historicalDeadline}
                startedAt={p.startedAt}
                readOnly={readOnly}
                onExpireAutoSubmit={
                  p.onCheckDeadline
                    ? () => {
                        void drafts.drainVaultWrites?.();
                        p.onCheckDeadline?.();
                      }
                    : canWholeSubmit
                    ? () => {
                        if (onHostRequestSubmitRef.current) {
                          void onHostRequestSubmitRef.current('auto_deadline');
                        } else {
                          void flushBridge.sealBlankNodesAndSubmit();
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
                    setRunLaunchLayoutOverride({
                      runId: p.runId,
                      accountId: extendedPref.accountId ?? p.principalId,
                      layout: next,
                      onlyIfBound: true,
                    });
                    updateWorkspacePracticePreference({ layout: next });
                  }}
                  autoNextOnChoice={extendedPref.autoNextOnChoice}
                  onToggleAutoNextOnChoice={(next) => updateWorkspacePracticePreference({ autoNextOnChoice: next })}
                  keyboardShortcuts={extendedPref.keyboardShortcuts !== false}
                  onToggleKeyboardShortcuts={(next) => updateWorkspacePracticePreference({ keyboardShortcuts: next })}
                  onOpenShortcutsDialog={() => setShortcutsOpen(true)}
                  onOverlayOpenChange={setMoreOverlayOpen}
                />
              ) : null}
            </>
          }
          className="-mx-3 -mt-4 sm:-mx-6"
        />

        {p.wrapMain ? p.wrapMain(mainColumn) : mainColumn}

        {!isLesson ? (
          <>
            <ShortcutsCheatSheetDialog
              open={shortcutsOpen}
              onOpenChange={setShortcutsOpen}
              portal={runtime?.portal ?? 'student'}
              view={runtime?.view ?? 'learning'}
              accountKind={runtime?.accountKind ?? 'class'}
              focusCabinMode
            />
            <KernelAttemptAnswerCard
              open={answerCardOpen} onClose={() => setAnswerCardOpen(false)} items={cards} readOnly={readOnly} expired={expired}
              onSelectQuestion={(id) => selectAndFocusNode(id as NodeId)} onJumpNextUnanswered={jumpNextUnanswered}
              onRequestSubmit={!readOnly && canWholeSubmit ? () => setExternalSubmitSeq((s) => s + 1) : undefined}
              autoNextOnChoice={extendedPref.autoNextOnChoice} onToggleAutoNextOnChoice={(next) => updateWorkspacePracticePreference({ autoNextOnChoice: next })}
              keyboardShortcuts={extendedPref.keyboardShortcuts} onToggleKeyboardShortcuts={(next) => updateWorkspacePracticePreference({ keyboardShortcuts: next })}
            />
            <KernelAttemptBottomBar
              layoutMode={layoutMode} readOnly={readOnly} expired={expired} totalCount={p.spec.nodes.length}
              answeredCount={answeredCount} submittedCount={submittedCount} unansweredCount={unansweredCount} flaggedCount={flags.flagged.size}
              showSubmittedProgress={isPerQuestionMode || submittedCount > 0} activeIndex={Math.max(0, focusedIdx)}
              answerCardOpen={answerCardOpen} wideRailExpanded={false}
              onToggleAnswerCard={() => setAnswerCardOpen((v) => !v)}
              onPrevQuestion={() => { const prev = p.spec.nodes[focusedIdx - 1]; if (prev) selectAndFocusNode(prev.nodeId); }}
              onNextQuestion={() => { const next = p.spec.nodes[focusedIdx + 1]; if (next) selectAndFocusNode(next.nodeId); }}
              onJumpNextUnanswered={jumpNextUnanswered} showPerQuestionSubmit={isPerQuestionMode}
              canSubmitCurrentNode={Boolean(focusedSpec && focusedWritable)}
              isCurrentNodeSubmitting={focusedSubmitting}
              onSubmitCurrentNode={() => { if (focusedSpec) void submission.handleSubmitOrAmendNode(focusedSpec); }}
              onFlushDirtyNodes={flushBridge.flushUnsubmittedDrafts} onInspectPostFlushState={flushBridge.inspectPostFlushState}
              onSealBlankNodesAndSubmit={p.onSubmitAttempt ? flushBridge.sealBlankNodesAndSubmit : undefined}
              onHostRequestSubmit={p.onHostRequestSubmit}
              hostSubmitting={p.hostSubmitting}
              onRedoAttempt={onRedoAttempt} extraBottomActions={p.extraBottomActions}
              noticesSlot={p.bottomNoticesSlot} externalSubmitRequestSeq={externalSubmitSeq} toolController={toolController} nodeIds={nodeIds} runId={p.runId} localScope={p.localScope}
            />
          </>
        ) : null}
      </div>
    </KernelReviewWorkspaceContext.Provider>
  );
}
