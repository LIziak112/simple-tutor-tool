import { z } from "zod";
import { enabledCapabilitiesFieldSchema } from "./capability.ts";
import { lectureKindSchema } from "./content-api.ts";
import { practiceRecommendationSchema } from "./practice-workflow.ts";
import { attemptResultCountsSchema } from "./result-counts.ts";

/**
 * 学生端课程与讲义防泄题契约：
 * - 我的课程列表、课程可见目录、单元落地页与讲义双视图/详情投影；
 * - 隐藏条目零信息，kind=lesson 讲练页原文恒 null 且不重复暴露嵌入单元。
 */

function apiOkExtend<T extends z.ZodType>(dataSchema: T) {
  return z.object({
    ok: z.literal(true),
    data: dataSchema,
  });
}

export const studentCourseSummarySchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  description: z.string().nullable(),
  visibleLectureCount: z.number().int().min(0),
  visibleUnitCount: z.number().int().min(0),
  completedUnitCount: z.number().int().min(0),
});

export const studentCourseListDataSchema = z.object({
  courses: z.array(studentCourseSummarySchema),
});

export const studentUnitAttemptSummarySchema = z.object({
  count: z.number().int().min(0),
  submittedCount: z.number().int().min(0),
  hasDraft: z.boolean(),
  firstScore: z.number().int().min(0).max(100).nullable(),
  firstResultCounts: attemptResultCountsSchema.nullable().optional(),
  latestScore: z.number().int().min(0).max(100).nullable(),
  latestResultCounts: attemptResultCountsSchema.nullable().optional(),
  bestScore: z.number().int().min(0).max(100).nullable(),
  bestResultCounts: attemptResultCountsSchema.nullable().optional(),
  pendingCount: z.number().int().min(0),
});

export const studentCourseItemSchema = z
  .object({
    id: z.uuid(),
    parentId: z.uuid().nullable().optional(),
    kind: z.enum(["section", "lecture", "unit"]),
    docKind: lectureKindSchema.nullable(),
    refId: z.string().nullable(),
    title: z.string().min(1),
    order: z.number().int().min(0),
    questionCount: z.number().int().min(0).nullable(),
    attempt: studentUnitAttemptSummarySchema.nullable(),
  })
  .superRefine((item, ctx) => {
    if (item.kind !== "lecture" && item.docKind !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["docKind"],
        message:
          "形态不变式冲突：docKind 只能出现在讲义条目上（分节/单元恒 null）",
      });
    }
  });

export const studentCourseDetailDataSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  description: z.string().nullable(),
  items: z.array(studentCourseItemSchema),
});

export const studentUnitAttemptRecordSchema = z.object({
  attemptId: z.uuid(),
  attemptNo: z.number().int().min(1),
  status: z.enum(["draft", "submitted", "graded"]),
  score: z.number().int().min(0).max(100).nullable(),
  resultCounts: attemptResultCountsSchema.nullable().optional(),
  startedAt: z.string().min(1),
  submittedAt: z.string().nullable(),
});

export const studentUnitLandingDataSchema = z.object({
  courseId: z.uuid(),
  courseName: z.string().min(1),
  unitId: z.string().min(1),
  title: z.string().min(1),
  topic: z.string().nullable(),
  questionCount: z.number().int().min(0),
  typeDistribution: z.record(z.string(), z.number().int().min(1)),
  practiceRecommendation: practiceRecommendationSchema.nullable(),
  attempts: z.array(studentUnitAttemptRecordSchema),
  summary: studentUnitAttemptSummarySchema.nullable(),
});

export const studentLectureSummarySchema = z.object({
  id: z.uuid(),
  kind: lectureKindSchema,
  title: z.string().min(1),
  topic: z.string().nullable(),
  updatedAt: z.string().min(1),
});

const studentLectureCourseGroupSchema = z.object({
  courseId: z.uuid(),
  courseName: z.string().min(1),
  lectures: z.array(studentLectureSummarySchema),
});

export const studentLectureListDataSchema = z.object({
  lectures: z.array(studentLectureSummarySchema),
  courses: z.array(studentLectureCourseGroupSchema),
});

export const studentLectureDetailQuerySchema = z.object({
  courseId: z.uuid("courseId 必须是 UUID 格式").optional(),
});

const studentLectureCompanionUnitSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  questionCount: z.number().int().min(0),
});

export const studentLectureDetailSchema = z
  .object({
    id: z.uuid(),
    title: z.string().min(1),
    kind: lectureKindSchema,
    markdown: z.string().min(1).nullable(),
    updatedAt: z.string().min(1),
    courseId: z.uuid(),
    courseName: z.string().min(1),
    companionUnits: z.array(studentLectureCompanionUnitSchema),
    enabledCapabilities: enabledCapabilitiesFieldSchema,
  })
  .superRefine((detail, ctx) => {
    if (detail.kind === "lesson") {
      if (detail.markdown !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["markdown"],
          message:
            "形态不变式冲突：kind=lesson 的 markdown 必须为 null（讲练页原文含答案标记/提示内容，绝不下发学生端）",
        });
      }
      if (detail.companionUnits.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["companionUnits"],
          message:
            "形态不变式冲突：kind=lesson 的 companionUnits 必须为空数组（嵌入单元隐藏，题目已在页内）",
        });
      }
      return;
    }
    if (detail.markdown === null) {
      ctx.addIssue({
        code: "custom",
        path: ["markdown"],
        message:
          "形态不变式冲突：kind=lecture 的 markdown 必须非空（纯讲义全文下发是既有形态）",
      });
    }
  });

export const studentCourseErrorCodeSchema = z.enum([
  "COURSE_ACCESS_DENIED",
  "NOT_FOUND",
]);

export const studentCourseListOkSchema = apiOkExtend(
  studentCourseListDataSchema,
);
export const studentCourseDetailOkSchema = apiOkExtend(
  studentCourseDetailDataSchema,
);
export const studentUnitLandingOkSchema = apiOkExtend(
  studentUnitLandingDataSchema,
);
export const studentLectureListOkSchema = apiOkExtend(
  studentLectureListDataSchema,
);
export const studentLectureDetailOkSchema = apiOkExtend(
  studentLectureDetailSchema,
);

export type StudentCourseSummary = z.infer<typeof studentCourseSummarySchema>;
export type StudentCourseListData = z.infer<typeof studentCourseListDataSchema>;
export type StudentUnitAttemptSummary = z.infer<
  typeof studentUnitAttemptSummarySchema
>;
export type StudentCourseItem = z.infer<typeof studentCourseItemSchema>;
export type StudentCourseDetailData = z.infer<
  typeof studentCourseDetailDataSchema
>;
export type StudentUnitLandingData = z.infer<
  typeof studentUnitLandingDataSchema
>;
export type StudentLectureListData = z.infer<
  typeof studentLectureListDataSchema
>;
export type StudentLectureDetail = z.infer<typeof studentLectureDetailSchema>;
