import type { ActiveInkStrokeSnapshot, InkKitStroke } from '@ownclass/ink-kit';

export function drawCanvasStroke(
  ctx: CanvasRenderingContext2D,
  {
    points,
    color,
    width,
    tool,
  }: {
    readonly points: readonly { readonly x: number; readonly y: number }[];
    readonly color: string;
    readonly width: number;
    readonly tool: 'pen' | 'highlighter';
  },
  pixels?: { readonly x: number; readonly y: number; readonly minimumDotRadius: number },
): void {
  const first = points[0];
  if (!first) return;
  const scaleX = pixels?.x ?? 1;
  const scaleY = pixels?.y ?? 1;
  const lineWidth = width * scaleX;
  ctx.save();
  ctx.strokeStyle = ctx.fillStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.globalAlpha = tool === 'highlighter' ? 0.35 : 1;
  ctx.beginPath();
  if (points.length === 1) {
    const radius = Math.max(pixels?.minimumDotRadius ?? 0, lineWidth / 2);
    ctx.arc(first.x * scaleX, first.y * scaleY, radius, 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.moveTo(first.x * scaleX, first.y * scaleY);
    for (let index = 1; index < points.length; index++) {
      const point = points[index]!;
      ctx.lineTo(point.x * scaleX, point.y * scaleY);
    }
    ctx.stroke();
  }
  ctx.restore();
}

export function drawInkStrokesOnCanvas(
  canvas: HTMLCanvasElement,
  strokes: readonly InkKitStroke[],
  activeStroke: ActiveInkStrokeSnapshot | null,
  logicalHeight = 400,
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const pixels = { x: canvas.width / 1000, y: canvas.height / logicalHeight, minimumDotRadius: 1 };
  for (const stroke of strokes) {
    if (!stroke.deleted) drawCanvasStroke(ctx, stroke, pixels);
  }
  if (activeStroke && activeStroke.points.length > 0) {
    const points = activeStroke.transientPoints.length
      ? [...activeStroke.points, ...activeStroke.transientPoints]
      : activeStroke.points;
    const { color, width, tool } = activeStroke;
    drawCanvasStroke(ctx, { points, color, width, tool }, pixels);
  }
}

export interface DryCanvasCache {
  draw(
    canvas: HTMLCanvasElement,
    strokes: readonly InkKitStroke[],
    activeStroke: ActiveInkStrokeSnapshot | null,
    logicalHeight?: number,
    colorMap?: ReadonlyMap<string, string>,
    cacheKey?: string,
  ): void;
  invalidate(): void;
  dispose(): void;
}

function sameStrokeList(
  a: readonly InkKitStroke[] | null,
  b: readonly InkKitStroke[],
): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function drawMappedStrokesDirect(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  strokes: readonly InkKitStroke[],
  activeStroke: ActiveInkStrokeSnapshot | null,
  logicalHeight: number,
  colorMap?: ReadonlyMap<string, string>,
): void {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const pixels = { x: canvas.width / 1000, y: canvas.height / logicalHeight, minimumDotRadius: 1 };
  for (const stroke of strokes) {
    if (stroke.deleted) continue;
    const color = colorMap ? (colorMap.get(stroke.color) ?? stroke.color) : stroke.color;
    drawCanvasStroke(ctx, color === stroke.color ? stroke : { ...stroke, color }, pixels);
  }
  if (activeStroke && activeStroke.points.length > 0) {
    const points = activeStroke.transientPoints.length
      ? [...activeStroke.points, ...activeStroke.transientPoints]
      : activeStroke.points;
    const color = colorMap ? (colorMap.get(activeStroke.color) ?? activeStroke.color) : activeStroke.color;
    drawCanvasStroke(ctx, { points, color, width: activeStroke.width, tool: activeStroke.tool }, pixels);
  }
}

/**
 * 全局单张按需共享离屏干画布：
 * - 静息态（`activeStroke === null`）直接绘制在目标画布上，并立即将共享离屏画布宽高置 0（零闲置 Retina 显存）；
 * - 仅在单块画布处于 `activeStroke !== null`（120Hz 落笔连写期）时借用唯一一张离屏干画布缓存历史笔画，
 *   消除 iPad Safari 多题长卷双倍离屏 Canvas 触顶 WebKit 显存上限导致画布静默变白的风险。
 */
let sharedDryCanvas: HTMLCanvasElement | null = null;
let sharedOwner: symbol | null = null;
let sharedStrokes: readonly InkKitStroke[] | null = null;
let sharedCacheKey = '';
let sharedWidth = 0;
let sharedHeight = 0;
let sharedLogicalHeight = 0;

function releaseSharedDryCanvas(owner: symbol): void {
  if (sharedOwner !== owner) return;
  sharedOwner = null;
  sharedStrokes = null;
  sharedCacheKey = '';
  sharedWidth = 0;
  sharedHeight = 0;
  sharedLogicalHeight = 0;
  if (sharedDryCanvas) {
    sharedDryCanvas.width = 0;
    sharedDryCanvas.height = 0;
  }
}

export function resetSharedDryCanvasForTest(): void {
  if (sharedDryCanvas) {
    sharedDryCanvas.width = 0;
    sharedDryCanvas.height = 0;
  }
  sharedDryCanvas = null;
  sharedOwner = null;
  sharedStrokes = null;
  sharedCacheKey = '';
  sharedWidth = 0;
  sharedHeight = 0;
  sharedLogicalHeight = 0;
}

export function createDryCanvasCache(): DryCanvasCache {
  const owner = Symbol('DryCanvasCacheOwner');

  return {
    draw(canvas, strokes, activeStroke, logicalHeight = 400, colorMap, cacheKey = '') {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      // 静息态或无有效湿笔画：直接落盘目标画布并归还共享离屏像素缓冲
      if (
        !activeStroke ||
        activeStroke.points.length === 0 ||
        typeof document === 'undefined' ||
        typeof ctx.drawImage !== 'function'
      ) {
        releaseSharedDryCanvas(owner);
        drawMappedStrokesDirect(ctx, canvas, strokes, activeStroke, logicalHeight, colorMap);
        return;
      }

      if (!sharedDryCanvas) {
        sharedDryCanvas = document.createElement('canvas');
      }
      const dryCtx = sharedDryCanvas.getContext('2d');
      if (!dryCtx) {
        drawMappedStrokesDirect(ctx, canvas, strokes, activeStroke, logicalHeight, colorMap);
        return;
      }

      const pixels = { x: canvas.width / 1000, y: canvas.height / logicalHeight, minimumDotRadius: 1 };
      const needsDryRedraw =
        sharedOwner !== owner ||
        !sameStrokeList(sharedStrokes, strokes) ||
        cacheKey !== sharedCacheKey ||
        canvas.width !== sharedWidth ||
        canvas.height !== sharedHeight ||
        logicalHeight !== sharedLogicalHeight;

      if (needsDryRedraw) {
        if (sharedDryCanvas.width !== canvas.width) sharedDryCanvas.width = canvas.width;
        if (sharedDryCanvas.height !== canvas.height) sharedDryCanvas.height = canvas.height;
        dryCtx.clearRect(0, 0, sharedDryCanvas.width, sharedDryCanvas.height);
        for (const stroke of strokes) {
          if (stroke.deleted) continue;
          const color = colorMap ? (colorMap.get(stroke.color) ?? stroke.color) : stroke.color;
          drawCanvasStroke(
            dryCtx,
            color === stroke.color ? stroke : { ...stroke, color },
            pixels,
          );
        }
        sharedOwner = owner;
        sharedStrokes = strokes;
        sharedCacheKey = cacheKey;
        sharedWidth = canvas.width;
        sharedHeight = canvas.height;
        sharedLogicalHeight = logicalHeight;
      }

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (sharedDryCanvas.width > 0 && sharedDryCanvas.height > 0) {
        ctx.drawImage(sharedDryCanvas, 0, 0);
      }
      const points = activeStroke.transientPoints.length
        ? [...activeStroke.points, ...activeStroke.transientPoints]
        : activeStroke.points;
      const color = colorMap ? (colorMap.get(activeStroke.color) ?? activeStroke.color) : activeStroke.color;
      drawCanvasStroke(ctx, { points, color, width: activeStroke.width, tool: activeStroke.tool }, pixels);
    },
    invalidate() {
      if (sharedOwner === owner) {
        sharedStrokes = null;
        sharedCacheKey = '';
      }
    },
    dispose() {
      releaseSharedDryCanvas(owner);
    },
  };
}
