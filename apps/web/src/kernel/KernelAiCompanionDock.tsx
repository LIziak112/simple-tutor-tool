import { type ReactNode, useCallback, useSyncExternalStore } from 'react';
import {
  getExtendedPracticePreference,
  useExtendedPracticePreference,
} from '@/features/practice-prefs/practice-preference-store';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import {
  createScopedWebStorageStore,
  formatScopedStorageKey,
} from '@/lib/scoped-web-storage';

export type AiCompanionDisplayMode = 'floating' | 'docked';

const DISPLAY_MODE_KEY_PREFIX = 'ownclass:ai-companion-display-mode:v1:';
const ANONYMOUS_ACCOUNT_BUCKET = 'anonymous';

const displayModeStore = createScopedWebStorageStore<AiCompanionDisplayMode>({
  area: 'local',
  defaultValue: 'floating',
  serialize: (val) => val,
  deserialize: (raw) => (raw === 'docked' || raw === 'floating' ? raw : null),
  validate: (val) => (val === 'docked' || val === 'floating' ? val : null),
});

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
  return formatScopedStorageKey(DISPLAY_MODE_KEY_PREFIX, [scope]);
}

export function readAiCompanionDisplayMode(
  accountId?: string | null | undefined,
): AiCompanionDisplayMode {
  return displayModeStore.get(getAiCompanionDisplayModeStorageKey(accountId));
}

export function setAiCompanionDisplayMode(
  next: AiCompanionDisplayMode,
  accountId?: string | null | undefined,
): void {
  displayModeStore.set(getAiCompanionDisplayModeStorageKey(accountId), next);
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
  const storageKey = getAiCompanionDisplayModeStorageKey(resolvedAccountId);
  const store = displayModeStore.getStore(storageKey);

  const subscribe = useCallback((cb: () => void) => store.subscribe(cb), [store]);
  const getSnapshot = useCallback(() => store.get(), [store]);
  const mode = useSyncExternalStore(subscribe, getSnapshot, () => 'floating' as const);

  const update = useCallback(
    (next: AiCompanionDisplayMode) => {
      displayModeStore.set(storageKey, next);
    },
    [storageKey],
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
 * - 按 `origin + accountId` 隔离本地偏好（`localStorage` 不可用时自动降级有界内存态），杜绝同设备切换账号串味或切回丢失；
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
