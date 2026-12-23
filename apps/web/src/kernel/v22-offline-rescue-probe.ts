/**
 * `v2.2` Client Offline Ink 4-Store Linked Read-Only Rescue Probe & Scoped Legacy Preferences (`P1-1` / `G5` Protocol ⑧).
 *
 * I/O Adapter layer over `ownclass_plane3_offline_v2` (strictly readonly), `ownclass_v2_2_offline_v1`
 * sync receipts, local-only red-pen export, and `scoped-web-storage.ts` `legacyFallbackKeys`.
 */
import {
  DEFAULT_INK_PROFILE_CONFIG,
  type InkDoc,
  type InkProfileConfig,
  inkProfileConfigSchema,
  type NoteBackground,
} from '@tutor/contract';
import { z } from 'zod';
import { renderInkSnapshot } from '@/features/ink/render-ink-snapshot';
import {
  createScopedWebStorageStore,
  formatScopedStorageKey,
} from '@/lib/scoped-web-storage';
import {
  type DraftScopeMeta,
  hasObjectStoreSupport,
  idbReqToPromise,
  idbTxDone,
  OFFLINE_IDB_NAME,
  parseDraftScopeMeta,
  STORE_BASE_IMAGES,
  STORE_DRAFTS,
  STORE_TOMBSTONES,
  STORE_VAULT_KV,
} from './indexeddb-offline-adapter';
import {
  type ActiveV22PrincipalContext,
  belongsToActivePrincipal,
  computeWebSha256Hex,
  evaluateTombstoneHit,
  PREFIX_FORMAL_HEIGHT,
  parseDraftScopeKeyNode,
  parseVaultEntryDetails,
  type RescuedDraftUploadPayload,
  type RescuedOfflineItem,
  type RescueDisposition,
  type RescueVaultCategory,
  type ServerAuthorityTombstoneHint,
  tombstoneRowSchema,
  type V22OfflineRescueReport,
} from './v22-offline-rescue-rules';

export {
  type ActiveV22PrincipalContext,
  computeWebSha256Hex,
  type RescuedDraftUploadPayload,
  type RescuedOfflineItem,
  type RescueDisposition,
  type RescueVaultCategory,
  type ServerAuthorityTombstoneHint,
  type V22OfflineRescueReport,
};

export type V22ScratchpadLayoutPreference = 'auto' | 'side' | 'bottom';
export const V22_OFFLINE_IDB_NAME = 'ownclass_v2_2_offline_v1';
export const V22_OFFLINE_IDB_VERSION = 1;
export const V22_STORE_SYNC_RECEIPTS = 'rescue_sync_receipts';

function isValidFormalInkBg(val: unknown): val is NoteBackground {
  return val === 'grid' || val === 'line' || val === 'white';
}

function isValidScratchpadLayout(val: unknown): val is V22ScratchpadLayoutPreference {
  return val === 'auto' || val === 'side' || val === 'bottom';
}

async function legacyDatabaseExists(idb: IDBFactory, dbName: string): Promise<boolean | 'unknown'> {
  const maybeDatabases = (
    idb as IDBFactory & { databases?: () => Promise<ReadonlyArray<{ name?: string }>> }
  ).databases;
  if (typeof maybeDatabases !== 'function') return 'unknown';
  try {
    const list = await maybeDatabases.call(idb);
    return list.some((entry) => entry.name === dbName);
  } catch {
    return 'unknown';
  }
}

async function openExistingLegacyDbReadOnly(idb: IDBFactory, dbName: string): Promise<IDBDatabase | null> {
  if ((await legacyDatabaseExists(idb, dbName)) === false) return null;
  return await new Promise<IDBDatabase | null>((resolve) => {
    let abortedFreshCreate = false;
    let openReq: IDBOpenDBRequest;
    try {
      openReq = idb.open(dbName);
    } catch {
      resolve(null);
      return;
    }
    openReq.onupgradeneeded = (ev: IDBVersionChangeEvent) => {
      if (ev.oldVersion === 0) {
        abortedFreshCreate = true;
        try {
          openReq.transaction?.abort();
        } catch {
          // Ignore abort race
        }
      }
    };
    openReq.onsuccess = () => {
      const db = openReq.result;
      if (abortedFreshCreate) {
        try {
          db.close();
        } catch {
          // Ignore close error
        }
        resolve(null);
        return;
      }
      resolve(db);
    };
    openReq.onerror = () => resolve(null);
    openReq.onblocked = () => resolve(null);
  });
}

async function openV22ReceiptDb(idb: IDBFactory, dbName = V22_OFFLINE_IDB_NAME): Promise<IDBDatabase | null> {
  return await new Promise<IDBDatabase | null>((resolve) => {
    let openReq: IDBOpenDBRequest;
    try {
      openReq = idb.open(dbName, V22_OFFLINE_IDB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    openReq.onupgradeneeded = () => {
      const db = openReq.result;
      if (!db.objectStoreNames.contains(V22_STORE_SYNC_RECEIPTS)) {
        db.createObjectStore(V22_STORE_SYNC_RECEIPTS, { keyPath: 'receiptKey' });
      }
    };
    openReq.onsuccess = () => resolve(openReq.result);
    openReq.onerror = () => resolve(null);
  });
}

function emptyReport(
  legacyDbFound: boolean,
  principalId: string,
  runTombstones: ReadonlySet<string>,
  subjectTombstones: ReadonlyMap<string, number>,
): V22OfflineRescueReport {
  return {
    legacyDbFound,
    principalId,
    hydratedRunTombstones: [...runTombstones],
    hydratedSubjectTombstones: [...subjectTombstones.entries()].map(
      ([learnerOpaqueId, erasedThroughSeq]) => ({ learnerOpaqueId, erasedThroughSeq }),
    ),
    items: [],
    syncableItems: [],
    localOnlyItems: [],
    tombstonedCount: 0,
    foreignOwnerCount: 0,
  };
}

export async function probeLegacyOfflineInkStoresReadOnly(options: {
  readonly activePrincipal: ActiveV22PrincipalContext;
  readonly authorityTombstones?: ServerAuthorityTombstoneHint | undefined;
  readonly idbFactory?: IDBFactory | undefined;
  readonly legacyDbName?: string | undefined;
}): Promise<V22OfflineRescueReport> {
  const idb = options.idbFactory ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
  const runTombstones = new Set<string>(options.authorityTombstones?.erasedRunIds ?? []);
  const subjectTombstones = new Map<string, number>();
  for (const hint of options.authorityTombstones?.erasedSubjects ?? []) {
    const prev = subjectTombstones.get(hint.learnerOpaqueId) ?? -1;
    subjectTombstones.set(hint.learnerOpaqueId, Math.max(prev, hint.erasedThroughSeq));
  }
  if (!idb) return emptyReport(false, options.activePrincipal.principalId, runTombstones, subjectTombstones);

  const db = await openExistingLegacyDbReadOnly(idb, options.legacyDbName ?? OFFLINE_IDB_NAME);
  if (!db) return emptyReport(false, options.activePrincipal.principalId, runTombstones, subjectTombstones);

  try {
    const presentStores = [STORE_TOMBSTONES, STORE_DRAFTS, STORE_BASE_IMAGES, STORE_VAULT_KV].filter(
      (name) => hasObjectStoreSupport(db, name),
    );
    if (presentStores.length === 0) {
      return emptyReport(true, options.activePrincipal.principalId, runTombstones, subjectTombstones);
    }

    const tx = db.transaction(presentStores, 'readonly');
    const txDone = idbTxDone(tx);
    const readAll = (storeName: string) =>
      presentStores.includes(storeName)
        ? idbReqToPromise<unknown[]>(tx.objectStore(storeName).getAll())
        : Promise.resolve<unknown[]>([]);

    const [tombRows, rawImgs, rawDrafts, rawVaultRows] = await Promise.all([
      readAll(STORE_TOMBSTONES),
      readAll(STORE_BASE_IMAGES),
      readAll(STORE_DRAFTS),
      readAll(STORE_VAULT_KV),
    ]);
    await txDone;

    // 1) Hydrate STORE_TOMBSTONES FIRST
    for (const raw of tombRows) {
      const parsed = tombstoneRowSchema.safeParse(raw);
      if (!parsed.success) continue;
      if (parsed.data.kind === 'run_erased') {
        runTombstones.add(parsed.data.runId);
      } else {
        const prev = subjectTombstones.get(parsed.data.learnerOpaqueId) ?? -1;
        subjectTombstones.set(parsed.data.learnerOpaqueId, Math.max(prev, parsed.data.erasedThroughSeq));
      }
    }

    const baseImagesById = new Map<string, unknown>();
    for (const raw of rawImgs) {
      if (typeof raw === 'object' && raw !== null) {
        const rec = raw as Record<string, unknown>;
        if (typeof rec['imageId'] === 'string' && rec['imageId'].length > 0) {
          baseImagesById.set(rec['imageId'], rec['data']);
        }
      }
    }

    const draftMetaByScopedRun = new Map<string, DraftScopeMeta>();
    const draftMetaByRun = new Map<string, DraftScopeMeta>();
    for (const raw of rawDrafts) {
      if (typeof raw !== 'object' || raw === null) continue;
      const obj = raw as Record<string, unknown>;
      const scopeKey = typeof obj['scopeKey'] === 'string' ? obj['scopeKey'] : '';
      const meta = parseDraftScopeMeta(obj['meta']);
      if (!scopeKey || !meta) continue;
      const parsedScope = parseDraftScopeKeyNode(scopeKey);
      draftMetaByRun.set(meta.runId, meta);
      if (parsedScope.namespaceId && parsedScope.accountId) {
        draftMetaByScopedRun.set(`${parsedScope.namespaceId}|${parsedScope.accountId}|${meta.runId}`, meta);
      }
    }

    const items: RescuedOfflineItem[] = [];
    const heightsByRunSlot = new Map<string, number>();

    for (const rawRow of rawVaultRows) {
      if (typeof rawRow !== 'object' || rawRow === null) continue;
      const rowObj = rawRow as Record<string, unknown>;
      const key = typeof rowObj['key'] === 'string' ? rowObj['key'] : '';
      if (!key.startsWith(PREFIX_FORMAL_HEIGHT)) continue;
      const details = parseVaultEntryDetails(key);
      const explicitMeta =
        parseDraftScopeMeta(rowObj['meta']) ??
        (details.namespaceId && details.accountId && details.runId
          ? draftMetaByScopedRun.get(`${details.namespaceId}|${details.accountId}|${details.runId}`)
          : undefined);
      if (
        evaluateTombstoneHit({
          rawKey: key,
          runId: details.runId,
          meta: explicitMeta,
          hasStructuredRealRunTuple: details.hasStructuredRealRunTuple,
          runTombstones,
          subjectTombstones,
        })
      ) {
        continue;
      }
      const numericH = Number(rowObj['value'] ?? rowObj['data']);
      if (Number.isFinite(numericH) && numericH >= 200 && details.runId && details.nodeOrSlotKey) {
        heightsByRunSlot.set(`${details.runId}::${details.nodeOrSlotKey}`, Math.min(4000, Math.round(numericH)));
      }
    }

    // 2) Scan STORE_DRAFTS joined with STORE_BASE_IMAGES
    for (const raw of rawDrafts) {
      if (typeof raw !== 'object' || raw === null) continue;
      const obj = raw as Record<string, unknown>;
      const scopeKey = typeof obj['scopeKey'] === 'string' ? obj['scopeKey'] : '';
      if (!scopeKey) continue;
      const meta = parseDraftScopeMeta(obj['meta']);
      const scopeInfo = parseDraftScopeKeyNode(scopeKey);
      const runId = meta?.runId ?? scopeInfo.runId;
      const tombHit = evaluateTombstoneHit({
        rawKey: scopeKey,
        runId,
        meta,
        hasStructuredRealRunTuple: Boolean(scopeInfo.accountId && scopeInfo.runId),
        runTombstones,
        subjectTombstones,
      });
      const payload = obj['draft'];
      const payloadSha256 = await computeWebSha256Hex(payload);
      const sharedBaseImageId =
        typeof obj['sharedBaseImageId'] === 'string' && obj['sharedBaseImageId'].length > 0
          ? obj['sharedBaseImageId']
          : undefined;
      const baseEntry = {
        itemId: `draft:${scopeKey}`,
        sourceStore: 'drafts' as const,
        sourceKey: scopeKey,
        category: 'draft_store' as const,
        runId,
        nodeOrSlotKey: scopeInfo.nodeOrSlotKey,
        namespaceId: scopeInfo.namespaceId,
        legacyOwnerId: scopeInfo.accountId ?? meta?.learnerOpaqueId ?? null,
        payloadSha256,
      };
      if (tombHit) {
        items.push({ ...baseEntry, disposition: 'quarantined_tombstoned', syncAllowed: false, payload: null, quarantineReason: tombHit });
        continue;
      }
      if (!belongsToActivePrincipal({ active: options.activePrincipal, meta, accountId: scopeInfo.accountId, namespaceId: scopeInfo.namespaceId })) {
        items.push({ ...baseEntry, disposition: 'skipped_foreign_owner', syncAllowed: false, payload: null });
        continue;
      }
      const hasBaseImg = sharedBaseImageId !== undefined && baseImagesById.has(sharedBaseImageId);
      const baseImageData = hasBaseImg ? baseImagesById.get(sharedBaseImageId!) : undefined;
      const baseImageSha256 = baseImageData !== undefined ? await computeWebSha256Hex(baseImageData) : undefined;
      items.push({
        ...baseEntry,
        disposition: 'syncable',
        syncAllowed: true,
        payload,
        ...(sharedBaseImageId !== undefined ? { sharedBaseImageId } : {}),
        ...(baseImageData !== undefined ? { baseImageData } : {}),
        ...(baseImageSha256 !== undefined ? { baseImageSha256 } : {}),
        ...(sharedBaseImageId !== undefined && !hasBaseImg ? { missingBaseImage: true } : {}),
      });
    }

    // 3) Scan STORE_VAULT_KV across all 5 prefixes
    for (const rawRow of rawVaultRows) {
      if (typeof rawRow !== 'object' || rawRow === null) continue;
      const rowObj = rawRow as Record<string, unknown>;
      const key = typeof rowObj['key'] === 'string' ? rowObj['key'] : '';
      if (!key) continue;
      const details = parseVaultEntryDetails(key);
      if (!details.category) continue;
      const resolvedMeta =
        parseDraftScopeMeta(rowObj['meta']) ??
        (details.namespaceId && details.accountId && details.runId
          ? draftMetaByScopedRun.get(`${details.namespaceId}|${details.accountId}|${details.runId}`)
          : details.runId
            ? draftMetaByRun.get(details.runId)
            : undefined);
      const tombHit = evaluateTombstoneHit({
        rawKey: key,
        runId: details.runId,
        meta: resolvedMeta,
        hasStructuredRealRunTuple: details.hasStructuredRealRunTuple,
        runTombstones,
        subjectTombstones,
      });
      const rawValue = rowObj['value'] ?? rowObj['data'] ?? null;
      const payloadSha256 = await computeWebSha256Hex(rawValue);
      const baseVault = {
        itemId: `vault:${key}`,
        sourceStore: 'ink_vault_kv' as const,
        sourceKey: key,
        category: details.category,
        runId: details.runId,
        nodeOrSlotKey: details.nodeOrSlotKey,
        namespaceId: details.namespaceId,
        legacyOwnerId: details.accountId ?? resolvedMeta?.learnerOpaqueId ?? null,
        payloadSha256,
      };
      if (tombHit) {
        items.push({ ...baseVault, disposition: 'quarantined_tombstoned', syncAllowed: false, payload: null, quarantineReason: tombHit });
        continue;
      }
      if (!belongsToActivePrincipal({ active: options.activePrincipal, meta: resolvedMeta, accountId: details.accountId, namespaceId: details.namespaceId })) {
        items.push({ ...baseVault, disposition: 'skipped_foreign_owner', syncAllowed: false, payload: null });
        continue;
      }
      if (details.isInvalidated) {
        items.push({ ...baseVault, disposition: 'skipped_invalidated', syncAllowed: false, payload: rawValue });
        continue;
      }
      if (details.category === 'correction_pad') {
        items.push({ ...baseVault, disposition: 'local_only_export', syncAllowed: false, payload: rawValue });
        continue;
      }
      if (details.category === 'formal_ink_height') {
        items.push({ ...baseVault, disposition: 'companion_height', syncAllowed: false, payload: rawValue });
        continue;
      }
      const companionHeight =
        details.category === 'formal_answer' && details.runId && details.nodeOrSlotKey
          ? heightsByRunSlot.get(`${details.runId}::${details.nodeOrSlotKey}`)
          : undefined;
      items.push({
        ...baseVault,
        disposition: 'syncable',
        syncAllowed: true,
        payload: rawValue,
        ...(companionHeight !== undefined ? { formalLogicalHeight: companionHeight } : {}),
      });
    }

    return {
      legacyDbFound: true,
      principalId: options.activePrincipal.principalId,
      hydratedRunTombstones: [...runTombstones],
      hydratedSubjectTombstones: [...subjectTombstones.entries()].map(
        ([learnerOpaqueId, erasedThroughSeq]) => ({ learnerOpaqueId, erasedThroughSeq }),
      ),
      items,
      syncableItems: items.filter((i) => i.disposition === 'syncable' && i.syncAllowed),
      localOnlyItems: items.filter((i) => i.disposition === 'local_only_export'),
      tombstonedCount: items.filter((i) => i.disposition === 'quarantined_tombstoned').length,
      foreignOwnerCount: items.filter((i) => i.disposition === 'skipped_foreign_owner').length,
    };
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
  }
}

export async function replayRescuedDraftsToV22(options: {
  readonly report: V22OfflineRescueReport;
  readonly uploader: (item: RescuedDraftUploadPayload) => Promise<void>;
  readonly idbFactory?: IDBFactory | undefined;
  readonly v22DbName?: string | undefined;
}): Promise<{
  readonly uploadedCount: number;
  readonly skippedAlreadySyncedCount: number;
  readonly uploadedItemIds: readonly string[];
}> {
  const idb = options.idbFactory ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
  const receiptDb = idb ? await openV22ReceiptDb(idb, options.v22DbName ?? V22_OFFLINE_IDB_NAME) : null;
  try {
    const alreadySynced = new Set<string>();
    if (receiptDb && hasObjectStoreSupport(receiptDb, V22_STORE_SYNC_RECEIPTS)) {
      const tx = receiptDb.transaction([V22_STORE_SYNC_RECEIPTS], 'readonly');
      const readDone = idbTxDone(tx);
      const rows = await idbReqToPromise<unknown[]>(tx.objectStore(V22_STORE_SYNC_RECEIPTS).getAll());
      await readDone;
      for (const row of rows) {
        if (typeof row === 'object' && row !== null && typeof (row as Record<string, unknown>)['receiptKey'] === 'string') {
          alreadySynced.add((row as Record<string, unknown>)['receiptKey'] as string);
        }
      }
    }

    let uploadedCount = 0;
    let skippedAlreadySyncedCount = 0;
    const uploadedItemIds: string[] = [];

    for (const item of options.report.items) {
      if (item.disposition !== 'syncable' || !item.syncAllowed) continue;
      if (item.category === 'correction_pad' || item.category === 'formal_ink_height' || !item.runId || !item.nodeOrSlotKey) continue;

      const nonceDigest = await computeWebSha256Hex(
        `${options.report.principalId}|${item.itemId}|${item.payloadSha256}|${item.baseImageSha256 ?? ''}`,
      );
      const receiptKey = `rescue:${nonceDigest}`;
      if (alreadySynced.has(receiptKey)) {
        skippedAlreadySyncedCount += 1;
        continue;
      }

      await options.uploader({
        idempotencyNonce: receiptKey,
        runId: item.runId,
        nodeOrSlotKey: item.nodeOrSlotKey,
        category: item.category,
        payload: item.payload,
        ...(item.baseImageData !== undefined ? { baseImageData: item.baseImageData } : {}),
        ...(item.baseImageSha256 !== undefined ? { baseImageSha256: item.baseImageSha256 } : {}),
        ...(item.formalLogicalHeight !== undefined ? { formalLogicalHeight: item.formalLogicalHeight } : {}),
      });

      uploadedCount += 1;
      uploadedItemIds.push(item.itemId);
      alreadySynced.add(receiptKey);

      if (receiptDb && hasObjectStoreSupport(receiptDb, V22_STORE_SYNC_RECEIPTS)) {
        const writeTx = receiptDb.transaction([V22_STORE_SYNC_RECEIPTS], 'readwrite');
        const writeDone = idbTxDone(writeTx);
        writeTx.objectStore(V22_STORE_SYNC_RECEIPTS).put({
          receiptKey,
          principalId: options.report.principalId,
          itemId: item.itemId,
          syncedAtMs: Date.now(),
        });
        await writeDone;
      }
    }

    return { uploadedCount, skippedAlreadySyncedCount, uploadedItemIds };
  } finally {
    receiptDb?.close();
  }
}

function tryExtractAtramentDocFromCorrectionEnvelope(rawPayload: unknown): InkDoc | null {
  try {
    const parsed: unknown = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const obj = parsed as Record<string, unknown>;
    const docObj = typeof obj['document'] === 'object' && obj['document'] !== null ? (obj['document'] as Record<string, unknown>) : obj;
    const inkObj = typeof docObj['ink'] === 'object' && docObj['ink'] !== null ? (docObj['ink'] as Record<string, unknown>) : null;
    if (!inkObj || !Array.isArray(inkObj['strokes'])) return null;
    return {
      engine: 'atrament',
      version: 1,
      data: {
        width: 1000,
        strokes: inkObj['strokes'] as Extract<InkDoc, { engine: 'atrament' }>['data']['strokes'],
      },
      updatedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

export async function exportLocalOnlyRescuedItem(options: {
  readonly report: V22OfflineRescueReport;
  readonly itemId: string;
  readonly confirmedByPrincipalId: string;
  readonly userConfirmedExport: boolean;
  readonly format: 'json' | 'png';
}): Promise<Blob> {
  if (!options.userConfirmedExport || options.confirmedByPrincipalId !== options.report.principalId) {
    throw new Error('需要本人显式确认后才允许在本地导出纯本地红笔订正记录');
  }
  const target = options.report.localOnlyItems.find((item) => item.itemId === options.itemId);
  if (!target || target.disposition !== 'local_only_export') {
    throw new Error('未找到可导出的本人纯本地红笔订正记录或该记录已被擦除隔离');
  }
  if (options.format === 'json') {
    return new Blob(
      [
        JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            principalId: options.report.principalId,
            runId: target.runId,
            nodeId: target.nodeOrSlotKey,
            category: target.category,
            payload: target.payload,
            payloadSha256: target.payloadSha256,
          },
          null,
          2,
        ),
      ],
      { type: 'application/json' },
    );
  }
  const inkDoc = tryExtractAtramentDocFromCorrectionEnvelope(target.payload);
  if (!inkDoc) throw new Error('纯本地订正记录不包含可渲染的手写矢量笔画');
  return await renderInkSnapshot(inkDoc);
}

export interface V22InkProfileSelection {
  readonly profileId: string | null;
  readonly name: string;
  readonly config: InkProfileConfig;
}

const inkSelectionSchema = z.object({
  profileId: z.string().nullable(),
  name: z.string(),
  config: inkProfileConfigSchema,
});

export function createV22ScopedInkPreferences(context: {
  readonly principalId: string;
  readonly legacyAccountIds?: readonly string[] | undefined;
  readonly legacyNamespaceIds?: readonly string[] | undefined;
}) {
  const legacyIds = [context.principalId, ...(context.legacyAccountIds ?? [])];
  const legacyNamespaces = context.legacyNamespaceIds ?? [];
  const legacyInkProfileKeys: string[] = [];
  const legacyFormalBgKeys: string[] = [];
  const legacyScratchLayoutKeys: string[] = [];

  for (const id of legacyIds) {
    legacyInkProfileKeys.push(
      formatScopedStorageKey('ownclass:ink-profile:', ['student', id]),
      formatScopedStorageKey('ownclass:ink-profile:', ['teacher', id]),
    );
    legacyFormalBgKeys.push(formatScopedStorageKey('ownclass:formal-ink-bg:v2:', [id]));
    legacyScratchLayoutKeys.push(formatScopedStorageKey('ownclass:scratchpad-layout:v1:', [id]));
    for (const ns of legacyNamespaces) {
      legacyFormalBgKeys.push(formatScopedStorageKey('ownclass:formal-ink-bg:v2:', [`${ns}:${id}`]));
      legacyScratchLayoutKeys.push(formatScopedStorageKey('ownclass:scratchpad-layout:v1:', [`${ns}:${id}`]));
    }
  }
  legacyFormalBgKeys.push('ownclass:formal-ink-bg:v1');

  const inkProfileStore = createScopedWebStorageStore<V22InkProfileSelection>({
    area: 'local',
    defaultValue: { profileId: null, name: '默认手感', config: DEFAULT_INK_PROFILE_CONFIG },
    legacyFallbackKeys: legacyInkProfileKeys,
    validate: (raw) => {
      const parsed = inkSelectionSchema.safeParse(raw);
      return parsed.success ? parsed.data : null;
    },
  });
  const formalInkBgStore = createScopedWebStorageStore<NoteBackground>({
    area: 'local',
    defaultValue: 'grid',
    legacyFallbackKeys: legacyFormalBgKeys,
    deserialize: (raw) => (isValidFormalInkBg(raw) ? raw : JSON.parse(raw)),
    validate: (val) => (isValidFormalInkBg(val) ? val : null),
  });
  const scratchpadLayoutStore = createScopedWebStorageStore<V22ScratchpadLayoutPreference>({
    area: 'local',
    defaultValue: 'auto',
    legacyFallbackKeys: legacyScratchLayoutKeys,
    deserialize: (raw) => (isValidScratchpadLayout(raw) ? raw : JSON.parse(raw)),
    validate: (val) => (isValidScratchpadLayout(val) ? val : null),
  });

  const v22ProfileKey = formatScopedStorageKey('ownclass:v22:ink-profile:', [context.principalId]);
  const v22BgKey = formatScopedStorageKey('ownclass:v22:formal-ink-bg:', [context.principalId]);
  const v22LayoutKey = formatScopedStorageKey('ownclass:v22:scratchpad-layout:', [context.principalId]);

  return {
    getInkProfile: () => inkProfileStore.get(v22ProfileKey),
    setInkProfile: (next: V22InkProfileSelection) => inkProfileStore.set(v22ProfileKey, next),
    getFormalInkBackground: () => formalInkBgStore.get(v22BgKey),
    setFormalInkBackground: (next: NoteBackground) => formalInkBgStore.set(v22BgKey, next),
    getScratchpadLayout: () => scratchpadLayoutStore.get(v22LayoutKey),
    setScratchpadLayout: (next: V22ScratchpadLayoutPreference) => scratchpadLayoutStore.set(v22LayoutKey, next),
    resetForTest: () => {
      inkProfileStore.resetForTest();
      formalInkBgStore.resetForTest();
      scratchpadLayoutStore.resetForTest();
    },
  };
}
