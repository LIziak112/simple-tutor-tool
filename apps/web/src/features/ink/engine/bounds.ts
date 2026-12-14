/**
 * 笔迹几何共享原语（T6R.6 自 render-note/erase 收敛上提，PR-4 扩展结构化最小笔画接口）：
 * 单笔包围盒（逻辑坐标）带可选外扩 pad——erase 的命中粗筛是 pad=0 特例，
 * 渲染器、AI 材料分页与复盘长卡的「包围盒含半线宽」是 pad=weight/2 特例。
 */

/** 单笔包围盒（逻辑坐标；四向已含 pad） */
export interface StrokeBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface BoundedStrokeLike {
  readonly points: readonly { readonly x: number; readonly y: number }[];
  readonly rendering?:
    | {
        readonly renderer: string;
        readonly sizeScale: number;
      }
    | undefined;
}

export interface WeightedStrokeLike extends BoundedStrokeLike {
  readonly weight: number;
}

/**
 * 单笔包围盒（逻辑坐标）。pad 向四向外扩（如 weight/2）；空笔画返回 null。
 */
export function strokeBounds(
  stroke: BoundedStrokeLike,
  pad = 0,
): StrokeBounds | null {
  if (stroke.rendering?.renderer === "freehand") {
    pad *= stroke.rendering.sizeScale;
  }
  if (stroke.points.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const pt of stroke.points) {
    if (pt.x - pad < minX) minX = pt.x - pad;
    if (pt.y - pad < minY) minY = pt.y - pad;
    if (pt.x + pad > maxX) maxX = pt.x + pad;
    if (pt.y + pad > maxY) maxY = pt.y + pad;
  }
  return { minX, minY, maxX, maxY };
}

/**
 * 逐笔「含半线宽」包围盒数组（pad=weight/2 特例的批量投影；空笔画槽位为 null）。
 */
export function paddedStrokeBoxesOf(
  strokes: readonly WeightedStrokeLike[],
): Array<StrokeBounds | null> {
  return strokes.map((s) => strokeBounds(s, s.weight / 2));
}

/**
 * 包围盒数组的并集（空数组/全空槽位返回 null）。
 */
export function unionOfBoxes(
  boxes: ReadonlyArray<StrokeBounds | null>,
): StrokeBounds | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const b of boxes) {
    if (b === null) continue;
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  if (minX === Number.POSITIVE_INFINITY) return null;
  return { minX, minY, maxX, maxY };
}
