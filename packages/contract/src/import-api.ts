import { z } from "zod";
import { documentKindSchema, lintIssueSchema } from "./content.ts";

/** 教师端导入契约：单篇与批量导入 Preview/Commit 请求、冲突预警、错误壳与批次回看。 */

function apiOkExtend<T extends z.ZodType>(dataSchema: T) {
  return z.object({
    ok: z.literal(true),
    data: dataSchema,
  });
}

export const IMPORT_MAX_FILES_PER_BATCH = 50;
export const IMPORT_MAX_FILE_BYTES = 1024 * 1024;
export const IMPORT_MAX_BATCH_BYTES = 10 * 1024 * 1024;

export const importPreviewRequestSchema = z.object({
  markdown: z.string().min(1, "markdown 不能为空"),
  filename: z.string().min(1, "filename 不能为空"),
  folderId: z.uuid("folderId 必须是 UUID 格式").nullable().optional(),
  sourcePath: z.string().max(512, "sourcePath 过长").optional(),
  replaceLectureId: z.uuid("replaceLectureId 必须是 UUID 格式").optional(),
});

export const importCommitRequestSchema = importPreviewRequestSchema.extend({
  courseId: z.uuid("courseId 必须是 UUID 格式").optional(),
  folderId: z.uuid("folderId 必须是 UUID 格式").nullable().optional(),
  folderName: z
    .string()
    .trim()
    .min(1, "folderName 不能为空")
    .max(100)
    .optional(),
  batchId: z.uuid("batchId 必须是 UUID 格式").optional(),
  addToCourse: z
    .object({
      courseId: z.uuid("courseId 必须是 UUID 格式"),
      visible: z.boolean(),
      parentId: z.uuid().nullable().optional(),
      folderPath: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    })
    .optional(),
});

export const importSummarySchema = z.object({
  kind: documentKindSchema.optional(),
  unitCount: z.number().int().min(0),
  lectureCount: z.number().int().min(0),
  questionCount: z.number().int().min(0),
  materialCount: z.number().int().min(0).optional(),
  groupCount: z.number().int().min(0).optional(),
  typeDistribution: z.record(z.string(), z.number().int().min(0)),
});

const importActionKindSchema = z.enum([
  "createUnit",
  "updateUnit",
  "createLecture",
  "updateLecture",
  "createMaterial",
  "updateMaterial",
  "createGroup",
  "updateGroup",
]);

const importUnitQuestionPlanSchema = z.object({
  inserted: z.number().int().min(0),
  updated: z.number().int().min(0),
  updatedDerived: z.number().int().min(0).optional(),
  kept: z.number().int().min(0),
});

const importActionSchema = z.object({
  kind: importActionKindSchema,
  title: z.string().min(1),
  unitId: z.string().nullable(),
  folderName: z.string().nullable(),
  restore: z.boolean(),
  questions: importUnitQuestionPlanSchema.optional(),
});

const importPreviewWarningSchema = z.object({
  code: z.enum([
    "DUPLICATE_LECTURE_TITLE_IN_OTHER_FOLDER",
    "KEPT_QUESTIONS",
    "UNIT_USED_BY_OPEN_ASSIGNMENTS",
    "LECTURE_LINK_UNRESOLVED",
    "LESSON_EMBEDDED_UNIT_SUPERSEDED",
    "LESSON_EMBEDDED_QUESTIONS_SUPERSEDED",
    "REF_QUESTION_IN_QUESTION",
    "MATERIAL_MOVED_ACROSS_UNITS",
    "DERIVED_ID_UPDATED_QUESTIONS",
  ]),
  message: z.string().min(1),
});

export const importPreviewDataSchema = z.object({
  summary: importSummarySchema,
  issues: z.array(lintIssueSchema),
  actions: z.array(importActionSchema).default([]),
  warnings: z.array(importPreviewWarningSchema).default([]),
});

const importUnitReportSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  inserted: z.boolean(),
  updated: z.boolean(),
});

const importLectureReportSchema = z.object({
  id: z.uuid(),
  title: z.string().min(1),
  inserted: z.boolean(),
  updated: z.boolean(),
});

const importQuestionsReportSchema = z.object({
  inserted: z.number().int().min(0),
  updated: z.number().int().min(0),
});

export const importCommitDataSchema = z.object({
  importId: z.uuid(),
  kind: documentKindSchema.optional(),
  courseId: z.uuid().nullable(),
  folderId: z.uuid().nullable(),
  units: z.array(importUnitReportSchema),
  lectures: z.array(importLectureReportSchema),
  questions: importQuestionsReportSchema,
  materials: importQuestionsReportSchema.optional(),
  groups: importQuestionsReportSchema.optional(),
});

export const importLintErrorBodySchema = z.object({
  ok: z.literal(false),
  error: z.literal("LINT_ERROR"),
  message: z.string().min(1),
  _issues: z.array(lintIssueSchema).min(1),
});

export const importPreviewOkSchema = apiOkExtend(importPreviewDataSchema);
export const importCommitOkSchema = apiOkExtend(importCommitDataSchema);

const importBatchFileInputSchema = z.object({
  path: z.string().min(1, "path 不能为空").max(512, "path 过长"),
  markdown: z.string().min(1, "markdown 不能为空"),
});

export const importPreviewBatchRequestSchema = z.object({
  folderId: z.uuid("folderId 必须是 UUID 格式").nullable().optional(),
  autoFolderBySubdir: z.boolean(),
  files: z.array(importBatchFileInputSchema).min(1, "files 不能为空"),
});

const importBatchConflictSchema = z.object({
  code: z.enum(["DUPLICATE_UNIT_ID", "DUPLICATE_LECTURE_TITLE"]),
  message: z.string().min(1),
  otherPath: z.string().min(1),
});

const importBatchFilePreviewSchema = z.object({
  path: z.string().min(1),
  folderId: z.uuid().nullable(),
  folderName: z.string().nullable(),
  folderToCreate: z.boolean(),
  preview: importPreviewDataSchema,
  conflicts: z.array(importBatchConflictSchema),
  hasError: z.boolean(),
});

export const importPreviewBatchDataSchema = z.object({
  files: z.array(importBatchFilePreviewSchema),
});

export const importBatchFileRecordSchema = z.object({
  importId: z.uuid(),
  filename: z.string().min(1),
  sourcePath: z.string().nullable(),
  folderId: z.uuid().nullable(),
  createdAt: z.string().min(1),
  report: importCommitDataSchema,
});

export const importBatchDataSchema = z.object({
  batchId: z.uuid(),
  files: z.array(importBatchFileRecordSchema),
});

export type ImportPreviewRequest = z.infer<typeof importPreviewRequestSchema>;
export type ImportCommitRequest = z.infer<typeof importCommitRequestSchema>;
export type ImportPreviewData = z.infer<typeof importPreviewDataSchema>;
export type ImportAction = z.infer<typeof importActionSchema>;
export type ImportPreviewWarning = z.infer<typeof importPreviewWarningSchema>;
export type ImportCommitData = z.infer<typeof importCommitDataSchema>;
export type ImportPreviewBatchRequest = z.infer<
  typeof importPreviewBatchRequestSchema
>;
export type ImportBatchConflict = z.infer<typeof importBatchConflictSchema>;
export type ImportBatchFilePreview = z.infer<
  typeof importBatchFilePreviewSchema
>;
export type ImportPreviewBatchData = z.infer<
  typeof importPreviewBatchDataSchema
>;
export type ImportBatchData = z.infer<typeof importBatchDataSchema>;
