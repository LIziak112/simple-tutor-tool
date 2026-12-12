import { useCallback, useSyncExternalStore } from "react";
import {
  createExternalPrefStore,
  type ExternalPrefStore,
} from "@/lib/create-external-pref-store";

/** 首页常学课程/常带班级卡片硬上限，避免多课程时首页退化为长卡片墙 */
export const MAX_HOME_PINNED_CARDS = 3;

const STORAGE_PREFIX = "ownclass.pins.v1:";
const EMPTY_PINS: readonly string[] = [];
const storeCache = new Map<string, ExternalPrefStore<readonly string[]>>();

function getEmptyPins(): readonly string[] {
  return EMPTY_PINS;
}

function readStoredPins(scopeKey: string): readonly string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${scopeKey}`);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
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
    return [];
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
    // 忽略受限沙箱/无痕模式存储异常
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

export function togglePinnedId(scopeKey: string, id: string): readonly string[] {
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

export function usePinnedIds(scopeKey: string): {
  readonly pinnedIds: readonly string[];
  readonly isPinned: (id: string) => boolean;
  readonly togglePin: (id: string) => void;
} {
  const store = getPinStore(scopeKey);
  const pinnedIds = useSyncExternalStore(
    store.subscribe,
    store.get,
    getEmptyPins,
  );

  const isPinned = useCallback(
    (id: string) => pinnedIds.includes(id),
    [pinnedIds],
  );

  const togglePin = useCallback(
    (id: string) => {
      togglePinnedId(scopeKey, id);
    },
    [scopeKey],
  );

  return { pinnedIds, isPinned, togglePin };
}

export interface PinnedShelfResult<T> {
  readonly shelfItems: readonly T[];
  readonly explicitPinnedCount: number;
  readonly totalCount: number;
  readonly hasOverflow: boolean;
}

/**
 * 严格截取首页展示架（默认最多 3 张）：
 * 1. 优先按用户手动星标顺序放入；
 * 2. 不足上限时按原列表顺序自动补齐；
 * 3. 总数大于上限时返回 `hasOverflow: true` 供顶部渲染「查看全部 N 门」入口。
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
