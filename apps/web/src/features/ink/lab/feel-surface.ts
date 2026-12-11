import {
  DEFAULT_INK_PROFILE_CONFIG,
  type InkStroke,
  type InkStrokePoint,
  type NoteBackground,
} from "@tutor/contract";
import type Atrament from "atrament";
import {
  createProgrammaticAtrament,
  replayAtramentStroke,
} from "../engine/atrament-adapter";
import { strokeBounds } from "../engine/bounds";
import { canvasToPngBlob } from "../engine/canvas-png";
import { buildAtramentDoc, parseAtramentDoc } from "../engine/doc";
import { eraseHit } from "../engine/erase";
import { paintFreehandStroke } from "../engine/freehand-paint";
import { InkStore, mintStrokeId } from "../engine/history";
import {
  NOTE_PAPER_GRID_SPACING_LOGICAL,
  paperBackgroundCss,
} from "../engine/paper-style";
import {
  advancePointerMachine,
  createPointerMachineState,
  isSampleMove,
  observeStylusTouch,
  type PointerMachineEvent,
  touchActionForInput,
} from "../engine/pointer-machine";
import type { InkChangeReason, ToolAwareSurface } from "../engine/surface";
import {
  asPointerKind,
  INK_ERASE_RADIUS,
  type InkDoc,
  type InkInputMode,
  type InkPenColor,
  type InkPenSize,
  type InkPointerKind,
  type InkToolConfig,
  resolveToolSpec,
} from "../engine/types";
import {
  computeClampedCanvasBackingSize,
  releaseCanvasGpuMemory,
} from "../engine/use-ink-canvas-surface";

/** Fixed-capacity ring buffer preventing unbounded timestamp array growth during long 240Hz sessions. */
export class TimestampRingBuffer {
  private readonly buffer: Float64Array;
  private head = 0;
  private size = 0;

  constructor(private readonly capacity = 1024) {
    this.buffer = new Float64Array(Math.max(16, capacity));
  }

  push(timestampMs: number): void {
    const cap = this.buffer.length;
    if (this.size < cap) {
      this.buffer[(this.head + this.size) % cap] = timestampMs;
      this.size += 1;
    } else {
      this.buffer[this.head] = timestampMs;
      this.head = (this.head + 1) % cap;
    }
  }

  countSince(cutoffMs: number): number {
    const cap = this.buffer.length;
    while (this.size > 0 && (this.buffer[this.head] ?? 0) < cutoffMs) {
      this.head = (this.head + 1) % cap;
      this.size -= 1;
    }
    return this.size;
  }

  getLength(): number {
    return this.size;
  }

  getCapacity(): number {
    return this.buffer.length;
  }
}

/** 仅实验页使用，不改变正式作答的文档或渲染规则。 */
export interface FeelParams {
  thinning: number;
  smoothing: number;
  streamline: number;
  sizeScale: number;
  prediction: boolean;
  simulatePressure: boolean;
}
export const DEFAULT_FEEL_PARAMS: FeelParams = {
  thinning: 0.35,
  smoothing: 0.3,
  streamline: 0.15,
  sizeScale: 1,
  prediction: false,
  simulatePressure: false,
};
export interface FeelStats {
  sampleRate: number;
  renderRate: number;
  livePoints: number;
  predictionPoints: number;
  rawSeen: boolean;
  coalescedSeen: boolean;
  predictedSeen: boolean;
  renderMs: number;
}
export interface FeelSurface extends ToolAwareSurface {
  setParams(params: FeelParams): void;
  getStats(): FeelStats;
}

/** 实验渲染器复用正式输入状态机与笔画仓；预测永远留在湿墨层。 */
export function createFeelSurface(
  initialParams = DEFAULT_FEEL_PARAMS,
  options: {
    store?: InkStore;
    background?: NoteBackground;
    preserveRendering?: boolean;
  } = {},
): FeelSurface {
  const store = options.store ?? new InkStore();
  let params = { ...initialParams };
  let machine = createPointerMachineState("pen");
  let tool: InkToolConfig = { type: "pen", color: "black", size: "medium" };
  let base: { color: InkPenColor; size: InkPenSize } = {
    color: "black",
    size: "medium",
  };
  let host: HTMLElement | null = null;
  let dry: HTMLCanvasElement | null = null;
  let wet: HTMLCanvasElement | null = null;
  let dryCtx: CanvasRenderingContext2D | null = null;
  let replayBrush: Atrament | null = null;
  let wetCtx: CanvasRenderingContext2D | null = null;
  let observer: ResizeObserver | null = null;
  let width = 500;
  let height = 400;
  let enabled = true;
  let frame: number | null = null;
  let predictionTimer: ReturnType<typeof setTimeout> | null = null;
  let live: InkStroke | null = null;
  let predicted: InkStrokePoint[] = [];
  let startStamp = 0;
  let lastStamp = -Infinity;
  let liveStartedAt = 0;
  let livePointerKind: InkPointerKind | undefined;
  let pendingErase = new Set<number>();
  let erasePrev: Pick<InkStrokePoint, "x" | "y"> | undefined;
  let eraseActive = false;
  let reason: InkChangeReason = "stroke";
  const samples = new TimestampRingBuffer(1024);
  const renders = new TimestampRingBuffer(1024);
  const stats: FeelStats = {
    sampleRate: 0,
    renderRate: 0,
    livePoints: 0,
    predictionPoints: 0,
    rawSeen: false,
    coalescedSeen: false,
    predictedSeen: false,
    renderMs: 0,
  };
  let finishCause: import("@tutor/contract").QuestionProcessFinish | undefined;
  const listeners = new Set<
    (
      doc: InkDoc,
      reason: InkChangeReason,
      finish?: import("@tutor/contract").QuestionProcessFinish,
    ) => void
  >();
  const unsubscribe = store.subscribe(() => {
    const doc = buildAtramentDoc(store);
    for (const cb of listeners) cb(doc, reason, finishCause);
  });
  function change(next: InkChangeReason, action: () => void) {
    reason = next;
    try {
      action();
    } finally {
      reason = "stroke";
    }
  }
  function clear(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  function paint(
    ctx: CanvasRenderingContext2D,
    stroke: InkStroke,
    complete: boolean,
  ) {
    if (!dry || stroke.points.length === 0) return;
    const config = options.preserveRendering
      ? (stroke.rendering ?? DEFAULT_INK_PROFILE_CONFIG)
      : { ...params, renderer: "freehand" as const };
    if (config.renderer === "freehand") {
      paintFreehandStroke(ctx, dry.width / 1000, stroke, config, complete);
      return;
    }
    if (replayBrush) replayAtramentStroke(replayBrush, width, stroke);
    return;
  }
  function redrawDry() {
    if (!dry || !dryCtx) return;
    const context = dryCtx;
    clear(context, dry);
    store.peekStrokes().forEach((stroke, index) => {
      if (!pendingErase.has(index)) paint(context, stroke, true);
    });
  }
  function clearWet() {
    if (predictionTimer !== null) clearTimeout(predictionTimer);
    predictionTimer = null;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    if (wetCtx && wet) clear(wetCtx, wet);
    predicted = [];
  }
  function schedule() {
    if (frame !== null || !wet || !wetCtx) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      if (!wet || !wetCtx) return;
      const started = performance.now();
      clear(wetCtx, wet);
      if (live)
        paint(
          wetCtx,
          { ...live, points: [...live.points, ...predicted] },
          false,
        );
      stats.renderMs = performance.now() - started;
      renders.push(performance.now());
    });
  }
  function finishLive(
    discard = false,
    cause?: import("@tutor/contract").QuestionProcessFinish,
  ) {
    finishCause = cause;
    if (!discard) {
      if (eraseActive) {
        change("erase", () => store.commitErase([...pendingErase]));
      } else if (live && live.points.length > 0) {
        const stroke = live;
        change("stroke", () => store.commitAdd([stroke]));
        if (dryCtx) paint(dryCtx, stroke, true);
      }
    }
    if (eraseActive) {
      pendingErase.clear();
      redrawDry();
    }
    finishCause = undefined;
    live = null;
    erasePrev = undefined;
    eraseActive = false;
    clearWet();
  }
  function finish(event: PointerMachineEvent = { kind: "layoutchange" }) {
    const result = advancePointerMachine(machine, event);
    machine = result.state;
    for (const decision of result.decisions) {
      if (decision.action === "commit") {
        finishLive(false, decision.cause);
        if (wet?.hasPointerCapture?.(decision.pointerId))
          wet.releasePointerCapture(decision.pointerId);
      }
    }
  }
  function touchAction() {
    const action = touchActionForInput(
      machine.mode,
      machine.penObserved,
      tool.type === "scroll",
    );
    if (wet) wet.style.touchAction = action;
  }
  function point(
    event: Pick<PointerEvent, "clientX" | "clientY" | "pressure" | "timeStamp">,
    rect: DOMRect,
  ): InkStrokePoint {
    return {
      x: ((event.clientX - rect.left) / rect.width) * 1000,
      y: ((event.clientY - rect.top) / rect.width) * 1000,
      p: event.pressure > 0 ? event.pressure : 0.5,
      t: Math.max(0, event.timeStamp - startStamp),
    };
  }
  function down(event: PointerEvent) {
    if (!enabled || tool.type === "scroll" || !wet) return;
    const rect = wet.getBoundingClientRect();
    if (rect.width <= 0) return;
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const result = advancePointerMachine(machine, {
      kind: "pointerdown",
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      button: event.button,
      inBounds: x >= 0 && y >= 0 && x <= rect.width && y <= rect.height,
    });
    machine = result.state;
    touchAction();
    for (const decision of result.decisions) {
      if (decision.action === "discard") finishLive(true);
      if (decision.action === "commit") finishLive(false, decision.cause);
      if (decision.action !== "start") continue;
      startStamp = event.timeStamp;
      lastStamp = event.timeStamp;
      liveStartedAt = Date.now();
      livePointerKind = asPointerKind(event.pointerType);
      const first = point(event, rect);
      eraseActive = tool.type === "eraser";
      if (eraseActive) {
        erasePrev = first;
        pendingErase = new Set(
          eraseHit(store.peekStrokes(), first.x, first.y, INK_ERASE_RADIUS),
        );
        redrawDry();
      } else {
        const resolved = resolveToolSpec(tool, base);
        base = resolved.base;
        if (!resolved.brush) continue;
        live = {
          tool: tool.type === "highlighter" ? "highlighter" : "pen",
          ...resolved.brush,
          id: mintStrokeId(),
          ...(liveStartedAt > 0 ? { startedAt: liveStartedAt } : {}),
          ...(livePointerKind !== undefined
            ? { pointer: livePointerKind }
            : {}),
          rendering: {
            renderer: "freehand",
            smoothing: params.smoothing,
            thinning: params.thinning,
            streamline: params.streamline,
            sizeScale: params.sizeScale,
            simulatePressure: params.simulatePressure,
          },
          points: [first],
        };
        samples.push(performance.now());
        schedule();
      }
      try {
        wet.setPointerCapture(event.pointerId);
      } catch {
        /* 合成事件或浏览器不支持捕获时继续采样。 */
      }
    }
  }
  function move(event: PointerEvent) {
    if (!enabled || !wet || !isSampleMove(machine, event.pointerId)) return;
    const rect = wet.getBoundingClientRect();
    if (rect.width <= 0) return;
    const batch = event.getCoalescedEvents?.() ?? [];
    if (batch.length > 0) stats.coalescedSeen = true;
    if (event.type === "pointerrawupdate") stats.rawSeen = true;
    let changed = false;
    const eraseStrokes = eraseActive ? store.peekStrokes() : null;
    const eraseBoxes = eraseStrokes?.map((stroke) => strokeBounds(stroke));
    for (const sample of batch.length > 0 ? batch : [event]) {
      const next = point(sample, rect);
      const previous = live?.points.at(-1);
      if (
        sample.timeStamp < lastStamp ||
        (sample.timeStamp === lastStamp &&
          previous?.x === next.x &&
          previous.y === next.y &&
          previous.p === next.p)
      )
        continue;
      lastStamp = sample.timeStamp;
      if (eraseStrokes && eraseBoxes) {
        for (const hit of eraseHit(
          eraseStrokes,
          next.x,
          next.y,
          INK_ERASE_RADIUS,
          eraseBoxes,
          erasePrev,
        )) {
          if (!pendingErase.has(hit)) {
            pendingErase.add(hit);
            changed = true;
          }
        }
        erasePrev = next;
      } else if (live) {
        live.points.push(next);
        samples.push(performance.now());
        changed = true;
      }
    }
    if (eraseActive) {
      if (changed) redrawDry();
      return;
    }
    if (event.type === "pointermove") {
      if (predictionTimer !== null) clearTimeout(predictionTimer);
      predictionTimer = null;
      const previousPrediction = predicted.length;
      predicted = params.prediction
        ? (event.getPredictedEvents?.() ?? [])
            .filter(
              (p) =>
                p.timeStamp > lastStamp && p.timeStamp <= event.timeStamp + 32,
            )
            .slice(0, 8)
            .map((p) => point(p, rect))
            .filter(
              (p) =>
                p.x >= 0 &&
                p.x <= 1000 &&
                p.y >= 0 &&
                p.y <= (height / width) * 1000,
            )
        : [];
      if (predicted.length > 0) stats.predictedSeen = true;
      if (predicted.length > 0)
        predictionTimer = setTimeout(() => {
          predictionTimer = null;
          predicted = [];
          schedule();
        }, 32);
      changed ||= previousPrediction > 0 || predicted.length > 0;
    } else if (changed) {
      predicted = [];
      if (predictionTimer !== null) clearTimeout(predictionTimer);
      predictionTimer = null;
    }
    if (changed) schedule();
  }
  const up = (e: PointerEvent) =>
    finish({ kind: "pointerup", pointerId: e.pointerId });
  const cancel = (e: PointerEvent) =>
    finish({ kind: "pointercancel", pointerId: e.pointerId });
  const lost = (e: PointerEvent) =>
    finish({ kind: "lostpointercapture", pointerId: e.pointerId });
  const blur = () => finish({ kind: "blur" });
  const visibility = () => {
    if (document.visibilityState === "hidden") blur();
  };
  const prevent = (event: Event) => event.preventDefault();
  function touch(event: TouchEvent) {
    for (const list of [event.changedTouches, event.touches]) {
      if (!list) continue;
      for (const item of Array.from(list)) {
        if ((item as Touch & { touchType?: string }).touchType === "stylus") {
          machine = observeStylusTouch(machine);
          touchAction();
          event.preventDefault();
          return;
        }
      }
    }
  }
  const bindings: Array<[string, EventListener]> = [
    ["pointerdown", down as EventListener],
    ["pointermove", move as EventListener],
    ["pointerrawupdate", move as EventListener],
    ["pointerup", up as EventListener],
    ["pointercancel", cancel as EventListener],
    ["lostpointercapture", lost as EventListener],
    ["touchstart", touch as EventListener],
    ["touchmove", touch as EventListener],
    ["contextmenu", prevent],
    ["selectstart", prevent],
  ];
  function resize() {
    if (!host || !dry || !wet) return;
    const nextWidth = host.clientWidth || 500;
    const nextHeight = host.clientHeight || 400;
    const { backingWidth: pixelWidth, backingHeight: pixelHeight } =
      computeClampedCanvasBackingSize({
        cssWidth: nextWidth,
        cssHeight: nextHeight,
        maxDpr: 2,
      });
    width = nextWidth;
    height = nextHeight;
    if (dry) {
      dry.style.backgroundImage = paperBackgroundCss(
        options.background ?? "white",
        width,
      );
      dry.style.backgroundSize = `${(NOTE_PAPER_GRID_SPACING_LOGICAL * width) / 1000}px ${(NOTE_PAPER_GRID_SPACING_LOGICAL * width) / 1000}px`;
    }
    if (dry.width === pixelWidth && dry.height === pixelHeight) return;
    finish();
    for (const canvas of [dry, wet]) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    redrawDry();
  }
  return {
    mount(element, initial) {
      host = element;
      host.style.position = "relative";
      host.style.userSelect = "none";
      host.style.setProperty("-webkit-touch-callout", "none");
      dry = document.createElement("canvas");
      wet = document.createElement("canvas");
      dry.dataset.slot = "feel-dry";
      wet.dataset.slot = "feel-wet";
      for (const canvas of [dry, wet]) {
        Object.assign(canvas.style, {
          position: "absolute",
          inset: "0",
          width: "100%",
          height: "100%",
          display: "block",
        });
        host.append(canvas);
      }
      dry.style.pointerEvents = "none";
      dryCtx = dry.getContext("2d");
      if (options.preserveRendering)
        replayBrush = createProgrammaticAtrament(dry);
      wetCtx = wet.getContext("2d");
      if (!dryCtx || !wetCtx) throw new Error("浏览器无法创建手写画布");
      if (initial) {
        const parsedInitial = parseAtramentDoc(initial);
        store.replace(
          parsedInitial.strokes,
          initial.updatedAt,
          parsedInitial.deleted,
        );
      }
      resize();
      redrawDry();
      touchAction();
      for (const [name, listener] of bindings)
        wet.addEventListener(name, listener, { passive: false });
      window.addEventListener("blur", blur);
      document.addEventListener("visibilitychange", visibility);
      observer = new ResizeObserver(resize);
      observer.observe(host);
    },
    getDoc: () => buildAtramentDoc(store),
    load(doc) {
      finish();
      const parsedDoc = parseAtramentDoc(doc);
      change("load", () =>
        store.replace(parsedDoc.strokes, doc.updatedAt, parsedDoc.deleted),
      );
      redrawDry();
    },
    finish: () => finish(),
    setInputEnabled(next) {
      if (!next) finish();
      enabled = next;
      if (wet) wet.style.pointerEvents = next ? "auto" : "none";
    },
    setInputMode(mode: InkInputMode) {
      finish();
      machine = { ...machine, mode };
      touchAction();
    },
    setTool(next) {
      finish();
      tool = next;
      base = resolveToolSpec(next, base).base;
      touchAction();
    },
    setParams(next) {
      finish();
      params = { ...next };
      redrawDry();
    },
    undo() {
      finish();
      change("undo", () => store.undo());
      redrawDry();
    },
    redo() {
      finish();
      change("redo", () => store.redo());
      redrawDry();
    },
    clear() {
      finish();
      change("clear", () => store.commitClear());
      redrawDry();
    },
    canUndo: () => store.canUndo(),
    canRedo: () => store.canRedo(),
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getStats() {
      const cutoff = performance.now() - 1000;
      return {
        ...stats,
        sampleRate: samples.countSince(cutoff),
        renderRate: renders.countSince(cutoff),
        livePoints: live?.points.length ?? 0,
        predictionPoints: predicted.length,
      };
    },
    async exportPng() {
      finish();
      if (!dry) throw new Error("画布尚未就绪");
      const output = document.createElement("canvas");
      output.width = dry.width;
      output.height = dry.height;
      try {
        const ctx = output.getContext("2d");
        if (!ctx) throw new Error("导出图片失败");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, output.width, output.height);
        ctx.drawImage(dry, 0, 0);
        return await canvasToPngBlob(output);
      } finally {
        output.width = 0;
        output.height = 0;
        releaseCanvasGpuMemory(output);
      }
    },
    destroy() {
      finish();
      clearWet();
      observer?.disconnect();
      replayBrush?.destroy();
      replayBrush = null;
      unsubscribe();
      listeners.clear();
      if (wet)
        for (const [name, listener] of bindings)
          wet.removeEventListener(name, listener);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", visibility);
      if (dry) {
        dry.width = 0;
        dry.height = 0;
      }
      if (wet) {
        wet.width = 0;
        wet.height = 0;
      }
      releaseCanvasGpuMemory(dry);
      releaseCanvasGpuMemory(wet);
      dry?.remove();
      wet?.remove();
      dry = null;
      wet = null;
      dryCtx = null;
      wetCtx = null;
      host = null;
    },
  };
}
