import type { ActorOpaqueId, RunId } from '@learning-kernel/core';
import type { ClientTombstoneSignal, ScopeKey } from '@ownclass/workspace-shell/core';
import {
  type OfflineSaveResult,
  type StoredDraftRecord,
  TransactionalLocalOfflineStore,
} from '@ownclass/workspace-shell';

const DB_NAME = 'ownclass_plane3_offline_v2';
const DB_VERSION = 1;
const STORE_DRAFTS = 'drafts';
const STORE_TOMBSTONES = 'tombstones';
const STORE_BASE_IMAGES = 'base_images';
const TOMBSTONE_CHANNEL = 'ownclass_plane3_tombstone_sync';

export interface AnswerDraftOfflineStoragePort {
  loadDraft(scopeKey: ScopeKey): Promise<StoredDraftRecord | undefined>;
  listDraftsByPrefix(prefix: string): Promise<readonly StoredDraftRecord[]>;
  saveDraft(input: StoredDraftRecord): Promise<OfflineSaveResult>;
}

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
    // Transaction already finished
  }
}

export class BrowserIndexedDbOfflineStore implements AnswerDraftOfflineStoragePort {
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

  async listDraftsByPrefix(prefix: string): Promise<readonly StoredDraftRecord[]> {
    const db = await this.dbPromise;
    const tx = db.transaction([STORE_DRAFTS, STORE_TOMBSTONES], 'readonly');
    const tombStore = tx.objectStore(STORE_TOMBSTONES);
    const draftStore = tx.objectStore(STORE_DRAFTS);

    const range =
      prefix.length > 0 && typeof IDBKeyRange !== 'undefined'
        ? IDBKeyRange.bound(prefix, `${prefix}\uffff`)
        : undefined;
    const rows = (await reqToPromise(
      range ? draftStore.getAll(range) : draftStore.getAll()
    )) as StoredDraftRecord[];

    const visible: StoredDraftRecord[] = [];
    for (const rec of rows) {
      if (!rec.scopeKey.startsWith(prefix)) continue;
      const runTomb = (await reqToPromise(tombStore.get(`run:${rec.meta.runId}`))) as TombstoneRow | undefined;
      if (runTomb) continue;
      const subjTomb = (await reqToPromise(tombStore.get(`subj:${rec.meta.learnerOpaqueId}`))) as TombstoneRow | undefined;
      if (
        subjTomb &&
        subjTomb.erasedThroughSeq !== undefined &&
        rec.meta.originErasureSeq <= subjTomb.erasedThroughSeq
      ) {
        continue;
      }
      visible.push(rec);
    }
    await txDone(tx);
    return visible;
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

export class InMemoryAnswerDraftOfflineStore implements AnswerDraftOfflineStoragePort {
  private readonly inner = new TransactionalLocalOfflineStore();
  private readonly index = new Map<ScopeKey, StoredDraftRecord>();

  async loadDraft(scopeKey: ScopeKey): Promise<StoredDraftRecord | undefined> {
    const raw = await this.inner.loadDraft(scopeKey);
    if (raw === undefined) return undefined;
    return this.index.get(scopeKey);
  }

  async listDraftsByPrefix(prefix: string): Promise<readonly StoredDraftRecord[]> {
    const out: StoredDraftRecord[] = [];
    for (const [key, rec] of this.index.entries()) {
      if (!key.startsWith(prefix)) continue;
      const loaded = await this.inner.loadDraft(key);
      if (loaded !== undefined) {
        out.push(rec);
      }
    }
    return out;
  }

  async saveDraft(input: StoredDraftRecord): Promise<OfflineSaveResult> {
    const res = await this.inner.saveDraft(input);
    if (res.status === 'saved') {
      this.index.set(input.scopeKey, input);
    }
    return res;
  }

  async applyTombstonePurge(signal: ClientTombstoneSignal) {
    const res = await this.inner.applyTombstonePurge(signal);
    for (const k of res.purgedScopes) {
      this.index.delete(k);
    }
    return res;
  }
}

let sharedDefaultStore: AnswerDraftOfflineStoragePort | null = null;

export function getSharedOfflineDraftStore(): AnswerDraftOfflineStoragePort {
  if (!sharedDefaultStore) {
    sharedDefaultStore =
      typeof indexedDB !== 'undefined'
        ? new BrowserIndexedDbOfflineStore()
        : new InMemoryAnswerDraftOfflineStore();
  }
  return sharedDefaultStore;
}
