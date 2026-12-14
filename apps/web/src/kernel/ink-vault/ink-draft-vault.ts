import type { ClientTombstoneSignal } from '@ownclass/workspace-shell/core';
import {
  type DraftScopeMeta,
  getBrowserOfflineStore,
  hasVaultKvTransactionSupport,
  idbTxDone,
  isVaultEntryTombstoned,
  matchesVaultRecordTombstone,
  registerVaultTombstonePurgeHandler,
  resetBrowserOfflineStoreForTest,
  resolveVaultKeyMeta,
  STORE_VAULT_KV,
} from '../indexeddb-offline-adapter.js';
import {
  commitSingleVaultRecordToIdb,
  hydrateVaultRecordsAndTombstonesFromIdb,
  readSingleLegacyVaultLocalStorageKey,
  removeLegacyVaultLocalStorageKey,
  scanLegacyVaultLocalStorage,
  VaultBroadcastBridge,
  type VaultBroadcastPayload,
  wipeAllLegacyVaultLocalStorageKeys,
} from './ink-vault-io-adapter.js';

export interface VaultWriteOptions {
  readonly meta?: DraftScopeMeta | undefined;
  readonly coalesceMs?: number | undefined;
  readonly parsedHint?: unknown;
  readonly onSuccess?: (() => void) | undefined;
  readonly onFailure?: ((err: unknown) => void) | undefined;
}

export type VaultInternalLifecycleEvent =
  | {
      readonly type: 'write';
      readonly key: string;
      readonly value: string | null;
      readonly parsedHint?: unknown;
    }
  | {
      readonly type: 'idb_ack';
      readonly key: string;
    }
  | {
      readonly type: 'idb_fault';
      readonly key: string;
    }
  | {
      readonly type: 'external_tab_update';
      readonly key: string | null;
      readonly newValue: string | null;
    }
  | {
      readonly type: 'tombstone_purge';
      readonly purgedKeys: ReadonlyArray<string>;
    }
  | {
      readonly type: 'reset';
    };

export type VaultInternalLifecycleListener = (event: VaultInternalLifecycleEvent) => void;
export type VaultExternalChangeListener = (key: string | null, newValue: string | null) => void;
export type VaultWriteFaultInjector = (key: string, value: string | null) => Error | null | undefined;

interface PendingCoalescedWrite {
  readonly key: string;
  value: string;
  seq: number;
  readonly epoch: number;
  meta: DraftScopeMeta | undefined;
  timer: ReturnType<typeof setTimeout>;
  readonly promise: Promise<boolean>;
  readonly resolve: (ok: boolean) => void;
  readonly onSuccessList: Array<() => void>;
  latestOnFailure: ((err: unknown) => void) | undefined;
}

/**
 * Write-through memory mirror + async/coalesced IndexedDB persistence + synchronous teardown flush
 * + Domain 5 `TombstoneMirror` anti-resurrection + permanent internal lifecycle stream (`IR-08a` & PR-3).
 */
export class InkDraftVault {
  private readonly memoryMirror = new Map<string, string>();
  private readonly metaByKey = new Map<string, DraftScopeMeta>();
  private readonly sessionTouchedKeys = new Set<string>();
  private readonly dirtyPendingSyncFlush = new Map<string, string | null>();
  private readonly pendingCoalescedWrites = new Map<string, PendingCoalescedWrite>();
  private readonly writeSeqByKey = new Map<string, number>();
  private readonly persistedSeqByKey = new Map<string, number>();
  private writeSeq = 0;
  private readonly inFlightWrites = new Set<Promise<void>>();
  private readonly failedWrites = new Map<string, { readonly value: string | null; readonly seq: number }>();
  private readonly externalListeners = new Set<VaultExternalChangeListener>();
  private readonly permanentInternalSubscribers = new Set<VaultInternalLifecycleListener>();
  private hydrationPromise: Promise<void> | null = null;
  private hydrated = false;
  private epoch = 0;
  private lifecycleBound = false;
  private faultInjector: VaultWriteFaultInjector | null = null;
  private readFaultForTest: Error | null = null;
  private readonly broadcastBridge = new VaultBroadcastBridge((msg) => this.handleRemoteBroadcast(msg));

  constructor() {
    this.ensureLifecycleListeners();
    registerVaultTombstonePurgeHandler((signal) => {
      this.handleTombstonePurgeSync(signal);
    });
  }

  private handleRemoteBroadcast(msg: VaultBroadcastPayload): void {
    if (msg.type === 'set') {
      if (isVaultEntryTombstoned(msg.key, this.metaByKey.get(msg.key))) return;
      this.memoryMirror.set(msg.key, msg.value);
      this.emitInternal({ type: 'external_tab_update', key: msg.key, newValue: msg.value });
      this.notifyExternalListeners(msg.key, msg.value);
    } else if (msg.type === 'remove') {
      this.memoryMirror.delete(msg.key);
      this.metaByKey.delete(msg.key);
      this.emitInternal({ type: 'external_tab_update', key: msg.key, newValue: null });
      this.notifyExternalListeners(msg.key, null);
    } else {
      this.memoryMirror.clear();
      this.metaByKey.clear();
      this.emitInternal({ type: 'external_tab_update', key: null, newValue: null });
      this.notifyExternalListeners(null, null);
    }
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
    this.broadcastBridge.ensureOpen();
  }

  private emitInternal(event: VaultInternalLifecycleEvent): void {
    for (const subscriber of this.permanentInternalSubscribers) {
      subscriber(event);
    }
  }

  private notifyExternalListeners(key: string | null, newValue: string | null): void {
    for (const listener of this.externalListeners) {
      listener(key, newValue);
    }
  }

  private recordFailedWrite(key: string, value: string | null, seq: number): void {
    this.failedWrites.set(key, { value, seq });
    this.emitInternal({ type: 'idb_fault', key });
  }

  private clearFailedWriteAndAck(key: string): void {
    this.failedWrites.delete(key);
    this.emitInternal({ type: 'idb_ack', key });
  }

  private resolveEffectiveMeta(key: string, explicitMeta?: DraftScopeMeta | undefined): DraftScopeMeta | undefined {
    const resolved = explicitMeta ?? this.metaByKey.get(key) ?? resolveVaultKeyMeta(key);
    if (resolved) {
      this.metaByKey.set(key, resolved);
    }
    return resolved;
  }

  private cancelPendingCoalescedKey(key: string, resolveWith: boolean): PendingCoalescedWrite | undefined {
    const existing = this.pendingCoalescedWrites.get(key);
    if (!existing) return undefined;
    clearTimeout(existing.timer);
    this.pendingCoalescedWrites.delete(key);
    existing.resolve(resolveWith);
    return existing;
  }

  private flushSingleCoalescedWrite(key: string): void {
    const entry = this.pendingCoalescedWrites.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pendingCoalescedWrites.delete(key);
    if (entry.epoch !== this.epoch || isVaultEntryTombstoned(entry.key, entry.meta)) {
      this.dirtyPendingSyncFlush.delete(entry.key);
      entry.resolve(false);
      return;
    }
    this.broadcastBridge.post({ type: 'set', key: entry.key, value: entry.value });
    void this.persistToIdbAsync(entry.key, entry.value, entry.seq, entry.epoch, {
      recordFailure: true,
      rethrow: false,
      meta: entry.meta,
      onSuccess: () => {
        for (const fn of entry.onSuccessList) fn();
      },
      onFailure: entry.latestOnFailure,
    }).then(
      (ok) => entry.resolve(ok),
      () => entry.resolve(false),
    );
  }

  private flushAllCoalescedWritesNow(keyPrefix?: string): void {
    for (const key of [...this.pendingCoalescedWrites.keys()]) {
      if (!keyPrefix || key.startsWith(keyPrefix)) {
        this.flushSingleCoalescedWrite(key);
      }
    }
  }

  private handleTombstonePurgeSync(signal: ClientTombstoneSignal): void {
    const candidateKeys = new Set<string>([
      ...this.memoryMirror.keys(),
      ...this.dirtyPendingSyncFlush.keys(),
      ...this.pendingCoalescedWrites.keys(),
      ...this.failedWrites.keys(),
    ]);
    const purgedKeys: string[] = [];
    for (const key of candidateKeys) {
      if (!matchesVaultRecordTombstone(signal, key, this.metaByKey.get(key))) continue;
      this.cancelPendingCoalescedKey(key, false);
      this.memoryMirror.delete(key);
      this.metaByKey.delete(key);
      this.dirtyPendingSyncFlush.delete(key);
      this.failedWrites.delete(key);
      this.writeSeqByKey.delete(key);
      this.persistedSeqByKey.delete(key);
      purgedKeys.push(key);
    }
    if (purgedKeys.length > 0) {
      this.emitInternal({ type: 'tombstone_purge', purgedKeys });
      for (const key of purgedKeys) {
        this.notifyExternalListeners(key, null);
      }
    }
  }

  subscribePermanentInternal(listener: VaultInternalLifecycleListener): () => void {
    this.permanentInternalSubscribers.add(listener);
    return () => {
      this.permanentInternalSubscribers.delete(listener);
    };
  }

  subscribeExternalChanges(listener: VaultExternalChangeListener): () => void {
    this.broadcastBridge.ensureOpen();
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
   * Never imports entries matching `TombstoneMirror`.
   */
  migrateLegacyLocalStorage(prefixFilter?: string): void {
    const matched = scanLegacyVaultLocalStorage(prefixFilter);
    for (const { key, value } of matched) {
      const meta = this.resolveEffectiveMeta(key);
      if (
        !this.memoryMirror.has(key) &&
        !this.sessionTouchedKeys.has(key) &&
        !isVaultEntryTombstoned(key, meta)
      ) {
        this.memoryMirror.set(key, value);
        this.dirtyPendingSyncFlush.set(key, value);
        const seq = ++this.writeSeq;
        this.writeSeqByKey.set(key, seq);
        this.emitInternal({ type: 'write', key, value });
        void this.persistToIdbAsync(key, value, seq, this.epoch, { recordFailure: false, meta });
      }
      removeLegacyVaultLocalStorageKey(key);
    }
  }

  private migrateSingleLegacyKeyIfPresent(key: string): void {
    if (this.memoryMirror.has(key) || this.sessionTouchedKeys.has(key)) return;
    const raw = readSingleLegacyVaultLocalStorageKey(key);
    if (raw === null) return;
    const meta = this.resolveEffectiveMeta(key);
    if (!isVaultEntryTombstoned(key, meta)) {
      this.memoryMirror.set(key, raw);
      this.dirtyPendingSyncFlush.set(key, raw);
      const seq = ++this.writeSeq;
      this.writeSeqByKey.set(key, seq);
      this.emitInternal({ type: 'write', key, value: raw });
      void this.persistToIdbAsync(key, raw, seq, this.epoch, { recordFailure: false, meta });
    }
    removeLegacyVaultLocalStorageKey(key);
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
        const records = await hydrateVaultRecordsAndTombstonesFromIdb(() => capturedEpoch !== this.epoch);
        if (capturedEpoch !== this.epoch) return;
        for (const parsed of records) {
          const meta = this.resolveEffectiveMeta(parsed.key, parsed.meta);
          if (isVaultEntryTombstoned(parsed.key, meta)) continue;
          if (!this.sessionTouchedKeys.has(parsed.key)) {
            this.memoryMirror.set(parsed.key, parsed.value);
            this.emitInternal({ type: 'write', key: parsed.key, value: parsed.value });
          }
        }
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
      readonly meta?: DraftScopeMeta | undefined;
      readonly onSuccess?: (() => void) | undefined;
      readonly onFailure?: ((err: unknown) => void) | undefined;
    } = { recordFailure: true, rethrow: false },
  ): Promise<boolean> {
    const work = (async (): Promise<boolean> => {
      try {
        const injected = this.faultInjector?.(key, value);
        if (injected) throw injected;

        const effectiveMeta = options.meta ?? this.metaByKey.get(key) ?? resolveVaultKeyMeta(key);
        if (value !== null && isVaultEntryTombstoned(key, effectiveMeta)) {
          this.dirtyPendingSyncFlush.delete(key);
          this.memoryMirror.delete(key);
          if (options.rethrow) throw new Error('Draft scope has been tombstoned');
          return false;
        }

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
            this.clearFailedWriteAndAck(key);
            options.onSuccess?.();
          }
          return capturedEpoch === this.epoch;
        }

        const store = getBrowserOfflineStore();
        if (store) {
          const db = await store.getDatabase();
          if (capturedEpoch !== this.epoch) return false;
          if (value !== null && isVaultEntryTombstoned(key, effectiveMeta)) {
            this.dirtyPendingSyncFlush.delete(key);
            this.memoryMirror.delete(key);
            if (options.rethrow) throw new Error('Draft scope has been tombstoned');
            return false;
          }
          if (
            this.writeSeqByKey.get(key) !== seq ||
            (this.persistedSeqByKey.get(key) ?? 0) >= seq
          ) {
            if (this.writeSeqByKey.get(key) === seq && (this.persistedSeqByKey.get(key) ?? 0) >= seq) {
              this.dirtyPendingSyncFlush.delete(key);
              this.clearFailedWriteAndAck(key);
              options.onSuccess?.();
            }
            return true;
          }
          const committed = await commitSingleVaultRecordToIdb(db, key, value, effectiveMeta);
          if (committed && capturedEpoch === this.epoch && (this.persistedSeqByKey.get(key) ?? 0) < seq) {
            this.persistedSeqByKey.set(key, seq);
          }
        }

        if (capturedEpoch === this.epoch && this.writeSeqByKey.get(key) === seq) {
          this.dirtyPendingSyncFlush.delete(key);
          this.clearFailedWriteAndAck(key);
          options.onSuccess?.();
        }
        return true;
      } catch (err) {
        if (capturedEpoch === this.epoch && this.writeSeqByKey.get(key) === seq && options.recordFailure) {
          this.recordFailedWrite(key, value, seq);
          options.onFailure?.(err);
        }
        if (options.rethrow) throw err;
        return false;
      }
    })();

    return this.trackWork(work);
  }

  /**
   * Write-through update: updates `memoryMirror` and `dirtyPendingSyncFlush` synchronously at `0ms` in O(1),
   * then commits immediately (`coalesceMs: 0` default) or coalesces rapid scalar keystrokes across `coalesceMs`
   * while tracking a deferred promise in `inFlightWrites` from `0ms`.
   */
  write(key: string, value: string, options?: VaultWriteOptions): Promise<boolean> {
    this.ensureLifecycleListeners();
    const meta = this.resolveEffectiveMeta(key, options?.meta);
    if (isVaultEntryTombstoned(key, meta)) {
      this.cancelPendingCoalescedKey(key, false);
      this.memoryMirror.delete(key);
      this.dirtyPendingSyncFlush.delete(key);
      return Promise.resolve(false);
    }

    this.sessionTouchedKeys.add(key);
    this.memoryMirror.set(key, value);
    this.dirtyPendingSyncFlush.set(key, value);
    this.failedWrites.delete(key);
    const seq = ++this.writeSeq;
    this.writeSeqByKey.set(key, seq);
    this.emitInternal({
      type: 'write',
      key,
      value,
      ...(options?.parsedHint !== undefined ? { parsedHint: options.parsedHint } : {}),
    });

    const coalesceMs = options?.coalesceMs ?? 0;
    if (coalesceMs > 0) {
      const existing = this.pendingCoalescedWrites.get(key);
      if (existing && existing.epoch === this.epoch) {
        clearTimeout(existing.timer);
        existing.value = value;
        existing.seq = seq;
        if (meta) existing.meta = meta;
        if (options?.onSuccess) existing.onSuccessList.push(options.onSuccess);
        if (options?.onFailure) existing.latestOnFailure = options.onFailure;
        existing.timer = setTimeout(() => {
          this.flushSingleCoalescedWrite(key);
        }, coalesceMs);
        return existing.promise;
      }

      let resolveDeferred!: (ok: boolean) => void;
      const deferredPromise = new Promise<boolean>((r) => {
        resolveDeferred = r;
      });
      void this.trackWork(deferredPromise);
      const timer = setTimeout(() => {
        this.flushSingleCoalescedWrite(key);
      }, coalesceMs);
      const entry: PendingCoalescedWrite = {
        key,
        value,
        seq,
        epoch: this.epoch,
        meta,
        timer,
        promise: deferredPromise,
        resolve: resolveDeferred,
        onSuccessList: options?.onSuccess ? [options.onSuccess] : [],
        latestOnFailure: options?.onFailure,
      };
      this.pendingCoalescedWrites.set(key, entry);
      return deferredPromise;
    }

    const superseded = this.cancelPendingCoalescedKey(key, true);
    this.broadcastBridge.post({ type: 'set', key, value });
    return this.persistToIdbAsync(key, value, seq, this.epoch, {
      recordFailure: true,
      rethrow: false,
      meta,
      onSuccess: () => {
        if (superseded) {
          for (const fn of superseded.onSuccessList) fn();
        }
        options?.onSuccess?.();
      },
      onFailure: options?.onFailure,
    });
  }

  /**
   * Write-through + strict IDB durability check (rejects if IndexedDB commit fails or tombstoned).
   */
  async writeStrict(
    key: string,
    value: string,
    options?: Pick<VaultWriteOptions, 'meta' | 'parsedHint'>,
  ): Promise<void> {
    this.ensureLifecycleListeners();
    const meta = this.resolveEffectiveMeta(key, options?.meta);
    if (isVaultEntryTombstoned(key, meta)) {
      this.cancelPendingCoalescedKey(key, false);
      this.memoryMirror.delete(key);
      this.dirtyPendingSyncFlush.delete(key);
      throw new Error('Draft scope has been tombstoned');
    }
    this.cancelPendingCoalescedKey(key, true);
    this.sessionTouchedKeys.add(key);
    this.memoryMirror.set(key, value);
    this.dirtyPendingSyncFlush.set(key, value);
    this.failedWrites.delete(key);
    const seq = ++this.writeSeq;
    this.writeSeqByKey.set(key, seq);
    this.emitInternal({
      type: 'write',
      key,
      value,
      ...(options?.parsedHint !== undefined ? { parsedHint: options.parsedHint } : {}),
    });
    this.broadcastBridge.post({ type: 'set', key, value });
    await this.persistToIdbAsync(key, value, seq, this.epoch, {
      recordFailure: true,
      rethrow: true,
      meta,
    });
  }

  remove(key: string): Promise<boolean> {
    this.ensureLifecycleListeners();
    this.cancelPendingCoalescedKey(key, true);
    this.sessionTouchedKeys.add(key);
    this.memoryMirror.delete(key);
    this.metaByKey.delete(key);
    this.dirtyPendingSyncFlush.set(key, null);
    this.failedWrites.delete(key);
    const seq = ++this.writeSeq;
    this.writeSeqByKey.set(key, seq);
    this.emitInternal({ type: 'write', key, value: null });
    this.broadcastBridge.post({ type: 'remove', key });
    return this.persistToIdbAsync(key, null, seq, this.epoch, {
      recordFailure: false,
      rethrow: false,
    });
  }

  /**
   * Immediately cancels pending coalesce timers and awaits all in-flight IndexedDB writes (`IR-08a` Invariant 2).
   */
  async drainVaultWrites(): Promise<void> {
    this.flushAllCoalescedWritesNow();
    while (this.inFlightWrites.size > 0 || this.pendingCoalescedWrites.size > 0) {
      this.flushAllCoalescedWritesNow();
      if (this.inFlightWrites.size > 0) {
        await Promise.allSettled([...this.inFlightWrites]);
      }
    }
  }

  /**
   * Retries any previously failed IndexedDB writes recorded in `failedWrites`.
   */
  async retryFailedWrites(entries?: ReadonlyMap<string, string>): Promise<boolean> {
    if (entries) {
      for (const [k, v] of entries) {
        const meta = this.resolveEffectiveMeta(k);
        if (isVaultEntryTombstoned(k, meta)) continue;
        const seq = ++this.writeSeq;
        this.sessionTouchedKeys.add(k);
        this.memoryMirror.set(k, v);
        this.writeSeqByKey.set(k, seq);
        this.dirtyPendingSyncFlush.set(k, v);
        this.emitInternal({ type: 'write', key: k, value: v });
        this.recordFailedWrite(k, v, seq);
      }
    }
    if (this.failedWrites.size === 0) return true;
    const failedKeys = [...this.failedWrites.keys()];
    let allOk = true;
    for (const key of failedKeys) {
      const failed = this.failedWrites.get(key);
      if (!failed) continue;
      const meta = this.resolveEffectiveMeta(key);
      if (failed.value !== null && isVaultEntryTombstoned(key, meta)) {
        this.failedWrites.delete(key);
        this.dirtyPendingSyncFlush.delete(key);
        this.memoryMirror.delete(key);
        continue;
      }
      const currentSeq = this.writeSeqByKey.get(key) ?? failed.seq;
      if (currentSeq > failed.seq || (this.persistedSeqByKey.get(key) ?? 0) >= currentSeq) {
        this.clearFailedWriteAndAck(key);
        continue;
      }
      const latestValue = this.memoryMirror.has(key) ? (this.memoryMirror.get(key) ?? null) : null;
      this.dirtyPendingSyncFlush.set(key, latestValue);
      const ok = await this.persistToIdbAsync(key, latestValue, currentSeq, this.epoch, {
        recordFailure: true,
        rethrow: false,
        meta,
      });
      if (!ok && this.writeSeqByKey.get(key) === currentSeq) {
        allOk = false;
      }
    }
    return allOk && this.failedWrites.size === 0;
  }

  /**
   * Synchronously cancels matching coalesce timers and initiates an IndexedDB `readwrite` transaction
   * using the cached `IDBDatabase` reference inside unmount / question-switch / `pagehide` (`IR-08a` Invariant 3),
   * while rejecting any entry matching `TombstoneMirror` in O(1) (`F-03`).
   */
  flushSyncOnTeardown(keyPrefix?: string): number {
    const db = getBrowserOfflineStore()?.getSyncDatabase() ?? null;
    if (!hasVaultKvTransactionSupport(db)) {
      this.flushAllCoalescedWritesNow(keyPrefix);
      return 0;
    }

    const cancelledCoalesced: PendingCoalescedWrite[] = [];
    for (const [k, pending] of [...this.pendingCoalescedWrites.entries()]) {
      if (!keyPrefix || k.startsWith(keyPrefix)) {
        clearTimeout(pending.timer);
        this.pendingCoalescedWrites.delete(k);
        if (!isVaultEntryTombstoned(k, pending.meta)) {
          this.broadcastBridge.post({ type: 'set', key: pending.key, value: pending.value });
          cancelledCoalesced.push(pending);
        } else {
          this.dirtyPendingSyncFlush.delete(k);
          this.memoryMirror.delete(k);
          pending.resolve(false);
        }
      }
    }

    if (this.dirtyPendingSyncFlush.size === 0) {
      for (const item of cancelledCoalesced) {
        for (const fn of item.onSuccessList) fn();
        item.resolve(true);
      }
      return 0;
    }

    const entries: Array<readonly [string, string | null, number, DraftScopeMeta | undefined]> = [];
    for (const [key, val] of [...this.dirtyPendingSyncFlush.entries()]) {
      if (keyPrefix && !key.startsWith(keyPrefix)) continue;
      const meta = this.resolveEffectiveMeta(key);
      if (val !== null && isVaultEntryTombstoned(key, meta)) {
        this.dirtyPendingSyncFlush.delete(key);
        this.memoryMirror.delete(key);
        continue;
      }
      entries.push([key, val, this.writeSeqByKey.get(key) ?? this.writeSeq, meta]);
    }
    if (entries.length === 0) {
      for (const item of cancelledCoalesced) {
        item.resolve(false);
      }
      return 0;
    }

    const capturedEpoch = this.epoch;
    try {
      const tx = db.transaction([STORE_VAULT_KV], 'readwrite');
      const kvStore = tx.objectStore(STORE_VAULT_KV);
      let committedCount = 0;
      const prevPersistedSeq = new Map<string, number | undefined>();
      for (const [key, value, seq, meta] of entries) {
        if ((this.persistedSeqByKey.get(key) ?? 0) >= seq) continue;
        const injected = this.faultInjector?.(key, value);
        if (injected) throw injected;
        prevPersistedSeq.set(key, this.persistedSeqByKey.get(key));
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
        this.persistedSeqByKey.set(key, seq);
        committedCount += 1;
      }
      for (const [key] of entries) {
        this.dirtyPendingSyncFlush.delete(key);
      }
      void this.trackWork(
        idbTxDone(tx)
          .then(() => {
            if (capturedEpoch !== this.epoch) {
              for (const item of cancelledCoalesced) item.resolve(false);
              return;
            }
            for (const [key, , seq] of entries) {
              if (this.writeSeqByKey.get(key) === seq) {
                this.clearFailedWriteAndAck(key);
              }
            }
            for (const item of cancelledCoalesced) {
              for (const fn of item.onSuccessList) fn();
              item.resolve(true);
            }
          })
          .catch((err) => {
            if (capturedEpoch !== this.epoch) {
              for (const item of cancelledCoalesced) item.resolve(false);
              return;
            }
            for (const [key, val, seq] of entries) {
              if (prevPersistedSeq.has(key) && this.persistedSeqByKey.get(key) === seq) {
                const prior = prevPersistedSeq.get(key);
                if (prior === undefined) this.persistedSeqByKey.delete(key);
                else this.persistedSeqByKey.set(key, prior);
              }
              if (this.writeSeqByKey.get(key) === seq) {
                this.recordFailedWrite(key, val, seq);
              }
            }
            for (const item of cancelledCoalesced) {
              item.latestOnFailure?.(err);
              item.resolve(false);
            }
          }),
      );
      return committedCount;
    } catch (err) {
      for (const [key, val, seq] of entries) {
        if (this.writeSeqByKey.get(key) === seq) {
          this.recordFailedWrite(key, val, seq);
        }
      }
      for (const item of cancelledCoalesced) {
        item.latestOnFailure?.(err);
        item.resolve(false);
      }
      return 0;
    }
  }

  /**
   * Immediately wipes memory mirror, legacy localStorage keys, and IndexedDB stores on logout.
   */
  clearAllOnLogout(): void {
    this.epoch += 1;
    for (const key of [...this.pendingCoalescedWrites.keys()]) {
      this.cancelPendingCoalescedKey(key, false);
    }
    this.memoryMirror.clear();
    this.metaByKey.clear();
    this.sessionTouchedKeys.clear();
    this.dirtyPendingSyncFlush.clear();
    this.writeSeqByKey.clear();
    this.persistedSeqByKey.clear();
    this.failedWrites.clear();
    this.hydrationPromise = null;
    this.hydrated = false;
    this.emitInternal({ type: 'reset' });

    wipeAllLegacyVaultLocalStorageKeys();
    this.broadcastBridge.post({ type: 'clear' });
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
      this.metaByKey.delete(key);
    } else {
      if (isVaultEntryTombstoned(key, this.metaByKey.get(key))) return;
      this.memoryMirror.set(key, value);
    }
    this.emitInternal({ type: 'external_tab_update', key, newValue: value });
    this.notifyExternalListeners(key, value);
  }

  resetForTest(): void {
    this.epoch += 1;
    for (const key of [...this.pendingCoalescedWrites.keys()]) {
      this.cancelPendingCoalescedKey(key, false);
    }
    this.memoryMirror.clear();
    this.metaByKey.clear();
    this.sessionTouchedKeys.clear();
    this.dirtyPendingSyncFlush.clear();
    this.writeSeqByKey.clear();
    this.persistedSeqByKey.clear();
    this.inFlightWrites.clear();
    this.failedWrites.clear();
    // NOTE: permanentInternalSubscribers is intentionally preserved across resetForTest();
    // subscribers clear their internal digest caches in response to `{ type: 'reset' }`.
    this.externalListeners.clear();
    this.hydrationPromise = null;
    this.hydrated = false;
    this.faultInjector = null;
    this.readFaultForTest = null;
    this.broadcastBridge.close();
    resetBrowserOfflineStoreForTest();
    this.emitInternal({ type: 'reset' });
  }
}

export const inkDraftVault = new InkDraftVault();

export function clearInkDraftVaultOnLogout(): void {
  inkDraftVault.clearAllOnLogout();
}

export function resetInkDraftVaultForTest(): void {
  inkDraftVault.resetForTest();
}
