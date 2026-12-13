import { type ReactNode, useCallback, useEffect, useSyncExternalStore } from 'react';
import {
  getExtendedPracticePreference,
  useExtendedPracticePreference,
} from '@/features/practice-prefs/practice-preference-store';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';

export type AiCompanionDisplayMode = 'floating' | 'docked';

const DISPLAY_MODE_KEY_PREFIX = 'ownclass:ai-companion-display-mode:v1:';
const ANONYMOUS_ACCOUNT_BUCKET = 'anonymous';

const modeListeners = new Set<() => void>();
let storageListenerBound = false;

function normalizeAccountScope(
  explicitAccountId?: string | null | undefined,
  runtimeSubjectId?: string | null | undefined,
  practiceAccountId?: string | null | undefined,
): string {
  const fromExplicit = explicitAccountId?.trim();
  if (fromExplicit) return fromExplicit;
  const fromRuntime = runtimeSubjectId?.trim();
  if (fromRuntime) return fromRuntime;
  const fromPractice = practiceAccountId?.trim();
  if (fromPractice) return fromPractice;
  return ANONYMOUS_ACCOUNT_BUCKET;
}

export function getAiCompanionDisplayModeStorageKey(
  accountId?: string | null | undefined,
): string {
  const fallbackPracticeId = getExtendedPracticePreference().accountId;
  const scope = normalizeAccountScope(accountId, null, fallbackPracticeId);
  return `${DISPLAY_MODE_KEY_PREFIX}${scope}`;
}

export function readAiCompanionDisplayMode(
  accountId?: string | null | undefined,
): AiCompanionDisplayMode {
  if (typeof window === 'undefined') return 'floating';
  try {
    const key = getAiCompanionDisplayModeStorageKey(accountId);
    const raw = window.localStorage.getItem(key);
    return raw === 'docked' ? 'docked' : 'floating';
  } catch {
    return 'floating';
  }
}

export function setAiCompanionDisplayMode(
  next: AiCompanionDisplayMode,
  accountId?: string | null | undefined,
): void {
  if (typeof window !== 'undefined') {
    try {
      const key = getAiCompanionDisplayModeStorageKey(accountId);
      window.localStorage.setItem(key, next);
    } catch {
      // Ignore storage quota or private-browsing errors
    }
  }
  for (const listener of modeListeners) listener();
}

function ensureWindowStorageListener(): void {
  if (storageListenerBound || typeof window === 'undefined') return;
  storageListenerBound = true;
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key.startsWith(DISPLAY_MODE_KEY_PREFIX)) {
      for (const listener of modeListeners) listener();
    }
  });
}

function subscribeDisplayMode(onStoreChange: () => void): () => void {
  ensureWindowStorageListener();
  modeListeners.add(onStoreChange);
  return () => {
    modeListeners.delete(onStoreChange);
  };
}

export function useAiCompanionDisplayMode(
  accountId?: string | null | undefined,
): readonly [AiCompanionDisplayMode, (next: AiCompanionDisplayMode) => void] {
  const runtime = useOptionalPortalRuntime();
  const practicePref = useExtendedPracticePreference();
  const runtimeAccountId = runtime?.subject
    ? `${runtime.subject.type}:${runtime.subject.id}`
    : null;
  const resolvedAccountId = normalizeAccountScope(
    accountId,
    runtimeAccountId,
    practicePref.accountId,
  );

  const getSnapshot = useCallback(
    () => readAiCompanionDisplayMode(resolvedAccountId),
    [resolvedAccountId],
  );

  const mode = useSyncExternalStore(
    subscribeDisplayMode,
    getSnapshot,
    () => 'floating' as const,
  );

  useEffect(() => {
    for (const listener of modeListeners) listener();
  }, [resolvedAccountId]);

  const update = useCallback(
    (next: AiCompanionDisplayMode) => {
      setAiCompanionDisplayMode(next, resolvedAccountId);
    },
    [resolvedAccountId],
  );

  return [mode, update] as const;
}

export interface KernelAiCompanionDockProps {
  readonly children: ReactNode;
  readonly companion: ReactNode | null;
  readonly open?: boolean | undefined;
  readonly mode?: AiCompanionDisplayMode | undefined;
  readonly accountId?: string | null | undefined;
  readonly className?: string | undefined;
}

/**
 * 桌面宽屏（`>= 1280px`）可切换的右侧粘性并排 / 真浮层抽屉伴学容器：
 * - `floating` 模式下保持主内容自然居中，以 `fixed` 浮层抽屉挂载伴学面板；
 * - `docked` 模式下切换为 `xl:grid-cols-[minmax(0,1fr)_380px]` 同级流式并排与 `sticky top-16`；
 * - 按 `accountId` 隔离本地偏好，杜绝同设备切换账号串味；
 * - 保持恒定 React Fiber 子树结构（切换模式时不卸载主画布与伴学输入框）且全程零 `transform / filter / backdrop-filter / contain`。
 */
export function KernelAiCompanionDock({
  children,
  companion,
  open = Boolean(companion),
  mode: controlledMode,
  accountId,
  className,
}: KernelAiCompanionDockProps) {
  const [storedMode] = useAiCompanionDisplayMode(accountId);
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
