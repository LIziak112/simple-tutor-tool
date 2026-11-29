import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import {
  applyThemeToDocument,
  DEFAULT_THEME_ID,
  readStoredThemeId,
  resolveThemeSpec,
  THEME_REGISTRY,
  THEME_STORAGE_KEY,
  type ThemeId,
  type ThemeSpec,
} from "./theme-registry";

interface ThemeContextValue {
  readonly themeId: ThemeId;
  readonly theme: ThemeSpec;
  readonly themes: readonly ThemeSpec[];
  readonly setTheme: (next: ThemeId) => void;
}

let currentThemeId: ThemeId = readStoredThemeId();
const listeners = new Set<() => void>();

function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getThemeSnapshot(): ThemeId {
  return currentThemeId;
}

export function setGlobalTheme(next: ThemeId): void {
  const resolved = resolveThemeSpec(next).id;
  currentThemeId = resolved;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, resolved);
    } catch {
      // 忽略无痕/受限沙箱下的存储写入异常
    }
  }
  applyThemeToDocument(resolved);
  for (const listener of listeners) {
    listener();
  }
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

/**
 * 根级主题 Provider；同时允许在未包裹 Provider 的独立组件单测中安全降级调用 `useTheme()`。
 */
export function ThemeProvider({ children }: { readonly children: ReactNode }) {
  const themeId = useSyncExternalStore(
    subscribeTheme,
    getThemeSnapshot,
    () => DEFAULT_THEME_ID,
  );

  useEffect(() => {
    const stored = readStoredThemeId();
    if (stored !== currentThemeId) {
      currentThemeId = stored;
    }
    applyThemeToDocument(currentThemeId);
    const handleStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY) {
        const synced = readStoredThemeId();
        currentThemeId = synced;
        applyThemeToDocument(synced);
        for (const listener of listeners) listener();
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  const setTheme = useCallback((next: ThemeId) => {
    setGlobalTheme(next);
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({
      themeId,
      theme: resolveThemeSpec(themeId),
      themes: THEME_REGISTRY,
      setTheme,
    }),
    [themeId, setTheme],
  );

  return <ThemeContext value={value}>{children}</ThemeContext>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  const fallbackId = useSyncExternalStore(
    subscribeTheme,
    getThemeSnapshot,
    () => DEFAULT_THEME_ID,
  );
  if (ctx) return ctx;
  return {
    themeId: fallbackId,
    theme: resolveThemeSpec(fallbackId),
    themes: THEME_REGISTRY,
    setTheme: setGlobalTheme,
  };
}
