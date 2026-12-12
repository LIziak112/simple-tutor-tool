import { useCallback, useSyncExternalStore } from "react";
import {
  createExternalPrefStore,
  type ExternalPrefStore,
} from "@/lib/create-external-pref-store";

/** 首页常学课程 / 今日教学台常带班级展示架硬上限，防止多课程退化为卡片墙 */
export const MAX_HOME_PINNED_CARDS = 3;

const STORAGE_PREFIX = "ownclass.pins.v1:";
const EMPTY_PINS: readonly string[] = [];
const storeCache = new Map<string, ExternalPrefStore<readonly string[]>>();

function getEmptyPins(): readonly string[] {
  return EMPTY_PINS;
}

const noopSubscribe = (): (() => void) => () => {};

/**
 * 仅在身份 ID 已确认（非空字符串）时生成隔离存储键；
 * 身份尚未解析（如冷加载 pending）时返回 `null`，杜绝 `guest -> userId` 突变引发的卡片重排闪动与假置顶丢失。
 */
export function buildPinScopeKey(
  role: "student" | "teacher",
  accountId: string | null | undefined,
): string | null {
  const trimmed = accountId?.trim();
  return trimmed ? `${role}:${trimmed}` : null;
}

function readStoredPins(scopeKey: string): readonly string[] {
  if (typeof window === "undefined") return EMPTY_PINS;
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${scopeKey}`);
    if (!raw) return EMPTY_PINS;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_PINS;
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
        seen.add(item);
        unique.push(item);
      }
    }
    return unique;
  } catch {
    return EMPTY_PINS;
  }
}

function writeStoredPins(scopeKey: string, next: readonly string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      `${STORAGE_PREFIX}${scopeKey}`,
      JSON.stringify(next),
    );
  } catch {
    // 忽略受限沙箱或无痕模式写入异常，保持内存态可用
  }
}

export function getPinStore(
  scopeKey: string,
): ExternalPrefStore<readonly string[]> {
  const existing = storeCache.get(scopeKey);
  if (existing) return existing;
  const created = createExternalPrefStore<readonly string[]>(
    readStoredPins(scopeKey),
  );
  storeCache.set(scopeKey, created);
  return created;
}

export function togglePinnedId(
  scopeKey: string,
  id: string,
): readonly string[] {
  const store = getPinStore(scopeKey);
  const current = store.get();
  const next = current.includes(id)
    ? current.filter((item) => item !== id)
    : [id, ...current];
  store.set(next);
  writeStoredPins(scopeKey, next);
  return next;
}

export function resetPinStoreCacheForTests(): void {
  storeCache.clear();
}

export function usePinnedIds(scopeKey: string | null): {
  readonly pinnedIds: readonly string[];
  readonly canPin: boolean;
  readonly isPinned: (id: string) => boolean;
  readonly togglePin: (id: string) => void;
} {
  const store = scopeKey !== null ? getPinStore(scopeKey) : null;
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      store ? store.subscribe(onStoreChange) : noopSubscribe(),
    [store],
  );
  const getSnapshot = useCallback(
    () => (store ? store.get() : EMPTY_PINS),
    [store],
  );

  const pinnedIds = useSyncExternalStore(subscribe, getSnapshot, getEmptyPins);

  const isPinned = useCallback(
    (id: string) => pinnedIds.includes(id),
    [pinnedIds],
  );

  const togglePin = useCallback(
    (id: string) => {
      if (scopeKey === null) return;
      togglePinnedId(scopeKey, id);
    },
    [scopeKey],
  );

  return {
    pinnedIds,
    canPin: scopeKey !== null,
    isPinned,
    togglePin,
  };
}

/**
 * 按星标先后顺序排在最前，未星标条目严格保持服务端下发的原相对顺序，
 * 确保课程工作台排序与首页 `selectPinnedShelf` 展示架顺序 1:1 一致。
 */
export function sortByPinnedOrder<T extends { readonly id: string }>(
  items: readonly T[],
  pinnedIds: readonly string[],
): T[] {
  if (pinnedIds.length === 0 || items.length <= 1) {
    return [...items];
  }
  const rankMap = new Map<string, number>();
  pinnedIds.forEach((id, idx) => {
    if (!rankMap.has(id)) rankMap.set(id, idx);
  });
  return items
    .map((item, originalIndex) => ({
      item,
      pinRank: rankMap.get(item.id) ?? Number.POSITIVE_INFINITY,
      originalIndex,
    }))
    .sort((a, b) =>
      a.pinRank !== b.pinRank
        ? a.pinRank - b.pinRank
        : a.originalIndex - b.originalIndex,
    )
    .map((entry) => entry.item);
}

export interface PinnedShelfResult<T> {
  readonly shelfItems: readonly T[];
  readonly explicitPinnedCount: number;
  readonly totalCount: number;
  readonly hasOverflow: boolean;
}

/**
 * 截取首页展示架（默认最多 3 张）：
 * 1. 优先按用户手动星标顺序放入；
 * 2. 不足上限时按原列表顺序补齐；
 * 3. 总数大于上限时返回 `hasOverflow: true` 供顶部渲染「查看全部 N 门/个」入口。
 */
export function selectPinnedShelf<T extends { readonly id: string }>(
  items: readonly T[],
  pinnedIds: readonly string[],
  limit: number = MAX_HOME_PINNED_CARDS,
): PinnedShelfResult<T> {
  if (items.length === 0 || limit <= 0) {
    return {
      shelfItems: [],
      explicitPinnedCount: 0,
      totalCount: items.length,
      hasOverflow: false,
    };
  }
  const byId = new Map(items.map((item) => [item.id, item]));
  const picked: T[] = [];
  const pickedIds = new Set<string>();
  let explicitPinnedCount = 0;

  for (const id of pinnedIds) {
    const found = byId.get(id);
    if (!found || pickedIds.has(id)) continue;
    explicitPinnedCount += 1;
    if (picked.length < limit) {
      picked.push(found);
      pickedIds.add(id);
    }
  }

  for (const item of items) {
    if (picked.length >= limit) break;
    if (pickedIds.has(item.id)) continue;
    picked.push(item);
    pickedIds.add(item.id);
  }

  return {
    shelfItems: picked,
    explicitPinnedCount,
    totalCount: items.length,
    hasOverflow: items.length > limit,
  };
}
