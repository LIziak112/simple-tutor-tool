import { MAX_DELETED_POINTS } from '@ownclass/ink-kit';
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
const NEARBY_ANCHOR_MARGIN_LOGICAL = 32;

export const annotationSyncStatusSchema = z.enum(['synced', 'pending', 'failed', 'denied']);
export type AnnotationSyncStatus = z.infer<typeof annotationSyncStatusSchema>;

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
  syncStatus: annotationSyncStatusSchema.optional(),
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

/**
 * 服务端已确认版本后的软删除笔迹阈值压实：
 * 仅在服务端成功返回新 `revision` 后对超出点数预算的最老已删除笔迹按 FIFO 回收，
 * 确保未确认冲突合并期间所有 `deleted: true` 删除记录完整保留、绝不复活。
 */
export function compactConfirmedNativeStrokes(
  strokes: readonly NativeStroke[],
  maxDeletedPoints = MAX_DELETED_POINTS,
): NativeStroke[] {
  let deletedPoints = 0;
  for (const stroke of strokes) {
    if (stroke.deleted) deletedPoints += stroke.points.length;
  }
  if (deletedPoints <= maxDeletedPoints) return [...strokes];
  const evicted = new Set<string>();
  for (const stroke of strokes) {
    if (!stroke.deleted) continue;
    if (deletedPoints <= maxDeletedPoints) break;
    evicted.add(stroke.strokeId);
    deletedPoints -= stroke.points.length;
  }
  return strokes.filter((stroke) => !evicted.has(stroke.strokeId));
}

/**
 * 并发版本冲突三路合并：
 * 同一 `strokeId` 只要在 `local` 或 `remote` 任一侧标记为 `deleted: true`，
 * 删除状态必定胜出，彻底杜绝擦除或清空后的远端笔迹复活。
 */
export function mergeStrokes(
  base: NativeDraft | undefined,
  local: NativeDraft,
  remote: NativeDraft,
): NativeStroke[] {
  const original = new Set(base?.strokes.map((stroke) => stroke.strokeId));
  const localById = new Map(local.strokes.map((stroke) => [stroke.strokeId, stroke]));
  const next = new Map<string, NativeStroke>();

  for (const remoteStroke of remote.strokes) {
    const localStroke = localById.get(remoteStroke.strokeId);
    if (original.has(remoteStroke.strokeId) && !localStroke) {
      continue;
    }
    if (remoteStroke.deleted === true) {
      next.set(remoteStroke.strokeId, remoteStroke);
    } else if (localStroke?.deleted === true) {
      next.set(remoteStroke.strokeId, localStroke);
    } else {
      next.set(remoteStroke.strokeId, remoteStroke);
    }
  }

  for (const localStroke of local.strokes) {
    const existing = next.get(localStroke.strokeId);
    if (!existing) {
      if (!original.has(localStroke.strokeId) || localStroke.deleted === true) {
        next.set(localStroke.strokeId, localStroke);
      }
    } else if (localStroke.deleted === true && existing.deleted !== true) {
      next.set(localStroke.strokeId, localStroke);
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

export function canonicalAnnotationRootId(target: HTMLElement): string {
  const explicit = target.dataset['questionInkRoot']?.trim();
  if (explicit) return explicit;
  if (target.id.startsWith('grade-annotation-target-')) {
    return `question-annotation-target-${target.id.slice('grade-annotation-target-'.length)}`;
  }
  return target.id;
}

export interface MeasuredQuestionAnchors {
  anchors: InkPlacement[];
  fallbackAnchors?: InkPlacement[];
  height: number;
}

export function measureAnchors(target: HTMLElement): MeasuredQuestionAnchors {
  const box = target.getBoundingClientRect();
  if (!(box.width > 0 && box.height > 0)) {
    return { anchors: [], fallbackAnchors: [], height: QUESTION_INK_SIZE };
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
  const canonicalRootId = canonicalAnnotationRootId(target);
  const rootKey = questionInkAnchor({ itemId: canonicalRootId }, 'root', '');
  anchors.push({
    key: rootKey,
    x: 0,
    y: 0,
    width: QUESTION_INK_SIZE,
    height,
  });

  const primaryKeys = new Set(anchors.map((a) => a.key));
  const fallbackElements = Array.from(
    target.querySelectorAll<HTMLElement>('[data-question-ink-fallback-anchor]'),
  );
  const fallbackCounts = new Map<string, number>();
  for (const element of fallbackElements) {
    const raw = element.dataset['questionInkFallbackAnchor'] ?? '';
    for (const token of raw.split(/\s+/)) {
      if (token) fallbackCounts.set(token, (fallbackCounts.get(token) ?? 0) + 1);
    }
  }
  const fallbackAnchors: InkPlacement[] = [];
  for (const element of fallbackElements) {
    const raw = element.dataset['questionInkFallbackAnchor'] ?? '';
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    for (const token of raw.split(/\s+/)) {
      if (!token || primaryKeys.has(token) || fallbackCounts.get(token) !== 1) continue;
      fallbackAnchors.push({
        key: token,
        x: (rect.left - box.left) * scale,
        y: (rect.top - box.top) * scale,
        width: rect.width * scale,
        height: rect.height * scale,
      });
    }
  }
  if (target.id && target.id !== canonicalRootId) {
    const rawRootKey = questionInkAnchor({ itemId: target.id }, 'root', '');
    if (!primaryKeys.has(rawRootKey)) {
      fallbackAnchors.push({
        key: rawRootKey,
        x: 0,
        y: 0,
        width: QUESTION_INK_SIZE,
        height,
      });
    }
  }

  return { anchors, fallbackAnchors, height };
}

function strokeBounds(points: readonly { x: number; y: number }[]) {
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
  return {
    minX,
    maxX,
    minY,
    maxY,
    cx: (minX + maxX) / 2,
    cy: (minY + maxY) / 2,
  };
}

function strokeCentre(points: readonly { x: number; y: number }[]) {
  const { cx, cy } = strokeBounds(points);
  return { x: cx, y: cy };
}

function rectContainsAnchor(outer: InkPlacement, inner: InkPlacement): boolean {
  const eps = 0.5;
  return (
    outer.x <= inner.x + eps &&
    outer.y <= inner.y + eps &&
    outer.x + outer.width >= inner.x + inner.width - eps &&
    outer.y + outer.height >= inner.y + inner.height - eps &&
    outer.width * outer.height > inner.width * inner.height + 1
  );
}

interface AnchorCandidateScore {
  readonly anchor: InkPlacement;
  readonly overlapArea: number;
  readonly strokeCoverage: number;
  readonly anchorArea: number;
  readonly containsCenter: boolean;
  readonly centerDistSq: number;
  readonly rectDistSq: number;
}

function scoreAnchorCandidate(
  anchor: InkPlacement,
  sMinX: number,
  sMinY: number,
  sMaxX: number,
  sMaxY: number,
  strokeArea: number,
  cx: number,
  cy: number,
): AnchorCandidateScore {
  const ix = Math.max(0, Math.min(sMaxX, anchor.x + anchor.width) - Math.max(sMinX, anchor.x));
  const iy = Math.max(0, Math.min(sMaxY, anchor.y + anchor.height) - Math.max(sMinY, anchor.y));
  const overlapArea = ix * iy;
  const strokeCoverage = strokeArea > 0 ? overlapArea / strokeArea : 0;
  const anchorArea = anchor.width * anchor.height;
  const containsCenter =
    anchor.x <= cx &&
    cx <= anchor.x + anchor.width &&
    anchor.y <= cy &&
    cy <= anchor.y + anchor.height;
  const acx = anchor.x + anchor.width / 2;
  const acy = anchor.y + anchor.height / 2;
  const centerDistSq = (acx - cx) ** 2 + (acy - cy) ** 2;
  const dx = Math.max(0, anchor.x - cx, cx - (anchor.x + anchor.width));
  const dy = Math.max(0, anchor.y - cy, cy - (anchor.y + anchor.height));
  const rectDistSq = dx * dx + dy * dy;
  return {
    anchor,
    overlapArea,
    strokeCoverage,
    anchorArea,
    containsCenter,
    centerDistSq,
    rectDistSq,
  };
}

/**
 * 最优锚点匹配（`A-D3`）：
 * 1. 计算膨胀线宽后的笔迹包围盒与各候选锚点的交集面积、笔迹覆盖率与包含关系；
 * 2. 若外层包裹容器包含内层子块且内层子块已承载该笔迹主要覆盖面积（`>= 45%` 或含中心且 `>= 25%`），
 *    剔除外层大容器抢锚，优先命中最小内层具体块；
 * 3. 在非被支配候选块中按最大包围盒重叠 -> 含中心点 -> 最小锚点面积 -> 最近中心距离择优；
 * 4. 无直接交集时，若紧邻具体锚点边缘（`<= 32` 逻辑像素）则吸附最近锚点，否则回退 `root` 锚点。
 */
export function choosePlacement(
  target: HTMLElement,
  stroke: EvidenceStroke,
): InkPlacement | undefined {
  const { anchors } = measureAnchors(target);
  if (anchors.length === 0) return undefined;

  const { minX, maxX, minY, maxY, cx, cy } = strokeBounds(stroke.points);
  const pad = Math.max(1, (stroke.weight || 4) / 2);
  const sMinX = minX - pad;
  const sMaxX = maxX + pad;
  const sMinY = minY - pad;
  const sMaxY = maxY + pad;
  const strokeArea = Math.max(1, (sMaxX - sMinX) * (sMaxY - sMinY));

  const rootKey = questionInkAnchor({ itemId: canonicalAnnotationRootId(target) }, 'root', '');
  const specificAnchors = anchors.filter((a) => a.key !== rootKey);
  const rootAnchor = anchors.find((a) => a.key === rootKey);

  const scoredSpecific = specificAnchors.map((a) =>
    scoreAnchorCandidate(a, sMinX, sMinY, sMaxX, sMaxY, strokeArea, cx, cy),
  );
  const overlapping = scoredSpecific.filter((c) => c.overlapArea > 0);

  if (overlapping.length > 0) {
    const nonDominated = overlapping.filter(
      (candidate) =>
        !overlapping.some(
          (inner) =>
            inner !== candidate &&
            rectContainsAnchor(candidate.anchor, inner.anchor) &&
            (inner.strokeCoverage >= 0.45 || (inner.containsCenter && inner.strokeCoverage >= 0.25)),
        ),
    );
    const pool = nonDominated.length > 0 ? nonDominated : overlapping;
    pool.sort((a, b) => {
      if (Math.abs(b.strokeCoverage - a.strokeCoverage) > 0.02) {
        return b.overlapArea - a.overlapArea;
      }
      if (a.containsCenter !== b.containsCenter) {
        return a.containsCenter ? -1 : 1;
      }
      if (Math.abs(a.anchorArea - b.anchorArea) > 1) {
        return a.anchorArea - b.anchorArea;
      }
      return a.centerDistSq - b.centerDistSq;
    });
    return pool[0]?.anchor;
  }

  const nearby = scoredSpecific
    .filter((c) => c.rectDistSq <= NEARBY_ANCHOR_MARGIN_LOGICAL ** 2)
    .sort((a, b) => a.rectDistSq - b.rectDistSq || a.anchorArea - b.anchorArea || a.centerDistSq - b.centerDistSq);
  if (nearby[0]) {
    return nearby[0].anchor;
  }

  if (rootAnchor) {
    const rootScore = scoreAnchorCandidate(rootAnchor, sMinX, sMinY, sMaxX, sMaxY, strokeArea, cx, cy);
    if (rootScore.overlapArea > 0 || rootScore.containsCenter) {
      return rootAnchor;
    }
  }

  const allScored = anchors
    .map((a) => scoreAnchorCandidate(a, sMinX, sMinY, sMaxX, sMaxY, strokeArea, cx, cy))
    .sort((a, b) => a.rectDistSq - b.rectDistSq || a.centerDistSq - b.centerDistSq);
  return allScored[0]?.anchor;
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

export interface SaveNodeAnnotationWithConflictMergeInput {
  readonly client: Pick<
    import('@ownclass/web-sdk').OwnClassKernelClient,
    'saveNodeAnnotation' | 'getNodeAnnotation'
  >;
  readonly runId: import('@learning-kernel/core').RunId;
  readonly nodeId: string;
  readonly change: AnnotationChange;
  readonly confirmed?: NativeDraft | undefined;
  readonly signal: AbortSignal;
  readonly isAborted?: (() => boolean) | undefined;
  readonly resolveDesiredChangeOnConflict?: (() => AnnotationChange) | undefined;
  readonly onConflictRebased?:
    | ((remote: NativeDraft, rebasedChange: AnnotationChange) => Promise<void> | void)
    | undefined;
}

export async function saveNodeAnnotationWithConflictMerge(
  input: SaveNodeAnnotationWithConflictMergeInput,
): Promise<{
  readonly result: Awaited<ReturnType<import('@ownclass/web-sdk').OwnClassKernelClient['saveNodeAnnotation']>>;
  readonly change: AnnotationChange;
  readonly confirmed: NativeDraft | undefined;
  readonly aborted: boolean;
}> {
  let change = input.change;
  let confirmed = input.confirmed;
  const send = (next: AnnotationChange) =>
    input.client.saveNodeAnnotation(
      {
        runId: input.runId,
        nodeId: input.nodeId,
        mutationId: next.mutationId,
        expectedRevision: next.draft.revision,
        draft: next.payload,
      },
      input.signal,
    );

  let result = await send(change);
  if (input.isAborted?.()) {
    return { result, change, confirmed, aborted: true };
  }
  if (
    result.ok &&
    result.value.status === 'revision_conflict' &&
    change.draft.kind === 'native'
  ) {
    const latest = await input.client.getNodeAnnotation(input.runId, input.nodeId, input.signal);
    if (input.isAborted?.()) {
      return { result, change, confirmed, aborted: true };
    }
    const remote = latest.ok ? readAnnotationDraft(latest.value, input.nodeId) : undefined;
    if (remote?.kind === 'native') {
      const desired = input.resolveDesiredChangeOnConflict?.() ?? change;
      const localDraft = desired.draft.kind === 'native' ? desired.draft : change.draft;
      change = inkChange({
        draft: {
          ...remote,
          strokes: mergeStrokes(confirmed, localDraft, remote),
        },
        mutationId: crypto.randomUUID(),
      });
      confirmed = remote;
      await input.onConflictRebased?.(remote, change);
      if (input.isAborted?.()) {
        return { result, change, confirmed, aborted: true };
      }
      result = await send(change);
    }
  }
  return { result, change, confirmed, aborted: Boolean(input.isAborted?.()) };
}
