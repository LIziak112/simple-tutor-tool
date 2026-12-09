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
 * 桌面宽屏（`>= 1280px`）可切换的右侧粘性并排 / 真浮层抽屉伴学容器：
 * - `floating` 模式下保持主内容自然居中，以 `fixed` 浮层抽屉挂载伴学面板；
 * - `docked` 模式下切换为 `xl:grid-cols-[minmax(0,1fr)_380px]` 同级流式并排与 `sticky top-16`；
 * - 保持恒定 React Fiber 子树结构（切换模式时不卸载主画布与伴学输入框）且全程零 `transform / filter / backdrop-filter / contain`。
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
  const hasCompanion = open && companion !== null;
  const isDockedOpen = hasCompanion && effectiveMode === 'docked';
  const rootClassName = isDockedOpen
    ? `xl:grid xl:grid-cols-[minmax(0,1fr)_380px] xl:items-start xl:gap-5 ${className ?? ''}`.trim()
    : className;

  return (
    <div
      data-slot="ai-companion-dock"
      data-dock-mode={isDockedOpen ? 'docked' : 'floating'}
      className={rootClassName}
    >
      <div className="min-w-0">{children}</div>
      {hasCompanion ? (
        <aside
          data-slot={isDockedOpen ? 'ai-companion-dock-rail' : 'ai-companion-floating-drawer'}
          aria-label={isDockedOpen ? '右侧并排伴学栏' : '浮层伴学抽屉'}
          className={
            isDockedOpen
              ? 'mt-4 xl:sticky xl:top-16 xl:mt-0 xl:max-h-[calc(100dvh-5rem)] xl:overflow-y-auto'
              : 'fixed right-4 bottom-20 z-30 max-h-[calc(100dvh-7rem)] w-[min(380px,calc(100vw-2rem))] overflow-y-auto rounded-2xl border border-[var(--border-strong)] bg-card shadow-xl'
          }
        >
          {companion}
        </aside>
      ) : null}
    </div>
  );
}
