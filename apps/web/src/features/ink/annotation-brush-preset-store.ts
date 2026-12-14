/**
 * 题面圈画（`ownclass.annotation`）与共享材料圈画（`ownclass.material_ink`）
 * 共用的轻量画笔预设同步存储、触控笔防原生滚动守卫与快捷键可编辑焦点判别。
 *
 * 严格遵循 v3 架构红线：仅同步 `{ tool, color, size }` 预设值，绝不跨组件读写内部 React 状态，
 * 指针捕获互斥统一由 `ToolActivationController` 协调。
 */
import { useSyncExternalStore } from 'react';
import {
  getExtendedPracticePreference,
  subscribeExtendedPracticePreference,
} from '@/features/practice-prefs/practice-preference-store';
import type { InkPenColor, InkPenSize } from './engine/ink-engine';
import {
  getInkProfileAccount,
  getInkProfileSelection,
  subscribeInkProfileSelection,
} from './ink-profile-store';

export type SharedAnnotationTool = 'pen' | 'highlighter' | 'eraser';

export interface SharedAnnotationBrushPreset {
  readonly customized: boolean;
  readonly tool: SharedAnnotationTool;
  readonly color: InkPenColor;
  readonly size: InkPenSize;
  readonly updatedAtSeq: number;
}

const DEFAULT_BRUSH_PRESET: SharedAnnotationBrushPreset = {
  customized: false,
  tool: 'pen',
  color: 'blue',
  size: 'medium',
  updatedAtSeq: 0,
};

export const MATERIAL_PEN_WIDTH_BY_SIZE: Readonly<Record<InkPenSize, number>> = {
  thin: 1.8,
  medium: 2.5,
  thick: 4,
};

export const MATERIAL_PEN_COLOR_BY_INK_COLOR: Readonly<Record<InkPenColor, string>> = {
  black: '#1C1B1A',
  blue: '#2563EB',
  red: '#C83E37',
};

export const MATERIAL_HIGHLIGHTER_COLOR = '#EAB308';
export const MATERIAL_HIGHLIGHTER_WIDTH = 12;

const presetByScope = new Map<string, SharedAnnotationBrushPreset>();
const listeners = new Set<() => void>();
let seqCounter = 0;
let inkAccountSwitchEpoch = 0;

function normalizeScopeKey(scopeKey?: string | null): string {
  return scopeKey && scopeKey.trim().length > 0 ? scopeKey.trim() : '__default__';
}

function readBoundInkAccountKey(): string | null {
  const acct = getInkProfileAccount();
  return acct ? `${acct.role}:${acct.id}` : null;
}

function resolveActiveBrushOwnerPrefix(): string {
  const boundAccountKey = readBoundInkAccountKey();
  const activeProfileId = getInkProfileSelection().profileId?.trim() || null;
  const practiceAccountId = getExtendedPracticePreference().accountId?.trim() || null;
  const ownerId = boundAccountKey ?? activeProfileId ?? practiceAccountId ?? 'anon';
  return `${ownerId}#${inkAccountSwitchEpoch}`;
}

function buildPresetMapKey(scopeKey?: string | null): string {
  return `${resolveActiveBrushOwnerPrefix()}::${normalizeScopeKey(scopeKey)}`;
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

let currentSelection = getInkProfileSelection();
let currentBoundAccountKey = readBoundInkAccountKey();
subscribeInkProfileSelection(() => {
  const nextSelection = getInkProfileSelection();
  const nextBoundAccountKey = readBoundInkAccountKey();
  const nextProfileId = nextSelection.profileId;
  const currentProfileId = currentSelection.profileId;
  const reboundDefaultAccount =
    nextSelection !== currentSelection &&
    nextProfileId === null &&
    currentProfileId === null;
  const switchedAccount = nextBoundAccountKey !== currentBoundAccountKey;
  currentSelection = nextSelection;
  currentBoundAccountKey = nextBoundAccountKey;
  if (switchedAccount || nextProfileId !== currentProfileId || reboundDefaultAccount) {
    inkAccountSwitchEpoch += 1;
    if (presetByScope.size > 0) {
      presetByScope.clear();
    }
    notifyListeners();
  }
});

let currentPracticeAccountId = getExtendedPracticePreference().accountId;
subscribeExtendedPracticePreference(() => {
  const nextAccountId = getExtendedPracticePreference().accountId;
  if (nextAccountId !== currentPracticeAccountId) {
    currentPracticeAccountId = nextAccountId;
    inkAccountSwitchEpoch += 1;
    if (presetByScope.size > 0) {
      presetByScope.clear();
    }
    notifyListeners();
  }
});

export function getInkAccountSwitchEpoch(): number {
  return inkAccountSwitchEpoch;
}

export function getSharedAnnotationBrushPreset(
  scopeKey?: string | null,
): SharedAnnotationBrushPreset {
  return presetByScope.get(buildPresetMapKey(scopeKey)) ?? DEFAULT_BRUSH_PRESET;
}

export function updateSharedAnnotationBrushPreset(
  patch: Partial<Pick<SharedAnnotationBrushPreset, 'tool' | 'color' | 'size'>>,
  scopeKey?: string | null,
): SharedAnnotationBrushPreset {
  const key = buildPresetMapKey(scopeKey);
  const current = presetByScope.get(key) ?? DEFAULT_BRUSH_PRESET;
  const nextTool = patch.tool ?? current.tool;
  const nextColor = patch.color ?? current.color;
  const nextSize = patch.size ?? current.size;
  if (
    current.customized &&
    current.tool === nextTool &&
    current.color === nextColor &&
    current.size === nextSize
  ) {
    return current;
  }
  seqCounter += 1;
  const next: SharedAnnotationBrushPreset = {
    customized: true,
    tool: nextTool,
    color: nextColor,
    size: nextSize,
    updatedAtSeq: seqCounter,
  };
  presetByScope.set(key, next);
  notifyListeners();
  return next;
}

export function subscribeSharedAnnotationBrushPreset(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSharedAnnotationBrushPreset(
  scopeKey?: string | null,
): SharedAnnotationBrushPreset {
  const normalized = normalizeScopeKey(scopeKey);
  return useSyncExternalStore(
    subscribeSharedAnnotationBrushPreset,
    () => getSharedAnnotationBrushPreset(normalized),
    () => DEFAULT_BRUSH_PRESET,
  );
}

export function resetSharedAnnotationBrushPreset(scopeKey?: string | null): void {
  if (scopeKey !== undefined && scopeKey !== null) {
    if (presetByScope.delete(buildPresetMapKey(scopeKey))) {
      notifyListeners();
    }
    return;
  }
  inkAccountSwitchEpoch = 0;
  currentSelection = getInkProfileSelection();
  currentBoundAccountKey = readBoundInkAccountKey();
  currentPracticeAccountId = getExtendedPracticePreference().accountId;
  if (presetByScope.size > 0) {
    presetByScope.clear();
    notifyListeners();
  }
}

export function materialColorToInkPenColor(hexColor: string): InkPenColor | null {
  const upper = hexColor.trim().toUpperCase();
  if (upper === '#1C1B1A' || upper === '#1F2328') return 'black';
  if (upper === '#2563EB' || upper === '#1D4ED8') return 'blue';
  if (upper === '#C83E37' || upper === '#DC2626') return 'red';
  return null;
}

export function materialWidthToInkPenSize(width: number): InkPenSize {
  if (width <= 2.1) return 'thin';
  if (width >= 3.3) return 'thick';
  return 'medium';
}

function isEditableElementNode(node: unknown): boolean {
  if (typeof HTMLElement === 'undefined' || !(node instanceof HTMLElement)) {
    return false;
  }
  const tag = node.tagName.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const inputType = (node.getAttribute('type') ?? 'text').toLowerCase();
    return !['button', 'submit', 'reset', 'checkbox', 'radio'].includes(inputType);
  }
  if (node.isContentEditable) return true;
  const ce = node.getAttribute('contenteditable');
  if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
  if (tag === 'MATH-FIELD' || node.getAttribute('role') === 'textbox') return true;
  return false;
}

/**
 * 通过 `composedPath()` 与 `document.activeElement` 穿透 Shadow DOM（如 MathLive `<math-field>`），
 * 确保用户在输入框打字时 `Ctrl/Cmd+Z` 保持浏览器原生文本撤销，不误触画布撤销。
 */
export function isEditableKeyboardTarget(event: KeyboardEvent): boolean {
  const path =
    typeof event.composedPath === 'function' && event.composedPath().length > 0
      ? event.composedPath()
      : [event.target];
  for (const entry of path) {
    if (isEditableElementNode(entry)) return true;
  }
  if (typeof document !== 'undefined' && isEditableElementNode(document.activeElement)) {
    return true;
  }
  return false;
}

function touchListHasStylus(list: TouchList | null | undefined): boolean {
  if (!list) return false;
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (item && 'touchType' in item && item.touchType === 'stylus') {
      return true;
    }
  }
  return false;
}

/**
 * iPad Safari Apple Pencil 防滚动守卫：
 * 在 `touch-action: pan-y`（仅笔书写、允许单指上下滚动页面）模式下，
 * 非被动监听 `touchstart` / `touchmove`，仅对 `Touch.touchType === 'stylus'` 阻止浏览器原生滚动，
 * 保留手指滑动翻页。
 */
export function attachStylusTouchScrollGuard(canvas: HTMLCanvasElement): () => void {
  const onTouch = (event: TouchEvent) => {
    if (touchListHasStylus(event.touches) || touchListHasStylus(event.changedTouches)) {
      if (event.cancelable) {
        event.preventDefault();
      }
    }
  };
  canvas.addEventListener('touchstart', onTouch, { passive: false });
  canvas.addEventListener('touchmove', onTouch, { passive: false });
  return () => {
    canvas.removeEventListener('touchstart', onTouch);
    canvas.removeEventListener('touchmove', onTouch);
  };
}
