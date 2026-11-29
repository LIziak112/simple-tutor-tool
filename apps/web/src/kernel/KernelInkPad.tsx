/**
 * Plane 3 Decoupled Handwriting Pad (`KernelInkPad`)
 *
 * Powered directly by `@ownclass/ink-kit` (`InkCanvasEngine`) with ZERO dependency on
 * legacy `apps/web/src/features/ink/*` (`atrament` / `excalidraw`).
 *
 * - Supports pointer capture, palm rejection, pen/highlighter/eraser tombstone mode, undo/redo.
 * - Serializes cleanly to `ownclass.ink@1.0.0` (`InkDocPayload`) for Plane 1 `freezeArtifact`.
 */
import { Eraser, Highlighter, PenLine, Redo2, Undo2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_INK_TOOLBAR,
  InkCanvasEngine,
  type InkKitStroke,
  type InkToolbarState,
} from '@ownclass/ink-kit';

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

export interface KernelInkPadProps {
  readonly inputEnabled: boolean;
  readonly initial?: KernelInkDoc | undefined;
  readonly label?: string | undefined;
  readonly onDocChange?: ((doc: KernelInkDoc) => void) | undefined;
}

export function KernelInkPad({ inputEnabled, initial, label = '手写作答画布', onDocChange }: KernelInkPadProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<InkCanvasEngine>(
    new InkCanvasEngine({
      ...(initial?.strokes ? { initialStrokes: initial.strokes } : {}),
    })
  );
  const [toolbar, setToolbar] = useState<InkToolbarState>(DEFAULT_INK_TOOLBAR);
  const [tick, setTick] = useState(0);

  const emitAndRedraw = () => {
    const strokes = engineRef.current.getStrokes();
    onDocChange?.({
      engine: 'ink-kit',
      logicalWidth: 1000,
      strokes,
    });
    setTick((n) => n + 1);
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const scaleX = canvas.width / 1000;
    const scaleY = canvas.height / 400;

    for (const s of engineRef.current.getStrokes()) {
      if (s.deleted || s.points.length === 0) continue;
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width * scaleX;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.globalAlpha = s.tool === 'highlighter' ? 0.35 : 1;
      ctx.beginPath();
      const first = s.points[0]!;
      ctx.moveTo(first.x * scaleX, first.y * scaleY);
      for (let i = 1; i < s.points.length; i++) {
        const pt = s.points[i]!;
        ctx.lineTo(pt.x * scaleX, pt.y * scaleY);
      }
      ctx.stroke();
      ctx.restore();
    }
  }, [tick]);

  const toSample = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const normX = rect.width > 0 ? ((e.clientX - rect.left) / rect.width) * 1000 : 0;
    const normY = rect.height > 0 ? ((e.clientY - rect.top) / rect.height) * 400 : 0;
    const pointerType = e.pointerType === 'pen' || e.pointerType === 'touch' ? e.pointerType : 'mouse';
    return {
      pointerId: e.pointerId,
      pointerType,
      x: normX,
      y: normY,
      pressure: e.pressure > 0 ? e.pressure : 0.5,
      contactWidth: e.width,
      contactHeight: e.height,
      timestampMs: Date.now(),
    } as const;
  };

  const selectTool = (activeTool: InkToolbarState['activeTool']) => {
    engineRef.current.setToolbar({ activeTool });
    setToolbar(engineRef.current.getToolbar());
  };

  return (
    <div className="space-y-2" aria-label={label}>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-1.5" role="group" aria-label="画笔工具">
          {(['pen', 'highlighter', 'eraser'] as const).map((tool) => (
            <button
              key={tool}
              type="button"
              disabled={!inputEnabled}
              aria-pressed={toolbar.activeTool === tool}
              onClick={() => selectTool(tool)}
              className={`inline-flex min-h-9 items-center gap-1.5 rounded-md border px-2.5 py-1 ${
                toolbar.activeTool === tool ? 'border-primary bg-primary text-primary-foreground' : 'bg-background'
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
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!inputEnabled}
            onClick={() => {
              engineRef.current.undo();
              emitAndRedraw();
            }}
            className="inline-flex min-h-9 items-center gap-1 rounded-md border px-2.5 py-1 disabled:opacity-50"
          >
            <Undo2 aria-hidden className="size-3.5 shrink-0" />
            <span>撤销</span>
          </button>
          <button
            type="button"
            disabled={!inputEnabled}
            onClick={() => {
              engineRef.current.redo();
              emitAndRedraw();
            }}
            className="inline-flex min-h-9 items-center gap-1 rounded-md border px-2.5 py-1 disabled:opacity-50"
          >
            <Redo2 aria-hidden className="size-3.5 shrink-0" />
            <span>重做</span>
          </button>
        </div>
      </div>

      <canvas
        ref={canvasRef}
        width={1000}
        height={400}
        onPointerDown={(e) => {
          if (!inputEnabled) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          engineRef.current.onPointerDown(toSample(e));
          emitAndRedraw();
        }}
        onPointerMove={(e) => {
          if (!inputEnabled) return;
          if (e.buttons === 0 && e.pointerType === 'mouse') return;
          engineRef.current.onPointerMove(toSample(e));
          emitAndRedraw();
        }}
        onPointerUp={(e) => {
          if (!inputEnabled) return;
          engineRef.current.onPointerUp(e.pointerId);
          emitAndRedraw();
        }}
        onPointerCancel={(e) => {
          if (!inputEnabled) return;
          engineRef.current.onPointerCancel(e.pointerId);
          emitAndRedraw();
        }}
        className="h-56 w-full touch-none rounded-lg border border-border/80 bg-[var(--paper-surface,#ffffff)]"
      />
    </div>
  );
}
