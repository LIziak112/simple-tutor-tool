import { z } from "zod";
import {
  AI_API_KEY_MAX_CHARS,
  AI_CONNECTION_BASE_URL_MAX_CHARS,
  AI_CONNECTION_MODEL_MAX_CHARS,
  AI_SHARE_MAX_VALID_HOURS,
  aiConnectionFirstCredentialSchema,
  aiConnectionPublicSchema,
  aiConnectionVerifyStatusSchema,
  aiImageCapabilitySchema,
} from "./student-ai.ts";

/** 学生端 AI 通道连接管理、草稿探测与分享链接访问计数契约。 */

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

const aiConnectionMcpMemberSchema = z
  .object({
    channel: z.literal("mcp"),
    isDefault: z.boolean().optional(),
  })
  .strict();

const aiConnectionLinkMemberSchema = z
  .object({
    channel: z.literal("link"),
    defaultValidHours: shareValidHoursField().optional(),
    isDefault: z.boolean().optional(),
  })
  .strict();

export const aiConnectionCreateRequestSchema = z.discriminatedUnion("channel", [
  z
    .object({
      channel: z.literal("inapp"),
      baseUrl: z.url().max(AI_CONNECTION_BASE_URL_MAX_CHARS),
      model: z.string().trim().min(1).max(AI_CONNECTION_MODEL_MAX_CHARS),
      apiKey: z.string().min(1).max(AI_API_KEY_MAX_CHARS),
      imageCapability: aiImageCapabilitySchema.optional(),
      isDefault: z.boolean().optional(),
    })
    .strict(),
  aiConnectionMcpMemberSchema,
  aiConnectionLinkMemberSchema,
]);
export type AiConnectionCreateRequest = z.infer<
  typeof aiConnectionCreateRequestSchema
>;

export const aiConnectionPatchRequestSchema = z.discriminatedUnion("channel", [
  z
    .object({
      channel: z.literal("inapp"),
      baseUrl: z.url().max(AI_CONNECTION_BASE_URL_MAX_CHARS).optional(),
      model: z
        .string()
        .trim()
        .min(1)
        .max(AI_CONNECTION_MODEL_MAX_CHARS)
        .optional(),
      apiKey: z.string().min(1).max(AI_API_KEY_MAX_CHARS).optional(),
      imageCapability: aiImageCapabilitySchema.optional(),
      isDefault: z.boolean().optional(),
    })
    .strict(),
  aiConnectionMcpMemberSchema.extend({
    liveContextEnabled: z.boolean().optional(),
    resetToken: z.boolean().optional(),
  }),
  aiConnectionLinkMemberSchema,
]);
export type AiConnectionPatchRequest = z.infer<
  typeof aiConnectionPatchRequestSchema
>;

export const aiConnectionListDataSchema = z
  .object({
    connections: z.array(aiConnectionPublicSchema),
  })
  .strict();
export type AiConnectionListData = z.infer<typeof aiConnectionListDataSchema>;

export const aiConnectionCreateDataSchema = z
  .object({
    connection: aiConnectionPublicSchema,
    credential: aiConnectionFirstCredentialSchema.nullable(),
  })
  .strict();
export type AiConnectionCreateData = z.infer<
  typeof aiConnectionCreateDataSchema
>;

export const aiConnectionTestDataSchema = z
  .object({
    verifyStatus: aiConnectionVerifyStatusSchema,
    verifiedAt: z.string().nullable(),
    message: z.string().nullable(),
  })
  .strict();
export type AiConnectionTestData = z.infer<typeof aiConnectionTestDataSchema>;

const aiConnectionDiagnosticInputSchema = z
  .object({
    connectionId: z.uuid().optional(),
    baseUrl: z.url().max(AI_CONNECTION_BASE_URL_MAX_CHARS),
    apiKey: z.string().min(1).max(AI_API_KEY_MAX_CHARS).optional(),
  })
  .strict();

function hasDiagnosticCredential(
  input: z.infer<typeof aiConnectionDiagnosticInputSchema>,
): boolean {
  return input.apiKey !== undefined || input.connectionId !== undefined;
}

export const aiConnectionModelsRequestSchema =
  aiConnectionDiagnosticInputSchema.refine(hasDiagnosticCredential, {
    message: "请填写 API Key，或选择已保存的连接",
  });
export type AiConnectionModelsRequest = z.infer<
  typeof aiConnectionModelsRequestSchema
>;

export const aiConnectionProbeRequestSchema = aiConnectionDiagnosticInputSchema
  .extend({
    model: z.string().trim().min(1).max(AI_CONNECTION_MODEL_MAX_CHARS),
  })
  .refine(hasDiagnosticCredential, {
    message: "请填写 API Key，或选择已保存的连接",
  });
export type AiConnectionProbeRequest = z.infer<
  typeof aiConnectionProbeRequestSchema
>;

export const AI_PROVIDER_MODELS_MAX_COUNT = 2000;

export const aiConnectionModelsDataSchema = z
  .object({
    models: z
      .array(z.string().min(1).max(AI_CONNECTION_MODEL_MAX_CHARS))
      .max(AI_PROVIDER_MODELS_MAX_COUNT),
    fetchedAt: z.iso.datetime(),
  })
  .strict();
export type AiConnectionModelsData = z.infer<
  typeof aiConnectionModelsDataSchema
>;

export const aiConnectionProbeDataSchema = aiConnectionTestDataSchema.extend({
  durationMs: z.number().int().min(0),
});
export type AiConnectionProbeData = z.infer<typeof aiConnectionProbeDataSchema>;

export const aiShareAccessStatusDataSchema = z
  .object({
    viewCount: z.number().int().min(0),
    lastViewedAt: z.iso.datetime().nullable(),
  })
  .strict();
export type AiShareAccessStatusData = z.infer<
  typeof aiShareAccessStatusDataSchema
>;

export const aiConnectionPatchDataSchema = aiConnectionCreateDataSchema;
export type AiConnectionPatchData = AiConnectionCreateData;

export const aiConnectionDeleteDataSchema = z
  .object({
    id: z.uuid(),
  })
  .strict();
export type AiConnectionDeleteData = z.infer<
  typeof aiConnectionDeleteDataSchema
>;
