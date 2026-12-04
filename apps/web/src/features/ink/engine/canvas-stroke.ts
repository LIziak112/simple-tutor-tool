import type { ActiveInkStrokeSnapshot, InkKitStroke } from '@ownclass/ink-kit';

export function drawCanvasStroke(
  ctx: CanvasRenderingContext2D,
  { points, color, width, tool }: {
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
