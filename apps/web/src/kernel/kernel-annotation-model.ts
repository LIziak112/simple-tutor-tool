import {
  type AnnotationDoc,
  annotationDocSchema,
  type HistoricalAnnotation,
  historicalAnnotationSchema,
} from '@tutor/contract';
import { z } from 'zod';
import type { EvidenceStroke } from '@/features/ink/components/ink-evidence-canvas';
import { questionInkAnchor } from './question-ink-anchors.js';

export const QUESTION_INK_SIZE = 1000;
const ANNOTATION_ERASE_RADIUS = 18;

const legacyMarkSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(['highlight', 'callout', 'underline']),
  range: z.tuple([z.number(), z.number()]),
  note: z.string().optional(),
});

const placementSchema = z.strictObject({
  key: z.string().regex(/^sha256:jcs-v1:[a-f0-9]{64}$/),
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
});
export type InkPlacement = z.infer<typeof placementSchema>;

const nativeStrokeSchema = z.strictObject({
  strokeId: z.string().min(1),
  tool: z.enum(['pen', 'highlighter']),
  color: z.string(),
  width: z.number().positive(),
  points: z
    .array(
      z.strictObject({
        x: z.number(),
        y: z.number(),
        pressure: z.number(),
        timestampMs: z.number(),
      }),
    )
    .min(1),
  layoutRevision: z.number().int().nonnegative().optional(),
  deleted: z.boolean().optional(),
});

const legacyTextDraftSchema = z.strictObject({
  anchorTargetId: z.string().min(1),
  marks: z.array(legacyMarkSchema),
});

const extensionDraftSchema = z.strictObject({
  anchorTargetId: z.string().min(1),
  marks: z.array(nativeStrokeSchema).min(1),
});

const placedStrokeSchema = nativeStrokeSchema.extend({
  placement: placementSchema.optional(),
  coordinateHeight: z.number().positive().optional(),
});
export type NativeStroke = z.infer<typeof placedStrokeSchema>;

const inkDraftSchema = z.strictObject({
  anchorTargetId: z.string().min(1),
  logicalWidth: z.literal(1000).optional(),
  marks: z.array(legacyMarkSchema).optional(),
  strokes: z.array(placedStrokeSchema),
});

export const annotationResponseSchema = z.object({
  revision: z.number().int().nonnegative(),
  draft: z.unknown(),
  historical: historicalAnnotationSchema.optional(),
  historicalIssue: z.string().optional(),
});

const nativeDraftSchema = z.strictObject({
  kind: z.literal('native'),
  revision: annotationResponseSchema.shape.revision,
  anchor: inkDraftSchema.shape.anchorTargetId,
  marks: z.array(legacyMarkSchema).optional(),
  strokes: inkDraftSchema.shape.strokes,
});

const pendingInkSchema = z.strictObject({
  draft: nativeDraftSchema,
  mutationId: z.uuid(),
});

export const storedInkSchema = z.strictObject({
  confirmed: nativeDraftSchema,
  pending: pendingInkSchema.optional(),
});

export type NativeDraft = z.infer<typeof nativeDraftSchema>;
export type PendingInk = z.infer<typeof pendingInkSchema>;
export type ReadableDraft =
  | NativeDraft
  | {
      kind: 'historical';
      revision: number;
      source: HistoricalAnnotation;
      document: AnnotationDoc;
    };
export type AnnotationState =
  | ReadableDraft
  | { kind: 'loading' | 'unavailable'; message: string };
export type AnnotationChange = {
  draft: ReadableDraft;
  payload: unknown;
  mutationId: string;
};

export function inkChange({ draft, mutationId }: PendingInk): AnnotationChange {
  return {
    draft,
    mutationId,
    payload: {
      anchorTargetId: draft.anchor,
      logicalWidth: QUESTION_INK_SIZE,
      strokes: draft.strokes,
    },
  };
}

export function mergeStrokes(
  base: NativeDraft | undefined,
  local: NativeDraft,
  remote: NativeDraft,
): NativeStroke[] {
  const original = new Set(base?.strokes.map((stroke) => stroke.strokeId));
  const localIds = new Set(local.strokes.map((stroke) => stroke.strokeId));
  const next = new Map(
    remote.strokes
      .filter(
        (stroke) =>
          !original.has(stroke.strokeId) || localIds.has(stroke.strokeId),
      )
      .map((stroke) => [stroke.strokeId, stroke]),
  );
  for (const stroke of local.strokes) {
    if (!original.has(stroke.strokeId) && !next.has(stroke.strokeId)) {
      next.set(stroke.strokeId, stroke);
    }
  }
  return [...next.values()];
}

export function readAnnotationDraft(raw: unknown, nodeId: string): AnnotationState {
  const parsed = annotationResponseSchema.safeParse(raw);
  const unavailable = {
    kind: 'unavailable',
    message: '题干圈画暂时无法读取。',
  } as const;
  if (!parsed.success) return unavailable;
  const { draft, revision, historical, historicalIssue } = parsed.data;
  if (historicalIssue) {
    return { kind: 'unavailable', message: '旧稿原底图或笔迹无法核验。' };
  }
  if (historical) {
    const document = annotationDocSchema.safeParse(draft);
    if (
      !document.success ||
      document.data.baseWidth !== historical.base.width ||
      document.data.baseHeight !== historical.base.height
    ) {
      return unavailable;
    }
    return {
      kind: 'historical',
      revision,
      source: historical,
      document: document.data,
    };
  }
  if (draft === null && revision === 0) {
    return { kind: 'native', revision, anchor: nodeId, strokes: [] };
  }
  const ink = inkDraftSchema.safeParse(draft);
  if (ink.success) {
    return {
      kind: 'native',
      revision,
      anchor: ink.data.anchorTargetId,
      strokes: ink.data.strokes,
    };
  }
  const text = legacyTextDraftSchema.safeParse(draft);
  if (text.success) {
    return {
      kind: 'native',
      revision,
      anchor: text.data.anchorTargetId,
      strokes: [],
    };
  }
  const extension = extensionDraftSchema.safeParse(draft);
  if (extension.success) {
    return {
      kind: 'native',
      revision,
      anchor: extension.data.anchorTargetId,
      strokes: extension.data.marks,
    };
  }
  return {
    kind: 'unavailable',
    message: '此格式的旧圈画无法在当前题目中回放。',
  };
}

export function measureAnchors(target: HTMLElement): {
  anchors: InkPlacement[];
  height: number;
} {
  const box = target.getBoundingClientRect();
  if (!(box.width > 0 && box.height > 0)) {
    return { anchors: [], height: QUESTION_INK_SIZE };
  }
  const scale = QUESTION_INK_SIZE / box.width;
  const height = Math.ceil(box.height * scale);
  const elements = Array.from(
    target.querySelectorAll<HTMLElement>('[data-question-ink-anchor]'),
  );
  const counts = new Map<string, number>();
  for (const element of elements) {
    const key = element.dataset['questionInkAnchor'];
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const anchors = elements.flatMap((element) => {
    const key = element.dataset['questionInkAnchor'];
    const rect = element.getBoundingClientRect();
    if (!key || counts.get(key) !== 1 || rect.width <= 0 || rect.height <= 0) {
      return [];
    }
    return [
      {
        key,
        x: (rect.left - box.left) * scale,
        y: (rect.top - box.top) * scale,
        width: rect.width * scale,
        height: rect.height * scale,
      },
    ];
  });
  anchors.push({
    key: questionInkAnchor({ itemId: target.id }, 'root', ''),
    x: 0,
    y: 0,
    width: QUESTION_INK_SIZE,
    height,
  });
  return { anchors, height };
}

function strokeCentre(points: readonly { x: number; y: number }[]) {
  let minX = points[0]?.x ?? 0;
  let maxX = minX;
  let minY = points[0]?.y ?? 0;
  let maxY = minY;
  for (const { x, y } of points) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
}

export function choosePlacement(
  target: HTMLElement,
  stroke: EvidenceStroke,
): InkPlacement | undefined {
  const centre = strokeCentre(stroke.points);
  const { anchors } = measureAnchors(target);
  return anchors.find(
    ({ x, y, width, height }) =>
      x <= centre.x &&
      centre.x <= x + width &&
      y <= centre.y &&
      centre.y <= y + height,
  );
}

export function replayStroke(
  stroke: NativeStroke,
  canvasHeight: number,
  destination?: InkPlacement,
): EvidenceStroke {
  const source = stroke.placement;
  const scaleX = source && destination ? destination.width / source.width : 1;
  const scaleY = source && destination ? destination.height / source.height : 1;
  const scale = stroke.coordinateHeight ? Math.min(scaleX, scaleY) : 1;
  const center = strokeCentre(stroke.points);
  const mapX = (x: number) =>
    source && destination
      ? destination.x +
        (center.x - source.x) * scaleX +
        (x - center.x) * (stroke.coordinateHeight ? scale : scaleX)
      : x;
  const mapY = (y: number) =>
    source && destination
      ? destination.y +
        (center.y - source.y) * scaleY +
        (y - center.y) * (stroke.coordinateHeight ? scale : scaleY)
      : (y * canvasHeight) / (stroke.coordinateHeight ?? QUESTION_INK_SIZE);
  return {
    weight: stroke.width * scale,
    tool: stroke.tool,
    color: stroke.color,
    points: stroke.points.map(({ x, y, pressure, timestampMs }) => ({
      x: mapX(x),
      y: mapY(y),
      p: pressure,
      t: timestampMs,
    })),
  };
}

function distSqToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  const t = Math.max(
    0,
    Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq),
  );
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return (px - cx) * (px - cx) + (py - cy) * (py - cy);
}

export function eraserHitsProjectedStroke(
  projected: EvidenceStroke,
  gesturePoints: readonly { x: number; y: number }[],
): boolean {
  if (projected.points.length === 0 || gesturePoints.length === 0) return false;
  const rSq = (ANNOTATION_ERASE_RADIUS + projected.weight / 2) ** 2;
  for (const gp of gesturePoints) {
    if (projected.points.length === 1) {
      const p0 = projected.points[0]!;
      if ((gp.x - p0.x) ** 2 + (gp.y - p0.y) ** 2 <= rSq) return true;
      continue;
    }
    for (let i = 1; i < projected.points.length; i += 1) {
      const prev = projected.points[i - 1]!;
      const cur = projected.points[i]!;
      if (distSqToSegment(gp.x, gp.y, prev.x, prev.y, cur.x, cur.y) <= rSq) {
        return true;
      }
    }
  }
  return false;
}
