/**
 * Unified Scoped Web Storage Factory (`localStorage` / `sessionStorage` + bounded LRU fallback).
 *
 * - Enforces canonical JSON tuple keys `[origin, ...scopeParts]` so distinct origins, tenants,
 *   accounts, and runs never collide in the same browser tab or across tabs.
 * - Never throws on Safari Private Mode, sandboxed WebView `SecurityError`, or `QuotaExceededError`:
 *   degrades transparently to a bounded LRU in-memory `Map` (default 128 entries).
 * - Supports optional trailing-edge write throttling (`throttleMs`, e.g. 250ms for scroll frames)
 *   with instant `0ms` in-memory reads and synchronous `pagehide` / `visibilitychange(hidden)` flush.
 * - Provides reactive `ExternalPrefStore<T>` bindings with cross-tab `storage` event synchronization.
 */
import { createExternalPrefStore, type ExternalPrefStore } from './create-external-pref-store';

export type WebStorageArea = 'local' | 'session';

export interface NormalizeScopePartOptions {
  readonly rejectNullishLiterals?: boolean | undefined;
}

export function resolveWebStorageOrigin(fallback = ''): string {
  if (typeof window !== 'undefined' && typeof window.location?.origin === 'string') {
    return window.location.origin;
  }
  if (typeof location !== 'undefined' && typeof location.origin === 'string') {
    return location.origin;
  }
  return fallback;
}

export function normalizeStorageScopePart(
  raw: string | null | undefined,
  options?: NormalizeScopePartOptions,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (options?.rejectNullishLiterals !== false && (trimmed === 'undefined' || trimmed === 'null')) {
    return null;
  }
  return trimmed;
}

export function formatScopedStorageKey(
  prefix: string,
  scopeParts: readonly string[],
  originFallback = '',
): string {
  return `${prefix}${JSON.stringify([resolveWebStorageOrigin(originFallback), ...scopeParts])}`;
}

function resolveBrowserStorage(area: WebStorageArea): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return area === 'local' ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

const activeFlushCallbacks = new Set<() => void>();
const registeredResetCallbacks = new Set<() => void>();
let lifecycleFlushBound = false;

function ensureLifecycleFlushListeners(): void {
  if (lifecycleFlushBound || typeof window === 'undefined') return;
  lifecycleFlushBound = true;

  const flushAllActive = () => {
    for (const flushFn of [...activeFlushCallbacks]) {
      flushFn();
    }
  };

  window.addEventListener('pagehide', flushAllActive);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushAllActive();
      }
    });
  }
}

export interface ScopedWebStorageKVOptions<T> {
  readonly area: WebStorageArea;
  readonly maxMemoryEntries?: number | undefined;
  readonly throttleMs?: number | undefined;
  readonly serialize?: ((value: T) => string) | undefined;
  readonly deserialize?: ((raw: string) => unknown) | undefined;
  readonly validate?: ((candidate: unknown) => T | null) | undefined;
}

export interface ScopedWebStorageKV<T> {
  get(key: string | null | undefined): T | null;
  set(key: string | null | undefined, value: T): void;
  remove(key: string | null | undefined): void;
  flush(key?: string | null | undefined): void;
  subscribeKey(
    key: string | null | undefined,
    onExternalChange: () => void,
    additionalKeys?: readonly string[],
  ): () => void;
  clearMemory(): void;
}

const DEFAULT_MAX_MEMORY_ENTRIES = 128;

export function createScopedWebStorageKV<T>(
  options: ScopedWebStorageKVOptions<T>,
): ScopedWebStorageKV<T> {
  const maxEntries =
    typeof options.maxMemoryEntries === 'number' && options.maxMemoryEntries > 0
      ? Math.floor(options.maxMemoryEntries)
      : DEFAULT_MAX_MEMORY_ENTRIES;
  const throttleMs =
    typeof options.throttleMs === 'number' && options.throttleMs > 0
      ? Math.floor(options.throttleMs)
      : 0;
  const serialize = options.serialize ?? ((val: T) => JSON.stringify(val));
  const deserialize = options.deserialize ?? ((raw: string): unknown => JSON.parse(raw));
  const validate = options.validate;

  const memoryMap = new Map<string, T>();
  const fallbackOnlyKeys = new Set<string>();
  const dirtyPendingFlush = new Map<string, string>();
  const flushTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function touchMemoryGet(key: string): T | null {
    if (!memoryMap.has(key)) return null;
    const val = memoryMap.get(key)!;
    memoryMap.delete(key);
    memoryMap.set(key, val);
    return val;
  }

  function setMemoryBounded(key: string, value: T): void {
    if (memoryMap.has(key)) {
      memoryMap.delete(key);
    } else if (memoryMap.size >= maxEntries) {
      const oldest = memoryMap.keys().next().value;
      if (oldest !== undefined) {
        memoryMap.delete(oldest);
        fallbackOnlyKeys.delete(oldest);
      }
    }
    memoryMap.set(key, value);
  }

  function cancelPendingTimer(key: string): void {
    const timer = flushTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      flushTimers.delete(key);
    }
  }

  function commitEncodedToStorage(key: string, encoded: string): void {
    const storage = resolveBrowserStorage(options.area);
    if (!storage) {
      fallbackOnlyKeys.add(key);
      return;
    }
    try {
      storage.setItem(key, encoded);
      fallbackOnlyKeys.delete(key);
    } catch {
      fallbackOnlyKeys.add(key);
    }
  }

  function flushSingleKey(key: string): void {
    cancelPendingTimer(key);
    const pendingEncoded = dirtyPendingFlush.get(key);
    if (pendingEncoded === undefined) return;
    dirtyPendingFlush.delete(key);
    commitEncodedToStorage(key, pendingEncoded);
  }

  function flush(key?: string | null | undefined): void {
    if (typeof key === 'string') {
      if (key.length > 0) flushSingleKey(key);
      return;
    }
    if (key === null) return;
    for (const pendingKey of [...dirtyPendingFlush.keys()]) {
      flushSingleKey(pendingKey);
    }
  }

  if (throttleMs > 0) {
    activeFlushCallbacks.add(() => flush());
  }

  function clearMemory(): void {
    for (const timer of flushTimers.values()) {
      clearTimeout(timer);
    }
    flushTimers.clear();
    dirtyPendingFlush.clear();
    memoryMap.clear();
    fallbackOnlyKeys.clear();
  }

  registeredResetCallbacks.add(clearMemory);

  return {
    get(key: string | null | undefined): T | null {
      if (!key) return null;
      if (
        dirtyPendingFlush.has(key) ||
        fallbackOnlyKeys.has(key) ||
        typeof window === 'undefined'
      ) {
        return touchMemoryGet(key);
      }

      let raw: string | null;
      try {
        const storage = resolveBrowserStorage(options.area);
        if (!storage) return touchMemoryGet(key);
        raw = storage.getItem(key);
      } catch {
        return touchMemoryGet(key);
      }

      if (raw === null) {
        memoryMap.delete(key);
        return null;
      }

      try {
        const candidate = deserialize(raw);
        const parsed = validate ? validate(candidate) : (candidate as T);
        if (parsed === null || parsed === undefined) return null;
        setMemoryBounded(key, parsed);
        return parsed;
      } catch {
        return null;
      }
    },

    set(key: string | null | undefined, value: T): void {
      if (!key) return;
      setMemoryBounded(key, value);
      let encoded: string;
      try {
        encoded = serialize(value);
      } catch {
        fallbackOnlyKeys.add(key);
        return;
      }

      if (throttleMs > 0) {
        ensureLifecycleFlushListeners();
        dirtyPendingFlush.set(key, encoded);
        if (!flushTimers.has(key)) {
          flushTimers.set(
            key,
            setTimeout(() => {
              flushSingleKey(key);
            }, throttleMs),
          );
        }
        return;
      }

      cancelPendingTimer(key);
      dirtyPendingFlush.delete(key);
      commitEncodedToStorage(key, encoded);
    },

    remove(key: string | null | undefined): void {
      if (!key) return;
      cancelPendingTimer(key);
      dirtyPendingFlush.delete(key);
      memoryMap.delete(key);
      fallbackOnlyKeys.delete(key);
      const storage = resolveBrowserStorage(options.area);
      if (!storage) return;
      try {
        storage.removeItem(key);
      } catch {
        // Ignore restricted storage removal errors
      }
    },

    flush,

    subscribeKey(
      key: string | null | undefined,
      onExternalChange: () => void,
      additionalKeys?: readonly string[],
    ): () => void {
      if (!key || typeof window === 'undefined') return () => {};
      const handler = (event: StorageEvent) => {
        const targetStorage = resolveBrowserStorage(options.area);
        if (
          event.storageArea !== null &&
          targetStorage !== null &&
          event.storageArea !== targetStorage
        ) {
          return;
        }
        if (
          event.key === null ||
          event.key === key ||
          (additionalKeys !== undefined && additionalKeys.includes(event.key))
        ) {
          if (event.key === null) {
            memoryMap.delete(key);
            fallbackOnlyKeys.delete(key);
          } else {
            fallbackOnlyKeys.delete(key);
          }
          onExternalChange();
        }
      };
      window.addEventListener('storage', handler);
      return () => {
        window.removeEventListener('storage', handler);
      };
    },

    clearMemory,
  };
}

export interface ScopedWebStorageStoreOptions<T> extends Omit<ScopedWebStorageKVOptions<T>, 'area'> {
  readonly area?: WebStorageArea | undefined;
  readonly defaultValue: T;
  readonly legacyFallbackKeys?: readonly string[] | undefined;
}

export interface ScopedWebStorageStore<T> {
  getStore(storageKey: string): ExternalPrefStore<T>;
  get(storageKey: string): T;
  set(storageKey: string, next: T): void;
  subscribe(storageKey: string, cb: (next: T) => void): () => void;
  flush(storageKey?: string): void;
  resetForTest(): void;
}

export function createScopedWebStorageStore<T>(
  options: ScopedWebStorageStoreOptions<T>,
): ScopedWebStorageStore<T> {
  const area = options.area ?? 'local';
  const maxEntries =
    typeof options.maxMemoryEntries === 'number' && options.maxMemoryEntries > 0
      ? Math.floor(options.maxMemoryEntries)
      : DEFAULT_MAX_MEMORY_ENTRIES;
  const legacyKeys = options.legacyFallbackKeys ?? [];

  const kv = createScopedWebStorageKV<T>({
    area,
    maxMemoryEntries: maxEntries,
    throttleMs: options.throttleMs,
    serialize: options.serialize,
    deserialize: options.deserialize,
    validate: options.validate,
  });

  const storesByKey = new Map<string, ExternalPrefStore<T>>();
  let storageListenerBound = false;

  function readEffectiveValue(storageKey: string): T {
    const primary = kv.get(storageKey);
    if (primary !== null) return primary;
    for (const legacyKey of legacyKeys) {
      const legacyVal = kv.get(legacyKey);
      if (legacyVal !== null) return legacyVal;
    }
    return options.defaultValue;
  }

  function ensureStorageListener(): void {
    if (storageListenerBound || typeof window === 'undefined') return;
    storageListenerBound = true;
    window.addEventListener('storage', (event: StorageEvent) => {
      const targetStorage = resolveBrowserStorage(area);
      if (
        event.storageArea !== null &&
        targetStorage !== null &&
        event.storageArea !== targetStorage
      ) {
        return;
      }
      if (event.key === null) {
        kv.clearMemory();
        for (const store of storesByKey.values()) {
          store.set(options.defaultValue);
        }
        return;
      }
      const matchedDirect = storesByKey.get(event.key);
      if (matchedDirect) {
        matchedDirect.set(readEffectiveValue(event.key));
      }
      if (legacyKeys.includes(event.key)) {
        for (const [storageKey, store] of storesByKey.entries()) {
          store.set(readEffectiveValue(storageKey));
        }
      }
    });
  }

  function getStore(storageKey: string): ExternalPrefStore<T> {
    ensureStorageListener();
    let store = storesByKey.get(storageKey);
    if (!store) {
      if (storesByKey.size >= maxEntries) {
        const oldestKey = storesByKey.keys().next().value;
        if (oldestKey !== undefined) storesByKey.delete(oldestKey);
      }
      store = createExternalPrefStore<T>(readEffectiveValue(storageKey));
      storesByKey.set(storageKey, store);
    }
    return store;
  }

  function resetForTest(): void {
    kv.clearMemory();
    storesByKey.clear();
  }

  registeredResetCallbacks.add(resetForTest);

  return {
    getStore,
    get(storageKey: string): T {
      return getStore(storageKey).get();
    },
    set(storageKey: string, next: T): void {
      const store = getStore(storageKey);
      kv.set(storageKey, next);
      for (const legacyKey of legacyKeys) {
        kv.remove(legacyKey);
      }
      store.set(next);
    },
    subscribe(storageKey: string, cb: (next: T) => void): () => void {
      return getStore(storageKey).subscribe(cb);
    },
    flush(storageKey?: string): void {
      kv.flush(storageKey);
    },
    resetForTest,
  };
}

export function resetAllScopedWebStorageForTest(): void {
  for (const resetFn of registeredResetCallbacks) {
    resetFn();
  }
}
