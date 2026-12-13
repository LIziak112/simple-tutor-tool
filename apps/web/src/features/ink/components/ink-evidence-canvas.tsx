import { type PointerEvent, useCallback, useEffect, useRef } from 'react';
import { attachStylusTouchScrollGuard } from '@/features/ink/annotation-brush-preset-store';
import { drawCanvasStroke } from '@/features/ink/engine/canvas-stroke';
import {
  captureCanvasPointerSafely,
  extractCoalescedPointerSamples,
  releaseCanvasPointerSafely,
  sampleLogicalCanvasPoint,
  syncCanvasBackingSize,
  useInkCanvasSurface,
} from '@/features/ink/engine/use-ink-canvas-surface';

export type EvidencePoint = { x: number; y: number; p: number; t: number };
export interface EvidenceStroke {
  readonly tool: 'pen' | 'highlighter';
  readonly color: string;
  readonly weight: number;
  readonly points: readonly EvidencePoint[];
}

const MAX_TOUCH_PALM_CONTACT_PX = 28;

function resolveDarkStrokeColor(strokeColor: string, dark: boolean): string {
  if (!dark) return strokeColor;
  const normalized = strokeColor.toLowerCase();
  if (normalized === '#1d4ed8') return '#93c5fd';
  if (normalized === '#1f2328' || normalized === '#1c1b1a') return '#e5e7eb';
  if (normalized === '#dc2626' || normalized === '#b91c1c') return '#fca5a5';
  return strokeColor;
}

/** Canvas uses the document's logical coordinate domain while dynamically scaling physical DPR (`<= 12MP`, `<= 4096`). */
export function KernelEvidenceCanvas({
  width,
  height,
  strokes,
  label,
  className,
  onStroke,
  weight = 6,
  color = '#1d4ed8',
  tool = 'pen',
  eraserMode = false,
  isErasedByPath,
  allowTouchDraw = false,
  adaptToTheme = false,
}: {
  readonly width: number;
  readonly height: number;
  readonly strokes: readonly EvidenceStroke[];
  readonly label: string;
  readonly className: string;
  readonly onStroke?: ((stroke: EvidenceStroke) => void) | undefined;
  readonly weight?: number;
  readonly color?: string;
  readonly tool?: 'pen' | 'highlighter';
  readonly eraserMode?: boolean;
  readonly isErasedByPath?: ((stroke: EvidenceStroke, eraserPoints: readonly EvidencePoint[]) => boolean) | undefined;
  readonly allowTouchDraw?: boolean;
  readonly adaptToTheme?: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const gesture = useRef<{ pointer: number; startedAt: number; points: EvidencePoint[] } | null>(null);
  const seenPenRef = useRef(false);
  const onStrokeRef = useRef(onStroke);
  onStrokeRef.current = onStroke;
  const latestToolStateRef = useRef({ tool, color, weight, eraserMode });
  latestToolStateRef.current = { tool, color, weight, eraserMode };

  const paint = useCallback(
    (live?: EvidenceStroke, activeEraserPoints?: readonly EvidencePoint[]) => {
      const canvas = ref.current;
      if (!canvas) return;
      const safeLogicalW = Math.max(1, width);
      const safeLogicalH = Math.max(1, height);
      syncCanvasBackingSize(canvas, safeLogicalW, safeLogicalH);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(canvas.width / safeLogicalW, 0, 0, canvas.height / safeLogicalH, 0, 0);
      ctx.clearRect(0, 0, safeLogicalW, safeLogicalH);
      const dark = adaptToTheme && document.documentElement.dataset['theme'] === 'dark';
      const visibleStrokes =
        activeEraserPoints && activeEraserPoints.length > 0 && isErasedByPath
          ? strokes.filter((s) => !isErasedByPath(s, activeEraserPoints))
          : strokes;
      const toRender = live ? [...visibleStrokes, live] : visibleStrokes;
      for (const stroke of toRender) {
        drawCanvasStroke(ctx, {
          points: stroke.points,
          width: stroke.weight,
          tool: stroke.tool,
          color: resolveDarkStrokeColor(stroke.color, dark),
        });
      }
    },
    [adaptToTheme, height, isErasedByPath, strokes, width],
  );

  const paintRef = useRef(paint);
  paintRef.current = paint;

  const repaintCurrent = useCallback(() => {
    const live = gesture.current;
    if (!live) {
      paint();
      return;
    }
    if (eraserMode) {
      paint(undefined, live.points);
    } else {
      paint({ tool, color, weight, points: live.points });
    }
  }, [color, eraserMode, paint, tool, weight]);

  useInkCanvasSurface({
    canvasRef: ref,
    onRepaint: repaintCurrent,
    adaptToTheme,
  });

  const finalizeInterruptedGesture = useCallback(
    (pointerId?: number, targetCanvas?: HTMLCanvasElement | null) => {
      const live = gesture.current;
      if (!live) return;
      if (pointerId !== undefined && live.pointer !== pointerId) return;
      gesture.current = null;
      const surface = targetCanvas ?? ref.current;
      if (surface) {
        releaseCanvasPointerSafely(surface, live.pointer);
      }
      const { tool: curTool, color: curColor, weight: curWeight, eraserMode: curEraser } =
        latestToolStateRef.current;
      const commitFn = onStrokeRef.current;
      if (!curEraser && commitFn && live.points.length >= 2) {
        commitFn({
          tool: curTool,
          color: curColor,
          weight: curWeight,
          points: [...live.points],
        });
      }
      paintRef.current();
    },
    [],
  );

  const interactive = Boolean(onStroke);

  useEffect(() => {
    if (!interactive) return;
    const canvas = ref.current;
    const detachStylusGuard = canvas ? attachStylusTouchScrollGuard(canvas) : undefined;
    const onWindowBlur = () => {
      finalizeInterruptedGesture();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('blur', onWindowBlur);
    }
    return () => {
      detachStylusGuard?.();
      if (typeof window !== 'undefined') {
        window.removeEventListener('blur', onWindowBlur);
      }
    };
  }, [finalizeInterruptedGesture, interactive]);

  useEffect(() => {
    if (!onStroke) gesture.current = null;
    repaintCurrent();
  }, [onStroke, repaintCurrent]);

  function sampleCoords(
    box: DOMRect,
    clientX: number,
    clientY: number,
    pressure: number,
    timeStamp: number,
    startedAt: number,
  ): EvidencePoint {
    const logical = sampleLogicalCanvasPoint(box, clientX, clientY, width, height, true);
    return {
      x: logical.x,
      y: logical.y,
      p: pressure > 0 ? pressure : 0.5,
      t: Math.max(0, Math.round(timeStamp - startedAt)),
    };
  }

  function point(e: PointerEvent<HTMLCanvasElement>, startedAt: number): EvidencePoint {
    return sampleCoords(
      e.currentTarget.getBoundingClientRect(),
      e.clientX,
      e.clientY,
      e.pressure,
      e.timeStamp,
      startedAt,
    );
  }

  const ink = (points: EvidencePoint[]): EvidenceStroke => ({ tool, color, weight, points });

  return (
    <canvas
      ref={ref}
      role="img"
      aria-label={label}
      className={className}
      width={width}
      height={Math.min(4096, height)}
      data-stroke-count={strokes.filter((stroke) => stroke.points.length > 0).length}
      style={{
        pointerEvents: onStroke ? 'auto' : 'none',
        touchAction: onStroke ? (allowTouchDraw ? 'none' : 'pan-y') : undefined,
      }}
      onPointerDown={onStroke ? (e) => {
        if (!e.isPrimary || e.button !== 0) return;
        if (gesture.current) {
          finalizeInterruptedGesture(gesture.current.pointer, e.currentTarget);
        }
        if (e.pointerType === 'pen') {
          seenPenRef.current = true;
        } else if (e.pointerType === 'touch') {
          if (
            !allowTouchDraw ||
            seenPenRef.current ||
            Math.max(e.width ?? 0, e.height ?? 0) > MAX_TOUCH_PALM_CONTACT_PX
          ) {
            return;
          }
        }
        captureCanvasPointerSafely(e.currentTarget, e.pointerId);
        const points = [point(e, e.timeStamp)];
        gesture.current = { pointer: e.pointerId, startedAt: e.timeStamp, points };
        if (eraserMode) {
          paint(undefined, points);
        } else {
          paint(ink(points));
        }
      } : undefined}
      onPointerMove={onStroke ? (e) => {
        const live = gesture.current;
        if (!live || live.pointer !== e.pointerId || live.points.length >= 1999) return;
        const box = e.currentTarget.getBoundingClientRect();
        const samples = extractCoalescedPointerSamples(e.nativeEvent);
        for (const ce of samples) {
          if (live.points.length >= 1999) break;
          live.points.push(
            sampleCoords(
              box,
              ce.clientX,
              ce.clientY,
              ce.pressure ?? e.pressure,
              ce.timeStamp ?? e.timeStamp,
              live.startedAt,
            ),
          );
        }
        if (eraserMode) {
          paint(undefined, live.points);
        } else {
          paint(ink(live.points));
        }
      } : undefined}
      onPointerUp={onStroke ? (e) => {
        const live = gesture.current;
        if (!live || live.pointer !== e.pointerId) return;
        gesture.current = null;
        releaseCanvasPointerSafely(e.currentTarget, e.pointerId);
        if (live.points.length > 1) live.points.push(point(e, live.startedAt));
        onStroke(ink(live.points));
      } : undefined}
      onPointerCancel={(e) => {
        finalizeInterruptedGesture(e.pointerId, e.currentTarget);
      }}
      onLostPointerCapture={(e) => {
        finalizeInterruptedGesture(e.pointerId, e.currentTarget);
      }}
    />
  );
}
