import { z } from "zod";
import { questionRevisionIdSchema } from "./attempt-submission.ts";
import {
  AI_BATCH_MAX_QUESTIONS,
  AI_MATERIAL_MAX_COUNT,
  AI_QUESTION_MAX_CHARS,
  AI_SHARE_MAX_VALID_HOURS,
  aiChannelSchema,
  aiFactSchema,
  aiMaterialKindSchema,
  aiMessageSchema,
  aiTaskMaterialSchema,
  aiTaskPublicSchema,
  aiTaskPurposeSchema,
  aiTaskStatusSchema,
} from "./student-ai.ts";
import { aiTaskOriginSummarySchema } from "./student-ai-origin.ts";
import {
  aiMaterialPreferenceSchema,
  aiPolicyResolutionSchema,
} from "./student-ai-policy.ts";

/**
 * 学生端 AI 伴学任务、材料、队列、MCP 写回与批量复盘契约
 * （通道连接见 ai-connection-api.ts，教师端审计记录见 teacher-ai-records-api.ts）。
 */

function apiOkExtend<T extends z.ZodType>(dataSchema: T) {
  return z.object({
    ok: z.literal(true),
    data: dataSchema,
  });
}

function questionField(label: string) {
  return z
    .string()
    .trim()
    .min(1, `${label}不能为空`)
    .max(AI_QUESTION_MAX_CHARS, `${label}最多 ${AI_QUESTION_MAX_CHARS} 个字符`);
}

function shareValidHoursField() {
  return z
    .number()
    .int()
    .min(1, "有效期至少 1 小时")
    .max(
      AI_SHARE_MAX_VALID_HOURS,
      `有效期最多 ${AI_SHARE_MAX_VALID_HOURS} 小时`,
    );
}

export const aiStatusQuerySchema = z
  .object({
    attemptId: z.uuid(),
    questionId: z.string().min(1),
  })
  .strict();

export const aiStatusDataSchema = z
  .object({
    resolution: aiPolicyResolutionSchema,
    completed: z.boolean(),
    channelDefault: aiChannelSchema.nullable(),
    connectionReady: z.boolean(),
    firstUseRequired: z.boolean(),
    taskSummary: z
      .object({
        total: z.number().int().min(0),
        active: z.number().int().min(0),
        unreadReplies: z.number().int().min(0),
      })
      .strict(),
  })
  .strict();
export type AiStatusData = z.infer<typeof aiStatusDataSchema>;
export const aiStatusOkSchema = apiOkExtend(aiStatusDataSchema);

export const aiTaskCreateRequestSchema = z
  .object({
    attemptId: z.uuid(),
    questionId: z.string().min(1),
    questionRevisionId: questionRevisionIdSchema.optional(),
    question: questionField("问题"),
    channel: aiChannelSchema,
    materials: aiMaterialPreferenceSchema,
    mutationId: z.string().min(1),
    quickButtonId: z.string().min(1).optional(),
    purpose: aiTaskPurposeSchema.optional(),
  })
  .strict();
export type AiTaskCreateRequest = z.infer<typeof aiTaskCreateRequestSchema>;

export const aiTaskUpdatePendingRequestSchema = z
  .object({
    question: questionField("问题").optional(),
  })
  .strict();

export const aiTaskFollowupRequestSchema = z
  .object({
    question: questionField("追问"),
    mutationId: z.string().min(1),
  })
  .strict();
export type AiTaskFollowupRequest = z.infer<typeof aiTaskFollowupRequestSchema>;

export const aiTaskFollowupDataSchema = z
  .object({
    task: aiTaskPublicSchema,
    messages: z.array(aiMessageSchema),
  })
  .strict();
export type AiTaskFollowupData = z.infer<typeof aiTaskFollowupDataSchema>;

export const aiTaskShareRequestSchema = z
  .object({
    validHours: shareValidHoursField().optional(),
  })
  .strict();

export const aiTaskShareDataSchema = z
  .object({
    ticketUrl: z.string().min(1),
    snapshotAt: z.string().min(1),
    expiresAt: z.string().min(1),
    task: aiTaskPublicSchema.optional(),
  })
  .strict();
export type AiTaskShareData = z.infer<typeof aiTaskShareDataSchema>;

export const aiTaskShareRevokeDataSchema = z
  .object({
    revokedCount: z.number().int().min(0),
  })
  .strict();

const aiTaskListCursorSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/, "分页游标格式非法");

export const aiTaskListQuerySchema = z
  .object({
    attemptId: z.uuid().optional(),
    questionId: z.string().min(1).optional(),
    status: aiTaskStatusSchema.optional(),
    archived: z.enum(["exclude", "only"]).optional(),
    limit: z.number().int().min(1).max(50).default(20),
    cursor: aiTaskListCursorSchema.optional(),
  })
  .strict();
export type AiTaskListQuery = z.infer<typeof aiTaskListQuerySchema>;

export const aiTaskListDataSchema = z
  .object({
    tasks: z.array(aiTaskPublicSchema),
    nextCursor: z.string().nullable(),
    origins: z.record(z.string(), aiTaskOriginSummarySchema).optional(),
  })
  .strict();
export type AiTaskListData = z.infer<typeof aiTaskListDataSchema>;

export const aiTaskDetailDataSchema = z
  .object({
    task: aiTaskPublicSchema,
    messages: z.array(aiMessageSchema),
    facts: z.array(aiFactSchema),
  })
  .strict();
export type AiTaskDetailData = z.infer<typeof aiTaskDetailDataSchema>;

export const aiQueueSummaryDataSchema = z
  .object({
    pendingCount: z.number().int().min(0),
    processingCount: z.number().int().min(0),
    unreadReplyCount: z.number().int().min(0),
  })
  .strict();
export type AiQueueSummaryData = z.infer<typeof aiQueueSummaryDataSchema>;

export const aiMaterialBatchUploadItemSchema = z
  .object({
    kind: aiMaterialKindSchema,
    pageIndex: z.number().int().min(0).max(11),
    pixelWidth: z.number().int().positive(),
    pixelHeight: z.number().int().positive(),
    pngBase64: z.string().min(1),
  })
  .strict();
export type AiMaterialBatchUploadItem = z.infer<
  typeof aiMaterialBatchUploadItemSchema
>;

export const aiMaterialBatchUploadRequestSchema = z
  .object({
    items: z
      .array(aiMaterialBatchUploadItemSchema)
      .max(AI_MATERIAL_MAX_COUNT),
    finalize: z.literal(true),
  })
  .strict();
export type AiMaterialBatchUploadRequest = z.infer<
  typeof aiMaterialBatchUploadRequestSchema
>;

export const aiMaterialUploadReceiptDataSchema = z
  .object({
    materials: z.array(aiTaskMaterialSchema),
    totalBytes: z.number().int().min(0),
  })
  .strict();
export type AiMaterialUploadReceiptData = z.infer<
  typeof aiMaterialUploadReceiptDataSchema
>;

const aiMcpTaskRefSchema = z
  .object({
    taskId: z.uuid(),
    attemptId: z.uuid(),
    questionId: z.string().min(1),
    questionRevisionId: questionRevisionIdSchema,
    status: aiTaskStatusSchema,
    createdAt: z.string().min(1),
  })
  .strict();

export const aiMcpListMyTasksDataSchema = z
  .object({
    tasks: z.array(aiMcpTaskRefSchema),
  })
  .strict();

export const aiMcpSubmitReplyRequestSchema = z
  .object({
    taskId: z.uuid(),
    leaseToken: z.string().min(1),
    replyMarkdown: z.string().min(1, "回信不能为空"),
  })
  .strict();

const aiBatchReviewItemSchema = z
  .object({
    attemptId: z.uuid(),
    questionId: z.string().min(1),
  })
  .strict();

export const aiBatchReviewCreateRequestSchema = z
  .object({
    items: z
      .array(aiBatchReviewItemSchema)
      .min(1, "至少选择一道题")
      .max(
        AI_BATCH_MAX_QUESTIONS,
        `单次批量最多 ${AI_BATCH_MAX_QUESTIONS} 道题`,
      ),
    channel: aiChannelSchema,
    question: questionField("复盘诉求"),
    mutationId: z.string().min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const item of value.items) {
      const key = `${item.attemptId}\n${item.questionId}`;
      if (seen.has(key)) {
        ctx.addIssue({ code: "custom", message: "批量条目重复" });
        return;
      }
      seen.add(key);
    }
  });
export type AiBatchReviewCreateRequest = z.infer<
  typeof aiBatchReviewCreateRequestSchema
>;

export const aiBatchCreateItemResultSchema = z
  .object({
    attemptId: z.uuid(),
    questionId: z.string().min(1),
    outcome: z.enum(["created", "already_exists", "paused", "failed"]),
    taskId: z.uuid().nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type AiBatchCreateItemResult = z.infer<
  typeof aiBatchCreateItemResultSchema
>;

export const aiBatchCreateDataSchema = z
  .object({
    items: z.array(aiBatchCreateItemResultSchema),
    summary: z
      .object({
        created: z.number().int().min(0),
        alreadyExists: z.number().int().min(0),
        paused: z.number().int().min(0),
        failed: z.number().int().min(0),
      })
      .strict(),
  })
  .strict();
export type AiBatchCreateData = z.infer<typeof aiBatchCreateDataSchema>;
export const aiBatchCreateOkSchema = apiOkExtend(aiBatchCreateDataSchema);
