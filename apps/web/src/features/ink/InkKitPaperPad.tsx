import type { PointerSample } from '@ownclass/ink-kit';
import type { NoteBackground, QuestionProcessFinish } from '@tutor/contract';
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import { createDryCanvasCache, type DryCanvasCache } from './engine/canvas-stroke';
import type { InkChangeReason, InkDoc, InkEngine } from './engine/ink-engine';
import { NOTE_PAPER_BG_COLOR, paperBackgroundCss } from './engine/paper-style';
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
} from './engine/use-ink-canvas-surface';
import { createInkKitPaperAdapter, type InkKitPaperAdapter } from './ink-kit-paper-bridge';
import { useInkProfileSelection } from './ink-profile-store';
import {
  getSessionInputPreference,
  onSessionInputPreferenceChange,
} from './input-preference';

function resolvePaperSurfaceStyle(
  background: NoteBackground,
  logicalHeight: number,
  cssHeight: number | undefined,
): CSSProperties {
  const sizing: CSSProperties =
    cssHeight !== undefined
      ? { height: `${cssHeight}px` }
      : { aspectRatio: `1000 / ${Math.max(200, logicalHeight)}` };
  if (background === 'white') {
    return {
      ...sizing,
      backgroundColor: `var(--paper-surface, ${NOTE_PAPER_BG_COLOR})`,
    };
  }
  return {
    ...sizing,
    backgroundColor: `var(--paper-surface, ${NOTE_PAPER_BG_COLOR})`,
    backgroundImage: paperBackgroundCss(background, 1000),
  };
}

function toPointerType(raw: string | undefined): PointerSample['pointerType'] {
  if (raw === 'pen' || raw === 'touch') return raw;
  return 'mouse';
}

/**
 * Canvas 2D surface for `PaperEditor`, powered directly by `@ownclass/ink-kit` (`InkCanvasEngine`),
 * `useInkCanvasSurface`, and `createDryCanvasCache` (zero interactive `Atrament` dependency).
 */
export function InkKitPaperPad({
  label,
  initial,
  engineRef,
  inputEnabled,
  allowFingerWriting,
  background,
  logicalHeight,
  paperHeight,
  initialHeight,
  maxDeletedPoints,
  onEngineRebuild,
  onDocChange,
}: {
  readonly label: string;
  readonly initial?: InkDoc | undefined;
  readonly engineRef: React.RefObject<InkEngine | null>;
  readonly inputEnabled: boolean;
  readonly allowFingerWriting: boolean;
  readonly background: NoteBackground;
  readonly logicalHeight: number;
  readonly paperHeight?: number | undefined;
  readonly initialHeight?: number | undefined;
  readonly maxDeletedPoints?: number | undefined;
  readonly onEngineRebuild?: (() => void) | undefined;
  readonly onDocChange: (
    doc: InkDoc,
    reason: InkChangeReason,
    finish?: QuestionProcessFinish,
  ) => void;
}) {
  const profile = useInkProfileSelection();
  const sessionPref = useSyncExternalStore(
    onSessionInputPreferenceChange,
    getSessionInputPreference,
    () => 'pen' as const,
  );
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const dryCacheRef = useRef<DryCanvasCache | null>(null);
  if (dryCacheRef.current === null) {
    dryCacheRef.current = createDryCanvasCache();
  }

  const onDocChangeRef = useRef(onDocChange);
  onDocChangeRef.current = onDocChange;
  const logicalHeightRef = useRef(logicalHeight);
  logicalHeightRef.current = logicalHeight;

  const adapterRef = useRef<InkKitPaperAdapter | null>(null);

  const redrawCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    const adapter = adapterRef.current;
    if (!canvas || !adapter) return;
    const effectiveLogicalH = Math.max(200, logicalHeightRef.current);
    syncCanvasBackingSize(canvas, INK_SURFACE_LOGICAL_WIDTH, effectiveLogicalH);
    dryCacheRef.current?.draw(
      canvas,
      adapter.kitEngine.getStrokes(),
      adapter.kitEngine.getActiveStroke(),
      effectiveLogicalH,
    );
    const countStr = String(adapter.kitEngine.getVisibleStrokes().length);
    hostRef.current?.setAttribute('data-stroke-count', countStr);
    canvas.setAttribute('data-stroke-count', countStr);
  }, []);

  if (adapterRef.current === null) {
    adapterRef.current = createInkKitPaperAdapter({
      initial,
      maxDeletedPoints,
      allowTouchDraw:
        profile.config.inputMode === 'finger' ||
        (allowFingerWriting && sessionPref === 'finger'),
      initialColor: profile.config.color,
      initialSize: profile.config.size,
      initialInputMode: profile.config.inputMode,
      onChange: (doc, reason, finish) => {
        onDocChangeRef.current(doc, reason, finish);
      },
      onVisualUpdate: () => {
        redrawCanvas();
      },
    });
  }
  const adapter = adapterRef.current;

  useInkCanvasSurface({
    canvasRef,
    onRepaint: redrawCanvas,
  });

  useLayoutEffect(() => {
    redrawCanvas();
  }, [logicalHeight, paperHeight, background, redrawCanvas]);

  useEffect(() => {
    return () => {
      dryCacheRef.current?.dispose();
    };
  }, []);

  useEffect(() => {
    adapter.imperativeEngine.setInputEnabled?.(inputEnabled);
  }, [adapter, inputEnabled]);

  useEffect(() => {
    adapter.syncAllowTouchDraw(
      profile.config.inputMode === 'finger' ||
        (allowFingerWriting && sessionPref === 'finger'),
    );
  }, [adapter, allowFingerWriting, profile.config.inputMode, sessionPref]);

  const onEngineRebuildRef = useRef(onEngineRebuild);
  onEngineRebuildRef.current = onEngineRebuild;

  useEffect(() => {
    engineRef.current = adapter.imperativeEngine;
    onEngineRebuildRef.current?.();
    return () => {
      if (engineRef.current === adapter.imperativeEngine) {
        engineRef.current = null;
      }
    };
  }, [adapter, engineRef]);

  const toSample = useCallback(
    (
      rect: DOMRect,
      raw: RawPointerSampleLike,
      fallbackId: number,
      fallbackType: string,
    ): PointerSample => {
      const pt = sampleLogicalCanvasPoint(
        rect,
        raw.clientX,
        raw.clientY,
        INK_SURFACE_LOGICAL_WIDTH,
        Math.max(200, logicalHeightRef.current),
      );
      return {
        pointerId: raw.pointerId ?? fallbackId,
        pointerType: toPointerType(raw.pointerType ?? fallbackType),
        x: pt.x,
        y: pt.y,
        pressure:
          typeof raw.pressure === 'number' && raw.pressure > 0
            ? raw.pressure
            : 0.5,
        ...(typeof raw.width === 'number' ? { contactWidth: raw.width } : {}),
        ...(typeof raw.height === 'number'
          ? { contactHeight: raw.height }
          : {}),
        timestampMs:
          typeof raw.timeStamp === 'number' && Number.isFinite(raw.timeStamp)
            ? raw.timeStamp
            : Date.now(),
      };
    },
    [],
  );

  const allowTouch =
    profile.config.inputMode === 'finger' ||
    (allowFingerWriting && sessionPref === 'finger');
  const resolvedHeight = paperHeight ?? initialHeight;

  return (
    <div
      ref={hostRef}
      data-slot="ink-pad-canvas"
      data-ink-engine="ink-kit"
      data-paper-background={background}
      data-stroke-count={adapter.kitEngine.getVisibleStrokes().length}
      className="relative w-full overflow-hidden rounded-xl border border-[var(--border-control)]"
      style={resolvePaperSurfaceStyle(background, logicalHeight, resolvedHeight)}
    >
      <canvas
        ref={canvasRef}
        data-slot="ink-canvas"
        role="img"
        aria-label={label}
        data-stroke-count={adapter.kitEngine.getVisibleStrokes().length}
        className="block h-full w-full select-none"
        style={{
          pointerEvents: inputEnabled ? 'auto' : 'none',
          touchAction: !inputEnabled || adapter.isScrollTool()
            ? 'pan-y'
            : allowTouch
              ? 'none'
              : 'pan-y',
        }}
        onPointerDown={(e) => {
          if (!inputEnabled || (e.pointerType === 'mouse' && e.button !== 0)) {
            return;
          }
          const canvas = canvasRef.current;
          if (!canvas) return;
          const rect = canvas.getBoundingClientRect();
          const sample = toSample(
            rect,
            e.nativeEvent,
            e.pointerId,
            e.pointerType,
          );
          if (adapter.recordPointerSampleDown(sample)) {
            captureCanvasPointerSafely(canvas, e.pointerId);
          }
        }}
        onPointerMove={(e) => {
          if (!inputEnabled) return;
          const canvas = canvasRef.current;
          if (!canvas) return;
          const rect = canvas.getBoundingClientRect();
          const coalesced = extractCoalescedPointerSamples(e.nativeEvent);
          const predicted = extractPredictedPointerSamples(e.nativeEvent).map(
            (p) => toSample(rect, p, e.pointerId, e.pointerType),
          );
          for (let i = 0; i < coalesced.length; i++) {
            const raw = coalesced[i]!;
            const isLast = i === coalesced.length - 1;
            adapter.recordPointerSampleMove(
              toSample(rect, raw, e.pointerId, e.pointerType),
              isLast ? predicted : undefined,
            );
          }
        }}
        onPointerUp={(e) => {
          const canvas = canvasRef.current;
          if (canvas) releaseCanvasPointerSafely(canvas, e.pointerId);
          adapter.finishPointerSample(e.pointerId, 'up');
        }}
        onPointerCancel={(e) => {
          const canvas = canvasRef.current;
          if (canvas) releaseCanvasPointerSafely(canvas, e.pointerId);
          adapter.cancelPointerSample(e.pointerId);
        }}
        onLostPointerCapture={(e) => {
          adapter.finishPointerSample(e.pointerId, 'lostpointercapture');
        }}
      />
    </div>
  );
}
