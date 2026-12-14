/**
 * Shared per-`storageKey` single-flight cloud `PUT` serializer + same-tab `inkDraftVault`
 * notification coordinator (`R5-F1` / `R6-F1` / `B-D2`).
 *
 * Ensures at most one cloud `PUT` is in flight per scratchpad draft across mounted/unmounted
 * `KernelScratchpadPanel` instances and background pre-submit `flushStoredScratchpadWithCircuitBreaker`
 * calls, while keeping any mounted panel's `localSnapshot` and `revision` monotonically aligned.
 */
import type { NoteDoc } from '@tutor/contract';
import { z } from 'zod';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';
import {
  BLANK_SCRATCHPAD_DOC,
  classifyScratchpadHttpFailure,
  repairNoteDoc,
  type ScratchpadDeniedKind,
  scratchDraftKey,
  type StoredScratchVersion,
} from './scratchpad-doc-repair.js';

const cloudReadSchema = z.object({
  ok: z.literal(true),
  value: z.object({
    revision: z.number().int().nonnegative(),
    document: z.unknown().nullable(),
  }),
});

const cloudWriteSchema = z.object({
  ok: z.literal(true),
  value: z.object({
    status: z.literal('saved'),
    newRevision: z.number().int().positive(),
  }),
});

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

const inFlightBySyncKey = new Map<string, Promise<unknown>>();
const sameTabListenersByKey = new Map<string, Set<SameTabScratchpadVaultListener>>();

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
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
  const prev = inFlightBySyncKey.get(syncKey);
  const run = prev ? prev.catch(() => undefined).then(task) : task();
  const tracked = run.finally(() => {
    if (inFlightBySyncKey.get(syncKey) === tracked) {
      inFlightBySyncKey.delete(syncKey);
    }
  });
  inFlightBySyncKey.set(syncKey, tracked);
  return run;
}

export function hasScratchpadInflight(syncKey: string): boolean {
  return inFlightBySyncKey.has(syncKey);
}

export async function waitForScratchpadInflight(syncKey: string): Promise<void> {
  while (inFlightBySyncKey.has(syncKey)) {
    await inFlightBySyncKey.get(syncKey)?.catch(() => undefined);
  }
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
  const writePromise = inkDraftVault.write(storageKey, rawEnvelope);
  notifySameTabScratchpadVault(
    { storageKey, rawEnvelope, version, confirmedMutationId },
    excludeListener,
  );
  return await writePromise;
}

export function resetScratchpadInflightForTest(): void {
  inFlightBySyncKey.clear();
  sameTabListenersByKey.clear();
}

export function scratchDraftUrl(runId: string, nodeId: string): string {
  return `/api/v3/scratch-drafts/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}`;
}

export async function readScratchpadCloud(
  url: string,
  signal: AbortSignal,
): Promise<StoredScratchVersion> {
  const response = await fetch(url, {
    headers: { 'x-portal': 'student' },
    credentials: 'include',
    signal,
  });
  if (!response.ok) throw new Error('Scratch draft unavailable');
  const { value } = cloudReadSchema.parse(await response.json());
  const repairedDoc =
    value.document !== null ? repairNoteDoc(value.document).doc : BLANK_SCRATCHPAD_DOC;
  return { revision: value.revision, document: repairedDoc };
}

export async function writeScratchpadCloud(
  url: string,
  version: StoredScratchVersion,
  signal: AbortSignal,
): Promise<WriteScratchpadCloudResult> {
  const cleanDoc = repairNoteDoc(version.document).doc;
  const response = await fetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-portal': 'student' },
    credentials: 'include',
    signal,
    body: JSON.stringify({
      expectedRevision: version.revision,
      mutationId: version.mutationId,
      document: cleanDoc,
    }),
  });
  if (!response.ok) {
    let errorCode: string | undefined;
    try {
      const errBody: unknown = await response.json();
      if (isPlainRecord(errBody) && typeof errBody['error'] === 'string') {
        errorCode = errBody['error'];
      }
    } catch {
      // Ignore non-JSON failure responses
    }
    const failureKind = classifyScratchpadHttpFailure(response.status, errorCode);
    if (failureKind === 'denied_access' || failureKind === 'denied_content') {
      return { kind: 'denied', deniedKind: failureKind, status: response.status };
    }
    if (failureKind === 'conflict') {
      return { kind: 'conflict', remote: await readScratchpadCloud(url, signal) };
    }
    throw new Error(`Scratch draft save failed (${response.status})`);
  }
  const { value } = cloudWriteSchema.parse(await response.json());
  return { kind: 'saved', revision: value.newRevision, document: cleanDoc };
}
