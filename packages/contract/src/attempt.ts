import { z } from "zod";
import { attemptActivitySchema } from "./attempt-activity.ts";
import {
  attemptSettlementSchema,
  attemptWriteProofFields,
} from "./attempt-session.ts";
import { questionRevisionIdSchema } from "./attempt-submission.ts";
import { attemptSummarySchema } from "./attempt-summary.ts";
import {
  attemptTimeEstimateSchema,
  attemptTimeSchema,
  responseTimeSchema,
} from "./attempt-time-ledger.ts";
import {
  attemptTimeLimitMinutesSchema,
  attemptTimingSchema,
} from "./attempt-timing.ts";
import { enabledCapabilitiesFieldSchema } from "./capability.ts";
import {
  assignmentAnswerReleaseSchema,
  assignmentDueAtSchema,
  matchingOptionsStudentSchema,
  matchingSlotSchema,
  orderingItemStudentSchema,
  questionAnswersSchema,
  questionPublicSchema,
} from "./content.ts";
import { studentAnswerSchema } from "./grading.ts";
import {
  practiceQuestionProgressSchema,
  practiceWorkflowSchema,
} from "./practice-workflow.ts";
import { reviewEvidenceMetadataSchema } from "./review-facts.ts";
import { reviewPresentationSchema } from "./review-template.ts";
import { rubricReviewSchema } from "./rubric.ts";
import {
  effectiveVerdictSchema,
  gradingPolicySchema,
  selfReviewRecordSchema,
} from "./self-review.ts";

/**
 * 作答生命周期核心契约：
 * - 草稿视图（QuestionPublic 白名单投影 + drafts）与结果视图（快照 + 公布 gate）；
 * - 逐题草稿保存、分步提示按需解锁、做题自标与分段结算。
 * 错题重练范围见 wrong-practice.ts，课时内嵌闯关见 lesson-attempt-api.ts。
 */

const attemptSettlementProgressSchema = z.strictObject({
  settlements: z.array(attemptSettlementSchema),
  nextQuestionId: z.string().min(1).nullable(),
  membership: z.record(z.string(), z.number().int().positive()),
});

export const attemptScoreSummarySchema = z.object({
  total: z.number().int().min(0),
  answered: z.number().int().min(0),
  correct: z.number().int().min(0),
  wrong: z.number().int().min(0),
  pending: z.number().int().min(0),
  unanswered: z.number().int().min(0),
  autoGradable: z.number().int().min(0),
  scoreFinal: z.number().int().min(0).max(100).nullable(),
  pendingCount: z.number().int().min(0).nullable(),
});

export const teacherMarkSchema = z.enum(["correct", "wrong"]);
export type TeacherMark = z.infer<typeof teacherMarkSchema>;

export const studentFlagSchema = z.literal("unsure");
export type StudentFlag = z.infer<typeof studentFlagSchema>;

export const attemptStartDataSchema = attemptSummarySchema;

export const hintOpenedEntrySchema = z.object({
  index: z.number().int().min(0),
  text: z.string(),
});

export const attemptQuestionPublicSchema = questionPublicSchema.extend({
  questionRevisionId: questionRevisionIdSchema,
  questionVersion: z.number().int().nonnegative().optional(),
  groupOrdinal: z.number().int().min(1).optional(),
});

export const studentPaperQuestionSchema = attemptQuestionPublicSchema.partial({
  questionRevisionId: true,
});

const attemptDraftUnitSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  questions: z.array(attemptQuestionPublicSchema),
});

export const attemptDraftDataSchema = z.object({
  timeEstimate: attemptTimeEstimateSchema.optional(),
  time: attemptTimeSchema.optional(),
  settlementProgress: attemptSettlementProgressSchema.optional(),
  attempt: attemptSummarySchema,
  title: z.string().min(1),
  courseName: z.string().nullable(),
  dueAt: assignmentDueAtSchema.nullable(),
  answerRelease: assignmentAnswerReleaseSchema,
  units: z.array(attemptDraftUnitSchema),
  drafts: z.record(z.string(), studentAnswerSchema),
  draftRevisions: z
    .record(z.string(), z.number().int().nonnegative())
    .optional(),
  hintsOpened: z.record(z.string(), hintOpenedEntrySchema.array()),
  studentFlags: z.record(z.string(), studentFlagSchema).optional(),
  legacyUnverified: z.boolean(),
  timing: attemptTimingSchema.nullable().optional(),
  enabledCapabilities: enabledCapabilitiesFieldSchema,
  practiceWorkflow: practiceWorkflowSchema.optional(),
  questionProgress: z.array(practiceQuestionProgressSchema).optional(),
});

export const attemptResultQuestionSchema = reviewEvidenceMetadataSchema.extend({
  time: responseTimeSchema.optional(),
  questionId: z.string().min(1),
  questionRevisionId: questionRevisionIdSchema.optional(),
  publicQuestion: attemptQuestionPublicSchema.optional(),
  snapshot: z.object({
    id: z.string().min(1),
    type: questionPublicSchema.shape.type,
    difficulty: questionPublicSchema.shape.difficulty,
    knowledge: questionPublicSchema.shape.knowledge,
    stemMd: z.string(),
    options: z.array(z.string()).optional(),
    hintCount: z.number().int().min(0),
    groupOrdinal: z.number().int().min(1).optional(),
    matchingOptions: matchingOptionsStudentSchema.optional(),
    matchingSlots: z.array(matchingSlotSchema).min(1).optional(),
    orderingItems: z.array(orderingItemStudentSchema).optional(),
    sortableCount: z.number().int().min(0).optional(),
    materialRefs: questionPublicSchema.shape.materialRefs.optional(),
  }),
  answers: questionAnswersSchema.nullable(),
  solutionMd: z.string().nullable(),
  answer: studentAnswerSchema.nullable(),
  autoCorrect: z.boolean().nullable(),
  teacherMark: teacherMarkSchema.nullable(),
  teacherComment: z.string().nullable(),
  finalCorrect: z.boolean().nullable(),
  answered: z.boolean(),
  studentFlag: studentFlagSchema.nullable(),
  selfReview: z
    .object({
      record: selfReviewRecordSchema.nullable(),
      revision: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
  gradingPolicy: gradingPolicySchema.nullable().optional(),
  rubricReview: rubricReviewSchema.nullable().optional(),
  hintsOpened: hintOpenedEntrySchema.array(),
});

export const selfReviewDataSchema = z.object({
  selfReview: selfReviewRecordSchema.nullable(),
  effective: effectiveVerdictSchema.nullable(),
  summary: attemptScoreSummarySchema,
});
export type SelfReviewData = z.infer<typeof selfReviewDataSchema>;

const attemptResultUnitSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  questions: z.array(attemptResultQuestionSchema),
  timeQuotaMinutes: attemptTimeLimitMinutesSchema.optional(),
});

export const attemptResultDataSchema = z.object({
  time: attemptTimeSchema.optional(),
  reviewPresentation: reviewPresentationSchema.optional(),
  attempt: attemptSummarySchema,
  title: z.string().min(1),
  courseName: z.string().nullable(),
  dueAt: assignmentDueAtSchema.nullable(),
  answersReleased: z.boolean(),
  releaseCheckedAt: z.iso.datetime().optional(),
  summary: attemptScoreSummarySchema,
  units: z.array(attemptResultUnitSchema),
  enabledCapabilities: enabledCapabilitiesFieldSchema,
  practiceWorkflow: practiceWorkflowSchema.optional(),
  activity: attemptActivitySchema.optional(),
});

export const attemptAnswerSaveRequestSchema = z
  .object({
    ...attemptWriteProofFields,
    answer: studentAnswerSchema,
    questionRevisionId: questionRevisionIdSchema.optional(),
    baseRevision: z.number().int().nonnegative().optional(),
    mutationId: z.string().uuid().optional(),
  })
  .refine(
    (value) =>
      (value.baseRevision === undefined) === (value.mutationId === undefined),
    {
      message: "答案版本与保存标识必须同时提供",
    },
  );

export const attemptMaterialRevisionsSchema = z.object({
  notes: z.record(z.string(), z.number().int().nonnegative()),
  annotations: z.record(z.string(), z.number().int().nonnegative()),
  ink: z.record(z.string(), z.number().int().nonnegative()),
});
export type AttemptMaterialRevisions = z.infer<
  typeof attemptMaterialRevisionsSchema
>;

export const attemptAnswerSaveDataSchema = z.object({
  revision: z.number().int().nonnegative().optional(),
  questionId: z.string().min(1),
  changeCount: z.number().int().nonnegative(),
});

export const hintOpenRequestSchema = z.object({
  ...attemptWriteProofFields,
  questionId: z.string().min(1, "questionId 不能为空"),
  index: z.number().int({ message: "index 必须是整数" }),
});

export const hintOpenDataSchema = z.object({
  questionId: z.string().min(1),
  index: z.number().int().min(0),
  hint: z.string(),
  hintCount: z.number().int().min(0),
  hintsUsed: z.number().int().min(0),
  hintsRemaining: z.number().int().min(0),
});

export const attemptDetailDataSchema: z.ZodType<
  AttemptDraftData | AttemptResultData
> = z
  .union([attemptDraftDataSchema, attemptResultDataSchema])
  .superRefine((data, ctx) => {
    const isDraftShape = "drafts" in data && "hintsOpened" in data;
    if (data.attempt.status === "draft" && !isDraftShape) {
      ctx.addIssue({
        code: "custom",
        path: ["attempt", "status"],
        message:
          "状态-形态不一致：attempt.status=draft 但数据是结果视图形态（应为含 drafts/hintsOpened 的草稿视图）",
      });
    } else if (data.attempt.status !== "draft" && isDraftShape) {
      ctx.addIssue({
        code: "custom",
        path: ["attempt", "status"],
        message:
          "状态-形态不一致：attempt.status 为 submitted/graded 但数据是草稿视图形态（应为含 summary/answersReleased 的结果视图）",
      });
    }
  });

export const attemptFlagRequestSchema = z.object({
  ...attemptWriteProofFields,
  flag: studentFlagSchema.nullable(),
});

export const attemptFlagDataSchema = z.object({
  questionId: z.string().min(1),
  studentFlag: studentFlagSchema.nullable(),
});

export const attemptSettlementResultSchema = z.strictObject({
  settlement: attemptSettlementSchema,
  questions: z.array(attemptResultQuestionSchema),
  answersReleased: z.boolean(),
  questionNos: z.record(z.string(), z.number().int().positive()),
});

export type AttemptStartData = z.infer<typeof attemptStartDataSchema>;
export type AttemptDraftData = z.infer<typeof attemptDraftDataSchema>;
export type AttemptQuestionPublic = z.infer<typeof attemptQuestionPublicSchema>;
export type AttemptResultQuestion = z.infer<typeof attemptResultQuestionSchema>;
export type AttemptFlagData = z.infer<typeof attemptFlagDataSchema>;
type AttemptResultData = z.infer<typeof attemptResultDataSchema>;
export type AttemptAnswerSaveRequest = z.infer<
  typeof attemptAnswerSaveRequestSchema
>;
export type AttemptAnswerSaveData = z.infer<typeof attemptAnswerSaveDataSchema>;
export type HintOpenedEntry = z.infer<typeof hintOpenedEntrySchema>;
export type HintOpenData = z.infer<typeof hintOpenDataSchema>;
export type AttemptDetailData = AttemptDraftData | AttemptResultData;
export type AttemptSettlementResult = z.infer<
  typeof attemptSettlementResultSchema
>;
