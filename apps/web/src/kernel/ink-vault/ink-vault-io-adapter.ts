import {
  type DraftScopeMeta,
  getBrowserOfflineStore,
  hasObjectStoreSupport,
  hasVaultKvTransactionSupport,
  hydrateTombstoneMirrorRows,
  idbReqToPromise,
  idbTxDone,
  parseDraftScopeMeta,
  STORE_TOMBSTONES,
  STORE_VAULT_KV,
} from '../indexeddb-offline-adapter.js';

export const LEGACY_INK_VAULT_PREFIXES = [
  'ownclass:formal-answer:v1:',
  'ownclass:formal-ink-height:v1:',
  'ownclass:correction-pad:v1:',
  'ownclass:scratchpad:v1:',
  'ownclass:question-ink:v1:',
] as const;

const VAULT_BROADCAST_CHANNEL = 'ownclass_ink_draft_vault_v1';

export interface PersistedVaultRecord {
  readonly key: string;
  readonly value: string;
  readonly updatedAt?: number;
  readonly meta?: DraftScopeMeta;
}

export type VaultBroadcastPayload =
  | { readonly type: 'set'; readonly key: string; readonly value: string }
  | { readonly type: 'remove'; readonly key: string }
  | { readonly type: 'clear' };

type VaultBroadcastMessage =
  | { readonly type: 'set'; readonly tabId: string; readonly key: string; readonly value: string }
  | { readonly type: 'remove'; readonly tabId: string; readonly key: string }
  | { readonly type: 'clear'; readonly tabId: string };

export function parseVaultRecord(raw: unknown): PersistedVaultRecord | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.key !== 'string' || r.key.length === 0 || typeof r.value !== 'string') return null;
  if (r.updatedAt !== undefined && (typeof r.updatedAt !== 'number' || !Number.isFinite(r.updatedAt))) {
    return null;
  }
  const meta = parseDraftScopeMeta(r.meta);
  return {
    key: r.key,
    value: r.value,
    ...(r.updatedAt !== undefined ? { updatedAt: r.updatedAt } : {}),
    ...(meta ? { meta } : {}),
  };
}

function parseVaultBroadcast(raw: unknown): VaultBroadcastMessage | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.tabId !== 'string') return null;
  if (r.type === 'set' && typeof r.key === 'string' && typeof r.value === 'string') {
    return { type: 'set', tabId: r.tabId, key: r.key, value: r.value };
  }
  if (r.type === 'remove' && typeof r.key === 'string') {
    return { type: 'remove', tabId: r.tabId, key: r.key };
  }
  if (r.type === 'clear') {
    return { type: 'clear', tabId: r.tabId };
  }
  return null;
}

export function isLegacyVaultStorageKey(key: string): boolean {
  return LEGACY_INK_VAULT_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function makeTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tab_${Math.random().toString(36).slice(2)}`;
}

/**
 * Cross-tab BroadcastChannel bridge for `InkDraftVault` memory mirror invalidation.
 */
export class VaultBroadcastBridge {
  private readonly tabId = makeTabId();
  private channel: BroadcastChannel | null = null;

  constructor(private readonly onRemoteMessage: (payload: VaultBroadcastPayload) => void) {}

  ensureOpen(): void {
    if (this.channel || typeof BroadcastChannel === 'undefined') return;
    try {
      const ch = new BroadcastChannel(VAULT_BROADCAST_CHANNEL);
      ch.onmessage = (event: MessageEvent<unknown>) => {
        const msg = parseVaultBroadcast(event.data);
        if (!msg || msg.tabId === this.tabId) return;
        if (msg.type === 'set') {
          this.onRemoteMessage({ type: 'set', key: msg.key, value: msg.value });
        } else if (msg.type === 'remove') {
          this.onRemoteMessage({ type: 'remove', key: msg.key });
        } else {
          this.onRemoteMessage({ type: 'clear' });
        }
      };
      this.channel = ch;
    } catch {
      this.channel = null;
    }
  }

  post(payload: VaultBroadcastPayload): void {
    this.ensureOpen();
    try {
      this.channel?.postMessage({ ...payload, tabId: this.tabId });
    } catch {
      // Ignore closed or restricted BroadcastChannel
    }
  }

  close(): void {
    if (!this.channel) return;
    try {
      this.channel.close();
    } catch {
      // Ignore channel close errors
    }
    this.channel = null;
  }
}

/**
 * Legacy `window.localStorage` read-once & cleanup adapter for migrating pre-vault keys.
 */
export function scanLegacyVaultLocalStorage(
  prefixFilter?: string,
): ReadonlyArray<{ readonly key: string; readonly value: string }> {
  if (typeof window === 'undefined') return [];
  let storage: Storage;
  try {
    storage = window.localStorage;
  } catch {
    return [];
  }
  const matched: Array<{ readonly key: string; readonly value: string }> = [];
  try {
    const len = storage.length;
    for (let i = 0; i < len; i += 1) {
      const k = storage.key(i);
      if (!k || !isLegacyVaultStorageKey(k)) continue;
      if (prefixFilter && !k.startsWith(prefixFilter)) continue;
      const val = storage.getItem(k);
      if (val !== null) {
        matched.push({ key: k, value: val });
      }
    }
  } catch {
    return [];
  }
  return matched;
}

export function readSingleLegacyVaultLocalStorageKey(key: string): string | null {
  if (!isLegacyVaultStorageKey(key) || typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function removeLegacyVaultLocalStorageKey(key: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore restricted removeItem
  }
}

export function wipeAllLegacyVaultLocalStorageKeys(): void {
  if (typeof window === 'undefined') return;
  try {
    const storage = window.localStorage;
    const toRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && isLegacyVaultStorageKey(k)) toRemove.push(k);
    }
    for (const k of toRemove) storage.removeItem(k);
  } catch {
    // Ignore restricted localStorage
  }
}

/**
 * Hydrates `TombstoneMirror` from `STORE_TOMBSTONES` and reads all persisted `STORE_VAULT_KV` records.
 */
export async function hydrateVaultRecordsAndTombstonesFromIdb(
  isCancelled: () => boolean,
): Promise<ReadonlyArray<PersistedVaultRecord>> {
  const store = getBrowserOfflineStore();
  if (!store) return [];
  try {
    const db = await store.getDatabase();
    if (isCancelled()) return [];
    if (hasObjectStoreSupport(db, STORE_TOMBSTONES)) {
      const tombTx = db.transaction([STORE_TOMBSTONES], 'readonly');
      const tombDone = idbTxDone(tombTx);
      const tombRows = await idbReqToPromise<unknown[]>(tombTx.objectStore(STORE_TOMBSTONES).getAll());
      await tombDone;
      if (isCancelled()) return [];
      hydrateTombstoneMirrorRows(tombRows);
    }
    if (!hasVaultKvTransactionSupport(db)) return [];
    const tx = db.transaction([STORE_VAULT_KV], 'readonly');
    const txDone = idbTxDone(tx);
    const rows = await idbReqToPromise<unknown[]>(tx.objectStore(STORE_VAULT_KV).getAll());
    await txDone;
    if (isCancelled()) return [];
    const records: PersistedVaultRecord[] = [];
    for (const rawRow of rows) {
      const parsed = parseVaultRecord(rawRow);
      if (parsed) records.push(parsed);
    }
    return records;
  } catch {
    // Restricted or unavailable IDB degrades gracefully to write-through memory mirror
    return [];
  }
}

/**
 * Commits a single `STORE_VAULT_KV` put/delete transaction to IndexedDB.
 */
export async function commitSingleVaultRecordToIdb(
  db: IDBDatabase,
  key: string,
  value: string | null,
  meta: DraftScopeMeta | undefined,
): Promise<boolean> {
  if (!hasVaultKvTransactionSupport(db)) return false;
  const tx = db.transaction([STORE_VAULT_KV], 'readwrite');
  const kvStore = tx.objectStore(STORE_VAULT_KV);
  if (value === null) {
    kvStore.delete(key);
  } else {
    kvStore.put({
      key,
      value,
      updatedAt: Date.now(),
      ...(meta ? { meta } : {}),
    });
  }
  await idbTxDone(tx);
  return true;
}
