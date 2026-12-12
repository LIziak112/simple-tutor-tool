/**
 * Atrament 交互式书写面适配器（页内答题区与草稿纸默认形态）：
 * 组合纯数据层 `InkStore`、程序化绘制原语 `./atrament-stroke-renderer` 与指针会话 `./canvas-pointer-session`，
 * 负责逻辑 1000 宽坐标换算、DPR≤2 自适应位图、整笔橡皮预览与 Apple Pencil 悬停笔尖圈。
 */
import type {
  InkRendering,
  NoteBackground,
  QuestionProcessFinish,
} from "@tutor/contract";
import type Atrament from "atrament";
import {
  clearCanvas2d,
  createProgrammaticAtrament,
  exportWhiteCanvasPng,
  replayAtramentStroke,
} from "./atrament-stroke-renderer";
import { type StrokeBounds, strokeBounds } from "./bounds";
import {
  applyInkHostStyles,
  coalescedPointerEvents,
  createCanvasPointerSession,
  pressureOfPointer,
} from "./canvas-pointer-session";
import { buildAtramentDoc, parseAtramentDoc } from "./doc";
import { eraseHit } from "./erase";
import { InkStore, mintStrokeId } from "./history";
import { fromLogical, toLogical, toLogicalPoint } from "./normalize";
import { NOTE_PAPER_BG_COLOR, paperBackgroundCss } from "./paper-style";
import { computeClampedCanvasBackingSize, releaseCanvasGpuMemory } from "./use-ink-canvas-surface";
import type { InkChangeReason, ToolAwareSurface } from "./surface";
import {
  asPointerKind,
  INK_DEFAULT_SMOOTHING,
  INK_ERASE_RADIUS,
  type InkDoc,
  type InkInputMode,
  type InkPenColor,
  type InkPenSize,
  type InkPointerKind,
  type InkStroke,
  type InkStrokePoint,
  type InkToolConfig,
  resolveToolSpec,
} from "./types";

export { createProgrammaticAtrament, replayAtramentStroke };

const MAX_DPR = 2;

export interface AtramentSurfaceOptions {
  store?: InkStore;
  rendering?: InkRendering;
  smoothing?: number;
  height?: number;
  inputMode?: InkInputMode;
  background?: NoteBackground;
}

const INK_CANVAS_DATA_SLOT = "ink-canvas";

export interface AtramentSurface extends ToolAwareSurface {
  setSmoothing(value: number): void;
}

function createHoverDotElement(): HTMLDivElement {
  const dot = document.createElement("div");
  dot.setAttribute("data-slot", "ink-hover");
  dot.style.position = "absolute";
  dot.style.width = "20px";
  dot.style.height = "20px";
  dot.style.borderRadius = "9999px";
  dot.style.border = "1.5px solid rgba(31, 35, 40, 0.45)";
  dot.style.background = "rgba(31, 35, 40, 0.06)";
  dot.style.transform = "translate(-50%, -50%)";
  dot.style.pointerEvents = "none";
  dot.style.display = "none";
  return dot;
}

export function createAtramentSurface(
  options: AtramentSurfaceOptions = {},
): AtramentSurface {
  const store = options.store ?? new InkStore();
  let currentSmoothing = options.smoothing ?? INK_DEFAULT_SMOOTHING;

  let container: HTMLElement | null = null;
  let canvas: HTMLCanvasElement | null = null;
  let hoverDot: HTMLDivElement | null = null;
  let atrament: Atrament | null = null;
  let ctx2d: CanvasRenderingContext2D | null = null;
  let observer: ResizeObserver | null = null;
  let cssWidth = 0;
  let cssHeight = 0;

  let tool: InkToolConfig = { type: "pen" };
  let base: { color: InkPenColor; size: InkPenSize } = {
    color: "black",
    size: "medium",
  };

  let livePoints: InkStrokePoint[] = [];
  let liveStartStamp = 0;
  let liveStartedAt = 0;
  let livePointerKind: InkPointerKind | undefined;
  let liveTool: "pen" | "highlighter" = "pen";
  let liveBrush: { color: string; weight: number } | null = null;
  let liveStrokeIsErase = false;
  let livePrev: { x: number; y: number } | null = null;
  let pendingErase = new Set<number>();
  let erasePrev: Pick<InkStrokePoint, "x" | "y"> | undefined;
  let eraseGestureView: readonly InkStroke[] | null = null;
  let eraseGestureBoxes: Array<StrokeBounds | null> | null = null;

  let reasonOverride: InkChangeReason | null = null;
  let finishCause: QuestionProcessFinish | undefined;
  const changeListeners = new Set<
    (doc: InkDoc, reason: InkChangeReason, finish?: QuestionProcessFinish) => void
  >();

  function syncStrokeCountAttr(): void {
    container?.setAttribute("data-stroke-count", String(store.peekStrokes().length));
  }

  const unsubscribeStore = store.subscribe(() => {
    syncStrokeCountAttr();
    const reason = reasonOverride ?? "stroke";
    reasonOverride = null;
    try {
      const doc = buildAtramentDoc(store);
      for (const cb of changeListeners) cb(doc, reason, finishCause);
    } finally {
      finishCause = undefined;
    }
  });

  function withReason<T>(reason: InkChangeReason, action: () => T): T {
    reasonOverride = reason;
    try {
      return action();
    } finally {
      reasonOverride = null;
    }
  }

  function eventToCss(
    ev: { clientX: number; clientY: number },
    rect?: DOMRect | null,
  ): { x: number; y: number } {
    const r = rect ?? canvas?.getBoundingClientRect();
    if (!r) return { x: 0, y: 0 };
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  }

  function applyPaperBackground(): void {
    if (!canvas) return;
    const bg = options.background;
    if (!bg || bg === "white") return;
    canvas.style.backgroundColor = NOTE_PAPER_BG_COLOR;
    canvas.style.backgroundImage = paperBackgroundCss(bg, cssWidth);
  }

  function sizeCanvas(): boolean {
    if (!container || !canvas) return false;
    const nextW = container.clientWidth || 300;
    const nextH = container.clientHeight || options.height || 200;
    const { backingWidth: nextCanvasW, backingHeight: nextCanvasH } =
      computeClampedCanvasBackingSize({
        cssWidth: nextW,
        cssHeight: nextH,
        maxDpr: MAX_DPR,
      });
    if (
      nextW === cssWidth &&
      nextH === cssHeight &&
      canvas.width === nextCanvasW &&
      canvas.height === nextCanvasH
    ) {
      return false;
    }
    cssWidth = nextW;
    cssHeight = nextH;
    canvas.width = nextCanvasW;
    canvas.height = nextCanvasH;
    applyPaperBackground();
    return true;
  }

  function redraw(): void {
    if (!ctx2d || !canvas || !atrament) return;
    clearCanvas2d(ctx2d, canvas);
    const a = atrament;
    store.peekStrokes().forEach((s, i) => {
      if (!pendingErase.has(i)) replayAtramentStroke(a, cssWidth, s);
    });
  }

  function resetLiveStrokeState(): void {
    livePoints = [];
    livePrev = null;
    liveStrokeIsErase = false;
    pendingErase = new Set();
    erasePrev = undefined;
    eraseGestureView = null;
    eraseGestureBoxes = null;
    liveStartedAt = 0;
    livePointerKind = undefined;
    finishCause = undefined;
  }

  function abortLiveStroke(): void {
    if (livePrev && atrament) atrament.endStroke(livePrev.x, livePrev.y);
    resetLiveStrokeState();
    redraw();
  }

  function commitLiveStroke(cause: QuestionProcessFinish): void {
    finishCause = cause;
    if (liveStrokeIsErase) {
      const indices = [...pendingErase];
      pendingErase.clear();
      if (indices.length > 0) {
        withReason("erase", () => store.commitErase(indices));
        redraw();
      }
    } else if (livePoints.length > 0 && liveBrush) {
      if (atrament && livePrev) atrament.endStroke(livePrev.x, livePrev.y);
      const brush = liveBrush;
      const points = livePoints;
      withReason("stroke", () =>
        store.commitAdd([
          {
            tool: liveTool,
            color: brush.color,
            weight: brush.weight,
            id: mintStrokeId(),
            ...(liveStartedAt > 0 ? { startedAt: liveStartedAt } : {}),
            ...(livePointerKind !== undefined ? { pointer: livePointerKind } : {}),
            ...(options.rendering
              ? {
                  rendering: {
                    ...options.rendering,
                    smoothing: currentSmoothing,
                  },
                }
              : {}),
            points,
          },
        ]),
      );
      redraw();
    }
    resetLiveStrokeState();
  }

  const pointerSession = createCanvasPointerSession({
    initialMode: options.inputMode ?? "auto",
    isScrollTool: () => tool.type === "scroll",
    getTargets: () => ({ container, canvas }),
    onPointerDown,
    onPointerMove,
    onPointerLeave: () => {
      if (hoverDot) hoverDot.style.display = "none";
    },
    onAbort: abortLiveStroke,
    onCommit: commitLiveStroke,
  });

  function onPointerDown(e: PointerEvent): void {
    if (tool.type === "scroll") return;
    const { x, y } = eventToCss(e);
    const inBounds = x >= 0 && y >= 0 && x <= cssWidth && y <= cssHeight;
    if (!pointerSession.beginPointerDown(e, inBounds)) return;

    liveStartStamp = e.timeStamp;
    liveStartedAt = Date.now();
    livePointerKind = asPointerKind(e.pointerType);
    liveStrokeIsErase = tool.type === "eraser";

    if (liveStrokeIsErase) {
      const lx = toLogical(cssWidth, x);
      const ly = toLogical(cssWidth, y);
      erasePrev = { x: lx, y: ly };
      eraseGestureView = store.peekStrokes();
      eraseGestureBoxes = eraseGestureView.map((s) => strokeBounds(s));
      pendingErase = new Set(
        eraseHit(
          eraseGestureView,
          lx,
          ly,
          INK_ERASE_RADIUS,
          eraseGestureBoxes,
        ),
      );
      if (pendingErase.size > 0) redraw();
      return;
    }

    const resolved = resolveToolSpec(tool, base);
    liveBrush = resolved.brush;
    base = resolved.base;
    liveTool = tool.type === "highlighter" ? "highlighter" : "pen";
    if (!liveBrush || !atrament) return;
    atrament.color = liveBrush.color;
    atrament.smoothing = currentSmoothing;
    atrament.weight = fromLogical(cssWidth, liveBrush.weight);
    atrament.beginStroke(x, y);
    const p = pressureOfPointer(e);
    livePrev = atrament.draw(x, y, x, y, p);
    livePoints = [{ ...toLogicalPoint(cssWidth, x, y), p, t: 0 }];
  }

  function onPointerMove(e: PointerEvent): void {
    if (
      hoverDot &&
      pointerSession.state().activePointerId === null &&
      e.pointerType === "pen" &&
      e.buttons === 0
    ) {
      const { x, y } = eventToCss(e);
      hoverDot.style.display = "block";
      hoverDot.style.left = `${x}px`;
      hoverDot.style.top = `${y}px`;
    }

    if (!pointerSession.isSampleMove(e.pointerId)) return;

    const rect = canvas?.getBoundingClientRect();
    const events = coalescedPointerEvents(e);

    const eraseView = liveStrokeIsErase ? (eraseGestureView ?? store.peekStrokes()) : null;
    const eraseBoxes = liveStrokeIsErase
      ? (eraseGestureBoxes ?? eraseView!.map((s) => strokeBounds(s)))
      : null;
    let eraseChanged = false;

    for (const ev of events) {
      const { x, y } = eventToCss(ev, rect);
      if (eraseView && eraseBoxes) {
        const lx = toLogical(cssWidth, x);
        const ly = toLogical(cssWidth, y);
        const hits = eraseHit(
          eraseView,
          lx,
          ly,
          INK_ERASE_RADIUS,
          eraseBoxes,
          erasePrev,
        );
        erasePrev = { x: lx, y: ly };
        for (const h of hits) {
          if (!pendingErase.has(h)) {
            pendingErase.add(h);
            eraseChanged = true;
          }
        }
        continue;
      }
      if (!atrament || !liveBrush) continue;
      const p = pressureOfPointer(ev);
      const prev = livePrev ?? { x, y };
      livePrev = atrament.draw(x, y, prev.x, prev.y, p);
      livePoints.push({
        ...toLogicalPoint(cssWidth, x, y),
        p,
        t: Math.max(0, Math.round(ev.timeStamp - liveStartStamp)),
      });
    }
    if (eraseChanged) redraw();
  }

  return {
    mount(el: HTMLElement, initial?: InkDoc): void {
      container = el;
      applyInkHostStyles(el, { positionRelative: true });

      canvas = document.createElement("canvas");
      canvas.setAttribute("data-slot", INK_CANVAS_DATA_SLOT);
      Object.assign(canvas.style, {
        position: "absolute",
        inset: "0",
        width: "100%",
        height: "100%",
        display: "block",
        cursor: "crosshair",
      });
      hoverDot = createHoverDotElement();
      el.appendChild(canvas);
      el.appendChild(hoverDot);

      sizeCanvas();
      ctx2d = canvas.getContext("2d");
      if (!ctx2d) {
        throw new Error("无法创建 canvas 2d 上下文（当前环境不支持）");
      }
      atrament = createProgrammaticAtrament(canvas);
      if (options.smoothing !== undefined) {
        atrament.smoothing = options.smoothing;
      }
      pointerSession.applyTouchAction();

      if (initial) {
        const parsedInitial = parseAtramentDoc(initial);
        withReason("load", () =>
          store.replace(
            parsedInitial.strokes,
            initial.updatedAt,
            parsedInitial.deleted,
          ),
        );
      }
      syncStrokeCountAttr();
      redraw();
      pointerSession.bindInput(true);

      observer = new ResizeObserver(() => {
        pointerSession.finish({ kind: "layoutchange" });
        if (sizeCanvas()) redraw();
      });
      observer.observe(el);
    },

    getDoc(): InkDoc<"atrament"> {
      return buildAtramentDoc(store);
    },

    setSmoothing(value): void {
      currentSmoothing = value;
      pointerSession.finish({ kind: "layoutchange" });
      if (atrament) atrament.smoothing = value;
      redraw();
    },

    load(data: InkDoc): void {
      pointerSession.finish({ kind: "layoutchange" });
      const parsedDoc = parseAtramentDoc(data);
      withReason("load", () =>
        store.replace(parsedDoc.strokes, data.updatedAt, parsedDoc.deleted),
      );
      syncStrokeCountAttr();
      redraw();
    },

    finish(): void {
      pointerSession.finish({ kind: "layoutchange" });
    },

    setInputEnabled: (enabled) => pointerSession.bindInput(enabled),

    exportPng: () => exportWhiteCanvasPng(canvas),

    undo(): void {
      pointerSession.finish({ kind: "layoutchange" });
      withReason("undo", () => store.undo());
      redraw();
    },

    redo(): void {
      pointerSession.finish({ kind: "layoutchange" });
      withReason("redo", () => store.redo());
      redraw();
    },

    clear(): void {
      pointerSession.finish({ kind: "layoutchange" });
      withReason("clear", () => store.commitClear());
      redraw();
    },

    setTool(next: InkToolConfig): void {
      tool = next;
      base = resolveToolSpec(next, base).base;
      pointerSession.applyTouchAction();
    },

    setInputMode: (mode) => pointerSession.setInputMode(mode),

    canUndo: () => store.canUndo(),
    canRedo: () => store.canRedo(),

    onChange(cb) {
      changeListeners.add(cb);
      return () => {
        changeListeners.delete(cb);
      };
    },

    destroy(): void {
      unsubscribeStore();
      pointerSession.bindInput(false);
      observer?.disconnect();
      observer = null;
      changeListeners.clear();
      atrament?.destroy();
      atrament = null;
      ctx2d = null;
      hoverDot?.remove();
      hoverDot = null;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      releaseCanvasGpuMemory(canvas);
      canvas?.remove();
      canvas = null;
      container = null;
    },
  };
}
