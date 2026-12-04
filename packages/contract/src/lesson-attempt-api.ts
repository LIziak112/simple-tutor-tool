import { z } from "zod";
import {
  attemptQuestionPublicSchema,
  attemptResultQuestionSchema,
  attemptScoreSummarySchema,
  hintOpenedEntrySchema,
} from "./attempt.ts";
import { attemptSummarySchema } from "./attempt-summary.ts";
import {
  attemptTimeEstimateSchema,
  attemptTimeSchema,
} from "./attempt-time-ledger.ts";
import { enabledCapabilitiesFieldSchema } from "./capability.ts";
import { studentAnswerSchema } from "./grading.ts";
import {
  studentUnitAttemptRecordSchema,
  studentUnitAttemptSummarySchema,
} from "./student-course-api.ts";

/** 课时讲练页（kind: lesson）内嵌闯关开卷、单题提交与着陆页契约。 */

export const lessonBlockSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("md"),
    md: z.string().min(1),
  }),
  z.object({
    type: z.literal("question"),
    questionId: z.string().min(1),
  }),
]);

export const lessonStartDataSchema = z
  .object({
    time: attemptTimeSchema.optional(),
    timeEstimate: attemptTimeEstimateSchema.optional(),
    lecture: z.object({
      id: z.uuid(),
      title: z.string().min(1),
      topic: z.string().nullable(),
      courseId: z.uuid().nullable(),
      courseName: z.string().min(1).nullable(),
    }),
    blocks: z.array(lessonBlockSchema),
    attempt: attemptSummarySchema,
    questions: z.array(attemptQuestionPublicSchema),
    drafts: z.record(z.string(), studentAnswerSchema),
    draftRevisions: z
      .record(z.string(), z.number().int().nonnegative())
      .optional(),
    hintsOpened: z.record(z.string(), hintOpenedEntrySchema.array()),
    released: z.record(z.string(), attemptResultQuestionSchema),
    summary: attemptScoreSummarySchema.nullable(),
    enabledCapabilities: enabledCapabilitiesFieldSchema,
  })
  .superRefine((data, ctx) => {
    if (data.attempt.sourceType !== "lesson") {
      ctx.addIssue({
        code: "custom",
        path: ["attempt", "sourceType"],
        message:
          "状态-形态不一致：讲练开卷数据只承载 lesson 来源的 attempt（其余来源走通用草稿/结果视图）",
      });
    }
    if (data.attempt.status !== "draft" && data.summary === null) {
      ctx.addIssue({
        code: "custom",
        path: ["summary"],
        message:
          "状态-形态不一致：attempt 已完成（submitted/graded）但 summary 为 null（完成后汇总必须非空）",
      });
    }
  });

export const lessonQuestionSubmitDataSchema = z.object({
  question: attemptResultQuestionSchema,
  summary: attemptScoreSummarySchema,
  attempt: attemptSummarySchema,
});

export const lessonLandingDataSchema = z.object({
  lectureId: z.uuid(),
  title: z.string().min(1),
  topic: z.string().nullable(),
  courseId: z.uuid().nullable(),
  courseName: z.string().min(1).nullable(),
  questionCount: z.number().int().min(0),
  typeDistribution: z.record(z.string(), z.number().int().min(1)),
  attempts: z.array(studentUnitAttemptRecordSchema),
  summary: studentUnitAttemptSummarySchema.nullable(),
});

export type LessonBlock = z.infer<typeof lessonBlockSchema>;
export type LessonStartData = z.infer<typeof lessonStartDataSchema>;
export type LessonLandingData = z.infer<typeof lessonLandingDataSchema>;
export type LessonQuestionSubmitData = z.infer<
  typeof lessonQuestionSubmitDataSchema
>;
