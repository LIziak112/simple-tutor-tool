import { z } from "zod";
import {
  aiChannelSchema,
  aiMaterialKindSchema,
  aiTaskStatusSchema,
} from "./student-ai.ts";
import { aiTeachingModeSchema } from "./student-ai-policy.ts";

/**
 * 教师端单卷单题 AI 求助详情只读契约（唯一真源）：
 * - 纯声明式线路结构，不包含中文意图正则启发式（分类逻辑归位 `apps/server`）；
 * - 淘汰零调用者的旧版死结构 `aiTeacherAttemptRecordsDataSchema` / `aiTeacherTaskDetailDataSchema`。
 */

/** 教师端 AI 求助意图分类标签（平实中文四分类，由服务端按提问与阶段推导） */
export const aiHelpCategoryLabelSchema = z.enum([
  "思路引导",
  "概念追问",
  "步骤核查",
  "错因复盘",
]);
export type AiHelpCategoryLabel = z.infer<typeof aiHelpCategoryLabelSchema>;

/** 教师端单题求助材料预览条目（仅 state=ready 时带教师端鉴权 imageUrl，不暴露内部 pngPath） */
export const teacherAiHelpMaterialItemSchema = z
  .object({
    id: z.uuid(),
    kind: aiMaterialKindSchema,
    pageIndex: z.number().int().min(0),
    pixelWidth: z.number().int().positive(),
    pixelHeight: z.number().int().positive(),
    byteSize: z.number().int().positive(),
    state: z.enum(["pending", "ready", "failed", "missing"]),
    missingReason: z.string().nullable(),
    imageUrl: z.string().min(1).nullable(),
  })
  .strict();
export type TeacherAiHelpMaterialItem = z.infer<
  typeof teacherAiHelpMaterialItemSchema
>;

/** 单次问答轮次（支持首问与同题多轮追问） */
export const teacherAiHelpTurnSchema = z
  .object({
    turnIndex: z.number().int().min(1),
    categoryLabel: aiHelpCategoryLabelSchema,
    studentPromptMd: z.string().min(1),
    aiReplyMd: z.string().nullable(),
    createdAt: z.string().min(1),
    completedAt: z.string().nullable(),
  })
  .strict();
export type TeacherAiHelpTurn = z.infer<typeof teacherAiHelpTurnSchema>;

/** 教师端可见的单条 AI 求助任务完整对话与附件记录 */
export const teacherAiHelpTaskItemSchema = z
  .object({
    taskId: z.uuid(),
    attemptId: z.uuid(),
    questionId: z.string().min(1),
    channel: aiChannelSchema,
    status: aiTaskStatusSchema,
    modeAtSend: aiTeachingModeSchema,
    beforeSubmit: z.boolean(),
    categoryLabel: aiHelpCategoryLabelSchema,
    studentPromptMd: z.string().min(1),
    aiReplyMd: z.string().nullable(),
    errorText: z.string().nullable(),
    createdAt: z.string().min(1),
    completedAt: z.string().nullable(),
    replyDeliveredAt: z.string().nullable(),
    materials: z.array(teacherAiHelpMaterialItemSchema),
    turns: z.array(teacherAiHelpTurnSchema),
  })
  .strict();
export type TeacherAiHelpTaskItem = z.infer<typeof teacherAiHelpTaskItemSchema>;

/** GET /api/teacher/attempts/:id/ai-help 响应 data */
export const teacherAttemptAiHelpDataSchema = z
  .object({
    attemptId: z.uuid(),
    runId: z.string().min(1),
    questionId: z.string().min(1).nullable(),
    tasks: z.array(teacherAiHelpTaskItemSchema),
  })
  .strict();
export type TeacherAttemptAiHelpData = z.infer<
  typeof teacherAttemptAiHelpDataSchema
>;
