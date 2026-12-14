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

export type DraftScopeMeta = StoredDraftRecord['meta'];

const VAULT_PREFIX_FORMAL = 'ownclass:formal-answer:v1:';
const VAULT_PREFIX_FORMAL_HEIGHT = 'ownclass:formal-ink-height:v1:';
const VAULT_PREFIX_CORRECTION = 'ownclass:correction-pad:v1:';
const VAULT_PREFIX_SCRATCH = 'ownclass:scratchpad:v1:';
const VAULT_PREFIX_QUESTION_INK = 'ownclass:question-ink:v1:';

let offlineStore: BrowserIndexedDbOfflineStore | undefined;
let offlineStoreFactory: IDBFactory | undefined;

const localScopeMetaRegistry = new Map<string, DraftScopeMeta>();
const scopedRunMetaRegistry = new Map<string, DraftScopeMeta>();
const runMetaFallbackRegistry = new Map<string, DraftScopeMeta>();

const mirrorRunTombstones = new Set<string>();
const mirrorSubjectTombstones = new Map<string, number>();
let vaultTombstonePurgeHandler: ((signal: ClientTombstoneSignal) => void) | null = null;

function ignoreRestrictedStorageError(): void {
  // 受限隐私模式或已关闭数据库上的后台清理与关闭操作无需中断前台流程
}

export function hasObjectStoreSupport(
  db: IDBDatabase | null | undefined,
  storeName: string,
): db is IDBDatabase {
  if (!db || typeof db.transaction !== 'function') return false;
  if (!db.objectStoreNames || typeof db.objectStoreNames.contains !== 'function') return true;
  return db.objectStoreNames.contains(storeName);
}

export function hasVaultKvTransactionSupport(db: IDBDatabase | null | undefined): db is IDBDatabase {
  return hasObjectStoreSupport(db, STORE_VAULT_KV);
}

export const originMetaSchema: z.ZodType<DraftScopeMeta> = z.object({
  runId: RunIdSchema,
  learnerOpaqueId: ActorOpaqueIdSchema,
  originErasureSeq: z.int().nonnegative(),
});

export function parseDraftScopeMeta(raw: unknown): DraftScopeMeta | undefined {
  const parsed = originMetaSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function parseFiveTupleLocalScope(
  localScope: string,
): { readonly namespaceId: string; readonly principalId: string; readonly runId: string } | null {
  if (!localScope.startsWith('[')) return null;
  try {
    const tuple: unknown = JSON.parse(localScope);
    if (
      Array.isArray(tuple) &&
      tuple.length === 5 &&
      typeof tuple[0] === 'string' &&
      tuple[0].length > 0 &&
      typeof tuple[1] === 'string' &&
      tuple[1].length > 0 &&
      typeof tuple[2] === 'number' &&
      typeof tuple[3] === 'string' &&
      tuple[3].length > 0 &&
      typeof tuple[4] === 'number'
    ) {
      return { namespaceId: tuple[0], principalId: tuple[1], runId: tuple[3] };
    }
  } catch {
    // Ignore non-JSON synthetic test scope strings
  }
  return null;
}

export function registerLocalScopeTombstoneMeta(localScope: string, meta: DraftScopeMeta): void {
  const valid = parseDraftScopeMeta(meta);
  if (!valid || localScope.length === 0) return;
  localScopeMetaRegistry.set(localScope, valid);
  runMetaFallbackRegistry.set(valid.runId, valid);
  const parsed = parseFiveTupleLocalScope(localScope);
  if (parsed) {
    scopedRunMetaRegistry.set(`${parsed.namespaceId}|${parsed.principalId}|${valid.runId}`, valid);
  }
}

export function registerRunScopeTombstoneMeta(
  meta: DraftScopeMeta,
  scopeHint?: { readonly namespaceId?: string | undefined; readonly accountId?: string | undefined },
): void {
  const valid = parseDraftScopeMeta(meta);
  if (!valid) return;
  runMetaFallbackRegistry.set(valid.runId, valid);
  if (scopeHint?.namespaceId && scopeHint.accountId) {
    scopedRunMetaRegistry.set(`${scopeHint.namespaceId}|${scopeHint.accountId}|${valid.runId}`, valid);
  }
}

interface ExtractedVaultKeyInfo {
  readonly localScope?: string | undefined;
  readonly namespaceId?: string | undefined;
  readonly accountId?: string | undefined;
  readonly runId?: string | undefined;
  readonly hasStructuredRealRunTuple: boolean;
}

export function extractVaultKeyScopeInfo(key: string): ExtractedVaultKeyInfo {
  if (key.startsWith(VAULT_PREFIX_FORMAL)) {
    const rawSuffix = key.endsWith(':invalidated')
      ? key.slice(VAULT_PREFIX_FORMAL.length, -':invalidated'.length)
      : key.slice(VAULT_PREFIX_FORMAL.length);
    try {
      const tuple: unknown = JSON.parse(rawSuffix);
      if (Array.isArray(tuple) && typeof tuple[0] === 'string') {
        const five = parseFiveTupleLocalScope(tuple[0]);
        return {
          localScope: tuple[0],
          namespaceId: five?.namespaceId,
          accountId: five?.principalId,
          runId: five?.runId,
          hasStructuredRealRunTuple: five !== null,
        };
      }
    } catch {
      return { hasStructuredRealRunTuple: false };
    }
  } else if (key.startsWith(VAULT_PREFIX_SCRATCH)) {
    try {
      const tuple: unknown = JSON.parse(key.slice(VAULT_PREFIX_SCRATCH.length));
      if (Array.isArray(tuple) && typeof tuple[0] === 'string') {
        const five = parseFiveTupleLocalScope(tuple[0]);
        return {
          localScope: tuple[0],
          namespaceId: five?.namespaceId,
          accountId: five?.principalId,
          runId: five?.runId,
          hasStructuredRealRunTuple: five !== null,
        };
      }
    } catch {
      return { hasStructuredRealRunTuple: false };
    }
  } else if (key.startsWith(VAULT_PREFIX_QUESTION_INK)) {
    try {
      const tuple: unknown = JSON.parse(key.slice(VAULT_PREFIX_QUESTION_INK.length));
      if (Array.isArray(tuple) && typeof tuple[0] === 'string' && typeof tuple[1] === 'string') {
        const five = parseFiveTupleLocalScope(tuple[0]);
        return {
          localScope: tuple[0],
          namespaceId: five?.namespaceId,
          accountId: five?.principalId,
          runId: tuple[1],
          hasStructuredRealRunTuple: five !== null,
        };
      }
    } catch {
      return { hasStructuredRealRunTuple: false };
    }
  } else if (key.startsWith(VAULT_PREFIX_CORRECTION)) {
    try {
      const tuple: unknown = JSON.parse(key.slice(VAULT_PREFIX_CORRECTION.length));
      if (
        Array.isArray(tuple) &&
        tuple.length === 4 &&
        typeof tuple[0] === 'string' &&
        typeof tuple[1] === 'string' &&
        typeof tuple[2] === 'string'
      ) {
        return {
          namespaceId: tuple[0],
          accountId: tuple[1],
          runId: tuple[2],
          hasStructuredRealRunTuple: tuple[1].length > 0 && tuple[2].length > 0,
        };
      }
    } catch {
      return { hasStructuredRealRunTuple: false };
    }
  } else if (key.startsWith(VAULT_PREFIX_FORMAL_HEIGHT)) {
    const suffix = key.slice(VAULT_PREFIX_FORMAL_HEIGHT.length);
    if (suffix.startsWith('[')) {
      try {
        const tuple: unknown = JSON.parse(suffix);
        if (Array.isArray(tuple) && typeof tuple[0] === 'string') {
          const five = parseFiveTupleLocalScope(tuple[0]);
          if (five) {
            return {
              localScope: tuple[0],
              namespaceId: five.namespaceId,
              accountId: five.principalId,
              runId: five.runId,
              hasStructuredRealRunTuple: true,
            };
          }
          return {
            runId: tuple[0] !== 'unscoped' ? tuple[0] : undefined,
            hasStructuredRealRunTuple: false,
          };
        }
      } catch {
        return { hasStructuredRealRunTuple: false };
      }
    }
  }
  return { hasStructuredRealRunTuple: false };
}

export function resolveVaultKeyMeta(key: string): DraftScopeMeta | undefined {
  const info = extractVaultKeyScopeInfo(key);
  if (info.localScope) {
    const byScope = localScopeMetaRegistry.get(info.localScope);
    if (byScope) return byScope;
  }
  if (info.namespaceId && info.accountId && info.runId) {
    const byScopedRun = scopedRunMetaRegistry.get(`${info.namespaceId}|${info.accountId}|${info.runId}`);
    if (byScopedRun) return byScopedRun;
  }
  if (info.runId) {
    return runMetaFallbackRegistry.get(info.runId);
  }
  return undefined;
}

function keyContainsRunIdFallback(key: string, runId: string): boolean {
  if (runId.length === 0) return false;
  return key.includes(JSON.stringify(runId)) || key.includes(`:${runId}:`) || key.endsWith(`:${runId}`);
}

export function appliesOfflineTombstone(signal: ClientTombstoneSignal, meta: DraftScopeMeta): boolean {
  return signal.kind === 'run_erased'
    ? meta.runId === signal.runId
    : meta.learnerOpaqueId === signal.learnerOpaqueId && meta.originErasureSeq <= signal.erasedThroughSeq;
}

export function matchesVaultRecordTombstone(
  signal: ClientTombstoneSignal,
  key: string,
  explicitMeta?: DraftScopeMeta | undefined,
): boolean {
  const info = extractVaultKeyScopeInfo(key);
  const meta = explicitMeta ?? resolveVaultKeyMeta(key);
  if (signal.kind === 'run_erased') {
    if (meta?.runId === signal.runId) return true;
    if (info.runId === signal.runId) return true;
    return keyContainsRunIdFallback(key, signal.runId);
  }
  if (meta) {
    return appliesOfflineTombstone(signal, meta);
  }
  // Quarantine/evict unattributed pre-upgrade real-run keys when a subject erasure is applied
  return info.hasStructuredRealRunTuple;
}

export function isVaultEntryTombstoned(
  key: string,
  explicitMeta?: DraftScopeMeta | undefined,
): boolean {
  if (mirrorRunTombstones.size === 0 && mirrorSubjectTombstones.size === 0) {
    return false;
  }
  const info = extractVaultKeyScopeInfo(key);
  const meta = explicitMeta ?? resolveVaultKeyMeta(key);
  const effectiveRunId = meta?.runId ?? info.runId;
  if (effectiveRunId && mirrorRunTombstones.has(effectiveRunId)) {
    return true;
  }
  if (!effectiveRunId && mirrorRunTombstones.size > 0) {
    for (const erasedRunId of mirrorRunTombstones) {
      if (keyContainsRunIdFallback(key, erasedRunId)) return true;
    }
  }
  if (mirrorSubjectTombstones.size > 0) {
    if (meta) {
      const maxErasedSeq = mirrorSubjectTombstones.get(meta.learnerOpaqueId);
      if (maxErasedSeq !== undefined && meta.originErasureSeq <= maxErasedSeq) {
        return true;
      }
      return false;
    }
    if (info.hasStructuredRealRunTuple) {
      return true;
    }
  }
  return false;
}

export function getTombstoneMirrorSnapshot(): {
  readonly runTombstones: ReadonlySet<string>;
  readonly subjectTombstones: ReadonlyMap<string, number>;
} {
  return {
    runTombstones: new Set(mirrorRunTombstones),
    subjectTombstones: new Map(mirrorSubjectTombstones),
  };
}

export function registerVaultTombstonePurgeHandler(
  handler: ((signal: ClientTombstoneSignal) => void) | null,
): void {
  vaultTombstonePurgeHandler = handler;
}

export function recordOfflineTombstoneMirror(signal: ClientTombstoneSignal): ClientTombstoneSignal {
  let effectiveSignal = signal;
  if (signal.kind === 'run_erased') {
    mirrorRunTombstones.add(signal.runId);
  } else {
    const prev = mirrorSubjectTombstones.get(signal.learnerOpaqueId) ?? -1;
    const nextSeq = Math.max(prev, signal.erasedThroughSeq);
    mirrorSubjectTombstones.set(signal.learnerOpaqueId, nextSeq);
    effectiveSignal = {
      kind: 'subject_erased',
      learnerOpaqueId: signal.learnerOpaqueId,
      erasedThroughSeq: nextSeq,
    };
  }
  vaultTombstonePurgeHandler?.(effectiveSignal);
  return effectiveSignal;
}

const draftSchema: z.ZodType<StoredDraftRecord> = z.object({
  scopeKey: ScopeKeySchema,
  draft: z.unknown(),
  meta: originMetaSchema,
  sharedBaseImageId: z.string().min(1).optional(),
}).transform(({ sharedBaseImageId, ...record }) => ({
  ...record,
  ...(sharedBaseImageId === undefined ? {} : { sharedBaseImageId }),
}));
const runSignal = z.object({ kind: z.literal('run_erased'), runId: RunIdSchema });
const subjectSignal = z.object({
  kind: z.literal('subject_erased'),
  learnerOpaqueId: ActorOpaqueIdSchema,
  erasedThroughSeq: z.int().nonnegative(),
});
const tombstoneSignal = z.discriminatedUnion('kind', [runSignal, subjectSignal]);
const tombstoneMessage = z.object({ type: z.literal('tombstone_applied'), signal: tombstoneSignal });
const runTombstone = runSignal.extend({ key: z.string() }).optional();
const subjectTombstone = subjectSignal.extend({ key: z.string() }).optional();
const baseImage = z.object({ imageId: z.string(), data: z.unknown(), refCount: z.int().nonnegative() }).optional();

export function hydrateTombstoneMirrorRows(rows: readonly unknown[]): void {
  for (const raw of rows) {
    const parsed = tombstoneSignal.safeParse(raw);
    if (parsed.success) {
      recordOfflineTombstoneMirror(parsed.data);
    }
  }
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
  mirrorRunTombstones.clear();
  mirrorSubjectTombstones.clear();
  localScopeMetaRegistry.clear();
  scopedRunMetaRegistry.clear();
  runMetaFallbackRegistry.clear();
}

export function purgeBrowserOfflineTombstone(signal: ClientTombstoneSignal): void {
  recordOfflineTombstoneMirror(signal);
  const store = getBrowserOfflineStore();
  if (!store) return;
  void store.applyTombstonePurge(signal).catch(ignoreRestrictedStorageError);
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

async function readStoreByKeyOrScan(store: IDBObjectStore, targetKey: string): Promise<unknown> {
  if (typeof store.get === 'function') {
    return await idbReqToPromise<unknown>(store.get(targetKey));
  }
  const all = await idbReqToPromise<unknown[]>(store.getAll());
  return all.find(
    (item) => typeof item === 'object' && item !== null && (item as Record<string, unknown>)['key'] === targetKey,
  );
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
 * Browser-native IndexedDB transactional offline store (W-A5 / W-7, P2-9, PR-8 & PR-3 4-Store Atomic Hardening):
 * - Single atomic 4-store `readwrite` transaction across `drafts`, `ink_vault_kv`, `tombstones`, and `base_images`
 * - Synchronous in-memory `TombstoneMirror` preventing `pagehide` / `flushSyncOnTeardown` draft resurrection
 * - Cached synchronous `IDBDatabase` handle (`getSyncDatabase`) for unmount / `pagehide` write-through commits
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
    if (this.channel) {
      this.channel.onmessage = (event: MessageEvent<unknown>) => {
        const parsed = tombstoneMessage.safeParse(event.data);
        if (parsed.success) {
          recordOfflineTombstoneMirror(parsed.data.signal);
          void this.applyTombstonePurge(parsed.data.signal, false).catch(ignoreRestrictedStorageError);
        }
      };
    }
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
      hasObjectStoreSupport(db, name),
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
    return () => {
      this.listeners.delete(listener);
    };
  }

  async loadDraft(
    scopeKey: ScopeKey,
    origin?: DraftScopeMeta,
    legacyPrincipalId?: string,
  ): Promise<StoredDraftRecord | undefined> {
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
    if (
      rec.scopeKey !== scopeKey ||
      rec.meta.runId !== meta.runId ||
      (!legacy && (rec.meta.learnerOpaqueId !== meta.learnerOpaqueId || rec.meta.originErasureSeq !== meta.originErasureSeq))
    ) {
      await idbTxDone(tx);
      return undefined;
    }
    const runTomb = runTombstone.parse(await readStoreByKeyOrScan(tombStore, `run:${meta.runId}`));
    if (runTomb) {
      recordOfflineTombstoneMirror(runTomb);
      await idbTxDone(tx);
      return undefined;
    }
    const subjTomb = subjectTombstone.parse(await readStoreByKeyOrScan(tombStore, `subj:${meta.learnerOpaqueId}`));
    if (subjTomb && appliesOfflineTombstone(subjTomb, meta)) {
      recordOfflineTombstoneMirror(subjTomb);
      await idbTxDone(tx);
      return undefined;
    }
    const trusted = { ...rec, meta };
    if (origin && legacy) draftStore.put(trusted);
    await idbTxDone(tx);
    return trusted;
  }

  async saveDraft(input: StoredDraftRecord): Promise<OfflineSaveResult> {
    if (mirrorRunTombstones.has(input.meta.runId)) {
      return { status: 'rejected_tombstoned', signal: { kind: 'run_erased', runId: input.meta.runId } };
    }
    const mirroredSubjSeq = mirrorSubjectTombstones.get(input.meta.learnerOpaqueId);
    if (mirroredSubjSeq !== undefined && input.meta.originErasureSeq <= mirroredSubjSeq) {
      return {
        status: 'rejected_tombstoned',
        signal: {
          kind: 'subject_erased',
          learnerOpaqueId: input.meta.learnerOpaqueId,
          erasedThroughSeq: mirroredSubjSeq,
        },
      };
    }

    const db = await this.dbPromise;
    const tx = db.transaction([STORE_DRAFTS, STORE_TOMBSTONES, STORE_BASE_IMAGES], 'readwrite');
    const tombStore = tx.objectStore(STORE_TOMBSTONES);
    const draftStore = tx.objectStore(STORE_DRAFTS);
    const imgStore = tx.objectStore(STORE_BASE_IMAGES);

    const runTomb = runTombstone.parse(await readStoreByKeyOrScan(tombStore, `run:${input.meta.runId}`));
    if (runTomb) {
      recordOfflineTombstoneMirror(runTomb);
      abortQuietly(tx);
      return { status: 'rejected_tombstoned', signal: { kind: 'run_erased', runId: input.meta.runId } };
    }

    const subjTomb = subjectTombstone.parse(await readStoreByKeyOrScan(tombStore, `subj:${input.meta.learnerOpaqueId}`));
    if (subjTomb && appliesOfflineTombstone(subjTomb, input.meta)) {
      recordOfflineTombstoneMirror(subjTomb);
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

  async applyTombstonePurge(
    signal: ClientTombstoneSignal,
    broadcast = true,
  ): Promise<{
    readonly purgedScopes: readonly ScopeKey[];
    readonly purgedVaultKeys: readonly string[];
    readonly freedBaseImages: readonly string[];
  }> {
    // Synchronous TombstoneMirror update blocks teardown/pagehide resurrection immediately at 0ms
    signal = recordOfflineTombstoneMirror(signal);

    const db = await this.dbPromise;
    const includeVaultKv = hasVaultKvTransactionSupport(db);
    const txStores = includeVaultKv
      ? [STORE_DRAFTS, STORE_VAULT_KV, STORE_TOMBSTONES, STORE_BASE_IMAGES]
      : [STORE_DRAFTS, STORE_TOMBSTONES, STORE_BASE_IMAGES];
    const tx = db.transaction(txStores, 'readwrite');
    const tombStore = tx.objectStore(STORE_TOMBSTONES);
    const draftStore = tx.objectStore(STORE_DRAFTS);
    const imgStore = tx.objectStore(STORE_BASE_IMAGES);
    const kvStore = includeVaultKv ? tx.objectStore(STORE_VAULT_KV) : null;

    if (signal.kind === 'run_erased') {
      tombStore.put({ key: `run:${signal.runId}`, kind: 'run_erased', runId: signal.runId });
    } else {
      const existing = subjectTombstone.parse(
        await readStoreByKeyOrScan(tombStore, `subj:${signal.learnerOpaqueId}`),
      );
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
      if (rec.sharedBaseImageId && typeof imgStore.get === 'function') {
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

    const purgedVaultKeys: string[] = [];
    if (kvStore) {
      const allVaultRows = await idbReqToPromise<unknown[]>(kvStore.getAll());
      for (const rawRow of allVaultRows) {
        if (typeof rawRow !== 'object' || rawRow === null) continue;
        const rowObj = rawRow as Record<string, unknown>;
        const key = rowObj['key'];
        if (typeof key !== 'string' || key.length === 0) continue;
        const rowMeta = parseDraftScopeMeta(rowObj['meta']);
        if (matchesVaultRecordTombstone(signal, key, rowMeta)) {
          kvStore.delete(key);
          purgedVaultKeys.push(key);
        }
      }
    }

    await idbTxDone(tx);
    signal = recordOfflineTombstoneMirror(signal);
    for (const listen of this.listeners) listen(signal);
    if (broadcast) this.channel?.postMessage({ type: 'tombstone_applied', signal });
    return { purgedScopes, purgedVaultKeys, freedBaseImages };
  }

  close(): void {
    if (offlineStore === this) {
      offlineStore = undefined;
      offlineStoreFactory = undefined;
    }
    this.syncDb = null;
    this.channel?.close();
    this.listeners.clear();
    void this.dbPromise
      .then((db) => {
        if (db && typeof db.close === 'function') db.close();
      })
      .catch(ignoreRestrictedStorageError);
  }
}
