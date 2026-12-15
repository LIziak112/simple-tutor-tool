/**
 * Cross-layer student evidence sync ledger (`A-M4`, `B-D4`, `D-M4`, `D-D5`, `B-D10` & PR-3).
 *
 * Scans and flushes all 4 student evidence layers across a run in O(1) per node via `NodeEvidenceDigestStore`:
 *   1. Scalar answer drafts (`scalarDrafts` + `useAnswerDrafts` + `inkDraftVault` `scalar` / `submission`)
 *   2. Formal handwritten ink (`inkDrafts` / `frozenInk` + `useAnswerDrafts` `ink:` / `__ink`)
 *   3. Scratchpad notes (`ownclass:scratchpad:v1:...` cached digests + live `KernelScratchpadPanel` flushers)
 *   4. Question annotations & material ink (`ownclass:question-ink:v1:...` cached digests + structured `MaterialInkController` status)
 */
import type { NodeId, ProjectedView, RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import { type MutableRefObject, useCallback, useEffect, useSyncExternalStore } from 'react';
import {
  getAnnotationSyncEntry,
  getNodeActiveAnnotationFlag,
  getNodeMaterialInkIssue,
  resetAnnotationSyncRegistryForTest,
  subscribeAnnotationSyncRegistry,
} from './annotation-sync-registry.js';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';
import { extractScalarDraftsFromView } from './kernel-attempt-formatters.js';
import {
  draftStorageKey, hasActiveInkStrokes, type KernelDraftJournalController, readSubmissionJournalSafely,
} from './kernel-draft-journal.js';
import {
  collectDeliveredInkDigests, flushNodeAnnotationEvidence,
  flushStoredNodeAnnotation, flushStoredScratchpadWithCircuitBreaker, isOperationAlreadyDelivered,
  pruneSettledRunVaultEntries, questionAnnotationDraftKey, resolveNodeQuestionNo,
} from './kernel-evidence-flushers.js';
import { nodeEvidenceDigestStore } from './node-evidence-digest-store.js';
import { type ScratchpadDeniedKind, scratchDraftKey } from './scratchpad-doc-repair.js';
import { resetScratchpadInflightForTest } from './scratchpad-inflight-coordinator.js';

export {
  flushNodeAnnotationEvidence, flushStoredNodeAnnotation, flushStoredScratchpadWithCircuitBreaker,
  pruneSettledRunVaultEntries, questionAnnotationDraftKey, resolveNodeQuestionNo,
};

export const OFFLINE_SUBMIT_GUARD_MSG =
  '当前处于离线状态，无法交卷或提交本题；本机草稿与笔迹已保留，请恢复网络连接后再试。';

type SubmissionProbeState = 'unknown' | 'reachable' | 'unreachable';

class SubmissionConnectivityMonitor {
  private explicitOffline = false;
  private probeState: SubmissionProbeState = 'unknown';
  private inFlightProbe: Promise<boolean> | null = null;
  private probeSeq = 0;
  private readonly listeners = new Set<() => void>();
  private boundWindow = false;

  private ensureWindowListeners(): void {
    if (this.boundWindow || typeof window === 'undefined') return;
    this.boundWindow = true;
    window.addEventListener('offline', () => {
      this.explicitOffline = true;
      this.probeState = 'unreachable';
      this.notify();
    });
    window.addEventListener('online', () => {
      this.explicitOffline = false;
      this.probeState = 'unknown';
      this.notify();
    });
  }

  private notify(): void {
    for (const cb of [...this.listeners]) cb();
  }

  subscribe = (cb: () => void): (() => void) => {
    this.ensureWindowListeners();
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };

  getSyncVerdict(): 'online' | 'offline' | 'needs_probe' {
    this.ensureWindowListeners();
    if (typeof navigator === 'undefined' || navigator.onLine !== false) return 'online';
    if (this.explicitOffline) return 'offline';
    return 'needs_probe';
  }

  getPassiveOfflineSnapshot = (): boolean => {
    const verdict = this.getSyncVerdict();
    if (verdict === 'online') return false;
    if (verdict === 'offline') return true;
    return this.probeState === 'unreachable';
  };

  probeSameOriginHealth(forceFresh = false): Promise<boolean> {
    if (!forceFresh && this.inFlightProbe) return this.inFlightProbe;
    if (typeof fetch !== 'function') {
      this.probeState = 'unreachable';
      this.notify();
      return Promise.resolve(false);
    }
    const seq = ++this.probeSeq;
    const work = (async () => {
      try {
        const res = await fetch('/api/health', {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
          signal: AbortSignal.timeout(1500),
        });
        const ok = Boolean(res && typeof res.status === 'number' && res.status > 0);
        const next: SubmissionProbeState = this.explicitOffline ? 'unreachable' : ok ? 'reachable' : 'unreachable';
        if (this.probeSeq === seq && this.probeState !== next) {
          this.probeState = next;
          this.notify();
        }
        return next === 'reachable';
      } catch {
        if (this.probeSeq === seq && this.probeState !== 'unreachable') {
          this.probeState = 'unreachable';
          this.notify();
        }
        return false;
      } finally {
        if (this.probeSeq === seq) this.inFlightProbe = null;
      }
    })();
    this.inFlightProbe = work;
    return work;
  }

  resetForTest(): void {
    this.probeSeq += 1;
    this.explicitOffline = false;
    this.probeState = 'unknown';
    this.inFlightProbe = null;
    this.notify();
  }
}

const submissionConnectivity = new SubmissionConnectivityMonitor();

export function checkSubmissionOfflineBeforeAction(): boolean | Promise<boolean> {
  const verdict = submissionConnectivity.getSyncVerdict();
  if (verdict === 'online') return false;
  if (verdict === 'offline') return true;
  return submissionConnectivity.probeSameOriginHealth(true).then((reachable) => !reachable);
}

export function useSubmissionOffline(): boolean {
  const isOffline = useSyncExternalStore(
    submissionConnectivity.subscribe,
    submissionConnectivity.getPassiveOfflineSnapshot,
    () => false,
  );
  useEffect(() => {
    if (submissionConnectivity.getSyncVerdict() === 'needs_probe') {
      void submissionConnectivity.probeSameOriginHealth(false);
    }
  }, []);
  return isOffline;
}

export type EvidenceLayerKind = 'answer' | 'formal_ink' | 'scratchpad' | 'annotation';
export type EvidenceSyncState = 'empty' | 'synced' | 'local_only' | 'pending' | 'failed' | 'conflict' | 'denied';
export type ScratchpadLiveSyncStatus = 'idle' | 'syncing' | 'offline' | 'failed' | 'conflict' | ScratchpadDeniedKind;

export interface EvidenceLayerStatus {
  readonly kind: EvidenceLayerKind;
  readonly state: EvidenceSyncState;
  readonly label: string;
  readonly issueReason?: string | undefined;
}

export interface UnsyncedEvidenceIssue {
  readonly nodeId: string;
  readonly questionNo: number;
  readonly layer: EvidenceLayerKind;
  readonly state: Extract<EvidenceSyncState, 'pending' | 'failed' | 'conflict' | 'denied'>;
  readonly reason: string;
  readonly summaryText: string;
}

export interface QuestionEvidenceRow {
  readonly nodeId: string;
  readonly questionNo: number;
  readonly answer: EvidenceLayerStatus;
  readonly formalInk: EvidenceLayerStatus;
  readonly scratchpad: EvidenceLayerStatus;
  readonly annotation: EvidenceLayerStatus;
  readonly issues: readonly UnsyncedEvidenceIssue[];
}

export interface ScratchpadLiveSyncEntry {
  readonly syncStatus: ScratchpadLiveSyncStatus;
  readonly localSaved: boolean;
  readonly hasPendingMutation: boolean;
  readonly strokeCount: number;
  readonly revision: number;
}

export interface RegisteredRunEvidenceSession {
  readonly runId: RunId;
  readonly localScope: string | undefined;
  readonly readOnly: boolean;
  readonly client: OwnClassKernelClient;
  readonly getView: () => ProjectedView | null;
  readonly getDrafts: () => KernelDraftJournalController;
  readonly scratchFlushers: MutableRefObject<Map<string, () => Promise<boolean>>>;
  readonly setErrorMsg: (msg: string | null) => void;
  selectNode?: ((nodeId: NodeId) => void) | undefined;
}

export interface PendingNodeConfirmRequest {
  readonly requestId: string;
  readonly runId: string;
  readonly triggerNodeId?: string | undefined;
  readonly unansweredQuestionNos: readonly number[];
  readonly flaggedQuestionNos: readonly number[];
  readonly unsyncedIssues: readonly UnsyncedEvidenceIssue[];
  readonly busy: boolean;
  readonly offlineError: string | null;
  readonly onCancel: () => void;
  readonly onRetrySync: () => Promise<void>;
  readonly onConfirmIgnore: () => void;
}

class KernelEvidenceSyncLedger {
  private readonly sessions = new Map<string, RegisteredRunEvidenceSession>();
  private latestRunId: string | null = null;
  private readonly scratchStatusByKey = new Map<string, ScratchpadLiveSyncEntry>();
  private readonly authoritativeSelectRuns = new Set<string>();
  private readonly wholeSubmitBypassRuns = new Set<string>();
  private pendingConfirm: PendingNodeConfirmRequest | null = null;
  private bottomBarMountedCount = 0;
  private version = 0;
  private readonly listeners = new Set<() => void>();

  constructor() {
    inkDraftVault.subscribeExternalChanges(() => this.bump());
    nodeEvidenceDigestStore.onLifecycleBump(() => this.bump());
    subscribeAnnotationSyncRegistry(() => this.bump());
  }

  bump(): void {
    this.version += 1;
    for (const listener of [...this.listeners]) listener();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = (): number => this.version;

  registerSession(session: RegisteredRunEvidenceSession): () => void {
    this.sessions.set(session.runId, session);
    this.latestRunId = session.runId;
    this.bump();
    return () => {
      if (this.sessions.get(session.runId) !== session) return;
      this.sessions.delete(session.runId);
      this.authoritativeSelectRuns.delete(session.runId);
      this.wholeSubmitBypassRuns.delete(session.runId);
      if (this.latestRunId === session.runId) {
        this.latestRunId = [...this.sessions.keys()].at(-1) ?? null;
      }
      if (this.pendingConfirm?.runId === session.runId) {
        const orphan = this.pendingConfirm;
        this.pendingConfirm = null;
        orphan.onCancel();
      }
      this.bump();
    };
  }

  bindSelectNode(runId: string, selectNode: (nodeId: NodeId) => void, authoritative = false): void {
    const cur = this.sessions.get(runId);
    if (!cur) return;
    if (!authoritative && this.authoritativeSelectRuns.has(runId)) return;
    if (authoritative) this.authoritativeSelectRuns.add(runId);
    if (cur.selectNode !== selectNode) cur.selectNode = selectNode;
  }

  getSession(runId?: string | undefined): RegisteredRunEvidenceSession | undefined {
    if (runId && this.sessions.has(runId)) return this.sessions.get(runId);
    return this.latestRunId ? this.sessions.get(this.latestRunId) : undefined;
  }

  setWholeSubmitBypass(active: boolean, runId?: string | undefined): void {
    if (!runId) return;
    if (active) this.wholeSubmitBypassRuns.add(runId);
    else this.wholeSubmitBypassRuns.delete(runId);
  }

  isWholeSubmitBypassActive(runId?: string | undefined): boolean {
    return Boolean(runId && this.wholeSubmitBypassRuns.has(runId));
  }

  setScratchpadLiveStatus(runId: string, nodeId: string, entry: ScratchpadLiveSyncEntry | null): void {
    const k = `${runId}::${nodeId}`;
    if (entry === null) {
      if (!this.scratchStatusByKey.has(k)) return;
      this.scratchStatusByKey.delete(k);
    } else {
      const prev = this.scratchStatusByKey.get(k);
      if (
        prev &&
        prev.syncStatus === entry.syncStatus &&
        prev.localSaved === entry.localSaved &&
        prev.hasPendingMutation === entry.hasPendingMutation &&
        prev.strokeCount === entry.strokeCount &&
        prev.revision === entry.revision
      ) {
        return;
      }
      this.scratchStatusByKey.set(k, entry);
    }
    this.bump();
  }

  getScratchpadLiveStatus(runId: string, nodeId: string): ScratchpadLiveSyncEntry | undefined {
    return this.scratchStatusByKey.get(`${runId}::${nodeId}`);
  }

  registerBottomBarClaim(): () => void {
    this.bottomBarMountedCount += 1;
    this.bump();
    return () => {
      this.bottomBarMountedCount = Math.max(0, this.bottomBarMountedCount - 1);
      this.bump();
    };
  }

  hasBottomBarClaim(): boolean {
    return this.bottomBarMountedCount > 0;
  }

  getPendingConfirm(): PendingNodeConfirmRequest | null {
    return this.pendingConfirm;
  }

  setPendingConfirm(next: PendingNodeConfirmRequest | null): void {
    this.pendingConfirm = next;
    this.bump();
  }

  resetForTest(): void {
    this.sessions.clear();
    this.latestRunId = null;
    this.scratchStatusByKey.clear();
    this.authoritativeSelectRuns.clear();
    this.wholeSubmitBypassRuns.clear();
    this.pendingConfirm = null;
    this.bottomBarMountedCount = 0;
    nodeEvidenceDigestStore.resetForTest();
    resetAnnotationSyncRegistryForTest();
    resetScratchpadInflightForTest();
    submissionConnectivity.resetForTest();
    this.bump();
  }
}

export const kernelEvidenceSyncLedger = new KernelEvidenceSyncLedger();

export function notifyEvidenceLedgerChanged(): void {
  kernelEvidenceSyncLedger.bump();
}

export function useEvidenceLedgerVersion(): number {
  return useSyncExternalStore(
    kernelEvidenceSyncLedger.subscribe,
    kernelEvidenceSyncLedger.getVersion,
    kernelEvidenceSyncLedger.getVersion,
  );
}

export function useClaimBottomBarConfirmPortal(enabled: boolean): void {
  useEffect(() => (enabled ? kernelEvidenceSyncLedger.registerBottomBarClaim() : undefined), [enabled]);
}

function hasPrefixFailedKey(
  prefix: string,
  failedVaultKeys: ReadonlySet<string>,
  drafts: KernelDraftJournalController | undefined,
): boolean {
  for (const fk of failedVaultKeys) if (fk.startsWith(prefix)) return true;
  if (drafts) {
    for (const fk of drafts.failedDraftWrites.current.keys()) if (fk.startsWith(prefix)) return true;
  }
  return false;
}

function hasUnsubmittedNodeScalar(
  nodeId: string,
  deliveredScalars: Readonly<Record<string, string>>,
  drafts: KernelDraftJournalController | undefined,
): boolean {
  const latestScalars = drafts?.latestScalarDraftsRef?.current ?? drafts?.scalarDrafts ?? {};
  for (const [key, val] of Object.entries(latestScalars)) {
    if (!key.startsWith(`${nodeId}:`)) continue;
    const trimmed = val.trim();
    const delivered = (deliveredScalars[key] ?? '').trim();
    if (trimmed.length === 0 && delivered.length === 0) continue;
    if (trimmed !== delivered) return true;
  }
  return false;
}

function scanNodeAnswerStatus(
  nodeId: string,
  localScope: string | undefined,
  view: ProjectedView | null,
  deliveredScalars: Readonly<Record<string, string>>,
  drafts: KernelDraftJournalController | undefined,
  failedVaultKeys: ReadonlySet<string>,
): EvidenceLayerStatus {
  let hasReplayableJournal = false;
  if (localScope) {
    const scalarPrefix = `ownclass:formal-answer:v1:[${JSON.stringify(localScope)},"scalar",${JSON.stringify(`${nodeId}:`).slice(0, -1)}`;
    if (hasPrefixFailedKey(scalarPrefix, failedVaultKeys, drafts)) {
      return { kind: 'answer', state: 'failed', label: '本机未保存', issueReason: '作答草稿本机保存失败' };
    }
    const journal = readSubmissionJournalSafely(draftStorageKey(localScope, 'submission', nodeId));
    if (journal && !isOperationAlreadyDelivered(view, nodeId, journal.operationId)) {
      hasReplayableJournal = true;
    }
  }
  const hasUnsubmitted = hasUnsubmittedNodeScalar(nodeId, deliveredScalars, drafts);
  const scalarRows =
    drafts?.cloudDrafts.rows.filter((r) => r.slot.nodeId === nodeId && r.slot.key.startsWith('scalar:')) ?? [];
  for (const row of scalarRows) {
    if (row.conflict && row.status !== 'locked') {
      return { kind: 'answer', state: 'conflict', label: '版本冲突', issueReason: '作答草稿存在云端版本冲突' };
    }
    if (!hasUnsubmitted || hasReplayableJournal) continue;
    if (row.status === 'locked') {
      return { kind: 'answer', state: 'denied', label: '已锁定', issueReason: '作答草稿已锁定同步受拒' };
    }
    if (row.status === 'error') {
      return { kind: 'answer', state: 'failed', label: '同步失败', issueReason: '作答草稿尚未同步到云端' };
    }
    if (row.desired !== undefined || row.status === 'pending') {
      return { kind: 'answer', state: 'pending', label: '待同步', issueReason: '作答草稿尚未同步到云端' };
    }
  }
  if (hasReplayableJournal) return { kind: 'answer', state: 'local_only', label: '待补交' };
  const latestScalars = drafts?.latestScalarDraftsRef?.current ?? drafts?.scalarDrafts ?? {};
  const hasLocalScalar = Object.entries(latestScalars).some(([k, v]) => k.startsWith(`${nodeId}:`) && v.trim().length > 0);
  const hasDelivered = (view?.nodes?.[nodeId as NodeId]?.attempts?.at(-1)?.deliveries.length ?? 0) > 0;
  return hasLocalScalar || hasDelivered
    ? { kind: 'answer', state: 'synced', label: '已同步' }
    : { kind: 'answer', state: 'empty', label: '未填写' };
}

function scanNodeFormalInkStatus(
  nodeId: string,
  localScope: string | undefined,
  view: ProjectedView | null,
  drafts: KernelDraftJournalController | undefined,
  failedVaultKeys: ReadonlySet<string>,
): EvidenceLayerStatus {
  let hasReplayableJournal = false;
  if (localScope) {
    const inkPrefix = `ownclass:formal-answer:v1:[${JSON.stringify(localScope)},"ink",${JSON.stringify(`${nodeId}:`).slice(0, -1)}`;
    if (hasPrefixFailedKey(inkPrefix, failedVaultKeys, drafts)) {
      return { kind: 'formal_ink', state: 'failed', label: '本机未保存', issueReason: '正式手写本机保存失败' };
    }
    const journal = readSubmissionJournalSafely(draftStorageKey(localScope, 'submission', nodeId));
    if (journal && !isOperationAlreadyDelivered(view, nodeId, journal.operationId)) {
      hasReplayableJournal = true;
    }
  }
  const deliveredDigests = collectDeliveredInkDigests(view?.nodes?.[nodeId as NodeId]);
  const latestInks = drafts?.latestInkDraftsRef?.current ?? drafts?.inkDrafts ?? {};
  const latestFrozen = drafts?.latestFrozenInkRef?.current ?? drafts?.frozenInk ?? {};
  const hasDirtyUnfrozenInk = Object.entries(latestInks).some(
    ([k, doc]) =>
      k.startsWith(`${nodeId}:`) &&
      hasActiveInkStrokes(doc) &&
      (drafts?.dirtyInkKeys?.has(k) ?? latestFrozen[k] === undefined),
  );
  const hasUndeliveredFrozenInk = Object.entries(latestFrozen).some(
    ([k, ref]) => k.startsWith(`${nodeId}:`) && ref !== undefined && !deliveredDigests.has(ref.contentHash),
  );
  const hasUnsubmittedInk = hasDirtyUnfrozenInk || hasUndeliveredFrozenInk;

  const inkRows =
    drafts?.cloudDrafts.rows.filter(
      (r) => r.slot.nodeId === nodeId && (r.slot.key.startsWith('ink:') || r.slot.slotId.endsWith('__ink')),
    ) ?? [];
  for (const row of inkRows) {
    if (row.conflict && row.status !== 'locked') {
      return { kind: 'formal_ink', state: 'conflict', label: '版本冲突', issueReason: '正式手写存在云端版本冲突' };
    }
    if (!hasUnsubmittedInk || hasReplayableJournal) continue;
    if (row.status === 'locked') {
      return { kind: 'formal_ink', state: 'denied', label: '已锁定', issueReason: '正式手写已锁定同步受拒' };
    }
    if (row.status === 'error') {
      return { kind: 'formal_ink', state: 'failed', label: '同步失败', issueReason: '正式手写尚未同步到云端' };
    }
    if (row.desired !== undefined || row.status === 'pending') {
      return { kind: 'formal_ink', state: 'pending', label: '待同步', issueReason: '正式手写尚未同步到云端' };
    }
  }
  const hasLocalInk =
    Object.entries(latestFrozen).some(([k, ref]) => k.startsWith(`${nodeId}:`) && ref !== undefined) ||
    Object.entries(latestInks).some(([k, doc]) => k.startsWith(`${nodeId}:`) && hasActiveInkStrokes(doc));
  return hasLocalInk || deliveredDigests.size > 0
    ? { kind: 'formal_ink', state: 'synced', label: '已同步' }
    : { kind: 'formal_ink', state: 'empty', label: '未使用' };
}

function scanNodeScratchpadStatus(
  runId: string,
  nodeId: string,
  localScope: string | undefined,
  failedVaultKeys: ReadonlySet<string>,
): EvidenceLayerStatus {
  const live = kernelEvidenceSyncLedger.getScratchpadLiveStatus(runId, nodeId);
  const key = localScope ? scratchDraftKey(localScope, nodeId) : undefined;
  if ((key && failedVaultKeys.has(key)) || live?.localSaved === false) {
    return { kind: 'scratchpad', state: 'failed', label: '本机未保存', issueReason: '演草纸本机保存未完成' };
  }
  const digest = key ? nodeEvidenceDigestStore.getScratchpadDigest(key) : undefined;
  if (digest !== undefined && !digest.valid) {
    return { kind: 'scratchpad', state: 'failed', label: '草稿异常', issueReason: '演草纸草稿异常尚未同步' };
  }
  const deniedReason =
    live?.syncStatus === 'denied_content' || live?.syncStatus === 'denied_access'
      ? live.syncStatus
      : digest?.deniedReason;
  if (deniedReason === 'denied_content') {
    return { kind: 'scratchpad', state: 'denied', label: '同步受拒', issueReason: '演草纸体积超限同步受拒' };
  }
  if (deniedReason === 'denied_access') {
    return { kind: 'scratchpad', state: 'denied', label: '同步受拒', issueReason: '演草纸权限已变更或答卷已封存' };
  }
  if (live?.syncStatus === 'conflict') {
    return { kind: 'scratchpad', state: 'conflict', label: '版本冲突', issueReason: '演草纸存在云端版本冲突' };
  }
  if (digest?.mutationId || live?.hasPendingMutation) {
    const failed = live?.syncStatus === 'failed' || live?.syncStatus === 'offline';
    return {
      kind: 'scratchpad',
      state: failed ? 'failed' : 'pending',
      label: failed ? '同步失败' : '待同步',
      issueReason: '演草纸尚未同步到云端',
    };
  }
  const strokeCount = live?.strokeCount ?? digest?.strokeCount ?? 0;
  const rev = live?.revision ?? digest?.revision ?? 0;
  return strokeCount > 0 || rev > 0
    ? { kind: 'scratchpad', state: 'synced', label: '已同步' }
    : { kind: 'scratchpad', state: 'empty', label: '未使用' };
}

function scanNodeAnnotationStatus(
  runId: string,
  nodeId: string,
  localScope: string | undefined,
  failedVaultKeys: ReadonlySet<string>,
): EvidenceLayerStatus {
  const key = localScope ? questionAnnotationDraftKey(localScope, runId, nodeId) : undefined;
  const liveEntry = getAnnotationSyncEntry(runId, nodeId, localScope);
  if ((key && failedVaultKeys.has(key)) || liveEntry?.localSaveFailed) {
    return { kind: 'annotation', state: 'failed', label: '本机未保存', issueReason: '题干圈画本机保存未完成' };
  }
  if (liveEntry?.status === 'denied') {
    return { kind: 'annotation', state: 'denied', label: '同步受拒', issueReason: '题干圈画同步受拒，无法保存到云端' };
  }
  if (liveEntry?.status === 'failed') {
    return { kind: 'annotation', state: 'failed', label: '同步失败', issueReason: '题干圈画尚未同步到云端' };
  }
  if (liveEntry?.status === 'pending') {
    return { kind: 'annotation', state: 'pending', label: '待同步', issueReason: '题干圈画尚未同步到云端' };
  }
  const digest = key ? nodeEvidenceDigestStore.getAnnotationDigest(key) : undefined;
  let hasSyncedStrokes = false;
  if (digest !== undefined) {
    if (!digest.valid) {
      return { kind: 'annotation', state: 'failed', label: '草稿异常', issueReason: '题干圈画尚未同步到云端' };
    }
    if (digest.hasPending) {
      if (digest.syncStatus === 'denied') {
        return { kind: 'annotation', state: 'denied', label: '同步受拒', issueReason: '题干圈画同步受拒，无法保存到云端' };
      }
      const failed = digest.syncStatus === 'failed';
      return {
        kind: 'annotation',
        state: failed ? 'failed' : 'pending',
        label: failed ? '同步失败' : '待同步',
        issueReason: '题干圈画尚未同步到云端',
      };
    }
    hasSyncedStrokes = digest.hasConfirmedContent;
  }
  if (!hasSyncedStrokes && getNodeActiveAnnotationFlag(runId, nodeId, localScope) === true) {
    hasSyncedStrokes = true;
  }
  const matIssue = getNodeMaterialInkIssue(runId, nodeId);
  if (matIssue.state === 'failed' || matIssue.state === 'pending') {
    return {
      kind: 'annotation',
      state: matIssue.state,
      label: matIssue.state === 'failed' ? '本机未保存' : '保存中',
      issueReason: matIssue.reason ?? '阅读材料圈画本机保存未完成',
    };
  }
  if (hasSyncedStrokes) return { kind: 'annotation', state: 'synced', label: '已同步' };
  if (matIssue.state === 'local_only') return { kind: 'annotation', state: 'local_only', label: '本机已存' };
  return { kind: 'annotation', state: 'empty', label: '未使用' };
}

function collectLayerIssue(nodeId: string, questionNo: number, layer: EvidenceLayerStatus): UnsyncedEvidenceIssue | null {
  if (
    (layer.state === 'pending' || layer.state === 'failed' || layer.state === 'conflict' || layer.state === 'denied') &&
    layer.issueReason
  ) {
    return {
      nodeId,
      questionNo,
      layer: layer.kind,
      state: layer.state,
      reason: layer.issueReason,
      summaryText: `第 ${questionNo} 题：${layer.issueReason}`,
    };
  }
  return null;
}

export function scanRunEvidenceRows(input: {
  readonly runId?: string | undefined;
  readonly localScope?: string | undefined;
  readonly nodeIds?: readonly string[] | undefined;
  readonly view?: ProjectedView | null | undefined;
  readonly drafts?: KernelDraftJournalController | undefined;
}): readonly QuestionEvidenceRow[] {
  const session = kernelEvidenceSyncLedger.getSession(input.runId);
  const runId = input.runId ?? session?.runId ?? '';
  const localScope = input.localScope ?? session?.localScope;
  const view = input.view !== undefined ? input.view : (session?.getView() ?? null);
  const drafts = input.drafts ?? session?.getDrafts();
  const orderedNodeIds =
    input.nodeIds && input.nodeIds.length > 0 ? input.nodeIds : view?.nodes ? Object.keys(view.nodes) : [];
  if (orderedNodeIds.length === 0) return [];
  const failedVaultKeys = new Set(inkDraftVault.getFailedWriteKeys());
  const deliveredScalars = view ? extractScalarDraftsFromView(view) : {};

  return orderedNodeIds.map((nodeId, idx) => {
    const questionNo = idx + 1;
    const answer = scanNodeAnswerStatus(nodeId, localScope, view, deliveredScalars, drafts, failedVaultKeys);
    const formalInk = scanNodeFormalInkStatus(nodeId, localScope, view, drafts, failedVaultKeys);
    const scratchpad = runId
      ? scanNodeScratchpadStatus(runId, nodeId, localScope, failedVaultKeys)
      : ({ kind: 'scratchpad', state: 'empty', label: '未使用' } as const);
    const annotation = runId
      ? scanNodeAnnotationStatus(runId, nodeId, localScope, failedVaultKeys)
      : ({ kind: 'annotation', state: 'empty', label: '未使用' } as const);
    const issues = [
      collectLayerIssue(nodeId, questionNo, answer),
      collectLayerIssue(nodeId, questionNo, formalInk),
      collectLayerIssue(nodeId, questionNo, scratchpad),
      collectLayerIssue(nodeId, questionNo, annotation),
    ].filter((x): x is UnsyncedEvidenceIssue => x !== null);
    return { nodeId, questionNo, answer, formalInk, scratchpad, annotation, issues };
  });
}

export async function flushAndRetryRunEvidence(input?: {
  readonly runId?: string | undefined;
  readonly targetNodeIds?: readonly string[] | undefined;
  readonly skipCloudAnswerDrafts?: boolean | undefined;
}): Promise<boolean> {
  await inkDraftVault.drainVaultWrites();
  await inkDraftVault.retryFailedWrites();

  const session = kernelEvidenceSyncLedger.getSession(input?.runId);
  if (!session || session.readOnly) {
    notifyEvidenceLedgerChanged();
    return true;
  }

  const drafts = session.getDrafts();
  drafts.retryLocalDraftWrites();
  await inkDraftVault.drainVaultWrites();

  const view = session.getView();
  const nodeIds =
    input?.targetNodeIds && input.targetNodeIds.length > 0
      ? input.targetNodeIds
      : view?.nodes
        ? Object.keys(view.nodes)
        : [];

  if (!input?.skipCloudAnswerDrafts) {
    if (input?.targetNodeIds && input.targetNodeIds.length === 1) {
      await drafts.cloudDrafts.flush(input.targetNodeIds[0] as NodeId);
    } else {
      await drafts.cloudDrafts.flush();
    }
  }

  const scope = session.localScope;
  await Promise.all(
    nodeIds.map(async (nodeId) => {
      const mountedFlusher = session.scratchFlushers.current.get(nodeId);
      if (mountedFlusher) await mountedFlusher();
      else if (scope) await flushStoredScratchpadWithCircuitBreaker(session.runId, nodeId, scope, session.client);
      await flushNodeAnnotationEvidence(session.client, session.runId, nodeId, scope, () =>
        notifyEvidenceLedgerChanged(),
      );
    }),
  );

  await inkDraftVault.drainVaultWrites();
  notifyEvidenceLedgerChanged();

  const rows = scanRunEvidenceRows({
    runId: session.runId,
    localScope: session.localScope,
    nodeIds,
    view: session.getView(),
    drafts: session.getDrafts(),
  });
  return rows.every((r) => r.issues.length === 0);
}

export function collectSingleNodeUnsyncedIssues(input: {
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly localScope: string;
  readonly getView: () => ProjectedView | null;
  readonly getDrafts: () => KernelDraftJournalController;
  readonly hasJournal: boolean;
  readonly cloudFlushUnsettled: boolean;
  readonly scratchConfirmed: boolean;
  readonly annConfirmed: boolean;
}): UnsyncedEvidenceIssue[] {
  const questionNo = resolveNodeQuestionNo(input.getView(), input.nodeId);
  const scanned = scanRunEvidenceRows({
    runId: input.runId,
    localScope: input.localScope,
    nodeIds: [input.nodeId],
    view: input.getView(),
    drafts: input.getDrafts(),
  })[0];

  const issues = (scanned?.issues ?? [])
    .filter((issue) => {
      if (issue.layer === 'answer' || issue.layer === 'formal_ink') {
        if (issue.reason.includes('本机保存')) return true;
        if (input.hasJournal) return false;
        return issue.state === 'conflict' || issue.state === 'denied';
      }
      return true;
    })
    .map((issue) => ({ ...issue, questionNo, summaryText: `第 ${questionNo} 题：${issue.reason}` }));
  if (!input.scratchConfirmed && !issues.some((i) => i.layer === 'scratchpad')) {
    issues.push({
      nodeId: input.nodeId,
      questionNo,
      layer: 'scratchpad',
      state: 'failed',
      reason: '演草纸尚未同步到云端',
      summaryText: `第 ${questionNo} 题：演草纸尚未同步到云端`,
    });
  }
  if (!input.annConfirmed && !issues.some((i) => i.layer === 'annotation')) {
    issues.push({
      nodeId: input.nodeId,
      questionNo,
      layer: 'annotation',
      state: 'failed',
      reason: '题干圈画尚未同步到云端',
      summaryText: `第 ${questionNo} 题：题干圈画尚未同步到云端`,
    });
  }
  return issues;
}

let confirmRequestSeq = 0;

export async function promptNodeUnsyncedConfirmModal(input: {
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly localScope: string;
  readonly mounted: MutableRefObject<boolean>;
  readonly getView: () => ProjectedView | null;
  readonly getDrafts: () => KernelDraftJournalController;
  readonly hasJournal: boolean;
  readonly initialIssues: readonly UnsyncedEvidenceIssue[];
}): Promise<boolean> {
  confirmRequestSeq += 1;
  const requestId = `confirm_${input.runId}_${input.nodeId}_${Date.now()}_${confirmRequestSeq}`;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let actionEpoch = 0;
    const finish = (accepted: boolean) => {
      if (settled) return;
      settled = true;
      if (kernelEvidenceSyncLedger.getPendingConfirm()?.requestId === requestId) {
        kernelEvidenceSyncLedger.setPendingConfirm(null);
      }
      resolve(accepted);
    };
    const publish = (
      issues: readonly UnsyncedEvidenceIssue[],
      busy: boolean,
      offlineError: string | null,
      isInitial = false,
    ) => {
      if (settled) return;
      if (!isInitial && kernelEvidenceSyncLedger.getPendingConfirm()?.requestId !== requestId) {
        return;
      }
      kernelEvidenceSyncLedger.setPendingConfirm({
        requestId,
        runId: input.runId,
        triggerNodeId: input.nodeId,
        unansweredQuestionNos: [],
        flaggedQuestionNos: [],
        unsyncedIssues: issues,
        busy,
        offlineError,
        onCancel: () => finish(false),
        onConfirmIgnore: () => {
          if (settled || busy) return;
          const epoch = ++actionEpoch;
          const offlineCheck = checkSubmissionOfflineBeforeAction();
          if (offlineCheck === true) {
            publish(issues, false, OFFLINE_SUBMIT_GUARD_MSG);
            return;
          }
          if (offlineCheck === false) {
            finish(true);
            return;
          }
          publish(issues, true, null);
          void offlineCheck.then((offline) => {
            if (epoch !== actionEpoch) return;
            if (offline) publish(issues, false, OFFLINE_SUBMIT_GUARD_MSG);
            else finish(true);
          });
        },
        onRetrySync: async () => {
          if (settled || busy) return;
          const epoch = ++actionEpoch;
          const offlineCheck = checkSubmissionOfflineBeforeAction();
          if (offlineCheck === true) {
            publish(issues, false, OFFLINE_SUBMIT_GUARD_MSG);
            return;
          }
          publish(issues, true, null);
          if (offlineCheck !== false) {
            const offline = await offlineCheck;
            if (epoch !== actionEpoch) return;
            if (offline) {
              publish(issues, false, OFFLINE_SUBMIT_GUARD_MSG);
              return;
            }
          }
          let cloudFlushUnsettled = false;
          if (!input.hasJournal) {
            const sync = await input.getDrafts().cloudDrafts.flush(input.nodeId);
            cloudFlushUnsettled = sync.unsettled;
          }
          await flushAndRetryRunEvidence({
            runId: input.runId,
            targetNodeIds: [input.nodeId],
            skipCloudAnswerDrafts: true,
          });
          if (epoch !== actionEpoch) return;
          if (!input.mounted.current) {
            finish(false);
            return;
          }
          const remaining = collectSingleNodeUnsyncedIssues({
            runId: input.runId,
            nodeId: input.nodeId,
            localScope: input.localScope,
            getView: input.getView,
            getDrafts: input.getDrafts,
            hasJournal: input.hasJournal,
            cloudFlushUnsettled,
            scratchConfirmed: true,
            annConfirmed: true,
          });
          if (remaining.length === 0) finish(true);
          else publish(remaining, false, null);
        },
      });
    };
    const offlineCheck = checkSubmissionOfflineBeforeAction();
    publish(input.initialIssues, false, offlineCheck === true ? OFFLINE_SUBMIT_GUARD_MSG : null, true);
    if (typeof offlineCheck !== 'boolean') {
      void offlineCheck.then((offline) => {
        if (offline && actionEpoch === 0) {
          publish(input.initialIssues, false, OFFLINE_SUBMIT_GUARD_MSG);
        }
      });
    }
  });
}

export function usePendingNodeConfirmRequest(): PendingNodeConfirmRequest | null {
  const subscribe = useCallback((cb: () => void) => kernelEvidenceSyncLedger.subscribe(cb), []);
  const getSnapshot = useCallback(() => kernelEvidenceSyncLedger.getPendingConfirm(), []);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
