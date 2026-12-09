import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * 做题视口守卫：
 * 1. `useVisualViewportKeyboardOpen`：检测软键盘弹起（视口高度收缩且当前焦点位于可输入控件或 `math-field`），
 *    供工作台根节点挂载 `data-keyboard-open="true"` 让吸底栏自动避让；
 * 2. `useLazyQuestionMount`：超过 20 题的列表模式启用 `IntersectionObserver`（`rootMargin: '600px 0px'`）懒挂载，
 *    当前激活题与存在脏草稿/手写的题永不卸载。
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

const KEYBOARD_SHRINK_THRESHOLD_PX = 120;
const ORIENTATION_WIDTH_DELTA_PX = 120;
const LAZY_MOUNT_THRESHOLD = 20;

export function isEditableKeyboardTarget(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === 'math-field') {
    return el.getAttribute('read-only') === null && el.getAttribute('disabled') === null;
  }
  if (tag === 'textarea') {
    const ta = el as HTMLTextAreaElement;
    return !ta.readOnly && !ta.disabled;
  }
  if (tag === 'input') {
    const inp = el as HTMLInputElement;
    const inputType = (inp.type || 'text').toLowerCase();
    return !NON_KEYBOARD_INPUT_TYPES.has(inputType) && !inp.readOnly && !inp.disabled;
  }
  const htmlEl = el as HTMLElement;
  if (
    htmlEl.isContentEditable ||
    el.getAttribute('contenteditable') === 'true' ||
    el.getAttribute('contenteditable') === ''
  ) {
    return true;
  }
  const mathAncestor = el.closest?.('math-field');
  if (mathAncestor) {
    return (
      mathAncestor.getAttribute('read-only') === null &&
      mathAncestor.getAttribute('disabled') === null
    );
  }
  const editableAncestor = el.closest?.('[contenteditable="true"], [contenteditable=""]');
  return Boolean(editableAncestor);
}

/** 判断事件目标或当前焦点是否处于需要独占方向键的输入/选择/画布/弹层内 */
export function isInteractiveTypingElement(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null;
  if (!el) return false;
  const tag = el.tagName.toLowerCase();
  if (
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select' ||
    tag === 'canvas' ||
    tag === 'math-field'
  ) {
    return true;
  }
  const htmlEl = el as HTMLElement;
  if (
    htmlEl.isContentEditable ||
    el.getAttribute('contenteditable') === 'true' ||
    el.getAttribute('contenteditable') === ''
  ) {
    return true;
  }
  return Boolean(
    el.closest?.(
      'input, textarea, select, canvas, math-field, [contenteditable="true"], [contenteditable=""], [role="textbox"], [role="combobox"], [role="dialog"]',
    ),
  );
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
      const focusedEditable = isEditableKeyboardTarget(document.activeElement);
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

export interface LazyQuestionMountController {
  readonly isLazyEnabled: boolean;
  readonly isNodeMounted: (nodeId: string) => boolean;
  readonly observeNodeSlot: (nodeId: string) => (el: HTMLElement | null) => void;
}

export function useLazyQuestionMount(
  nodeIds: readonly string[],
  activeNodeId: string | undefined,
  dirtyNodeIds: ReadonlySet<string>,
  layoutMode: 'list' | 'single' = 'list',
): LazyQuestionMountController {
  const isLazyEnabled =
    layoutMode === 'list' &&
    nodeIds.length > LAZY_MOUNT_THRESHOLD &&
    typeof IntersectionObserver !== 'undefined';

  const [inViewportIds, setInViewportIds] = useState<ReadonlySet<string>>(() => {
    return new Set(nodeIds.slice(0, 8));
  });

  const elementsByNodeIdRef = useRef<Map<string, HTMLElement>>(new Map());
  const nodeIdByElementRef = useRef<WeakMap<Element, string>>(new WeakMap());
  const observerRef = useRef<IntersectionObserver | null>(null);

  useEffect(() => {
    if (!isLazyEnabled) {
      observerRef.current?.disconnect();
      observerRef.current = null;
      return;
    }

    const observer = new IntersectionObserver(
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
            } else if (next.has(id)) {
              next.delete(id);
              mutated = true;
            }
          }
          return mutated ? next : prev;
        });
      },
      { rootMargin: '600px 0px' },
    );

    observerRef.current = observer;
    for (const el of elementsByNodeIdRef.current.values()) {
      observer.observe(el);
    }
    return () => {
      observer.disconnect();
      if (observerRef.current === observer) observerRef.current = null;
    };
  }, [isLazyEnabled]);

  const observeNodeSlot = useCallback(
    (nodeId: string) => (el: HTMLElement | null) => {
      const prev = elementsByNodeIdRef.current.get(nodeId);
      if (prev && prev !== el) {
        observerRef.current?.unobserve(prev);
        elementsByNodeIdRef.current.delete(nodeId);
      }
      if (el) {
        elementsByNodeIdRef.current.set(nodeId, el);
        nodeIdByElementRef.current.set(el, nodeId);
        observerRef.current?.observe(el);
      }
    },
    [],
  );

  const pinnedIds = useMemo(() => {
    const pinned = new Set<string>(dirtyNodeIds);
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
  }, [activeNodeId, dirtyNodeIds, nodeIds]);

  const isNodeMounted = useCallback(
    (nodeId: string): boolean => {
      if (!isLazyEnabled) return true;
      return pinnedIds.has(nodeId) || inViewportIds.has(nodeId);
    },
    [inViewportIds, isLazyEnabled, pinnedIds],
  );

  return { isLazyEnabled, isNodeMounted, observeNodeSlot };
}
