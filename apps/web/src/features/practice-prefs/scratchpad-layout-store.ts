/**
 * 演草纸布局与正式手写纸纹持久化偏好存储（按账号隔离的 localStorage + 跨题卡实时同步外部存储）：
 * - 演草纸布局支持 `'auto' | 'side' | 'bottom'` 三档偏好，默认 `'auto'`；
 * - 正式手写纸纹偏好支持 `'grid' | 'line' | 'white'`，迁出 `InkDraftVault` 以避免无学习者归属的全局记录混入 `STORE_VAULT_KV`；
 * - 位于 `apps/web/src/features/practice-prefs/`，满足内核工作区零直接 `localStorage.setItem` 门禁。
 */
import type { NoteBackground } from '@tutor/contract';
import { useCallback, useSyncExternalStore } from 'react';
import { createExternalPrefStore, type ExternalPrefStore } from '@/lib/create-external-pref-store';
import { getExtendedPracticePreference } from './practice-preference-store';

export type ScratchpadLayoutPreference = 'auto' | 'side' | 'bottom';

export const SCRATCHPAD_AUTO_SIDE_MIN_WIDTH = 860;
export const SCRATCHPAD_LAYOUT_STORAGE_PREFIX = 'ownclass:scratchpad-layout:v1:';
export const FORMAL_INK_BG_STORAGE_PREFIX = 'ownclass:formal-ink-bg:v2:';
const LEGACY_FORMAL_INK_BG_KEY = 'ownclass:formal-ink-bg:v1';

const storesByAccount = new Map<string, ExternalPrefStore<ScratchpadLayoutPreference>>();
const formalBgStoresByAccount = new Map<string, ExternalPrefStore<NoteBackground>>();
let storageListenerBound = false;

export function isScratchpadLayoutPreference(val: unknown): val is ScratchpadLayoutPreference {
  return val === 'auto' || val === 'side' || val === 'bottom';
}

export function isFormalInkBackground(val: unknown): val is NoteBackground {
  return val === 'grid' || val === 'line' || val === 'white';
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

export function buildFormalInkBgStorageKey(accountScope: string): string {
  const origin = typeof location !== 'undefined' ? location.origin : '';
  return `${FORMAL_INK_BG_STORAGE_PREFIX}${JSON.stringify([origin, accountScope || 'anonymous'])}`;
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

function readStoredFormalInkBgPreference(accountScope: string): NoteBackground {
  if (typeof window === 'undefined') return 'grid';
  try {
    const raw =
      window.localStorage.getItem(buildFormalInkBgStorageKey(accountScope)) ??
      window.localStorage.getItem(LEGACY_FORMAL_INK_BG_KEY);
    if (!raw) return 'grid';
    if (isFormalInkBackground(raw)) return raw;
    const parsed: unknown = JSON.parse(raw);
    return isFormalInkBackground(parsed) ? parsed : 'grid';
  } catch {
    return 'grid';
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
      for (const bgStore of formalBgStoresByAccount.values()) {
        bgStore.set('grid');
      }
      return;
    }
    for (const [accountScope, store] of storesByAccount.entries()) {
      if (event.key === buildScratchpadLayoutStorageKey(accountScope)) {
        store.set(readStoredLayoutPreference(accountScope));
      }
    }
    for (const [accountScope, bgStore] of formalBgStoresByAccount.entries()) {
      if (event.key === buildFormalInkBgStorageKey(accountScope) || event.key === LEGACY_FORMAL_INK_BG_KEY) {
        bgStore.set(readStoredFormalInkBgPreference(accountScope));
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

function getOrCreateFormalBgStore(accountScope: string): ExternalPrefStore<NoteBackground> {
  bindStorageListenerOnce();
  const normalized = accountScope || 'anonymous';
  let store = formalBgStoresByAccount.get(normalized);
  if (!store) {
    store = createExternalPrefStore<NoteBackground>(readStoredFormalInkBgPreference(normalized));
    formalBgStoresByAccount.set(normalized, store);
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

export function getFormalInkBackgroundPreference(localScope?: string | undefined): NoteBackground {
  const accountScope = resolveScratchpadAccountScope(localScope);
  return getOrCreateFormalBgStore(accountScope).get();
}

export function setFormalInkBackgroundPreference(
  next: NoteBackground,
  localScope?: string | undefined,
): void {
  const accountScope = resolveScratchpadAccountScope(localScope);
  const store = getOrCreateFormalBgStore(accountScope);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(
        buildFormalInkBgStorageKey(accountScope),
        JSON.stringify(next),
      );
      window.localStorage.removeItem(LEGACY_FORMAL_INK_BG_KEY);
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

export function useFormalInkBackgroundPreference(
  localScope?: string | undefined,
): readonly [NoteBackground, (next: NoteBackground) => void] {
  const accountScope = resolveScratchpadAccountScope(localScope);
  const store = getOrCreateFormalBgStore(accountScope);
  const subscribe = useCallback((cb: () => void) => store.subscribe(cb), [store]);
  const getSnapshot = useCallback(() => store.get(), [store]);
  const preferred = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const update = useCallback(
    (next: NoteBackground) => {
      setFormalInkBackgroundPreference(next, localScope);
    },
    [localScope],
  );
  return [preferred, update] as const;
}

export function resetScratchpadLayoutStoreForTest(): void {
  storesByAccount.clear();
  formalBgStoresByAccount.clear();
}
