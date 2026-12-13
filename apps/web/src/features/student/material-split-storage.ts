/**
 * 阅读材料左右分栏比例、排布方式、独立滚动位置持久化存储与分栏拖拽会话守卫：
 * - 按 `accountId` + `runId` 双维隔离，防止跨账号与跨作答轮次串读；
 * - 支持 `window` `storage` 事件跨标签页同步分栏比例与排布方式；
 * - 拖拽会话期间锁定 `document.body.style.userSelect = 'none'` 与 `col-resize` 光标，在抬起、取消、失焦或卸载时可靠恢复；
 * - 统一收口 `localStorage` / `sessionStorage` 读写于 `features/student/`（保持 `kernel/` 零 `localStorage.setItem`）。
 */

export type MaterialLayoutArrangement = 'split' | 'stack';

export const MATERIAL_SPLIT_MIN_PCT = 35;
export const MATERIAL_SPLIT_MAX_PCT = 65;
export const MATERIAL_SPLIT_DEFAULT_PCT = 42;

const LEGACY_SPLIT_RATIO_STORAGE_KEY = 'ownclass:material-split-ratio:v1';
const LEGACY_SPLIT_LAYOUT_STORAGE_KEY = 'ownclass:material-split-layout:v1';
const SCOPED_SPLIT_RATIO_PREFIX = 'ownclass:material-split-ratio:v2:';
const SCOPED_SPLIT_LAYOUT_PREFIX = 'ownclass:material-split-layout:v2:';
const MATERIAL_SCROLL_STORAGE_PREFIX = 'ownclass:material-scroll:v1:';

export interface MaterialSplitStorageScope {
  readonly accountId?: string | null | undefined;
  readonly runId?: string | null | undefined;
}

const fallbackScrollMemory = new Map<string, number>();

function normalizeSegment(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function hasExplicitScope(scope?: MaterialSplitStorageScope): boolean {
  return Boolean(normalizeSegment(scope?.accountId) || normalizeSegment(scope?.runId));
}

export function materialSplitRatioStorageKey(scope?: MaterialSplitStorageScope): string {
  if (!hasExplicitScope(scope)) return LEGACY_SPLIT_RATIO_STORAGE_KEY;
  return `${SCOPED_SPLIT_RATIO_PREFIX}${JSON.stringify([
    normalizeSegment(scope?.accountId),
    normalizeSegment(scope?.runId),
  ])}`;
}

export function materialSplitLayoutStorageKey(scope?: MaterialSplitStorageScope): string {
  if (!hasExplicitScope(scope)) return LEGACY_SPLIT_LAYOUT_STORAGE_KEY;
  return `${SCOPED_SPLIT_LAYOUT_PREFIX}${JSON.stringify([
    normalizeSegment(scope?.accountId),
    normalizeSegment(scope?.runId),
  ])}`;
}

export function materialScrollCompositeKey(
  materialGroupKey: string,
  scope?: MaterialSplitStorageScope,
): string {
  if (!hasExplicitScope(scope)) return materialGroupKey;
  return JSON.stringify([
    normalizeSegment(scope?.accountId),
    normalizeSegment(scope?.runId),
    materialGroupKey,
  ]);
}

export function clampMaterialSplitRatio(pct: number): number {
  if (!Number.isFinite(pct)) return MATERIAL_SPLIT_DEFAULT_PCT;
  const clamped = Math.min(MATERIAL_SPLIT_MAX_PCT, Math.max(MATERIAL_SPLIT_MIN_PCT, pct));
  return Math.round(clamped * 10) / 10;
}

export function readStoredMaterialSplitRatio(scope?: MaterialSplitStorageScope): number {
  if (typeof window === 'undefined') return MATERIAL_SPLIT_DEFAULT_PCT;
  try {
    const raw = window.localStorage.getItem(materialSplitRatioStorageKey(scope));
    if (raw !== null && raw.trim() !== '') {
      return clampMaterialSplitRatio(Number(raw));
    }
  } catch {
    // Ignore restricted localStorage
  }
  return MATERIAL_SPLIT_DEFAULT_PCT;
}

export function writeStoredMaterialSplitRatio(
  ratioPct: number,
  scope?: MaterialSplitStorageScope,
): number {
  const clamped = clampMaterialSplitRatio(ratioPct);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(materialSplitRatioStorageKey(scope), String(clamped));
    } catch {
      // Ignore storage quota or private mode write restrictions
    }
  }
  return clamped;
}

export function readStoredMaterialLayoutArrangement(
  scope?: MaterialSplitStorageScope,
): MaterialLayoutArrangement {
  if (typeof window === 'undefined') return 'split';
  try {
    const raw = window.localStorage.getItem(materialSplitLayoutStorageKey(scope));
    if (raw === 'stack' || raw === 'split') return raw;
  } catch {
    // Ignore restricted localStorage
  }
  return 'split';
}

export function writeStoredMaterialLayoutArrangement(
  arrangement: MaterialLayoutArrangement,
  scope?: MaterialSplitStorageScope,
): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(materialSplitLayoutStorageKey(scope), arrangement);
  } catch {
    // Ignore storage quota or private mode write restrictions
  }
}

export function rememberMaterialScrollPosition(
  materialGroupKey: string,
  scrollTop: number,
  scope?: MaterialSplitStorageScope,
): void {
  if (!materialGroupKey || !Number.isFinite(scrollTop) || scrollTop < 0) return;
  const rounded = Math.round(scrollTop);
  const compositeKey = materialScrollCompositeKey(materialGroupKey, scope);
  fallbackScrollMemory.set(compositeKey, rounded);
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(`${MATERIAL_SCROLL_STORAGE_PREFIX}${compositeKey}`, String(rounded));
  } catch {
    // Fallback memory map retains value in restricted sessionStorage mode
  }
}

export function readMaterialScrollPosition(
  materialGroupKey: string,
  scope?: MaterialSplitStorageScope,
): number {
  if (!materialGroupKey) return 0;
  const compositeKey = materialScrollCompositeKey(materialGroupKey, scope);
  if (typeof window !== 'undefined') {
    try {
      const raw = window.sessionStorage.getItem(`${MATERIAL_SCROLL_STORAGE_PREFIX}${compositeKey}`);
      if (raw !== null) {
        const parsed = Number(raw);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
      }
      return 0;
    } catch {
      // Fall back to in-memory map when sessionStorage throws SecurityError
    }
  }
  return fallbackScrollMemory.get(compositeKey) ?? 0;
}

export function startSplitResizeDragSession(params: {
  readonly startClientX: number;
  readonly startRatio: number;
  readonly rectLeft: number;
  readonly measuredWidth: number;
  readonly onRatioChange: (nextPct: number) => void;
  readonly onFinish: () => void;
}): () => void {
  const prevUserSelect = typeof document !== 'undefined' ? document.body.style.userSelect : '';
  const prevCursor = typeof document !== 'undefined' ? document.body.style.cursor : '';
  if (typeof document !== 'undefined') {
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
  }

  const onPointerMove = (ev: PointerEvent) => {
    const nextRaw =
      params.measuredWidth > 0
        ? ((ev.clientX - params.rectLeft) / params.measuredWidth) * 100
        : params.startRatio + ((ev.clientX - params.startClientX) / 1000) * 100;
    params.onRatioChange(nextRaw);
  };

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerFinish);
    window.removeEventListener('pointercancel', onPointerFinish);
    window.removeEventListener('blur', onPointerFinish);
    if (typeof document !== 'undefined') {
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
    }
    params.onFinish();
  };

  const onPointerFinish = () => {
    cleanup();
  };

  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerFinish);
  window.addEventListener('pointercancel', onPointerFinish);
  window.addEventListener('blur', onPointerFinish);
  return cleanup;
}
