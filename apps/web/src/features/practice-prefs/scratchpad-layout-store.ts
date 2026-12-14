/**
 * 演草纸布局与正式手写纸纹持久化偏好存储（按来源 + 账号隔离的 localStorage + 跨题卡实时同步外部存储）：
 * - 演草纸布局支持 `'auto' | 'side' | 'bottom'` 三档偏好，默认 `'auto'`；
 * - 正式手写纸纹偏好支持 `'grid' | 'line' | 'white'`，独立于 `InkDraftVault` 以避免无学习者归属的全局记录混入 `STORE_VAULT_KV`。
 */
import type { NoteBackground } from '@tutor/contract';
import { useCallback, useSyncExternalStore } from 'react';
import {
  createScopedWebStorageStore,
  formatScopedStorageKey,
} from '@/lib/scoped-web-storage';
import { getExtendedPracticePreference } from './practice-preference-store';

export type ScratchpadLayoutPreference = 'auto' | 'side' | 'bottom';

export const SCRATCHPAD_AUTO_SIDE_MIN_WIDTH = 860;
export const SCRATCHPAD_LAYOUT_STORAGE_PREFIX = 'ownclass:scratchpad-layout:v1:';
export const FORMAL_INK_BG_STORAGE_PREFIX = 'ownclass:formal-ink-bg:v2:';
const LEGACY_FORMAL_INK_BG_KEY = 'ownclass:formal-ink-bg:v1';

export function isScratchpadLayoutPreference(val: unknown): val is ScratchpadLayoutPreference {
  return val === 'auto' || val === 'side' || val === 'bottom';
}

export function isFormalInkBackground(val: unknown): val is NoteBackground {
  return val === 'grid' || val === 'line' || val === 'white';
}

const layoutStore = createScopedWebStorageStore<ScratchpadLayoutPreference>({
  area: 'local',
  defaultValue: 'auto',
  deserialize: (raw) => (isScratchpadLayoutPreference(raw) ? raw : JSON.parse(raw)),
  validate: (val) => (isScratchpadLayoutPreference(val) ? val : null),
});

const formalInkBgStore = createScopedWebStorageStore<NoteBackground>({
  area: 'local',
  defaultValue: 'grid',
  legacyFallbackKeys: [LEGACY_FORMAL_INK_BG_KEY],
  deserialize: (raw) => (isFormalInkBackground(raw) ? raw : JSON.parse(raw)),
  validate: (val) => (isFormalInkBackground(val) ? val : null),
});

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
  return formatScopedStorageKey(SCRATCHPAD_LAYOUT_STORAGE_PREFIX, [accountScope || 'anonymous']);
}

export function buildFormalInkBgStorageKey(accountScope: string): string {
  return formatScopedStorageKey(FORMAL_INK_BG_STORAGE_PREFIX, [accountScope || 'anonymous']);
}

export function getScratchpadLayoutPreference(localScope?: string | undefined): ScratchpadLayoutPreference {
  return layoutStore.get(buildScratchpadLayoutStorageKey(resolveScratchpadAccountScope(localScope)));
}

export function setScratchpadLayoutPreference(
  next: ScratchpadLayoutPreference,
  localScope?: string | undefined,
): void {
  layoutStore.set(buildScratchpadLayoutStorageKey(resolveScratchpadAccountScope(localScope)), next);
}

export function getFormalInkBackgroundPreference(localScope?: string | undefined): NoteBackground {
  return formalInkBgStore.get(buildFormalInkBgStorageKey(resolveScratchpadAccountScope(localScope)));
}

export function setFormalInkBackgroundPreference(
  next: NoteBackground,
  localScope?: string | undefined,
): void {
  formalInkBgStore.set(buildFormalInkBgStorageKey(resolveScratchpadAccountScope(localScope)), next);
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
  const storageKey = buildScratchpadLayoutStorageKey(resolveScratchpadAccountScope(localScope));
  const store = layoutStore.getStore(storageKey);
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
  const storageKey = buildFormalInkBgStorageKey(resolveScratchpadAccountScope(localScope));
  const store = formalInkBgStore.getStore(storageKey);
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
  layoutStore.resetForTest();
  formalInkBgStore.resetForTest();
}
