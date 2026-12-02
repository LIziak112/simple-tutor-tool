/**
 * Plane 3 Decoupled Handwriting Pad (`KernelInkPad`)
 *
 * Powered directly by `@ownclass/ink-kit` (`InkCanvasEngine`) with ZERO dependency on
 * legacy `apps/web/src/features/ink/*` (`atrament` / `excalidraw`).
 *
 * - Renders accepted & predicted active-stroke points frame-by-frame during drag BEFORE pointerup (PR #214).
 * - Emits confirmed `onDocChange` ONLY on confirmed stroke mutations (pointerup / eraser hit / undo / redo),
 *   keeping transient predicted points out of persisted drafts and frozen artifacts (PR #214 & PR #213).
 * - Rejects touch-scroll gestures (`allowTouchDraw: false`, `touch-pan-y`) while capturing pen & mouse.
 * - Preserves warm `#F1EFE9` `--paper-surface` across light, paper, and dark themes with zero transform/filter.
 */
import {
  type ActiveInkStrokeSnapshot,
  DEFAULT_INK_TOOLBAR,
  InkCanvasEngine,
  type InkKitStroke,
  type InkStrokePoint,
  type InkToolbarState,
  type PointerSample,
} from '@ownclass/ink-kit';
import { Eraser, Highlighter, PenLine, Redo2, Undo2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

export interface KernelInkDoc {
  readonly engine: 'ink-kit';
  readonly logicalWidth: 1000;
  readonly strokes: readonly InkKitStroke[];
}

export interface SerializedInkArtifactPayload {
  readonly engine: 'atrament';
  readonly logicalWidth: 1000;
  readonly strokes: readonly {
    readonly id: string;
    readonly tool: 'pen' | 'highlighter';
    readonly color: string;
    readonly weight: number;
    readonly points: readonly { readonly x: number; readonly y: number; readonly p: number; readonly t: number }[];
  }[];
  readonly deleted: readonly {
    readonly id: string;
    readonly tool: 'pen' | 'highlighter';
    readonly color: string;
    readonly weight: number;
    readonly points: readonly { readonly x: number; readonly y: number; readonly p: number; readonly t: number }[];
    readonly deletedAt: number;
    readonly deletedBy: 'eraser';
  }[];
}

export const INK_COLORS = [
  { hex: '#1C1B1A', label: '墨黑' },
  { hex: '#1D4ED8', label: '靛蓝' },
  { hex: '#B91C1C', label: '朱红' },
] as const;

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function encodeKernelInkDraftString(doc: KernelInkDoc): string {
  const visibleOrDeleted = doc.strokes.filter((s) => s.points.length > 0);
  if (visibleOrDeleted.every((s) => s.deleted === true) && visibleOrDeleted.length === 0) {
    return '';
  }
  return JSON.stringify({
    kind: 'ink_draft_v1',
    engine: 'ink-kit',
    logicalWidth: 1000,
    strokes: visibleOrDeleted,
  });
}

export function decodeKernelInkDraftString(raw: string | undefined | null): KernelInkDoc | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isPlainRecord(parsed) || !Array.isArray(parsed['strokes'])) return undefined;
    const strokes: InkKitStroke[] = [];
    for (const s of parsed['strokes']) {
      if (!isPlainRecord(s) || !Array.isArray(s['points'])) continue;
      const tool = s['tool'] === 'highlighter' ? 'highlighter' : 'pen';
      const color = typeof s['color'] === 'string' && s['color'].length > 0 ? s['color'] : '#1C1B1A';
      const width =
        typeof s['width'] === 'number' && Number.isFinite(s['width'])
          ? s['width']
          : typeof s['weight'] === 'number' && Number.isFinite(s['weight'])
            ? s['weight']
            : 2.5;
      const points: InkStrokePoint[] = [];
      for (const pt of s['points']) {
        if (!isPlainRecord(pt)) continue;
        const x = Number(pt['x']);
        const y = Number(pt['y']);
        const pressure = Number(pt['pressure'] ?? pt['p'] ?? 0.5);
        const timestampMs = Number(pt['timestampMs'] ?? pt['t'] ?? 0);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(pressure) && Number.isFinite(timestampMs)) {
          points.push({ x, y, pressure, timestampMs });
        }
      }
      if (points.length === 0) continue;
      strokes.push({
        strokeId: typeof s['strokeId'] === 'string' ? s['strokeId'] : typeof s['id'] === 'string' ? s['id'] : `stk_${strokes.length + 1}`,
        tool,
        color,
        width,
        points,
        ...(s['deleted'] === true ? { deleted: true } : {}),
        ...(typeof s['layoutRevision'] === 'number' ? { layoutRevision: s['layoutRevision'] } : {}),
      });
    }
    return {
      engine: 'ink-kit',
      logicalWidth: 1000,
      strokes,
    };
  } catch {
    return undefined;
  }
}

export function serializeKernelInkDoc(doc: KernelInkDoc): SerializedInkArtifactPayload | null {
  const active = doc.strokes.filter((s) => !s.deleted && s.points.length > 0);
  if (active.length === 0) return null;
  const mapStroke = (s: InkKitStroke) => ({
    id: s.strokeId,
    tool: s.tool,
    color: s.color,
    weight: s.width,
    points: s.points.map((pt) => ({ x: pt.x, y: pt.y, p: pt.pressure, t: pt.timestampMs })),
  });
  const deleted = doc.strokes
    .filter((s) => s.deleted && s.points.length > 0)
    .map((s) => ({
      ...mapStroke(s),
      deletedAt: s.points[s.points.length - 1]?.timestampMs ?? Date.now(),
      deletedBy: 'eraser' as const,
    }));
  return {
    engine: 'atrament',
    logicalWidth: 1000,
    strokes: active.map(mapStroke),
    deleted,
  };
}

export function drawInkStrokesOnCanvas(
  canvas: HTMLCanvasElement,
  strokes: readonly InkKitStroke[],
  activeStroke: ActiveInkStrokeSnapshot | null,
  logicalHeight = 400
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const scaleX = canvas.width / 1000;
  const scaleY = canvas.height / logicalHeight;

  const paintPath = (
    points: readonly InkStrokePoint[],
    color: string,
    width: number,
    tool: 'pen' | 'highlighter'
  ) => {
    if (points.length === 0) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = width * scaleX;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = tool === 'highlighter' ? 0.35 : 1;
    const first = points[0]!;
    if (points.length === 1) {
      ctx.beginPath();
      ctx.arc(first.x * scaleX, first.y * scaleY, Math.max(1, (width * scaleX) / 2), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }
    ctx.beginPath();
    ctx.moveTo(first.x * scaleX, first.y * scaleY);
    for (let i = 1; i < points.length; i++) {
      const pt = points[i]!;
      ctx.lineTo(pt.x * scaleX, pt.y * scaleY);
    }
    ctx.stroke();
    ctx.restore();
  };

  for (const s of strokes) {
    if (s.deleted || s.points.length === 0) continue;
    paintPath(s.points, s.color, s.width, s.tool);
  }

  if (activeStroke && activeStroke.points.length > 0) {
    const combined =
      activeStroke.transientPoints.length > 0
        ? [...activeStroke.points, ...activeStroke.transientPoints]
        : activeStroke.points;
    paintPath(combined, activeStroke.color, activeStroke.width, activeStroke.tool);
  }
}

export interface KernelInkPadProps {
  readonly inputEnabled: boolean;
  readonly initial?: KernelInkDoc | undefined;
  readonly label?: string | undefined;
  readonly headingText?: string | undefined;
  readonly statusBadge?: React.ReactNode | undefined;
  readonly logicalHeight?: number | undefined;
  readonly onDocChange?: ((doc: KernelInkDoc) => void) | undefined;
}

export function KernelInkPad({
  inputEnabled,
  initial,
  label = '手写作答画布',
  headingText = '手写演算与解答纸',
  statusBadge,
  logicalHeight = 400,
  onDocChange,
}: KernelInkPadProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<InkCanvasEngine>(
    new InkCanvasEngine({
      ...(initial?.strokes ? { initialStrokes: initial.strokes } : {}),
      allowTouchDraw: false,
    })
  );
  const lastSyncedSignatureRef = useRef<string>(
    initial ? encodeKernelInkDraftString(initial) : ''
  );
  const eraserDirtyInGestureRef = useRef(false);
  const [toolbar, setToolbar] = useState<InkToolbarState>(DEFAULT_INK_TOOLBAR);
  const [visibleStrokeCount, setVisibleStrokeCount] = useState<number>(
    () => engineRef.current.getVisibleStrokes().length
  );
  const [hasActiveStroke, setHasActiveStroke] = useState(false);

  const paintNow = useCallback(() => {
    const canvas = canvasRef.current;
    const engine = engineRef.current;
    const active = engine.getActiveStroke();
    setVisibleStrokeCount(engine.getVisibleStrokes().length);
    setHasActiveStroke(active !== null);
    if (!canvas) return;
    drawInkStrokesOnCanvas(canvas, engine.getVisibleStrokes(), active, logicalHeight);
  }, [logicalHeight]);

  useEffect(() => {
    paintNow();
  }, [paintNow]);

  // Synchronize external hydrated / conflict-resolved strokes into the engine without clobbering active gestures
  const incomingSig = initial ? encodeKernelInkDraftString(initial) : '';
  useEffect(() => {
    if (incomingSig === lastSyncedSignatureRef.current) return;
    if (engineRef.current.isDrawing()) return;
    lastSyncedSignatureRef.current = incomingSig;
    engineRef.current.replaceStrokes(initial?.strokes ?? []);
    paintNow();
  }, [incomingSig, initial, paintNow]);

  const emitConfirmedChange = () => {
    const strokes = engineRef.current.getStrokes();
    const doc: KernelInkDoc = {
      engine: 'ink-kit',
      logicalWidth: 1000,
      strokes,
    };
    lastSyncedSignatureRef.current = encodeKernelInkDraftString(doc);
    paintNow();
    onDocChange?.(doc);
  };

  const toPointSample = (
    rect: DOMRect,
    raw: {
      readonly pointerId: number;
      readonly pointerType: string;
      readonly clientX: number;
      readonly clientY: number;
      readonly pressure: number;
      readonly width?: number;
      readonly height?: number;
    }
  ): PointerSample => {
    const normX = rect.width > 0 ? ((raw.clientX - rect.left) / rect.width) * 1000 : 0;
    const normY = rect.height > 0 ? ((raw.clientY - rect.top) / rect.height) * logicalHeight : 0;
    const pointerType = raw.pointerType === 'pen' || raw.pointerType === 'touch' ? raw.pointerType : 'mouse';
    return {
      pointerId: raw.pointerId,
      pointerType,
      x: normX,
      y: normY,
      pressure: raw.pressure > 0 ? raw.pressure : 0.5,
      ...(raw.width !== undefined ? { contactWidth: raw.width } : {}),
      ...(raw.height !== undefined ? { contactHeight: raw.height } : {}),
      timestampMs: Date.now(),
    };
  };

  const selectTool = (activeTool: InkToolbarState['activeTool']) => {
    engineRef.current.setToolbar({ activeTool });
    setToolbar(engineRef.current.getToolbar());
  };

  const selectColor = (color: string) => {
    engineRef.current.setToolbar({ color, activeTool: toolbar.activeTool === 'eraser' ? 'pen' : toolbar.activeTool });
    setToolbar(engineRef.current.getToolbar());
  };

  return (
    <div
      className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/55 p-3"
      aria-label={label}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-muted-foreground">{headingText}</span>
          {statusBadge}
          <div className="flex items-center gap-1" role="group" aria-label="墨水颜色">
            {INK_COLORS.map((swatch) => {
              const active = toolbar.color.toLowerCase() === swatch.hex.toLowerCase() && toolbar.activeTool !== 'eraser';
              return (
                <button
                  key={swatch.hex}
                  type="button"
                  disabled={!inputEnabled}
                  aria-label={swatch.label}
                  aria-pressed={active}
                  onClick={() => selectColor(swatch.hex)}
                  className={`flex size-7 items-center justify-center rounded-md border transition-colors ${
                    active ? 'border-foreground bg-card shadow-2xs' : 'border-transparent hover:bg-card/70'
                  } disabled:opacity-50`}
                >
                  <span
                    aria-hidden="true"
                    className="size-3.5 rounded-full border border-black/20 ring-1 ring-white/30"
                    style={{ backgroundColor: swatch.hex }}
                  />
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-1" role="group" aria-label="画笔工具">
            {(['pen', 'highlighter', 'eraser'] as const).map((tool) => (
              <button
                key={tool}
                type="button"
                disabled={!inputEnabled}
                aria-pressed={toolbar.activeTool === tool}
                onClick={() => selectTool(tool)}
                className={`inline-flex min-h-8 max-md:min-h-10 items-center gap-1.5 rounded-lg border px-2.5 py-1 font-medium transition-colors ${
                  toolbar.activeTool === tool
                    ? 'border-primary bg-primary text-primary-foreground shadow-2xs'
                    : 'border-[var(--border-control)] bg-card text-foreground hover:bg-[var(--surface-hover)]'
                } disabled:opacity-50`}
              >
                {tool === 'pen' ? (
                  <PenLine aria-hidden className="size-3.5 shrink-0" />
                ) : tool === 'highlighter' ? (
                  <Highlighter aria-hidden className="size-3.5 shrink-0" />
                ) : (
                  <Eraser aria-hidden className="size-3.5 shrink-0" />
                )}
                <span>{tool === 'pen' ? '钢笔' : tool === 'highlighter' ? '荧光笔' : '橡皮擦'}</span>
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={!inputEnabled}
              onClick={() => {
                if (engineRef.current.undo()) {
                  emitConfirmedChange();
                } else {
                  paintNow();
                }
              }}
              className="inline-flex min-h-8 max-md:min-h-10 items-center gap-1 rounded-lg border border-[var(--border-control)] bg-card px-2.5 py-1 text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50"
            >
              <Undo2 aria-hidden className="size-3.5 shrink-0" />
              <span>撤销</span>
            </button>
            <button
              type="button"
              disabled={!inputEnabled}
              onClick={() => {
                if (engineRef.current.redo()) {
                  emitConfirmedChange();
                }
              }}
              className="inline-flex min-h-8 max-md:min-h-10 items-center gap-1 rounded-lg border border-[var(--border-control)] bg-card px-2.5 py-1 text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50"
            >
              <Redo2 aria-hidden className="size-3.5 shrink-0" />
              <span>重做</span>
            </button>
          </div>
        </div>
      </div>

      <canvas
        ref={canvasRef}
        width={1000}
        height={logicalHeight}
        data-stroke-count={visibleStrokeCount}
        data-active-stroke={hasActiveStroke ? 'true' : 'false'}
        onPointerDown={(e) => {
          if (!inputEnabled) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const sample = toPointSample(rect, e);
          const down = engineRef.current.onPointerDown(sample);
          if (!down.accepted) return;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // Synthetic or detached pointer events may omit capture support
          }
          eraserDirtyInGestureRef.current = Boolean(down.erasedIds && down.erasedIds.length > 0);
          paintNow();
        }}
        onPointerMove={(e) => {
          if (!inputEnabled) return;
          if (e.buttons === 0 && e.pointerType === 'mouse') return;
          const rect = e.currentTarget.getBoundingClientRect();
          const sample = toPointSample(rect, e);
          const nativeEvt = e.nativeEvent as PointerEvent & {
            getPredictedEvents?: () => PointerEvent[];
          };
          const rawPredicted =
            typeof nativeEvt.getPredictedEvents === 'function' ? nativeEvt.getPredictedEvents() : [];
          const predicted = rawPredicted.map((pe) => toPointSample(rect, pe));
          const moved = engineRef.current.onPointerMove(sample, predicted);
          if (!moved.accepted) return;
          if (moved.erasedIds && moved.erasedIds.length > 0) {
            eraserDirtyInGestureRef.current = true;
          }
          paintNow();
        }}
        onPointerUp={(e) => {
          if (!inputEnabled) return;
          const finalized = engineRef.current.onPointerUp(e.pointerId);
          const erased = eraserDirtyInGestureRef.current;
          eraserDirtyInGestureRef.current = false;
          if (finalized || erased) {
            emitConfirmedChange();
          } else {
            paintNow();
          }
        }}
        onPointerCancel={(e) => {
          if (!inputEnabled) return;
          eraserDirtyInGestureRef.current = false;
          engineRef.current.onPointerCancel(e.pointerId);
          paintNow();
        }}
        style={{
          backgroundImage: 'radial-gradient(rgba(28, 27, 26, 0.085) 1px, transparent 1px)',
          backgroundSize: '18px 18px',
        }}
        className="h-60 w-full touch-pan-y rounded-lg border border-[var(--border-control)] bg-[var(--paper-surface,#F1EFE9)]"
      />
    </div>
  );
}
