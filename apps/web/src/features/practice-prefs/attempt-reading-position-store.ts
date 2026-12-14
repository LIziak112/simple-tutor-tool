/**
 * 练习与作业进行中阅读/焦点位置持久化存储（按来源 + 命名空间 + 账号 + 运行 ID 严格隔离）：
 * - 记录当前聚焦题目 `nodeId`、题号下标 `questionIndex`、题卡相对视口偏移 `offsetPx` 与兜底 `scrollTop`；
 * - 滚屏采样通过 `250ms` 尾沿节流合并落盘（`0ms` 内存即时可读，`pagehide` / `visibilitychange` 同步冲刷）；
 * - 受限沙箱/隐私模式自动平滑回退至有界内存缓存，账号切换互不串读。
 */
import {
  createScopedWebStorageKV,
  formatScopedStorageKey,
  normalizeStorageScopePart,
} from "@/lib/scoped-web-storage";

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

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function parseSnapshotCandidate(raw: unknown): AttemptReadingPositionSnapshot | null {
  if (!isPlainObject(raw)) return null;
  const nodeId = normalizeStorageScopePart(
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
  return { nodeId, questionIndex, offsetPx, scrollTop, updatedAt };
}

const attemptReadingKV = createScopedWebStorageKV<AttemptReadingPositionSnapshot>({
  area: "local",
  throttleMs: 250,
  validate: parseSnapshotCandidate,
});

export function buildAttemptReadingStorageKey(
  scope: AttemptReadingPositionScope,
): string | null {
  if (scope.sessionAborted) return null;
  const runPart = normalizeStorageScopePart(scope.runId);
  if (!runPart) return null;
  const accountPart = normalizeStorageScopePart(scope.accountId) ?? "guest";
  const namespacePart = normalizeStorageScopePart(scope.namespaceId) ?? "default";
  return formatScopedStorageKey(ATTEMPT_READING_POSITION_PREFIX, [
    namespacePart,
    accountPart,
    runPart,
  ]);
}

export function writeAttemptReadingPosition(
  storageKey: string | null,
  snapshot: AttemptReadingPositionSnapshot,
): void {
  if (!storageKey) return;
  const nodeId = normalizeStorageScopePart(snapshot.nodeId);
  if (!nodeId) return;
  attemptReadingKV.set(storageKey, {
    nodeId,
    questionIndex:
      Number.isInteger(snapshot.questionIndex) && snapshot.questionIndex >= 0
        ? snapshot.questionIndex
        : 0,
    offsetPx: Number.isFinite(snapshot.offsetPx) ? Math.round(snapshot.offsetPx) : 0,
    scrollTop:
      Number.isFinite(snapshot.scrollTop) && snapshot.scrollTop >= 0
        ? Math.round(snapshot.scrollTop)
        : 0,
    updatedAt: Number.isFinite(snapshot.updatedAt)
      ? Math.round(snapshot.updatedAt)
      : Date.now(),
  });
}

export function loadAttemptReadingPosition(
  storageKey: string | null,
): AttemptReadingPositionSnapshot | null {
  return attemptReadingKV.get(storageKey);
}

export function flushAttemptReadingPosition(storageKey?: string | null): void {
  attemptReadingKV.flush(storageKey);
}

export function clearAttemptReadingPositionMemory(): void {
  attemptReadingKV.clearMemory();
}
