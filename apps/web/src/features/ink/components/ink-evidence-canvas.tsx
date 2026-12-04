import { type PointerEvent, useEffect, useRef } from 'react';
import { drawCanvasStroke } from '@/features/ink/engine/canvas-stroke';

export type EvidencePoint = { x: number; y: number; p: number; t: number };
export interface EvidenceStroke {
  readonly tool: 'pen' | 'highlighter';
  readonly color: string;
  readonly weight: number;
  readonly points: readonly EvidencePoint[];
}

/** Canvas uses the document's coordinate domain, including an archived PNG's pixel dimensions. */
export function KernelEvidenceCanvas({
  width, height, strokes, label, className, onStroke, weight = 6, adaptToTheme = false,
}: {
  readonly width: number;
  readonly height: number;
  readonly strokes: readonly EvidenceStroke[];
  readonly label: string;
  readonly className: string;
  readonly onStroke?: ((stroke: EvidenceStroke) => void) | undefined;
  readonly weight?: number;
  readonly adaptToTheme?: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const gesture = useRef<{ pointer: number; startedAt: number; points: EvidencePoint[] } | null>(null);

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
      const color = dark && stroke.color.toLowerCase() === '#1d4ed8' ? '#93c5fd' : stroke.color;
      drawCanvasStroke(ctx, { points: stroke.points, width: stroke.weight, tool: stroke.tool, color });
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

  function point(e: PointerEvent<HTMLCanvasElement>, startedAt: number): EvidencePoint {
    const box = e.currentTarget.getBoundingClientRect();
    const clamp = (n: number) => Math.max(0, Math.min(1, n));
    return {
      x: width * clamp((e.clientX - box.left) / box.width),
      y: height * clamp((e.clientY - box.top) / box.height),
      p: e.pressure > 0 ? e.pressure : 0.5,
      t: Math.max(0, Math.round(e.timeStamp - startedAt)),
    };
  }

  const ink = (points: EvidencePoint[]): EvidenceStroke => ({ tool: 'pen', color: '#1d4ed8', weight, points });

  return (
    <canvas
      ref={ref}
      role="img"
      aria-label={label}
      className={className}
      width={width}
      height={Math.min(4096, height)}
      data-stroke-count={strokes.filter((stroke) => stroke.points.length > 0).length}
      style={{ pointerEvents: onStroke ? 'auto' : 'none', touchAction: onStroke ? 'none' : undefined }}
      onPointerDown={onStroke ? (e) => {
        if (!e.isPrimary || e.button !== 0 || gesture.current) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const points = [point(e, e.timeStamp)];
        gesture.current = { pointer: e.pointerId, startedAt: e.timeStamp, points };
        paint(ink(points));
      } : undefined}
      onPointerMove={onStroke ? (e) => {
        const live = gesture.current;
        if (!live || live.pointer !== e.pointerId || live.points.length >= 1999) return;
        live.points.push(point(e, live.startedAt));
        paint(ink(live.points));
      } : undefined}
      onPointerUp={onStroke ? (e) => {
        const live = gesture.current;
        if (!live || live.pointer !== e.pointerId) return;
        gesture.current = null;
        if (live.points.length > 1) live.points.push(point(e, live.startedAt));
        onStroke(ink(live.points));
      } : undefined}
      onPointerCancel={(e) => {
        if (gesture.current?.pointer !== e.pointerId) return;
        gesture.current = null;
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
