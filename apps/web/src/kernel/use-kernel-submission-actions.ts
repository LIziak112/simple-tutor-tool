/**
 * Submission, amendment, lesson explicit-blank answer reveal (`D-D2`), hint, ordering self-review,
 * 4-layer pre-submit sync verification with structured modal confirmation (`A-M4` / `B-D4` / `D-D5`),
 * settled `readOnly` vault pruning (`B-D10`), and HostProjectionGate projection updates.
 */
import type {
  ArtifactRef, KernelCommand, NamespaceId, NodeId, OperationId,
  PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId, VerdictTarget,
} from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import {
  parseFrozenKernelInkDraft,
  parseKernelInkDraftString,
  studentAnswerSchema,
} from '@tutor/contract';
import { type MutableRefObject, useCallback, useEffect, useRef, useState } from 'react';
import { UI_COPY } from '@/lib/copy';
import { HostProjectionGate, makeHostProjectionContext } from './host-projection-gate.js';
import { type KernelInkDoc, serializeKernelInkDoc } from './KernelInkPad.js';
import { flushStoredScratchpad } from './KernelScratchpadPanel.js';
import { extractScalarDraftsFromView, makeStableOpId, unwrapLegacyAnswerValue } from './kernel-attempt-formatters.js';
import {
  clearSubmissionJournal, computeNodeSlotSignature, draftStorageKey, formalInkRef,
  type FrozenSubmissionJournal, hasActiveInkStrokes, invalidateSubmissionJournal,
  type KernelDraftJournalController, persistSubmissionJournal, type PreparedSubmissionJournal,
  readSubmissionJournalSafely, type SubmissionJournal,
} from './kernel-draft-journal.js';
import {
  collectSingleNodeUnsyncedIssues,
  flushNodeAnnotationEvidence,
  kernelEvidenceSyncLedger,
  OFFLINE_SUBMIT_GUARD_MSG,
  promptNodeUnsyncedConfirmModal,
  pruneSettledRunVaultEntries,
} from './kernel-evidence-sync-ledger.js';
import { fixedOrderingScalar } from './OrderingSlotInput.js';
import type { KernelAttemptTelemetryController } from './use-kernel-attempt-telemetry.js';

type SubmitCommand = Extract<KernelCommand, { readonly kind: 'submit_delivery' }> & { readonly companionInk?: ArtifactRef };
type SpecNode = PublicRunSpec['nodes'][number];
type SpecNodeSlot = SpecNode['slots'][number];
type PublicItemMap = ReadonlyMap<string, RunBootstrapData['publicItems'][number]>;

export interface SubmitNodeExecutionOptions {
  readonly allowBlank?: boolean | undefined;
  readonly skipUnsyncedModal?: boolean | undefined;
}

export interface KernelProjectionParams {
  readonly runId: RunId; readonly namespaceId: NamespaceId | undefined;
  readonly principalId: PrincipalId | undefined; readonly authContextEpoch: number | undefined;
  readonly initialView: ProjectedView | undefined;
}
export interface KernelProjectionController {
  readonly view: ProjectedView | null;
  readonly latestViewRef: MutableRefObject<ProjectedView | null>;
  readonly setView: React.Dispatch<React.SetStateAction<ProjectedView | null>>;
  readonly acceptServerProjection: (nextView: ProjectedView) => boolean;
}

export function useKernelProjectionState(p: KernelProjectionParams): KernelProjectionController {
  const initial = p.initialView?.runId === p.runId ? p.initialView : null;
  const [view, setViewState] = useState<ProjectedView | null>(() => initial);
  const latestViewRef = useRef<ProjectedView | null>(initial);
  const projectionGateRef = useRef<HostProjectionGate>(new HostProjectionGate());

  const setView: React.Dispatch<React.SetStateAction<ProjectedView | null>> = (action) => {
    setViewState((prev) => {
      const next = typeof action === 'function' ? action(prev) : action;
      latestViewRef.current = next;
      return next;
    });
  };

  const acceptServerProjection = (nextView: ProjectedView): boolean => {
    const decision = projectionGateRef.current.acceptServerProjection({
      contextKey: makeHostProjectionContext({
        runId: nextView.runId,
        ...(p.namespaceId !== undefined ? { namespaceId: p.namespaceId } : {}),
        ...(p.principalId !== undefined ? { principalId: p.principalId } : {}),
      }),
      view: nextView,
      ...(p.authContextEpoch !== undefined ? { fallbackAuthEpoch: p.authContextEpoch } : {}),
    });
    if (!decision.accepted) return false;
    latestViewRef.current = nextView;
    setViewState(nextView);
    return true;
  };
  return { view, latestViewRef, setView, acceptServerProjection };
}

function hasEffectiveScalarAnswerText(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = studentAnswerSchema.safeParse(JSON.parse(trimmed));
      if (parsed.success) {
        switch (parsed.data.kind) {
          case 'fill': return parsed.data.values.some((v) => v.trim().length > 0);
          case 'matching': return Object.keys(parsed.data.pairs).length > 0;
          case 'ordering': return parsed.data.sequence.length > 0;
          case 'multi': return parsed.data.indexes.length > 0;
          case 'final': return parsed.data.finalAnswer.trim().length > 0;
          case 'response': return parsed.data.body.trim().length > 0;
          case 'choice':
          case 'judge': return true;
        }
      }
    } catch {
      // Non-JSON scalar answers fall back to non-empty trimmed check
    }
  }
  return true;
}

function isOperationDelivered(nodeView: ProjectedNodeView, opId: OperationId): boolean {
  return Boolean(nodeView.attempts?.some((a) => a.deliveries.some((d) => d.operationId === opId)));
}
function isSlotAlreadyDelivered(openAttempt: NonNullable<ProjectedNodeView['attempts']>[number] | undefined, amendedSlots: ProjectedNodeView['activeAmendTargetsBySlot'] | undefined, slotId: SlotId): boolean {
  if (!openAttempt || amendedSlots?.[slotId]) return false;
  return openAttempt.deliveries.some((d) => d.entries.some((e) => e.slotId === slotId));
}
function resolveSlotCloudOrLocalInk(key: string, drafts: KernelDraftJournalController) {
  const cloudInk = drafts.cloudDrafts.valueAt(`ink:${key}`);
  if (cloudInk === undefined) {
    return {
      ref: drafts.latestFrozenInkRef?.current[key] ?? drafts.frozenInk[key],
      doc: drafts.latestInkDraftsRef?.current[key] ?? drafts.inkDrafts[key],
    };
  }
  const saved = parseFrozenKernelInkDraft(cloudInk);
  return { ref: saved ? formalInkRef.parse(saved) : undefined, doc: parseKernelInkDraftString(cloudInk) };
}
function resolveSlotInkEntry(slot: SpecNodeSlot, key: string, drafts: KernelDraftJournalController): Extract<PreparedSubmissionJournal['entries'][number], { kind: 'ink' | 'artifact_ref' }> | null {
  if (!slot.acceptKinds.includes('artifact_ref')) return null;
  const { ref, doc } = resolveSlotCloudOrLocalInk(key, drafts);
  if (ref && slot.artifactDriverId === ref.driverId) return { kind: 'artifact_ref', slotId: slot.slotId, ref };
  if (slot.artifactDriverId === 'ownclass.ink' && doc && hasActiveInkStrokes(doc)) return { kind: 'ink', slotId: slot.slotId, value: doc };
  return null;
}
function resolveSlotScalarEntry(slot: SpecNodeSlot, key: string, publicItems: PublicItemMap, drafts: KernelDraftJournalController): Extract<PreparedSubmissionJournal['entries'][number], { kind: 'scalar' }> | null {
  if (!slot.acceptKinds.includes('scalar')) return null;
  const item = slot.itemRef ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : undefined;
  const fixed = fixedOrderingScalar(item);
  if (fixed !== undefined) return { kind: 'scalar', slotId: slot.slotId, value: fixed };
  const cloudScalar = drafts.cloudDrafts.valueAt(`scalar:${key}`);
  const localScalar = drafts.latestScalarDraftsRef?.current[key] ?? drafts.scalarDrafts[key] ?? '';
  const value = cloudScalar === undefined ? localScalar : unwrapLegacyAnswerValue(cloudScalar);
  if (!hasEffectiveScalarAnswerText(value)) return null;
  return { kind: 'scalar', slotId: slot.slotId, value };
}

function collectPreparedNodeEntries(nodeSpec: SpecNode, openAttempt: NonNullable<ProjectedNodeView['attempts']>[number] | undefined, amendedSlots: ProjectedNodeView['activeAmendTargetsBySlot'] | undefined, publicItems: PublicItemMap, drafts: KernelDraftJournalController): { readonly entries: PreparedSubmissionJournal['entries']; readonly companionInk?: PreparedSubmissionJournal['companionInk'] } {
  const entries: PreparedSubmissionJournal['entries'] = [];
  let companionInk: PreparedSubmissionJournal['companionInk'];
  for (const slot of nodeSpec.slots) {
    if (isSlotAlreadyDelivered(openAttempt, amendedSlots, slot.slotId)) continue;
    const key = `${nodeSpec.nodeId}:${slot.slotId}`;
    const inkEntry = resolveSlotInkEntry(slot, key, drafts);
    const scalarEntry = resolveSlotScalarEntry(slot, key, publicItems, drafts);
    if (inkEntry && scalarEntry && scalarEntry.value.trim().length > 0 && companionInk === undefined) {
      entries.push(scalarEntry);
      companionInk = inkEntry.kind === 'artifact_ref' ? { kind: 'artifact_ref', ref: inkEntry.ref } : { kind: 'ink', value: inkEntry.value };
      continue;
    }
    const entry = inkEntry ?? scalarEntry;
    if (entry) entries.push(entry);
  }
  return { entries, ...(companionInk ? { companionInk } : {}) };
}

function buildPreparedJournal(nodeSpec: SpecNode, nodeView: ProjectedNodeView, canAmend: boolean, publicItems: PublicItemMap, drafts: KernelDraftJournalController, telemetry: KernelAttemptTelemetryController | undefined): PreparedSubmissionJournal | null {
  if (drafts.failedDraftWrites.current.size) throw new Error('请先重试保存本机草稿。');
  const openAttemptId = nodeView.currentOpenAttemptId;
  const openAttempt = nodeView.attempts?.find((a) => a.attemptId === openAttemptId);
  const amendedSlots = canAmend && openAttemptId ? nodeView.activeAmendTargetsBySlot : undefined;
  const { entries, companionInk } = collectPreparedNodeEntries(nodeSpec, openAttempt, amendedSlots, publicItems, drafts);
  if (!entries.length) return null;
  const clientElapsedMs = telemetry ? Math.max(0, Math.round(telemetry.snapshotNodeElapsedMs(nodeSpec.nodeId))) : undefined;
  return {
    state: 'prepared', operationId: makeStableOpId(amendedSlots ? 'amd' : 'sub'), amendments: amendedSlots,
    specSlotSignature: computeNodeSlotSignature(nodeSpec),
    attemptIntent: openAttemptId ? { mode: 'continue', attemptId: openAttemptId } : { mode: 'start_new', expectedAttemptCount: nodeView.attemptCount },
    entries, ...(companionInk ? { companionInk } : {}),
    ...(clientElapsedMs !== undefined ? { clientElapsedMs } : {}),
  };
}

function buildLessonBlankSubmitCommand(
  runId: RunId, nodeSpec: SpecNode, nodeView: ProjectedNodeView, canAmend: boolean,
  telemetry: KernelAttemptTelemetryController | undefined,
): SubmitCommand {
  const openAttemptId = nodeView.currentOpenAttemptId;
  const openAttempt = nodeView.attempts?.find((a) => a.attemptId === openAttemptId);
  const amendedSlots = canAmend && openAttemptId ? nodeView.activeAmendTargetsBySlot : undefined;
  const pendingSlots = nodeSpec.slots.filter((slot) => !isSlotAlreadyDelivered(openAttempt, amendedSlots, slot.slotId));
  const slotsToSeal = pendingSlots.length > 0 ? pendingSlots : nodeSpec.slots;
  const clientElapsedMs = telemetry ? Math.max(0, Math.round(telemetry.snapshotNodeElapsedMs(nodeSpec.nodeId))) : undefined;
  return {
    kind: 'submit_delivery', runId, nodeId: nodeSpec.nodeId, operationId: makeStableOpId('blk'),
    attemptIntent: openAttemptId ? { mode: 'continue', attemptId: openAttemptId } : { mode: 'start_new', expectedAttemptCount: nodeView.attemptCount },
    entries: slotsToSeal.map((slot) => {
      const prior = amendedSlots?.[slot.slotId];
      return { slotId: slot.slotId, payload: { kind: 'explicit_blank' as const }, ...(prior ? { amendsDeliveryId: prior } : {}) };
    }),
    ...(clientElapsedMs !== undefined ? { clientElapsedMs } : {}),
  };
}

interface SubmissionExecContext {
  readonly runId: RunId; readonly nodeId: NodeId; readonly localScope: string; readonly journalKey: string;
  readonly client: OwnClassKernelClient; readonly mounted: MutableRefObject<boolean>;
  readonly getView: () => ProjectedView | null;
  readonly getDrafts: () => KernelDraftJournalController;
  readonly acceptServerProjection: (nextView: ProjectedView) => boolean;
  readonly onCommandComplete: (() => void) | undefined; readonly setErrorMsg: (msg: string | null) => void;
  readonly scratchFlushers: MutableRefObject<Map<string, () => Promise<boolean>>>;
  readonly telemetry?: KernelAttemptTelemetryController | undefined;
  readonly allowBlank: boolean;
  readonly skipUnsyncedModal: boolean;
}

function shouldDiscardJournalOnPermanentError(error: { readonly code: string; readonly retryable: boolean }): boolean {
  return !error.retryable && error.code !== 'CAPABILITY_UNAVAILABLE' && error.code !== 'UNAUTHORIZED';
}

async function freezeLocalInkDoc(ctx: SubmissionExecContext, journalOpId: OperationId, doc: KernelInkDoc): Promise<ArtifactRef | null> {
  const rawContent = serializeKernelInkDoc(doc);
  if (!rawContent) throw new Error('待提交的手写稿为空。');
  const frozen = await ctx.client.freezeArtifact({ driverKey: 'ownclass.ink@1.0.0', rawContent, runId: ctx.runId, nodeId: ctx.nodeId });
  if (!ctx.mounted.current) return null;
  if (!frozen.ok) {
    if (shouldDiscardJournalOnPermanentError(frozen.error)) {
      invalidateSubmissionJournal(ctx.journalKey, `freeze_${frozen.error.code}`, journalOpId);
    }
    throw new Error(frozen.error.message);
  }
  return frozen.value;
}

async function freezePreparedEntry(ctx: SubmissionExecContext, journalOpId: OperationId, entry: PreparedSubmissionJournal['entries'][number]): Promise<FrozenSubmissionJournal['entries'][number] | null> {
  if (entry.kind === 'scalar') return { slotId: entry.slotId, payload: { kind: 'scalar', value: entry.value } };
  if (entry.kind === 'artifact_ref') return { slotId: entry.slotId, payload: { kind: 'artifact_ref', ref: entry.ref } };
  const ref = await freezeLocalInkDoc(ctx, journalOpId, entry.value);
  return ref ? { slotId: entry.slotId, payload: { kind: 'artifact_ref', ref } } : null;
}

async function freezeJournalEntries(ctx: SubmissionExecContext, journal: PreparedSubmissionJournal): Promise<FrozenSubmissionJournal | null> {
  const entries: FrozenSubmissionJournal['entries'] = [];
  for (const entry of journal.entries) {
    const frozenEntry = await freezePreparedEntry(ctx, journal.operationId, entry);
    if (!frozenEntry) return null;
    entries.push(frozenEntry);
  }
  let companionInk: ArtifactRef | undefined;
  if (journal.companionInk) {
    if (journal.companionInk.kind === 'artifact_ref') companionInk = journal.companionInk.ref;
    else {
      const frozenCompanion = await freezeLocalInkDoc(ctx, journal.operationId, journal.companionInk.value);
      if (!frozenCompanion) return null;
      companionInk = frozenCompanion;
    }
  }
  return {
    state: 'frozen', operationId: journal.operationId, attemptIntent: journal.attemptIntent, amendments: journal.amendments,
    ...(journal.specSlotSignature !== undefined ? { specSlotSignature: journal.specSlotSignature } : {}),
    entries, ...(companionInk ? { companionInk } : {}),
    ...(journal.clientElapsedMs !== undefined ? { clientElapsedMs: journal.clientElapsedMs } : {}),
  };
}

function buildSubmitCommand(runId: RunId, nodeId: NodeId, journal: FrozenSubmissionJournal): SubmitCommand {
  const amended = journal.amendments;
  return {
    kind: 'submit_delivery', runId, nodeId, operationId: journal.operationId, attemptIntent: journal.attemptIntent,
    entries: journal.entries.map((entry) => {
      const prior = amended?.[entry.slotId];
      return prior ? { ...entry, amendsDeliveryId: prior } : entry;
    }),
    ...(journal.companionInk ? { companionInk: journal.companionInk } : {}),
    ...(journal.clientElapsedMs !== undefined ? { clientElapsedMs: journal.clientElapsedMs } : {}),
  };
}

function isAttemptIntentStale(latestNode: ProjectedNodeView, intent: SubmitCommand['attemptIntent']): boolean {
  if (intent.mode === 'start_new') return latestNode.attemptCount > intent.expectedAttemptCount;
  return Boolean(latestNode.attempts && !latestNode.attempts.some((a) => a.attemptId === intent.attemptId));
}

function validateJournalAgainstCurrentSpec(
  journal: SubmissionJournal, nodeSpec: SpecNode, nodeView: ProjectedNodeView,
): { readonly valid: true } | { readonly valid: false; readonly reason: 'slot_snapshot_changed' | 'stale_attempt_intent' } {
  const currentSig = computeNodeSlotSignature(nodeSpec);
  if (journal.specSlotSignature !== undefined && journal.specSlotSignature !== currentSig) {
    return { valid: false, reason: 'slot_snapshot_changed' };
  }
  const slotById = new Map(nodeSpec.slots.map((s) => [s.slotId, s] as const));
  if (journal.state === 'prepared') {
    for (const entry of journal.entries) {
      const slot = slotById.get(entry.slotId);
      if (!slot) return { valid: false, reason: 'slot_snapshot_changed' };
      if (entry.kind === 'scalar' && !slot.acceptKinds.includes('scalar')) return { valid: false, reason: 'slot_snapshot_changed' };
      if (
        (entry.kind === 'ink' || entry.kind === 'artifact_ref') &&
        (!slot.acceptKinds.includes('artifact_ref') ||
          (entry.kind === 'artifact_ref' && slot.artifactDriverId !== entry.ref.driverId) ||
          (entry.kind === 'ink' && slot.artifactDriverId !== 'ownclass.ink'))
      ) {
        return { valid: false, reason: 'slot_snapshot_changed' };
      }
    }
  } else {
    for (const entry of journal.entries) {
      const slot = slotById.get(entry.slotId);
      if (!slot) return { valid: false, reason: 'slot_snapshot_changed' };
      if (entry.payload.kind === 'scalar' && !slot.acceptKinds.includes('scalar')) return { valid: false, reason: 'slot_snapshot_changed' };
      if (
        entry.payload.kind === 'artifact_ref' &&
        (!slot.acceptKinds.includes('artifact_ref') || slot.artifactDriverId !== entry.payload.ref.driverId)
      ) {
        return { valid: false, reason: 'slot_snapshot_changed' };
      }
    }
  }
  if (journal.amendments) {
    for (const amendedSlotId of Object.keys(journal.amendments)) {
      if (!slotById.has(amendedSlotId as SlotId)) return { valid: false, reason: 'slot_snapshot_changed' };
    }
  }
  if (isAttemptIntentStale(nodeView, journal.attemptIntent)) return { valid: false, reason: 'stale_attempt_intent' };
  return { valid: true };
}

async function handleSubmitConflict(ctx: SubmissionExecContext, command: SubmitCommand): Promise<{ readonly handled: boolean; readonly succeeded: boolean }> {
  const latest = await ctx.client.getView(ctx.runId);
  if (!ctx.mounted.current || !latest.ok) return { handled: !ctx.mounted.current, succeeded: false };
  ctx.acceptServerProjection(latest.value);
  const latestNode = latest.value.nodes?.[ctx.nodeId];
  if (!latestNode) return { handled: false, succeeded: false };
  if (isOperationDelivered(latestNode, command.operationId)) {
    clearSubmissionJournal(ctx.journalKey, command.operationId);
    ctx.getDrafts().clearNodeDirtyInk(ctx.nodeId);
    ctx.onCommandComplete?.();
    return { handled: true, succeeded: true };
  }
  if (!isAttemptIntentStale(latestNode, command.attemptIntent)) return { handled: false, succeeded: false };
  invalidateSubmissionJournal(ctx.journalKey, 'concurrency_stale_attempt_intent', command.operationId);
  ctx.setErrorMsg('检测到其他窗口已更新作答，请确认当前答案后重新提交。');
  return { handled: true, succeeded: false };
}

async function reconcileSubmitJournal(ctx: SubmissionExecContext, command: SubmitCommand, res: Awaited<ReturnType<OwnClassKernelClient['executeCommand']>>): Promise<{ readonly handled: boolean; readonly succeeded: boolean }> {
  if (!res.ok && res.error.code === 'CONCURRENCY_CONFLICT') return handleSubmitConflict(ctx, command);
  if (res.ok) clearSubmissionJournal(ctx.journalKey, command.operationId);
  else if (shouldDiscardJournalOnPermanentError(res.error)) {
    invalidateSubmissionJournal(ctx.journalKey, `permanent_${res.error.code}`, command.operationId);
  }
  return { handled: false, succeeded: false };
}

async function finalizeSubmitCommand(ctx: SubmissionExecContext, command: SubmitCommand, res: Awaited<ReturnType<OwnClassKernelClient['executeCommand']>>): Promise<boolean> {
  const conflict = await reconcileSubmitJournal(ctx, command, res);
  if (conflict.handled) return conflict.succeeded;
  if (!ctx.mounted.current) return false;
  if (res.ok) {
    ctx.getDrafts().clearNodeDirtyInk(ctx.nodeId);
    let projectedView = res.value.view;
    if (
      ctx.allowBlank &&
      projectedView.nodes?.[ctx.nodeId]?.allowedCommands.includes('request_reveal') &&
      projectedView.nodes?.[ctx.nodeId]?.feedback?.assets?.['answer'] === undefined
    ) {
      const revRes = await ctx.client.executeCommand(ctx.runId, {
        kind: 'record_observation', runId: ctx.runId, nodeId: ctx.nodeId,
        operationId: makeStableOpId('rev'), observationType: 'reveal',
        meta: { source: 'lesson_show_answer' },
      });
      if (revRes.ok) projectedView = revRes.value.view;
    }
    ctx.acceptServerProjection(projectedView);
    ctx.onCommandComplete?.();
    return true;
  }
  ctx.setErrorMsg(res.error.message);
  if (res.error.code !== 'STATE_NOT_ALLOWED') return false;
  const latest = await ctx.client.getView(ctx.runId);
  if (ctx.mounted.current && latest.ok) ctx.acceptServerProjection(latest.value);
  return false;
}

async function verifyDraftAndScratchSync(ctx: SubmissionExecContext, hasJournal: boolean, deadlinePassed: boolean): Promise<boolean> {
  let cloudFlushUnsettled = false;
  if (!hasJournal) {
    const sync = await ctx.getDrafts().cloudDrafts.flush(ctx.nodeId);
    if (sync.conflicted) throw new Error('请先选择本机或云端作答草稿。');
    if (deadlinePassed && sync.unsettled) throw new Error('只能补交已在截止前同步到云端的作答。');
    cloudFlushUnsettled = sync.unsettled;
  }
  const flushScratch = ctx.scratchFlushers.current.get(ctx.nodeId);
  const scratchConfirmed = await (flushScratch ? flushScratch() : flushStoredScratchpad(ctx.runId, ctx.nodeId, ctx.localScope));
  const annConfirmed = await flushNodeAnnotationEvidence(ctx.client, ctx.runId, ctx.nodeId, ctx.localScope);
  if (!ctx.mounted.current) return false;

  const unsyncedIssues = collectSingleNodeUnsyncedIssues({
    runId: ctx.runId, nodeId: ctx.nodeId, localScope: ctx.localScope,
    getView: ctx.getView, getDrafts: ctx.getDrafts,
    hasJournal, cloudFlushUnsettled, scratchConfirmed, annConfirmed,
  });
  if (unsyncedIssues.length === 0 || ctx.skipUnsyncedModal) return true;
  return promptNodeUnsyncedConfirmModal({
    runId: ctx.runId, nodeId: ctx.nodeId, localScope: ctx.localScope,
    mounted: ctx.mounted, getView: ctx.getView, getDrafts: ctx.getDrafts,
    hasJournal, initialIssues: unsyncedIssues,
  });
}

async function prepareAndFreezeJournal(ctx: SubmissionExecContext, existing: SubmissionJournal | undefined, nodeSpec: SpecNode, nodeView: ProjectedNodeView, canAmend: boolean, publicItems: PublicItemMap): Promise<FrozenSubmissionJournal | 'BLANK_LESSON_NODE' | null> {
  const drafts = ctx.getDrafts();
  let journal = existing;
  if (!journal) {
    if (!ctx.mounted.current) return null;
    const prepared = buildPreparedJournal(nodeSpec, nodeView, canAmend, publicItems, drafts, ctx.telemetry);
    if (!prepared) {
      if (ctx.allowBlank) return 'BLANK_LESSON_NODE';
      throw new Error('请先填写答案或完成手写作答后再提交。');
    }
    journal = prepared;
    await persistSubmissionJournal(ctx.journalKey, journal);
  }
  if (journal.state === 'prepared') {
    const frozen = await freezeJournalEntries(ctx, journal);
    if (!frozen) return null;
    journal = frozen;
    drafts.frozenInMemory.current.set(ctx.nodeId, journal);
  }
  if (drafts.frozenInMemory.current.has(ctx.nodeId)) {
    await persistSubmissionJournal(ctx.journalKey, journal);
    drafts.frozenInMemory.current.delete(ctx.nodeId);
  }
  return journal;
}

async function runNodeSubmissionFlow(ctx: SubmissionExecContext, nodeSpec: SpecNode, nodeView: ProjectedNodeView, deadlinePassed: boolean, canAmend: boolean, publicItems: PublicItemMap): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error(OFFLINE_SUBMIT_GUARD_MSG);
  }
  const drafts = ctx.getDrafts();
  await drafts.drainVaultWrites?.();
  const existing = drafts.frozenInMemory.current.get(ctx.nodeId) ?? readSubmissionJournalSafely(ctx.journalKey);
  if (existing && isOperationDelivered(nodeView, existing.operationId)) {
    clearSubmissionJournal(ctx.journalKey, existing.operationId);
    drafts.frozenInMemory.current.delete(ctx.nodeId);
    drafts.clearNodeDirtyInk(ctx.nodeId);
    ctx.onCommandComplete?.();
    return true;
  }
  if (existing) {
    const compatibility = validateJournalAgainstCurrentSpec(existing, nodeSpec, nodeView);
    if (!compatibility.valid) {
      invalidateSubmissionJournal(ctx.journalKey, compatibility.reason, existing.operationId);
      drafts.frozenInMemory.current.delete(ctx.nodeId);
      ctx.setErrorMsg(
        compatibility.reason === 'stale_attempt_intent'
          ? '检测到其他窗口已更新作答，请确认当前答案后重新提交。'
          : UI_COPY.attemptGuards.questionUpdatedInvalidatedError,
      );
      return false;
    }
  }
  if (!existing && !ctx.allowBlank) {
    const precheck = buildPreparedJournal(nodeSpec, nodeView, canAmend, publicItems, drafts, ctx.telemetry);
    if (!precheck) throw new Error('请先填写答案或完成手写作答后再提交。');
  }
  if (!(await verifyDraftAndScratchSync(ctx, Boolean(existing), deadlinePassed))) return false;
  if (!existing) await ctx.telemetry?.flushBeforeNodeSubmit(ctx.nodeId);
  const frozen = await prepareAndFreezeJournal(ctx, existing, nodeSpec, nodeView, canAmend, publicItems);
  if (!frozen) return false;
  const command =
    frozen === 'BLANK_LESSON_NODE'
      ? buildLessonBlankSubmitCommand(ctx.runId, nodeSpec, nodeView, canAmend, ctx.telemetry)
      : buildSubmitCommand(ctx.runId, ctx.nodeId, frozen);
  return finalizeSubmitCommand(ctx, command, await ctx.client.executeCommand(ctx.runId, command));
}

function resolveSubmittableNode(readOnly: boolean, view: ProjectedView | null, nodeId: NodeId, receipt: string) {
  if (readOnly || !view || receipt === 'loading' || receipt === 'read_error') return null;
  const nodeView = view.nodes?.[nodeId];
  if (!nodeView) return null;
  const canAmend = nodeView.allowedCommands.includes('amend_delivery');
  return nodeView.allowedCommands.includes('submit_delivery') || canAmend ? { view, nodeView, canAmend } : null;
}

async function executeOrderingReviewFlow(runId: RunId, target: Extract<VerdictTarget, { scope: 'slot' }>, revision: number, outcome: 'correct' | 'incorrect', attemptKey: string, pendingOpIds: MutableRefObject<Map<string, OperationId>>, client: OwnClassKernelClient, mounted: MutableRefObject<boolean>, projection: KernelProjectionController, onCommandComplete: (() => void) | undefined, setReviewUpdate: (v: unknown) => void, setErrorMsg: (m: string | null) => void): Promise<void> {
  const opId = pendingOpIds.current.get(attemptKey) ?? makeStableOpId('self');
  pendingOpIds.current.set(attemptKey, opId);
  const result = await client.executeCommand(runId, { kind: 'record_verdict', action: 'assert', runId, operationId: opId, lane: 'self', target, expectedRevision: revision, outcome });
  if (result.ok) { pendingOpIds.current.delete(attemptKey); if (mounted.current && projection.acceptServerProjection(result.value.view)) onCommandComplete?.(); }
  const refreshed = await client.getBootstrap(runId);
  if (!mounted.current) return;
  if (refreshed.ok) setReviewUpdate(refreshed.value.historicalReview);
  if (!result.ok || !refreshed.ok) setErrorMsg('自评回执读取失败，请重试。');
}

async function executeHintRequestFlow(capturedRunId: RunId, nodeId: NodeId, lockKey: string, pendingOpIds: MutableRefObject<Map<string, OperationId>>, activeRunIdRef: MutableRefObject<RunId>, client: OwnClassKernelClient, projection: KernelProjectionController, onCommandComplete: (() => void) | undefined, setErrorMsg: (m: string | null) => void): Promise<void> {
  const opId = pendingOpIds.current.get(lockKey) ?? makeStableOpId('hint');
  pendingOpIds.current.set(lockKey, opId);
  const res = await client.executeCommand(capturedRunId, { kind: 'record_observation', operationId: opId, runId: capturedRunId, nodeId, observationType: 'hint', meta: { source: 'student_workspace' } });
  if (activeRunIdRef.current !== capturedRunId) return;
  if (!res.ok) { setErrorMsg(res.error.message); return; }
  pendingOpIds.current.delete(lockKey);
  if (projection.acceptServerProjection(res.value.view)) onCommandComplete?.();
}

function applyFetchedRunView(res: Awaited<ReturnType<OwnClassKernelClient['getView']>>, projection: KernelProjectionController, setScalarDrafts: KernelDraftJournalController['setScalarDrafts'], setErrorMsg: (m: string | null) => void): void {
  if (!res.ok) { setErrorMsg(res.error.message); return; }
  if (!projection.acceptServerProjection(res.value)) return;
  const hydrated = extractScalarDraftsFromView(res.value);
  setScalarDrafts((prev) => ({ ...hydrated, ...prev }));
}

async function fetchInitialViewEffect(runId: RunId, signal: AbortSignal, activeRunIdRef: MutableRefObject<RunId>, client: OwnClassKernelClient, projection: KernelProjectionController, setScalarDrafts: KernelDraftJournalController['setScalarDrafts'], setErrorMsg: (m: string | null) => void): Promise<void> {
  try {
    const res = await client.getView(runId, signal);
    if (!signal.aborted && activeRunIdRef.current === runId) applyFetchedRunView(res, projection, setScalarDrafts, setErrorMsg);
  } catch (err) {
    if (!signal.aborted && activeRunIdRef.current === runId) setErrorMsg(err instanceof Error ? err.message : '加载作答工作区失败。');
  }
}

export interface UseKernelSubmissionActionsParams {
  readonly runId: RunId; readonly localScope: string | undefined; readonly readOnly: boolean;
  readonly client: OwnClassKernelClient; readonly publicItems: PublicItemMap; readonly initialView: ProjectedView | undefined;
  readonly projection: KernelProjectionController; readonly drafts: KernelDraftJournalController;
  readonly telemetry?: KernelAttemptTelemetryController | undefined; readonly onCommandComplete: (() => void) | undefined;
  readonly isLesson?: boolean | undefined;
}

function canRecordNodeVerdict(view: ProjectedView | null, nodeId: NodeId): boolean {
  return Boolean(view?.nodes?.[nodeId]?.allowedCommands.includes('record_verdict'));
}

export function useKernelSubmissionActions(p: UseKernelSubmissionActionsParams) {
  const [reviewUpdate, setReviewUpdate] = useState<unknown>();
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const inFlightLocksRef = useRef<Set<string>>(new Set());
  const inFlightWorkRef = useRef<Set<Promise<unknown>>>(new Set());
  const pendingOpIds = useRef<Map<string, OperationId>>(new Map());
  const scratchFlushers = useRef(new Map<string, () => Promise<boolean>>());
  const mounted = useRef(false);
  const activeRunIdRef = useRef<RunId>(p.runId);
  const latestParamsRef = useRef(p);
  latestParamsRef.current = p;

  const addPending = (k: string) => setPendingKeys((prev) => new Set(prev).add(k));
  const removePending = (k: string) => setPendingKeys((prev) => new Set([...prev].filter((v) => v !== k)));
  const trackWork = <T,>(work: Promise<T>): Promise<T> => {
    inFlightWorkRef.current.add(work);
    return work.finally(() => { inFlightWorkRef.current.delete(work); });
  };

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    return kernelEvidenceSyncLedger.registerSession({
      runId: p.runId, localScope: p.localScope, readOnly: p.readOnly, client: p.client,
      getView: () => latestParamsRef.current.projection.latestViewRef.current ?? latestParamsRef.current.projection.view,
      getDrafts: () => latestParamsRef.current.drafts,
      scratchFlushers, setErrorMsg,
    });
  }, [p.client, p.localScope, p.readOnly, p.runId]);

  const currentView = p.projection.latestViewRef.current ?? p.projection.view;
  const isDraftHydrated =
    p.drafts.draftReceipt !== 'loading' && p.drafts.draftReceipt !== 'read_error';
  const hasActiveConflict =
    Object.keys(p.drafts.cloudDrafts.bannerDigestByNode ?? {}).length > 0 ||
    p.drafts.cloudDrafts.rows.some((r) => r.conflict !== undefined);
  useEffect(() => {
    if (!p.readOnly || !isDraftHydrated || hasActiveConflict || !p.localScope || !currentView) return;
    void pruneSettledRunVaultEntries({
      runId: p.runId,
      localScope: p.localScope,
      readOnly: p.readOnly,
      hasActiveConflict,
      view: currentView,
      drafts: p.drafts,
      getScratchpadLiveStatus: (rId, nId) =>
        kernelEvidenceSyncLedger.getScratchpadLiveStatus(rId, nId),
    });
  }, [currentView, hasActiveConflict, isDraftHydrated, p.drafts, p.localScope, p.readOnly, p.runId]);

  useEffect(() => {
    activeRunIdRef.current = p.runId;
    if (p.initialView?.runId === p.runId) { p.projection.acceptServerProjection(p.initialView); return; }
    const ac = new AbortController();
    void fetchInitialViewEffect(p.runId, ac.signal, activeRunIdRef, p.client, p.projection, p.drafts.setScalarDrafts, setErrorMsg);
    return () => ac.abort();
  }, [p.client, p.initialView, p.runId]);

  const waitForInFlight = async () => {
    while (inFlightWorkRef.current.size > 0) {
      await Promise.allSettled([...inFlightWorkRef.current]);
    }
  };

  const saveOrderingReview = useCallback(async (nodeId: NodeId, target: Extract<VerdictTarget, { scope: 'slot' }>, revision: number, outcome: 'correct' | 'incorrect') => {
    const cur = latestParamsRef.current;
    const key = `ordering-self:${nodeId}`;
    if (!canRecordNodeVerdict(cur.projection.latestViewRef.current ?? cur.projection.view, nodeId) || inFlightLocksRef.current.has(key)) return;
    inFlightLocksRef.current.add(key); addPending(key); setErrorMsg(null);
    await trackWork((async () => {
      try { await executeOrderingReviewFlow(cur.runId, target, revision, outcome, [key, target.deliveryId, revision, outcome].join(':'), pendingOpIds, cur.client, mounted, cur.projection, latestParamsRef.current.onCommandComplete, setReviewUpdate, setErrorMsg); }
      catch { if (mounted.current) setErrorMsg('自评回执读取失败，请重试。'); }
      finally { inFlightLocksRef.current.delete(key); if (mounted.current) removePending(key); }
    })());
  }, []);

  const submitOrAmendNodeStrict = useCallback(async (nodeSpec: SpecNode, options?: SubmitNodeExecutionOptions): Promise<boolean> => {
    const cur = latestParamsRef.current;
    const nodeId = nodeSpec.nodeId;
    const lockKey = `submit:${nodeId}`;
    const latestView = cur.projection.latestViewRef.current ?? cur.projection.view;
    const target = resolveSubmittableNode(cur.readOnly, latestView, nodeId, cur.drafts.draftReceipt);
    if (!target || inFlightLocksRef.current.has(lockKey)) return false;
    inFlightLocksRef.current.add(lockKey); addPending(lockKey); setErrorMsg(null);
    return trackWork((async () => {
      try {
        if (!cur.localScope) throw new Error('无法确认本机草稿所属的账号。');
        const ctx: SubmissionExecContext = {
          runId: cur.runId, nodeId, localScope: cur.localScope,
          journalKey: draftStorageKey(cur.localScope, 'submission', nodeId),
          client: cur.client, mounted,
          getView: () => latestParamsRef.current.projection.latestViewRef.current ?? latestParamsRef.current.projection.view,
          getDrafts: () => latestParamsRef.current.drafts,
          acceptServerProjection: cur.projection.acceptServerProjection,
          onCommandComplete: () => latestParamsRef.current.onCommandComplete?.(), setErrorMsg, scratchFlushers, telemetry: cur.telemetry,
          allowBlank: Boolean(options?.allowBlank || cur.isLesson),
          skipUnsyncedModal: Boolean(options?.skipUnsyncedModal || kernelEvidenceSyncLedger.isWholeSubmitBypassActive(cur.runId)),
        };
        return await runNodeSubmissionFlow(ctx, nodeSpec, target.nodeView, target.view.deadlinePassed, target.canAmend, cur.publicItems);
      } catch (err) {
        if (mounted.current) setErrorMsg(err instanceof Error ? err.message : '提交请求异常。');
        return false;
      } finally {
        inFlightLocksRef.current.delete(lockKey);
        if (mounted.current) removePending(lockKey);
      }
    })());
  }, []);

  const handleSubmitOrAmendNode = useCallback(async (nodeSpec: SpecNode, options?: SubmitNodeExecutionOptions) => {
    await submitOrAmendNodeStrict(nodeSpec, options);
  }, [submitOrAmendNodeStrict]);

  const handleRequestHint = useCallback(async (nodeId: NodeId) => {
    const cur = latestParamsRef.current;
    const lockKey = `hint:${nodeId}`;
    if (cur.readOnly || inFlightLocksRef.current.has(lockKey)) return;
    const capturedRunId = cur.runId;
    inFlightLocksRef.current.add(lockKey); addPending(lockKey);
    await trackWork((async () => {
      try { await executeHintRequestFlow(capturedRunId, nodeId, lockKey, pendingOpIds, activeRunIdRef, cur.client, cur.projection, () => latestParamsRef.current.onCommandComplete?.(), setErrorMsg); }
      catch (err) { if (activeRunIdRef.current === capturedRunId) setErrorMsg(err instanceof Error ? err.message : '获取提示异常。'); }
      finally { inFlightLocksRef.current.delete(lockKey); if (activeRunIdRef.current === capturedRunId) removePending(lockKey); }
    })());
  }, []);

  return {
    reviewUpdate, errorMsg, setErrorMsg, pendingKeys, scratchFlushers,
    waitForInFlight, saveOrderingReview, submitOrAmendNodeStrict, handleSubmitOrAmendNode, handleRequestHint,
  };
}
