/**
 * 演草纸布局持久化偏好存储（按账号隔离的 localStorage + 跨题卡实时同步外部存储）：
 * - 支持 `'auto' | 'side' | 'bottom'` 三档偏好，默认 `'auto'`；
 * - `'auto'` 模式下当题卡容器宽度 >= 860px 自动切为右侧并排（`'side'`），窄视口自动切为题下展开（`'bottom'`）；
 * - 位于 `apps/web/src/features/practice-prefs/`，满足内核工作区零直接 `localStorage.setItem` 门禁。
 */
import { useCallback, useSyncExternalStore } from 'react';
import { createExternalPrefStore, type ExternalPrefStore } from '@/lib/create-external-pref-store';
import { getExtendedPracticePreference } from './practice-preference-store';

export type ScratchpadLayoutPreference = 'auto' | 'side' | 'bottom';

export const SCRATCHPAD_AUTO_SIDE_MIN_WIDTH = 860;
export const SCRATCHPAD_LAYOUT_STORAGE_PREFIX = 'ownclass:scratchpad-layout:v1:';

const storesByAccount = new Map<string, ExternalPrefStore<ScratchpadLayoutPreference>>();
let storageListenerBound = false;

export function isScratchpadLayoutPreference(val: unknown): val is ScratchpadLayoutPreference {
  return val === 'auto' || val === 'side' || val === 'bottom';
}

export function resolveScratchpadAccountScope(localScope: string | undefined): string {
  if (typeof localScope === 'string' && localScope.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(localScope);
      if (
        Array.isArray(parsed) &&
        typeof parsed[0] === 'string' &&
        parsed[0].trim().length > 0 &&
        typeof parsed[1] === 'string' &&
        parsed[1].trim().length > 0
      ) {
        return `${parsed[0].trim()}:${parsed[1].trim()}`;
      }
    } catch {
      // Ignore malformed scope string and fall back to bound account
    }
  }
  const boundAccount = getExtendedPracticePreference().accountId;
  if (typeof boundAccount === 'string' && boundAccount.trim().length > 0) {
    return boundAccount.trim();
  }
  return 'anonymous';
}

export function buildScratchpadLayoutStorageKey(accountScope: string): string {
  const origin = typeof location !== 'undefined' ? location.origin : '';
  return `${SCRATCHPAD_LAYOUT_STORAGE_PREFIX}${JSON.stringify([origin, accountScope || 'anonymous'])}`;
}

function readStoredLayoutPreference(accountScope: string): ScratchpadLayoutPreference {
  if (typeof window === 'undefined') return 'auto';
  try {
    const raw = window.localStorage.getItem(buildScratchpadLayoutStorageKey(accountScope));
    if (!raw) return 'auto';
    if (isScratchpadLayoutPreference(raw)) return raw;
    const parsed: unknown = JSON.parse(raw);
    return isScratchpadLayoutPreference(parsed) ? parsed : 'auto';
  } catch {
    return 'auto';
  }
}

function bindStorageListenerOnce(): void {
  if (storageListenerBound || typeof window === 'undefined') return;
  storageListenerBound = true;
  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.storageArea !== window.localStorage) return;
    if (event.key === null) {
      for (const store of storesByAccount.values()) {
        store.set('auto');
      }
      return;
    }
    for (const [accountScope, store] of storesByAccount.entries()) {
      if (event.key === buildScratchpadLayoutStorageKey(accountScope)) {
        store.set(readStoredLayoutPreference(accountScope));
      }
    }
  });
}

function getOrCreateAccountStore(accountScope: string): ExternalPrefStore<ScratchpadLayoutPreference> {
  bindStorageListenerOnce();
  const normalized = accountScope || 'anonymous';
  let store = storesByAccount.get(normalized);
  if (!store) {
    store = createExternalPrefStore<ScratchpadLayoutPreference>(readStoredLayoutPreference(normalized));
    storesByAccount.set(normalized, store);
  }
  return store;
}

export function getScratchpadLayoutPreference(localScope?: string | undefined): ScratchpadLayoutPreference {
  const accountScope = resolveScratchpadAccountScope(localScope);
  return getOrCreateAccountStore(accountScope).get();
}

export function setScratchpadLayoutPreference(
  next: ScratchpadLayoutPreference,
  localScope?: string | undefined,
): void {
  const accountScope = resolveScratchpadAccountScope(localScope);
  const store = getOrCreateAccountStore(accountScope);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(
        buildScratchpadLayoutStorageKey(accountScope),
        JSON.stringify(next),
      );
    } catch {
      // 受限隐私模式下平滑回退至当前会话内存态
    }
  }
  store.set(next);
}

export function resolveEffectiveScratchpadLayout(
  preferred: ScratchpadLayoutPreference,
  containerWidthPx: number,
): 'side' | 'bottom' {
  if (preferred === 'side') return 'side';
  if (preferred === 'bottom') return 'bottom';
  return Number.isFinite(containerWidthPx) && containerWidthPx >= SCRATCHPAD_AUTO_SIDE_MIN_WIDTH
    ? 'side'
    : 'bottom';
}

export function useScratchpadLayoutPreference(
  localScope: string | undefined,
): readonly [ScratchpadLayoutPreference, (next: ScratchpadLayoutPreference) => void] {
  const accountScope = resolveScratchpadAccountScope(localScope);
  const store = getOrCreateAccountStore(accountScope);
  const subscribe = useCallback((cb: () => void) => store.subscribe(cb), [store]);
  const getSnapshot = useCallback(() => store.get(), [store]);
  const preferred = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const update = useCallback(
    (next: ScratchpadLayoutPreference) => {
      setScratchpadLayoutPreference(next, localScope);
    },
    [localScope],
  );
  return [preferred, update] as const;
}

export function resetScratchpadLayoutStoreForTest(): void {
  storesByAccount.clear();
}
