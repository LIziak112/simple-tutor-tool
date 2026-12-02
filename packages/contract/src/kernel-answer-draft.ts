import { z } from "zod";

export const kernelDraftValueSchema = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);

export const kernelAnswerDraftSchema = z.object({
  revision: z.number().int().nonnegative(),
  value: kernelDraftValueSchema.nullable(),
}).strict();

export const writeKernelAnswerDraftSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  value: kernelDraftValueSchema.nullable(),
}).strict();

export type KernelAnswerDraft = z.infer<typeof kernelAnswerDraftSchema>;
export type WriteKernelAnswerDraft = z.infer<typeof writeKernelAnswerDraftSchema>;
