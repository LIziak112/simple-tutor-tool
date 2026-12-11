import {
  type InkDoc,
  NOTE_IMAGE_MAX_PIXEL_DIM,
  NOTE_IMAGE_PNG_MAX_BYTES,
  type NoteCropRect,
} from "@tutor/contract";
import {
  createProgrammaticAtrament,
  replayAtramentStroke,
} from "./engine/atrament-stroke-renderer.ts";
import {
  paddedStrokeBoxesOf,
  type StrokeBounds,
  unionOfBoxes,
} from "./engine/bounds.ts";
import { canvasToPngBlob } from "./engine/canvas-png.ts";
import { NOTE_PAPER_BG_COLOR } from "./engine/paper-style.ts";
import { INK_LOGICAL_WIDTH } from "./engine/types.ts";

export interface NotePagePlan {
  pageIndex: number;
  crop: NoteCropRect;
  pixelWidth: number;
  pixelHeight: number;
}

function boxIntersectsCrop(bb: StrokeBounds, crop: NoteCropRect): boolean {
  return (
    bb.minX <= crop.x + crop.width &&
    bb.maxX >= crop.x &&
    bb.minY <= crop.y + crop.height &&
    bb.maxY >= crop.y
  );
}

function planInkSnapshotWithBoxes(
  boxes: Array<StrokeBounds | null>,
): NotePagePlan {
  const bounds = unionOfBoxes(boxes);
  const y = Math.min(0, Math.floor(bounds?.minY ?? 0));
  const height = Math.max(320, Math.ceil((bounds?.maxY ?? 0) - y + 24));
  if (!Number.isFinite(height) || height > 16384)
    throw new Error("手写纸面过长，请精简后重试保存");
  const scale = Math.min(1, 4096 / height);
  return {
    pageIndex: 0,
    crop: { x: 0, y, width: INK_LOGICAL_WIDTH, height },
    pixelWidth: Math.floor(INK_LOGICAL_WIDTH * scale),
    pixelHeight: Math.ceil(height * scale),
  };
}

/** 正式作答与随笔图片只消费固定文档，与活画布及未收笔采样隔离。 */
export function planInkSnapshot(
  doc: Extract<InkDoc, { engine: "atrament" }>,
): NotePagePlan {
  return planInkSnapshotWithBoxes(paddedStrokeBoxesOf(doc.data.strokes));
}

async function renderWhiteInkPage(
  doc: Extract<InkDoc, { engine: "atrament" }>,
  page: NotePagePlan,
  boxes: Array<StrokeBounds | null>,
): Promise<Blob> {
  const { crop, pixelWidth, pixelHeight } = page;
  if (crop.width !== INK_LOGICAL_WIDTH) {
    throw new Error(
      `裁剪区宽度必须等于逻辑纸宽 ${INK_LOGICAL_WIDTH}（当前 ${crop.width}）：渲染器仅支持整宽页`,
    );
  }
  if (
    !Number.isFinite(pixelWidth) ||
    !Number.isFinite(pixelHeight) ||
    pixelWidth < 1 ||
    pixelHeight < 1 ||
    pixelWidth > NOTE_IMAGE_MAX_PIXEL_DIM ||
    pixelHeight > NOTE_IMAGE_MAX_PIXEL_DIM
  ) {
    throw new Error(
      `像素维不合法（${pixelWidth}×${pixelHeight}，NaN/Infinity 或超出防御上限 ${NOTE_IMAGE_MAX_PIXEL_DIM}）：拒绝渲染`,
    );
  }
  if (typeof document === "undefined") {
    throw new Error("渲染手写图片需要浏览器 DOM 环境");
  }

  // Atrament 5.x 坐标换算依赖非 0 的 offsetWidth/offsetHeight，离屏节点需参与布局后在 finally 移除。
  const canvas = document.createElement("canvas");
  canvas.width = pixelWidth;
  canvas.height = pixelHeight;
  canvas.style.position = "absolute";
  canvas.style.left = "-9999px";
  canvas.style.top = "0";
  canvas.style.width = `${crop.width}px`;
  canvas.style.height = `${crop.height}px`;
  document.body.appendChild(canvas);
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("渲染失败：无法创建 canvas 2d 上下文（当前环境不支持）");
    }
    const atrament = createProgrammaticAtrament(canvas);
    ctx.fillStyle = NOTE_PAPER_BG_COLOR;
    ctx.fillRect(0, 0, pixelWidth, pixelHeight);

    for (let si = 0; si < doc.data.strokes.length; si++) {
      const s = doc.data.strokes[si];
      const bb = boxes[si];
      if (s === undefined || bb === null || bb === undefined) continue;
      if (!boxIntersectsCrop(bb, crop)) continue;
      replayAtramentStroke(atrament, INK_LOGICAL_WIDTH, {
        ...s,
        points: s.points.map((pt) => ({
          x: pt.x - crop.x,
          y: pt.y - crop.y,
          p: pt.p,
          t: pt.t,
        })),
      });
    }

    const blob = await canvasToPngBlob(canvas);
    if (blob.size > NOTE_IMAGE_PNG_MAX_BYTES) {
      throw new Error(
        `单张手写快照 PNG 超过 ${NOTE_IMAGE_PNG_MAX_BYTES / (1024 * 1024)}MiB 限额（${blob.size} 字节），请精简内容后重试`,
      );
    }
    return blob;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    canvas.remove();
  }
}

export async function renderInkSnapshot(
  doc: InkDoc,
  pageOverride?: NotePagePlan,
): Promise<Blob> {
  if (doc.engine === "excalidraw") {
    const { renderExcalidrawSnapshot } = await import(
      "./engine/excalidraw-adapter.ts"
    );
    return renderExcalidrawSnapshot(doc);
  }
  const boxes = paddedStrokeBoxesOf(doc.data.strokes);
  const page = pageOverride ?? planInkSnapshotWithBoxes(boxes);
  return renderWhiteInkPage(doc, page, boxes);
}
