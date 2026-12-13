/**
 * 讲练阅读位置持久化存储（按账号 + 单元隔离的 localStorage 锚点与视口偏移存储）：
 * - 存储章节/题目锚点 ID（anchorId / questionId）+ 视口相对偏移（offsetPx）+ 兜底 scrollTop；
 * - 匿名态平滑降级至 anonymous 作用域，受限沙箱环境自动回退至内存快照。
 */

export const LESSON_READING_POSITION_STORAGE_PREFIX = 'ownclass:lesson-reading-pos:v2:';

export interface LessonReadingPositionSnapshot {
  readonly anchorId: string | null;
  readonly questionId?: string | null | undefined;
  readonly offsetPx: number;
  readonly scrollTop: number;
  readonly updatedAt: number;
}

export interface LessonReadingPositionScope {
  readonly accountId?: string | null | undefined;
  readonly unitId?: string | null | undefined;
}

const lessonReadingFallbackMemory = new Map<string, LessonReadingPositionSnapshot>();

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function normalizeReadingScopePart(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function buildLessonReadingStorageKey(
  scope: LessonReadingPositionScope,
  fallbackUnitId?: string,
): string {
  const accountPart = normalizeReadingScopePart(scope.accountId) ?? 'anonymous';
  const unitPart =
    normalizeReadingScopePart(scope.unitId) ??
    normalizeReadingScopePart(fallbackUnitId) ??
    'unknown';
  return `${LESSON_READING_POSITION_STORAGE_PREFIX}${encodeURIComponent(accountPart)}:${encodeURIComponent(unitPart)}`;
}

function parseReadingSnapshot(raw: unknown): LessonReadingPositionSnapshot | null {
  if (!isPlainRecord(raw)) return null;
  const anchorId =
    typeof raw['anchorId'] === 'string' && raw['anchorId'].trim().length > 0
      ? raw['anchorId'].trim()
      : null;
  const questionId =
    typeof raw['questionId'] === 'string' && raw['questionId'].trim().length > 0
      ? raw['questionId'].trim()
      : null;
  const offsetPx =
    typeof raw['offsetPx'] === 'number' && Number.isFinite(raw['offsetPx'])
      ? Math.round(raw['offsetPx'])
      : 0;
  const scrollTop =
    typeof raw['scrollTop'] === 'number' &&
    Number.isFinite(raw['scrollTop']) &&
    raw['scrollTop'] >= 0
      ? Math.round(raw['scrollTop'])
      : 0;
  const updatedAt =
    typeof raw['updatedAt'] === 'number' && Number.isFinite(raw['updatedAt'])
      ? Math.round(raw['updatedAt'])
      : 0;
  return { anchorId, questionId, offsetPx, scrollTop, updatedAt };
}

export function writeLessonReadingPosition(
  storageKey: string,
  snapshot: LessonReadingPositionSnapshot,
): void {
  if (!storageKey || !Number.isFinite(snapshot.scrollTop) || snapshot.scrollTop < 0) return;
  const normalized: LessonReadingPositionSnapshot = {
    anchorId: normalizeReadingScopePart(snapshot.anchorId),
    questionId: normalizeReadingScopePart(snapshot.questionId),
    offsetPx: Number.isFinite(snapshot.offsetPx) ? Math.round(snapshot.offsetPx) : 0,
    scrollTop: Math.round(snapshot.scrollTop),
    updatedAt: Number.isFinite(snapshot.updatedAt) ? Math.round(snapshot.updatedAt) : Date.now(),
  };
  lessonReadingFallbackMemory.set(storageKey, normalized);
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(normalized));
  } catch {
    // 忽略受限存储环境异常，回退至内存快照
  }
}

export function loadLessonReadingPosition(
  storageKey: string,
): LessonReadingPositionSnapshot | null {
  if (!storageKey) return null;
  if (typeof window === 'undefined') {
    return lessonReadingFallbackMemory.get(storageKey) ?? null;
  }
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === null) return null;
    return parseReadingSnapshot(JSON.parse(raw) as unknown);
  } catch {
    return lessonReadingFallbackMemory.get(storageKey) ?? null;
  }
}
