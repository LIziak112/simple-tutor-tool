/**
 * 阅读材料左右分栏比例、排布方式、独立滚动位置持久化存储与分栏拖拽会话守卫：
 * - 按 `origin` + `accountId` + `runId` 隔离，防止跨账号与跨作答轮次串读；
 * - 支持 `window` `storage` 事件跨标签页同步分栏比例与排布方式；
 * - 拖拽会话期间锁定 `document.body.style.userSelect = 'none'` 与 `col-resize` 光标，在抬起、取消、失焦或卸载时可靠恢复。
 */
import {
  createScopedWebStorageKV,
  formatScopedStorageKey,
  resolveWebStorageOrigin,
} from '@/lib/scoped-web-storage';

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

function normalizeSegment(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function hasExplicitScope(scope?: MaterialSplitStorageScope): boolean {
  return Boolean(normalizeSegment(scope?.accountId) || normalizeSegment(scope?.runId));
}

export function clampMaterialSplitRatio(pct: number): number {
  if (!Number.isFinite(pct)) return MATERIAL_SPLIT_DEFAULT_PCT;
  const clamped = Math.min(MATERIAL_SPLIT_MAX_PCT, Math.max(MATERIAL_SPLIT_MIN_PCT, pct));
  return Math.round(clamped * 10) / 10;
}

const ratioKV = createScopedWebStorageKV<number>({
  area: 'local',
  serialize: (val) => String(val),
  deserialize: (raw) => (raw.trim() === '' ? null : clampMaterialSplitRatio(Number(raw))),
  validate: (val) => (typeof val === 'number' && Number.isFinite(val) ? val : null),
});

const layoutKV = createScopedWebStorageKV<MaterialLayoutArrangement>({
  area: 'local',
  serialize: (val) => val,
  deserialize: (raw) => (raw === 'stack' || raw === 'split' ? raw : null),
  validate: (val) => (val === 'stack' || val === 'split' ? val : null),
});

const scrollKV = createScopedWebStorageKV<number>({
  area: 'session',
  serialize: (val) => String(val),
  deserialize: (raw) => {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  },
  validate: (val) => (typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : null),
});

export function materialSplitRatioStorageKey(scope?: MaterialSplitStorageScope): string {
  if (!hasExplicitScope(scope)) return LEGACY_SPLIT_RATIO_STORAGE_KEY;
  return formatScopedStorageKey(SCOPED_SPLIT_RATIO_PREFIX, [
    normalizeSegment(scope?.accountId),
    normalizeSegment(scope?.runId),
  ]);
}

export function materialSplitLayoutStorageKey(scope?: MaterialSplitStorageScope): string {
  if (!hasExplicitScope(scope)) return LEGACY_SPLIT_LAYOUT_STORAGE_KEY;
  return formatScopedStorageKey(SCOPED_SPLIT_LAYOUT_PREFIX, [
    normalizeSegment(scope?.accountId),
    normalizeSegment(scope?.runId),
  ]);
}

export function materialScrollCompositeKey(
  materialGroupKey: string,
  scope?: MaterialSplitStorageScope,
): string {
  if (!hasExplicitScope(scope)) return JSON.stringify([resolveWebStorageOrigin(), materialGroupKey]);
  return JSON.stringify([
    resolveWebStorageOrigin(),
    normalizeSegment(scope?.accountId),
    normalizeSegment(scope?.runId),
    materialGroupKey,
  ]);
}

export function readStoredMaterialSplitRatio(scope?: MaterialSplitStorageScope): number {
  return ratioKV.get(materialSplitRatioStorageKey(scope)) ?? MATERIAL_SPLIT_DEFAULT_PCT;
}

export function writeStoredMaterialSplitRatio(
  ratioPct: number,
  scope?: MaterialSplitStorageScope,
): number {
  const clamped = clampMaterialSplitRatio(ratioPct);
  ratioKV.set(materialSplitRatioStorageKey(scope), clamped);
  return clamped;
}

export function readStoredMaterialLayoutArrangement(
  scope?: MaterialSplitStorageScope,
): MaterialLayoutArrangement {
  return layoutKV.get(materialSplitLayoutStorageKey(scope)) ?? 'split';
}

export function writeStoredMaterialLayoutArrangement(
  arrangement: MaterialLayoutArrangement,
  scope?: MaterialSplitStorageScope,
): void {
  layoutKV.set(materialSplitLayoutStorageKey(scope), arrangement);
}

export function rememberMaterialScrollPosition(
  materialGroupKey: string,
  scrollTop: number,
  scope?: MaterialSplitStorageScope,
): void {
  if (!materialGroupKey || !Number.isFinite(scrollTop) || scrollTop < 0) return;
  const rounded = Math.round(scrollTop);
  const compositeKey = materialScrollCompositeKey(materialGroupKey, scope);
  scrollKV.set(`${MATERIAL_SCROLL_STORAGE_PREFIX}${compositeKey}`, rounded);
}

export function readMaterialScrollPosition(
  materialGroupKey: string,
  scope?: MaterialSplitStorageScope,
): number {
  if (!materialGroupKey) return 0;
  const compositeKey = materialScrollCompositeKey(materialGroupKey, scope);
  return scrollKV.get(`${MATERIAL_SCROLL_STORAGE_PREFIX}${compositeKey}`) ?? 0;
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
