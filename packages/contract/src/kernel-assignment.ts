import { z } from 'zod';

export const kernelAssignmentAttemptSchema = z.object({
  attemptId: z.uuid(),
  runId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
  attemptNo: z.number().int().positive(),
  submittedAt: z.string().nullable(),
  feedbackMode: z.enum(['per_question', 'after_attempt']),
  allowPerQuestionFeedback: z.boolean(),
  allowedActions: z.object({ submit: z.boolean(), redo: z.boolean() }),
});
export const kernelAssignmentSessionSchema = z.object({
  title: z.string().min(1),
  allowedFeedbackModes: z.array(z.enum(['per_question', 'after_attempt'])).min(1),
  attempt: kernelAssignmentAttemptSchema.nullable(),
});
export type KernelAssignmentAttempt = z.infer<typeof kernelAssignmentAttemptSchema>;
export type KernelAssignmentSession = z.infer<typeof kernelAssignmentSessionSchema>;
