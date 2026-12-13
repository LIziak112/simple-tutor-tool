import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * 做题视口守卫：
 * 1. `useVisualViewportKeyboardOpen`：检测软键盘弹起（视口高度收缩且当前焦点位于可输入控件或 `math-field`），
 *    供工作台根节点挂载 `data-keyboard-open="true"` 让吸底栏自动避让；
 * 2. `isEditableEventPath` / `isArrowInteractiveControlPath`：基于 `event.composedPath()` 穿透 Shadow DOM
 *    （如 MathLive `<math-field>` / `.ML__fieldcontainer`），精确识别文字/公式编辑态与单选/滑块/标签页方向键控件，防止全局快捷键劫持原生输入；
 * 3. `useLazyQuestionMount`：超过 20 题的列表模式启用双阈值迟滞 `IntersectionObserver`（进入 `600px` 挂载，离开 `1200px` 卸载），
 *    通过 `ResizeObserver` 缓存每张题卡真实测量高度消除 `220px` 跳动，且对焦点内元素、打开的手写编辑器与 45s 演草纸保活窗口永不懒卸载。
 */

const NON_KEYBOARD_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

const EDITABLE_ARIA_ROLES = new Set([
  'textbox',
  'combobox',
  'listbox',
  'spinbutton',
  'searchbox',
]);

const OVERLAY_ARIA_ROLES = new Set(['dialog', 'alertdialog', 'menu', 'menubar']);

const ARROW_INTERACTIVE_ARIA_ROLES = new Set([
  'radio',
  'slider',
  'tab',
  'menuitem',
  'menuitemradio',
  'menuitemcheckbox',
]);

const ARROW_INTERACTIVE_ANCESTOR_SELECTOR =
  'input[type="radio"], input[type="range"], [role="radio"], [role="slider"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';

const PROTECTED_LAZY_UNMOUNT_SELECTOR =
  '[data-active-ink-editor="true"], [data-capture-active="true"], [data-scratchpad-keepalive="true"], [aria-label="本题独立演算纸"]';

const KEYBOARD_SHRINK_THRESHOLD_PX = 120;
const ORIENTATION_WIDTH_DELTA_PX = 120;
const LAZY_MOUNT_THRESHOLD = 20;
const LAZY_MOUNT_ROOT_MARGIN = '600px 0px';
const LAZY_UNMOUNT_HYSTERESIS_ROOT_MARGIN = '1200px 0px';

function resolveDeepActiveElement(root: Document | ShadowRoot | null): Element | null {
  if (!root) return null;
  let current: Element | null = root.activeElement;
  let guard = 0;
  while (current?.shadowRoot?.activeElement && guard < 8) {
    current = current.shadowRoot.activeElement;
    guard += 1;
  }
  return current;
}

function isContentEditableNode(el: Element): boolean {
  const htmlEl = el as HTMLElement;
  if (htmlEl.isContentEditable) return true;
  const attr = el.getAttribute('contenteditable');
  return attr === 'true' || attr === '' || attr === 'plaintext-only';
}

function isMathLiveNode(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'math-field') {
    return el.getAttribute('read-only') === null && el.getAttribute('disabled') === null;
  }
  if (
    el.classList?.contains('ML__fieldcontainer') ||
    el.classList?.contains('ML__content') ||
    el.hasAttribute('data-math-field-fallback')
  ) {
    const host = el.closest?.('math-field');
    if (host) {
      return host.getAttribute('read-only') === null && host.getAttribute('disabled') === null;
    }
    return true;
  }
  return false;
}

export function isEditableKeyboardTarget(el: Element | null): boolean {
  if (!el) return false;
  if (isMathLiveNode(el)) return true;
  const tag = el.tagName.toLowerCase();
  if (tag === 'textarea') {
    const ta = el as HTMLTextAreaElement;
    return !ta.readOnly && !ta.disabled;
  }
  if (tag === 'input') {
    const inp = el as HTMLInputElement;
    const inputType = (inp.type || 'text').toLowerCase();
    return !NON_KEYBOARD_INPUT_TYPES.has(inputType) && !inp.readOnly && !inp.disabled;
  }
  if (isContentEditableNode(el)) {
    return true;
  }
  if (el.shadowRoot) {
    const inner = resolveDeepActiveElement(el.shadowRoot);
    if (inner && inner !== el && isEditableKeyboardTarget(inner)) return true;
  }
  const mathAncestor = el.closest?.('math-field');
  if (mathAncestor) {
    return (
      mathAncestor.getAttribute('read-only') === null &&
      mathAncestor.getAttribute('disabled') === null
    );
  }
  const editableAncestor = el.closest?.(
    '.ML__fieldcontainer, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]',
  );
  return Boolean(editableAncestor);
}

function isTypingOrOverlayElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'textarea' || tag === 'select' || tag === 'canvas' || tag === 'math-field') {
    return true;
  }
  if (tag === 'input') {
    const inp = el as HTMLInputElement;
    const inputType = (inp.type || 'text').toLowerCase();
    // 单选/多选选项的 radio/checkbox 不属于文字输入控件，允许数字键与 Enter 工作；方向键由 isArrowInteractiveControlPath 专门守卫
    if (!NON_KEYBOARD_INPUT_TYPES.has(inputType)) {
      return true;
    }
  }
  if (
    isContentEditableNode(el) ||
    el.classList?.contains('ML__fieldcontainer') ||
    el.classList?.contains('ML__content')
  ) {
    return true;
  }
  const role = el.getAttribute('role');
  if (role && (EDITABLE_ARIA_ROLES.has(role) || OVERLAY_ARIA_ROLES.has(role))) {
    return true;
  }
  return Boolean(
    el.closest?.(
      'textarea, select, canvas, math-field, .ML__fieldcontainer, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"], [role="combobox"], [role="listbox"], [role="spinbutton"], [role="searchbox"], [role="dialog"], [role="alertdialog"], [role="menu"]',
    ),
  );
}

function isArrowControlElement(el: Element, deepActive: Element | null): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    const inp = el as HTMLInputElement;
    const inputType = (inp.type || '').toLowerCase();
    if ((inputType === 'radio' || inputType === 'range') && !inp.disabled) {
      return true;
    }
  }
  const role = el.getAttribute('role');
  if (role && ARROW_INTERACTIVE_ARIA_ROLES.has(role)) {
    return true;
  }
  if (
    role === 'radiogroup' &&
    deepActive &&
    deepActive !== document?.body &&
    el.contains(deepActive)
  ) {
    return true;
  }
  return Boolean(el.closest?.(ARROW_INTERACTIVE_ANCESTOR_SELECTOR));
}

/**
 * 检测 `ArrowLeft` / `ArrowRight` 是否发生在显式聚焦的原生或 ARIA 方向键交互控件上
 * （`<input type="radio">`、`<input type="range">`、`[role="radio"]`、焦点位于内部的 `[role="radiogroup"]`、
 * `[role="slider"]`、`[role="tab"]`、`[role="menuitem"]`），防止切题快捷键劫持判断题 `[对]/[错]` 等单选组方向键操作。
 */
export function isArrowInteractiveControlPath(
  event: Pick<KeyboardEvent, 'target'> & { readonly composedPath?: (() => EventTarget[]) | undefined },
): boolean {
  const deepActive = typeof document !== 'undefined' ? resolveDeepActiveElement(document) : null;
  const pathTargets = typeof event.composedPath === 'function' ? event.composedPath() : [];
  for (const node of pathTargets) {
    if (node instanceof Element && isArrowControlElement(node, deepActive)) {
      return true;
    }
  }
  if (event.target instanceof Element && isArrowControlElement(event.target, deepActive)) {
    return true;
  }
  if (deepActive && deepActive !== document?.body) {
    if (isArrowControlElement(deepActive, deepActive)) return true;
    if (deepActive.closest?.('[role="radiogroup"]') !== null) return true;
  }
  return false;
}

/** 判断单个事件目标或当前焦点是否处于需要独占按键的输入/选择/画布/弹层内 */
export function isInteractiveTypingElement(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null;
  if (!el) return false;
  if (isTypingOrOverlayElement(el)) return true;
  if (el.shadowRoot) {
    const inner = resolveDeepActiveElement(el.shadowRoot);
    if (inner && isTypingOrOverlayElement(inner)) return true;
  }
  return false;
}

/**
 * 穿透 `event.composedPath()` 与 `document.activeElement`（含 Shadow DOM `<math-field>` 内部节点）
 * 检测当前键盘事件是否来自任何可编辑控件、手写画布或活动模态弹层。
 */
export function isEditableEventPath(
  event: Pick<KeyboardEvent, 'target'> & { readonly composedPath?: (() => EventTarget[]) | undefined },
): boolean {
  const pathTargets = typeof event.composedPath === 'function' ? event.composedPath() : [];
  for (const node of pathTargets) {
    if (node instanceof Element && isTypingOrOverlayElement(node)) {
      return true;
    }
  }
  if (isInteractiveTypingElement(event.target)) return true;
  if (typeof document !== 'undefined') {
    const deepActive = resolveDeepActiveElement(document);
    if (deepActive && isInteractiveTypingElement(deepActive)) return true;
  }
  return false;
}

export function useVisualViewportKeyboardOpen(): boolean {
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const baselineHeightRef = useRef<number>(
    typeof window !== 'undefined'
      ? Math.max(window.innerHeight || 0, window.visualViewport?.height ?? 0)
      : 0,
  );
  const lastWidthRef = useRef<number>(
    typeof window !== 'undefined'
      ? (window.visualViewport?.width ?? window.innerWidth ?? 0)
      : 0,
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const evaluate = () => {
      const vv = window.visualViewport;
      if (!vv) {
        setKeyboardOpen(false);
        return;
      }
      const width = vv.width || window.innerWidth || 0;
      if (Math.abs(width - lastWidthRef.current) > ORIENTATION_WIDTH_DELTA_PX) {
        lastWidthRef.current = width;
        baselineHeightRef.current = Math.max(window.innerHeight || 0, vv.height);
      } else if (vv.height > baselineHeightRef.current) {
        baselineHeightRef.current = vv.height;
      }
      const referenceHeight = Math.max(baselineHeightRef.current, window.innerHeight || 0);
      const shrunk = referenceHeight - vv.height >= KEYBOARD_SHRINK_THRESHOLD_PX;
      const focusedEditable = isEditableKeyboardTarget(resolveDeepActiveElement(document));
      setKeyboardOpen(shrunk && focusedEditable);
    };

    const handleFocusOut = () => {
      queueMicrotask(evaluate);
    };

    evaluate();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', evaluate);
    window.addEventListener('resize', evaluate);
    document.addEventListener('focusin', evaluate);
    document.addEventListener('focusout', handleFocusOut);
    return () => {
      vv?.removeEventListener('resize', evaluate);
      window.removeEventListener('resize', evaluate);
      document.removeEventListener('focusin', evaluate);
      document.removeEventListener('focusout', handleFocusOut);
    };
  }, []);

  return keyboardOpen;
}

function measureRealCardHeight(el: HTMLElement): number | null {
  if (el.hasAttribute('data-lazy-placeholder')) return null;
  const rectHeight = el.getBoundingClientRect?.().height ?? 0;
  const raw = rectHeight > 0 ? rectHeight : el.offsetHeight;
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null;
}

function hasProtectedActiveFocusOrEditor(el: HTMLElement | undefined): boolean {
  if (!el) return false;
  if (
    el.getAttribute('data-active-ink-editor') === 'true' ||
    el.getAttribute('data-scratchpad-keepalive') === 'true' ||
    el.querySelector(PROTECTED_LAZY_UNMOUNT_SELECTOR) !== null
  ) {
    return true;
  }
  if (typeof document !== 'undefined') {
    const active = document.activeElement;
    if (active && active !== document.body && el.contains(active)) {
      return true;
    }
  }
  try {
    if (el.matches(':focus-within')) return true;
  } catch {
    // Ignore unsupported selector engines
  }
  return false;
}

export interface LazyQuestionMountController {
  readonly isLazyEnabled: boolean;
  readonly isNodeMounted: (nodeId: string) => boolean;
  readonly observeNodeSlot: (nodeId: string) => (el: HTMLElement | null) => void;
  readonly getMeasuredHeight: (nodeId: string) => number | undefined;
}

export function useLazyQuestionMount(
  nodeIds: readonly string[],
  activeNodeId: string | undefined,
  dirtyNodeIds: ReadonlySet<string>,
  layoutMode: 'list' | 'single' = 'list',
  activeToolNodeIds?: ReadonlySet<string>,
): LazyQuestionMountController {
  const isLazyEnabled =
    layoutMode === 'list' &&
    nodeIds.length > LAZY_MOUNT_THRESHOLD &&
    typeof IntersectionObserver !== 'undefined';

  const [inViewportIds, setInViewportIds] = useState<ReadonlySet<string>>(() => {
    return new Set(nodeIds.slice(0, 8));
  });
  const [domFocusedNodeId, setDomFocusedNodeId] = useState<string | null>(null);

  const elementsByNodeIdRef = useRef<Map<string, HTMLElement>>(new Map());
  const nodeIdByElementRef = useRef<WeakMap<Element, string>>(new WeakMap());
  const measuredHeightsRef = useRef<Map<string, number>>(new Map());
  const inRetentionBandRef = useRef<Set<string>>(new Set());
  const mountObserverRef = useRef<IntersectionObserver | null>(null);
  const unmountObserverRef = useRef<IntersectionObserver | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const target = entry.target;
        if (!(target instanceof HTMLElement)) continue;
        if (target.hasAttribute('data-lazy-placeholder')) continue;
        const id = nodeIdByElementRef.current.get(target);
        if (!id) continue;
        const borderBlock = entry.borderBoxSize?.[0]?.blockSize;
        const height =
          typeof borderBlock === 'number' && borderBlock > 0
            ? Math.round(borderBlock)
            : entry.contentRect.height > 0
              ? Math.round(entry.contentRect.height)
              : measureRealCardHeight(target);
        if (height && height > 0) {
          measuredHeightsRef.current.set(id, height);
        }
      }
    });
    resizeObserverRef.current = ro;
    for (const [id, el] of elementsByNodeIdRef.current.entries()) {
      if (!el.hasAttribute('data-lazy-placeholder')) {
        ro.observe(el);
        const h = measureRealCardHeight(el);
        if (h) measuredHeightsRef.current.set(id, h);
      }
    }
    return () => {
      ro.disconnect();
      if (resizeObserverRef.current === ro) resizeObserverRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!isLazyEnabled || typeof document === 'undefined') {
      setDomFocusedNodeId(null);
      return;
    }
    const resolveContainingNodeId = (target: EventTarget | null): string | null => {
      const el = target instanceof Element ? target : null;
      if (!el) return null;
      for (const [id, slotEl] of elementsByNodeIdRef.current.entries()) {
        if (slotEl.contains(el)) return id;
      }
      return null;
    };
    const onFocusIn = (e: FocusEvent) => {
      const hit = resolveContainingNodeId(e.target);
      setDomFocusedNodeId((prev) => (prev === hit ? prev : hit));
    };
    const onFocusOut = () => {
      queueMicrotask(() => {
        const hit = resolveContainingNodeId(document.activeElement);
        setDomFocusedNodeId((prev) => (prev === hit ? prev : hit));
      });
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, [isLazyEnabled]);

  useEffect(() => {
    if (!isLazyEnabled) {
      mountObserverRef.current?.disconnect();
      unmountObserverRef.current?.disconnect();
      mountObserverRef.current = null;
      unmountObserverRef.current = null;
      inRetentionBandRef.current.clear();
      return;
    }

    const trySnapshotHeightBeforeUnmount = (id: string) => {
      const el = elementsByNodeIdRef.current.get(id);
      if (!el) return;
      const measured = measureRealCardHeight(el);
      if (measured) measuredHeightsRef.current.set(id, measured);
    };

    const mountObserver = new IntersectionObserver(
      (entries) => {
        setInViewportIds((prev) => {
          let mutated = false;
          const next = new Set(prev);
          for (const entry of entries) {
            const id = nodeIdByElementRef.current.get(entry.target);
            if (!id) continue;
            if (entry.isIntersecting) {
              if (!next.has(id)) {
                next.add(id);
                mutated = true;
              }
            } else if (next.has(id) && !inRetentionBandRef.current.has(id)) {
              const slotEl = elementsByNodeIdRef.current.get(id);
              if (hasProtectedActiveFocusOrEditor(slotEl)) continue;
              trySnapshotHeightBeforeUnmount(id);
              next.delete(id);
              mutated = true;
            }
          }
          return mutated ? next : prev;
        });
      },
      { rootMargin: LAZY_MOUNT_ROOT_MARGIN },
    );

    const unmountObserver = new IntersectionObserver(
      (entries) => {
        setInViewportIds((prev) => {
          let mutated = false;
          const next = new Set(prev);
          for (const entry of entries) {
            const id = nodeIdByElementRef.current.get(entry.target);
            if (!id) continue;
            if (entry.isIntersecting) {
              inRetentionBandRef.current.add(id);
            } else {
              inRetentionBandRef.current.delete(id);
              if (next.has(id)) {
                const slotEl = elementsByNodeIdRef.current.get(id);
                if (hasProtectedActiveFocusOrEditor(slotEl)) continue;
                trySnapshotHeightBeforeUnmount(id);
                next.delete(id);
                mutated = true;
              }
            }
          }
          return mutated ? next : prev;
        });
      },
      { rootMargin: LAZY_UNMOUNT_HYSTERESIS_ROOT_MARGIN },
    );

    mountObserverRef.current = mountObserver;
    unmountObserverRef.current = unmountObserver;
    for (const el of elementsByNodeIdRef.current.values()) {
      mountObserver.observe(el);
      unmountObserver.observe(el);
    }
    return () => {
      mountObserver.disconnect();
      unmountObserver.disconnect();
      if (mountObserverRef.current === mountObserver) mountObserverRef.current = null;
      if (unmountObserverRef.current === unmountObserver) unmountObserverRef.current = null;
    };
  }, [isLazyEnabled]);

  const observeNodeSlot = useCallback(
    (nodeId: string) => (el: HTMLElement | null) => {
      const prev = elementsByNodeIdRef.current.get(nodeId);
      if (prev && prev !== el) {
        const measured = measureRealCardHeight(prev);
        if (measured) measuredHeightsRef.current.set(nodeId, measured);
        mountObserverRef.current?.unobserve(prev);
        unmountObserverRef.current?.unobserve(prev);
        resizeObserverRef.current?.unobserve(prev);
        elementsByNodeIdRef.current.delete(nodeId);
      }
      if (el) {
        elementsByNodeIdRef.current.set(nodeId, el);
        nodeIdByElementRef.current.set(el, nodeId);
        mountObserverRef.current?.observe(el);
        unmountObserverRef.current?.observe(el);
        if (!el.hasAttribute('data-lazy-placeholder')) {
          resizeObserverRef.current?.observe(el);
          const measured = measureRealCardHeight(el);
          if (measured) measuredHeightsRef.current.set(nodeId, measured);
        }
      }
    },
    [],
  );

  const pinnedIds = useMemo(() => {
    const pinned = new Set<string>(dirtyNodeIds);
    if (activeToolNodeIds) {
      for (const toolNid of activeToolNodeIds) pinned.add(toolNid);
    }
    if (domFocusedNodeId) {
      pinned.add(domFocusedNodeId);
    }
    if (activeNodeId) {
      pinned.add(activeNodeId);
      const activeIdx = nodeIds.indexOf(activeNodeId);
      if (activeIdx >= 0) {
        const prevId = nodeIds[activeIdx - 1];
        const nextId = nodeIds[activeIdx + 1];
        if (prevId) pinned.add(prevId);
        if (nextId) pinned.add(nextId);
      }
    } else {
      for (const id of nodeIds.slice(0, 6)) pinned.add(id);
    }
    return pinned;
  }, [activeNodeId, activeToolNodeIds, dirtyNodeIds, domFocusedNodeId, nodeIds]);

  const isNodeMounted = useCallback(
    (nodeId: string): boolean => {
      if (!isLazyEnabled) return true;
      if (pinnedIds.has(nodeId) || inViewportIds.has(nodeId)) return true;
      const slotEl = elementsByNodeIdRef.current.get(nodeId);
      if (slotEl && !slotEl.hasAttribute('data-lazy-placeholder') && hasProtectedActiveFocusOrEditor(slotEl)) {
        return true;
      }
      return false;
    },
    [inViewportIds, isLazyEnabled, pinnedIds],
  );

  const getMeasuredHeight = useCallback((nodeId: string): number | undefined => {
    return measuredHeightsRef.current.get(nodeId);
  }, []);

  return { isLazyEnabled, isNodeMounted, observeNodeSlot, getMeasuredHeight };
}
