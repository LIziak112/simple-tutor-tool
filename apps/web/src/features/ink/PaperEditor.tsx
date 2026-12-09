import type { NoteBackground, QuestionProcessFinish } from "@tutor/contract";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  KernelEvidenceCanvas,
  type EvidenceStroke,
} from "./components/ink-evidence-canvas";
import { buildAtramentDoc, parseAtramentDoc } from "./engine/doc";
import { eraseHit } from "./engine/erase";
import { InkStore, mintStrokeId } from "./engine/history";
import type {
  InkChangeReason,
  InkDoc,
  InkEngine,
  InkPenColor,
  InkPenSize,
} from "./engine/ink-engine";
import {
  INK_ERASE_RADIUS,
  INK_HIGHLIGHTER,
  INK_PEN_COLORS,
  INK_PEN_SIZES,
  type InkInputMode,
  type InkToolConfig,
  resolveToolSpec,
} from "./engine/types";
import { InkPad } from "./InkPad";
import { useInkProfileSelection } from "./ink-profile-store";
import {
  getSessionInputPreference,
  onSessionInputPreferenceChange,
} from "./input-preference";
import { type PaperActiveTool, PaperToolbar } from "./PaperToolbar";

export const MAX_PAPER_HEIGHT_LOGICAL = 4000;
const DEFAULT_PAPER_HEIGHT_LOGICAL = 600;
const DEFAULT_GROW_TRIGGER_LOGICAL = 120;
const DEFAULT_GROW_STEP_LOGICAL = 400;

/** 当新增笔画接近纸底时，按步长平滑扩展逻辑纸高（上限 4000）。 */
export function computeAutoGrownLogicalHeight(
  doc: InkDoc,
  currentLogicalHeight: number,
  maxLogicalHeight = MAX_PAPER_HEIGHT_LOGICAL,
  triggerLogical = DEFAULT_GROW_TRIGGER_LOGICAL,
  stepLogical = DEFAULT_GROW_STEP_LOGICAL,
): number {
  const clampedCurrent = Math.min(maxLogicalHeight, Math.max(200, Math.round(currentLogicalHeight)));
  if (doc.engine !== "atrament" || clampedCurrent >= maxLogicalHeight) {
    return clampedCurrent;
  }
  const last = doc.data.strokes.at(-1);
  if (!last || last.points.length === 0) return clampedCurrent;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const pt of last.points) {
    if (pt.y > maxY) maxY = pt.y;
  }
  if (!Number.isFinite(maxY) || maxY < clampedCurrent - triggerLogical) {
    return clampedCurrent;
  }
  const expanded = Math.max(clampedCurrent + stepLogical, Math.ceil(maxY + stepLogical));
  return Math.min(maxLogicalHeight, expanded);
}

function supportsCanvas2d(): boolean {
  if (typeof document === "undefined") return false;
  try {
    return document.createElement("canvas").getContext("2d") !== null;
  } catch {
    return false;
  }
}

function paperFallbackSurfaceStyle(background: NoteBackground, logicalHeight: number) {
  return {
    aspectRatio: `1000/${logicalHeight}`,
    backgroundColor: "var(--paper-surface, #F1EFE9)",
    backgroundImage:
      background === "white"
        ? "none"
        : background === "line"
          ? "linear-gradient(to bottom, rgba(28, 27, 26, 0.12) 1px, transparent 1px)"
          : "linear-gradient(to bottom, rgba(28, 27, 26, 0.1) 1px, transparent 1px), linear-gradient(to right, rgba(28, 27, 26, 0.1) 1px, transparent 1px)",
    backgroundSize: `4% ${(4000 / Math.max(200, logicalHeight)).toFixed(3)}%`,
  };
}

/** 无 Canvas 2D 上下文环境（如虚拟 DOM 测试）下的同契约矢量手写面，复用真实 InkStore 与整笔橡皮命中。 */
function HeadlessPaperPad({
  label,
  initial,
  engineRef,
  inputEnabled,
  allowFingerWriting,
  background,
  logicalHeight,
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
    () => "pen" as const,
  );
  const storeRef = useRef<InkStore | null>(null);
  if (storeRef.current === null) {
    const s = new InkStore(
      maxDeletedPoints !== undefined ? { maxDeletedPoints } : {},
    );
    if (initial && initial.engine === "atrament") {
      const parsed = parseAtramentDoc(initial);
      s.replace(parsed.strokes, initial.updatedAt, parsed.deleted);
    }
    storeRef.current = s;
  }
  const store = storeRef.current;

  const toolStateRef = useRef<{
    tool: InkToolConfig;
    base: { color: InkPenColor; size: InkPenSize };
    inputMode: InkInputMode;
    enabled: boolean;
  }>({
    tool: { type: "pen", color: profile.config.color, size: profile.config.size },
    base: { color: profile.config.color, size: profile.config.size },
    inputMode: profile.config.inputMode,
    enabled: inputEnabled,
  });

  const [, forceRender] = useReducerCounter();
  const onDocChangeRef = useRef(onDocChange);
  onDocChangeRef.current = onDocChange;
  const listenersRef = useRef(
    new Set<(doc: InkDoc, reason: InkChangeReason, finish?: QuestionProcessFinish) => void>(),
  );

  const emit = useCallback(
    (reason: InkChangeReason) => {
      const nextDoc = buildAtramentDoc(store);
      forceRender();
      onDocChangeRef.current(nextDoc, reason);
      for (const listener of listenersRef.current) {
        listener(nextDoc, reason);
      }
    },
    [forceRender, store],
  );

  const engine = useMemo<InkEngine>(
    () => ({
      setProfile(cfg) {
        toolStateRef.current.base = { color: cfg.color, size: cfg.size };
        toolStateRef.current.inputMode = cfg.inputMode;
        forceRender();
      },
      getData: () => buildAtramentDoc(store),
      setInputEnabled(enabled) {
        toolStateRef.current.enabled = enabled;
        forceRender();
      },
      load(data) {
        if (data.engine !== "atrament") return;
        const parsed = parseAtramentDoc(data);
        store.replace(parsed.strokes, data.updatedAt, parsed.deleted);
        emit("load");
      },
      exportPng: async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }),
      undo() {
        if (store.undo()) emit("undo");
      },
      redo() {
        if (store.redo()) emit("redo");
      },
      clear() {
        if (store.peekStrokes().length > 0) {
          store.commitClear();
          emit("clear");
        }
      },
      setTool(nextTool) {
        const resolved = resolveToolSpec(nextTool, toolStateRef.current.base);
        toolStateRef.current.base = resolved.base;
        toolStateRef.current.tool = nextTool;
        forceRender();
      },
      setInputMode(mode) {
        toolStateRef.current.inputMode = mode;
        forceRender();
      },
      on(_event, cb) {
        listenersRef.current.add(cb);
        return () => {
          listenersRef.current.delete(cb);
        };
      },
      canUndo: () => store.canUndo(),
      canRedo: () => store.canRedo(),
      destroy() {
        listenersRef.current.clear();
      },
    }),
    [emit, forceRender, store],
  );

  const onEngineRebuildRef = useRef(onEngineRebuild);
  onEngineRebuildRef.current = onEngineRebuild;

  useEffect(() => {
    engineRef.current = engine;
    onEngineRebuildRef.current?.();
    return () => {
      if (engineRef.current === engine) engineRef.current = null;
    };
  }, [engine, engineRef]);

  useEffect(() => {
    toolStateRef.current.enabled = inputEnabled;
  }, [inputEnabled]);

  const activeTool = toolStateRef.current.tool;
  const brush =
    activeTool.type === "highlighter"
      ? INK_HIGHLIGHTER
      : {
          color: INK_PEN_COLORS[toolStateRef.current.base.color],
          weight: INK_PEN_SIZES[toolStateRef.current.base.size],
        };
  const allowTouchDraw =
    profile.config.inputMode === "finger" ||
    (allowFingerWriting && sessionPref === "finger") ||
    toolStateRef.current.inputMode === "finger";

  const handleStroke = (gesture: EvidenceStroke) => {
    if (!inputEnabled) return;
    if (toolStateRef.current.tool.type === "eraser") {
      const hitIndices = new Set<number>();
      const existing = store.peekStrokes();
      let prev: { x: number; y: number } | undefined;
      for (const pt of gesture.points) {
        for (const idx of eraseHit(existing, pt.x, pt.y, INK_ERASE_RADIUS, undefined, prev)) {
          hitIndices.add(idx);
        }
        prev = { x: pt.x, y: pt.y };
      }
      if (hitIndices.size > 0) {
        store.commitErase([...hitIndices]);
        emit("erase");
      }
      return;
    }
    if (toolStateRef.current.tool.type === "scroll") return;
    store.commitAdd([
      {
        id: mintStrokeId(),
        tool: toolStateRef.current.tool.type === "highlighter" ? "highlighter" : "pen",
        color: brush.color,
        weight: brush.weight,
        points: gesture.points.map((pt) => ({ x: pt.x, y: pt.y, p: pt.p, t: pt.t })),
      },
    ]);
    emit("stroke");
  };

  return (
    <div
      data-slot="ink-pad-canvas"
      data-paper-background={background}
      className="relative w-full overflow-hidden rounded-xl border border-[var(--border-control)]"
      style={paperFallbackSurfaceStyle(background, logicalHeight)}
    >
      <KernelEvidenceCanvas
        width={1000}
        height={logicalHeight}
        strokes={store.peekStrokes()}
        label={label}
        tool={activeTool.type === "highlighter" ? "highlighter" : "pen"}
        color={brush.color}
        weight={brush.weight}
        allowTouchDraw={allowTouchDraw}
        className="block h-full w-full"
        onStroke={inputEnabled ? handleStroke : undefined}
      />
    </div>
  );
}

function useReducerCounter(): [number, () => void] {
  const [n, setN] = useState(0);
  const bump = useCallback(() => setN((v) => v + 1), []);
  return [n, bump];
}

/** 草稿与正式作答共用纸面、完整工具条与近底平滑自动加高（最高 4000 逻辑高）。 */
export function PaperEditor({
  label,
  initial,
  engineRef,
  onDocChange,
  inputEnabled,
  paperHeight,
  paperHeightLogical,
  maxPaperHeightLogical = MAX_PAPER_HEIGHT_LOGICAL,
  onPaperHeightLogicalChange,
  background = "grid",
  onBackgroundChange,
  compact: _compact = true,
  clearLabel = "清空",
  menuExtras,
  toolbarExtras,
  onClearRequest,
  onEngineRebuild,
  maxDeletedPoints,
  showToolbar = true,
  mountPad = true,
  initialHeight,
  moreTitle: _moreTitle = "更多（重做/颜色/粗细/清空）",
  allowFingerWriting = false,
  fullscreen,
  onToggleFullscreen,
}: {
  label: string;
  initial?: InkDoc | undefined;
  engineRef: React.RefObject<InkEngine | null>;
  onDocChange: (
    doc: InkDoc,
    reason: InkChangeReason,
    finish?: QuestionProcessFinish,
  ) => void;
  inputEnabled: boolean;
  paperHeight?: number | undefined;
  paperHeightLogical?: number | undefined;
  maxPaperHeightLogical?: number | undefined;
  onPaperHeightLogicalChange?: ((nextLogicalHeight: number) => void) | undefined;
  background?: NoteBackground;
  onBackgroundChange?: ((nextBg: NoteBackground) => void) | undefined;
  compact?: boolean;
  clearLabel: string;
  menuExtras?: ReactNode;
  toolbarExtras?: ReactNode;
  onClearRequest(): void;
  onEngineRebuild?: (() => void) | undefined;
  maxDeletedPoints?: number | undefined;
  showToolbar?: boolean;
  mountPad?: boolean;
  initialHeight?: number | undefined;
  moreTitle?: string;
  allowFingerWriting?: boolean;
  fullscreen?: boolean | undefined;
  onToggleFullscreen?: (() => void) | undefined;
}) {
  const profile = useInkProfileSelection();
  const [tool, setTool] = useState<PaperActiveTool>("pen");
  const [color, setColor] = useState<InkPenColor>(profile.config.color);
  const [size, setSize] = useState<InkPenSize>(profile.config.size);
  const [history, setHistory] = useState({ undo: false, redo: false });
  const [generation, setGeneration] = useState(0);
  const hasCanvas2d = useMemo(() => supportsCanvas2d(), []);
  const hostRef = useRef<HTMLDivElement>(null);
  const [hostWidth, setHostWidth] = useState(0);

  const clampedMaxLogical = Math.min(MAX_PAPER_HEIGHT_LOGICAL, Math.max(400, maxPaperHeightLogical));
  const [internalLogicalHeight, setInternalLogicalHeight] = useState<number>(() =>
    Math.min(clampedMaxLogical, paperHeightLogical ?? DEFAULT_PAPER_HEIGHT_LOGICAL),
  );

  useEffect(() => {
    if (paperHeightLogical !== undefined) {
      setInternalLogicalHeight(Math.min(clampedMaxLogical, Math.max(200, paperHeightLogical)));
    }
  }, [clampedMaxLogical, paperHeightLogical]);

  const effectiveLogicalHeight = Math.min(
    clampedMaxLogical,
    paperHeightLogical ?? internalLogicalHeight,
  );

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const measure = () => setHostWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    setColor(profile.config.color);
    setSize(profile.config.size);
  }, [profile.config]);

  useEffect(() => {
    engineRef.current?.setTool(
      tool === "pen"
        ? { type: "pen", color, size }
        : tool === "highlighter"
          ? { type: "highlighter" }
          : { type: "eraser" },
    );
    setHistory({
      undo: engineRef.current?.canUndo() ?? false,
      redo: engineRef.current?.canRedo() ?? false,
    });
  }, [tool, color, size, engineRef, generation, inputEnabled]);

  const applyLogicalHeight = (nextLogical: number) => {
    const clamped = Math.min(clampedMaxLogical, Math.max(200, Math.round(nextLogical)));
    if (clamped === effectiveLogicalHeight) return;
    setInternalLogicalHeight(clamped);
    onPaperHeightLogicalChange?.(clamped);
  };

  const handleAddPage = () => {
    applyLogicalHeight(effectiveLogicalHeight + DEFAULT_GROW_STEP_LOGICAL);
  };

  const resolvedCssHeight =
    paperHeight ??
    (paperHeightLogical !== undefined || onPaperHeightLogicalChange !== undefined
      ? Math.round(((hostWidth > 0 ? hostWidth : 750) * effectiveLogicalHeight) / 1000)
      : undefined);

  const handleEngineDocChange = (
    doc: InkDoc,
    reason: InkChangeReason,
    finish?: QuestionProcessFinish,
  ) => {
    if (reason === "stroke") {
      const grown = computeAutoGrownLogicalHeight(doc, effectiveLogicalHeight, clampedMaxLogical);
      if (grown > effectiveLogicalHeight) {
        applyLogicalHeight(grown);
      }
    }
    onDocChange(doc, reason, finish);
    setHistory({
      undo: engineRef.current?.canUndo() ?? false,
      redo: engineRef.current?.canRedo() ?? false,
    });
  };

  return (
    <div
      ref={hostRef}
      data-slot="paper-editor"
      data-paper-height-logical={effectiveLogicalHeight}
      className="flex min-w-0 flex-col gap-2"
    >
      {showToolbar ? (
        <div inert={!inputEnabled}>
          <PaperToolbar
            label={label}
            tool={tool}
            onToolChange={setTool}
            color={color}
            onColorChange={setColor}
            size={size}
            onSizeChange={setSize}
            canUndo={history.undo}
            canRedo={history.redo}
            onUndo={() => engineRef.current?.undo()}
            onRedo={() => engineRef.current?.redo()}
            onClearRequest={onClearRequest}
            clearLabel={clearLabel}
            disabled={!inputEnabled}
            allowFingerWriting={allowFingerWriting}
            onAddPage={handleAddPage}
            canAddPage={effectiveLogicalHeight < clampedMaxLogical}
            background={background}
            onBackgroundChange={onBackgroundChange}
            fullscreen={fullscreen}
            onToggleFullscreen={onToggleFullscreen}
            extraActions={toolbarExtras ?? menuExtras}
          />
        </div>
      ) : null}
      {mountPad ? (
        hasCanvas2d ? (
          <InkPad
            engine="atrament"
            showToolbar={false}
            inputMode={allowFingerWriting ? "session" : "pen"}
            label={label}
            initial={initial}
            engineRef={engineRef}
            inputEnabled={inputEnabled}
            background={background}
            {...(initialHeight === undefined ? {} : { initialHeight })}
            {...(resolvedCssHeight === undefined ? {} : { paperHeight: resolvedCssHeight })}
            {...(maxDeletedPoints === undefined ? {} : { maxDeletedPoints })}
            onEngineRebuild={() => {
              setGeneration((value) => value + 1);
              onEngineRebuild?.();
            }}
            onDocChange={handleEngineDocChange}
          />
        ) : (
          <HeadlessPaperPad
            label={label}
            initial={initial}
            engineRef={engineRef}
            inputEnabled={inputEnabled}
            allowFingerWriting={allowFingerWriting}
            background={background}
            logicalHeight={effectiveLogicalHeight}
            maxDeletedPoints={maxDeletedPoints}
            onEngineRebuild={() => {
              setGeneration((value) => value + 1);
              onEngineRebuild?.();
            }}
            onDocChange={handleEngineDocChange}
          />
        )
      ) : null}
    </div>
  );
}
