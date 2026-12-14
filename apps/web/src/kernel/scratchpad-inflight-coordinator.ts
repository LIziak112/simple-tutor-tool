/**
 * Shared per-`storageKey` single-flight cloud `PUT` serializer + same-tab `inkDraftVault`
 * notification coordinator + SDK scratch-draft transport (`R5-F1` / `R6-F1` / `B-D2` & PR-3).
 */
import type { RunId } from '@learning-kernel/core';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import { SingleFlightKeyedRunner } from '@ownclass/workspace-shell';
import type { NoteDoc } from '@tutor/contract';
import { purgeBrowserOfflineTombstone } from './indexeddb-offline-adapter.js';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';
import { buildScratchpadVaultHint } from './node-evidence-digest-store.js';
import {
  BLANK_SCRATCHPAD_DOC,
  repairNoteDoc,
  type ScratchpadDeniedKind,
  scratchDraftKey,
  type StoredScratchVersion,
} from './scratchpad-doc-repair.js';

export interface SameTabScratchpadVaultEvent {
  readonly storageKey: string;
  readonly rawEnvelope: string;
  readonly version: StoredScratchVersion;
  readonly confirmedMutationId?: string | undefined;
}

export type SameTabScratchpadVaultListener = (event: SameTabScratchpadVaultEvent) => void;

export type WriteScratchpadCloudResult =
  | { readonly kind: 'saved'; readonly revision: number; readonly document: NoteDoc }
  | { readonly kind: 'conflict'; readonly remote: StoredScratchVersion }
  | { readonly kind: 'denied'; readonly deniedKind: ScratchpadDeniedKind; readonly status: number };

const singleFlightRunner = new SingleFlightKeyedRunner();
const sameTabListenersByKey = new Map<string, Set<SameTabScratchpadVaultListener>>();

const defaultScratchpadClient = new OwnClassKernelClient({
  baseUrl: '',
  onTombstone: purgeBrowserOfflineTombstone,
});

export function resolveScratchpadClient(
  client?: OwnClassKernelClient | undefined,
): OwnClassKernelClient {
  return client ?? defaultScratchpadClient;
}

export function resolveScratchpadSyncKey(
  runId: string,
  nodeId: string,
  scope: string | undefined,
): string {
  return scope ? scratchDraftKey(scope, nodeId) : `unscoped:${runId}:${nodeId}`;
}

export function runScratchpadSingleFlight<T>(
  syncKey: string,
  task: () => Promise<T>,
): Promise<T> {
  return singleFlightRunner.run(syncKey, task);
}

export function hasScratchpadInflight(syncKey: string): boolean {
  return singleFlightRunner.hasInFlight(syncKey);
}

export function waitForScratchpadInflight(syncKey: string): Promise<void> {
  return singleFlightRunner.waitForInFlight(syncKey);
}

export function subscribeSameTabScratchpadVault(
  storageKey: string,
  listener: SameTabScratchpadVaultListener,
): () => void {
  let set = sameTabListenersByKey.get(storageKey);
  if (!set) {
    set = new Set();
    sameTabListenersByKey.set(storageKey, set);
  }
  set.add(listener);
  return () => {
    const cur = sameTabListenersByKey.get(storageKey);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) sameTabListenersByKey.delete(storageKey);
  };
}

export function notifySameTabScratchpadVault(
  event: SameTabScratchpadVaultEvent,
  excludeListener?: SameTabScratchpadVaultListener | undefined,
): void {
  const listeners = sameTabListenersByKey.get(event.storageKey);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    if (listener !== excludeListener) listener(event);
  }
}

export async function writeScratchpadVaultAndNotify(
  storageKey: string,
  version: StoredScratchVersion,
  confirmedMutationId?: string | undefined,
  excludeListener?: SameTabScratchpadVaultListener | undefined,
): Promise<boolean> {
  const rawEnvelope = JSON.stringify(version);
  const writePromise = inkDraftVault.write(storageKey, rawEnvelope, {
    parsedHint: buildScratchpadVaultHint(version),
  });
  notifySameTabScratchpadVault(
    { storageKey, rawEnvelope, version, confirmedMutationId },
    excludeListener,
  );
  return await writePromise;
}

export function resetScratchpadInflightForTest(): void {
  singleFlightRunner.clear();
  sameTabListenersByKey.clear();
}

export async function readScratchpadCloud(
  runId: RunId,
  nodeId: string,
  signal: AbortSignal,
  client?: OwnClassKernelClient | undefined,
): Promise<StoredScratchVersion> {
  const res = await resolveScratchpadClient(client).getScratchDraft(runId, nodeId, { signal });
  if (!res.ok) {
    throw new Error(res.error.message || 'Scratch draft unavailable');
  }
  const { revision, document, rawDocument } = res.value;
  const resolvedDoc =
    document !== null
      ? document
      : rawDocument !== null && rawDocument !== undefined
        ? repairNoteDoc(rawDocument).doc
        : BLANK_SCRATCHPAD_DOC;
  return { revision, document: resolvedDoc };
}

export async function writeScratchpadCloud(
  runId: RunId,
  nodeId: string,
  version: StoredScratchVersion,
  signal: AbortSignal,
  client?: OwnClassKernelClient | undefined,
): Promise<WriteScratchpadCloudResult> {
  const effectiveClient = resolveScratchpadClient(client);
  const res = await effectiveClient.putScratchDraft(runId, nodeId, {
    expectedRevision: version.revision,
    ...(version.mutationId !== undefined ? { mutationId: version.mutationId } : {}),
    document: version.document,
    signal,
  });
  if (!res.ok) {
    throw new Error(res.error.message || 'Scratch draft save failed');
  }
  if (res.value.status === 'saved') {
    return { kind: 'saved', revision: res.value.newRevision, document: version.document };
  }
  if (res.value.status === 'denied') {
    return {
      kind: 'denied',
      deniedKind: res.value.deniedKind,
      status: res.value.httpStatus,
    };
  }
  return {
    kind: 'conflict',
    remote: await readScratchpadCloud(runId, nodeId, signal, effectiveClient),
  };
}
