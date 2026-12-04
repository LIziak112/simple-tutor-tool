import { z } from "zod";

export * from "./content.ts";
export * from "./admin-api.ts";
export * from "./ai-connection-api.ts";
export * from "./ai-prompt-settings.ts";
export * from "./analytics-api.ts";
export * from "./annotation.ts";
export * from "./answer-kinds/types.ts";
export * from "./answer-kinds.ts";
export * from "./assignment-errors.ts";
export * from "./assignment.ts";
export * from "./attachment-api.ts";
export * from "./attempt-activity.ts";
export * from "./attempt-context.ts";
export * from "./attempt-errors.ts";
export * from "./attempt-review-v2.ts";
export * from "./attempt-session.ts";
export * from "./attempt-submission.ts";
export * from "./attempt-summary.ts";
export * from "./attempt-time-ledger.ts";
export * from "./attempt-timing.ts";
export * from "./attempt.ts";
export * from "./auth.ts";
export * from "./backup-api.ts";
export * from "./capability.ts";
export * from "./content-api.ts";
export * from "./content-signature.ts";
export * from "./course-api.ts";
export * from "./course-metadata.ts";
export * from "./create-operation.ts";
export * from "./device-api.ts";
export * from "./directives.ts";
export * from "./grading.ts";
export * from "./historical-learning-evidence.ts";
export * from "./import-api.ts";
export * from "./ink-profile.ts";
export * from "./ink.ts";
export * from "./kernel-answer-draft.ts";
export * from "./keyboard.ts";
export * from "./learning-context.ts";
export * from "./learning-event.ts";
export * from "./learning-pack-prompt.ts";
export * from "./learning-pack-v2.ts";
export * from "./learning-pack.ts";
export * from "./learning-record.ts";
export * from "./lesson-attempt-api.ts";
export * from "./library-api.ts";
export * from "./material.ts";
export * from "./mcp-api.ts";
export * from "./media-api.ts";
export * from "./memo-api.ts";
export * from "./memo-sharing.ts";
export * from "./note.ts";
export * from "./personal-api.ts";
export * from "./practice-question-submit.ts";
export * from "./practice-workflow.ts";
export * from "./question-node.ts";
export * from "./question-process.ts";
export * from "./question-review-api.ts";
export * from "./result-counts.ts";
export * from "./review-facts.ts";
export * from "./review-pack-preview.ts";
export * from "./review-pack.ts";
export * from "./review-template.ts";
export * from "./rubric.ts";
export * from "./self-review.ts";
export * from "./shared-api.ts";
export * from "./student-ai-api.ts";
export * from "./student-ai-attempt-review.ts";
export * from "./student-ai-display.ts";
export * from "./student-ai-origin.ts";
export * from "./student-ai-policy.ts";
export * from "./student-ai.ts";
export * from "./student-course-api.ts";
export * from "./student-mcp-live-focus.ts";
export * from "./student-notebook-api.ts";
export * from "./student-records-api.ts";
export * from "./student.ts";
export * from "./teacher-ai-records-api.ts";
export * from "./teacher-attempt-api.ts";
export * from "./teacher-mark-errors.ts";
export * from "./wrong-practice.ts";

/** 错误码：大写字母开头，只含大写字母/数字/下划线 */
export const errorCodeSchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]*$/, "错误码必须是 UPPER_SNAKE_CODE 格式");

/** 成功响应壳 */
export const apiOkSchema = z.object({
  ok: z.literal(true),
  data: z.unknown(),
});

/** 失败响应壳 */
export const apiErrSchema = z.object({
  ok: z.literal(false),
  error: errorCodeSchema,
  message: z.string().min(1),
});

/** 任意 API 响应（成功或失败的联合，按 ok 判别） */
export const apiResponseSchema = z.discriminatedUnion("ok", [
  apiOkSchema,
  apiErrSchema,
]);

export type ApiOk = z.infer<typeof apiOkSchema>;
export type ApiErr = z.infer<typeof apiErrSchema>;
