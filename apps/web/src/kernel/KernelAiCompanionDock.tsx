import { type ReactNode, useCallback, useSyncExternalStore } from 'react';

export type AiCompanionDisplayMode = 'floating' | 'docked';

const DISPLAY_MODE_STORAGE_KEY = 'ownclass:ai-companion-display-mode:v1';

const modeListeners = new Set<() => void>();
let cachedMode: AiCompanionDisplayMode | null = null;

function readStoredDisplayMode(): AiCompanionDisplayMode {
  if (cachedMode !== null) return cachedMode;
  if (typeof window === 'undefined') return 'floating';
  try {
    const raw = window.localStorage.getItem(DISPLAY_MODE_STORAGE_KEY);
    cachedMode = raw === 'docked' ? 'docked' : 'floating';
    return cachedMode;
  } catch {
    return 'floating';
  }
}

export function setAiCompanionDisplayMode(next: AiCompanionDisplayMode): void {
  cachedMode = next;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(DISPLAY_MODE_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota or private-browsing errors
    }
  }
  for (const listener of modeListeners) listener();
}

function subscribeDisplayMode(onStoreChange: () => void): () => void {
  modeListeners.add(onStoreChange);
  return () => {
    modeListeners.delete(onStoreChange);
  };
}

export function useAiCompanionDisplayMode(): readonly [
  AiCompanionDisplayMode,
  (next: AiCompanionDisplayMode) => void,
] {
  const mode = useSyncExternalStore(
    subscribeDisplayMode,
    readStoredDisplayMode,
    () => 'floating' as const,
  );
  const update = useCallback((next: AiCompanionDisplayMode) => {
    setAiCompanionDisplayMode(next);
  }, []);
  return [mode, update] as const;
}

export interface KernelAiCompanionDockProps {
  readonly children: ReactNode;
  readonly companion: ReactNode | null;
  readonly open?: boolean | undefined;
  readonly mode?: AiCompanionDisplayMode | undefined;
  readonly className?: string | undefined;
}

/**
 * 桌面宽屏（`>= 1280px`）可切换的右侧固定并排伴学容器：
 * - 纯 Flex/Grid 同级流式并排与 `sticky top-16`；
 * - 零 `transform / filter / backdrop-filter / contain`，确保左侧手写纸面与题干圈画零坐标偏移；
 * - 窄屏（`< 1280px`）或浮层模式下自动回退为抽屉面板布局。
 */
export function KernelAiCompanionDock({
  children,
  companion,
  open = Boolean(companion),
  mode: controlledMode,
  className,
}: KernelAiCompanionDockProps) {
  const [storedMode] = useAiCompanionDisplayMode();
  const effectiveMode = controlledMode ?? storedMode;
  const isDockedOpen = open && companion !== null && effectiveMode === 'docked';

  if (!isDockedOpen) {
    return (
      <div data-slot="ai-companion-dock" data-dock-mode="floating" className={className}>
        {children}
        {open && companion !== null ? (
          <div data-slot="ai-companion-floating-drawer" className="mt-4">
            {companion}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      data-slot="ai-companion-dock"
      data-dock-mode="docked"
      className={`xl:grid xl:grid-cols-[minmax(0,1fr)_380px] xl:items-start xl:gap-5 ${className ?? ''}`}
    >
      <div className="min-w-0">{children}</div>
      <aside
        data-slot="ai-companion-dock-rail"
        aria-label="右侧并排伴学栏"
        className="mt-4 xl:sticky xl:top-16 xl:mt-0 xl:max-h-[calc(100dvh-5rem)] xl:overflow-y-auto"
      >
        {companion}
      </aside>
    </div>
  );
}
