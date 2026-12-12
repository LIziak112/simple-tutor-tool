import { useCallback, useSyncExternalStore } from "react";

/**
 * 全站视口断点 `matchMedia` 订阅单源（讲义阅读页、主从工作台与统一壳层共享，SSR/无 matchMedia 环境安全回退 false）。
 */
const DESKTOP_QUERY = "(min-width: 1024px)";
const MOBILE_QUERY = "(max-width: 767px)";
const TABLET_RAIL_QUERY = "(min-width: 768px) and (max-width: 1279px)";

function getServerFalse(): boolean {
  return false;
}

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void): (() => void) => {
      if (
        typeof window === "undefined" ||
        typeof window.matchMedia !== "function"
      ) {
        return () => {};
      }
      const media = window.matchMedia(query);
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    },
    [query],
  );

  const getSnapshot = useCallback((): boolean => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia(query).matches;
  }, [query]);

  return useSyncExternalStore(subscribe, getSnapshot, getServerFalse);
}

/** 是否桌面视口（lg: `>=1024px`） */
export function useDesktopViewport(): boolean {
  return useMediaQuery(DESKTOP_QUERY);
}

/** 是否窄屏移动视口（`<768px`） */
export function useMobileViewport(): boolean {
  return useMediaQuery(MOBILE_QUERY);
}

/** 是否平板紧凑导航轨视口（`768px..1279px`） */
export function useTabletViewport(): boolean {
  return useMediaQuery(TABLET_RAIL_QUERY);
}
