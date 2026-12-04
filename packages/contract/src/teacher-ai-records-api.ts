import { z } from "zod";
import {
  aiChannelSchema,
  aiHelpQuestionFactsSchema,
  aiMessageSchema,
  aiTaskStatusSchema,
  aiTaskTeacherSchema,
  aiTeacherFactSchema,
} from "./student-ai.ts";
import { aiTeachingModeSchema } from "./student-ai-policy.ts";

/** 教师端 AI 伴学审计与督学记录只读契约。 */

const aiTeacherTaskRecordSchema = z
  .object({
    taskId: z.uuid(),
    questionId: z.string().min(1),
    status: aiTaskStatusSchema,
    channel: aiChannelSchema,
    modeAtSend: aiTeachingModeSchema,
    beforeSubmit: z.boolean(),
    question: z.string().min(1),
    hasReply: z.boolean(),
    replyDeliveredAt: z.string().nullable(),
    errorText: z.string().nullable(),
    retryCount: z.number().int().min(0),
    archivedAt: z.string().nullable(),
    cancelRequestedAt: z.string().nullable(),
    createdAt: z.string().min(1),
    facts: z.array(aiTeacherFactSchema),
  })
  .strict();

export const aiTeacherAttemptRecordsDataSchema = z
  .object({
    attemptId: z.uuid(),
    questions: z.array(
      z
        .object({
          questionId: z.string().min(1),
          facts: aiHelpQuestionFactsSchema,
        })
        .strict(),
    ),
    records: z.array(aiTeacherTaskRecordSchema),
  })
  .strict();
export type AiTeacherAttemptRecordsData = z.infer<
  typeof aiTeacherAttemptRecordsDataSchema
>;

export const aiTeacherTaskDetailDataSchema = z
  .object({
    task: aiTaskTeacherSchema,
    messages: z.array(aiMessageSchema),
    facts: z.array(aiTeacherFactSchema),
  })
  .strict();
export type AiTeacherTaskDetailData = z.infer<
  typeof aiTeacherTaskDetailDataSchema
>;
