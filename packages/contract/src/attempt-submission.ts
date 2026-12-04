import { z } from "zod";
import { studentAnswerSchema } from "./grading.ts";

/** 定位本次作答时冻结的单题版本引用（responses 行 id） */
export const questionRevisionIdSchema = z
  .string()
  .min(1, "questionRevisionId 不能为空")
  .max(512)
  .refine((v) => v === v.trim(), "questionRevisionId 不能含首尾空白或为纯空白");

/** 学生答案每次保存后的服务端版本，0 表示尚无版本化保存。 */
export const answerRevisionSchema = z.number().int().nonnegative();

/** 答案冲突仅包含学生自己的云端稿。 */
export const attemptAnswerConflictCurrentSchema = z.object({
  revision: answerRevisionSchema,
  draft: studentAnswerSchema.nullable(),
});
export type AttemptAnswerConflictCurrent = z.infer<
  typeof attemptAnswerConflictCurrentSchema
>;

const attemptSubmissionConflictSchema = z.object({
  _questionId: z.string().min(1),
  _current: attemptAnswerConflictCurrentSchema,
});

const attemptSubmitRevisionSchema = z.object({
  questionId: z.string().min(1),
  questionRevisionId: questionRevisionIdSchema,
  expectedAnswerRevision: answerRevisionSchema.optional(),
});

const frozenEvidenceHeadSchema = z.object({
  versionId: z.uuid(),
  revision: z.number().int().min(1),
});
const { $schema: _frozenEvidenceMeta, ...frozenEvidenceHeadJson } =
  z.toJSONSchema(frozenEvidenceHeadSchema, { io: "input" });

export const submitEvidenceDeclarationSchema = z
  .object({
    questionId: z.string().min(1),
    state: z.enum(["none", "frozen", "missing"]),
    versionId: z.uuid().optional(),
    revision: z.number().int().min(0).optional(),
  })
  .superRefine((decl, ctx) => {
    if (decl.state === "frozen") {
      if (decl.versionId === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["versionId"],
          message: "state='frozen' 必须携带待固定版本 versionId",
        });
      }
      if (decl.revision === undefined || decl.revision < 1) {
        ctx.addIssue({
          code: "custom",
          path: ["revision"],
          message: "state='frozen' 必须携带预期 head revision（≥1）",
        });
      }
      return;
    }
    if (decl.versionId !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["versionId"],
        message: `state='${decl.state}' 不得携带版本引用`,
      });
    }
    if (decl.revision !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["revision"],
        message: `state='${decl.state}' 不得携带预期 revision`,
      });
    }
  })
  .meta({
    anyOf: [
      {
        ...frozenEvidenceHeadJson,
        properties: {
          ...frozenEvidenceHeadJson.properties,
          state: { const: "frozen" },
        },
      },
      {
        properties: { state: { enum: ["none", "missing"] } },
        not: {
          anyOf: Object.keys(frozenEvidenceHeadSchema.shape).map((key) => ({
            required: [key],
          })),
        },
      },
    ],
  });

export const ATTEMPT_SUBMIT_MAX_QUESTIONS = 500;

export const attemptSubmitRequestSchema = z.object({
  revisions: z
    .array(attemptSubmitRevisionSchema)
    .max(ATTEMPT_SUBMIT_MAX_QUESTIONS),
  confirmedSavedAnswers: z.literal(true).optional(),
  evidence: z
    .array(submitEvidenceDeclarationSchema)
    .max(ATTEMPT_SUBMIT_MAX_QUESTIONS)
    .optional(),
});

export const lessonQuestionSubmitRequestSchema = attemptSubmitRevisionSchema
  .omit({ questionId: true })
  .extend({ evidence: submitEvidenceDeclarationSchema.optional() });

type AttemptSubmitRevision = z.infer<typeof attemptSubmitRevisionSchema>;
export type SubmitEvidenceDeclaration = z.infer<
  typeof submitEvidenceDeclarationSchema
>;
export type AttemptSubmitRequest = z.infer<typeof attemptSubmitRequestSchema>;
export type LessonQuestionSubmitRequest = z.infer<
  typeof lessonQuestionSubmitRequestSchema
>;

// ---------- 部分结算请求与大卷分批提交契约 ----------

const attemptPartialQuestionSchema = z.strictObject({
  questionId: z.string().min(1),
  questionRevisionId: questionRevisionIdSchema,
  expectedAnswerRevision: answerRevisionSchema,
  evidence: submitEvidenceDeclarationSchema,
});

const attemptPartialRequestSchema = z
  .strictObject({
    workflowVersion: z.literal(1),
    workflowRevision: z.number().int().nonnegative(),
    mutationId: z.uuid(),
    questions: z
      .array(attemptPartialQuestionSchema)
      .max(ATTEMPT_SUBMIT_MAX_QUESTIONS),
  })
  .refine(
    (input) =>
      new Set(input.questions.map((q) => q.questionId)).size ===
      input.questions.length,
    "同一题不能重复选择",
  );
export type AttemptPartialRequest = z.infer<typeof attemptPartialRequestSchema>;

export const attemptBatchSubmissionSessionSchema = z.object({
  submissionId: z.uuid(),
  expiresAt: z.iso.datetime(),
});

export const attemptBatchSubmissionBatchSchema = z.strictObject({
  batchIndex: z.number().int().nonnegative(),
  revisions: z
    .array(
      attemptSubmitRevisionSchema.extend({
        expectedAnswerRevision: answerRevisionSchema,
      }),
    )
    .min(1)
    .max(ATTEMPT_SUBMIT_MAX_QUESTIONS),
  evidence: z
    .array(submitEvidenceDeclarationSchema)
    .max(ATTEMPT_SUBMIT_MAX_QUESTIONS),
});

export const attemptBatchSubmissionReceiptSchema = z.object({
  batchIndex: z.number().int().nonnegative(),
});
