import { z } from "zod";
import { lintIssueSchema, questionTypeSchema } from "./content.ts";
import type {
  courseCreateRequestSchema,
  courseDataSchema,
  courseUpdateRequestSchema,
} from "./course-metadata.ts";

/** 教师端内容树与题目/讲义编辑排序契约（导入契约见 import-api.ts，材料/题组见 material.ts，学生讲义见 student-course-api.ts）。 */

function apiOkExtend<T extends z.ZodType>(dataSchema: T) {
  return z.object({
    ok: z.literal(true),
    data: dataSchema,
  });
}

export const contentErrorCodeSchema = z.enum([
  "LINT_ERROR",
  "COURSE_NOT_FOUND",
  "QUESTION_NOT_FOUND",
  "LECTURE_NOT_FOUND",
  "UNIT_NOT_FOUND",
  "ID_IMMUTABLE",
  "COURSE_NOT_EMPTY",
  "COURSE_HAS_ATTEMPTS",
  "FOLDER_NOT_FOUND",
  "IMPORT_TOO_LARGE",
  "MATERIAL_NOT_FOUND",
  "GROUP_NOT_FOUND",
  "NEW_CONTENT_DISABLED",
  "LESSON_QUESTION_BLOCK_MISSING",
  "LECTURE_BLOCKS_MISMATCH",
  "LESSON_BLOCK_DIVERGED",
  "REPLACE_LECTURE_NOT_FOUND",
  "REPLACE_REQUIRES_SINGLE_LECTURE",
  "REPLACE_TITLE_CONFLICT",
]);

export const contentTreeQuestionSchema = z.object({
  id: z.string().min(1),
  type: questionTypeSchema,
  difficulty: z.number().int().min(1).max(5),
  knowledge: z.array(z.string().min(1)),
  version: z.number().int().min(1),
});

const contentTreeLectureSchema = z.object({
  id: z.uuid(),
  title: z.string().min(1),
  updatedAt: z.string().min(1),
});

const contentTreeUnitSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  topic: z.string().nullable(),
  updatedAt: z.string().min(1),
  questions: z.array(contentTreeQuestionSchema),
});

const contentTreeCourseSchema = z.object({
  id: z.uuid(),
  title: z.string().min(1),
  lectures: z.array(contentTreeLectureSchema),
  units: z.array(contentTreeUnitSchema),
});

export const contentTreeSchema = z.object({
  courses: z.array(contentTreeCourseSchema),
});

export const contentTreeOkSchema = apiOkExtend(contentTreeSchema);

const libraryQuestionRefSchema = z.object({
  id: z.string().min(1),
  unitId: z.string().min(1),
});

export const questionAuthoringQuerySchema = libraryQuestionRefSchema
  .pick({ unitId: true })
  .partial();

export const questionDetailSchema = libraryQuestionRefSchema.extend({
  order: z.number().int().min(0),
  type: questionTypeSchema,
  difficulty: z.number().int().min(1).max(5),
  knowledge: z.array(z.string().min(1)),
  sourceMd: z.string().min(1),
  version: z.number().int().min(1),
});

export const questionUpdateRequestSchema = z.object({
  sourceMd: z.string().min(1, "sourceMd 不能为空"),
});

export const questionUpdateDataSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().min(2),
  type: questionTypeSchema,
  difficulty: z.number().int().min(1).max(5),
  knowledge: z.array(z.string().min(1)),
  issues: z.array(lintIssueSchema),
  lessonSynced: z.boolean().optional(),
});

export const lectureKindSchema = z.enum(["lecture", "lesson"]);

export const lectureDetailSchema = z.object({
  id: z.uuid(),
  title: z.string().min(1),
  kind: lectureKindSchema,
  markdown: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const lectureUpdateRequestSchema = z.object({
  markdown: z.string().min(1, "markdown 不能为空"),
});

export const lectureUpdateDataSchema = z.object({
  id: z.uuid(),
  title: z.string().min(1),
  updatedAt: z.string().min(1),
});

const reorderKindSchema = z.enum([
  "question",
  "lecture",
  "unit",
  "course",
]);

export const reorderRequestSchema = questionAuthoringQuerySchema.extend({
  kind: reorderKindSchema,
  ids: z
    .array(z.string().min(1, "id 不能为空"))
    .min(1, "ids 不能为空")
    .refine((ids) => new Set(ids).size === ids.length, "ids 不能有重复"),
});

export type ReorderKind = z.infer<typeof reorderKindSchema>;
export type ContentTree = z.infer<typeof contentTreeSchema>;
export type LibraryQuestionRef = z.infer<typeof libraryQuestionRefSchema>;
export type QuestionDetail = z.infer<typeof questionDetailSchema>;
export type QuestionUpdateRequest = z.infer<typeof questionUpdateRequestSchema>;
export type QuestionUpdateData = z.infer<typeof questionUpdateDataSchema>;
export type LectureDetail = z.infer<typeof lectureDetailSchema>;
export type LectureUpdateRequest = z.infer<typeof lectureUpdateRequestSchema>;
export type LectureUpdateData = z.infer<typeof lectureUpdateDataSchema>;
export type ReorderRequest = z.infer<typeof reorderRequestSchema>;
export type CourseCreateRequest = z.infer<typeof courseCreateRequestSchema>;
export type CourseUpdateRequest = z.infer<typeof courseUpdateRequestSchema>;
export type CourseData = z.infer<typeof courseDataSchema>;
