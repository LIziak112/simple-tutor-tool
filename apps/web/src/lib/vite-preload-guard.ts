/**
 * 发版后旧页面懒加载 chunk 404 自愈守卫（监听 Vite `vite:preloadError`）。
 *
 * - 使用 `sessionStorage` + 内存双保险记录当前路由最近一次自愈刷新时间戳，
 *   确保同一路由在冷却窗口（30s）内最多自动刷新 1 次，绝不陷入死循环刷新风暴；
 * - 若页面存在本机未落盘草稿（`beforeunload` 已挂载保护），交给原生刷新流程处理。
 */

export const VITE_PRELOAD_RELOAD_STORAGE_KEY = "ownclass:vite-preload-reload:v1";
export const VITE_PRELOAD_RELOAD_COOLDOWN_MS = 30_000;

interface StoredPreloadReloadRecord {
  readonly path: string;
  readonly at: number;
}

function parseReloadRecord(raw: string | null): StoredPreloadReloadRecord | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof Reflect.get(parsed, "path") === "string" &&
      typeof Reflect.get(parsed, "at") === "number"
    ) {
      return {
        path: String(Reflect.get(parsed, "path")),
        at: Number(Reflect.get(parsed, "at")),
      };
    }
  } catch {
    // Ignore corrupted sessionStorage value
  }
  return null;
}

export function installVitePreloadErrorHandler(
  targetWindow: Window = window,
  reloadImpl: () => void = () => targetWindow.location.reload(),
  nowFn: () => number = () => Date.now(),
): () => void {
  const reloadedInMemoryByPath = new Map<string, number>();

  const onPreloadError = (event: Event) => {
    const currentPath = `${targetWindow.location.pathname}${targetWindow.location.search}`;
    const now = nowFn();

    const memAt = reloadedInMemoryByPath.get(currentPath);
    if (memAt !== undefined && now - memAt < VITE_PRELOAD_RELOAD_COOLDOWN_MS) {
      return;
    }

    try {
      const existing = parseReloadRecord(
        targetWindow.sessionStorage.getItem(VITE_PRELOAD_RELOAD_STORAGE_KEY),
      );
      if (
        existing &&
        existing.path === currentPath &&
        now - existing.at >= 0 &&
        now - existing.at < VITE_PRELOAD_RELOAD_COOLDOWN_MS
      ) {
        return;
      }
      targetWindow.sessionStorage.setItem(
        VITE_PRELOAD_RELOAD_STORAGE_KEY,
        JSON.stringify({ path: currentPath, at: now }),
      );
    } catch {
      // sessionStorage may be blocked in restricted WebViews; in-memory map still prevents loops
    }

    reloadedInMemoryByPath.set(currentPath, now);
    event.preventDefault();
    reloadImpl();
  };

  targetWindow.addEventListener("vite:preloadError", onPreloadError);
  return () => {
    targetWindow.removeEventListener("vite:preloadError", onPreloadError);
  };
}
