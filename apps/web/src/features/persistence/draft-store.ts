import type {
  AttemptAnswerConflictCurrent,
  InkDoc,
  StudentAnswer,
} from "@tutor/contract";
import { createStore, del, get, set, update } from "idb-keyval";
import {
  clearConfirmedDraft,
  type LocalDraftConflict,
  mergePersistedDraft,
  readDraftRecord,
} from "@/features/persistence/draft-persistence";
import { randomUuid } from "@/lib/uuid";
import {
  digestOf,
  inkDigestOf,
  unsyncedAnswerIds,
  unsyncedInkIds,
} from "./draft-merge";

/**
 * 材料圈画冻结基准元数据：cssWidth/cssHeight=首笔落笔时的活排版宽高（CSS px）。
 */
export interface MaterialInkBaseMeta {
  readonly cssWidth: number;
  readonly cssHeight?: number;
}
export interface LocalSnapshotBinding {
  digest: string;
  frozenAt: string | null;
}

/** 一份 attempt 的本地草稿记录（IndexedDB 值形态） */
export interface AttemptDraftRecord {
  answers: Record<string, StudentAnswer>;
  inks: Record<string, InkDoc>;
  materialInks?: Record<string, InkDoc>;
  materialInkBases?: Record<string, MaterialInkBaseMeta>;
  savedAt: number;
  syncedAt: number;
  answerDigests: Record<string, string>;
  inkDigests: Record<string, string>;
  answerRevisions?: Record<string, number>;
  answerMutationIds?: Record<string, string>;
  answerQuestionRevisions?: Record<string, string>;
  inkSnapshotBindings?: Record<string, LocalSnapshotBinding>;
  materialSnapshotBindings?: Record<string, LocalSnapshotBinding>;
  answerConflicts?: Record<string, AttemptAnswerConflictCurrent>;
  localConflicts?: LocalDraftConflict[];
}

/** 底层键值存取的最小面（idb-keyval 的 get/set/del 子集；注入内存版便于单测） */
export interface KVBackend {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  update?(key: string, change: (current: unknown) => unknown): Promise<void>;
}

const DRAFT_WRITE_DEBOUNCE_MS = 300;
const DRAFT_DB = "tutor-drafts";
const DRAFT_STORE = "drafts";

type DraftSession = { origin: string; studentId: string };
type DraftPersistenceState = "saving" | "saved" | "failed";

let draftSession: DraftSession | null = null;
let activeBackend: KVBackend | null = null;
let backendGeneration = 0;

const persistenceStates = new Map<string, DraftPersistenceState>();
const writeVersions = new Map<string, number>();
const persistenceListeners = new Set<() => void>();
const cache = new Map<string, AttemptDraftRecord>();
const baselines = new Map<string, { record: AttemptDraftRecord }>();
const persistedHeads = new Map<string, AttemptDraftRecord>();
const writeTails = new Map<string, Promise<void>>();
const inFlightWrites = new Map<
  string,
  { generation: number; version: number; task: Promise<void> }
>();
const writeTimers = new Map<string, ReturnType<typeof setTimeout>>();

const keyOf = (attemptId: string) =>
  draftSession === null
    ? `draft:${attemptId}`
    : `draft:${JSON.stringify([draftSession.origin, draftSession.studentId, attemptId])}`;

/** 画布持有本页已打开的文档，普通落盘不替换它的编辑基线。 */
function editingView(
  local: AttemptDraftRecord,
  stored: AttemptDraftRecord,
): AttemptDraftRecord {
  return {
    ...stored,
    inks: { ...local.inks },
    inkSnapshotBindings: { ...local.inkSnapshotBindings },
    inkDigests: { ...local.inkDigests },
    materialInks: { ...local.materialInks },
    materialSnapshotBindings: { ...local.materialSnapshotBindings },
    materialInkBases: { ...local.materialInkBases },
  };
}

export function getDraftSessionEpoch(): number {
  return backendGeneration;
}

export function currentDraftSession(): Readonly<DraftSession> | null {
  return draftSession;
}

/** 切账号前启动旧稿落盘；迟到读写回执不能进入新账号的内存仓。 */
export function bindDraftSession(session: DraftSession | null): void {
  if (
    draftSession?.origin === session?.origin &&
    draftSession?.studentId === session?.studentId
  )
    return;
  for (const attemptId of cache.keys()) void writeNow(attemptId);
  backendGeneration++;
  for (const timer of writeTimers.values()) clearTimeout(timer);
  writeTimers.clear();
  cache.clear();
  baselines.clear();
  persistedHeads.clear();
  persistenceStates.clear();
  writeVersions.clear();
  draftSession = session;
}

function emptyRecord(): AttemptDraftRecord {
  return {
    answers: {},
    inks: {},
    materialInks: {},
    savedAt: 0,
    syncedAt: 0,
    answerDigests: {},
    inkDigests: {},
  };
}

/** 内存后端（jsdom 自动回退与单测隔离用；不持久） */
export function memoryBackend(): KVBackend {
  const map = new Map<string, unknown>();
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value);
    },
    del: async (key) => {
      map.delete(key);
    },
    async update(key, change) {
      await this.set(
        key,
        structuredClone(change(structuredClone(map.get(key)))),
      );
    },
  };
}

function idbBackend(): KVBackend {
  const store = createStore(DRAFT_DB, DRAFT_STORE);
  return {
    get: (key) => get(key, store),
    set: (key, value) => set(key, value, store),
    del: (key) => del(key, store),
    update: (key, change) => update(key, change, store),
  };
}

export function subscribeDraftPersistence(listener: () => void): () => void {
  persistenceListeners.add(listener);
  return () => persistenceListeners.delete(listener);
}

export function getDraftPersistenceState(attemptId: string): DraftPersistenceState {
  return persistenceStates.get(attemptId) ?? "saved";
}

function setPersistenceState(attemptId: string, state: DraftPersistenceState): void {
  if (persistenceStates.get(attemptId) === state) return;
  persistenceStates.set(attemptId, state);
  for (const listener of persistenceListeners) listener();
}

export function installDraftBackend(backend: KVBackend): void {
  draftSession = null;
  backendGeneration++;
  persistenceStates.clear();
  writeVersions.clear();
  for (const timer of writeTimers.values()) clearTimeout(timer);
  writeTimers.clear();
  cache.clear();
  baselines.clear();
  persistedHeads.clear();
  activeBackend = backend;
}

function backend(): KVBackend {
  if (activeBackend === null) {
    activeBackend =
      typeof indexedDB === "undefined" ? memoryBackend() : idbBackend();
  }
  return activeBackend;
}

async function safeGet(
  attemptId: string,
  storageKey = keyOf(attemptId),
  strictRead = false,
): Promise<AttemptDraftRecord | null> {
  try {
    const value = await backend().get(storageKey);
    if (value === undefined || value === null) return null;
    return readDraftRecord(value);
  } catch (err) {
    if (strictRead) throw err;
    console.warn("草稿本地读取失败（不影响作答）", err);
    return null;
  }
}

function mutate(attemptId: string, fn: (record: AttemptDraftRecord) => void): void {
  const record = cache.get(attemptId) ?? emptyRecord();
  fn(record);
  cache.set(attemptId, record);
  scheduleWrite(attemptId);
  for (const listener of persistenceListeners) listener();
}

function scheduleWrite(attemptId: string): void {
  writeVersions.set(attemptId, (writeVersions.get(attemptId) ?? 0) + 1);
  setPersistenceState(attemptId, "saving");
  if (writeTimers.has(attemptId)) return;
  writeTimers.set(
    attemptId,
    setTimeout(() => {
      writeTimers.delete(attemptId);
      void writeNow(attemptId);
    }, DRAFT_WRITE_DEBOUNCE_MS),
  );
}

function clearWriteTimer(attemptId: string): void {
  const timer = writeTimers.get(attemptId);
  if (timer !== undefined) {
    clearTimeout(timer);
    writeTimers.delete(attemptId);
  }
}

function queueWrite(key: string, task: () => Promise<void>): Promise<void> {
  const tail = (writeTails.get(key) ?? Promise.resolve()).then(task, task);
  writeTails.set(key, tail);
  const remove = () => {
    if (writeTails.get(key) === tail) writeTails.delete(key);
  };
  void tail.then(remove, remove);
  return tail;
}

async function updateRecord(
  storage: KVBackend,
  key: string,
  change: (current: AttemptDraftRecord) => AttemptDraftRecord | undefined,
): Promise<AttemptDraftRecord | undefined> {
  let saved: AttemptDraftRecord | undefined;
  const apply = (value: unknown) => {
    saved = change(readDraftRecord(value));
    return saved;
  };
  if (storage.update) await storage.update(key, apply);
  else {
    const next = apply(await storage.get(key));
    if (next === undefined) await storage.del(key);
    else await storage.set(key, next);
  }
  return saved;
}

async function writeNow(attemptId: string): Promise<void> {
  clearWriteTimer(attemptId);
  const record = cache.get(attemptId);
  const key = keyOf(attemptId);
  const version = writeVersions.get(attemptId);
  if (record === undefined || version === undefined) return writeTails.get(key);
  const generation = backendGeneration;
  const inFlight = inFlightWrites.get(key);
  if (inFlight?.generation === generation && inFlight.version === version)
    return inFlight.task;
  const storage = backend();
  const snapshot = structuredClone(record);
  const baseline = baselines.get(attemptId) ?? { record: emptyRecord() };
  baselines.set(attemptId, baseline);
  setPersistenceState(attemptId, "saving");
  const current = () =>
    generation === backendGeneration &&
    version === writeVersions.get(attemptId);
  const task = queueWrite(key, async () => {
    try {
      const merged = await updateRecord(storage, key, (stored) =>
        mergePersistedDraft(baseline.record, snapshot, stored),
      );
      baseline.record = snapshot;
      if (current() && merged) {
        const local = editingView(snapshot, merged);
        baseline.record = structuredClone(local);
        persistedHeads.set(attemptId, merged);
        cache.set(attemptId, local);
        setPersistenceState(attemptId, "saved");
      }
    } catch (err) {
      if (current()) setPersistenceState(attemptId, "failed");
      console.warn("草稿本地写入失败（不影响作答）", err);
    }
  });
  inFlightWrites.set(key, { generation, version, task });
  const complete = () => {
    if (inFlightWrites.get(key)?.task === task) inFlightWrites.delete(key);
  };
  void task.then(complete, complete);
  return task;
}

async function loadDraft(
  attemptId: string,
  options?: { strictRead?: boolean },
): Promise<AttemptDraftRecord | null> {
  const cached = cache.get(attemptId);
  if (cached !== undefined) return cached;
  const generation = backendGeneration;
  const stored = await safeGet(attemptId, keyOf(attemptId), options?.strictRead);
  if (generation !== backendGeneration) return null;
  const written = cache.get(attemptId);
  if (written !== undefined) return written;
  if (stored !== null) {
    cache.set(attemptId, stored);
    persistedHeads.set(attemptId, structuredClone(stored));
    baselines.set(attemptId, { record: structuredClone(stored) });
  }
  return stored;
}

/** 更新只复核当前会话已加载稿，不扫描历史记录，也不删除未同步材料。 */
export function hasLoadedDraftsForPwaUpdate(): boolean {
  return cache.size > 0;
}

export async function assertLoadedDraftsForPwaUpdate(): Promise<void> {
  const generation = backendGeneration;
  for (;;) {
    const versions = new Map(writeVersions);
    await Promise.all(
      [...cache.keys()].map((attemptId) => writeNow(attemptId)),
    );
    if (generation !== backendGeneration)
      throw new Error("作答会话已切换，请重新更新");
    if (
      [...writeVersions].some(([id, version]) => versions.get(id) !== version)
    )
      continue;
    for (const [attemptId, record] of cache) {
      if (getDraftPersistenceState(attemptId) !== "saved")
        throw new Error("仍有作答或手写未存入本机，请保持页面打开并重试更新");
      if (record.localConflicts?.length)
        throw new Error("仍有本机稿件冲突，请先选择要保留的版本");
      if (Object.keys(record.answerConflicts ?? {}).length > 0)
        throw new Error("仍有作答同步冲突，请先处理后更新");
      if (
        unsyncedAnswerIds(record).length > 0 ||
        unsyncedInkIds(record).length > 0
      )
        throw new Error("仍有作答或手写未同步，请返回对应练习完成保存后更新");
    }
    return;
  }
}

export const draftStore = {
  /** 清除恢复只复制已核对版本的正文，保留原卷，并重建新卷同步基线。 */
  async restoreClearedDraft(
    attemptId: string,
    source: AttemptDraftRecord,
    expectedFrozenAt?: string | null,
    questionRevisions: Readonly<Record<string, string>> = {},
  ): Promise<void> {
    const generation = backendGeneration;
    await loadDraft(attemptId, { strictRead: true });
    if (generation !== backendGeneration) throw new Error("作答会话已切换");
    mutate(attemptId, (record) => {
      for (const [id, answer] of Object.entries(source.answers)) {
        record.answers[id] ??= structuredClone(answer);
        if (
          questionRevisions[id] &&
          digestOf(record.answers[id]) === digestOf(answer)
        ) {
          record.answerQuestionRevisions ??= {};
          record.answerQuestionRevisions[id] = questionRevisions[id];
        }
      }
      for (const [id, doc] of Object.entries(source.inks)) {
        const { serverRevision: _revision, ...body } = doc;
        record.inks[id] ??= structuredClone(body);
        if (
          expectedFrozenAt !== undefined &&
          inkDigestOf(record.inks[id]) === inkDigestOf(body)
        ) {
          record.inkSnapshotBindings ??= {};
          record.inkSnapshotBindings[id] = {
            digest: inkDigestOf(body),
            frozenAt: expectedFrozenAt,
          };
        }
      }
      record.materialInks = { ...source.materialInks, ...record.materialInks };
      if (expectedFrozenAt !== undefined)
        for (const [id, doc] of Object.entries(source.materialInks ?? {})) {
          if (
            record.materialInks[id] &&
            inkDigestOf(record.materialInks[id]) === inkDigestOf(doc)
          ) {
            record.materialSnapshotBindings ??= {};
            record.materialSnapshotBindings[id] = {
              digest: inkDigestOf(doc),
              frozenAt: expectedFrozenAt,
            };
          }
        }
      record.materialInkBases = {
        ...source.materialInkBases,
        ...record.materialInkBases,
      };
      record.savedAt = Date.now();
    });
    await writeNow(attemptId);
    if (generation !== backendGeneration) throw new Error("作答会话已切换");
    if (getDraftPersistenceState(attemptId) !== "saved")
      throw new Error("本机草稿恢复保存失败，请重试");
  },

  /** 仅在服务端已验证本人作答归属后调用；旧稿迁入新键，原键继续保留。 */
  async recoverLegacyDraft(attemptId: string): Promise<AttemptDraftRecord | null> {
    const generation = backendGeneration;
    const current = await loadDraft(attemptId, { strictRead: true });
    if (generation !== backendGeneration || current !== null || draftSession === null)
      return current;
    const legacy = await safeGet(attemptId, `draft:${attemptId}`, true);
    if (generation !== backendGeneration) return null;
    if (legacy) {
      cache.set(attemptId, legacy);
      scheduleWrite(attemptId);
    }
    return legacy;
  },

  loadDraft,

  saveAnswer(
    attemptId: string,
    questionId: string,
    answer: StudentAnswer,
    questionRevisionId?: string,
  ): void {
    mutate(attemptId, (record) => {
      record.answers[questionId] = answer;
      if (questionRevisionId !== undefined) {
        record.answerQuestionRevisions ??= {};
        record.answerQuestionRevisions[questionId] = questionRevisionId;
      }
      record.answerMutationIds ??= {};
      record.answerMutationIds[questionId] = randomUuid();
      record.savedAt = Date.now();
    });
  },

  saveInk(
    attemptId: string,
    questionId: string,
    doc: InkDoc,
    expectedFrozenAt?: string | null,
  ): void {
    mutate(attemptId, (record) => {
      record.inks[questionId] = doc;
      if (expectedFrozenAt !== undefined) {
        record.inkSnapshotBindings ??= {};
        record.inkSnapshotBindings[questionId] = {
          digest: inkDigestOf(doc),
          frozenAt: expectedFrozenAt,
        };
      }
      record.savedAt = Date.now();
    });
  },

  inkSnapshotToken(attemptId: string, questionId: string, doc: InkDoc): string | null | undefined {
    const binding = cache.get(attemptId)?.inkSnapshotBindings?.[questionId];
    return binding?.digest === inkDigestOf(doc) ? binding.frozenAt : undefined;
  },

  saveMaterialInk(
    attemptId: string,
    materialId: string,
    doc: InkDoc,
    expectedFrozenAt?: string | null,
  ): void {
    mutate(attemptId, (record) => {
      record.materialInks ??= {};
      record.materialInks[materialId] = doc;
      if (expectedFrozenAt !== undefined) {
        record.materialSnapshotBindings ??= {};
        record.materialSnapshotBindings[materialId] = {
          digest: inkDigestOf(doc),
          frozenAt: expectedFrozenAt,
        };
      }
      record.savedAt = Date.now();
    });
  },

  markAnswerSynced(
    attemptId: string,
    questionId: string,
    answer: StudentAnswer,
    revision?: number,
  ): Promise<void> {
    mutate(attemptId, (record) => {
      if (
        revision !== undefined &&
        revision < (record.answerRevisions?.[questionId] ?? 0)
      )
        return;
      record.answers[questionId] ??= answer;
      record.answerDigests[questionId] = digestOf(answer);
      if (revision !== undefined) {
        record.answerRevisions ??= {};
        record.answerRevisions[questionId] = revision;
      }
    });
    return writeNow(attemptId);
  },

  async clearDraft(attemptId: string): Promise<void> {
    const generation = backendGeneration;
    const version = writeVersions.get(attemptId);
    const key = keyOf(attemptId);
    const storage = backend();
    await writeNow(attemptId);
    if (
      generation !== backendGeneration ||
      getDraftPersistenceState(attemptId) === "failed"
    )
      return;
    try {
      await queueWrite(key, async () => {
        const remaining = await updateRecord(storage, key, clearConfirmedDraft);
        if (
          generation !== backendGeneration ||
          version !== writeVersions.get(attemptId)
        )
          return;
        if (remaining) {
          cache.set(attemptId, remaining);
          persistedHeads.set(attemptId, structuredClone(remaining));
          baselines.set(attemptId, { record: structuredClone(remaining) });
        } else {
          cache.delete(attemptId);
          persistedHeads.delete(attemptId);
          baselines.delete(attemptId);
        }
        writeVersions.delete(attemptId);
        setPersistenceState(attemptId, "saved");
        for (const listener of persistenceListeners) listener();
      });
    } catch (err) {
      console.warn("草稿清除失败（不影响交卷）", err);
    }
  },

  async flush(attemptId: string): Promise<void> {
    const generation = backendGeneration;
    let version: number | undefined;
    do {
      version = writeVersions.get(attemptId);
      await writeNow(attemptId);
    } while (
      generation === backendGeneration &&
      version !== writeVersions.get(attemptId)
    );
  },
};
