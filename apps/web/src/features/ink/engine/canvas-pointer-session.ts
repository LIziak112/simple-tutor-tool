/**
 * 手写与圈画画布共用的指针生命周期会话：
 * 统一封装 `PointerMachine` 决策、PointerCapture 获取与安全释放、
 * `touchstart`/`touchmove` 触控笔识别防原生滚动、窗口失焦/切后台收笔与 `touch-action` 同步。
 * 遵循手写画布红线：严禁在宿主祖先设置 `transform`/`filter`/`backdrop-filter`/`contain`。
 */
import type { QuestionProcessFinish } from "@tutor/contract";
import {
  advancePointerMachine,
  createPointerMachineState,
  isSampleMove,
  observeStylusTouch,
  type PointerMachineEvent,
  type PointerMachineState,
  touchActionForInput,
} from "./pointer-machine";
import type { InkInputMode } from "./types";

/** 压力规整：0 或未上报压感统一视为中性压感 0.5。 */
export function pressureOfPointer(ev: PointerEvent): number {
  return ev.pressure > 0 ? ev.pressure : 0.5;
}

/** 提取高频合并采样事件；环境不支持或返回空数组时回退至原事件本身。 */
export function coalescedPointerEvents(ev: PointerEvent): readonly PointerEvent[] {
  if (typeof ev.getCoalescedEvents === "function") {
    const coalesced = ev.getCoalescedEvents();
    if (coalesced.length > 0) return coalesced;
  }
  return [ev];
}

/** 初始化书写宿主容器防误触样式（不设置任何创建包含块的滤镜/变换属性）。 */
export function applyInkHostStyles(
  el: HTMLElement,
  options?: { positionRelative?: boolean },
): void {
  if (options?.positionRelative) el.style.position = "relative";
  el.style.overflow = "hidden";
  el.style.userSelect = "none";
  el.style.setProperty("-webkit-user-select", "none");
  el.style.setProperty("-webkit-touch-callout", "none");
}

/** 创建铺满宿主的绝对定位透明书写画布。 */
export function createOverlayInkCanvas(dataSlot: string): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("data-slot", dataSlot);
  canvas.style.position = "absolute";
  canvas.style.inset = "0";
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.style.display = "block";
  canvas.style.cursor = "crosshair";
  return canvas;
}

function anyStylusTouch(
  touches: TouchList | Array<{ touchType?: string }> | undefined,
): boolean {
  if (touches === undefined) return false;
  for (let i = 0; i < touches.length; i++) {
    if (touches[i]?.touchType === "stylus") return true;
  }
  return false;
}

export interface CanvasPointerSessionConfig {
  initialMode: InkInputMode;
  isScrollTool: () => boolean;
  getTargets: () => {
    container: HTMLElement | null;
    canvas: HTMLCanvasElement | null;
  };
  onPointerDown: (e: PointerEvent) => void;
  onPointerMove: (e: PointerEvent) => void;
  onPointerLeave?: () => void;
  onAbort: () => void;
  onCommit: (cause: QuestionProcessFinish) => void;
}

export interface CanvasPointerSession {
  state(): Readonly<PointerMachineState>;
  setInputMode(mode: InkInputMode): void;
  applyTouchAction(): void;
  beginPointerDown(e: PointerEvent, inBounds: boolean): boolean;
  isSampleMove(pointerId: number): boolean;
  finish(event: PointerMachineEvent): void;
  bindInput(enabled: boolean): void;
}

export function createCanvasPointerSession(
  config: CanvasPointerSessionConfig,
): CanvasPointerSession {
  let machine: PointerMachineState = createPointerMachineState(
    config.initialMode,
  );
  let lastTouchAction: "pan-y" | "none" | null = null;
  let inputBound = false;

  function applyTouchAction(): void {
    const mode = touchActionForInput(
      machine.mode,
      machine.penObserved,
      config.isScrollTool(),
    );
    if (mode === lastTouchAction) return;
    lastTouchAction = mode;
    const { container, canvas } = config.getTargets();
    if (canvas) canvas.style.touchAction = mode;
    if (container) container.style.touchAction = mode;
  }

  function finish(event: PointerMachineEvent): void {
    const r = advancePointerMachine(machine, event);
    machine = r.state;
    const { canvas } = config.getTargets();
    for (const d of r.decisions) {
      if (d.action === "commit") {
        config.onCommit(d.cause);
        try {
          if (canvas?.hasPointerCapture?.(d.pointerId)) {
            canvas.releasePointerCapture(d.pointerId);
          }
        } catch {
          // 指针捕获可能已由浏览器提前释放
        }
      }
    }
  }

  function beginPointerDown(e: PointerEvent, inBounds: boolean): boolean {
    const r = advancePointerMachine(machine, {
      kind: "pointerdown",
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      button: e.button,
      inBounds,
    });
    machine = r.state;
    let started = false;
    for (const d of r.decisions) {
      if (d.action === "discard") config.onAbort();
      if (d.action === "commit") config.onCommit(d.cause);
      if (d.action === "start") started = true;
    }
    applyTouchAction();
    if (!started) return false;
    try {
      config.getTargets().canvas?.setPointerCapture(e.pointerId);
    } catch {
      // 未聚焦画布抛错时忽略，后续事件仍正常派发
    }
    return true;
  }

  const onPointerUp = (e: PointerEvent): void =>
    finish({ kind: "pointerup", pointerId: e.pointerId });
  const onPointerCancel = (e: PointerEvent): void =>
    finish({ kind: "pointercancel", pointerId: e.pointerId });
  const onLostPointerCapture = (e: PointerEvent): void =>
    finish({ kind: "lostpointercapture", pointerId: e.pointerId });
  const onWindowBlur = (): void => finish({ kind: "blur" });
  const onVisibilityChange = (): void => {
    if (document.hidden) finish({ kind: "blur" });
  };
  const onTouchStart = (e: TouchEvent): void => {
    if (!anyStylusTouch(e.changedTouches) && !anyStylusTouch(e.touches)) return;
    machine = observeStylusTouch(machine);
    applyTouchAction();
    e.preventDefault();
  };
  const onTouchMove = (e: TouchEvent): void => {
    if (anyStylusTouch(e.changedTouches) || anyStylusTouch(e.touches)) {
      e.preventDefault();
    }
  };
  const onPreventDefault = (e: Event): void => e.preventDefault();

  function bindInput(enabled: boolean): void {
    const { canvas } = config.getTargets();
    if (!canvas) return;
    canvas.dataset.inputEnabled = String(enabled);
    canvas.style.pointerEvents = enabled ? "auto" : "none";
    if (inputBound === enabled) return;
    inputBound = enabled;
    if (enabled) {
      canvas.addEventListener("pointerdown", config.onPointerDown);
      canvas.addEventListener("pointermove", config.onPointerMove);
      canvas.addEventListener("pointerup", onPointerUp);
      canvas.addEventListener("pointercancel", onPointerCancel);
      canvas.addEventListener("lostpointercapture", onLostPointerCapture);
      if (config.onPointerLeave) {
        canvas.addEventListener("pointerleave", config.onPointerLeave);
      }
      canvas.addEventListener("touchstart", onTouchStart, { passive: false });
      canvas.addEventListener("touchmove", onTouchMove, { passive: false });
      canvas.addEventListener("contextmenu", onPreventDefault);
      canvas.addEventListener("selectstart", onPreventDefault);
      window.addEventListener("blur", onWindowBlur);
      document.addEventListener("visibilitychange", onVisibilityChange);
      applyTouchAction();
    } else {
      finish({ kind: "layoutchange" });
      config.onPointerLeave?.();
      canvas.removeEventListener("pointerdown", config.onPointerDown);
      canvas.removeEventListener("pointermove", config.onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerCancel);
      canvas.removeEventListener("lostpointercapture", onLostPointerCapture);
      if (config.onPointerLeave) {
        canvas.removeEventListener("pointerleave", config.onPointerLeave);
      }
      canvas.removeEventListener("touchstart", onTouchStart);
      canvas.removeEventListener("touchmove", onTouchMove);
      canvas.removeEventListener("contextmenu", onPreventDefault);
      canvas.removeEventListener("selectstart", onPreventDefault);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  }

  return {
    state: () => machine,
    setInputMode(mode: InkInputMode): void {
      machine = { ...machine, mode };
      applyTouchAction();
    },
    applyTouchAction,
    beginPointerDown,
    isSampleMove: (pointerId: number) => isSampleMove(machine, pointerId),
    finish,
    bindInput,
  };
}
