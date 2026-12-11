import { z } from "zod";
import { studentFlagSchema, teacherMarkSchema } from "./attempt.ts";
import { selfReviewRecordSchema } from "./self-review.ts";

export const MAX_DELETED_POINTS = 8_000;
export const KERNEL_INK_MIN_SAMPLE_DISTANCE = 0.35;

const kernelDraftValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
]);

export const kernelAnswerDraftSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    value: kernelDraftValueSchema.nullable(),
  })
  .strict();

export const writeKernelAnswerDraftSchema = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    studentFlag: studentFlagSchema.nullable().optional(),
    value: kernelDraftValueSchema.nullable(),
    clientMutationId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export type KernelAnswerDraft = z.infer<typeof kernelAnswerDraftSchema>;
export type WriteKernelAnswerDraft = z.infer<
  typeof writeKernelAnswerDraftSchema
>;

const frozenInkDraftSchema = z.strictObject({
  kind: z.literal("frozen_ink_draft_v1"),
  ref: z.strictObject({
    schemaVersion: z.literal(1),
    artifactId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    revision: z.number().int().positive(),
    driverId: z.literal("ownclass.ink"),
    driverVersion: z.literal("1.0.0"),
    contentHash: z.string().regex(/^sha256:jcs-v1:[a-f0-9]{64}$/),
    mimeType: z.literal("application/vnd.ownclass.ink+json+gzip"),
  }),
});

export function parseFrozenKernelInkDraft(value: unknown) {
  if (typeof value !== "string") return undefined;
  try {
    return frozenInkDraftSchema.safeParse(JSON.parse(value)).data?.ref;
  } catch {
    return undefined;
  }
}

export const kernelInkStrokeSchema = z
  .strictObject({
    strokeId: z.string().min(1),
    tool: z.enum(["pen", "highlighter"]),
    color: z.string().min(1).max(64),
    width: z.number().positive().max(200),
    points: z
      .array(
        z.strictObject({
          x: z.number(),
          y: z.number(),
          pressure: z.number(),
          timestampMs: z.number(),
        }),
      )
      .max(20_000),
    deleted: z.boolean().optional(),
    layoutRevision: z.number().int().nonnegative().optional(),
  })
  .transform(
    ({ deleted, layoutRevision, ...stroke }): KernelInkDoc["strokes"][number] => ({
      ...stroke,
      ...(deleted === undefined ? {} : { deleted }),
      ...(layoutRevision === undefined ? {} : { layoutRevision }),
    }),
  );

export const kernelInkDocSchema = z
  .strictObject({
    engine: z.literal("ink-kit"),
    logicalWidth: z.literal(1000),
    strokes: z.array(kernelInkStrokeSchema).max(5000),
  })
  .refine(
    (doc) =>
      doc.strokes.reduce((count, stroke) => count + stroke.points.length, 0) <=
      200_000,
  );

export interface KernelInkDoc {
  readonly engine: "ink-kit";
  readonly logicalWidth: 1000;
  readonly strokes: readonly {
    readonly strokeId: string;
    readonly tool: "pen" | "highlighter";
    readonly color: string;
    readonly width: number;
    readonly points: readonly {
      readonly x: number;
      readonly y: number;
      readonly pressure: number;
      readonly timestampMs: number;
    }[];
    readonly deleted?: boolean;
    readonly layoutRevision?: number;
  }[];
}

function quantizeCoord(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function quantizePressure(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0.5;
  return Math.max(0.01, Math.min(1, Math.round(value * 100) / 100));
}

function compactStrokePoints(
  points: KernelInkDoc["strokes"][number]["points"],
  minDistance = KERNEL_INK_MIN_SAMPLE_DISTANCE,
): KernelInkDoc["strokes"][number]["points"] {
  if (points.length === 0) return [];
  const normalizePt = (pt: KernelInkDoc["strokes"][number]["points"][number]) => ({
    x: quantizeCoord(pt.x),
    y: quantizeCoord(pt.y),
    pressure: quantizePressure(pt.pressure),
    timestampMs: Number.isFinite(pt.timestampMs) ? Math.round(pt.timestampMs) : 0,
  });
  const first = normalizePt(points[0]!);
  if (points.length === 1) return [first];
  const minDistSq = minDistance * minDistance;
  const out = [first];
  let prev = first;
  for (let i = 1; i < points.length; i++) {
    const cur = normalizePt(points[i]!);
    const dx = cur.x - prev.x;
    const dy = cur.y - prev.y;
    if (dx * dx + dy * dy >= minDistSq) {
      out.push(cur);
      prev = cur;
    }
  }
  return out;
}

/**
 * Deduplicates `< 0.35` micro-jitter points, quantizes coordinates (`0.1` logical px, `0.01` pressure),
 * and evicts excess `deleted: true` soft-deleted strokes FIFO when deleted points exceed `maxDeletedPoints`.
 * Active visible strokes remain 100% intact.
 */
export function compactKernelInkDoc(
  doc: KernelInkDoc,
  maxDeletedPoints = MAX_DELETED_POINTS,
): KernelInkDoc {
  const normalizedStrokes: KernelInkDoc["strokes"][number][] = [];
  let deletedPoints = 0;
  for (const stroke of doc.strokes) {
    const points = compactStrokePoints(stroke.points);
    if (points.length === 0) continue;
    if (stroke.deleted) deletedPoints += points.length;
    normalizedStrokes.push({
      strokeId: stroke.strokeId,
      tool: stroke.tool,
      color: stroke.color,
      width: stroke.width,
      points,
      ...(stroke.deleted === undefined ? {} : { deleted: stroke.deleted }),
      ...(stroke.layoutRevision === undefined
        ? {}
        : { layoutRevision: stroke.layoutRevision }),
    });
  }
  if (deletedPoints <= maxDeletedPoints) {
    return {
      engine: "ink-kit",
      logicalWidth: 1000,
      strokes: normalizedStrokes,
    };
  }
  const kept: KernelInkDoc["strokes"][number][] = [];
  for (const stroke of normalizedStrokes) {
    if (stroke.deleted && deletedPoints > maxDeletedPoints) {
      deletedPoints -= stroke.points.length;
      continue;
    }
    kept.push(stroke);
  }
  return {
    engine: "ink-kit",
    logicalWidth: 1000,
    strokes: kept,
  };
}

export function parseKernelInkDraftString(
  raw: unknown,
): KernelInkDoc | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const envelope = z
      .strictObject({
        kind: z.literal("ink_draft_v1"),
        ...kernelInkDocSchema.shape,
      })
      .safeParse(JSON.parse(raw));
    if (!envelope.success) return undefined;
    const { kind: _kind, ...doc } = envelope.data;
    const checked = kernelInkDocSchema.safeParse(doc);
    return checked.success ? compactKernelInkDoc(checked.data) : undefined;
  } catch {
    return undefined;
  }
}

export function serializeKernelInkDoc(doc: KernelInkDoc) {
  const compacted = compactKernelInkDoc(doc, MAX_DELETED_POINTS);
  const active = compacted.strokes.filter(
    (stroke) => !stroke.deleted && stroke.points.length > 0,
  );
  if (active.length === 0) return null;
  const toArtifactStroke = (stroke: KernelInkDoc["strokes"][number]) => ({
    id: stroke.strokeId,
    tool: stroke.tool,
    color: stroke.color,
    weight: stroke.width,
    points: stroke.points.map((point) => ({
      x: point.x,
      y: point.y,
      p: point.pressure,
      t: point.timestampMs,
    })),
  });
  return {
    engine: "atrament" as const,
    logicalWidth: 1000 as const,
    strokes: active.map(toArtifactStroke),
    deleted: compacted.strokes.flatMap((stroke) => {
      const last = stroke.points.at(-1);
      return stroke.deleted && last
        ? [
            {
              ...toArtifactStroke(stroke),
              deletedAt: last.timestampMs,
              deletedBy: "eraser" as const,
            },
          ]
        : [];
    }),
  };
}

export const releasedKernelReviewSchema = z.record(
  z.string(),
  z
    .object({
      teacherMark: teacherMarkSchema.nullable(),
      teacherComment: z.string().nullable(),
      selfReview: selfReviewRecordSchema.nullable(),
      selfReviewAllowed: z.boolean(),
    })
    .strict(),
);

export const kernelAssignmentAttemptSchema = z.object({
  attemptId: z.uuid(),
  runId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_.:-]+$/),
  attemptNo: z.number().int().positive(),
  submittedAt: z.string().nullable(),
  feedbackMode: z.enum(["per_question", "after_attempt"]),
  allowPerQuestionFeedback: z.boolean(),
  allowedActions: z.object({ submit: z.boolean(), redo: z.boolean() }),
});
export const kernelAssignmentSessionSchema = z.object({
  title: z.string().min(1),
  allowedFeedbackModes: z
    .array(z.enum(["per_question", "after_attempt"]))
    .min(1),
  attempt: kernelAssignmentAttemptSchema.nullable(),
});
export type KernelAssignmentAttempt = z.infer<
  typeof kernelAssignmentAttemptSchema
>;
export type KernelAssignmentSession = z.infer<
  typeof kernelAssignmentSessionSchema
>;
