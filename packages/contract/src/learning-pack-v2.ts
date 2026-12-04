import { z } from "zod";
import {
  learningPackAttemptsSectionSchema,
  learningPackContentSchema,
  learningPackMetaSchema,
  learningPackQuestionSchema,
  learningPackResponseSchema,
  learningPackStudentSchema,
  learningPackSummarySectionSchema,
  learningPackTracesSectionSchema,
} from "./learning-pack.ts";
import {
  noteCropRectSchema,
  notePhaseSchema,
  noteSubmissionEvidenceStateSchema,
} from "./note.ts";

/** AI 学情数据包 v2 契约：证据装配、快照内容身份、manifest 清单与导出预览响应。 */

const PACK_REF_QUESTION_RE = /^q\d{3,}$/;
export const PACK_REF_EVIDENCE_RE = /^e\d{3,}$/;
const PACK_REF_MATERIAL_RE = /^m\d{3,}$/;

export const learningPackSnapshotHashSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "快照内容 hash 须为 64 位小写十六进制（sha-256）");

export const learningPackEvidenceVersionSchema = z.object({
  versionId: z.uuid(),
  savedAt: z.string().min(1),
  strokeCount: z.number().int().min(0),
  pointCount: z.number().int().min(0),
  paperHeight: z.number().int().min(1),
});

const learningPackKernelArtifactRefSchema = z.object({
  schemaVersion: z.number().int().min(1),
  artifactId: z.string().min(1).max(128),
  revision: z.number().int().min(1),
  driverId: z.string().min(1),
  driverVersion: z.string().min(1),
  contentHash: z.string().min(1),
  mimeType: z.string().min(1),
});

export const learningPackV2QuestionSchema = learningPackQuestionSchema.extend({
  ref: z.string().regex(PACK_REF_QUESTION_RE, "题目条目编号形如 q001"),
  present: z.boolean(),
  snapshotHash: learningPackSnapshotHashSchema.nullable(),
  media: z
    .array(
      z.object({
        src: z.string().min(1),
        present: z.boolean(),
      }),
    )
    .default([]),
  materialRefs: z
    .array(z.string().regex(PACK_REF_MATERIAL_RE, "材料条目编号形如 m001"))
    .optional(),
});

const learningPackV2ResponseSchema = learningPackResponseSchema.extend({
  questionRef: z.string().regex(PACK_REF_QUESTION_RE, "题目条目编号形如 q001"),
  snapshotHash: learningPackSnapshotHashSchema.nullable(),
  evidenceRefs: z
    .array(z.string().regex(PACK_REF_EVIDENCE_RE, "证据条目编号形如 e001"))
    .optional(),
});

export const learningPackEvidenceStateSchema = z.enum([
  ...noteSubmissionEvidenceStateSchema.options,
  "not_collected",
]);

export const learningPackEvidenceImageSchema = z.object({
  file: z.string().min(1),
  spec: z.literal("analysis"),
  pageIndex: z.number().int().min(0),
  crop: noteCropRectSchema,
  pixelWidth: z.number().int().min(1),
  pixelHeight: z.number().int().min(1),
  state: z.enum(["ready", "missing"]),
});

const learningPackEvidenceSchema = z.object({
  ref: z.string().regex(PACK_REF_EVIDENCE_RE, "证据条目编号形如 e001"),
  attemptId: z.uuid(),
  studentId: z.uuid(),
  questionId: z.string().min(1),
  questionRef: z.string().regex(PACK_REF_QUESTION_RE, "题目条目编号形如 q001"),
  no: z.number().int().min(1),
  phase: notePhaseSchema,
  state: learningPackEvidenceStateSchema,
  sealedAt: z.string().min(1).optional(),
  stuckAt: z.string().nullable().optional(),
  errorCause: z.string().nullable().optional(),
  version: learningPackEvidenceVersionSchema.optional(),
  artifactRef: learningPackKernelArtifactRefSchema.optional(),
  images: z.array(learningPackEvidenceImageSchema).default([]),
});

const learningPackManifestFileSchema = z.object({
  path: z.string().min(1),
  kind: z.enum([
    "summary",
    "prompt",
    "schema",
    "mapping",
    "ink",
    "media",
    "evidence",
    "question",
    "annotation",
    "record",
  ]),
  bytes: z.number().int().min(0),
  refs: z.array(z.string()).default([]),
});

export const learningPackManifestMissingSchema = z.object({
  path: z.string().min(1),
  kind: z.enum(["media", "evidence-image", "ink", "annotation"]),
  reason: z.string().min(1),
  refs: z.array(z.string()).default([]),
});

export const learningPackManifestSchema = z.object({
  files: z.array(learningPackManifestFileSchema),
  missing: z.array(learningPackManifestMissingSchema),
  contextNotes: z.array(z.string()).default([]),
});

const learningPackV2MetaSchema = learningPackMetaSchema.extend({
  version: z.literal(2),
  modules: learningPackMetaSchema.shape.modules.extend({
    evidence: z.boolean(),
    evidencePhases: z.array(notePhaseSchema),
  }),
});

const learningPackMaterialSchema = z.object({
  ref: z.string().regex(PACK_REF_MATERIAL_RE, "材料条目编号形如 m001"),
  materialId: z.string().min(1),
  sourceVersion: z.number().int().min(1),
  title: z.string().min(1),
  contentMd: z.string().min(1),
});

const learningPackV2ContentSchema = learningPackContentSchema.extend({
  questions: z.array(learningPackV2QuestionSchema).optional(),
  materials: z.array(learningPackMaterialSchema).optional(),
});

const learningPackAttemptsV2SectionSchema =
  learningPackAttemptsSectionSchema.extend({
    responses: z.array(learningPackV2ResponseSchema).optional(),
  });

export const learningPackV2Schema = z.object({
  meta: learningPackV2MetaSchema,
  students: z.array(learningPackStudentSchema),
  content: learningPackV2ContentSchema.optional(),
  attempts: learningPackAttemptsV2SectionSchema.optional(),
  evidence: z.array(learningPackEvidenceSchema).optional(),
  manifest: learningPackManifestSchema,
  traces: learningPackTracesSectionSchema.optional(),
  summary: learningPackSummarySectionSchema.optional(),
});

const learningPackPreviewFileSchema = z.object({
  path: z.string().min(1),
  estimatedBytes: z.number().int().min(0),
});

const learningPackPreviewEvidenceImageSchema = z.object({
  file: z.string().min(1),
  ref: z.string().regex(PACK_REF_EVIDENCE_RE, "证据条目编号形如 e001"),
  phase: notePhaseSchema,
  pageIndex: z.number().int().min(0),
  state: z.enum(["ready", "missing"]),
  bytes: z.number().int().min(0),
  downloadUrl: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
});

export const learningPackPreviewDataSchema = z.object({
  files: z.array(learningPackPreviewFileSchema),
  totalEstimatedBytes: z.number().int().min(0),
  limitBytes: z.number().int().min(1),
  overLimit: z.boolean(),
  hint: z.string().nullable(),
  asOf: z.string().min(1),
  evidenceImages: z.array(learningPackPreviewEvidenceImageSchema).default([]),
});

export type LearningPackPreviewData = z.infer<
  typeof learningPackPreviewDataSchema
>;

export function learningPackV2JsonSchema(): Record<string, unknown> {
  return {
    title: "simple-tutor-tool 学情数据包（LearningPack v2）",
    description:
      "AI 学情数据包 pack.json（v2 证据装配，T6R.12；T6R.16 起证据多阶段）的权威 JSON Schema：每条逐题作答经 questionRef/snapshotHash 关联其交卷时的题目快照（同 qid 多版本一一配对），evidenceRefs 数组引用该行的多阶段证据条目（scratch/correction/supplement）；evidence 携带逐题证据声明与分析图附件（订正条目含封存时间与反思）；manifest 为 zip 文件清单与缺失清单（所有引用可解析或显式缺失）。教师评语为原文（可能含学生真实姓名）；traces 只含派生指标与阅读地图（原始事件不出库）。",
    ...z.toJSONSchema(learningPackV2Schema),
  };
}
