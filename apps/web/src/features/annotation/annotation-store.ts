/**
 * 题干标注本地仓（独立 IndexedDB 库 `tutor-annotations`）：
 * 维护内存记录缓存、按键串行落盘队列与 `useSyncExternalStore` 视图快照；
 * 存储编解码与底图分键见 `./annotation-storage-codec`，纯函数状态机见 `./annotation-transition`。
 */
import {
  type AnnotationBasePreviewData, type AnnotationBaseRef, type AnnotationConflictCurrent,
  type AnnotationDoc, type AnnotationReceipt, type AnnotationSurfaceLayout,
  annotationSurfaceLayoutSchema, type AnnotationViewData,
} from "@tutor/contract";
import { idbKVBackend, type KVAtomicBackend, memoryKVBackend } from "@/lib/kv-backend";
import { localPersistenceErrorMessage } from "@/lib/local-persistence-error";
import {
  type AnnotationConflictKind, type AnnotationLocalRecord, type AnnotationScope,
  type AnnotationSessionRef, type AnnotationStoreBackend, annotationBaseBytes,
  annotationBaseKeyOf, annotationByteBackend, annotationKeyOf, attemptPrefix,
  freshRecord, type PersistedBaseEntry, parseAnnotationKey, persistAnnotationRecord,
  persistedCopy, resetArchiveKeyOf, reviveRecordWithBase, sessionPrefix,
} from "./annotation-storage-codec";
import {
  type AnnotationKeepLocalOutcome, type AnnotationRecordView, applyAdoptCloudBaseMutation,
  applyAnnotationConflictMutation, applyAnnotationDeniedMutation, applyAnnotationReceiptMutation,
  applyAnnotationViewMutation, applyBaseCompatibilityMutation, applyBasePreviewMutation,
  applyClearAnnotationDeniedAccessMutation, applyClearAnnotationRetainedMutation,
  applyResolveConflictKeepLocalMutation, applyRetainForProtocolUpgradeMutation,
  applyWriteAnnotationDoc, applyWriteLocalAnnotationBase, assertAdoptableCloudBasePng,
  buildAnnotationRecordView, validateAnnotationView, validateBasePreview, validateLocalAnnotationBase,
} from "./annotation-transition";

export {
  type AnnotationConflictInfo, type AnnotationConflictKind, type AnnotationDeniedInfo,
  type AnnotationLocalRecord, type AnnotationPendingVersion, type AnnotationScope,
  type AnnotationSessionRef, type AnnotationStoreBackend,
  annotationBaseKeyOf, annotationKeyOf, parseAnnotationKey,
} from "./annotation-storage-codec";
export {
  type AnnotationKeepLocalOutcome, type AnnotationRecordView,
  assertAdoptableCloudBasePng, canRebuildUnboundAnnotationBase, deriveAnnotationServerState,
} from "./annotation-transition";

const ANNOTATION_IDB_DB = "tutor-annotations";
const ANNOTATION_IDB_STORE = "annotations";

export function memoryAnnotationBackend(): KVAtomicBackend {
  return memoryKVBackend();
}

function idbAnnotationBackend(): AnnotationStoreBackend {
  const raw = idbKVBackend(ANNOTATION_IDB_DB, ANNOTATION_IDB_STORE);
  return { ...annotationByteBackend(raw), update: raw.update };
}

let activeBackend: AnnotationStoreBackend | null = null;
let backendGeneration = 0;

const records = new Map<string, AnnotationLocalRecord>();
const persistedBases = new Map<string, PersistedBaseEntry>();

interface KeyQueue { writing: boolean; queued: boolean; tail: Promise<void>; }
const queues = new Map<string, KeyQueue>();
const listeners = new Set<(key: string) => void>();
const keyVersions = new Map<string, number>();
let allGen = 0;
const viewCache = new Map<string, { allGen: number; keyVersion: number; view: AnnotationRecordView | null }>();
const uploadingKeys = new Set<string>();

function clearCaches(): void {
  for (const q of queues.values()) q.queued = false;
  queues.clear();
  records.clear();
  persistedBases.clear();
  viewCache.clear();
  keyVersions.clear();
  uploadingKeys.clear();
  allGen++;
}

export function installAnnotationBackend(nextBackend: AnnotationStoreBackend): void {
  clearCaches();
  backendGeneration++;
  activeBackend = nextBackend;
}

function backend(): AnnotationStoreBackend {
  if (activeBackend === null) {
    activeBackend = typeof indexedDB === "undefined" ? memoryAnnotationBackend() : idbAnnotationBackend();
  }
  return activeBackend;
}

function queueOf(key: string): KeyQueue {
  let q = queues.get(key);
  if (q === undefined) {
    q = { writing: false, queued: false, tail: Promise.resolve() };
    queues.set(key, q);
  }
  return q;
}

async function drain(key: string): Promise<void> {
  const q = queueOf(key);
  const gen = backendGeneration;
  q.writing = true;
  try {
    while (q.queued) {
      q.queued = false;
      const record = records.get(key);
      if (record === undefined) continue;
      try {
        const storage = backend();
        const snapshot = { ...record };
        const old = persistedBases.get(key);
        const parsed = parseAnnotationKey(key);
        if (parsed === null) throw new Error("标注记录键损坏，无法保存底图");
        const baseKeyOf = (digest: string) => annotationBaseKeyOf(parsed.session, parsed.scope, digest);
        const local = snapshot.localBase;
        const prepared = local === null ? undefined : old?.png === local.png ? old : await annotationBaseBytes(local.png);
        if (gen !== backendGeneration) continue;
        const cloud = await persistAnnotationRecord(storage, key, snapshot, baseKeyOf, prepared, old?.digest, old?.cloud ?? null);
        if (gen === backendGeneration) {
          if (prepared === undefined) persistedBases.delete(key);
          else persistedBases.set(key, { ...prepared, cloud });
        }
      } catch (err) {
        if (gen !== backendGeneration) continue;
        const current = records.get(key);
        if (current !== undefined) {
          current.local = "failed";
          current.localError = localPersistenceErrorMessage(err);
          notify(key);
        }
        continue;
      }
      if (gen !== backendGeneration) continue;
      const current = records.get(key);
      if (current !== undefined && !q.queued) {
        current.local = "saved";
        current.localError = null;
        notify(key);
      }
    }
  } finally {
    q.writing = false;
    if (!q.queued) queues.delete(key);
  }
}

function schedulePersist(key: string): Promise<void> {
  const q = queueOf(key);
  q.queued = true;
  const record = records.get(key);
  if (record !== undefined) record.local = "saving";
  if (!q.writing) {
    const tail = drain(key);
    q.tail = tail;
    tail.catch((err: unknown) => console.warn("标注本地落盘队列异常", err));
  }
  return q.tail;
}

function mutate(key: string, create: () => AnnotationLocalRecord, fn: (record: AnnotationLocalRecord) => void): void {
  const record = records.get(key) ?? create();
  fn(record);
  records.set(key, record);
  void schedulePersist(key);
  notify(key);
}

export function subscribeAnnotationStore(cb: (key: string) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function notify(key: string): void {
  keyVersions.set(key, (keyVersions.get(key) ?? 0) + 1);
  for (const cb of [...listeners]) cb(key);
}

export function notifyAnnotationStoreAll(): void {
  allGen++;
  for (const cb of [...listeners]) cb("*");
}

export async function getAnnotationRecord(
  session: AnnotationSessionRef, scope: AnnotationScope, options?: { strictRead?: boolean },
): Promise<AnnotationLocalRecord | null> {
  const key = annotationKeyOf(session, scope);
  const cached = records.get(key);
  if (cached !== undefined) return cached;
  let revived: AnnotationLocalRecord | null = null;
  try {
    const storage = backend();
    const raw = await storage.get(key);
    if (raw !== undefined && raw !== null) revived = await reviveRecordWithBase(storage, persistedBases, session, scope, raw);
  } catch (err) {
    if (options?.strictRead) throw err;
    console.warn("标注本地记录读取失败（不影响作答）", err);
    return null;
  }
  const written = records.get(key);
  if (written !== undefined) return written;
  if (revived !== null) records.set(key, revived);
  return revived;
}

export function peekAnnotationRecord(session: AnnotationSessionRef, scope: AnnotationScope): AnnotationLocalRecord | null {
  return records.get(annotationKeyOf(session, scope)) ?? null;
}

export function getAnnotationView(session: AnnotationSessionRef, scope: AnnotationScope): AnnotationRecordView | null {
  const key = annotationKeyOf(session, scope);
  const record = records.get(key);
  if (record === undefined) return null;
  const keyVersion = keyVersions.get(key) ?? 0;
  const cached = viewCache.get(key);
  if (cached !== undefined && cached.allGen === allGen && cached.keyVersion === keyVersion) return cached.view;
  const view = buildAnnotationRecordView(record, uploadingKeys.has(key));
  viewCache.set(key, { allGen, keyVersion, view });
  return view;
}

async function mutateLoaded(
  session: AnnotationSessionRef, scope: AnnotationScope,
  create: (() => AnnotationLocalRecord) | null, fn: (record: AnnotationLocalRecord) => void,
): Promise<void> {
  const key = annotationKeyOf(session, scope);
  const existing = records.get(key) ?? (await getAnnotationRecord(session, scope, { strictRead: true }));
  if (existing === null) {
    if (create !== null) mutate(key, create, fn);
    return;
  }
  mutate(key, () => existing, fn);
}

async function ensureRecordSaved(session: AnnotationSessionRef, scope: AnnotationScope): Promise<void> {
  await settleAnnotationRecordPersistence(session, scope);
  const saved = peekAnnotationRecord(session, scope);
  if (saved?.local !== "saved") throw new Error(saved?.localError ?? "本机底图未保存，请重试");
}

export function writeAnnotationDoc(
  session: AnnotationSessionRef, scope: AnnotationScope, doc: AnnotationDoc,
  mode?: "sealed-finalization", expectedFrozenAt?: string | null,
): number {
  const key = annotationKeyOf(session, scope);
  mutate(key, freshRecord, (record) => applyWriteAnnotationDoc(record, doc, mode, expectedFrozenAt));
  return records.get(key)?.docVersion ?? 0;
}

export async function writeLocalAnnotationBase(
  session: AnnotationSessionRef, scope: AnnotationScope,
  base: NonNullable<AnnotationLocalRecord["localBase"]>, doc: AnnotationDoc,
  downloaded?: { boundBaseId: string }, expectedFrozenAt?: string | null,
): Promise<void> {
  const layout = validateLocalAnnotationBase(base, doc);
  await mutateLoaded(session, scope, freshRecord, (record) =>
    applyWriteLocalAnnotationBase(record, base, layout, doc, downloaded, expectedFrozenAt),
  );
  await ensureRecordSaved(session, scope);
}

export async function applyBasePreview(
  session: AnnotationSessionRef, scope: AnnotationScope, preview: AnnotationBasePreviewData, confirmedLocalPng?: Blob,
): Promise<void> {
  validateBasePreview(preview);
  await mutateLoaded(session, scope, freshRecord, (record) => applyBasePreviewMutation(record, preview, confirmedLocalPng));
}

export async function adoptCloudAnnotationBase(
  session: AnnotationSessionRef, scope: AnnotationScope,
  cloud: { png: Blob; layout: AnnotationSurfaceLayout; boundBaseId: string },
): Promise<void> {
  const layout = annotationSurfaceLayoutSchema.parse(cloud.layout);
  assertAdoptableCloudBasePng(cloud.png);
  await mutateLoaded(session, scope, null, (record) => applyAdoptCloudBaseMutation(record, cloud, layout));
  await ensureRecordSaved(session, scope);
}

export async function applyAnnotationBaseCompatibility(
  session: AnnotationSessionRef, scope: AnnotationScope, base: AnnotationBaseRef, resetVersion: number, guard: () => void,
): Promise<void> {
  await mutateLoaded(session, scope, null, (record) => applyBaseCompatibilityMutation(record, base, resetVersion, guard));
  await settleAnnotationRecordPersistence(session, scope);
}

export async function applyBaseDisabled(session: AnnotationSessionRef, scope: AnnotationScope, reason: string): Promise<void> {
  await mutateLoaded(session, scope, freshRecord, (record) => { record.baseDisabledReason = reason; });
}

export async function applyAnnotationView(
  session: AnnotationSessionRef, scope: AnnotationScope, view: AnnotationViewData, choice?: { expectedMutationId: string | null },
): Promise<void> {
  validateAnnotationView(view);
  const incomingVersion = view.resetVersion ?? 0;
  const existing = await getAnnotationRecord(session, scope, { strictRead: true });
  if (incomingVersion < (existing?.resetVersion ?? 0)) throw new Error("收到重置前的旧标画视图，请重新读取");
  let archivedVersion: number | null = null;
  if (incomingVersion > (existing?.resetVersion ?? 0) && existing) {
    archivedVersion = existing.docVersion;
    await backend().set(resetArchiveKeyOf(session, scope, incomingVersion, archivedVersion), persistedCopy(existing));
  }
  await mutateLoaded(session, scope, freshRecord, (record) =>
    applyAnnotationViewMutation(record, view, incomingVersion, archivedVersion, choice),
  );
}

export async function applyAnnotationReceipt(
  session: AnnotationSessionRef, scope: AnnotationScope, mutationId: string, receipt: AnnotationReceipt, resetVersion?: number,
): Promise<void> {
  await mutateLoaded(session, scope, null, (record) => applyAnnotationReceiptMutation(record, mutationId, receipt, resetVersion));
}

export async function applyAnnotationConflict(
  session: AnnotationSessionRef, scope: AnnotationScope,
  kind: AnnotationConflictKind, current: AnnotationConflictCurrent | null, reason: string,
): Promise<void> {
  await mutateLoaded(session, scope, null, (record) => applyAnnotationConflictMutation(record, kind, current, reason));
}

export async function applyAnnotationDenied(
  session: AnnotationSessionRef, scope: AnnotationScope, kind: "access" | "content", reason: string,
): Promise<void> {
  await mutateLoaded(session, scope, null, (record) => applyAnnotationDeniedMutation(record, kind, reason));
}

export async function resolveAnnotationConflictKeepLocal(
  session: AnnotationSessionRef, scope: AnnotationScope,
): Promise<AnnotationKeepLocalOutcome> {
  let outcome: AnnotationKeepLocalOutcome = "none";
  await mutateLoaded(session, scope, null, (record) => { outcome = applyResolveConflictKeepLocalMutation(record); });
  return outcome;
}

export async function clearAnnotationRetained(session: AnnotationSessionRef, scope: AnnotationScope): Promise<boolean> {
  let cleared = false;
  await mutateLoaded(session, scope, null, (record) => { cleared = applyClearAnnotationRetainedMutation(record); });
  return cleared;
}

export async function retainAnnotationForProtocolUpgrade(session: AnnotationSessionRef, scope: AnnotationScope): Promise<void> {
  await mutateLoaded(session, scope, null, (record) => applyRetainForProtocolUpgradeMutation(record));
}

export function setUploading(session: AnnotationSessionRef, scope: AnnotationScope, on: boolean): void {
  const key = annotationKeyOf(session, scope);
  const had = uploadingKeys.has(key);
  if (on) uploadingKeys.add(key);
  else uploadingKeys.delete(key);
  if (had !== on) notify(key);
}

export async function clearAnnotationDeniedAccess(session: AnnotationSessionRef, scope: AnnotationScope): Promise<boolean> {
  let cleared = false;
  await mutateLoaded(session, scope, null, (record) => { cleared = applyClearAnnotationDeniedAccessMutation(record); });
  return cleared;
}

export async function listPendingAnnotations(
  session: AnnotationSessionRef, attemptId?: string, options: { strictRead?: boolean } = {},
): Promise<AnnotationScope[]> {
  const out: AnnotationScope[] = [];
  const prefix = attemptId === undefined ? sessionPrefix(session) : attemptPrefix(session, attemptId);
  const storage = backend();
  let pairs: Array<[string, unknown]> = [];
  try {
    pairs = await storage.getAll(prefix);
  } catch (err) {
    if (options.strictRead) throw err;
    console.warn("标注本地仓扫描失败（无法补传待传版本）", err);
  }
  for (const [key, raw] of pairs) {
    const parsed = parseAnnotationKey(key);
    if (parsed === null || records.has(key)) continue;
    try {
      const revived = await reviveRecordWithBase(storage, persistedBases, parsed.session, parsed.scope, raw);
      if (revived !== null) records.set(key, revived);
    } catch (err) {
      if (options.strictRead) throw err;
      console.warn("标注本地记录读取失败（无法补传待传版本）", err);
    }
  }
  for (const [key, record] of records) {
    if (!key.startsWith(prefix) || record.pending === null) continue;
    const parsed = parseAnnotationKey(key);
    if (parsed) out.push(parsed.scope);
  }
  return out;
}

export function resetAnnotationStoreForTest(): void {
  clearCaches();
  listeners.clear();
}

export async function retryAnnotationPersistence(session: AnnotationSessionRef, scope: AnnotationScope): Promise<void> {
  const key = annotationKeyOf(session, scope);
  if (records.get(key)?.local !== "failed") return;
  const tail = schedulePersist(key);
  notify(key);
  await tail;
  const saved = records.get(key);
  if (saved?.local === "failed") throw new Error(saved.localError ?? "本机标画保存失败");
}

export function settleAnnotationPersistence(): Promise<void> {
  return Promise.all([...queues.values()].map((q) => q.tail)).then(() => undefined);
}

export async function assertLoadedAnnotationsForPwaUpdate(session?: AnnotationSessionRef): Promise<void> {
  const prefix = session ? sessionPrefix(session) : null;
  const generation = backendGeneration;
  for (;;) {
    const pending = [...queues].filter(([key]) => !prefix || key.startsWith(prefix));
    if (pending.length === 0) break;
    await Promise.all(pending.map(([, queue]) => queue.tail));
    if (generation !== backendGeneration) throw new Error("标画存储会话已变化，请重新更新");
  }
  for (const [key, record] of records) {
    if (prefix && !key.startsWith(prefix)) continue;
    if (record.local !== "saved") throw new Error(record.localError ?? "标画本机保存未完成，请重试更新");
    if (session && (record.conflict || record.denied || record.retained))
      throw new Error("仍有标画同步冲突、权限问题或保留本机稿，请先处理后更新");
    if (session && record.pending) throw new Error("仍有标画未同步，请返回对应练习完成保存后更新");
  }
}

export async function settleAnnotationRecordPersistence(session: AnnotationSessionRef, scope: AnnotationScope): Promise<void> {
  const key = annotationKeyOf(session, scope);
  const generation = backendGeneration;
  while (queues.has(key)) {
    await queues.get(key)?.tail;
    if (generation !== backendGeneration) throw new Error("标画存储会话已切换，请重新打开");
  }
}
