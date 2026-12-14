import type {
  ActorOpaqueId,
  NamespaceId,
  ProjectedNodeView,
  ProjectedView,
  PrincipalId,
  RunId,
} from '@learning-kernel/core';
import { KERNEL_ID_PATTERN } from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { UI_COPY } from '@/lib/copy';
import { usePwaUpdateGuard } from '@/lib/pwa-update-safety';
import type { KernelWorkspaceDraftBridge } from './attempt-session-adapter.js';
import { registerLocalScopeTombstoneMeta } from './indexeddb-offline-adapter.js';
import {
  type AnswerCardDraftSnapshot,
  type AnswerCardQuestionItem,
  hasNonBlankNodeDelivery,
  nodeHasEffectiveAnswer,
} from './KernelAttemptAnswerCard.js';
import type { PostFlushInspectionResult } from './KernelAttemptBottomBar.js';
import type {
  AttemptResultFilterKey,
  AttemptReviewSupplementalState,
} from './KernelAttemptResultSummary.js';
import { extractScalarDraftsFromView, makeStableOpId } from './kernel-attempt-formatters.js';
import { hasActiveInkStrokes, type KernelDraftJournalController } from './kernel-draft-journal.js';
import { fixedOrderingScalar } from './OrderingSlotInput.js';
import type { useKernelAttemptTelemetry } from './use-kernel-attempt-telemetry.js';
import type {
  useKernelProjectionState,
  useKernelSubmissionActions,
} from './use-kernel-submission-actions.js';

/**
 * 专注作答舱本机作用域校验与整卷交卷前草稿排空 / 空白节点封存桥接器（`KernelWorkspaceDraftBridge`）：
 * - 严格校验多租户 / 账号代际 / 擦除序号一致性，同步注册 `DraftScopeMeta` 到 `STORE_VAULT_KV` 墓碑索引；
 * - 统一协调宿主交卷确认流程前的未交草稿落盘、未答/待检查扫描、空白题封存与 PWA 热更新前置落盘。
 */

type PublicItemsMap = ReadonlyMap<string, RunBootstrapData['publicItems'][number]>;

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

  const localScope = JSON.stringify([input.namespaceId, input.principalId, authEpoch, input.runId, incarnation]);
  if (hasOpaque && input.learnerOpaqueId !== undefined && input.originErasureSeq !== undefined) {
    registerLocalScopeTombstoneMeta(localScope, {
      runId: input.runId,
      learnerOpaqueId: input.learnerOpaqueId,
      originErasureSeq: input.originErasureSeq,
    });
  }
  return localScope;
}

export function countNodeDeliveries(nodeView: ProjectedNodeView | undefined): number {
  return nodeView?.attempts?.at(-1)?.deliveries?.length ?? 0;
}

function hasNodeLocalDraft(
  nodeSpec: PublicRunSpec['nodes'][number],
  publicItems: PublicItemsMap,
  drafts: Pick<AnswerCardDraftSnapshot, 'scalarDrafts' | 'inkDrafts' | 'frozenInk'>,
): boolean {
  return nodeSpec.slots.some((slot) => {
    const key = `${nodeSpec.nodeId}:${slot.slotId}`;
    if (
      slot.acceptKinds.includes('artifact_ref') &&
      slot.artifactDriverId === 'ownclass.ink' &&
      Boolean(drafts.frozenInk[key] || hasActiveInkStrokes(drafts.inkDrafts[key]))
    ) {
      return true;
    }
    if (!slot.acceptKinds.includes('scalar')) return false;
    const item = slot.itemRef ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : undefined;
    return Boolean(fixedOrderingScalar(item) ?? drafts.scalarDrafts[key]?.trim());
  });
}

export function collectNodesNeedingSubmissionFlush(
  spec: PublicRunSpec,
  view: ProjectedView | null,
  publicItems: PublicItemsMap,
  drafts: AnswerCardDraftSnapshot,
): PublicRunSpec['nodes'][number][] {
  if (!view) return [];
  const deliveredScalars = extractScalarDraftsFromView(view);
  const dirtyNodes: PublicRunSpec['nodes'][number][] = [];
  for (const nodeSpec of spec.nodes) {
    const nodeView = view.nodes?.[nodeSpec.nodeId];
    if (!nodeView) continue;
    if (
      !nodeView.allowedCommands.includes('submit_delivery') &&
      !nodeView.allowedCommands.includes('amend_delivery')
    ) {
      continue;
    }
    if (countNodeDeliveries(nodeView) === 0) {
      if (hasNodeLocalDraft(nodeSpec, publicItems, drafts)) dirtyNodes.push(nodeSpec);
      continue;
    }
    const hasAmendedSlot = nodeSpec.slots.some((slot) => {
      const key = `${nodeSpec.nodeId}:${slot.slotId}`;
      if (
        slot.acceptKinds.includes('artifact_ref') &&
        slot.artifactDriverId === 'ownclass.ink' &&
        drafts.dirtyInkKeys.has(key)
      ) {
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

export function isFocusedNodeWritable(
  focusedSpec: PublicRunSpec['nodes'][number] | undefined,
  view: ProjectedView,
): boolean {
  const nv = focusedSpec ? view.nodes?.[focusedSpec.nodeId] : undefined;
  return Boolean(
    nv &&
      (nv.allowedCommands.includes('submit_delivery') ||
        nv.allowedCommands.includes('amend_delivery')),
  );
}

export function matchesReviewFilter(
  filterKey: AttemptResultFilterKey,
  nodeId: string,
  cardItem: AnswerCardQuestionItem | undefined,
  unsureSet: ReadonlySet<string>,
  supplemental: AttemptReviewSupplementalState | undefined,
): boolean {
  switch (filterKey) {
    case 'all':
      return true;
    case 'wrong':
      return cardItem?.outcome === 'incorrect';
    case 'unanswered':
      return cardItem ? !cardItem.answered : false;
    case 'pending':
      return cardItem?.outcome === 'pending';
    case 'unsure':
      return unsureSet.has(nodeId) || Boolean(supplemental?.unsureFromFacts.has(nodeId));
    case 'corrected':
      return Boolean(supplemental?.correctedNodeIds.has(nodeId));
  }
}

export function inferLessonLectureTitle(
  isLesson: boolean,
  publicItems: PublicItemsMap,
): string | undefined {
  if (!isLesson) return undefined;
  for (const item of publicItems.values()) {
    if (
      item.kind !== 'ownclass.lecture' ||
      typeof item.publicPayload !== 'object' ||
      item.publicPayload === null
    ) {
      continue;
    }
    const payload = item.publicPayload as Record<string, unknown>;
    const md = typeof payload['markdown'] === 'string' ? payload['markdown'] : '';
    const h1 = md.match(/^#\s+(.+)$/m)?.[1]?.trim();
    if (h1) return h1;
    const rawTitle = typeof payload['title'] === 'string' ? payload['title'].trim() : '';
    if (rawTitle) return rawTitle;
  }
  return undefined;
}

export interface UseAttemptDraftFlushBridgeParams {
  readonly runId: RunId;
  readonly localScope: string | undefined;
  readonly readOnly: boolean;
  readonly draftReady: boolean;
  readonly spec: PublicRunSpec;
  readonly publicItems: PublicItemsMap;
  readonly client: OwnClassKernelClient;
  readonly projection: ReturnType<typeof useKernelProjectionState>;
  readonly drafts: KernelDraftJournalController;
  readonly submission: ReturnType<typeof useKernelSubmissionActions>;
  readonly telemetry: ReturnType<typeof useKernelAttemptTelemetry>;
  readonly flagged: ReadonlySet<string>;
  readonly onCommandComplete?: (() => void) | undefined;
  readonly onSubmitAttempt?: (() => Promise<void>) | undefined;
  readonly onDraftBridgeChange?: ((bridge: KernelWorkspaceDraftBridge | null) => void) | undefined;
}

export function useAttemptDraftFlushBridge(params: UseAttemptDraftFlushBridgeParams) {
  const onDraftBridgeChangeRef = useRef(params.onDraftBridgeChange);
  onDraftBridgeChangeRef.current = params.onDraftBridgeChange;
  const onSubmitAttemptRef = useRef(params.onSubmitAttempt);
  onSubmitAttemptRef.current = params.onSubmitAttempt;

  const snapshotRef = useRef(params);
  snapshotRef.current = params;

  const readDraftSnapshot = useCallback((): AnswerCardDraftSnapshot => {
    const d = snapshotRef.current.drafts;
    return {
      scalarDrafts: d.latestScalarDraftsRef?.current ?? d.scalarDrafts,
      inkDrafts: d.latestInkDraftsRef?.current ?? d.inkDrafts,
      frozenInk: d.latestFrozenInkRef?.current ?? d.frozenInk,
      dirtyInkKeys: d.dirtyInkKeysRef.current,
    };
  }, []);

  const flushUnsubmittedDrafts = useCallback(async (): Promise<boolean> => {
    await snapshotRef.current.drafts.drainVaultWrites?.();
    await snapshotRef.current.submission.waitForInFlight();
    const snap = snapshotRef.current;
    if (snap.readOnly || !snap.draftReady) return true;
    const latestView = snap.projection.latestViewRef.current ?? snap.projection.view;
    if (!latestView) return false;
    const latestDrafts = readDraftSnapshot();
    const nodesToFlush = collectNodesNeedingSubmissionFlush(
      snap.spec,
      latestView,
      snap.publicItems,
      latestDrafts,
    );
    if (nodesToFlush.length === 0) return true;
    const deliveredScalars = extractScalarDraftsFromView(latestView);
    for (const nodeSpec of nodesToFlush) {
      if (
        !nodeHasEffectiveAnswer(
          nodeSpec,
          latestView.nodes?.[nodeSpec.nodeId],
          deliveredScalars,
          snap.publicItems,
          latestDrafts,
        )
      ) {
        snap.submission.setErrorMsg('请先填写答案或完成手写作答后再提交。');
        return false;
      }
    }
    for (const nodeSpec of nodesToFlush) {
      if (!(await snap.submission.submitOrAmendNodeStrict(nodeSpec))) return false;
    }
    return true;
  }, [readDraftSnapshot]);

  const inspectPostFlushState = useCallback((): PostFlushInspectionResult => {
    const snap = snapshotRef.current;
    const latestView = snap.projection.latestViewRef.current ?? snap.projection.view;
    const latestDrafts = readDraftSnapshot();
    const deliveredScalars = latestView ? extractScalarDraftsFromView(latestView) : {};
    const unansweredQuestionNos: number[] = [];
    const flaggedQuestionNos: number[] = [];
    snap.spec.nodes.forEach((nodeSpec, idx) => {
      const nv = latestView?.nodes?.[nodeSpec.nodeId];
      if (
        !(
          hasNonBlankNodeDelivery(nv) ||
          nodeHasEffectiveAnswer(nodeSpec, nv, deliveredScalars, snap.publicItems, latestDrafts)
        )
      ) {
        unansweredQuestionNos.push(idx + 1);
      }
      if (snap.flagged.has(nodeSpec.nodeId)) flaggedQuestionNos.push(idx + 1);
    });
    return { unansweredQuestionNos, flaggedQuestionNos };
  }, [readDraftSnapshot]);

  const sealBlankNodesOnly = useCallback(async (): Promise<boolean> => {
    const snap = snapshotRef.current;
    await snap.submission.waitForInFlight();
    let latestView = snap.projection.latestViewRef.current ?? snap.projection.view;
    if (!latestView) return false;
    for (const nodeSpec of snap.spec.nodes) {
      const nv = latestView.nodes?.[nodeSpec.nodeId];
      if (!nv || countNodeDeliveries(nv) > 0 || !nv.allowedCommands.includes('submit_delivery')) {
        continue;
      }
      const res = await snap.client.executeCommand(snap.runId, {
        kind: 'submit_delivery',
        runId: snap.runId,
        nodeId: nodeSpec.nodeId,
        operationId: makeStableOpId('blk'),
        attemptIntent: nv.currentOpenAttemptId
          ? { mode: 'continue', attemptId: nv.currentOpenAttemptId }
          : { mode: 'start_new', expectedAttemptCount: nv.attemptCount },
        entries: nodeSpec.slots.map((slot) => ({
          slotId: slot.slotId,
          payload: { kind: 'explicit_blank' as const },
        })),
      });
      if (!res.ok) {
        snap.submission.setErrorMsg(res.error.message);
        return false;
      }
      latestView = res.value.view;
      snap.projection.acceptServerProjection(res.value.view);
      snap.onCommandComplete?.();
    }
    await snap.telemetry.flushBeforeAttemptSubmit?.();
    return true;
  }, []);

  const sealBlankNodesAndSubmit = useCallback(async (): Promise<boolean> => {
    if (!(await flushUnsubmittedDrafts())) return false;
    if (!(await sealBlankNodesOnly())) return false;
    const snap = snapshotRef.current;
    if (!onSubmitAttemptRef.current) return true;
    try {
      await onSubmitAttemptRef.current();
      return true;
    } catch (err) {
      snap.submission.setErrorMsg(
        err instanceof Error ? err.message : UI_COPY.attemptGuards.submitFailureFallback,
      );
      return false;
    }
  }, [flushUnsubmittedDrafts, sealBlankNodesOnly]);

  const { dirtyNodeIds, hasUnsubmittedDraftChanges, canSatisfyAllRequiredOnFlush } = useMemo(() => {
    if (params.readOnly || !params.draftReady || !params.projection.view) {
      return {
        dirtyNodeIds: new Set<string>(),
        hasUnsubmittedDraftChanges: false,
        canSatisfyAllRequiredOnFlush: false,
      };
    }
    const latestDraftSnap: AnswerCardDraftSnapshot = {
      scalarDrafts: params.drafts.latestScalarDraftsRef?.current ?? params.drafts.scalarDrafts,
      inkDrafts: params.drafts.latestInkDraftsRef?.current ?? params.drafts.inkDrafts,
      frozenInk: params.drafts.latestFrozenInkRef?.current ?? params.drafts.frozenInk,
      dirtyInkKeys: params.drafts.dirtyInkKeysRef.current,
    };
    const dirtyNodes = collectNodesNeedingSubmissionFlush(
      params.spec,
      params.projection.view,
      params.publicItems,
      latestDraftSnap,
    );
    const ids = new Set<string>(dirtyNodes.map((n) => n.nodeId));
    const deliveredScalars = extractScalarDraftsFromView(params.projection.view);
    const canSatisfy =
      params.spec.nodes.length > 0 &&
      params.spec.nodes.every((n) => {
        const nv = params.projection.view?.nodes?.[n.nodeId];
        return ids.has(n.nodeId)
          ? nodeHasEffectiveAnswer(n, nv, deliveredScalars, params.publicItems, latestDraftSnap)
          : countNodeDeliveries(nv) > 0 &&
              nodeHasEffectiveAnswer(n, nv, deliveredScalars, params.publicItems, latestDraftSnap);
      });
    return {
      dirtyNodeIds: ids,
      hasUnsubmittedDraftChanges: dirtyNodes.length > 0,
      canSatisfyAllRequiredOnFlush: canSatisfy,
    };
  }, [
    params.draftReady,
    params.drafts.dirtyInkKeys,
    params.drafts.frozenInk,
    params.drafts.inkDrafts,
    params.drafts.scalarDrafts,
    params.projection.view,
    params.publicItems,
    params.readOnly,
    params.spec,
  ]);

  useLayoutEffect(() => {
    if (params.readOnly) {
      onDraftBridgeChangeRef.current?.(null);
      return;
    }
    onDraftBridgeChangeRef.current?.({
      runId: params.runId,
      hasUnsubmittedDraftChanges,
      canSatisfyAllRequiredOnFlush,
      drainVaultWrites: async () => {
        await snapshotRef.current.drafts.drainVaultWrites?.();
      },
      flushAllDrafts: flushUnsubmittedDrafts,
      flushUnsubmittedDrafts,
      inspectPostFlushState,
      sealBlankNodes: sealBlankNodesOnly,
    });
  }, [
    canSatisfyAllRequiredOnFlush,
    flushUnsubmittedDrafts,
    hasUnsubmittedDraftChanges,
    inspectPostFlushState,
    params.readOnly,
    params.runId,
    sealBlankNodesOnly,
  ]);
  useLayoutEffect(() => () => {
    onDraftBridgeChangeRef.current?.(null);
  }, []);

  usePwaUpdateGuard(async () => {
    if (!params.readOnly && params.localScope) {
      await params.submission.waitForInFlight();
      await params.drafts.prepareForPwaUpdate();
    }
  }, params.localScope ?? params.runId);

  return {
    dirtyNodeIds,
    readDraftSnapshot,
    flushUnsubmittedDrafts,
    inspectPostFlushState,
    sealBlankNodesAndSubmit,
  };
}
