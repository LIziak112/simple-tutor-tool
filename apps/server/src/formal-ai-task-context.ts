import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type {
  ActorContext,
  ActorOpaqueId,
  Clock,
} from '@learning-kernel/core';
import type { SqliteAuthorityStore } from '@ownclass/authority-store';
import type { SqliteCognitiveStore } from '@ownclass/cognitive-core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  AI_REPLY_MAX_CHARS,
  AI_TASK_ALLOWED_ACTIONS,
  aiContextSnapshotSchema,
  aiFactSchema,
  aiMcpClaimViewSchema,
  aiMcpListMyTasksDataSchema,
  aiMcpSubmitReplyRequestSchema,
  aiMessageSchema,
  aiTaskMaterialInternalSchema,
  aiTaskPublicSchema,
  aiTaskUpdatePendingRequestSchema,
  questionAnswersSchema,
  type AiConnectionPublic,
  type AiContextSnapshot,
  type AiMessage,
  type AiPolicyResolution,
  type AiTaskCreateRequest,
  type AiTaskPublic,
  type AiTeachingMode,
} from '@tutor/contract';
import { readStudentAiPolicy } from './ai-policy-service.js';
import {
  readStudentLearning,
  type AuthorizeLearningRead,
} from './student-learning-reads.js';

const formalAiTaskLeaseSchema = z
  .object({
    tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
    leaseUntil: z.string().min(1),
    connectionId: z.uuid(),
  })
  .strict();

export const formalAiTaskRecordSchema = z
  .object({
    kind: z.literal('formal_ai_task'),
    schemaVersion: z.literal(1),
    mutationId: z.string().min(1),
    task: aiTaskPublicSchema,
    contextSnapshot: aiContextSnapshotSchema,
    messages: z.array(aiMessageSchema),
    facts: z.array(aiFactSchema),
    awaitingMaterialsUntil: z.string().nullable().optional(),
    internalMaterials: z.array(aiTaskMaterialInternalSchema).optional(),
    lease: formalAiTaskLeaseSchema.nullable().optional(),
    shareTickets: z
      .array(
        z.object({
          tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
          expiresAt: z.iso.datetime(),
          context: aiContextSnapshotSchema,
          studentQuestion: z.string().min(1),
          questionLabel: z.string().min(1),
        }),
      )
      .optional(),
    followups: z
      .array(
        z
          .object({
            mutationId: z.string().min(1),
            question: z.string().min(1),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

export type FormalAiTaskRecord = z.infer<typeof formalAiTaskRecordSchema>;
export type FormalAiMcpListData = z.infer<typeof aiMcpListMyTasksDataSchema>;
export type FormalAiMcpClaimView = z.infer<typeof aiMcpClaimViewSchema>;
export type FormalAiMcpSubmitReplyInput = z.infer<typeof aiMcpSubmitReplyRequestSchema>;
export type FormalAiMcpReplyResult = {
  readonly task: AiTaskPublic;
  readonly message: AiMessage;
  readonly truncated: boolean;
};
export type FormalAiQueueAction = 'archive' | 'cancel' | 'resume' | 'retry';
export type FormalAiTaskUpdatePendingInput = z.infer<typeof aiTaskUpdatePendingRequestSchema>;

export type FormalAiTaskErrorCode =
  | 'AI_CONNECTION_REQUIRED'
  | 'AI_MATERIAL_COUNT'
  | 'AI_MATERIAL_TOO_LARGE'
  | 'AI_POLICY_DISABLED'
  | 'AI_TASK_CONFLICT'
  | 'CAPABILITY_UNAVAILABLE'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR';

export class FormalAiTaskError extends Error {
  constructor(
    public readonly code: FormalAiTaskErrorCode,
    message: string,
    public readonly status: 400 | 403 | 404 | 409 | 503,
  ) {
    super(message);
    this.name = 'FormalAiTaskError';
  }
}

export type FormalAiTaskServiceDeps = {
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly clock: Clock;
  readonly cognitiveStore: SqliteCognitiveStore;
  readonly authorityStore: SqliteAuthorityStore;
  readonly resolveActorOpaqueId: (actor: ActorContext) => ActorOpaqueId;
  readonly authorizeLearningRead: AuthorizeLearningRead;
  readonly wakeWorker?: () => void;
  readonly blobDir?: string;
};

const handleOptionsBlobDirSchema = z.object({
  blobDir: z.string().min(1),
});

export function resolveFormalAiBlobDir(
  deps: Pick<FormalAiTaskServiceDeps, 'blobDir' | 'handle'>,
  overrideBlobDir?: string,
): string {
  if (overrideBlobDir && overrideBlobDir.trim().length > 0) {
    return overrideBlobDir;
  }
  if (deps.blobDir && deps.blobDir.trim().length > 0) {
    return deps.blobDir;
  }
  const rawOptions: unknown = Reflect.get(deps.handle, 'options');
  const parsed = handleOptionsBlobDirSchema.safeParse(rawOptions);
  if (parsed.success) {
    return parsed.data.blobDir;
  }
  throw new FormalAiTaskError('CAPABILITY_UNAVAILABLE', 'AI 任务材料存储目录不可用。', 503);
}

export interface FormalAiTaskUnlockedRepo {
  readonly deps: FormalAiTaskServiceDeps;
  learnerOpaqueId(actor: ActorContext): ActorOpaqueId;
  readRawRecord(actor: ActorContext, taskId: string): FormalAiTaskRecord | null;
  readReconciledRecord(actor: ActorContext, taskId: string): FormalAiTaskRecord | null;
  reconcileRecordInLock(actor: ActorContext, record: FormalAiTaskRecord): FormalAiTaskRecord;
  listRecords(actor: ActorContext): readonly FormalAiTaskRecord[];
  persistRecord(actor: ActorContext, record: FormalAiTaskRecord, createOrigin?: number): void;
  unchanged(actor: ActorContext, record: FormalAiTaskRecord): boolean;
  requireUnchanged(actor: ActorContext, record: FormalAiTaskRecord): void;
}

export interface FormalAiTaskLockingRepo extends FormalAiTaskUnlockedRepo {
  exclusive<T>(actor: ActorContext, fn: () => Promise<T> | T): Promise<T>;
}

export function requireUsableMode(
  resolution: AiPolicyResolution,
  dispatchedMode?: AiTeachingMode,
): AiTeachingMode {
  if (
    !resolution.usable ||
    resolution.mode === undefined ||
    (dispatchedMode === 'open_study' && resolution.mode === 'guided_only')
  ) {
    throw new FormalAiTaskError('AI_POLICY_DISABLED', '当前教学策略不允许此 AI 操作。', 403);
  }
  return resolution.mode;
}

export function allowedActionsForChannel(
  channel: AiTaskPublic['channel'],
  actions: readonly AiTaskPublic['allowedActions'][number][],
): AiTaskPublic['allowedActions'] {
  return channel === 'link' ? [...actions] : actions.filter((action) => action !== 'share');
}

export function transcriptId(taskId: string): string {
  return `ai_task_${taskId}`;
}

export function projectExpiredMcpLease(
  record: FormalAiTaskRecord,
  nowIso: string,
): { readonly changed: boolean; readonly record: FormalAiTaskRecord } {
  const expired =
    record.task.channel === 'mcp' &&
    record.task.status === 'claimed' &&
    record.lease !== null &&
    record.lease !== undefined &&
    Date.parse(record.lease.leaseUntil) <= Date.parse(nowIso);
  if (!expired) return { changed: false, record };
  return {
    changed: true,
    record: formalAiTaskRecordSchema.parse({
      ...record,
      task: {
        ...record.task,
        status: 'created',
        allowedActions: allowedActionsForChannel(record.task.channel, AI_TASK_ALLOWED_ACTIONS.created),
        updatedAt: nowIso,
      },
      lease: null,
    }),
  };
}

export function ownsMcpConnection(
  db: Database.Database,
  actor: ActorContext,
  connectionId: string,
): boolean {
  const parsed = z.uuid().safeParse(connectionId);
  if (!parsed.success) return false;
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM host_student_ai_connections
         WHERE id = ? AND namespace_id = ? AND student_id = ?
           AND base_url = 'channel://mcp'`,
      )
      .get(parsed.data, actor.namespaceId, actor.principalId),
  );
}

function textFromPayload(payload: unknown): string {
  const scalar = z
    .object({
      kind: z.literal('scalar'),
      value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
    })
    .passthrough()
    .safeParse(payload);
  if (scalar.success) {
    return typeof scalar.data.value === 'string'
      ? scalar.data.value
      : JSON.stringify(scalar.data.value);
  }
  return JSON.stringify(payload);
}

function studentAnswerText(
  entries: readonly { readonly payload: unknown }[] | undefined,
): string | null {
  if (!entries || entries.length === 0) return null;
  return entries.map((entry) => textFromPayload(entry.payload)).join('\n');
}

function referenceAnswerMarkdown(asset: unknown): string | null {
  const parsed = questionAnswersSchema.safeParse(asset);
  return parsed.success ? JSON.stringify(parsed.data) : null;
}

function missingNoteFor(
  referenceAnswerMd: string | null,
  solutionMd: string | null,
): AiContextSnapshot['missingNote'] {
  if (referenceAnswerMd !== null && solutionMd !== null) return null;
  if (referenceAnswerMd !== null) return 'no_solution';
  if (solutionMd !== null) return 'no_reference_answer';
  return 'neither';
}

export function contextForDispatch(
  snapshot: AiContextSnapshot,
  disclose: boolean,
  promptSnapshotMd: string,
): AiContextSnapshot {
  if (disclose) return { ...snapshot, promptSnapshotMd };
  const { rubric: _rubric, ...context } = snapshot;
  return {
    ...context,
    referenceAnswerMd: null,
    solutionMd: null,
    missingNote: 'neither',
    promptSnapshotMd,
  };
}

export function contextVersionOf(snapshot: AiContextSnapshot): string {
  return `sha256:${crypto
    .createHash('sha256')
    .update(JSON.stringify(snapshot), 'utf8')
    .digest('hex')}`;
}

const TRUNCATED_REPLY_SUFFIX = '\n\n[系统：回信超过长度上限，已截断。]';

export function boundReply(replyMarkdown: string): {
  readonly contentMd: string;
  readonly truncated: boolean;
} {
  if (replyMarkdown.length <= AI_REPLY_MAX_CHARS) {
    return { contentMd: replyMarkdown, truncated: false };
  }
  return {
    contentMd:
      replyMarkdown.slice(0, AI_REPLY_MAX_CHARS - TRUNCATED_REPLY_SUFFIX.length) +
      TRUNCATED_REPLY_SUFFIX,
    truncated: true,
  };
}

export function configuredChannelBaseUrl(channel: AiTaskCreateRequest['channel']): string {
  switch (channel) {
    case 'inapp':
      return 'https://%';
    case 'mcp':
      return 'channel://mcp';
    case 'link':
      return 'channel://link';
    default: {
      const _exhaustive: never = channel;
      return _exhaustive;
    }
  }
}

export function isConnectionReady(connection: AiConnectionPublic): boolean {
  switch (connection.channel) {
    case 'inapp':
    case 'mcp':
      return connection.verifyStatus !== 'needs_rekey';
    case 'link':
      return true;
    default: {
      const _exhaustive: never = connection;
      return _exhaustive;
    }
  }
}

async function readAiQuestion(
  deps: FormalAiTaskServiceDeps,
  actor: ActorContext,
  attemptId: string,
  questionId: string,
) {
  const runs = await readStudentLearning(
    deps.handle,
    deps.getDb(),
    actor,
    deps.authorizeLearningRead,
    new Set([attemptId]),
  );
  const run = runs.find((candidate) => candidate.record.attemptId === attemptId);
  if (!run) {
    throw new FormalAiTaskError('NOT_FOUND', '学习记录不存在或无权访问。', 404);
  }
  const { runId } = run.record;
  const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
  const originErasureSeq = deps.authorityStore.getRunOriginErasureSeq(runId) ?? 0;
  if (
    !anchor ||
    deps.authorityStore.isRunErased({
      namespaceId: actor.namespaceId,
      runId,
      learnerOpaqueId: anchor.learnerOpaqueId,
      originErasureSeq,
    })
  ) {
    throw new FormalAiTaskError('NOT_FOUND', '学习记录不存在或无权访问。', 404);
  }
  const node = run.nodes.find((candidate) => candidate.nodeId === questionId);
  if (!node || !node.projected.active || !node.question || !node.revision) {
    throw new FormalAiTaskError('NOT_FOUND', '题目不存在或无权访问。', 404);
  }
  const beforeSubmit = run.record.submittedAt === null;
  const completed = !beforeSubmit && node.projected.feedback !== undefined;
  return { node, question: node.question, revision: node.revision, beforeSubmit, completed, originErasureSeq };
}

export async function assembleFormalAiContextSnapshot(
  deps: FormalAiTaskServiceDeps,
  actor: ActorContext,
  input: {
    readonly attemptId: string;
    readonly questionId: string;
    readonly expectedRevision?: string;
    readonly purpose?: AiTaskCreateRequest['purpose'];
  },
): Promise<{
  readonly contextSnapshot: AiContextSnapshot;
  readonly beforeSubmit: boolean;
  readonly snapshotAt: string;
  readonly resolution: AiPolicyResolution;
  readonly originErasureSeq: number;
}> {
  const { node, question, revision, beforeSubmit, completed, originErasureSeq } =
    await readAiQuestion(deps, actor, input.attemptId, input.questionId);
  if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
    throw new FormalAiTaskError('AI_TASK_CONFLICT', '题目版本已变化，请刷新后重试。', 409);
  }
  if (question.stemMd.trim().length === 0) {
    throw new FormalAiTaskError('VALIDATION_ERROR', '题目快照缺少题干。', 400);
  }
  const snapshotAt = deps.clock.nowIso();
  const { resolution, prompt: promptSnapshotMd } = readStudentAiPolicy(
    deps.getDb(),
    actor,
    completed,
  );
  const disclosure =
    completed && resolution.mode === 'open_study' ? node.projected.feedback?.assets : undefined;
  const answerAsset = disclosure?.['answer'];
  const solutionAsset = disclosure?.['solution'];
  const referenceAnswerMd = referenceAnswerMarkdown(answerAsset);
  const parsedSolution = z.string().safeParse(solutionAsset);
  const solutionMd = parsedSolution.success ? parsedSolution.data : null;
  const contextSnapshot = aiContextSnapshotSchema.parse({
    questionRevisionId: revision,
    questionId: node.nodeId,
    questionType: question.type,
    stemMd: question.stemMd,
    knowledgePoints: question.knowledge,
    difficulty: question.difficulty,
    studentAnswerText: studentAnswerText(node.latest?.entries),
    referenceAnswerMd,
    solutionMd,
    missingNote: missingNoteFor(referenceAnswerMd, solutionMd),
    promptSnapshotMd,
    ...(question.rubric === undefined || disclosure === undefined ? {} : { rubric: question.rubric }),
    ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
    capturedAt: snapshotAt,
  });
  return { contextSnapshot, beforeSubmit, snapshotAt, resolution, originErasureSeq };
}

export async function readFormalAiCurrentTaskPolicy(
  deps: FormalAiTaskServiceDeps,
  actor: ActorContext,
  target: Pick<AiTaskPublic, 'attemptId' | 'questionId'>,
) {
  const { beforeSubmit, completed } = await readAiQuestion(
    deps,
    actor,
    target.attemptId,
    target.questionId,
  );
  return { beforeSubmit, completed, ...readStudentAiPolicy(deps.getDb(), actor, completed) };
}
