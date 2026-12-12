/**
 * Decoupled Handwriting Pad (`KernelInkPad`)
 *
 * Powered by `@ownclass/ink-kit` (`InkCanvasEngine`) + `useInkCanvasSurface` (`IR-08b`):
 * - Decouples `logicalWidth = 1000` pointer sampling from dynamically clamped physical DPR (`<= 12MP`, `<= 4096`).
 * - Samples 240Hz `getCoalescedEvents?.()` frames with transient predicted wet points excluded from archived strokes.
 * - Zeroes `canvas.width = canvas.height = 0` on unmount to immediately release iPad WebKit GPU texture memory.
 * - Preserves warm `#F1EFE9` `--paper-surface` across light, paper, and dark themes with zero transform/filter.
 */
import {
  DEFAULT_INK_TOOLBAR,
  InkCanvasEngine,
  type InkToolbarState,
  type PointerSample,
} from '@ownclass/ink-kit';
import { Eraser, Highlighter, PenLine, Redo2, Undo2 } from 'lucide-react';
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { KernelInkDoc, NoteBackground } from '@tutor/contract';
import { createDryCanvasCache, type DryCanvasCache } from '@/features/ink/engine/canvas-stroke';
import { blockHostViewportScheduler } from './block-host-scheduler.js';
import {
  captureCanvasPointerSafely,
  extractCoalescedPointerSamples,
  extractPredictedPointerSamples,
  INK_SURFACE_LOGICAL_WIDTH,
  type RawPointerSampleLike,
  releaseCanvasPointerSafely,
  sampleLogicalCanvasPoint,
  syncCanvasBackingSize,
  useInkCanvasSurface,
} from '@/features/ink/engine/use-ink-canvas-surface';
import { useKernelInkPreferences } from './use-kernel-ink-preferences.js';

export { drawInkStrokesOnCanvas } from '@/features/ink/engine/canvas-stroke';
export { serializeKernelInkDoc, type KernelInkDoc } from '@tutor/contract';

const INK_COLORS = [
  { hex: '#1C1B1A', label: '墨黑' },
  { hex: '#1D4ED8', label: '靛蓝' },
  { hex: '#B91C1C', label: '朱红' },
] as const;

const encodedInkDraftCache = new WeakMap<KernelInkDoc, string>();

export function encodeKernelInkDraftString(doc: KernelInkDoc): string {
  const cached = encodedInkDraftCache.get(doc);
  if (cached !== undefined) return cached;
  const visibleOrDeleted = doc.strokes
    .filter((s) => s.points.length > 0)
    .map(({ deleted, layoutRevision, ...stroke }) => ({
      ...stroke,
      ...(deleted === undefined ? {} : { deleted }),
      ...(layoutRevision === undefined ? {} : { layoutRevision }),
    }));
  const encoded =
    visibleOrDeleted.length === 0
      ? ''
      : JSON.stringify({
          kind: 'ink_draft_v1',
          engine: 'ink-kit',
          logicalWidth: 1000,
          strokes: visibleOrDeleted,
        });
  encodedInkDraftCache.set(doc, encoded);
  return encoded;
}

export interface KernelInkPadController {
  setToolbar(patch: Partial<InkToolbarState>): void;
  undo(): void;
  redo(): void;
  clear(): void;
  canUndo(): boolean;
  canRedo(): boolean;
}

export interface KernelInkPadProps {
  readonly inputEnabled: boolean;
  readonly initial?: KernelInkDoc | undefined;
  readonly label?: string | undefined;
  readonly canvasAriaLabel?: string | undefined;
  readonly headingText?: string | undefined;
  readonly statusBadge?: React.ReactNode | undefined;
  readonly logicalHeight?: number | undefined;
  readonly defaultColorHex?: string | undefined;
  readonly defaultPenWidth?: number | undefined;
  readonly allowTouchDraw?: boolean | undefined;
  readonly showToolbar?: boolean | undefined;
  readonly paperBackground?: NoteBackground | undefined;
  readonly autoAspectHeight?: boolean | undefined;
  readonly controllerRef?: React.RefObject<KernelInkPadController | null> | undefined;
  readonly onHistoryChange?: ((state: { readonly canUndo: boolean; readonly canRedo: boolean }) => void) | undefined;
  readonly onDocChange?: ((doc: KernelInkDoc) => void) | undefined;
}

function resolvePaperBackgroundStyle(
  paperBackground: NoteBackground | undefined,
  logicalHeight: number,
  autoAspectHeight: boolean,
): CSSProperties {
  const base: CSSProperties = autoAspectHeight ? { aspectRatio: `1000 / ${Math.max(200, logicalHeight)}` } : {};
  if (paperBackground === 'white') {
    return base;
  }
  if (paperBackground === 'line') {
    return {
      ...base,
      backgroundImage: 'linear-gradient(to bottom, rgba(28, 27, 26, 0.11) 1px, transparent 1px)',
      backgroundSize: '100% 32px',
    };
  }
  if (paperBackground === 'grid') {
    return {
      ...base,
      backgroundImage:
        'linear-gradient(to bottom, rgba(28, 27, 26, 0.085) 1px, transparent 1px), linear-gradient(to right, rgba(28, 27, 26, 0.085) 1px, transparent 1px)',
      backgroundSize: '24px 24px',
    };
  }
  return {
    ...base,
    backgroundImage: 'radial-gradient(rgba(28, 27, 26, 0.085) 1px, transparent 1px)',
    backgroundSize: '18px 18px',
  };
}

export function KernelInkPad({
  inputEnabled,
  initial,
  label = '手写作答画布',
  canvasAriaLabel,
  headingText = '手写演算与解答纸',
  statusBadge,
  logicalHeight = 400,
  defaultColorHex,
  defaultPenWidth,
  allowTouchDraw,
  showToolbar = true,
  paperBackground,
  autoAspectHeight = false,
  controllerRef,
  onHistoryChange,
  onDocChange,
}: KernelInkPadProps) {
  const inkPrefs = useKernelInkPreferences();
  const effectiveAllowTouch = allowTouchDraw ?? inkPrefs.allowTouchDraw;
  const effectiveColor = defaultColorHex ?? inkPrefs.inkPad.color;
  const effectivePenWidth = defaultPenWidth ?? inkPrefs.inkPad.width;
  const effectiveProfileKey = `${inkPrefs.profileKey}|${defaultColorHex ?? ''}|${defaultPenWidth ?? ''}`;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const userCustomizedToolbarRef = useRef(false);
  const appliedProfileKeyRef = useRef<string | null>(null);
  const onHistoryChangeRef = useRef(onHistoryChange);
  onHistoryChangeRef.current = onHistoryChange;
  const onDocChangeRef = useRef(onDocChange);
  onDocChangeRef.current = onDocChange;

  const engineRef = useRef<InkCanvasEngine | null>(null);
  if (engineRef.current === null) {
    engineRef.current = new InkCanvasEngine({
      ...(initial?.strokes ? { initialStrokes: initial.strokes } : {}),
      toolbar: { ...DEFAULT_INK_TOOLBAR, color: effectiveColor, width: effectivePenWidth },
      allowTouchDraw: effectiveAllowTouch,
      deferEraseUntilPointerUp: true,
    });
  }
  const engine = engineRef.current;

  const lastSyncedSignatureRef = useRef<string>(
    initial ? encodeKernelInkDraftString(initial) : ''
  );
  const [toolbar, setToolbar] = useState<InkToolbarState>(() => engine.getToolbar());
  const [visibleStrokeCount, setVisibleStrokeCount] = useState<number>(
    () => engine.getVisibleStrokes().length
  );
  const [hasActiveStroke, setHasActiveStroke] = useState(false);

  const notifyHistory = useCallback(() => {
    onHistoryChangeRef.current?.({
      canUndo: engine.canUndo(),
      canRedo: engine.canRedo(),
    });
  }, [engine]);

  useLayoutEffect(() => {
    engine.setAllowTouchDraw(effectiveAllowTouch);
  }, [effectiveAllowTouch, engine]);

  useLayoutEffect(() => {
    if (appliedProfileKeyRef.current === null) {
      appliedProfileKeyRef.current = effectiveProfileKey;
      return;
    }
    if (appliedProfileKeyRef.current === effectiveProfileKey) return;
    appliedProfileKeyRef.current = effectiveProfileKey;
    if (userCustomizedToolbarRef.current) return;
    const cur = engine.getToolbar();
    engine.setToolbar({
      color: effectiveColor,
      ...(cur.activeTool === 'highlighter' ? {} : { width: effectivePenWidth }),
    });
    setToolbar(engine.getToolbar());
  }, [effectiveColor, effectivePenWidth, effectiveProfileKey, engine]);

  const dryCacheRef = useRef<DryCanvasCache | null>(null);
  if (!dryCacheRef.current) {
    dryCacheRef.current = createDryCanvasCache();
  }
  const rafIdRef = useRef<number | null>(null);
  const gestureRectRef = useRef<DOMRect | null>(null);

  const paintCanvas = useCallback(
    (syncDomAttributes: boolean) => {
      const canvas = canvasRef.current;
      const active = engine.getActiveStroke();
      const visible = engine.getVisibleStrokes();
      if (syncDomAttributes) {
        setVisibleStrokeCount(visible.length);
        setHasActiveStroke(active !== null);
      }
      if (!canvas) return;
      syncCanvasBackingSize(canvas, INK_SURFACE_LOGICAL_WIDTH, logicalHeight);
      dryCacheRef.current?.draw(canvas, visible, active, logicalHeight);
    },
    [engine, logicalHeight],
  );

  const cancelScheduledPaint = useCallback(() => {
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const paintNow = useCallback(() => {
    cancelScheduledPaint();
    paintCanvas(true);
  }, [cancelScheduledPaint, paintCanvas]);

  const handleSurfaceResizeOrTheme = useCallback(() => {
    gestureRectRef.current = null;
    paintNow();
  }, [paintNow]);

  const scheduleMovePaint = useCallback(() => {
    const visibleCount = engine.getVisibleStrokes().length;
    setVisibleStrokeCount((prev) => (prev === visibleCount ? prev : visibleCount));
    if (typeof requestAnimationFrame !== 'function') {
      paintCanvas(false);
      return;
    }
    if (rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      paintCanvas(false);
    });
  }, [engine, paintCanvas]);

  useEffect(() => {
    const sub = blockHostViewportScheduler.subscribe(() => {
      gestureRectRef.current = null;
    });
    return () => {
      sub.unsubscribe();
      cancelScheduledPaint();
      dryCacheRef.current?.dispose();
    };
  }, [cancelScheduledPaint]);

  useInkCanvasSurface({
    canvasRef,
    onRepaint: handleSurfaceResizeOrTheme,
  });

  useEffect(() => {
    paintNow();
    notifyHistory();
  }, [notifyHistory, paintNow]);

  const incomingSig = useMemo(() => (initial ? encodeKernelInkDraftString(initial) : ''), [initial]);
  useEffect(() => {
    if (incomingSig === lastSyncedSignatureRef.current) return;
    if (engine.isDrawing()) return;
    lastSyncedSignatureRef.current = incomingSig;
    engine.replaceStrokes(initial?.strokes ?? []);
    paintNow();
    notifyHistory();
  }, [engine, incomingSig, initial, notifyHistory, paintNow]);

  const emitConfirmedChange = useCallback(() => {
    const strokes = engine.getStrokes();
    const doc: KernelInkDoc = {
      engine: 'ink-kit',
      logicalWidth: 1000,
      strokes,
    };
    lastSyncedSignatureRef.current = encodeKernelInkDraftString(doc);
    paintNow();
    notifyHistory();
    onDocChangeRef.current?.(doc);
  }, [engine, notifyHistory, paintNow]);

  useLayoutEffect(() => {
    if (!controllerRef) return;
    controllerRef.current = {
      setToolbar(patch) {
        userCustomizedToolbarRef.current = true;
        engine.setToolbar(patch);
        setToolbar(engine.getToolbar());
      },
      undo() {
        if (engine.undo()) {
          emitConfirmedChange();
        } else {
          paintNow();
          notifyHistory();
        }
      },
      redo() {
        if (engine.redo()) {
          emitConfirmedChange();
        }
      },
      clear() {
        if (engine.clear()) {
          emitConfirmedChange();
        } else {
          paintNow();
          notifyHistory();
        }
      },
      canUndo: () => engine.canUndo(),
      canRedo: () => engine.canRedo(),
    };
    return () => {
      controllerRef.current = null;
    };
  }, [controllerRef, emitConfirmedChange, engine, notifyHistory, paintNow]);

  const cancelPointerGesture = (e: React.PointerEvent<HTMLCanvasElement>) => {
    gestureRectRef.current = null;
    releaseCanvasPointerSafely(e.currentTarget, e.pointerId);
    engine.onPointerCancel(e.pointerId);
    paintNow();
    notifyHistory();
  };

  const toPointSample = (
    rect: DOMRect,
    fallback: { readonly pointerId: number; readonly pointerType: string; readonly pressure: number },
    raw: RawPointerSampleLike,
  ): PointerSample => {
    const logical = sampleLogicalCanvasPoint(
      rect,
      raw.clientX,
      raw.clientY,
      INK_SURFACE_LOGICAL_WIDTH,
      logicalHeight,
      false,
    );
    const rawType = raw.pointerType ?? fallback.pointerType;
    const pointerType = rawType === 'pen' || rawType === 'touch' ? rawType : 'mouse';
    const rawPressure = raw.pressure ?? fallback.pressure;
    return {
      pointerId: raw.pointerId ?? fallback.pointerId,
      pointerType,
      x: logical.x,
      y: logical.y,
      pressure: rawPressure > 0 ? rawPressure : 0.5,
      ...(raw.width !== undefined ? { contactWidth: raw.width } : {}),
      ...(raw.height !== undefined ? { contactHeight: raw.height } : {}),
      timestampMs: Date.now(),
    };
  };

  const selectTool = (activeTool: InkToolbarState['activeTool']) => {
    userCustomizedToolbarRef.current = true;
    engine.setToolbar({ activeTool });
    setToolbar(engine.getToolbar());
  };

  const selectColor = (color: string) => {
    userCustomizedToolbarRef.current = true;
    engine.setToolbar({ color, activeTool: toolbar.activeTool === 'eraser' ? 'pen' : toolbar.activeTool });
    setToolbar(engine.getToolbar());
  };

  const canvasNode = (
    <canvas
      ref={canvasRef}
      role={canvasAriaLabel ? 'img' : undefined}
      aria-label={canvasAriaLabel}
      width={1000}
      height={Math.min(4096, logicalHeight)}
      data-stroke-count={visibleStrokeCount}
      data-active-stroke={hasActiveStroke ? 'true' : 'false'}
      onPointerDown={(e) => {
        if (!inputEnabled) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const sample = toPointSample(rect, e, e);
        const down = engine.onPointerDown(sample);
        if (!down.accepted) return;
        gestureRectRef.current = rect;
        captureCanvasPointerSafely(e.currentTarget, e.pointerId);
        paintNow();
      }}
      onPointerMove={(e) => {
        if (!inputEnabled) return;
        if (e.buttons === 0 && e.pointerType === 'mouse') return;
        const rect = gestureRectRef.current ?? e.currentTarget.getBoundingClientRect();
        const coalesced = extractCoalescedPointerSamples(e.nativeEvent);
        const predicted = extractPredictedPointerSamples(e.nativeEvent).map((pe) =>
          toPointSample(rect, e, pe),
        );
        let acceptedAny = false;
        for (let i = 0; i < coalesced.length; i++) {
          const sample = toPointSample(rect, e, coalesced[i]!);
          const isLast = i + 1 === coalesced.length;
          const moved = engine.onPointerMove(sample, isLast ? predicted : undefined);
          if (moved.accepted) acceptedAny = true;
        }
        if (!acceptedAny) return;
        scheduleMovePaint();
      }}
      onPointerUp={(e) => {
        gestureRectRef.current = null;
        if (!inputEnabled) {
          cancelPointerGesture(e);
          return;
        }
        releaseCanvasPointerSafely(e.currentTarget, e.pointerId);
        if (engine.finishPointerGesture(e.pointerId)) {
          emitConfirmedChange();
        } else {
          paintNow();
        }
      }}
      onPointerCancel={cancelPointerGesture}
      onLostPointerCapture={cancelPointerGesture}
      style={resolvePaperBackgroundStyle(paperBackground, logicalHeight, autoAspectHeight)}
      className={`${autoAspectHeight ? 'block w-full' : 'h-60 w-full'} ${
        inputEnabled && effectiveAllowTouch ? 'touch-none' : 'touch-pan-y'
      } rounded-lg border border-[var(--border-control)] bg-[var(--paper-surface,#F1EFE9)]`}
    />
  );

  if (!showToolbar) {
    return canvasNode;
  }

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
                  className={`flex size-7 max-md:size-11 pointer-coarse:size-11 items-center justify-center rounded-md border transition-colors ${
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
                className={`inline-flex min-h-8 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg border px-2.5 py-1 font-medium transition-colors ${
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
                if (engine.undo()) {
                  emitConfirmedChange();
                } else {
                  paintNow();
                }
              }}
              className="inline-flex min-h-8 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1 rounded-lg border border-[var(--border-control)] bg-card px-2.5 py-1 text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50"
            >
              <Undo2 aria-hidden className="size-3.5 shrink-0" />
              <span>撤销</span>
            </button>
            <button
              type="button"
              disabled={!inputEnabled}
              onClick={() => {
                if (engine.redo()) {
                  emitConfirmedChange();
                }
              }}
              className="inline-flex min-h-8 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1 rounded-lg border border-[var(--border-control)] bg-card px-2.5 py-1 text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50"
            >
              <Redo2 aria-hidden className="size-3.5 shrink-0" />
              <span>重做</span>
            </button>
          </div>
        </div>
      </div>

      {canvasNode}
    </div>
  );
}
