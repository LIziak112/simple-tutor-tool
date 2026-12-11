import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react';

export const INK_SURFACE_LOGICAL_WIDTH = 1000;
export const INK_MAX_BACKING_AREA_PIXELS = 12_000_000;
export const INK_MAX_BACKING_SIDE_PIXELS = 4096;
export const INK_MAX_DPR = 3;

export interface CanvasBackingSizeInput {
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly logicalWidth?: number | undefined;
  readonly logicalHeight?: number | undefined;
  readonly devicePixelRatio?: number | undefined;
  readonly maxDpr?: number | undefined;
  readonly maxAreaPixels?: number | undefined;
  readonly maxSidePixels?: number | undefined;
}

export interface CanvasBackingSizeResult {
  readonly backingWidth: number;
  readonly backingHeight: number;
  readonly effectiveDpr: number;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
}

export interface RawPointerSampleLike {
  readonly clientX: number;
  readonly clientY: number;
  readonly pressure?: number | undefined;
  readonly timeStamp?: number | undefined;
  readonly pointerId?: number | undefined;
  readonly pointerType?: string | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

/**
 * Computes physical canvas backing dimensions (`canvas.width × canvas.height`) decoupled from
 * the logical coordinate space (`logicalWidth = 1000`), clamping `effectiveDpr` uniformly so
 * `backingWidth * backingHeight <= 12_000_000` (12MP WebKit GPU limit) and each side `<= 4096`.
 */
export function computeClampedCanvasBackingSize(
  input: CanvasBackingSizeInput,
): CanvasBackingSizeResult {
  const logicalWidth = Math.max(1, input.logicalWidth ?? INK_SURFACE_LOGICAL_WIDTH);
  const logicalHeight = Math.max(1, input.logicalHeight ?? logicalWidth);
  const hasMeasuredCss =
    Number.isFinite(input.cssWidth) &&
    input.cssWidth > 0 &&
    Number.isFinite(input.cssHeight) &&
    input.cssHeight > 0;

  const baseW = hasMeasuredCss ? input.cssWidth : logicalWidth;
  const baseH = hasMeasuredCss ? input.cssHeight : logicalHeight;

  const winDpr =
    typeof window !== 'undefined' &&
    Number.isFinite(window.devicePixelRatio) &&
    window.devicePixelRatio > 0
      ? window.devicePixelRatio
      : 1;
  const rawDpr =
    input.devicePixelRatio !== undefined &&
    Number.isFinite(input.devicePixelRatio) &&
    input.devicePixelRatio > 0
      ? input.devicePixelRatio
      : winDpr;

  const maxDpr = Math.max(1, input.maxDpr ?? INK_MAX_DPR);
  const maxArea = Math.max(1, input.maxAreaPixels ?? INK_MAX_BACKING_AREA_PIXELS);
  const maxSide = Math.max(1, input.maxSidePixels ?? INK_MAX_BACKING_SIDE_PIXELS);

  const desiredDpr = Math.min(Math.max(1, rawDpr), maxDpr);
  const areaCapDpr = Math.sqrt(maxArea / (baseW * baseH));
  const sideCapDpr = Math.min(maxSide / baseW, maxSide / baseH);
  const effectiveDpr = Math.min(desiredDpr, areaCapDpr, sideCapDpr);

  let backingWidth = Math.max(1, Math.min(maxSide, Math.round(baseW * effectiveDpr)));
  let backingHeight = Math.max(1, Math.min(maxSide, Math.round(baseH * effectiveDpr)));

  if (backingWidth * backingHeight > maxArea) {
    const shrink = Math.sqrt(maxArea / (backingWidth * backingHeight));
    backingWidth = Math.max(1, Math.min(maxSide, Math.floor(backingWidth * shrink)));
    backingHeight = Math.max(1, Math.min(maxSide, Math.floor(backingHeight * shrink)));
  }

  return {
    backingWidth,
    backingHeight,
    effectiveDpr,
    logicalWidth,
    logicalHeight,
  };
}

/**
 * Synchronizes physical backing bitmap size (`canvas.width × canvas.height`) with current
 * CSS bounds and clamped DPR (`<= 12MP`, `<= 4096` single side).
 */
export function syncCanvasBackingSize(
  canvas: HTMLCanvasElement,
  logicalWidth: number,
  logicalHeight: number,
  options?: {
    readonly maxDpr?: number | undefined;
    readonly maxAreaPixels?: number | undefined;
    readonly maxSidePixels?: number | undefined;
  },
): CanvasBackingSizeResult {
  const rect = canvas.getBoundingClientRect();
  const sizing = computeClampedCanvasBackingSize({
    cssWidth: rect.width,
    cssHeight: rect.height,
    logicalWidth,
    logicalHeight,
    maxDpr: options?.maxDpr,
    maxAreaPixels: options?.maxAreaPixels,
    maxSidePixels: options?.maxSidePixels,
  });
  if (canvas.width !== sizing.backingWidth) {
    canvas.width = sizing.backingWidth;
  }
  if (canvas.height !== sizing.backingHeight) {
    canvas.height = sizing.backingHeight;
  }
  return sizing;
}

/**
 * Projects a pointer event `(clientX, clientY)` strictly into logical coordinates
 * (`[0..logicalWidth] × [0..logicalHeight]`). NEVER multiplies by `devicePixelRatio` (`IR-08b`).
 */
export function sampleLogicalCanvasPoint(
  rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
  clientX: number,
  clientY: number,
  logicalWidth = INK_SURFACE_LOGICAL_WIDTH,
  logicalHeight = INK_SURFACE_LOGICAL_WIDTH,
  clampToBounds = true,
): { readonly x: number; readonly y: number } {
  const rawRatioX = rect.width > 0 ? (clientX - rect.left) / rect.width : 0;
  const rawRatioY = rect.height > 0 ? (clientY - rect.top) / rect.height : 0;
  const ratioX = clampToBounds ? Math.max(0, Math.min(1, rawRatioX)) : rawRatioX;
  const ratioY = clampToBounds ? Math.max(0, Math.min(1, rawRatioY)) : rawRatioY;
  return {
    x: ratioX * logicalWidth,
    y: ratioY * logicalHeight,
  };
}

/**
 * Extracts 240Hz Apple Pencil coalesced pointer events with automatic single-event fallback.
 */
export function extractCoalescedPointerSamples(
  nativeEvent: RawPointerSampleLike & {
    readonly getCoalescedEvents?: (() => readonly RawPointerSampleLike[]) | undefined;
  },
): readonly RawPointerSampleLike[] {
  if (typeof nativeEvent.getCoalescedEvents === 'function') {
    const batch = nativeEvent.getCoalescedEvents();
    if (Array.isArray(batch) && batch.length > 0) {
      return batch;
    }
  }
  return [nativeEvent];
}

export function extractPredictedPointerSamples(
  nativeEvent: RawPointerSampleLike & {
    readonly getPredictedEvents?: (() => readonly RawPointerSampleLike[]) | undefined;
  },
): readonly RawPointerSampleLike[] {
  if (typeof nativeEvent.getPredictedEvents === 'function') {
    const predicted = nativeEvent.getPredictedEvents();
    if (Array.isArray(predicted) && predicted.length > 0) {
      return predicted;
    }
  }
  return [];
}

export function captureCanvasPointerSafely(
  canvas: HTMLCanvasElement,
  pointerId: number,
): void {
  try {
    canvas.setPointerCapture(pointerId);
  } catch {
    // Synthetic test events or detached targets may throw InvalidPointerId
  }
}

export function releaseCanvasPointerSafely(
  canvas: HTMLCanvasElement,
  pointerId: number,
): void {
  try {
    if (canvas.hasPointerCapture?.(pointerId)) {
      canvas.releasePointerCapture(pointerId);
    }
  } catch {
    // Already-released or synthetic pointer events
  }
}

/**
 * Forces `canvas.width = 0; canvas.height = 0` to immediately reclaim iPad WebKit IOSurface / GPU texture VRAM.
 */
export function releaseCanvasGpuMemory(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

export interface UseInkCanvasSurfaceOptions {
  readonly canvasRef?: RefObject<HTMLCanvasElement | null> | undefined;
  readonly onRepaint: () => void;
  readonly adaptToTheme?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

/**
 * Unified `<canvas>` lifecycle hook (`IR-08b`):
 * - Observes CSS resize, DPR / window resize, and optional `data-theme` changes to trigger `onRepaint`
 * - Guarantees `canvas.width = 0; canvas.height = 0` GPU texture release on unmount or disable
 */
export function useInkCanvasSurface({
  canvasRef: externalRef,
  onRepaint,
  adaptToTheme = false,
  enabled = true,
}: UseInkCanvasSurfaceOptions): RefObject<HTMLCanvasElement | null> {
  const internalRef = useRef<HTMLCanvasElement | null>(null);
  const resolvedRef = externalRef ?? internalRef;
  const onRepaintRef = useRef(onRepaint);
  onRepaintRef.current = onRepaint;

  useLayoutEffect(() => {
    if (!enabled) return;
    const canvas = resolvedRef.current;
    if (!canvas) return;

    const repaint = () => {
      onRepaintRef.current();
    };

    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(repaint);
    resizeObserver?.observe(canvas);

    const onWindowResize = () => repaint();
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', onWindowResize);
    }

    const themeObserver =
      adaptToTheme && typeof MutationObserver !== 'undefined' && typeof document !== 'undefined'
        ? new MutationObserver(repaint)
        : null;
    themeObserver?.observe(document.documentElement, { attributeFilter: ['data-theme'] });

    return () => {
      resizeObserver?.disconnect();
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', onWindowResize);
      }
      themeObserver?.disconnect();
      releaseCanvasGpuMemory(canvas);
    };
  }, [adaptToTheme, enabled, resolvedRef]);

  useEffect(() => {
    const canvas = resolvedRef.current;
    return () => {
      releaseCanvasGpuMemory(canvas);
    };
  }, [resolvedRef]);

  return resolvedRef;
}
