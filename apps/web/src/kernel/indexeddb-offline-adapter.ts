import type { ClientTombstoneSignal, ScopeKey } from '@ownclass/workspace-shell/core';
import { ActorOpaqueIdSchema, RunIdSchema, ScopeKeySchema } from '@ownclass/workspace-shell/core';
import type { OfflineSaveResult, StoredDraftRecord } from '@ownclass/workspace-shell';
import { z } from 'zod';

const DB_NAME = 'ownclass_plane3_offline_v2';
const DB_VERSION = 1;
const STORE_DRAFTS = 'drafts';
const STORE_TOMBSTONES = 'tombstones';
const STORE_BASE_IMAGES = 'base_images';
const TOMBSTONE_CHANNEL = 'ownclass_plane3_tombstone_sync';
let offlineStore: BrowserIndexedDbOfflineStore | undefined;

function ignoreRestrictedStorageError(): void {
  // 受限隐私模式或已关闭数据库上的后台清理与关闭操作无需中断前台流程
}

export function getBrowserOfflineStore(): BrowserIndexedDbOfflineStore | undefined {
  if (typeof indexedDB === 'undefined') return undefined;
  return (offlineStore ??= new BrowserIndexedDbOfflineStore());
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

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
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
 * Browser-native IndexedDB transactional offline store (W-A5 / W-7, P2-9 hardened):
 * - Single readwrite transaction across `drafts`, `tombstones`, and `base_images`
 * - Decrements previous baseImage refcount when a draft switches sharedBaseImageId
 * - Quietly absorbs intentional abort on tombstone hit & catches open error on close()
 */
export class BrowserIndexedDbOfflineStore {
  private readonly dbPromise: Promise<IDBDatabase>;
  private readonly channel: BroadcastChannel | null;
  private readonly listeners = new Set<(signal: ClientTombstoneSignal) => void>();

  constructor(dbName = DB_NAME) {
    this.dbPromise = new Promise((resolve, reject) => {
      const openReq = indexedDB.open(dbName, DB_VERSION);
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
      };
      openReq.onsuccess = () => resolve(openReq.result);
      openReq.onerror = () => reject(openReq.error ?? new Error('Failed to open IndexedDB'));
    });
    void this.dbPromise.catch(ignoreRestrictedStorageError);

    this.channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(TOMBSTONE_CHANNEL) : null;
    if (this.channel) this.channel.onmessage = (event: MessageEvent<unknown>) => {
      const parsed = tombstoneMessage.safeParse(event.data);
      if (parsed.success) void this.applyTombstonePurge(parsed.data.signal, false).catch(ignoreRestrictedStorageError);
    };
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

    const parsed = draftSchema.safeParse(await reqToPromise<unknown>(draftStore.get(scopeKey)));
    if (!parsed.success) {
      await txDone(tx);
      return undefined;
    }
    const rec = parsed.data;
    const meta = origin ?? rec.meta;
    const legacy = rec.meta.originErasureSeq === 0 && rec.meta.learnerOpaqueId === legacyPrincipalId;
    if (rec.scopeKey !== scopeKey || rec.meta.runId !== meta.runId ||
      (!legacy && (rec.meta.learnerOpaqueId !== meta.learnerOpaqueId || rec.meta.originErasureSeq !== meta.originErasureSeq))) {
      await txDone(tx);
      return undefined;
    }
    const runTomb = runTombstone.parse(await reqToPromise<unknown>(tombStore.get(`run:${meta.runId}`)));
    if (runTomb) {
      await txDone(tx);
      return undefined;
    }
    const subjTomb = subjectTombstone.parse(await reqToPromise<unknown>(tombStore.get(`subj:${meta.learnerOpaqueId}`)));
    if (subjTomb && appliesOfflineTombstone(subjTomb, meta)) {
      await txDone(tx);
      return undefined;
    }
    const trusted = { ...rec, meta };
    if (origin && legacy) draftStore.put(trusted);
    await txDone(tx);
    return trusted;
  }

  async saveDraft(input: StoredDraftRecord): Promise<OfflineSaveResult> {
    const db = await this.dbPromise;
    const tx = db.transaction([STORE_DRAFTS, STORE_TOMBSTONES, STORE_BASE_IMAGES], 'readwrite');
    const tombStore = tx.objectStore(STORE_TOMBSTONES);
    const draftStore = tx.objectStore(STORE_DRAFTS);
    const imgStore = tx.objectStore(STORE_BASE_IMAGES);

    const runTomb = runTombstone.parse(await reqToPromise<unknown>(tombStore.get(`run:${input.meta.runId}`)));
    if (runTomb) {
      abortQuietly(tx);
      return { status: 'rejected_tombstoned', signal: { kind: 'run_erased', runId: input.meta.runId } };
    }

    const subjTomb = subjectTombstone.parse(await reqToPromise<unknown>(tombStore.get(`subj:${input.meta.learnerOpaqueId}`)));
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

    const previous = draftSchema.safeParse(await reqToPromise<unknown>(draftStore.get(input.scopeKey)));
    const prev = previous.success ? previous.data : undefined;
    // P2-9 FIX: Decrement old sharedBaseImageId refcount when switching base images
    if (prev?.sharedBaseImageId && prev.sharedBaseImageId !== input.sharedBaseImageId) {
      const oldImg = baseImage.parse(await reqToPromise<unknown>(imgStore.get(prev.sharedBaseImageId)));
      if (oldImg) {
        const nextCount = Math.max(0, oldImg.refCount - 1);
        if (nextCount === 0) imgStore.delete(prev.sharedBaseImageId);
        else imgStore.put({ ...oldImg, refCount: nextCount });
      }
    }
    if (input.sharedBaseImageId && prev?.sharedBaseImageId !== input.sharedBaseImageId) {
      const img = baseImage.parse(await reqToPromise<unknown>(imgStore.get(input.sharedBaseImageId)));
      if (img) {
        imgStore.put({ ...img, refCount: img.refCount + 1 });
      }
    }
    draftStore.put(input);
    await txDone(tx);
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
      const existing = subjectTombstone.parse(await reqToPromise<unknown>(tombStore.get(`subj:${signal.learnerOpaqueId}`)));
      const nextSeq = Math.max(existing?.erasedThroughSeq ?? -1, signal.erasedThroughSeq);
      signal = { ...signal, erasedThroughSeq: nextSeq };
      tombStore.put({
        key: `subj:${signal.learnerOpaqueId}`,
        kind: 'subject_erased',
        learnerOpaqueId: signal.learnerOpaqueId,
        erasedThroughSeq: nextSeq,
      });
    }

    const allDrafts = await reqToPromise<unknown[]>(draftStore.getAll());
    const purgedScopes: ScopeKey[] = [];
    const freedBaseImages: string[] = [];

    for (const raw of allDrafts) {
      const parsed = draftSchema.safeParse(raw);
      if (!parsed.success || !appliesOfflineTombstone(signal, parsed.data.meta)) continue;
      const rec = parsed.data;

      draftStore.delete(rec.scopeKey);
      purgedScopes.push(rec.scopeKey);
      if (rec.sharedBaseImageId) {
        const img = baseImage.safeParse(await reqToPromise<unknown>(imgStore.get(rec.sharedBaseImageId)));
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

    await txDone(tx);
    for (const listen of this.listeners) listen(signal);
    if (broadcast) this.channel?.postMessage({ type: 'tombstone_applied', signal });
    return { purgedScopes, freedBaseImages };
  }

  close(): void {
    if (offlineStore === this) {
      offlineStore = undefined;
    }
    this.channel?.close();
    this.listeners.clear();
    void this.dbPromise.then((db) => db.close()).catch(ignoreRestrictedStorageError);
  }
}
