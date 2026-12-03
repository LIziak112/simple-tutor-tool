import type { ActorOpaqueId, RunId } from '@learning-kernel/core';
import type { ClientTombstoneSignal, ScopeKey } from '@ownclass/workspace-shell/core';
import type { OfflineSaveResult, StoredDraftRecord } from '@ownclass/workspace-shell';

const DB_NAME = 'ownclass_plane3_offline_v2';
const DB_VERSION = 1;
const STORE_DRAFTS = 'drafts';
const STORE_TOMBSTONES = 'tombstones';
const STORE_BASE_IMAGES = 'base_images';
const TOMBSTONE_CHANNEL = 'ownclass_plane3_tombstone_sync';

interface TombstoneRow {
  readonly key: string;
  readonly kind: 'run_erased' | 'subject_erased';
  readonly runId?: RunId;
  readonly learnerOpaqueId?: ActorOpaqueId;
  readonly erasedThroughSeq?: number;
}

interface BaseImageRow {
  readonly imageId: string;
  readonly data: unknown;
  readonly refCount: number;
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

    this.channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(TOMBSTONE_CHANNEL) : null;
  }

  async loadDraft(scopeKey: ScopeKey): Promise<StoredDraftRecord | undefined> {
    const db = await this.dbPromise;
    const tx = db.transaction([STORE_DRAFTS, STORE_TOMBSTONES], 'readonly');
    const tombStore = tx.objectStore(STORE_TOMBSTONES);
    const draftStore = tx.objectStore(STORE_DRAFTS);

    const rec = (await reqToPromise(draftStore.get(scopeKey))) as StoredDraftRecord | undefined;
    if (!rec) {
      await txDone(tx);
      return undefined;
    }
    const runTomb = (await reqToPromise(tombStore.get(`run:${rec.meta.runId}`))) as TombstoneRow | undefined;
    if (runTomb) {
      await txDone(tx);
      return undefined;
    }
    const subjTomb = (await reqToPromise(tombStore.get(`subj:${rec.meta.learnerOpaqueId}`))) as TombstoneRow | undefined;
    if (
      subjTomb &&
      subjTomb.erasedThroughSeq !== undefined &&
      rec.meta.originErasureSeq <= subjTomb.erasedThroughSeq
    ) {
      await txDone(tx);
      return undefined;
    }
    await txDone(tx);
    return rec;
  }

  async saveDraft(input: StoredDraftRecord): Promise<OfflineSaveResult> {
    const db = await this.dbPromise;
    const tx = db.transaction([STORE_DRAFTS, STORE_TOMBSTONES, STORE_BASE_IMAGES], 'readwrite');
    const tombStore = tx.objectStore(STORE_TOMBSTONES);
    const draftStore = tx.objectStore(STORE_DRAFTS);
    const imgStore = tx.objectStore(STORE_BASE_IMAGES);

    const runTomb = (await reqToPromise(tombStore.get(`run:${input.meta.runId}`))) as TombstoneRow | undefined;
    if (runTomb) {
      abortQuietly(tx);
      return { status: 'rejected_tombstoned', signal: { kind: 'run_erased', runId: input.meta.runId } };
    }

    const subjTomb = (await reqToPromise(tombStore.get(`subj:${input.meta.learnerOpaqueId}`))) as TombstoneRow | undefined;
    if (subjTomb && subjTomb.erasedThroughSeq !== undefined && input.meta.originErasureSeq <= subjTomb.erasedThroughSeq) {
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

    const prev = (await reqToPromise(draftStore.get(input.scopeKey))) as StoredDraftRecord | undefined;
    // P2-9 FIX: Decrement old sharedBaseImageId refcount when switching base images
    if (prev?.sharedBaseImageId && prev.sharedBaseImageId !== input.sharedBaseImageId) {
      const oldImg = (await reqToPromise(imgStore.get(prev.sharedBaseImageId))) as BaseImageRow | undefined;
      if (oldImg) {
        const nextCount = Math.max(0, oldImg.refCount - 1);
        if (nextCount === 0) imgStore.delete(prev.sharedBaseImageId);
        else imgStore.put({ ...oldImg, refCount: nextCount });
      }
    }
    if (input.sharedBaseImageId && prev?.sharedBaseImageId !== input.sharedBaseImageId) {
      const img = (await reqToPromise(imgStore.get(input.sharedBaseImageId))) as BaseImageRow | undefined;
      if (img) {
        imgStore.put({ ...img, refCount: img.refCount + 1 });
      }
    }
    draftStore.put(input);
    await txDone(tx);
    return { status: 'saved' };
  }

  async applyTombstonePurge(signal: ClientTombstoneSignal): Promise<{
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
      const existing = (await reqToPromise(tombStore.get(`subj:${signal.learnerOpaqueId}`))) as TombstoneRow | undefined;
      const nextSeq = Math.max(existing?.erasedThroughSeq ?? -1, signal.erasedThroughSeq);
      tombStore.put({
        key: `subj:${signal.learnerOpaqueId}`,
        kind: 'subject_erased',
        learnerOpaqueId: signal.learnerOpaqueId,
        erasedThroughSeq: nextSeq,
      });
    }

    const allDrafts = (await reqToPromise(draftStore.getAll())) as StoredDraftRecord[];
    const purgedScopes: ScopeKey[] = [];
    const freedBaseImages: string[] = [];

    for (const rec of allDrafts) {
      const matched =
        (signal.kind === 'run_erased' && rec.meta.runId === signal.runId) ||
        (signal.kind === 'subject_erased' &&
          rec.meta.learnerOpaqueId === signal.learnerOpaqueId &&
          rec.meta.originErasureSeq <= signal.erasedThroughSeq);
      if (!matched) continue;

      draftStore.delete(rec.scopeKey);
      purgedScopes.push(rec.scopeKey);
      if (rec.sharedBaseImageId) {
        const img = (await reqToPromise(imgStore.get(rec.sharedBaseImageId))) as BaseImageRow | undefined;
        if (img) {
          const nextCount = Math.max(0, img.refCount - 1);
          if (nextCount === 0) {
            imgStore.delete(rec.sharedBaseImageId);
            freedBaseImages.push(rec.sharedBaseImageId);
          } else {
            imgStore.put({ ...img, refCount: nextCount });
          }
        }
      }
    }

    await txDone(tx);
    this.channel?.postMessage({ type: 'tombstone_applied', signal });
    return { purgedScopes, freedBaseImages };
  }

  close(): void {
    this.channel?.close();
    void this.dbPromise.then((db) => db.close()).catch(() => {});
  }
}
