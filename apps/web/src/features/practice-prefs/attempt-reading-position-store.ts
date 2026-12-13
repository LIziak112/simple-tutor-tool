/**
 * 练习与作业进行中阅读/焦点位置持久化存储（按账号 + 命名空间 + 运行 ID 严格隔离）：
 * - 记录当前聚焦题目 `nodeId`、题号下标 `questionIndex`、题卡相对视口偏移 `offsetPx` 与兜底 `scrollTop`；
 * - 置于 `features/practice-prefs/` 下集中管理 `localStorage` 读写，保持 `kernel/*` 零直接 `localStorage.setItem`；
 * - 受限沙箱/隐私模式自动平滑回退至同会话内存缓存，账号切换互不串读。
 */

export const ATTEMPT_READING_POSITION_PREFIX = "ownclass:attempt-reading-pos:v1:";

export interface AttemptReadingPositionSnapshot {
  readonly nodeId: string;
  readonly questionIndex: number;
  readonly offsetPx: number;
  readonly scrollTop: number;
  readonly updatedAt: number;
}

export interface AttemptReadingPositionScope {
  readonly runId: string;
  readonly accountId?: string | null | undefined;
  readonly namespaceId?: string | null | undefined;
  readonly sessionAborted?: boolean | undefined;
}

const attemptReadingMemoryFallback = new Map<
  string,
  AttemptReadingPositionSnapshot
>();
const MAX_MEMORY_FALLBACK_ENTRIES = 64;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function normalizeScopePart(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === "undefined" || trimmed === "null") {
    return null;
  }
  return trimmed;
}

export function buildAttemptReadingStorageKey(
  scope: AttemptReadingPositionScope,
): string | null {
  if (scope.sessionAborted) return null;
  const runPart = normalizeScopePart(scope.runId);
  if (!runPart) return null;
  const accountPart = normalizeScopePart(scope.accountId) ?? "guest";
  const namespacePart = normalizeScopePart(scope.namespaceId) ?? "default";
  const originPart =
    typeof location !== "undefined" && typeof location.origin === "string"
      ? location.origin
      : "";
  return `${ATTEMPT_READING_POSITION_PREFIX}${JSON.stringify([
    originPart,
    namespacePart,
    accountPart,
    runPart,
  ])}`;
}

function parseSnapshotCandidate(
  raw: unknown,
): AttemptReadingPositionSnapshot | null {
  if (!isPlainObject(raw)) return null;
  const nodeId = normalizeScopePart(
    typeof raw["nodeId"] === "string" ? raw["nodeId"] : null,
  );
  if (!nodeId) return null;
  const rawIdx = raw["questionIndex"];
  const questionIndex =
    typeof rawIdx === "number" && Number.isInteger(rawIdx) && rawIdx >= 0
      ? rawIdx
      : 0;
  const rawOffset = raw["offsetPx"];
  const offsetPx =
    typeof rawOffset === "number" && Number.isFinite(rawOffset)
      ? Math.round(rawOffset)
      : 0;
  const rawScrollTop = raw["scrollTop"];
  const scrollTop =
    typeof rawScrollTop === "number" &&
    Number.isFinite(rawScrollTop) &&
    rawScrollTop >= 0
      ? Math.round(rawScrollTop)
      : 0;
  const rawUpdatedAt = raw["updatedAt"];
  const updatedAt =
    typeof rawUpdatedAt === "number" && Number.isFinite(rawUpdatedAt)
      ? Math.round(rawUpdatedAt)
      : 0;
  return {
    nodeId,
    questionIndex,
    offsetPx,
    scrollTop,
    updatedAt,
  };
}

export function writeAttemptReadingPosition(
  storageKey: string | null,
  snapshot: AttemptReadingPositionSnapshot,
): void {
  if (!storageKey) return;
  const nodeId = normalizeScopePart(snapshot.nodeId);
  if (!nodeId) return;
  const normalized: AttemptReadingPositionSnapshot = {
    nodeId,
    questionIndex:
      Number.isInteger(snapshot.questionIndex) && snapshot.questionIndex >= 0
        ? snapshot.questionIndex
        : 0,
    offsetPx: Number.isFinite(snapshot.offsetPx)
      ? Math.round(snapshot.offsetPx)
      : 0,
    scrollTop:
      Number.isFinite(snapshot.scrollTop) && snapshot.scrollTop >= 0
        ? Math.round(snapshot.scrollTop)
        : 0,
    updatedAt: Number.isFinite(snapshot.updatedAt)
      ? Math.round(snapshot.updatedAt)
      : Date.now(),
  };

  if (
    !attemptReadingMemoryFallback.has(storageKey) &&
    attemptReadingMemoryFallback.size >= MAX_MEMORY_FALLBACK_ENTRIES
  ) {
    const oldest = attemptReadingMemoryFallback.keys().next().value;
    if (oldest !== undefined) attemptReadingMemoryFallback.delete(oldest);
  }
  attemptReadingMemoryFallback.set(storageKey, normalized);

  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(normalized));
  } catch {
    // 隐私模式或存储配额满时平滑降级为内存快照
  }
}

export function loadAttemptReadingPosition(
  storageKey: string | null,
): AttemptReadingPositionSnapshot | null {
  if (!storageKey) return null;
  if (typeof window === "undefined") {
    return attemptReadingMemoryFallback.get(storageKey) ?? null;
  }
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === null) return null;
    return parseSnapshotCandidate(JSON.parse(raw));
  } catch {
    return attemptReadingMemoryFallback.get(storageKey) ?? null;
  }
}

export function clearAttemptReadingPositionMemory(): void {
  attemptReadingMemoryFallback.clear();
}
