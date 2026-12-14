/**
 * Unified User-Interruptible Scroll Restore Primitive (`D-M5` / `D-D2` / `B-M6`).
 *
 * Centralizes manual scroll interruption detection (`wheel`, `touchstart`, `pointerdown`,
 * and navigation `keydown` capture) + multi-frame layout settle windows so programmatic
 * scroll restoration across attempt lists, lesson outlines, and result-review locators
 * yields immediately whenever the learner interacts with the page.
 */

export const SCROLL_CANCEL_KEYS: ReadonlySet<string> = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
  'Spacebar',
]);

export function isScrollCancelKey(key: string): boolean {
  return SCROLL_CANCEL_KEYS.has(key);
}

export interface ScrollInterruptListenerOptions {
  readonly includeTouchStart?: boolean | undefined;
  readonly includeTouchMove?: boolean | undefined;
  readonly includePointerDown?: boolean | undefined;
}

export function bindUserScrollInterruptListeners(
  onInterrupt: () => void,
  options?: ScrollInterruptListenerOptions,
): () => void {
  if (typeof window === 'undefined') return () => {};

  const includeTouchStart = options?.includeTouchStart !== false;
  const includeTouchMove = options?.includeTouchMove === true;
  const includePointerDown = options?.includePointerDown !== false;

  let disposed = false;
  const trigger = () => {
    if (disposed) return;
    onInterrupt();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (SCROLL_CANCEL_KEYS.has(event.key)) {
      trigger();
    }
  };

  window.addEventListener('wheel', trigger, { passive: true });
  if (includeTouchStart) {
    window.addEventListener('touchstart', trigger, { passive: true });
  }
  if (includeTouchMove) {
    window.addEventListener('touchmove', trigger, { passive: true });
  }
  if (includePointerDown) {
    window.addEventListener('pointerdown', trigger, { passive: true });
  }
  window.addEventListener('keydown', onKeyDown, { capture: true });

  return () => {
    if (disposed) return;
    disposed = true;
    window.removeEventListener('wheel', trigger);
    if (includeTouchStart) {
      window.removeEventListener('touchstart', trigger);
    }
    if (includeTouchMove) {
      window.removeEventListener('touchmove', trigger);
    }
    if (includePointerDown) {
      window.removeEventListener('pointerdown', trigger);
    }
    window.removeEventListener('keydown', onKeyDown, { capture: true });
  };
}

export interface InterruptibleScrollRestoreOptions {
  readonly applyRestore: () => void;
  readonly settleWindowMs?: number | undefined;
  readonly immediate?: boolean | undefined;
  readonly rafPasses?: 1 | 2 | undefined;
  readonly applyOnSettle?: boolean | undefined;
  readonly observeResizeElement?: Element | null | undefined;
  readonly onCancel?: (() => void) | undefined;
  readonly onSettle?: (() => void) | undefined;
}

export interface InterruptibleScrollRestoreHandle {
  readonly isRestoring: () => boolean;
  readonly isCancelled: () => boolean;
  readonly cancel: () => void;
  readonly dispose: () => void;
}

const DEFAULT_RESTORE_SETTLE_WINDOW_MS = 320;

export function startInterruptibleScrollRestore(
  options: InterruptibleScrollRestoreOptions,
): InterruptibleScrollRestoreHandle {
  if (typeof window === 'undefined') {
    return {
      isRestoring: () => false,
      isCancelled: () => false,
      cancel: () => {},
      dispose: () => {},
    };
  }

  const settleWindowMs = options.settleWindowMs ?? DEFAULT_RESTORE_SETTLE_WINDOW_MS;
  const immediate = options.immediate !== false;
  const rafPasses = options.rafPasses ?? 1;

  let restoring = true;
  let cancelled = false;
  let raf1: number | null = null;
  let raf2: number | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let resizeObserver: ResizeObserver | null = null;

  const runApplyIfActive = () => {
    if (!restoring || cancelled) return;
    options.applyRestore();
  };

  let detachListeners: (() => void) | null = null;

  const cleanupTimersAndObservers = () => {
    if (raf1 !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(raf1);
      raf1 = null;
    }
    if (raf2 !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(raf2);
      raf2 = null;
    }
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (resizeObserver !== null) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (detachListeners !== null) {
      detachListeners();
      detachListeners = null;
    }
  };

  const cancel = () => {
    if (cancelled || !restoring) return;
    cancelled = true;
    restoring = false;
    cleanupTimersAndObservers();
    options.onCancel?.();
  };

  const dispose = () => {
    restoring = false;
    cleanupTimersAndObservers();
  };

  detachListeners = bindUserScrollInterruptListeners(cancel);

  if (immediate) {
    runApplyIfActive();
  }

  if (typeof requestAnimationFrame === 'function' && restoring && !cancelled) {
    raf1 = requestAnimationFrame(() => {
      raf1 = null;
      runApplyIfActive();
      if (rafPasses >= 2 && restoring && !cancelled) {
        raf2 = requestAnimationFrame(() => {
          raf2 = null;
          runApplyIfActive();
        });
      }
    });
  }

  if (
    typeof ResizeObserver === 'function' &&
    options.observeResizeElement &&
    restoring &&
    !cancelled
  ) {
    resizeObserver = new ResizeObserver(() => {
      runApplyIfActive();
    });
    resizeObserver.observe(options.observeResizeElement);
  }

  if (restoring && !cancelled) {
    settleTimer = setTimeout(() => {
      settleTimer = null;
      if (options.applyOnSettle) {
        runApplyIfActive();
      }
      restoring = false;
      cleanupTimersAndObservers();
      options.onSettle?.();
    }, settleWindowMs);
  }

  return {
    isRestoring: () => restoring,
    isCancelled: () => cancelled,
    cancel,
    dispose,
  };
}
