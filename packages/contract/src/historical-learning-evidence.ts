import { z } from "zod";
import { annotationDocSchema, annotationPhaseSchema, annotationSurfaceLayoutSchema } from "./annotation.ts";
import { noteDocSchema } from "./note.ts";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const version = z.number().int().positive();
const png = z.string().min(1).max(12 * 1024 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/);
export const historicalAnnotationSchema = z.object({
  sourceRevision: version,
  phase: annotationPhaseSchema,
  sourceResponseId: z.string().min(1),
  sealedAt: z.string().nullable(),
  access: z.enum(["editable", "view_only"]),
  layout: annotationSurfaceLayoutSchema.nullable(),
  document: annotationDocSchema,
  bodySha256: sha256,
  base: z.object({ width: version, height: version, sha256, pngBase64: png }),
});
export type HistoricalAnnotation = z.infer<typeof historicalAnnotationSchema>;

export const scratchEvidenceSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("none") }),
  z.object({ state: z.literal("missing"), reason: z.string().optional() }),
  z.object({ state: z.literal("legacy_unverified"), reason: z.string().optional() }),
  z.object({
    state: z.literal("frozen"),
    versionId: z.string().min(1),
    revision: version,
    bodySha256: sha256,
    document: noteDocSchema,
  }),
]);
export type ScratchEvidence = z.infer<typeof scratchEvidenceSchema>;
export const submittedInkStateSchema = z.enum(["none", "frozen", "legacy_unverified"]);

/** Independently editable native scratch; delivery records only a sealed snapshot. */
export const writeKernelScratchDraftSchema = z.strictObject({
  expectedRevision: z.number().int().nonnegative(),
  mutationId: z.string().regex(/^[0-9A-Za-z_.:-]{1,128}$/u),
  document: noteDocSchema,
});
