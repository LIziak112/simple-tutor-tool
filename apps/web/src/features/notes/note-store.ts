/**
 * 草稿本地仓（独立 IndexedDB 库 `tutor-notes`）：
 * 维护内存记录缓存、按键串行持久化队列、防御性记录复苏与 `useSyncExternalStore` 视图快照；
 * 键编解码与文档解析见 `./note-key`，同步/冲突/订正转换见 `./note-sync-transitions`。
 */
import type {
  NoteDoc,
  NoteDocInput,
  NoteHeadData,
  NoteLocalBodyState,
  NoteRevisionConflictCurrent,
  NoteServerBodyState,
  NoteStatusOverview,
  NoteVersionReceipt,
} from "@tutor/contract";
import { idbKVBackend, type KVStoreBackend, memoryKVBackend } from "@/lib/kv-backend";
import {
  attemptPrefix,
  materializeDoc,
  type NoteScope,
  type NoteSessionRef,
  noteKeyOf,
  parseNoteDocOrThrow,
  parseNoteKey,
  safeParseDoc,
  sessionPrefix,
} from "./note-key";
import {
  applyClearCorrectionRecordMutation,
  applyClearNoteDeniedAccessMutation,
  applyHeadInfo,
  applyLoadMutations,
  applyResetCorrectionSealedMutation,
  applyResolveDeniedAdoptCloudMutation,
  applyResolveNoteConflictMutation,
  applyUploadConflictMutation,
  applyUploadDeniedMutation,
  applyUploadReceiptMutation,
  applyWriteNoteDocMutation,
  countPoints,
  deriveNoteStatusOverview,
  deriveServerState,
  freshRecord,
  type NoteConflictInfo,
  type NoteDeniedInfo,
  type NoteLocalRecord,
} from "./note-sync-transitions";

export { type NoteScope, type NoteSessionRef, noteDocsEqual, noteKeyOf, parseNoteKey } from "./note-key";
export {
  deriveNoteStatusOverview,
  deriveServerState,
  type NoteConflictInfo,
  type NoteDeniedInfo,
  type NoteLocalRecord,
  type NotePendingVersion,
} from "./note-sync-transitions";

const NOTE_IDB_DB = "tutor-notes";
const NOTE_IDB_STORE = "notes";

function inkShapeOk(ink: unknown): boolean {
  if (typeof ink !== "object" || ink === null) return false;
  const strokes = (ink as { strokes?: unknown }).strokes;
  return (
    Array.isArray(strokes) &&
    strokes.every((s) => typeof s === "object" && s !== null && Array.isArray((s as { points?: unknown }).points))
  );
}

/** 读取旧记录的防御性归一：坏形弃壳返 null 重建空稿，不击穿整批恢复链。 */
function reviveRecord(raw: unknown): NoteLocalRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Partial<NoteLocalRecord>;
  if (r.doc === undefined || typeof r.doc !== "object" || !inkShapeOk((r.doc as { ink?: unknown }).ink)) {
    return null;
  }
  return {
    ...freshRecord(),
    doc: r.doc,
    pending: r.pending && typeof r.pending.mutationId === "string" && r.pending.doc ? r.pending : null,
    baseRevision: typeof r.baseRevision === "number" ? r.baseRevision : 0,
    noteId: typeof r.noteId === "string" ? r.noteId : null,
    lastHead: r.lastHead ?? null,
    conflict: r.conflict ?? null,
    denied: r.denied ?? null,
    editedAt: typeof r.editedAt === "number" ? r.editedAt : 0,
    docVersion: typeof r.docVersion === "number" ? r.docVersion : 0,
    totalPoints: countPoints(r.doc.ink.strokes),
    local: "saved",
    localError: null,
  };
}

function persistedCopy(record: NoteLocalRecord): NoteLocalRecord {
  return { ...record, local: "saved", localError: null };
}

export type NoteStoreBackend = Pick<KVStoreBackend, "get" | "set" | "getAll">;

export function memoryNoteBackend(): NoteStoreBackend {
  return memoryKVBackend();
}

function idbNoteBackend(): NoteStoreBackend {
  return idbKVBackend(NOTE_IDB_DB, NOTE_IDB_STORE);
}

let activeBackend: NoteStoreBackend | null = null;
let backendGeneration = 0;

const records = new Map<string, NoteLocalRecord>();

interface KeyQueue {
  writing: boolean;
  queued: boolean;
  tail: Promise<void>;
}

const queues = new Map<string, KeyQueue>();
const listeners = new Set<(key: string) => void>();
const keyVersions = new Map<string, number>();
let allGen = 0;
const viewCache = new Map<string, { allGen: number; keyVersion: number; view: NoteRecordView | null }>();
const uploadingKeys = new Set<string>();
let inflightScan: Promise<unknown> | null = null;

function clearCaches(): void {
  for (const q of queues.values()) q.queued = false;
  queues.clear();
  records.clear();
  viewCache.clear();
  keyVersions.clear();
  uploadingKeys.clear();
  allGen++;
}

export function installNoteBackend(nextBackend: NoteStoreBackend): void {
  clearCaches();
  backendGeneration++;
  activeBackend = nextBackend;
}

function backend(): NoteStoreBackend {
  if (activeBackend === null) {
    activeBackend = typeof indexedDB === "undefined" ? memoryNoteBackend() : idbNoteBackend();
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
        await backend().set(key, persistedCopy(record));
      } catch (err) {
        if (gen !== backendGeneration) continue;
        const current = records.get(key);
        if (current !== undefined) {
          current.local = "failed";
          current.localError = err instanceof Error ? err.message : String(err);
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
    tail.catch((err: unknown) => console.warn("草稿本地落盘队列异常", err));
  }
  return q.tail;
}

function mutate(key: string, create: () => NoteLocalRecord, fn: (record: NoteLocalRecord) => void): void {
  const record = records.get(key) ?? create();
  fn(record);
  records.set(key, record);
  void schedulePersist(key);
  notify(key);
}

export function subscribeNoteStore(cb: (key: string) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function notify(key: string): void {
  keyVersions.set(key, (keyVersions.get(key) ?? 0) + 1);
  for (const cb of [...listeners]) cb(key);
}

export function notifyNoteStoreAll(): void {
  allGen++;
  for (const cb of [...listeners]) cb("*");
}

export interface NoteRecordView {
  doc: NoteDoc | null;
  local: NoteLocalBodyState;
  localError: string | null;
  server: NoteServerBodyState;
  baseRevision: number;
  noteId: string | null;
  pendingMutationId: string | null;
  conflict: NoteConflictInfo | null;
  denied: NoteDeniedInfo | null;
  overview: NoteStatusOverview;
  docVersion: number;
}

export async function getNoteRecord(
  session: NoteSessionRef,
  scope: NoteScope,
  options?: { strictRead?: boolean },
): Promise<NoteLocalRecord | null> {
  const key = noteKeyOf(session, scope);
  const cached = records.get(key);
  if (cached !== undefined) return cached;
  let raw: unknown;
  try {
    raw = await backend().get(key);
  } catch (err) {
    if (options?.strictRead === true) throw err;
    console.warn("草稿本地记录读取失败（不影响作答）", err);
    return null;
  }
  const written = records.get(key);
  if (written !== undefined) return written;
  if (raw === undefined || raw === null) return null;
  const revived = reviveRecord(raw);
  if (revived === null) return null;
  records.set(key, revived);
  return revived;
}

export function peekNoteRecord(session: NoteSessionRef, scope: NoteScope): NoteLocalRecord | null {
  return records.get(noteKeyOf(session, scope)) ?? null;
}

export async function getNoteDoc(session: NoteSessionRef, scope: NoteScope): Promise<NoteDoc | null> {
  const record = await getNoteRecord(session, scope);
  return record === null ? null : safeParseDoc(record.doc);
}

export function getNoteView(session: NoteSessionRef, scope: NoteScope): NoteRecordView | null {
  const key = noteKeyOf(session, scope);
  const record = records.get(key);
  if (record === undefined) return null;
  const keyVersion = keyVersions.get(key) ?? 0;
  const cached = viewCache.get(key);
  if (cached !== undefined && cached.allGen === allGen && cached.keyVersion === keyVersion) {
    return cached.view;
  }
  const uploading = uploadingKeys.has(key);
  const view: NoteRecordView = {
    doc: materializeDoc(record.doc),
    local: record.local,
    localError: record.localError,
    server: deriveServerState(record, uploading),
    baseRevision: record.baseRevision,
    noteId: record.noteId,
    pendingMutationId: record.pending?.mutationId ?? null,
    conflict: record.conflict,
    denied: record.denied,
    overview: deriveNoteStatusOverview(record, uploading),
    docVersion: record.docVersion,
  };
  viewCache.set(key, { allGen, keyVersion, view });
  return view;
}

export function writeNoteDoc(
  session: NoteSessionRef,
  scope: NoteScope,
  input: NoteDocInput,
  expectedFrozenAt?: string | null,
): number {
  const key = noteKeyOf(session, scope);
  mutate(key, freshRecord, (record) => applyWriteNoteDocMutation(record, input, expectedFrozenAt));
  return records.get(key)?.docVersion ?? 0;
}

async function mutateLoaded(
  session: NoteSessionRef,
  scope: NoteScope,
  create: (() => NoteLocalRecord) | null,
  fn: (record: NoteLocalRecord) => void,
): Promise<void> {
  const key = noteKeyOf(session, scope);
  const existing = records.get(key) ?? (await getNoteRecord(session, scope, { strictRead: true }));
  if (existing === null) {
    if (create !== null) mutate(key, create, fn);
    return;
  }
  mutate(key, () => existing, fn);
}

export async function applyServerLoad(
  session: NoteSessionRef,
  scope: NoteScope,
  raw: unknown,
  head?: NoteHeadData | null,
): Promise<void> {
  const serverDoc = parseNoteDocOrThrow(raw);
  await mutateLoaded(session, scope, freshRecord, (record) => applyLoadMutations(record, serverDoc, head));
}

export async function applyServerHead(session: NoteSessionRef, scope: NoteScope, head: NoteHeadData): Promise<void> {
  await mutateLoaded(session, scope, freshRecord, (record) => applyHeadInfo(record, head));
}

export async function applyUploadReceipt(
  session: NoteSessionRef,
  scope: NoteScope,
  mutationId: string,
  receipt: NoteVersionReceipt,
): Promise<void> {
  await mutateLoaded(session, scope, null, (record) => applyUploadReceiptMutation(record, mutationId, receipt));
}

export async function applyUploadConflict(
  session: NoteSessionRef,
  scope: NoteScope,
  current: NoteRevisionConflictCurrent | null,
  reason: string,
): Promise<void> {
  await mutateLoaded(session, scope, null, (record) => applyUploadConflictMutation(record, current, reason));
}

export async function applyUploadDenied(
  session: NoteSessionRef,
  scope: NoteScope,
  kind: "access" | "content",
  reason: string,
): Promise<void> {
  await mutateLoaded(session, scope, null, (record) => applyUploadDeniedMutation(record, kind, reason));
}

export async function resolveNoteConflict(
  session: NoteSessionRef,
  scope: NoteScope,
  choice: { keep: "local" } | { keep: "cloud"; doc: NoteDocInput; expectedMutationId?: string },
): Promise<void> {
  await mutateLoaded(session, scope, null, (record) => applyResolveNoteConflictMutation(record, choice));
}

export async function resolveNoteDeniedAdoptCloud(
  session: NoteSessionRef,
  scope: NoteScope,
  input: { doc: NoteDocInput; revision: number; noteId: string | null },
): Promise<void> {
  await mutateLoaded(session, scope, null, (record) => applyResolveDeniedAdoptCloudMutation(record, input));
}

export async function resetCorrectionSealed(session: NoteSessionRef, scope: NoteScope): Promise<void> {
  await mutateLoaded(session, scope, null, (record) => applyResetCorrectionSealedMutation(record));
}

export function setUploading(session: NoteSessionRef, scope: NoteScope, on: boolean): void {
  const key = noteKeyOf(session, scope);
  const had = uploadingKeys.has(key);
  if (on) uploadingKeys.add(key);
  else uploadingKeys.delete(key);
  if (had !== on) notify(key);
}

export async function clearCorrectionRecord(session: NoteSessionRef, scope: NoteScope): Promise<void> {
  await mutateLoaded(session, scope, null, (record) => applyClearCorrectionRecordMutation(record));
}

export async function ensureNoteLoaded(session: NoteSessionRef, scope: NoteScope): Promise<void> {
  const key = noteKeyOf(session, scope);
  if (records.has(key)) return;
  if (inflightScan !== null) {
    await inflightScan;
    if (records.has(key)) return;
  }
  await getNoteRecord(session, scope);
  notify(key);
}

export async function clearNoteDeniedAccess(session: NoteSessionRef, scope: NoteScope): Promise<boolean> {
  let cleared = false;
  await mutateLoaded(session, scope, null, (record) => {
    cleared = applyClearNoteDeniedAccessMutation(record);
  });
  return cleared;
}

export async function listPendingNotes(session: NoteSessionRef, attemptId?: string): Promise<NoteScope[]> {
  const scan = (async () => {
    const out: NoteScope[] = [];
    let pairs: Array<[string, unknown]>;
    try {
      pairs = await backend().getAll(attemptId === undefined ? sessionPrefix(session) : attemptPrefix(session, attemptId));
    } catch (err) {
      console.warn("草稿本地仓扫描失败（无法补传待传版本）", err);
      return out;
    }
    for (const [key, raw] of pairs) {
      const scope = parseNoteKey(key)?.scope;
      if (scope === undefined) continue;
      if (!records.has(key)) {
        const revived = reviveRecord(raw);
        if (revived !== null) records.set(key, revived);
      }
      const record = records.get(key);
      if (record !== undefined && record.pending !== null) out.push(scope);
    }
    return out;
  })();
  inflightScan = scan;
  try {
    return await scan;
  } finally {
    inflightScan = null;
  }
}

export async function loadScratchRecords(
  session: NoteSessionRef,
  attemptId: string,
  options?: { strictRead?: boolean },
): Promise<Map<string, NoteLocalRecord>> {
  let pairs: Array<[string, unknown]>;
  try {
    pairs = await backend().getAll(attemptPrefix(session, attemptId));
  } catch (err) {
    if (options?.strictRead === true) throw err;
    console.warn("草稿本地仓 attempt 扫描失败（不影响作答）", err);
    return new Map();
  }
  const out = new Map<string, NoteLocalRecord>();
  for (const [key, raw] of pairs) {
    const parsed = parseNoteKey(key);
    if (parsed === null || parsed.scope.phase !== "scratch") continue;
    if (!records.has(key)) {
      const revived = reviveRecord(raw);
      if (revived !== null) records.set(key, revived);
    }
    const record = records.get(key);
    if (record !== undefined) out.set(parsed.scope.questionId, record);
  }
  return out;
}

export function resetNoteStoreForTest(): void {
  clearCaches();
  listeners.clear();
}

export function bumpNoteBaseRevisionForTest(session: NoteSessionRef, scope: NoteScope, revision: number): void {
  const key = noteKeyOf(session, scope);
  const record = records.get(key);
  if (record === undefined) return;
  record.baseRevision = revision;
  notify(key);
}

export function settleNotePersistence(): Promise<void> {
  return Promise.all([...queues.values()].map((q) => q.tail)).then(() => undefined);
}

export async function assertLoadedNotesForPwaUpdate(session?: NoteSessionRef): Promise<void> {
  const prefix = session ? sessionPrefix(session) : null;
  const generation = backendGeneration;
  for (;;) {
    const pending = [...queues].filter(([key]) => !prefix || key.startsWith(prefix));
    if (pending.length === 0) break;
    await Promise.all(pending.map(([, queue]) => queue.tail));
    if (generation !== backendGeneration) throw new Error("草稿存储会话已变化，请重新更新");
  }
  for (const [key, record] of records) {
    if (prefix && !key.startsWith(prefix)) continue;
    if (record.local !== "saved") throw new Error(record.localError ?? "草稿本机保存未完成，请重试更新");
    if (session && (record.conflict || record.denied))
      throw new Error("仍有草稿同步冲突或权限问题，请先处理后更新");
    if (session && record.pending) throw new Error("仍有草稿未同步，请返回对应练习完成保存后更新");
  }
}

export async function retryNotePersistence(session: NoteSessionRef, scope: NoteScope): Promise<void> {
  const key = noteKeyOf(session, scope);
  if (records.get(key)?.local !== "failed") return;
  const tail = schedulePersist(key);
  notify(key);
  await tail;
  const saved = records.get(key);
  if (saved?.local === "failed") throw new Error(saved.localError ?? "本机草稿保存失败");
}
