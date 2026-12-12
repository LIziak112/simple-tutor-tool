import {
  getBrowserOfflineStore,
  hasVaultKvTransactionSupport,
  idbReqToPromise,
  idbTxDone,
  resetBrowserOfflineStoreForTest,
  STORE_VAULT_KV,
} from '../indexeddb-offline-adapter.js';

export const LEGACY_INK_VAULT_PREFIXES = [
  'ownclass:formal-answer:v1:',
  'ownclass:formal-ink-height:v1:',
  'ownclass:formal-ink-bg:v1',
  'ownclass:correction-pad:v1:',
  'ownclass:scratchpad:v1:',
  'ownclass:question-ink:v1:',
] as const;

const VAULT_BROADCAST_CHANNEL = 'ownclass_ink_draft_vault_v1';

type VaultRecord = { key: string; value: string; updatedAt?: number };
type VaultBroadcastMessage =
  | { type: 'set'; tabId: string; key: string; value: string }
  | { type: 'remove'; tabId: string; key: string }
  | { type: 'clear'; tabId: string };

function parseVaultRecord(raw: unknown): VaultRecord | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.key !== 'string' || r.key.length === 0 || typeof r.value !== 'string') return null;
  if (r.updatedAt !== undefined && (typeof r.updatedAt !== 'number' || !Number.isFinite(r.updatedAt))) {
    return null;
  }
  return r.updatedAt === undefined
    ? { key: r.key, value: r.value }
    : { key: r.key, value: r.value, updatedAt: r.updatedAt };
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

export type VaultExternalChangeListener = (key: string | null, newValue: string | null) => void;
export type VaultWriteFaultInjector = (key: string, value: string | null) => Error | null | undefined;

function isLegacyVaultStorageKey(key: string): boolean {
  return LEGACY_INK_VAULT_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function makeTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tab_${Math.random().toString(36).slice(2)}`;
}

/**
 * Write-through memory mirror + async IndexedDB persistence + synchronous teardown flush (`IR-08a`).
 *
 * Timing invariants:
 * 1. Hydration Gate: `hydrateScope` / `ensureHydrated` resolves only after IndexedDB `ink_vault_kv`
 *    records and legacy `localStorage` migrations are loaded into `memoryMirror`, allowing callers
 *    to hold `'loading'` state and block stale cloud snapshots from overwriting unhydrated offline ink.
 * 2. In-Flight vs Failed Separation: `inFlightWrites` tracks pending async IDB transactions without
 *    flagging `failedWrites`; `await drainVaultWrites()` awaits all active IDB transactions on 0ms submit.
 * 3. Synchronous Teardown Commit: `flushSyncOnTeardown()` opens a `readwrite` transaction directly on
 *    the cached `IDBDatabase` reference inside the synchronous unmount / question-switch / `pagehide`
 *    call stack, completely immune to view-level `AbortController.abort()`.
 */
export class InkDraftVault {
  private readonly tabId = makeTabId();
  private readonly memoryMirror = new Map<string, string>();
  private readonly sessionTouchedKeys = new Set<string>();
  private readonly dirtyPendingSyncFlush = new Map<string, string | null>();
  private readonly writeSeqByKey = new Map<string, number>();
  private readonly persistedSeqByKey = new Map<string, number>();
  private writeSeq = 0;
  private readonly inFlightWrites = new Set<Promise<void>>();
  private readonly failedWrites = new Map<string, { readonly value: string | null; readonly seq: number }>();
  private readonly externalListeners = new Set<VaultExternalChangeListener>();
  private hydrationPromise: Promise<void> | null = null;
  private hydrated = false;
  private epoch = 0;
  private channel: BroadcastChannel | null = null;
  private lifecycleBound = false;
  private faultInjector: VaultWriteFaultInjector | null = null;
  private readFaultForTest: Error | null = null;

  constructor() {
    this.ensureLifecycleListeners();
  }

  private ensureLifecycleListeners(): void {
    if (this.lifecycleBound || typeof window === 'undefined') return;
    this.lifecycleBound = true;
    window.addEventListener('pagehide', () => {
      this.flushSyncOnTeardown();
    });
    window.addEventListener('online', () => {
      if (this.hasFailedWrites()) {
        void this.retryFailedWrites();
      }
    });
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          this.flushSyncOnTeardown();
        } else if (document.visibilityState === 'visible' && this.hasFailedWrites()) {
          void this.retryFailedWrites();
        }
      });
    }
    this.ensureBroadcastChannel();
  }

  private ensureBroadcastChannel(): void {
    if (this.channel || typeof BroadcastChannel === 'undefined') return;
    try {
      const ch = new BroadcastChannel(VAULT_BROADCAST_CHANNEL);
      ch.onmessage = (event: MessageEvent<unknown>) => {
        const msg = parseVaultBroadcast(event.data);
        if (!msg || msg.tabId === this.tabId) return;
        if (msg.type === 'set') {
          this.memoryMirror.set(msg.key, msg.value);
          this.notifyExternalListeners(msg.key, msg.value);
        } else if (msg.type === 'remove') {
          this.memoryMirror.delete(msg.key);
          this.notifyExternalListeners(msg.key, null);
        } else {
          this.memoryMirror.clear();
          this.notifyExternalListeners(null, null);
        }
      };
      this.channel = ch;
    } catch {
      this.channel = null;
    }
  }

  private broadcast(
    payload:
      | { readonly type: 'set'; readonly key: string; readonly value: string }
      | { readonly type: 'remove'; readonly key: string }
      | { readonly type: 'clear' },
  ): void {
    this.ensureBroadcastChannel();
    try {
      this.channel?.postMessage({ ...payload, tabId: this.tabId });
    } catch {
      // Ignore closed or restricted BroadcastChannel
    }
  }

  private notifyExternalListeners(key: string | null, newValue: string | null): void {
    for (const listener of this.externalListeners) {
      listener(key, newValue);
    }
  }

  subscribeExternalChanges(listener: VaultExternalChangeListener): () => void {
    this.ensureBroadcastChannel();
    this.externalListeners.add(listener);
    return () => {
      this.externalListeners.delete(listener);
    };
  }

  isHydrated(): boolean {
    return this.hydrated;
  }

  getInFlightWriteCount(): number {
    return this.inFlightWrites.size;
  }

  getFailedWriteKeys(): ReadonlyArray<string> {
    return [...this.failedWrites.keys()];
  }

  hasFailedWrites(): boolean {
    return this.failedWrites.size > 0;
  }

  /**
   * Seamlessly migrates legacy `ownclass:*` draft/ink keys out of `window.localStorage`
   * into `memoryMirror` + IndexedDB and deletes the legacy `localStorage` keys to reclaim quota.
   */
  migrateLegacyLocalStorage(prefixFilter?: string): void {
    if (typeof window === 'undefined') return;
    let storage: Storage;
    try {
      storage = window.localStorage;
    } catch {
      return;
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
      return;
    }
    for (const { key, value } of matched) {
      if (!this.memoryMirror.has(key) && !this.sessionTouchedKeys.has(key)) {
        this.memoryMirror.set(key, value);
        this.dirtyPendingSyncFlush.set(key, value);
        const seq = ++this.writeSeq;
        this.writeSeqByKey.set(key, seq);
        void this.persistToIdbAsync(key, value, seq, this.epoch, { recordFailure: false });
      }
      try {
        storage.removeItem(key);
      } catch {
        // Ignore restricted removeItem
      }
    }
  }

  private migrateSingleLegacyKeyIfPresent(key: string): void {
    if (this.memoryMirror.has(key) || this.sessionTouchedKeys.has(key) || !isLegacyVaultStorageKey(key)) {
      return;
    }
    if (typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(key);
      if (raw === null) return;
      this.memoryMirror.set(key, raw);
      this.dirtyPendingSyncFlush.set(key, raw);
      const seq = ++this.writeSeq;
      this.writeSeqByKey.set(key, seq);
      void this.persistToIdbAsync(key, raw, seq, this.epoch, { recordFailure: false });
      window.localStorage.removeItem(key);
    } catch {
      // Restricted localStorage in private mode — continue with memory/IDB
    }
  }

  tryHydrateSynchronously(): boolean {
    this.ensureLifecycleListeners();
    if (this.readFaultForTest) {
      throw this.readFaultForTest;
    }
    if (this.hydrated) {
      this.migrateLegacyLocalStorage();
      return true;
    }
    if (getBrowserOfflineStore() !== undefined) {
      return false;
    }
    this.migrateLegacyLocalStorage();
    this.hydrated = true;
    return true;
  }

  async ensureHydrated(): Promise<void> {
    this.ensureLifecycleListeners();
    if (this.readFaultForTest) {
      throw this.readFaultForTest;
    }
    if (this.hydrated) {
      this.migrateLegacyLocalStorage();
      return;
    }
    if (!this.hydrationPromise) {
      const capturedEpoch = this.epoch;
      this.hydrationPromise = (async () => {
        const store = getBrowserOfflineStore();
        if (store) {
          try {
            const db = await store.getDatabase();
            if (capturedEpoch !== this.epoch) return;
            if (hasVaultKvTransactionSupport(db)) {
              const tx = db.transaction([STORE_VAULT_KV], 'readonly');
              const kvStore = tx.objectStore(STORE_VAULT_KV);
              const rows = await idbReqToPromise<unknown[]>(kvStore.getAll());
              await idbTxDone(tx);
              if (capturedEpoch !== this.epoch) return;
              for (const rawRow of rows) {
                const parsed = parseVaultRecord(rawRow);
                if (!parsed) continue;
                if (!this.sessionTouchedKeys.has(parsed.key)) {
                  this.memoryMirror.set(parsed.key, parsed.value);
                }
              }
            }
          } catch {
            // Restricted or unavailable IDB degrades gracefully to write-through memory mirror
          }
        }
        if (capturedEpoch !== this.epoch) return;
        this.migrateLegacyLocalStorage();
        this.hydrated = true;
      })().finally(() => {
        if (capturedEpoch === this.epoch && !this.hydrated) {
          this.hydrationPromise = null;
        }
      });
    }
    await this.hydrationPromise;
    this.migrateLegacyLocalStorage();
  }

  async hydrateScope(_scope?: string): Promise<void> {
    await this.ensureHydrated();
  }

  /**
   * Synchronous O(1) read from write-through memory mirror (with one-shot legacy migration fallback).
   */
  readSync(key: string): string | undefined {
    this.migrateSingleLegacyKeyIfPresent(key);
    return this.memoryMirror.get(key);
  }

  hasSync(key: string): boolean {
    this.migrateSingleLegacyKeyIfPresent(key);
    return this.memoryMirror.has(key);
  }

  listEntriesByPrefix(prefix: string): Array<{
    readonly key: string;
    readonly suffix: string;
    readonly rawValue: string;
  }> {
    this.migrateLegacyLocalStorage(prefix);
    const out: Array<{ readonly key: string; readonly suffix: string; readonly rawValue: string }> = [];
    for (const [key, rawValue] of this.memoryMirror.entries()) {
      if (key.startsWith(prefix)) {
        out.push({ key, suffix: key.slice(prefix.length), rawValue });
      }
    }
    return out;
  }

  private trackWork<T>(promise: Promise<T>): Promise<T> {
    const voidWork = promise.then(
      () => undefined,
      () => undefined,
    );
    this.inFlightWrites.add(voidWork);
    void voidWork.finally(() => {
      this.inFlightWrites.delete(voidWork);
    });
    return promise;
  }

  private async persistToIdbAsync(
    key: string,
    value: string | null,
    seq: number,
    capturedEpoch: number,
    options: {
      readonly recordFailure: boolean;
      readonly rethrow?: boolean | undefined;
      readonly onSuccess?: (() => void) | undefined;
      readonly onFailure?: ((err: unknown) => void) | undefined;
    } = { recordFailure: true, rethrow: false },
  ): Promise<boolean> {
    const work = (async (): Promise<boolean> => {
      try {
        const injected = this.faultInjector?.(key, value);
        if (injected) throw injected;

        if (
          capturedEpoch !== this.epoch ||
          this.writeSeqByKey.get(key) !== seq ||
          (this.persistedSeqByKey.get(key) ?? 0) >= seq
        ) {
          if (
            capturedEpoch === this.epoch &&
            this.writeSeqByKey.get(key) === seq &&
            (this.persistedSeqByKey.get(key) ?? 0) >= seq
          ) {
            this.dirtyPendingSyncFlush.delete(key);
            this.failedWrites.delete(key);
            options.onSuccess?.();
          }
          return capturedEpoch === this.epoch;
        }

        const store = getBrowserOfflineStore();
        if (store) {
          const db = await store.getDatabase();
          if (capturedEpoch !== this.epoch) return false;
          if (
            this.writeSeqByKey.get(key) !== seq ||
            (this.persistedSeqByKey.get(key) ?? 0) >= seq
          ) {
            if (this.writeSeqByKey.get(key) === seq && (this.persistedSeqByKey.get(key) ?? 0) >= seq) {
              this.dirtyPendingSyncFlush.delete(key);
              this.failedWrites.delete(key);
              options.onSuccess?.();
            }
            return true;
          }
          if (hasVaultKvTransactionSupport(db)) {
            const tx = db.transaction([STORE_VAULT_KV], 'readwrite');
            const kvStore = tx.objectStore(STORE_VAULT_KV);
            if (value === null) {
              kvStore.delete(key);
            } else {
              kvStore.put({ key, value, updatedAt: Date.now() });
            }
            await idbTxDone(tx);
            if (capturedEpoch === this.epoch && (this.persistedSeqByKey.get(key) ?? 0) < seq) {
              this.persistedSeqByKey.set(key, seq);
            }
          }
        }

        if (capturedEpoch === this.epoch && this.writeSeqByKey.get(key) === seq) {
          this.dirtyPendingSyncFlush.delete(key);
          this.failedWrites.delete(key);
          options.onSuccess?.();
        }
        return true;
      } catch (err) {
        if (capturedEpoch === this.epoch && this.writeSeqByKey.get(key) === seq && options.recordFailure) {
          this.failedWrites.set(key, { value, seq });
          options.onFailure?.(err);
        }
        if (options.rethrow) throw err;
        return false;
      }
    })();

    return this.trackWork(work);
  }

  /**
   * Write-through update: updates `memoryMirror` synchronously in O(1), then commits
   * asynchronously to IndexedDB `ink_vault_kv` tracked in `inFlightWrites`.
   */
  write(
    key: string,
    value: string,
    callbacks?: {
      readonly onSuccess?: (() => void) | undefined;
      readonly onFailure?: ((err: unknown) => void) | undefined;
    },
  ): Promise<boolean> {
    this.ensureLifecycleListeners();
    this.sessionTouchedKeys.add(key);
    this.memoryMirror.set(key, value);
    this.dirtyPendingSyncFlush.set(key, value);
    this.failedWrites.delete(key);
    const seq = ++this.writeSeq;
    this.writeSeqByKey.set(key, seq);
    this.broadcast({ type: 'set', key, value });
    return this.persistToIdbAsync(key, value, seq, this.epoch, {
      recordFailure: true,
      rethrow: false,
      onSuccess: callbacks?.onSuccess,
      onFailure: callbacks?.onFailure,
    });
  }

  /**
   * Write-through + strict IDB durability check (rejects if IndexedDB commit fails).
   */
  async writeStrict(key: string, value: string): Promise<void> {
    this.ensureLifecycleListeners();
    this.sessionTouchedKeys.add(key);
    this.memoryMirror.set(key, value);
    this.dirtyPendingSyncFlush.set(key, value);
    this.failedWrites.delete(key);
    const seq = ++this.writeSeq;
    this.writeSeqByKey.set(key, seq);
    this.broadcast({ type: 'set', key, value });
    await this.persistToIdbAsync(key, value, seq, this.epoch, {
      recordFailure: true,
      rethrow: true,
    });
  }

  remove(key: string): Promise<boolean> {
    this.ensureLifecycleListeners();
    this.sessionTouchedKeys.add(key);
    this.memoryMirror.delete(key);
    this.dirtyPendingSyncFlush.set(key, null);
    this.failedWrites.delete(key);
    const seq = ++this.writeSeq;
    this.writeSeqByKey.set(key, seq);
    this.broadcast({ type: 'remove', key });
    return this.persistToIdbAsync(key, null, seq, this.epoch, {
      recordFailure: false,
      rethrow: false,
    });
  }

  /**
   * Awaits all in-flight IndexedDB writes (`IR-08a` Invariant 2: 0ms lift-pen -> submit).
   */
  async drainVaultWrites(): Promise<void> {
    while (this.inFlightWrites.size > 0) {
      await Promise.allSettled([...this.inFlightWrites]);
    }
  }

  /**
   * Retries any previously failed IndexedDB writes recorded in `failedWrites`.
   */
  async retryFailedWrites(entries?: ReadonlyMap<string, string>): Promise<boolean> {
    if (entries) {
      for (const [k, v] of entries) {
        const seq = ++this.writeSeq;
        this.sessionTouchedKeys.add(k);
        this.memoryMirror.set(k, v);
        this.writeSeqByKey.set(k, seq);
        this.dirtyPendingSyncFlush.set(k, v);
        this.failedWrites.set(k, { value: v, seq });
      }
    }
    if (this.failedWrites.size === 0) return true;
    const failedKeys = [...this.failedWrites.keys()];
    let allOk = true;
    for (const key of failedKeys) {
      const failed = this.failedWrites.get(key);
      if (!failed) continue;
      const currentSeq = this.writeSeqByKey.get(key) ?? failed.seq;
      if (currentSeq > failed.seq || (this.persistedSeqByKey.get(key) ?? 0) >= currentSeq) {
        this.failedWrites.delete(key);
        continue;
      }
      const latestValue = this.memoryMirror.has(key) ? (this.memoryMirror.get(key) ?? null) : null;
      this.dirtyPendingSyncFlush.set(key, latestValue);
      const ok = await this.persistToIdbAsync(key, latestValue, currentSeq, this.epoch, {
        recordFailure: true,
        rethrow: false,
      });
      if (!ok && this.writeSeqByKey.get(key) === currentSeq) {
        allOk = false;
      }
    }
    return allOk && this.failedWrites.size === 0;
  }

  /**
   * Synchronously initiates an IndexedDB `readwrite` transaction using the cached `IDBDatabase`
   * reference inside the unmount / question-switch / `pagehide` call stack (`IR-08a` Invariant 3).
   * Immune to view-level `AbortController.abort()`.
   */
  flushSyncOnTeardown(keyPrefix?: string): number {
    if (this.dirtyPendingSyncFlush.size === 0) return 0;
    const entries: Array<readonly [string, string | null, number]> = [];
    for (const [key, val] of this.dirtyPendingSyncFlush.entries()) {
      if (!keyPrefix || key.startsWith(keyPrefix)) {
        entries.push([key, val, this.writeSeqByKey.get(key) ?? this.writeSeq]);
      }
    }
    if (entries.length === 0) return 0;

    const db = getBrowserOfflineStore()?.getSyncDatabase() ?? null;
    if (!hasVaultKvTransactionSupport(db)) return 0;

    const capturedEpoch = this.epoch;
    try {
      const tx = db.transaction([STORE_VAULT_KV], 'readwrite');
      const kvStore = tx.objectStore(STORE_VAULT_KV);
      let committedCount = 0;
      const prevPersistedSeq = new Map<string, number | undefined>();
      for (const [key, value, seq] of entries) {
        if ((this.persistedSeqByKey.get(key) ?? 0) >= seq) continue;
        const injected = this.faultInjector?.(key, value);
        if (injected) throw injected;
        prevPersistedSeq.set(key, this.persistedSeqByKey.get(key));
        if (value === null) {
          kvStore.delete(key);
        } else {
          kvStore.put({ key, value, updatedAt: Date.now() });
        }
        this.persistedSeqByKey.set(key, seq);
        committedCount += 1;
      }
      for (const [key] of entries) {
        this.dirtyPendingSyncFlush.delete(key);
      }
      void this.trackWork(
        idbTxDone(tx)
          .then(() => {
            if (capturedEpoch !== this.epoch) return;
            for (const [key, , seq] of entries) {
              if (this.writeSeqByKey.get(key) === seq) {
                this.failedWrites.delete(key);
              }
            }
          })
          .catch(() => {
            if (capturedEpoch !== this.epoch) return;
            for (const [key, val, seq] of entries) {
              if (prevPersistedSeq.has(key) && this.persistedSeqByKey.get(key) === seq) {
                const prior = prevPersistedSeq.get(key);
                if (prior === undefined) this.persistedSeqByKey.delete(key);
                else this.persistedSeqByKey.set(key, prior);
              }
              if (this.writeSeqByKey.get(key) === seq) {
                this.failedWrites.set(key, { value: val, seq });
              }
            }
          }),
      );
      return committedCount;
    } catch {
      for (const [key, val, seq] of entries) {
        if (this.writeSeqByKey.get(key) === seq) {
          this.failedWrites.set(key, { value: val, seq });
        }
      }
      return 0;
    }
  }

  /**
   * Immediately wipes memory mirror, legacy localStorage keys, and IndexedDB stores on logout.
   */
  clearAllOnLogout(): void {
    this.epoch += 1;
    this.memoryMirror.clear();
    this.sessionTouchedKeys.clear();
    this.dirtyPendingSyncFlush.clear();
    this.writeSeqByKey.clear();
    this.persistedSeqByKey.clear();
    this.failedWrites.clear();
    this.hydrationPromise = null;
    this.hydrated = false;

    if (typeof window !== 'undefined') {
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

    this.broadcast({ type: 'clear' });
    const store = getBrowserOfflineStore();
    if (store) {
      void store.clearAllVaultAndDraftStores().catch(() => {
        // Ignore background close/restriction errors on logout
      });
    }
  }

  setFaultInjectorForTest(injector: VaultWriteFaultInjector | null): void {
    this.faultInjector = injector;
  }

  setReadFaultForTest(err: Error | null): void {
    this.readFaultForTest = err;
  }

  simulateExternalTabWriteForTest(key: string, value: string | null): void {
    if (value === null) {
      this.memoryMirror.delete(key);
    } else {
      this.memoryMirror.set(key, value);
    }
    this.notifyExternalListeners(key, value);
  }

  resetForTest(): void {
    this.epoch += 1;
    this.memoryMirror.clear();
    this.sessionTouchedKeys.clear();
    this.dirtyPendingSyncFlush.clear();
    this.writeSeqByKey.clear();
    this.persistedSeqByKey.clear();
    this.inFlightWrites.clear();
    this.failedWrites.clear();
    this.externalListeners.clear();
    this.hydrationPromise = null;
    this.hydrated = false;
    this.faultInjector = null;
    this.readFaultForTest = null;
    if (this.channel) {
      try {
        this.channel.close();
      } catch {
        // Ignore channel close errors
      }
      this.channel = null;
    }
    resetBrowserOfflineStoreForTest();
  }
}

export const inkDraftVault = new InkDraftVault();

export function clearInkDraftVaultOnLogout(): void {
  inkDraftVault.clearAllOnLogout();
}

export function resetInkDraftVaultForTest(): void {
  inkDraftVault.resetForTest();
}
