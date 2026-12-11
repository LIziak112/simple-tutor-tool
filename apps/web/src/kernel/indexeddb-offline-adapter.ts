import type { ClientTombstoneSignal, ScopeKey } from '@ownclass/workspace-shell/core';
import { ActorOpaqueIdSchema, RunIdSchema, ScopeKeySchema } from '@ownclass/workspace-shell/core';
import type { OfflineSaveResult, StoredDraftRecord } from '@ownclass/workspace-shell';
import { z } from 'zod';

export const OFFLINE_IDB_NAME = 'ownclass_plane3_offline_v2';
export const OFFLINE_IDB_VERSION = 2;
export const STORE_DRAFTS = 'drafts';
export const STORE_TOMBSTONES = 'tombstones';
export const STORE_BASE_IMAGES = 'base_images';
export const STORE_VAULT_KV = 'ink_vault_kv';
const TOMBSTONE_CHANNEL = 'ownclass_plane3_tombstone_sync';

let offlineStore: BrowserIndexedDbOfflineStore | undefined;
let offlineStoreFactory: IDBFactory | undefined;

function ignoreRestrictedStorageError(): void {
  // 受限隐私模式或已关闭数据库上的后台清理与关闭操作无需中断前台流程
}

export function hasVaultKvTransactionSupport(db: IDBDatabase | null | undefined): db is IDBDatabase {
  if (!db || typeof db.transaction !== 'function') return false;
  if (!db.objectStoreNames || typeof db.objectStoreNames.contains !== 'function') return true;
  return db.objectStoreNames.contains(STORE_VAULT_KV);
}

export function getBrowserOfflineStore(): BrowserIndexedDbOfflineStore | undefined {
  if (typeof indexedDB === 'undefined' || indexedDB === null) return undefined;
  if (offlineStore && offlineStoreFactory !== indexedDB) {
    offlineStore.close();
    offlineStore = undefined;
  }
  if (!offlineStore) {
    offlineStoreFactory = indexedDB;
    offlineStore = new BrowserIndexedDbOfflineStore();
  }
  return offlineStore;
}

export function resetBrowserOfflineStoreForTest(): void {
  if (offlineStore) {
    offlineStore.close();
    offlineStore = undefined;
  }
  offlineStoreFactory = undefined;
}

export function purgeBrowserOfflineTombstone(signal: ClientTombstoneSignal): void {
  const store = getBrowserOfflineStore();
  if (!store) return;
  void store.applyTombstonePurge(signal).catch(ignoreRestrictedStorageError);
}

const originSchema: z.ZodType<StoredDraftRecord['meta']> = z.object({
  runId: RunIdSchema, learnerOpaqueId: ActorOpaqueIdSchema, originErasureSeq: z.int().nonnegative(),
});
const draftSchema: z.ZodType<StoredDraftRecord> = z.object({
  scopeKey: ScopeKeySchema, draft: z.unknown(), meta: originSchema,
  sharedBaseImageId: z.string().min(1).optional(),
}).transform(({ sharedBaseImageId, ...record }) => ({
  ...record, ...(sharedBaseImageId === undefined ? {} : { sharedBaseImageId }),
}));
const runSignal = z.object({ kind: z.literal('run_erased'), runId: RunIdSchema });
const subjectSignal = z.object({
  kind: z.literal('subject_erased'), learnerOpaqueId: ActorOpaqueIdSchema, erasedThroughSeq: z.int().nonnegative(),
});
const tombstoneSignal = z.discriminatedUnion('kind', [runSignal, subjectSignal]);
const tombstoneMessage = z.object({ type: z.literal('tombstone_applied'), signal: tombstoneSignal });
const runTombstone = runSignal.extend({ key: z.string() }).optional();
const subjectTombstone = subjectSignal.extend({ key: z.string() }).optional();
const baseImage = z.object({ imageId: z.string(), data: z.unknown(), refCount: z.int().nonnegative() }).optional();

export function appliesOfflineTombstone(signal: ClientTombstoneSignal, meta: StoredDraftRecord['meta']): boolean {
  return signal.kind === 'run_erased' ? meta.runId === signal.runId
    : meta.learnerOpaqueId === signal.learnerOpaqueId && meta.originErasureSeq <= signal.erasedThroughSeq;
}

export function idbReqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

export function idbTxDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function abortQuietly(tx: IDBTransaction): void {
  tx.onabort = () => {};
  tx.onerror = () => {};
  try {
    tx.abort();
  } catch {
    // Ignore if transaction already finished
  }
}

/**
 * Browser-native IndexedDB transactional offline store (W-A5 / W-7, P2-9 & PR-8 InkDraftVault hardened):
 * - Single readwrite transaction across `drafts`, `tombstones`, `base_images`, and `ink_vault_kv`
 * - Exposes cached synchronous `IDBDatabase` handle (`getSyncDatabase`) so teardown / pagehide
 *   can commit write-through ink & draft mutations synchronously in the unmount call stack
 */
export class BrowserIndexedDbOfflineStore {
  private readonly dbPromise: Promise<IDBDatabase>;
  private syncDb: IDBDatabase | null = null;
  private readonly channel: BroadcastChannel | null;
  private readonly listeners = new Set<(signal: ClientTombstoneSignal) => void>();

  constructor(dbName = OFFLINE_IDB_NAME) {
    this.dbPromise = new Promise((resolve, reject) => {
      const openReq = indexedDB.open(dbName, OFFLINE_IDB_VERSION);
      openReq.onupgradeneeded = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains(STORE_DRAFTS)) {
          db.createObjectStore(STORE_DRAFTS, { keyPath: 'scopeKey' });
        }
        if (!db.objectStoreNames.contains(STORE_TOMBSTONES)) {
          db.createObjectStore(STORE_TOMBSTONES, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_BASE_IMAGES)) {
          db.createObjectStore(STORE_BASE_IMAGES, { keyPath: 'imageId' });
        }
        if (!db.objectStoreNames.contains(STORE_VAULT_KV)) {
          db.createObjectStore(STORE_VAULT_KV, { keyPath: 'key' });
        }
      };
      openReq.onsuccess = () => {
        const db = openReq.result;
        this.syncDb = db;
        if ('onversionchange' in db) {
          db.onversionchange = () => {
            this.syncDb = null;
            try {
              db.close();
            } catch {
              // Ignore close errors during version upgrade
            }
          };
        }
        resolve(db);
      };
      openReq.onerror = () => reject(openReq.error ?? new Error('Failed to open IndexedDB'));
    });
    void this.dbPromise.catch(ignoreRestrictedStorageError);

    this.channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(TOMBSTONE_CHANNEL) : null;
    if (this.channel) this.channel.onmessage = (event: MessageEvent<unknown>) => {
      const parsed = tombstoneMessage.safeParse(event.data);
      if (parsed.success) void this.applyTombstonePurge(parsed.data.signal, false).catch(ignoreRestrictedStorageError);
    };
  }

  getDatabase(): Promise<IDBDatabase> {
    return this.dbPromise;
  }

  getSyncDatabase(): IDBDatabase | null {
    return this.syncDb;
  }

  async clearAllVaultAndDraftStores(): Promise<void> {
    const db = await this.dbPromise;
    if (!db || typeof db.transaction !== 'function') return;
    const storeNames = [STORE_VAULT_KV, STORE_DRAFTS, STORE_BASE_IMAGES].filter((name) =>
      !db.objectStoreNames || typeof db.objectStoreNames.contains !== 'function'
        ? true
        : db.objectStoreNames.contains(name),
    );
    if (storeNames.length === 0) return;
    const tx = db.transaction(storeNames, 'readwrite');
    for (const name of storeNames) {
      tx.objectStore(name).clear();
    }
    await idbTxDone(tx);
  }

  onTombstone(listener: (signal: ClientTombstoneSignal) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async loadDraft(scopeKey: ScopeKey, origin?: StoredDraftRecord['meta'], legacyPrincipalId?: string): Promise<StoredDraftRecord | undefined> {
    const db = await this.dbPromise;
    const tx = db.transaction([STORE_DRAFTS, STORE_TOMBSTONES], origin ? 'readwrite' : 'readonly');
    const tombStore = tx.objectStore(STORE_TOMBSTONES);
    const draftStore = tx.objectStore(STORE_DRAFTS);

    const parsed = draftSchema.safeParse(await idbReqToPromise<unknown>(draftStore.get(scopeKey)));
    if (!parsed.success) {
      await idbTxDone(tx);
      return undefined;
    }
    const rec = parsed.data;
    const meta = origin ?? rec.meta;
    const legacy = rec.meta.originErasureSeq === 0 && rec.meta.learnerOpaqueId === legacyPrincipalId;
    if (rec.scopeKey !== scopeKey || rec.meta.runId !== meta.runId ||
      (!legacy && (rec.meta.learnerOpaqueId !== meta.learnerOpaqueId || rec.meta.originErasureSeq !== meta.originErasureSeq))) {
      await idbTxDone(tx);
      return undefined;
    }
    const runTomb = runTombstone.parse(await idbReqToPromise<unknown>(tombStore.get(`run:${meta.runId}`)));
    if (runTomb) {
      await idbTxDone(tx);
      return undefined;
    }
    const subjTomb = subjectTombstone.parse(await idbReqToPromise<unknown>(tombStore.get(`subj:${meta.learnerOpaqueId}`)));
    if (subjTomb && appliesOfflineTombstone(subjTomb, meta)) {
      await idbTxDone(tx);
      return undefined;
    }
    const trusted = { ...rec, meta };
    if (origin && legacy) draftStore.put(trusted);
    await idbTxDone(tx);
    return trusted;
  }

  async saveDraft(input: StoredDraftRecord): Promise<OfflineSaveResult> {
    const db = await this.dbPromise;
    const tx = db.transaction([STORE_DRAFTS, STORE_TOMBSTONES, STORE_BASE_IMAGES], 'readwrite');
    const tombStore = tx.objectStore(STORE_TOMBSTONES);
    const draftStore = tx.objectStore(STORE_DRAFTS);
    const imgStore = tx.objectStore(STORE_BASE_IMAGES);

    const runTomb = runTombstone.parse(await idbReqToPromise<unknown>(tombStore.get(`run:${input.meta.runId}`)));
    if (runTomb) {
      abortQuietly(tx);
      return { status: 'rejected_tombstoned', signal: { kind: 'run_erased', runId: input.meta.runId } };
    }

    const subjTomb = subjectTombstone.parse(await idbReqToPromise<unknown>(tombStore.get(`subj:${input.meta.learnerOpaqueId}`)));
    if (subjTomb && appliesOfflineTombstone(subjTomb, input.meta)) {
      abortQuietly(tx);
      return {
        status: 'rejected_tombstoned',
        signal: {
          kind: 'subject_erased',
          learnerOpaqueId: input.meta.learnerOpaqueId,
          erasedThroughSeq: subjTomb.erasedThroughSeq,
        },
      };
    }

    const previous = draftSchema.safeParse(await idbReqToPromise<unknown>(draftStore.get(input.scopeKey)));
    const prev = previous.success ? previous.data : undefined;
    if (prev?.sharedBaseImageId && prev.sharedBaseImageId !== input.sharedBaseImageId) {
      const oldImg = baseImage.parse(await idbReqToPromise<unknown>(imgStore.get(prev.sharedBaseImageId)));
      if (oldImg) {
        const nextCount = Math.max(0, oldImg.refCount - 1);
        if (nextCount === 0) imgStore.delete(prev.sharedBaseImageId);
        else imgStore.put({ ...oldImg, refCount: nextCount });
      }
    }
    if (input.sharedBaseImageId && prev?.sharedBaseImageId !== input.sharedBaseImageId) {
      const img = baseImage.parse(await idbReqToPromise<unknown>(imgStore.get(input.sharedBaseImageId)));
      if (img) {
        imgStore.put({ ...img, refCount: img.refCount + 1 });
      }
    }
    draftStore.put(input);
    await idbTxDone(tx);
    return { status: 'saved' };
  }

  async applyTombstonePurge(signal: ClientTombstoneSignal, broadcast = true): Promise<{
    readonly purgedScopes: readonly ScopeKey[];
    readonly freedBaseImages: readonly string[];
  }> {
    const db = await this.dbPromise;
    const tx = db.transaction([STORE_DRAFTS, STORE_TOMBSTONES, STORE_BASE_IMAGES], 'readwrite');
    const tombStore = tx.objectStore(STORE_TOMBSTONES);
    const draftStore = tx.objectStore(STORE_DRAFTS);
    const imgStore = tx.objectStore(STORE_BASE_IMAGES);

    if (signal.kind === 'run_erased') {
      tombStore.put({ key: `run:${signal.runId}`, kind: 'run_erased', runId: signal.runId });
    } else {
      const existing = subjectTombstone.parse(await idbReqToPromise<unknown>(tombStore.get(`subj:${signal.learnerOpaqueId}`)));
      const nextSeq = Math.max(existing?.erasedThroughSeq ?? -1, signal.erasedThroughSeq);
      signal = { ...signal, erasedThroughSeq: nextSeq };
      tombStore.put({
        key: `subj:${signal.learnerOpaqueId}`,
        kind: 'subject_erased',
        learnerOpaqueId: signal.learnerOpaqueId,
        erasedThroughSeq: nextSeq,
      });
    }

    const allDrafts = await idbReqToPromise<unknown[]>(draftStore.getAll());
    const purgedScopes: ScopeKey[] = [];
    const freedBaseImages: string[] = [];

    for (const raw of allDrafts) {
      const parsed = draftSchema.safeParse(raw);
      if (!parsed.success || !appliesOfflineTombstone(signal, parsed.data.meta)) continue;
      const rec = parsed.data;

      draftStore.delete(rec.scopeKey);
      purgedScopes.push(rec.scopeKey);
      if (rec.sharedBaseImageId) {
        const img = baseImage.safeParse(await idbReqToPromise<unknown>(imgStore.get(rec.sharedBaseImageId)));
        if (img.success && img.data) {
          const nextCount = Math.max(0, img.data.refCount - 1);
          if (nextCount === 0) {
            imgStore.delete(rec.sharedBaseImageId);
            freedBaseImages.push(rec.sharedBaseImageId);
          } else {
            imgStore.put({ ...img.data, refCount: nextCount });
          }
        }
      }
    }

    await idbTxDone(tx);
    for (const listen of this.listeners) listen(signal);
    if (broadcast) this.channel?.postMessage({ type: 'tombstone_applied', signal });
    return { purgedScopes, freedBaseImages };
  }

  close(): void {
    if (offlineStore === this) {
      offlineStore = undefined;
      offlineStoreFactory = undefined;
    }
    this.syncDb = null;
    this.channel?.close();
    this.listeners.clear();
    void this.dbPromise.then((db) => {
      if (db && typeof db.close === 'function') db.close();
    }).catch(ignoreRestrictedStorageError);
  }
}
