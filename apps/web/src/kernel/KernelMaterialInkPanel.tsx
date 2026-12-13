import type { PointerSample } from '@ownclass/ink-kit';
import type { BlockHostSurface } from '@ownclass/workspace-shell';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import {
  attachStylusTouchScrollGuard,
  isEditableKeyboardTarget,
  MATERIAL_PEN_WIDTH_BY_SIZE,
  materialWidthToInkPenSize,
  useSharedAnnotationBrushPreset,
} from '@/features/ink/annotation-brush-preset-store';
import { createDryCanvasCache, type DryCanvasCache } from '@/features/ink/engine/canvas-stroke';
import {
  captureCanvasPointerSafely,
  extractCoalescedPointerSamples,
  extractPredictedPointerSamples,
  type RawPointerSampleLike,
  releaseCanvasPointerSafely,
  sampleLogicalCanvasPoint,
  syncCanvasBackingSize,
  useInkCanvasSurface,
} from '@/features/ink/engine/use-ink-canvas-surface';
import { blockHostViewportScheduler } from './block-host-scheduler.js';
import {
  MATERIAL_SWATCHES,
  MaterialInkController,
  type MaterialInkSnapshot,
  useMaterialInkSnapshot,
} from './material-ink-controller.js';
import './material-ink.css';

export { MaterialInkController, type MaterialInkSnapshot };

const LOGICAL_WIDTH = 1000;
const LEGACY_LOGICAL_HEIGHT = 1000;
const MAX_CANVAS_HEIGHT = 4096;

const MATERIAL_SIZE_OPTIONS = [
  { id: 'thin', label: '细' },
  { id: 'medium', label: '中' },
  { id: 'thick', label: '粗' },
] as const;

function useMaterialUndoRedoHotkeys(controller: MaterialInkController, active: boolean) {
  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.isComposing) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      if (isEditableKeyboardTarget(event)) return;
      const key = event.key.toLowerCase();
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault();
        controller.undo();
      } else if ((key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey)) {
        event.preventDefault();
        controller.redo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, controller]);
}

export interface KernelMaterialInkToolbarProps {
  readonly controller: MaterialInkController;
  readonly captureActive: boolean;
  readonly onToggleCapture: () => void;
  readonly readOnly: boolean;
  readonly hidden?: boolean;
}

export function KernelMaterialInkToolbar({
  controller,
  captureActive,
  onToggleCapture,
  readOnly,
  hidden = false,
}: KernelMaterialInkToolbarProps) {
  const snap = useMaterialInkSnapshot(controller);
  const sharedPreset = useSharedAnnotationBrushPreset(controller.runId);

  useEffect(() => {
    controller.applySharedBrushPreset(sharedPreset);
  }, [controller, sharedPreset]);

  useMaterialUndoRedoHotkeys(controller, captureActive && !readOnly && !hidden);

  const legacyNotice = snap.legacy ? (
    <div className="space-y-1 text-xs text-muted-foreground">
      <p>旧稿仍保存在本机。原排版无法校验，预览位置仅供参考。</p>
      <button
        type="button"
        aria-pressed={snap.showLegacy}
        onClick={() => {
          if (captureActive) onToggleCapture();
          controller.setLegacyPreview(!snap.showLegacy);
        }}
        className="min-h-7 max-md:min-h-11 pointer-coarse:min-h-11 rounded-lg border px-2.5 py-1 text-xs text-foreground"
      >
        {snap.showLegacy ? '关闭旧稿预览' : '预览旧稿'}
      </button>
    </div>
  ) : null;

  if (hidden) return legacyNotice;

  let receipt = '仅保存在本机';
  if (snap.localSaveError) receipt = '本机草稿 · 未保存';
  else if (snap.localSavePending) receipt += ' · 保存中';
  else if (snap.localSaved && snap.visibleStrokeCount > 0 && !snap.activeStroke) receipt += ' · 已存';

  if (readOnly) {
    return (
      <>
        {snap.visibleStrokeCount > 0 ? (
          <div
            data-testid={`material-ink-readonly-badge-${controller.frozenMaterialKey}`}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/70 px-2.5 py-1.5 text-[11px] text-muted-foreground"
          >
            <span>本篇材料圈画（{snap.visibleStrokeCount} 笔）</span>
            <span className="font-medium text-foreground">仅保存在本机</span>
          </div>
        ) : null}
        {legacyNotice}
      </>
    );
  }

  const currentPenSize = materialWidthToInkPenSize(controller.getPenWidth());

  return (
    <div className="space-y-2">
      {legacyNotice}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid={`material-ink-toggle-${controller.frozenMaterialKey}`}
            aria-pressed={captureActive}
            disabled={!snap.hydrated}
            onClick={() => {
              controller.setLegacyPreview(false);
              onToggleCapture();
            }}
            className={`min-h-7 max-md:min-h-11 pointer-coarse:min-h-11 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
              captureActive
                ? 'border-primary bg-primary text-primary-foreground shadow-2xs'
                : 'border-[var(--border-control)] bg-card text-foreground hover:bg-[var(--surface-hover)]'
            }`}
          >
            {captureActive ? '完成圈画' : '圈画材料'}
            {snap.visibleStrokeCount > 0 ? ` (${snap.visibleStrokeCount})` : ''}
          </button>
          {captureActive || snap.visibleStrokeCount > 0 ? (
            <span
              data-testid={`material-ink-local-notice-${controller.frozenMaterialKey}`}
              className="rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] text-muted-foreground"
            >
              {receipt}
            </span>
          ) : null}
        </div>
      </div>

      {snap.localSaveError ? (
        <div
          role="alert"
          className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-2.5 py-1.5 text-[11px] text-[var(--status-warning-fg)]"
        >
          {snap.localSaveError}
        </div>
      ) : null}

      {captureActive ? (
        <div
          role="toolbar"
          aria-label="阅读材料圈画工具栏"
          className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/75 px-2.5 py-1.5"
        >
          <div className="flex flex-wrap items-center gap-1">
            {MATERIAL_SWATCHES.map((sw) => {
              const selected = snap.toolbar.activeTool === sw.tool && snap.toolbar.color === sw.color;
              return (
                <button
                  key={sw.id}
                  type="button"
                  aria-label={sw.label}
                  aria-pressed={selected}
                  onClick={() =>
                    controller.setToolbar({
                      activeTool: sw.tool,
                      color: sw.color,
                      width: sw.tool === 'highlighter' ? 12 : controller.getPenWidth(),
                    })
                  }
                  className={`inline-flex min-h-6 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5 items-center gap-1 rounded-md border px-1.5 text-[11px] font-medium transition-colors ${
                    selected
                      ? 'border-foreground bg-card text-foreground shadow-2xs'
                      : 'border-transparent text-muted-foreground hover:bg-card/80 hover:text-foreground'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="size-2.5 rounded-full border border-black/15"
                    style={{ backgroundColor: `var(--material-ink-${sw.id}, ${sw.color})` }}
                  />
                  <span>{sw.label}</span>
                </button>
              );
            })}
            <button
              type="button"
              aria-pressed={snap.toolbar.activeTool === 'eraser'}
              onClick={() => controller.setToolbar({ activeTool: 'eraser', eraserRadiusPx: 18 })}
              className={`min-h-6 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5 rounded-md border px-2 text-[11px] font-medium transition-colors ${
                snap.toolbar.activeTool === 'eraser'
                  ? 'border-foreground bg-card text-foreground shadow-2xs'
                  : 'border-transparent text-muted-foreground hover:bg-card/80 hover:text-foreground'
              }`}
            >
              橡皮擦
            </button>
            {MATERIAL_SIZE_OPTIONS.map((sz) => {
              const selectedSize = snap.toolbar.activeTool === 'pen' && currentPenSize === sz.id;
              return (
                <button
                  key={sz.id}
                  type="button"
                  aria-label={`笔迹${sz.label}`}
                  aria-pressed={selectedSize}
                  onClick={() =>
                    controller.setToolbar({
                      ...(snap.toolbar.activeTool === 'eraser' ? { activeTool: 'pen' as const } : {}),
                      width:
                        snap.toolbar.activeTool === 'highlighter'
                          ? 12
                          : MATERIAL_PEN_WIDTH_BY_SIZE[sz.id],
                    })
                  }
                  className={`min-h-6 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5 rounded-md border px-1.5 text-[11px] font-medium transition-colors ${
                    selectedSize
                      ? 'border-foreground bg-card text-foreground shadow-2xs'
                      : 'border-transparent text-muted-foreground hover:bg-card/80 hover:text-foreground'
                  }`}
                >
                  {sz.label}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => controller.undo()}
              className="min-h-6 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-card hover:text-foreground"
            >
              撤销
            </button>
            <button
              type="button"
              onClick={() => controller.redo()}
              className="min-h-6 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-card hover:text-foreground"
            >
              重做
            </button>
            <button
              type="button"
              disabled={snap.visibleStrokeCount === 0}
              onClick={() => controller.clearAll()}
              className="min-h-6 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-card hover:text-destructive disabled:opacity-40"
            >
              清空
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function KernelMaterialInkFrame({
  controller,
  children,
}: {
  readonly controller: MaterialInkController;
  readonly children: ReactNode;
}) {
  const { cssWidth, legacy, showLegacy } = useMaterialInkSnapshot(controller);
  const width = showLegacy ? legacy?.cssWidth : cssWidth;

  return (
    <div className="min-w-0 overflow-x-auto">
      <div className="material-ink-page" style={{ width: width ?? undefined }}>
        {children}
      </div>
    </div>
  );
}

function logicalHeightFor(rect: DOMRect): number {
  return rect.width > 0 ? (rect.height / rect.width) * LOGICAL_WIDTH : 0;
}

function freezeCanvasLayout(controller: MaterialInkController, canvas: HTMLCanvasElement, rect: DOMRect) {
  if (controller.getSnapshot().cssWidth !== null) return;
  const width = getComputedStyle(canvas).width;
  const cssWidth = width.endsWith('px') ? Number.parseFloat(width) : rect.width;
  controller.freezeLayout(cssWidth);
}

export interface KernelMaterialInkOverlayProps {
  readonly controller: MaterialInkController;
  readonly captureActive: boolean;
  readonly readOnly: boolean;
  readonly surface?: BlockHostSurface;
}

export function KernelMaterialInkOverlay({
  controller,
  captureActive,
  readOnly,
  surface,
}: KernelMaterialInkOverlayProps) {
  const snap = useMaterialInkSnapshot(controller);
  const sharedPreset = useSharedAnnotationBrushPreset(controller.runId);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activePointerIdRef = useRef<number | null>(null);

  useEffect(() => {
    controller.applySharedBrushPreset(sharedPreset);
  }, [controller, sharedPreset]);

  const dryCacheRef = useRef<DryCanvasCache | null>(null);
  if (!dryCacheRef.current) {
    dryCacheRef.current = createDryCanvasCache();
  }
  const rafIdRef = useRef<number | null>(null);
  const gestureRectRef = useRef<DOMRect | null>(null);
  const swatchColorsRef = useRef<{ colors: Map<string, string>; key: string } | null>(null);

  const resolveSwatchColors = useCallback((canvas: HTMLCanvasElement, forceRefresh: boolean) => {
    if (!forceRefresh && swatchColorsRef.current) {
      return swatchColorsRef.current;
    }
    const style = getComputedStyle(canvas);
    const entries = MATERIAL_SWATCHES.map(
      ({ id, color }) => [color, style.getPropertyValue(`--material-ink-${id}`).trim() || color] as const,
    );
    const key = entries.map(([, v]) => v).join('|');
    const resolved = { colors: new Map(entries), key };
    swatchColorsRef.current = resolved;
    return resolved;
  }, []);

  const cancelScheduledRepaint = useCallback(() => {
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const paintCanvas = useCallback(
    (forceThemeRefresh: boolean) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = gestureRectRef.current ?? canvas.getBoundingClientRect();
      const canvasLogicalHeight = logicalHeightFor(rect);
      if (canvasLogicalHeight <= 0) return;
      syncCanvasBackingSize(canvas, LOGICAL_WIDTH, canvasLogicalHeight, {
        maxSidePixels: MAX_CANVAS_HEIGHT,
      });
      const snapshot = controller.getSnapshot();
      const legacy = snapshot.showLegacy ? snapshot.legacy : null;
      const { colors, key } = resolveSwatchColors(canvas, forceThemeRefresh);
      const visible = legacy?.strokes ?? controller.engine.getVisibleStrokes();
      const active = legacy ? null : controller.engine.getActiveStroke();
      dryCacheRef.current?.draw(
        canvas,
        visible,
        active,
        legacy?.cssWidth === null ? LEGACY_LOGICAL_HEIGHT : canvasLogicalHeight,
        colors,
        key,
      );
    },
    [controller, resolveSwatchColors],
  );

  const repaint = useCallback(() => {
    cancelScheduledRepaint();
    paintCanvas(false);
  }, [cancelScheduledRepaint, paintCanvas]);

  const repaintOnThemeOrResize = useCallback(() => {
    gestureRectRef.current = null;
    cancelScheduledRepaint();
    swatchColorsRef.current = null;
    paintCanvas(true);
  }, [cancelScheduledRepaint, paintCanvas]);

  const scheduleMoveRepaint = useCallback(() => {
    if (typeof requestAnimationFrame !== 'function') {
      paintCanvas(false);
      return;
    }
    if (rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      paintCanvas(false);
    });
  }, [paintCanvas]);

  useEffect(() => {
    const sub = blockHostViewportScheduler.subscribe(() => {
      gestureRectRef.current = null;
    });
    return () => {
      sub.unsubscribe();
      cancelScheduledRepaint();
      dryCacheRef.current?.dispose();
    };
  }, [cancelScheduledRepaint]);

  const layoutRev = surface?.currentLayoutRevision ?? 0;
  const interactive = captureActive && !readOnly && snap.hydrated && !snap.erased && !snap.showLegacy;
  const hasCanvas = interactive || snap.showLegacy || snap.visibleStrokeCount > 0 || snap.activeStroke !== null;

  useMaterialUndoRedoHotkeys(controller, interactive);

  const handleInterruptedGesture = useCallback(
    (pointerId?: number, targetCanvas?: HTMLCanvasElement | null) => {
      const pid = pointerId ?? activePointerIdRef.current;
      if (pid === null) return;
      if (activePointerIdRef.current === pid) {
        activePointerIdRef.current = null;
      }
      gestureRectRef.current = null;
      const canvasEl = targetCanvas ?? canvasRef.current;
      if (canvasEl) {
        releaseCanvasPointerSafely(canvasEl, pid);
      }
      controller.commitOrCancelInterruptedPointer(pid);
      repaint();
    },
    [controller, repaint],
  );

  useEffect(() => {
    if (!interactive) return;
    const canvas = canvasRef.current;
    const detachStylusGuard = canvas ? attachStylusTouchScrollGuard(canvas) : undefined;
    const onWindowBlur = () => {
      handleInterruptedGesture();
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
  }, [handleInterruptedGesture, interactive]);

  useLayoutEffect(() => {
    if (hasCanvas) repaint();
  }, [hasCanvas, repaint, snap.strokes, snap.activeStroke, snap.showLegacy, layoutRev]);

  useInkCanvasSurface({
    canvasRef,
    onRepaint: repaintOnThemeOrResize,
    adaptToTheme: true,
    enabled: hasCanvas,
  });

  const toSample = (
    rect: DOMRect,
    fallback: { readonly pointerId: number; readonly pointerType: string; readonly pressure: number },
    raw: RawPointerSampleLike,
  ): PointerSample => {
    const logicalH = logicalHeightFor(rect);
    const logical = sampleLogicalCanvasPoint(rect, raw.clientX, raw.clientY, LOGICAL_WIDTH, logicalH, true);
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

  if (!hasCanvas) return null;

  return (
    <canvas
      ref={canvasRef}
      width={LOGICAL_WIDTH}
      aria-label="阅读材料自由圈画层"
      data-testid={`material-ink-canvas-${controller.frozenMaterialKey}`}
      data-capture-active={interactive ? 'true' : 'false'}
      data-active-stroke={snap.activeStroke ? 'true' : 'false'}
      data-stroke-count={String(snap.showLegacy ? snap.legacy?.strokes.length ?? 0 : snap.visibleStrokeCount)}
      data-legacy-preview={snap.showLegacy ? 'true' : undefined}
      className={`absolute inset-0 h-full w-full rounded-lg ${
        interactive
          ? `pointer-events-auto cursor-crosshair ${snap.allowTouchDraw ? 'touch-none' : 'touch-pan-y'} z-20 ring-1 ring-primary/35`
          : 'pointer-events-none z-10'
      }`}
      onPointerDown={(e) => {
        if (!interactive) return;
        if (activePointerIdRef.current !== null && activePointerIdRef.current !== e.pointerId) {
          handleInterruptedGesture(activePointerIdRef.current, e.currentTarget);
        }
        const rect = e.currentTarget.getBoundingClientRect();
        if (logicalHeightFor(rect) <= 0) return;
        freezeCanvasLayout(controller, e.currentTarget, rect);
        const down = controller.engine.onPointerDown(toSample(rect, e, e));
        if (!down.accepted) return;
        activePointerIdRef.current = e.pointerId;
        gestureRectRef.current = rect;
        captureCanvasPointerSafely(e.currentTarget, e.pointerId);
        controller.notifyLivePointerFrame();
        repaint();
      }}
      onPointerMove={(e) => {
        if (!interactive) return;
        if (e.buttons === 0 && e.pointerType === 'mouse') return;
        const rect = gestureRectRef.current ?? e.currentTarget.getBoundingClientRect();
        const coalesced = extractCoalescedPointerSamples(e.nativeEvent);
        const predicted = extractPredictedPointerSamples(e.nativeEvent).map((pe) =>
          toSample(rect, e, pe),
        );
        const prevVisibleCount = controller.engine.getVisibleStrokes().length;
        let acceptedAny = false;
        for (let i = 0; i < coalesced.length; i++) {
          const sample = toSample(rect, e, coalesced[i]!);
          const isLast = i + 1 === coalesced.length;
          const moved = controller.engine.onPointerMove(sample, isLast ? predicted : undefined);
          if (moved.accepted) acceptedAny = true;
        }
        if (!acceptedAny) return;
        if (controller.engine.getVisibleStrokes().length !== prevVisibleCount) {
          controller.notifyLivePointerFrame();
        }
        scheduleMoveRepaint();
      }}
      onPointerUp={(e) => {
        gestureRectRef.current = null;
        if (activePointerIdRef.current === e.pointerId) {
          activePointerIdRef.current = null;
        }
        if (!interactive) return;
        releaseCanvasPointerSafely(e.currentTarget, e.pointerId);
        if (controller.engine.finishPointerGesture(e.pointerId)) {
          controller.commitStrokesMutation();
        } else {
          controller.notifyLivePointerFrame();
        }
        repaint();
      }}
      onPointerCancel={(e) => {
        handleInterruptedGesture(e.pointerId, e.currentTarget);
      }}
      onLostPointerCapture={(e) => {
        handleInterruptedGesture(e.pointerId, e.currentTarget);
      }}
    />
  );
}
