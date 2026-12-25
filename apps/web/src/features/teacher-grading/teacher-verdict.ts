import { OperationIdSchema, RunIdSchema, type PublicContentItem } from '@ownclass/workspace-shell/core';
import { z } from 'zod';
import { ApiError } from '@/lib/api-error';
import { randomUuid } from '@/lib/uuid';

const id = z.string().min(1).regex(/^[a-zA-Z0-9._:-]+$/);
export const gradingRevision = z.number().int().nonnegative();
export const gradingTarget = z.strictObject({
  scope: z.literal('slot'), deliveryId: id, nodeId: id, slotId: id, unitId: id,
});
export const verdictReceipt = z.object({
  factId: id, casRevision: gradingRevision, runSeq: gradingRevision.optional(),
});
export type GradingTarget = z.infer<typeof gradingTarget>;
export type VerdictReceipt = z.infer<typeof verdictReceipt>;
export type TeacherPublicItem = Omit<PublicContentItem, 'ownerPrincipalId' | 'restrictedAssetKeys'>;

const commandFields = {
  kind: z.literal('record_verdict'), runId: RunIdSchema, operationId: OperationIdSchema,
  target: gradingTarget, expectedRevision: gradingRevision,
};
const verdictCommand = z.discriminatedUnion('action', [
  z.strictObject({
    ...commandFields, action: z.literal('assert'), lane: z.literal('manual'),
    outcome: z.enum(['correct', 'incorrect', 'partial']), score: z.number().min(0).max(1),
    rationale: z.string().trim().min(1).optional(),
  }),
  z.strictObject({ ...commandFields, action: z.literal('revoke'), revokedFactId: id }),
]).refine(command => command.action === 'revoke' ||
  (command.outcome === 'correct' ? command.score === 1 :
    command.outcome === 'incorrect' ? command.score === 0 : command.score > 0 && command.score < 1));
export type GradeIntent = {
  readonly target: GradingTarget;
  readonly expectedRevision: number;
} & (
  | { readonly action: 'assert'; readonly outcome: 'correct' | 'incorrect' | 'partial'; readonly score: number; readonly rationale?: string }
  | { readonly action: 'revoke'; readonly revokedFactId: string }
);

const directAnswer = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('explicit_blank') }),
  z.object({ kind: z.literal('scalar'), value: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]) }),
  z.object({
    kind: z.literal('artifact_ref'),
    ref: z.object({ driverId: id, artifactId: id, revision: gradingRevision }),
  }),
]);
const answer = z.union([directAnswer, z.object({ kind: z.literal('reuse_delivery'), frozenPayload: directAnswer.optional() })]);
export type TeacherDeliveryPayload = z.infer<typeof answer>;
const deliverySchema = z.object({
  factId: id, nodeId: id.optional(), runId: id.optional(),
  entries: z.array(z.object({ slotId: id, payload: answer })),
});
export type TeacherDelivery = z.infer<typeof deliverySchema>;
const resultFields = {
  outcome: z.string().optional(), score: z.number().optional(), rationale: z.string().nullish(),
};
export const teacherNodeSchema = z.object({
  nodeId: id.optional(), allowedCommands: z.array(z.string()), hasPendingEval: z.boolean().optional(),
  attempts: z.array(z.object({ deliveries: z.array(deliverySchema) })).optional(),
  feedback: z.object({
    verdictFields: z.object(resultFields).optional(),
    unitVerdicts: z.array(z.object({
      ...resultFields,
      target: z.looseObject({ scope: id, deliveryId: id.optional(), slotId: id.optional(), unitId: id.optional(), nodeId: id.optional() }),
      winningLane: z.string().optional(), winningFactId: id.optional(), latestCasRevision: gradingRevision.optional(),
    })).optional(),
  }).optional(),
});
export type TeacherNode = z.infer<typeof teacherNodeSchema>;
export const teacherViewSchema = z.object({
  runId: RunIdSchema, runCompleted: z.boolean().optional(),
  projectionVersion: z.object({
    restoreIncarnation: gradingRevision, runSeq: gradingRevision, policyRevision: gradingRevision,
    deadlineRevision: gradingRevision, authContextEpoch: gradingRevision,
  }).optional(),
  summary: z.object({ numerator: z.number(), denominator: z.number() }).optional(),
  nodes: z.record(id, teacherNodeSchema),
});

// 目录可以展示旧只读摘要，逐题作答必须与答卷和题目吻合。
export function belongsToQuestion(node: TeacherNode, runId: string, nodeId: string): boolean {
  return (!node.nodeId || node.nodeId === nodeId) &&
    node.attempts?.every(attempt => attempt.deliveries.every(delivery =>
      (!delivery.nodeId || delivery.nodeId === nodeId) && (!delivery.runId || delivery.runId === runId))) !== false;
}

export type TeacherView = z.infer<typeof teacherViewSchema>;

export function latestSubmissions(node: TeacherNode) {
  const slots = new Map<string, { deliveryId: string; entry: TeacherDelivery['entries'][number] }>();
  for (const delivery of node.attempts?.at(-1)?.deliveries ?? []) {
    for (const entry of delivery.entries) slots.set(entry.slotId, { deliveryId: delivery.factId, entry });
  }
  return slots;
}

// 明确交空也有本次提交和对应的批改项。不能用上一稿的评判给本次空答填分。
export function hasSubmittedAnswer(node: TeacherNode | undefined): boolean {
  if (!node) return false;
  for (const { deliveryId, entry } of latestSubmissions(node).values()) {
    const payload = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
    if (payload?.kind !== 'explicit_blank' || node.hasPendingEval ||
      node.feedback?.unitVerdicts?.some(({ target }) =>
        target.scope === 'slot' && target.deliveryId === deliveryId && target.slotId === entry.slotId)) return true;
  }
  return false;
}

export function makeTeacherOpId(prefix: string) {
  return OperationIdSchema.parse(`${prefix}_${randomUuid()}`);
}

const success = z.object({ ok: z.literal(true), value: z.unknown() });
const failure = z.object({ ok: z.literal(false), error: z.object({ code: id, message: z.string() }) });
const commandResult = z.object({ fact: verdictReceipt, view: teacherViewSchema });

async function requestGrading(runId: string, baseUrl: string, signal: AbortSignal | undefined, command?: z.infer<typeof verdictCommand>) {
  const timeout = AbortSignal.timeout(15_000);
  const response = await globalThis.fetch(
    `${baseUrl}/api/kernel/runs/${encodeURIComponent(runId)}/${command ? 'commands' : 'view'}`,
    {
      method: command ? 'POST' : 'GET', credentials: 'include',
      headers: { 'x-portal': 'teacher', ...(command ? { 'content-type': 'application/json' } : {}) },
      ...(command ? { body: JSON.stringify(command) } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    },
  );
  const raw: unknown = await response.json().catch(() => null);
  const error = failure.safeParse(raw);
  if (response.status === 409 || (error.success && error.data.error.code === 'WORKFLOW_MUTATION_CONFLICT')) {
    throw new ApiError('WORKFLOW_MUTATION_CONFLICT', '批改记录已更新，请刷新后核对。', 409);
  }
  if (error.success) throw new ApiError(error.data.error.code, error.data.error.message, response.status);
  const data = success.safeParse(raw);
  if (!response.ok || !data.success) throw new ApiError('BAD_GRADING_RESPONSE', '未收到完整的批改结果，请重试。', response.status);
  return data.data.value;
}

export async function readGradingView(runId: string, baseUrl: string, signal: AbortSignal): Promise<TeacherView> {
  const result = teacherViewSchema.safeParse(await requestGrading(RunIdSchema.parse(runId), baseUrl, signal));
  if (!result.success || result.data.runId !== runId) throw new Error('批改结果与当前答卷不符。');
  return result.data;
}

export async function postTeacherVerdict(
  runId: string, intent: GradeIntent, operationId: string, baseUrl = '', signal?: AbortSignal,
) {
  const command = verdictCommand.safeParse({
    kind: 'record_verdict', runId, operationId, ...intent, ...(intent.action === 'assert' ? { lane: 'manual' } : {}),
  });
  if (!command.success) throw new ApiError('INVALID_VERDICT', '题目或分数无效，请刷新后核对。', 400);
  const result = commandResult.safeParse(await requestGrading(runId, baseUrl, signal, command.data));
  if (!result.success || result.data.view.runId !== runId) throw new Error('批改结果不完整，请重试。');
  return result.data;
}
