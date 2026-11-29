import { z } from 'zod';
import {
  AnchorIdSchema,
  ItemIdSchema,
  ItemVersionSchema,
  LayoutRevisionSchema,
  type AnchorId,
  type ItemId,
  type ItemVersion,
  type LayoutRevision,
} from './brands.js';

export const SurfacePointSchema = z.object({ x: z.number().finite(), y: z.number().finite() });
export const NormalizedUVSchema = z.object({
  u: z.number().finite().min(0).max(1),
  v: z.number().finite().min(0).max(1),
});

/** Only positive-area rectangles (width > 0 && height > 0) are valid hit targets. */
export const PositiveSurfaceRectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
});

export const AnchorViewportMeasurementSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('visible'),
    anchorId: AnchorIdSchema,
    depth: z.number().int().nonnegative(),
    rect: PositiveSurfaceRectSchema,
    layoutRevision: LayoutRevisionSchema,
  }),
  z.object({ status: z.literal('offscreen'), anchorId: AnchorIdSchema, layoutRevision: LayoutRevisionSchema }),
  z.object({ status: z.literal('not_in_content'), anchorId: AnchorIdSchema }),
]);

export const AnchorHitResultSchema = z.discriminatedUnion('hit', [
  z.object({
    hit: z.literal('matched'),
    anchorId: AnchorIdSchema,
    localUV: NormalizedUVSchema,
    layoutRevision: LayoutRevisionSchema,
  }),
  z.object({ hit: z.literal('missed'), layoutRevision: LayoutRevisionSchema }),
]);

/** Atomic batch snapshot: enforces every visible/offscreen anchor matches top-level layoutRevision. */
export const LayoutSnapshotSchema = z
  .object({
    itemId: ItemIdSchema,
    itemVersion: ItemVersionSchema,
    layoutRevision: LayoutRevisionSchema,
    surfaceSize: z.object({ width: z.number().nonnegative(), height: z.number().nonnegative() }),
    anchors: z.array(AnchorViewportMeasurementSchema),
  })
  .superRefine((snap, ctx) => {
    for (const [idx, anchor] of snap.anchors.entries()) {
      if ((anchor.status === 'visible' || anchor.status === 'offscreen') && anchor.layoutRevision !== snap.layoutRevision) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['anchors', idx, 'layoutRevision'],
          message: 'Anchor layoutRevision must match snapshot layoutRevision',
        });
      }
    }
  });

export type SurfacePoint = z.infer<typeof SurfacePointSchema>;
export type NormalizedUV = z.infer<typeof NormalizedUVSchema>;
export type AnchorViewportMeasurement = z.infer<typeof AnchorViewportMeasurementSchema>;
export type AnchorHitResult = z.infer<typeof AnchorHitResultSchema>;
export type LayoutSnapshot = z.infer<typeof LayoutSnapshotSchema>;

/**
 * Layer 0 deterministic hit resolver (W-A4):
 * - Rejects stale expectedRevision and anchors whose layoutRevision != snapshot.layoutRevision
 * - Rejects zero-area rectangles
 * - Tie-breaks overlaps deterministically by deepest depth -> smallest area -> anchorId lexicographical order
 */
export function resolveAnchorFromSnapshot(input: {
  readonly snapshot: LayoutSnapshot;
  readonly point: SurfacePoint;
  readonly expectedRevision?: LayoutRevision;
}): AnchorHitResult {
  const rev = input.snapshot.layoutRevision;
  if (input.expectedRevision !== undefined && input.expectedRevision !== rev) {
    return { hit: 'missed', layoutRevision: rev };
  }

  let best: Extract<AnchorViewportMeasurement, { readonly status: 'visible' }> | undefined;
  for (const anchor of input.snapshot.anchors) {
    if (anchor.status !== 'visible') continue;
    if (anchor.layoutRevision !== rev) continue;
    const { x, y, width, height } = anchor.rect;
    if (width <= 0 || height <= 0) continue;
    if (input.point.x < x || input.point.x > x + width || input.point.y < y || input.point.y > y + height) continue;

    if (!best) {
      best = anchor;
      continue;
    }
    const areaA = width * height;
    const areaB = best.rect.width * best.rect.height;
    const isBetter =
      anchor.depth > best.depth ||
      (anchor.depth === best.depth && areaA < areaB) ||
      (anchor.depth === best.depth && areaA === areaB && anchor.anchorId < best.anchorId);
    if (isBetter) best = anchor;
  }

  if (!best) return { hit: 'missed', layoutRevision: rev };
  const u = Math.min(1, Math.max(0, (input.point.x - best.rect.x) / best.rect.width));
  const v = Math.min(1, Math.max(0, (input.point.y - best.rect.y) / best.rect.height));
  return { hit: 'matched', anchorId: best.anchorId, localUV: { u, v }, layoutRevision: rev };
}

export interface BlockHostSurface {
  readonly itemId: ItemId;
  readonly itemVersion: ItemVersion;
  readonly currentLayoutRevision: LayoutRevision;
  readonly getLayoutSnapshot: () => LayoutSnapshot;
  readonly resolveTransientHitAt: (input: {
    readonly point: SurfacePoint;
    readonly expectedRevision?: LayoutRevision;
  }) => AnchorHitResult;
  readonly measureAnchorInViewport: (input: { readonly anchorId: AnchorId }) => AnchorViewportMeasurement;
  readonly onLayoutRevisionChange: (cb: (nextRevision: LayoutRevision) => void) => () => void;
}
