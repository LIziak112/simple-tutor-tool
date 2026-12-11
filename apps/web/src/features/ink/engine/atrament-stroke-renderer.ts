/**
 * Atrament 程序化笔迹绘制与 2D 画布原语（零交互式 DOM 指针监听依赖）：
 * 供实时手写适配器（`atrament-adapter`）、逐帧回放（`ink/replay/draw`）、
 * 草稿缩略图/分析图渲染（`notes/render-note`）与题干标注画布共用，
 * 避免只读重放与离屏缩略图链路拖入完整的交互式输入适配器。
 */
import Atrament from "atrament";
import { canvasToPngBlob } from "./canvas-png";
import { paintFreehandStroke } from "./freehand-paint";
import { fromLogical, fromLogicalPoint } from "./normalize";
import { NOTE_PAPER_BG_COLOR } from "./paper-style";
import { INK_DEFAULT_SMOOTHING, type InkStroke } from "./types";

const drawingCanvases = new WeakMap<Atrament, HTMLCanvasElement>();

/**
 * 构造仅用于程序化绘制的 Atrament 实例：
 * 初始化 canvas 2d 画笔状态后立即调用 `destroy()` 解绑其内置指针事件，
 * 后续统一经 `beginAtramentStroke` / `replayAtramentStroke` 驱动绘制。
 */
export function createProgrammaticAtrament(
  canvas: HTMLCanvasElement,
): Atrament {
  const atrament = new Atrament(canvas, { smoothing: INK_DEFAULT_SMOOTHING });
  drawingCanvases.set(atrament, canvas);
  atrament.destroy();
  return atrament;
}

/** 同一笔复用平滑后的上一点，按原顺序增量绘制新增线段。 */
export function beginAtramentStroke(
  atrament: Atrament,
  cssWidth: number,
  s: InkStroke,
) {
  const first = s.points[0];
  if (!first) return null;
  atrament.smoothing = s.rendering?.smoothing ?? 0.35;
  atrament.color = s.color;
  atrament.weight = fromLogical(cssWidth, s.weight);
  let prev = fromLogicalPoint(cssWidth, first.x, first.y);
  let drawn = 0;
  atrament.beginStroke(prev.x, prev.y);
  return {
    appendThrough(count: number): void {
      for (; drawn < count; drawn++) {
        const pt = s.points[drawn];
        if (!pt) break;
        const at = fromLogicalPoint(cssWidth, pt.x, pt.y);
        prev = atrament.draw(at.x, at.y, prev.x, prev.y, pt.p);
      }
    },
    end(): void {
      atrament.endStroke(prev.x, prev.y);
    },
  };
}

/** 按逻辑坐标（1000 基准宽）在 Atrament 实例或 freehand 渲染器上重放整笔。 */
export function replayAtramentStroke(
  atrament: Atrament,
  cssWidth: number,
  s: InkStroke,
): void {
  const canvas = drawingCanvases.get(atrament);
  if (s.rendering?.renderer === "freehand" && canvas) {
    const context = canvas.getContext("2d");
    if (context) {
      paintFreehandStroke(
        context,
        ((canvas.width / (canvas.offsetWidth || cssWidth)) * cssWidth) / 1000,
        s,
        s.rendering,
      );
    }
    return;
  }
  const stroke = beginAtramentStroke(atrament, cssWidth, s);
  stroke?.appendThrough(s.points.length);
  stroke?.end();
}

/** 按任意坐标域缩放系数（如底图像素 → CSS 像素比 `cssPerBase`）在 Atrament 上重放整笔。 */
export function replayScaledAtramentStroke(
  atrament: Atrament,
  scale: number,
  s: InkStroke,
): void {
  const first = s.points[0];
  if (!first) return;
  atrament.color = s.color;
  atrament.weight = s.weight * scale;
  const sx = first.x * scale;
  const sy = first.y * scale;
  atrament.beginStroke(sx, sy);
  let prev = atrament.draw(sx, sy, sx, sy, first.p);
  for (let i = 1; i < s.points.length; i++) {
    const pt = s.points[i];
    if (!pt) continue;
    prev = atrament.draw(
      pt.x * scale,
      pt.y * scale,
      prev.x,
      prev.y,
      pt.p,
    );
  }
  atrament.endStroke(prev.x, prev.y);
}

/** 重置 2D 上下文画笔合成状态（`canvas.width` 重设位图后会清空 lineCap/lineJoin）。 */
export function resetCanvas2dBrush(ctx: CanvasRenderingContext2D | null): void {
  if (!ctx) return;
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
}

/** 清空整张位图并恢复标准画笔状态。 */
export function clearCanvas2d(
  ctx: CanvasRenderingContext2D | null,
  canvas: HTMLCanvasElement | null,
): void {
  if (!ctx || !canvas) return;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.restore();
  resetCanvas2dBrush(ctx);
}

/** 将透明墨迹画布合成为固定白底 PNG Blob（旧手写作答通道导出口径）。 */
export async function exportWhiteCanvasPng(
  sourceCanvas: HTMLCanvasElement | null,
): Promise<Blob> {
  if (!sourceCanvas) throw new Error("导出失败：画布尚未挂载");
  const out = document.createElement("canvas");
  out.width = sourceCanvas.width;
  out.height = sourceCanvas.height;
  try {
    const ctx = out.getContext("2d");
    if (!ctx) throw new Error("导出失败：无法创建画布上下文");
    ctx.fillStyle = NOTE_PAPER_BG_COLOR;
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(sourceCanvas, 0, 0);
    return await canvasToPngBlob(out);
  } finally {
    out.width = 0;
    out.height = 0;
  }
}
