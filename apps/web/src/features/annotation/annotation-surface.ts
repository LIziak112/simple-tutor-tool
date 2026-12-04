/**
 * 题干标注画布适配器（固定底图像素坐标域 + 独立矢量标注）：
 * 复用 `InkStore`、`atrament-stroke-renderer` 程序化绘制原语与 `canvas-pointer-session` 指针状态机；
 * 画布 backing store 恒为 `baseWidth × baseHeight`，旋转/缩放仅调整 CSS 映射比例，不重设位图。
 */
import {
  ANNOTATION_MAX_DELETED_POINTS,
  ANNOTATION_MAX_DELETED_STROKES,
  type AnnotationDoc,
  type AnnotationSurfaceCompatibility,
  type QuestionProcessFinish,
} from "@tutor/contract";
import type Atrament from "atrament";
import {
  anchorKeyForStroke,
  strokeBbox,
} from "@/features/annotation/annotation-anchor";
import {
  clearCanvas2d,
  createProgrammaticAtrament,
  replayScaledAtramentStroke,
} from "@/features/ink/engine/atrament-stroke-renderer";
import { type StrokeBounds, strokeBounds } from "@/features/ink/engine/bounds";
import {
  applyInkHostStyles,
  coalescedPointerEvents,
  createCanvasPointerSession,
  createOverlayInkCanvas,
  pressureOfPointer,
} from "@/features/ink/engine/canvas-pointer-session";
import { eraseHit } from "@/features/ink/engine/erase";
import { InkStore, mintStrokeId } from "@/features/ink/engine/history";
import type { InkChangeReason } from "@/features/ink/engine/surface";
import {
  asPointerKind,
  INK_ERASE_RADIUS,
  INK_LOGICAL_WIDTH,
  type InkInputMode,
  type InkPointerKind,
  type InkStroke,
  type InkStrokePoint,
  type InkToolConfig,
  resolveToolSpec,
} from "@/features/ink/engine/types";

export const ANNOTATION_CANVAS_DATA_SLOT = "annotation-canvas";
export const ANNOTATION_CANVAS_SELECTOR = `canvas[data-slot="${ANNOTATION_CANVAS_DATA_SLOT}"]`;

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export interface AnnotationSurface {
  mount(el: HTMLElement, initial?: AnnotationDoc): void;
  getDoc(): AnnotationDoc;
  finish(): void;
  setInputEnabled(enabled: boolean): void;
  setInputMode(mode: InkInputMode): void;
  load(doc: AnnotationDoc): void;
  undo(): void;
  redo(): void;
  clear(): void;
  setTool(tool: InkToolConfig): void;
  canUndo(): boolean;
  canRedo(): boolean;
  onChange(
    cb: (
      doc: AnnotationDoc,
      reason: InkChangeReason,
      finish?: QuestionProcessFinish,
    ) => void,
  ): () => void;
  destroy(): void;
}

export interface AnnotationSurfaceOptions {
  baseWidth: number;
  baseHeight: number;
  inputMode?: InkInputMode;
  inputEnabled?: boolean;
  anchorBlocks?:
    | (() => AnnotationSurfaceCompatibility["blocks"] | undefined)
    | undefined;
  reprojectedView?: {
    storedBaseWidth: number;
    storedBaseHeight: number;
    strokeToStored(
      stroke: InkStroke,
      anchorKey: string | undefined,
    ): { stroke: InkStroke; unanchored: boolean };
    strokeToView(stroke: InkStroke, anchorKey: string | undefined): InkStroke;
    pointToStored(p: { x: number; y: number }): {
      x: number;
      y: number;
      ratio: number;
    };
  };
}

function logicalToBase(baseWidth: number, value: number): number {
  return round2((value / INK_LOGICAL_WIDTH) * baseWidth);
}

export function replayAnnotationStroke(
  atrament: Atrament,
  cssPerBase: number,
  s: InkStroke,
): void {
  replayScaledAtramentStroke(atrament, cssPerBase, s);
}

export function createAnnotationSurface(
  options: AnnotationSurfaceOptions,
): AnnotationSurface {
  const {
    baseWidth,
    baseHeight,
    anchorBlocks,
    reprojectedView: view,
  } = options;
  const anchors: Record<string, string> = {};
  const store = new InkStore({
    maxDeletedPoints: ANNOTATION_MAX_DELETED_POINTS,
    maxDeletedStrokes: ANNOTATION_MAX_DELETED_STROKES,
    onTombstonesTrimmed: (trimmed) => {
      for (const tomb of trimmed) delete anchors[tomb.id];
    },
  });

  let container: HTMLElement | null = null;
  let canvas: HTMLCanvasElement | null = null;
  let atrament: Atrament | null = null;
  let ctx2d: CanvasRenderingContext2D | null = null;
  let observer: ResizeObserver | null = null;

  let tool: InkToolConfig = { type: "pen" };
  let base: {
    color: "black" | "blue" | "red";
    size: "thin" | "medium" | "thick";
  } = {
    color: "red",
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

  let reasonOverride: InkChangeReason | null = null;
  let finishCause: QuestionProcessFinish | undefined;
  const changeListeners = new Set<
    (
      doc: AnnotationDoc,
      reason: InkChangeReason,
      finish?: QuestionProcessFinish,
    ) => void
  >();

  store.subscribe(() => {
    const reason = reasonOverride ?? "stroke";
    reasonOverride = null;
    try {
      for (const cb of changeListeners) cb(getDoc(), reason, finishCause);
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

  function getDoc(): AnnotationDoc {
    return {
      version: 1,
      baseWidth: view?.storedBaseWidth ?? baseWidth,
      baseHeight: view?.storedBaseHeight ?? baseHeight,
      strokes: store.getStrokes(),
      ...(store.getDeleted().length > 0 ? { deleted: store.getDeleted() } : {}),
      ...(Object.keys(anchors).length > 0 ? { anchors: { ...anchors } } : {}),
    };
  }

  function adoptDoc(doc: AnnotationDoc): void {
    store.replace(doc.strokes, Date.now(), doc.deleted ?? []);
    for (const key of Object.keys(anchors)) delete anchors[key];
    Object.assign(anchors, doc.anchors ?? {});
  }

  function cssPerBase(): number {
    const rect = canvas?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 1;
    return rect.width / baseWidth;
  }

  function eventToBase(
    ev: { clientX: number; clientY: number },
    rect?: DOMRect | null,
  ): { x: number; y: number } {
    const r = rect ?? canvas?.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return { x: 0, y: 0 };
    const x = Math.min(
      baseWidth,
      Math.max(0, (ev.clientX - r.left) * (baseWidth / r.width)),
    );
    const y = Math.min(
      baseHeight,
      Math.max(0, (ev.clientY - r.top) * (baseHeight / r.height)),
    );
    return { x: round2(x), y: round2(y) };
  }

  function baseToCss(p: { x: number; y: number }): { x: number; y: number } {
    const rect = canvas?.getBoundingClientRect();
    const cssW = rect && rect.width > 0 ? rect.width : baseWidth;
    const cssH = rect && rect.height > 0 ? rect.height : baseHeight;
    return { x: (p.x / baseWidth) * cssW, y: (p.y / baseHeight) * cssH };
  }

  function redraw(): void {
    const a = atrament;
    if (!ctx2d || !canvas || !a) return;
    clearCanvas2d(ctx2d, canvas);
    const rect = canvas.getBoundingClientRect();
    const scale = (rect.width > 0 ? rect.width : baseWidth) / baseWidth;
    store.peekStrokes().forEach((s, i) => {
      if (pendingErase.has(i)) return;
      replayAnnotationStroke(
        a,
        scale,
        view
          ? view.strokeToView(s, s.id === undefined ? undefined : anchors[s.id])
          : s,
      );
    });
  }

  function resetLiveStrokeState(): void {
    finishCause = undefined;
    livePoints = [];
    livePrev = null;
    liveStrokeIsErase = false;
    pendingErase = new Set();
    erasePrev = undefined;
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
      }
      redraw();
    } else if (livePoints.length > 0 && liveBrush) {
      if (atrament && livePrev) atrament.endStroke(livePrev.x, livePrev.y);
      const brush = liveBrush;
      const points = livePoints;
      const strokeId = mintStrokeId();
      const rawStroke: InkStroke = {
        tool: liveTool,
        color: brush.color,
        weight: brush.weight,
        id: strokeId,
        ...(liveStartedAt > 0 ? { startedAt: liveStartedAt } : {}),
        ...(livePointerKind !== undefined ? { pointer: livePointerKind } : {}),
        points,
      };
      const bbox = strokeBbox(rawStroke);
      let anchorKey: string | undefined;
      if (bbox !== null) {
        const blocks = anchorBlocks?.();
        anchorKey =
          blocks === undefined ? undefined : anchorKeyForStroke(bbox, blocks);
      }
      const mapped = view
        ? view.strokeToStored(rawStroke, anchorKey)
        : { stroke: rawStroke, unanchored: false };
      if (anchorKey !== undefined && !mapped.unanchored) {
        anchors[strokeId] = anchorKey;
      }
      withReason("stroke", () => store.commitAdd([mapped.stroke]));
    }
    resetLiveStrokeState();
  }

  const pointerSession = createCanvasPointerSession({
    initialMode: options.inputMode ?? "auto",
    isScrollTool: () => tool.type === "scroll",
    getTargets: () => ({ container, canvas }),
    onPointerDown,
    onPointerMove,
    onAbort: abortLiveStroke,
    onCommit: commitLiveStroke,
  });

  function onPointerDown(e: PointerEvent): void {
    if (tool.type === "scroll") return;
    const { x, y } = eventToBase(e);
    const rect = canvas?.getBoundingClientRect();
    const inBounds =
      rect !== undefined &&
      rect !== null &&
      e.clientX >= rect.left &&
      e.clientY >= rect.top &&
      e.clientX <= rect.right &&
      e.clientY <= rect.bottom;
    if (!pointerSession.beginPointerDown(e, inBounds)) return;

    liveStartStamp = e.timeStamp;
    liveStartedAt = Date.now();
    livePointerKind = asPointerKind(e.pointerType);
    liveStrokeIsErase = tool.type === "eraser";

    if (liveStrokeIsErase) {
      const stored = view ? view.pointToStored({ x, y }) : { x, y, ratio: 1 };
      erasePrev = { x: stored.x, y: stored.y };
      pendingErase = new Set(
        eraseHit(
          store.peekStrokes(),
          stored.x,
          stored.y,
          logicalToBase(baseWidth, INK_ERASE_RADIUS) * stored.ratio,
        ),
      );
      redraw();
      return;
    }

    const resolved = resolveToolSpec(tool, base);
    base = resolved.base;
    liveTool = tool.type === "highlighter" ? "highlighter" : "pen";
    if (!resolved.brush) return;
    liveBrush = {
      color: resolved.brush.color,
      weight: logicalToBase(baseWidth, resolved.brush.weight),
    };
    if (!atrament) return;
    atrament.color = liveBrush.color;
    atrament.weight = liveBrush.weight * cssPerBase();
    const start = baseToCss({ x, y });
    atrament.beginStroke(start.x, start.y);
    const p = pressureOfPointer(e);
    livePrev = atrament.draw(start.x, start.y, start.x, start.y, p);
    livePoints = [{ x, y, p, t: 0 }];
  }

  function onPointerMove(e: PointerEvent): void {
    if (!pointerSession.isSampleMove(e.pointerId)) return;
    const rect = canvas?.getBoundingClientRect();
    const events = coalescedPointerEvents(e);

    let eraseView: readonly InkStroke[] | null = null;
    let eraseBoxes: Array<StrokeBounds | null> | null = null;
    if (liveStrokeIsErase) {
      eraseView = store.peekStrokes();
      eraseBoxes = eraseView.map((s) => strokeBounds(s));
    }

    const radius = logicalToBase(baseWidth, INK_ERASE_RADIUS);
    for (const ev of events) {
      const { x, y } = eventToBase(ev, rect);
      if (eraseView && eraseBoxes) {
        const stored = view ? view.pointToStored({ x, y }) : { x, y, ratio: 1 };
        const hits = eraseHit(
          eraseView,
          stored.x,
          stored.y,
          radius * stored.ratio,
          eraseBoxes,
          erasePrev,
        );
        erasePrev = { x: stored.x, y: stored.y };
        let changed = false;
        for (const h of hits) {
          if (!pendingErase.has(h)) {
            pendingErase.add(h);
            changed = true;
          }
        }
        if (changed) redraw();
        continue;
      }
      if (!atrament || !liveBrush) continue;
      const p = pressureOfPointer(ev);
      const prev = livePrev ?? baseToCss({ x, y });
      const at = baseToCss({ x, y });
      livePrev = atrament.draw(at.x, at.y, prev.x, prev.y, p);
      livePoints.push({
        x,
        y,
        p,
        t: Math.max(0, Math.round(ev.timeStamp - liveStartStamp)),
      });
    }
  }

  return {
    mount(el: HTMLElement, initial?: AnnotationDoc): void {
      container = el;
      applyInkHostStyles(el);

      canvas = createOverlayInkCanvas(ANNOTATION_CANVAS_DATA_SLOT);
      canvas.width = baseWidth;
      canvas.height = baseHeight;
      el.appendChild(canvas);

      ctx2d = canvas.getContext("2d");
      if (!ctx2d) {
        throw new Error("无法创建 canvas 2d 上下文（当前环境不支持）");
      }
      atrament = createProgrammaticAtrament(canvas);
      pointerSession.applyTouchAction();

      if (initial) {
        withReason("load", () => adoptDoc(initial));
      }
      const laidOut = () =>
        canvas !== null && canvas.offsetWidth > 0 && canvas.offsetHeight > 0;
      if (laidOut()) redraw();
      let awaitingLayout = !laidOut();

      pointerSession.bindInput(options.inputEnabled ?? true);

      observer = new ResizeObserver(() => {
        pointerSession.finish({ kind: "layoutchange" });
        if (awaitingLayout && laidOut()) {
          awaitingLayout = false;
          redraw();
        }
      });
      observer.observe(el);
    },

    getDoc,
    finish: () => pointerSession.finish({ kind: "layoutchange" }),
    setInputEnabled: (enabled) => pointerSession.bindInput(enabled),
    setInputMode: (mode) => pointerSession.setInputMode(mode),

    load(doc: AnnotationDoc): void {
      pointerSession.finish({ kind: "layoutchange" });
      withReason("load", () => adoptDoc(doc));
      redraw();
    },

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

    canUndo: () => store.canUndo(),
    canRedo: () => store.canRedo(),

    onChange(cb) {
      changeListeners.add(cb);
      return () => {
        changeListeners.delete(cb);
      };
    },

    destroy(): void {
      pointerSession.bindInput(false);
      observer?.disconnect();
      observer = null;
      changeListeners.clear();
      atrament?.destroy();
      atrament = null;
      ctx2d = null;
      canvas?.remove();
      canvas = null;
      container = null;
    },
  };
}
