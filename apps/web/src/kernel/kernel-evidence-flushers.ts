/**
 * 后台未挂载题卡的演草纸与题干圈画云端刷盘器 + 已交卷只读本机离线仓幂等安全清理（`A-M4` / `B-D7` / `B-D10` / `R5-F1`）。
 */
import type { NodeId, ProjectedNodeView, ProjectedView, RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec } from '@ownclass/web-sdk';
import { kernelInkDocSchema, selectEffectiveNodeDelivery } from '@tutor/contract';
import {
  clearAnnotationSyncEntry,
  getAnnotationSyncEntry,
  getAnnotationSyncStatus,
  getUnscopedAnnotationSyncEntry,
  isTerminalAnnotationDeniedError,
  setAnnotationSyncStatus,
  setNodeActiveAnnotationFlag,
} from './annotation-sync-registry.js';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';
import {
  compactConfirmedNativeStrokes,
  inkChange,
  mergeStrokes,
  readAnnotationDraft,
  storedInkSchema,
} from './kernel-annotation-model.js';
import {
  dirtyInkStorageKey,
  formalInkRef,
  hasActiveInkStrokes,
  type KernelDraftJournalController,
  submissionJournal,
} from './kernel-draft-journal.js';
import {
  parseStoredScratchpadVersion,
  repairNoteDoc,
  type ScratchpadDeniedKind,
  scratchDraftKey,
  type StoredScratchVersion,
} from './scratchpad-doc-repair.js';
import {
  resolveScratchpadSyncKey,
  runScratchpadSingleFlight,
  scratchDraftUrl,
  writeScratchpadCloud,
  writeScratchpadVaultAndNotify,
} from './scratchpad-inflight-coordinator.js';

const UNSYNCED_SCRATCH_STATUSES = new Set([
  'pending',
  'syncing',
  'offline',
  'failed',
  'conflict',
  'denied',
  'denied_access',
  'denied_content',
]);

const UNSYNCED_ANNOTATION_STATUSES = new Set(['pending', 'failed', 'denied']);
const UNSYNCED_FORMAL_STATUSES = new Set(['pending', 'failed', 'conflict', 'denied', 'error', 'locked']);

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function questionAnnotationDraftKey(
  localScope: string,
  runId: string,
  nodeId: string,
): string {
  return 'ownclass:question-ink:v1:' + JSON.stringify([localScope, runId, nodeId]);
}

export async function performStoredScratchpadFlushUnlocked(
  runId: RunId,
  nodeId: string,
  scope: string,
): Promise<{
  readonly ok: boolean;
  readonly denied?: ScratchpadDeniedKind | undefined;
}> {
  try {
    await inkDraftVault.ensureHydrated();
    const key = scratchDraftKey(scope, nodeId);
    const url = scratchDraftUrl(runId, nodeId);

    for (let pass = 0; pass < 4; pass += 1) {
      const raw = inkDraftVault.readSync(key);
      if (raw === undefined) return { ok: true };
      const parsed = parseStoredScratchpadVersion(raw);
      if (!parsed) return { ok: false };
      const { version } = parsed;
      if (!version.mutationId) return { ok: true };
      if (version.deniedReason) {
        return { ok: false, denied: version.deniedReason };
      }

      const cleanDoc = repairNoteDoc(version.document).doc;
      const result = await writeScratchpadCloud(url, version, AbortSignal.timeout(8_000));

      if (result.kind === 'denied') {
        if (inkDraftVault.readSync(key) === raw) {
          await writeScratchpadVaultAndNotify(key, { ...version, deniedReason: result.deniedKind });
        }
        return { ok: false, denied: result.deniedKind };
      }

      let confirmedRevision: number;
      if (result.kind === 'conflict') {
        if (JSON.stringify(result.remote.document) !== JSON.stringify(cleanDoc)) {
          return { ok: false };
        }
        confirmedRevision = result.remote.revision;
      } else {
        confirmedRevision = result.revision;
      }

      const latestRaw = inkDraftVault.readSync(key);
      const latestParsed = latestRaw !== undefined ? parseStoredScratchpadVersion(latestRaw) : null;
      if (!latestParsed || latestParsed.version.mutationId === version.mutationId) {
        const wrote = await writeScratchpadVaultAndNotify(
          key,
          { revision: confirmedRevision, document: cleanDoc },
          version.mutationId,
        );
        return { ok: wrote };
      }
      if (!latestParsed.version.mutationId) {
        return { ok: true };
      }

      const advanced: StoredScratchVersion = {
        ...latestParsed.version,
        revision: Math.max(latestParsed.version.revision, confirmedRevision),
      };
      await writeScratchpadVaultAndNotify(key, advanced, version.mutationId);
      if (advanced.deniedReason) {
        return { ok: false, denied: advanced.deniedReason };
      }
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

export async function flushStoredScratchpadWithCircuitBreaker(
  runId: RunId,
  nodeId: string,
  scope: string,
): Promise<{
  readonly ok: boolean;
  readonly denied?: ScratchpadDeniedKind | undefined;
}> {
  const syncKey = resolveScratchpadSyncKey(runId, nodeId, scope);
  return await runScratchpadSingleFlight(syncKey, () =>
    performStoredScratchpadFlushUnlocked(runId, nodeId, scope),
  );
}

export async function commitUnmountedDeniedScratchpadFlush(
  flushKey: string | undefined,
  sentVersion: StoredScratchVersion,
  latchedVersion: StoredScratchVersion,
): Promise<void> {
  if (!flushKey) return;
  const rawNow = inkDraftVault.readSync(flushKey) ?? null;
  const parsedNow = rawNow !== null ? parseStoredScratchpadVersion(rawNow) : null;
  if (!parsedNow || parsedNow.version.mutationId === sentVersion.mutationId) {
    await writeScratchpadVaultAndNotify(flushKey, latchedVersion);
  }
}

export async function commitUnmountedConfirmedScratchpadFlush(params: {
  readonly flushKey: string | undefined;
  readonly sentVersion: StoredScratchVersion;
  readonly newRevision: number;
  readonly runId: RunId;
  readonly nodeId: string;
  readonly scope: string | undefined;
  readonly onAdvanced?: (() => void) | undefined;
}): Promise<boolean> {
  const { flushKey, sentVersion, newRevision, runId, nodeId, scope, onAdvanced } = params;
  if (!flushKey) return true;
  const rawNow = inkDraftVault.readSync(flushKey) ?? null;
  const parsedNow = rawNow !== null ? parseStoredScratchpadVersion(rawNow) : null;
  if (!parsedNow || parsedNow.version.mutationId === sentVersion.mutationId) {
    const confirmed: StoredScratchVersion = {
      revision: newRevision,
      document: repairNoteDoc(sentVersion.document).doc,
    };
    return await writeScratchpadVaultAndNotify(flushKey, confirmed, sentVersion.mutationId);
  }
  if (parsedNow.version.mutationId) {
    const advanced: StoredScratchVersion = {
      ...parsedNow.version,
      revision: Math.max(parsedNow.version.revision, newRevision),
    };
    await writeScratchpadVaultAndNotify(flushKey, advanced, sentVersion.mutationId);
    onAdvanced?.();
    if (scope && !advanced.deniedReason) {
      const chained = await performStoredScratchpadFlushUnlocked(runId, nodeId, scope);
      return chained.ok;
    }
    return false;
  }
  return true;
}

export async function flushStoredNodeAnnotation(
  client: OwnClassKernelClient,
  runId: RunId,
  nodeId: string,
  localScope: string,
  onConfirmed?: () => void,
): Promise<boolean> {
  try {
    await inkDraftVault.ensureHydrated();
    const key = questionAnnotationDraftKey(localScope, runId, nodeId);
    const raw = inkDraftVault.readSync(key);
    if (raw === undefined) return true;
    const parsed = storedInkSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return false;
    if (!parsed.data.pending) return true;
    if (parsed.data.syncStatus === 'denied') return false;

    let change = inkChange(parsed.data.pending);
    let confirmed = parsed.data.confirmed;

    let result = await client.saveNodeAnnotation(
      {
        runId,
        nodeId,
        mutationId: change.mutationId,
        expectedRevision: change.draft.revision,
        draft: change.payload,
      },
      AbortSignal.timeout(8_000),
    );

    if (
      result.ok &&
      result.value.status === 'revision_conflict' &&
      change.draft.kind === 'native'
    ) {
      const latest = await client.getNodeAnnotation(runId, nodeId, AbortSignal.timeout(8_000));
      const remote = latest.ok ? readAnnotationDraft(latest.value, nodeId) : undefined;
      if (remote?.kind === 'native') {
        change = inkChange({
          draft: {
            ...remote,
            strokes: mergeStrokes(confirmed, change.draft, remote),
          },
          mutationId: crypto.randomUUID(),
        });
        confirmed = remote;
        result = await client.saveNodeAnnotation(
          {
            runId,
            nodeId,
            mutationId: change.mutationId,
            expectedRevision: change.draft.revision,
            draft: change.payload,
          },
          AbortSignal.timeout(8_000),
        );
      }
    }

    if (result.ok && result.value.status === 'saved' && change.draft.kind === 'native') {
      if ((inkDraftVault.readSync(key) ?? undefined) !== raw) return false;
      const nextConfirmed = {
        ...change.draft,
        revision: result.value.newRevision,
        strokes: compactConfirmedNativeStrokes(change.draft.strokes),
      };
      const ok = await inkDraftVault.write(
        key,
        JSON.stringify({ confirmed: nextConfirmed, syncStatus: 'synced' }),
      );
      setNodeActiveAnnotationFlag(
        runId,
        nodeId,
        nextConfirmed.strokes.some((s) => !s.deleted) || Boolean(nextConfirmed.marks?.length),
        localScope,
      );
      clearAnnotationSyncEntry(runId, nodeId, localScope);
      onConfirmed?.();
      return ok;
    }

    const denied = !result.ok && isTerminalAnnotationDeniedError(result.error);
    const nextStatus = denied ? 'denied' : 'failed';
    if ((inkDraftVault.readSync(key) ?? undefined) === raw) {
      await inkDraftVault.write(
        key,
        JSON.stringify({ ...parsed.data, syncStatus: nextStatus }),
      );
    }
    setAnnotationSyncStatus(runId, nodeId, nextStatus, undefined, { localScope });
    return false;
  } catch {
    return false;
  }
}

export async function flushNodeAnnotationEvidence(
  client: OwnClassKernelClient,
  runId: RunId,
  nodeId: string,
  localScope: string | undefined,
  onSettled?: () => void,
): Promise<boolean> {
  const liveEntry = getAnnotationSyncEntry(runId, nodeId, localScope);
  if (liveEntry?.flush) {
    if (liveEntry.status === 'denied') return false;
    await liveEntry.flush();
    onSettled?.();
    return getAnnotationSyncStatus(runId, nodeId, localScope) === 'synced';
  }
  if (localScope) {
    return await flushStoredNodeAnnotation(client, runId, nodeId, localScope, onSettled);
  }
  return getAnnotationSyncStatus(runId, nodeId, localScope) === 'synced';
}

export interface PruneScratchpadLiveStatusSnapshot {
  readonly syncStatus: string;
  readonly localSaved: boolean;
  readonly hasPendingMutation: boolean;
}

function shouldPreserveScratchpadEntry(
  runId: RunId,
  key: string,
  rawValue: string,
  failedVaultKeys: ReadonlySet<string>,
  getScratchpadLiveStatus?: ((rId: string, nId: string) => PruneScratchpadLiveStatusSnapshot | undefined) | undefined,
): boolean {
  if (failedVaultKeys.has(key)) return true;
  let nodeId = '';
  try {
    const tuple: unknown = JSON.parse(key.slice('ownclass:scratchpad:v1:'.length));
    if (!Array.isArray(tuple) || typeof tuple[1] !== 'string') return true;
    nodeId = tuple[1];
  } catch {
    return true;
  }
  const live = getScratchpadLiveStatus?.(runId, nodeId);
  if (live && (live.hasPendingMutation || !live.localSaved || live.syncStatus !== 'idle')) {
    return true;
  }
  let rawObj: unknown;
  try {
    rawObj = JSON.parse(rawValue);
  } catch {
    return true;
  }
  if (!isPlainRecord(rawObj)) return true;
  if (typeof rawObj['mutationId'] === 'string' && rawObj['mutationId'].trim().length > 0) {
    return true;
  }
  if (typeof rawObj['deniedReason'] === 'string' && rawObj['deniedReason'].trim().length > 0) {
    return true;
  }
  if (typeof rawObj['syncStatus'] === 'string' && UNSYNCED_SCRATCH_STATUSES.has(rawObj['syncStatus'])) {
    return true;
  }
  const parsed = parseStoredScratchpadVersion(rawValue);
  if (!parsed || Boolean(parsed.version.mutationId) || Boolean(parsed.version.deniedReason)) {
    return true;
  }
  return false;
}

function shouldPreserveAnnotationEntry(
  runId: RunId,
  key: string,
  rawValue: string,
  failedVaultKeys: ReadonlySet<string>,
): boolean {
  if (failedVaultKeys.has(key)) return true;
  let entryScope: string | undefined;
  let nodeId = '';
  try {
    const tuple: unknown = JSON.parse(key.slice('ownclass:question-ink:v1:'.length));
    if (!Array.isArray(tuple) || typeof tuple[2] !== 'string') return true;
    if (typeof tuple[0] === 'string' && tuple[0].trim().length > 0) {
      entryScope = tuple[0].trim();
    }
    nodeId = tuple[2];
  } catch {
    return true;
  }
  const liveAnn =
    (entryScope ? getAnnotationSyncEntry(runId, nodeId, entryScope) : undefined) ??
    getUnscopedAnnotationSyncEntry(runId, nodeId);
  if (
    liveAnn &&
    (liveAnn.localSaveFailed === true || UNSYNCED_ANNOTATION_STATUSES.has(liveAnn.status))
  ) {
    return true;
  }
  let rawObj: unknown;
  try {
    rawObj = JSON.parse(rawValue);
  } catch {
    return true;
  }
  if (!isPlainRecord(rawObj)) return true;
  if (rawObj['pending'] !== undefined && rawObj['pending'] !== null && rawObj['pending'] !== false) {
    return true;
  }
  if (rawObj['localSaveFailed'] === true) return true;
  if (
    typeof rawObj['syncStatus'] === 'string' &&
    UNSYNCED_ANNOTATION_STATUSES.has(rawObj['syncStatus'])
  ) {
    return true;
  }
  const parsed = storedInkSchema.safeParse(rawObj);
  if (
    !parsed.success ||
    parsed.data.pending !== undefined ||
    (parsed.data.syncStatus !== undefined && parsed.data.syncStatus !== 'synced')
  ) {
    return true;
  }
  return false;
}

function hasUnsyncedFormalEnvelope(val: unknown): boolean {
  if (!isPlainRecord(val)) return false;
  if (val['conflict'] !== undefined || val['unsynced'] === true || val['localSaveFailed'] === true) {
    return true;
  }
  if (val['pending'] !== undefined && val['pending'] !== null && val['pending'] !== false) {
    return true;
  }
  if (typeof val['mutationId'] === 'string' && val['mutationId'].trim().length > 0) {
    return true;
  }
  return typeof val['syncStatus'] === 'string' && UNSYNCED_FORMAL_STATUSES.has(val['syncStatus']);
}

function collectFormalKeysToRemove(
  localScope: string,
  entries: ReadonlyArray<{ readonly key: string; readonly rawValue: string }>,
  view: ProjectedView | null | undefined,
  drafts: KernelDraftJournalController | undefined,
  failedVaultKeys: ReadonlySet<string>,
): string[] {
  const dirtyInkKeys = new Set<string>(drafts?.dirtyInkKeys ?? []);
  const rawDirty = inkDraftVault.readSync(dirtyInkStorageKey(localScope));
  if (rawDirty !== undefined) {
    try {
      const arr: unknown = JSON.parse(rawDirty);
      if (Array.isArray(arr)) {
        for (const item of arr) if (typeof item === 'string') dirtyInkKeys.add(item);
      }
    } catch {
      return [];
    }
  }

  const undeliveredSubmissionNodes = new Set<string>();
  const conflictedNodes = new Set<string>(Object.keys(drafts?.cloudDrafts.bannerDigestByNode ?? {}));
  const unsettledCloudSlots = new Set<string>();

  for (const row of drafts?.cloudDrafts.rows ?? []) {
    if (
      row.conflict !== undefined ||
      row.desired !== undefined ||
      (row.status !== undefined && UNSYNCED_FORMAL_STATUSES.has(row.status))
    ) {
      conflictedNodes.add(row.slot.nodeId);
      unsettledCloudSlots.add(row.slot.key);
    }
  }

  for (const entry of entries) {
    const isInvalidated = entry.key.endsWith(':invalidated');
    const baseKey = isInvalidated ? entry.key.slice(0, -':invalidated'.length) : entry.key;
    try {
      const tuple: unknown = JSON.parse(baseKey.slice('ownclass:formal-answer:v1:'.length));
      if (!Array.isArray(tuple) || tuple[1] !== 'submission' || typeof tuple[2] !== 'string') {
        continue;
      }
      const nodeId = tuple[2];
      if (isInvalidated || failedVaultKeys.has(entry.key)) {
        undeliveredSubmissionNodes.add(nodeId);
        continue;
      }
      const parsedJournal = submissionJournal.safeParse(JSON.parse(entry.rawValue));
      if (
        !parsedJournal.success ||
        !view ||
        !isOperationAlreadyDelivered(view, nodeId, parsedJournal.data.operationId)
      ) {
        undeliveredSubmissionNodes.add(nodeId);
      }
    } catch {
      return [];
    }
  }

  const removable: string[] = [];
  for (const entry of entries) {
    if (failedVaultKeys.has(entry.key) || entry.key.endsWith(':invalidated')) continue;
    let tuple: unknown;
    let payload: unknown;
    try {
      tuple = JSON.parse(entry.key.slice('ownclass:formal-answer:v1:'.length));
      payload = JSON.parse(entry.rawValue);
    } catch {
      continue;
    }
    if (!Array.isArray(tuple)) continue;
    const kind = tuple[1];
    if (kind === 'dirty_ink') {
      if (dirtyInkKeys.size === 0 && (!Array.isArray(payload) || payload.length === 0)) {
        removable.push(entry.key);
      }
      continue;
    }
    if (typeof tuple[2] !== 'string') continue;
    if (kind === 'submission') {
      const nodeId = tuple[2];
      if (!undeliveredSubmissionNodes.has(nodeId) && !conflictedNodes.has(nodeId)) {
        removable.push(entry.key);
      }
      continue;
    }
    const slotKey = tuple[2];
    const nodeId = slotKey.split(':')[0] ?? '';
    if (undeliveredSubmissionNodes.has(nodeId) || conflictedNodes.has(nodeId)) continue;
    if (hasUnsyncedFormalEnvelope(payload)) continue;

    if (kind === 'scalar') {
      if (unsettledCloudSlots.has(`scalar:${slotKey}`)) continue;
      removable.push(entry.key);
    } else if (kind === 'ink') {
      if (dirtyInkKeys.has(slotKey) || unsettledCloudSlots.has(`ink:${slotKey}`)) continue;
      const deliveredDigests = collectDeliveredInkDigests(view?.nodes?.[nodeId as NodeId]);
      const parsedRef = formalInkRef.safeParse(payload);
      if (parsedRef.success) {
        if (view && !deliveredDigests.has(parsedRef.data.contentHash)) continue;
        removable.push(entry.key);
        continue;
      }
      const parsedDoc = kernelInkDocSchema.safeParse(payload);
      if (parsedDoc.success) {
        if (hasActiveInkStrokes(parsedDoc.data) && (!view || deliveredDigests.size === 0)) {
          continue;
        }
        removable.push(entry.key);
      }
    }
  }
  return removable;
}

/**
 * `B-D10`：已交卷只读（`readOnly === true`）且无活动冲突横幅时，逐条校验载荷状态后幂等清理该 `runId` 已确认的草稿条目，
 * 绝不误删未同步/受拒演草纸、待同步/失败/受拒圈画以及含未确认变更或冲突的正式作答草稿。
 */
export async function pruneSettledRunVaultEntries(
  input: {
    readonly runId: RunId;
    readonly localScope: string | undefined;
    readonly readOnly: boolean;
    readonly hasActiveConflict: boolean;
    readonly view?: ProjectedView | null | undefined;
    readonly drafts?: KernelDraftJournalController | undefined;
    readonly getScratchpadLiveStatus?:
      | ((runId: string, nodeId: string) => PruneScratchpadLiveStatusSnapshot | undefined)
      | undefined;
  },
  onPruned?: () => void,
): Promise<number> {
  if (!input.readOnly || input.hasActiveConflict || !input.localScope) return 0;
  if (input.view && !input.view.runCompleted && !input.view.deadlinePassed) return 0;
  try {
    const parsedScope: unknown = JSON.parse(input.localScope);
    if (!Array.isArray(parsedScope) || parsedScope[3] !== input.runId) {
      return 0;
    }
  } catch {
    return 0;
  }

  await inkDraftVault.ensureHydrated();
  const failedVaultKeys = new Set<string>(inkDraftVault.getFailedWriteKeys());
  if (input.drafts) {
    for (const fk of input.drafts.failedDraftWrites.current.keys()) failedVaultKeys.add(fk);
  }

  const scopeJson = JSON.stringify(input.localScope);
  const runJson = JSON.stringify(input.runId);
  const formalPrefix = `ownclass:formal-answer:v1:[${scopeJson},`;
  const scratchPrefix = `ownclass:scratchpad:v1:[${scopeJson},`;
  const annPrefix = `ownclass:question-ink:v1:[${scopeJson},${runJson},`;

  const keysToRemove: string[] = collectFormalKeysToRemove(
    input.localScope,
    inkDraftVault.listEntriesByPrefix(formalPrefix),
    input.view,
    input.drafts,
    failedVaultKeys,
  );

  for (const entry of inkDraftVault.listEntriesByPrefix(scratchPrefix)) {
    if (
      !shouldPreserveScratchpadEntry(
        input.runId,
        entry.key,
        entry.rawValue,
        failedVaultKeys,
        input.getScratchpadLiveStatus,
      )
    ) {
      keysToRemove.push(entry.key);
    }
  }

  for (const entry of inkDraftVault.listEntriesByPrefix(annPrefix)) {
    if (!shouldPreserveAnnotationEntry(input.runId, entry.key, entry.rawValue, failedVaultKeys)) {
      keysToRemove.push(entry.key);
    }
  }

  if (keysToRemove.length === 0) return 0;

  await Promise.all(keysToRemove.map((key) => inkDraftVault.remove(key)));
  onPruned?.();
  return keysToRemove.length;
}

export function resolveNodeQuestionNo(
  view: ProjectedView | null,
  nodeId: string,
  specNodes?: PublicRunSpec['nodes'] | undefined,
): number {
  if (specNodes) {
    const idx = specNodes.findIndex((n) => n.nodeId === nodeId);
    if (idx >= 0) return idx + 1;
  }
  if (view?.nodes) {
    const idx = Object.keys(view.nodes).indexOf(nodeId);
    if (idx >= 0) return idx + 1;
  }
  return 1;
}

export function isOperationAlreadyDelivered(
  view: ProjectedView | null,
  nodeId: string,
  operationId: string,
): boolean {
  const nodeView = view?.nodes?.[nodeId as NodeId];
  return Boolean(nodeView?.attempts?.some((a) => a.deliveries.some((d) => d.operationId === operationId)));
}

export function detectDomMaterialInkIssue(nodeId: string): {
  readonly state: 'pending' | 'failed' | 'local_only' | null;
  readonly reason?: string;
} {
  if (typeof document === 'undefined') return { state: null };
  const cardEl = document.querySelector(`[data-question-id="${nodeId}"]`) ?? document.getElementById(`node-${nodeId}`);
  const section = cardEl?.closest('[data-material-group-key]');
  if (!section) return { state: null };
  for (const notice of section.querySelectorAll('[data-testid^="material-ink-local-notice-"]')) {
    const text = notice.textContent ?? '';
    if (text.includes('未保存')) return { state: 'failed', reason: '阅读材料圈画本机保存未完成' };
    if (text.includes('保存中')) return { state: 'pending', reason: '阅读材料圈画正在写入本机' };
    if (text.includes('已存')) return { state: 'local_only' };
  }
  return { state: null };
}

export function collectDeliveredInkDigests(nodeView: ProjectedNodeView | undefined): ReadonlySet<string> {
  const digests = new Set<string>();
  const effective = nodeView ? selectEffectiveNodeDelivery(nodeView) : undefined;
  if (!effective) return digests;
  for (const entry of effective.entries) {
    const direct = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
    if (direct?.kind === 'artifact_ref' && direct.ref.driverId === 'ownclass.ink') {
      digests.add(direct.ref.contentHash);
    }
  }
  return digests;
}
