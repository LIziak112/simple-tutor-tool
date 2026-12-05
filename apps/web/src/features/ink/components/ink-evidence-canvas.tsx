import { type PointerEvent, useEffect, useRef } from 'react';
import { drawCanvasStroke } from '@/features/ink/engine/canvas-stroke';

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

/** Canvas uses the document's coordinate domain, including an archived PNG's pixel dimensions. */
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
  readonly allowTouchDraw?: boolean;
  readonly adaptToTheme?: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const gesture = useRef<{ pointer: number; startedAt: number; points: EvidencePoint[] } | null>(null);
  const seenPenRef = useRef(false);

  function paint(live?: EvidenceStroke) {
    const canvas = ref.current;
    if (!canvas) return;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== Math.min(4096, height)) canvas.height = Math.min(4096, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const dark = adaptToTheme && document.documentElement.dataset['theme'] === 'dark';
    for (const stroke of live ? [...strokes, live] : strokes) {
      drawCanvasStroke(ctx, {
        points: stroke.points,
        width: stroke.weight,
        tool: stroke.tool,
        color: resolveDarkStrokeColor(stroke.color, dark),
      });
    }
  }

  useEffect(() => {
    if (!onStroke) gesture.current = null;
    paint();
    if (!adaptToTheme) return;
    const theme = new MutationObserver(() => paint());
    theme.observe(document.documentElement, { attributeFilter: ['data-theme'] });
    return () => theme.disconnect();
  });
  useEffect(() => {
    const canvas = ref.current;
    return () => {
      if (canvas) canvas.width = canvas.height = 0;
    };
  }, []);

  function sampleCoords(
    box: DOMRect,
    clientX: number,
    clientY: number,
    pressure: number,
    timeStamp: number,
    startedAt: number,
  ): EvidencePoint {
    const clamp = (n: number) => Math.max(0, Math.min(1, n));
    return {
      x: width * (box.width > 0 ? clamp((clientX - box.left) / box.width) : 0),
      y: height * (box.height > 0 ? clamp((clientY - box.top) / box.height) : 0),
      p: pressure > 0 ? pressure : 0.5,
      t: Math.max(0, Math.round(timeStamp - startedAt)),
    };
  }

  function point(e: PointerEvent<HTMLCanvasElement>, startedAt: number): EvidencePoint {
    return sampleCoords(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY, e.pressure, e.timeStamp, startedAt);
  }

  function safeReleaseCapture(target: HTMLCanvasElement, pointerId: number) {
    try {
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
    } catch {
      // Synthetic or already-released pointer events may omit capture state
    }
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
        if (!e.isPrimary || e.button !== 0 || gesture.current) return;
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
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Synthetic or detached pointer events may omit capture support
        }
        const points = [point(e, e.timeStamp)];
        gesture.current = { pointer: e.pointerId, startedAt: e.timeStamp, points };
        paint(ink(points));
      } : undefined}
      onPointerMove={onStroke ? (e) => {
        const live = gesture.current;
        if (!live || live.pointer !== e.pointerId || live.points.length >= 1999) return;
        const box = e.currentTarget.getBoundingClientRect();
        const nativeEvt = e.nativeEvent as globalThis.PointerEvent & {
          getCoalescedEvents?: () => globalThis.PointerEvent[];
        };
        const coalesced =
          typeof nativeEvt.getCoalescedEvents === 'function' ? nativeEvt.getCoalescedEvents() : [];
        if (coalesced.length > 0) {
          for (const ce of coalesced) {
            if (live.points.length >= 1999) break;
            live.points.push(sampleCoords(box, ce.clientX, ce.clientY, ce.pressure, ce.timeStamp, live.startedAt));
          }
        } else {
          live.points.push(sampleCoords(box, e.clientX, e.clientY, e.pressure, e.timeStamp, live.startedAt));
        }
        paint(ink(live.points));
      } : undefined}
      onPointerUp={onStroke ? (e) => {
        const live = gesture.current;
        if (!live || live.pointer !== e.pointerId) return;
        gesture.current = null;
        safeReleaseCapture(e.currentTarget, e.pointerId);
        if (live.points.length > 1) live.points.push(point(e, live.startedAt));
        onStroke(ink(live.points));
      } : undefined}
      onPointerCancel={(e) => {
        if (gesture.current?.pointer !== e.pointerId) return;
        gesture.current = null;
        safeReleaseCapture(e.currentTarget, e.pointerId);
        paint();
      }}
      onLostPointerCapture={(e) => {
        if (gesture.current?.pointer !== e.pointerId) return;
        gesture.current = null;
        paint();
      }}
    />
  );
}
