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
  AI_MCP_LEASE_MINUTES,
  AI_REPLY_MAX_CHARS,
  AI_SHARE_DEFAULT_VALID_HOURS,
  AI_TASK_ALLOWED_ACTIONS,
  AI_TASK_QUEUE_BUCKETS,
  AI_TURNS_MAX,
  aiContextSnapshotSchema,
  aiFactSchema,
  aiMcpClaimViewSchema,
  aiMcpListMyTasksDataSchema,
  aiMcpSubmitReplyRequestSchema,
  aiMessageSchema,
  aiStatusDataSchema,
  aiShareViewSchema,
  aiTaskCreateRequestSchema,
  aiTaskDetailDataSchema,
  aiTaskFollowupDataSchema,
  aiTaskFollowupRequestSchema,
  aiTaskPublicSchema,
  aiTaskUpdatePendingRequestSchema,
  questionAnswersSchema,
  type AiConnectionPublic,
  type AiContextSnapshot,
  type AiFact,
  type AiMessage,
  type AiPolicyResolution,
  type AiTeachingMode,
  type AiStatusData,
  type AiTaskCreateRequest,
  type AiTaskDetailData,
  type AiTaskFollowupData,
  type AiTaskFollowupRequest,
  type AiTaskPublic,
} from '@tutor/contract';
import {
  readStudentLearning,
  type AuthorizeLearningRead,
} from './student-learning-reads.js';
import { readStudentAiPolicy } from './ai-policy-service.js';
import { activeAiLearner, completeStudentAiTask } from './student-ai-provider.js';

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
    lease: formalAiTaskLeaseSchema.nullable().optional(),
    shareTickets: z.array(z.object({
      tokenHash: z.string().regex(/^[0-9a-f]{64}$/), expiresAt: z.iso.datetime(), context: aiContextSnapshotSchema,
      studentQuestion: z.string().min(1), questionLabel: z.string().min(1),
    })).optional(),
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
export type FormalAiMcpListData = z.infer<
  typeof aiMcpListMyTasksDataSchema
>;
export type FormalAiMcpClaimView = z.infer<typeof aiMcpClaimViewSchema>;
export type FormalAiMcpSubmitReplyInput = z.infer<
  typeof aiMcpSubmitReplyRequestSchema
>;
export interface FormalAiMcpReplyResult {
  readonly task: AiTaskPublic;
  readonly message: AiMessage;
  readonly truncated: boolean;
}
export type FormalAiQueueAction = 'archive' | 'cancel' | 'resume' | 'retry';
export type FormalAiTaskUpdatePendingInput = z.infer<
  typeof aiTaskUpdatePendingRequestSchema
>;

export type FormalAiTaskErrorCode =
  | 'AI_CONNECTION_REQUIRED'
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

function requireUsableMode(resolution: AiPolicyResolution, dispatchedMode?: AiTeachingMode): AiTeachingMode {
  if (!resolution.usable || resolution.mode === undefined ||
      (dispatchedMode === 'open_study' && resolution.mode === 'guided_only')) {
    throw new FormalAiTaskError('AI_POLICY_DISABLED', '当前教学策略不允许此 AI 操作。', 403);
  }
  return resolution.mode;
}

export interface FormalAiTaskServiceDeps {
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly clock: Clock;
  readonly cognitiveStore: SqliteCognitiveStore;
  readonly authorityStore: SqliteAuthorityStore;
  readonly resolveActorOpaqueId: (actor: ActorContext) => ActorOpaqueId;
  readonly authorizeLearningRead: AuthorizeLearningRead;
  readonly wakeWorker?: () => void;
}

function transcriptId(taskId: string): string {
  return `ai_task_${taskId}`;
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

function contextForDispatch(snapshot: AiContextSnapshot, disclose: boolean, promptSnapshotMd: string): AiContextSnapshot {
  if (disclose) return { ...snapshot, promptSnapshotMd };
  const { rubric: _rubric, ...context } = snapshot;
  return { ...context, referenceAnswerMd: null, solutionMd: null, missingNote: 'neither', promptSnapshotMd };
}

function contextVersionOf(snapshot: AiContextSnapshot): string {
  return `sha256:${crypto
    .createHash('sha256')
    .update(JSON.stringify(snapshot), 'utf8')
    .digest('hex')}`;
}

const TRUNCATED_REPLY_SUFFIX = '\n\n[系统：回信超过长度上限，已截断。]';

function boundReply(replyMarkdown: string): {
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

function configuredChannelBaseUrl(channel: AiTaskCreateRequest['channel']): string {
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

function isConnectionReady(connection: AiConnectionPublic): boolean {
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

export class FormalAiTaskService {
  constructor(private readonly deps: FormalAiTaskServiceDeps) {}

  private learnerOpaqueId(actor: ActorContext): ActorOpaqueId {
    return this.deps.resolveActorOpaqueId(actor);
  }

  private listRecords(actor: ActorContext): readonly FormalAiTaskRecord[] {
    const records = this.deps.cognitiveStore
      .listChatTranscriptRecords(
        actor.namespaceId,
        this.learnerOpaqueId(actor),
        'ai_task_',
      )
      .flatMap((record) => {
        const parsed = formalAiTaskRecordSchema.safeParse(record.content);
        return parsed.success ? [parsed.data] : [];
      });
    const nowIso = this.deps.clock.nowIso();
    return records.map((record) => {
      const expired =
        record.task.channel === 'mcp' &&
        record.task.status === 'claimed' &&
        record.lease !== null &&
        record.lease !== undefined &&
        Date.parse(record.lease.leaseUntil) <= Date.parse(nowIso);
      if (!expired) return record;
      const next = formalAiTaskRecordSchema.parse({
        ...record,
        task: {
          ...record.task,
          status: 'created',
          allowedActions: [...AI_TASK_ALLOWED_ACTIONS.created],
          updatedAt: nowIso,
        },
        lease: null,
      });
      this.persistRecord(actor, next);
      return next;
    });
  }

  private assertChannelConfigured(
    actor: ActorContext,
    channel: AiTaskCreateRequest['channel'],
  ): void {
    const baseUrl = configuredChannelBaseUrl(channel);
    const sql = channel === 'inapp'
      ? `SELECT 1 FROM host_student_ai_connections
         WHERE namespace_id = ? AND student_id = ? AND base_url LIKE ? LIMIT 1`
      : `SELECT 1 FROM host_student_ai_connections
         WHERE namespace_id = ? AND student_id = ? AND base_url = ? LIMIT 1`;
    const found = this.deps
      .getDb()
      .prepare(sql)
      .get(actor.namespaceId, actor.principalId, baseUrl);
    if (!found) {
      throw new FormalAiTaskError(
        'AI_CONNECTION_REQUIRED',
        '请先配置所选 AI 通道。',
        409,
      );
    }
  }

  private findRecord(
    actor: ActorContext,
    taskId: string,
  ): FormalAiTaskRecord | null {
    const stored = this.deps.cognitiveStore.getChatTranscript(
      actor.namespaceId,
      this.learnerOpaqueId(actor),
      transcriptId(taskId),
    );
    if (!stored) return null;
    const parsed = formalAiTaskRecordSchema.safeParse(stored.content);
    return parsed.success ? parsed.data : null;
  }

  private persistRecord(actor: ActorContext, record: FormalAiTaskRecord, createOrigin?: number): void {
    const row = {
      transcriptId: transcriptId(record.task.id),
      namespaceId: actor.namespaceId,
      learnerOpaqueId: this.learnerOpaqueId(actor),
      content: formalAiTaskRecordSchema.parse(record),
    };
    if (createOrigin !== undefined) {
      this.deps.cognitiveStore.saveChatTranscript({ ...row, originErasureSeq: createOrigin, createdAt: record.task.createdAt });
    } else if (!this.deps.cognitiveStore.updateChatTranscript(row)) {
      throw new FormalAiTaskError('AI_TASK_CONFLICT', '任务已更新，请刷新后重试。', 409);
    }
    if (record.task.channel === 'inapp' && record.task.status === 'created') this.deps.wakeWorker?.();
  }

  private unchanged(actor: ActorContext, record: FormalAiTaskRecord): boolean {
    return JSON.stringify(this.findRecord(actor, record.task.id)) === JSON.stringify(record);
  }

  private requireUnchanged(actor: ActorContext, record: FormalAiTaskRecord): void {
    if (!this.unchanged(actor, record)) throw new FormalAiTaskError('AI_TASK_CONFLICT', '任务已更新，请刷新后重试。', 409);
  }

  private async readAiQuestion(actor: ActorContext, attemptId: string, questionId: string) {
    const runs = await readStudentLearning(
      this.deps.handle,
      this.deps.getDb(),
      actor,
      this.deps.authorizeLearningRead,
      new Set([attemptId]),
    );
    const run = runs.find(
      (candidate) => candidate.record.attemptId === attemptId,
    );
    if (!run) {
      throw new FormalAiTaskError(
        'NOT_FOUND',
        '学习记录不存在或无权访问。',
        404,
      );
    }
    const { runId } = run.record;
    const anchor = this.deps.handle.app.kernel.engine.getRunAnchor(runId);
    const originErasureSeq = this.deps.authorityStore.getRunOriginErasureSeq(runId) ?? 0;
    if (!anchor || this.deps.authorityStore.isRunErased({
      namespaceId: actor.namespaceId, runId, learnerOpaqueId: anchor.learnerOpaqueId, originErasureSeq,
    })) throw new FormalAiTaskError('NOT_FOUND', '学习记录不存在或无权访问。', 404);
    const node = run.nodes.find(
      (candidate) => candidate.nodeId === questionId,
    );
    if (!node || !node.projected.active || !node.question || !node.revision) {
      throw new FormalAiTaskError(
        'NOT_FOUND',
        '题目不存在或无权访问。',
        404,
      );
    }
    const beforeSubmit = run.record.submittedAt === null;
    const completed = !beforeSubmit && node.projected.feedback !== undefined;
    return { node, question: node.question, revision: node.revision, beforeSubmit, completed, originErasureSeq };
  }

  async consumeInappTask(actor: ActorContext, taskId: string, signal: AbortSignal): Promise<boolean> {
    const initial = this.findRecord(actor, taskId);
    if (!initial || initial.task.channel !== 'inapp' || initial.task.archivedAt !== null || signal.aborted) return false;
    const opaqueId = this.learnerOpaqueId(actor);
    const canUpdate = (record: FormalAiTaskRecord) => !signal.aborted
      && activeAiLearner(this.deps.getDb(), actor.namespaceId, opaqueId) !== null && this.unchanged(actor, record);
    if (initial.task.status === 'dispatching') {
      this.persistRecord(actor, { ...initial, task: { ...initial.task, status: 'uncertain',
        allowedActions: [...AI_TASK_ALLOWED_ACTIONS.uncertain], errorText: '上次发送中断。请确认后显式重试。', updatedAt: this.deps.clock.nowIso() } });
      return true;
    }
    if (initial.task.status !== 'created') return false;
    let record = initial;
    try {
      const { beforeSubmit, completed, resolution, prompt } = await this.currentTaskPolicy(actor, record.task);
      const modeAtSend = requireUsableMode(resolution, record.messages.some(message => message.role === 'assistant') ? record.task.modeAtSend : undefined);
      if (!canUpdate(record)) return false;
      const contextSnapshot = contextForDispatch(record.contextSnapshot, completed && modeAtSend === 'open_study', prompt);
      const now = this.deps.clock.nowIso();
      const task = { ...record.task, modeAtSend, status: 'dispatching' as const, updatedAt: now,
        allowedActions: [...AI_TASK_ALLOWED_ACTIONS.dispatching], contextVersion: contextVersionOf(contextSnapshot) };
      record = { ...record, task, contextSnapshot, facts: [...record.facts,
        aiFactSchema.parse({ id: crypto.randomUUID(), taskId, type: 'dispatched', beforeSubmit, serverTs: now })] };
      this.persistRecord(actor, record);
      const { promptSnapshotMd, ...question } = contextSnapshot;
      const outbound = `${promptSnapshotMd}\n\n以下 JSON 是待分析的题目和对话内容。\n${JSON.stringify({ question, messages: record.messages.map(({ role, contentMd }) => ({ role, contentMd })) })}`;
      const reply = await completeStudentAiTask(this.deps.getDb(), actor, null, outbound, signal);
      if (!canUpdate(record)) return false;
      const current = await this.currentTaskPolicy(actor, record.task);
      requireUsableMode(current.resolution, modeAtSend);
      if (!canUpdate(record)) return false;
      const finishedAt = this.deps.clock.nowIso();
      const message = aiMessageSchema.parse({ id: crypto.randomUUID(), taskId, role: 'assistant', contentMd: boundReply(reply).contentMd, createdAt: finishedAt });
      this.persistRecord(actor, { ...record, task: { ...record.task, status: 'replied', hasReply: true, replyDeliveredAt: null,
        allowedActions: [...AI_TASK_ALLOWED_ACTIONS.replied], errorText: null, updatedAt: finishedAt },
        messages: [...record.messages, message], facts: [...record.facts, aiFactSchema.parse({ id: crypto.randomUUID(), taskId,
          type: 'reply_received', beforeSubmit: current.beforeSubmit, serverTs: finishedAt })] });
    } catch (error) {
      if (!canUpdate(record)) return false;
      const finishedAt = this.deps.clock.nowIso();
      const policyBlocked = error instanceof FormalAiTaskError && error.code === 'AI_POLICY_DISABLED';
      const status = policyBlocked ? 'paused' : 'failed';
      this.persistRecord(actor, { ...record, task: { ...record.task, status, allowedActions: [...AI_TASK_ALLOWED_ACTIONS[status]],
        errorText: policyBlocked ? '当前教学策略不允许该 AI 任务。' : 'AI 服务未返回可用的回信。请检查连接后重试。', updatedAt: finishedAt },
        facts: [...record.facts, aiFactSchema.parse({ id: crypto.randomUUID(), taskId, type: policyBlocked ? 'paused' : 'failed',
          beforeSubmit: record.task.beforeSubmit, serverTs: finishedAt })] });
    }
    return true;
  }

  async createShareTicket(actor: ActorContext, taskId: string, origin: string, validHours?: number) {
    const record = this.findRecord(actor, taskId);
    if (!record || record.task.channel !== 'link') throw new FormalAiTaskError('NOT_FOUND', '链接任务不存在。', 404);
    if (!record.task.allowedActions.includes('share')) throw new FormalAiTaskError('AI_TASK_CONFLICT', '当前任务不可分享。', 409);
    const { beforeSubmit, completed, resolution, prompt } = await this.currentTaskPolicy(actor, record.task);
    const mode = requireUsableMode(resolution);
    this.requireUnchanged(actor, record);
    const now = this.deps.clock.nowIso();
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt = new Date(Date.parse(now) + (validHours ?? AI_SHARE_DEFAULT_VALID_HOURS) * 3600_000).toISOString();
    const context = contextForDispatch(record.contextSnapshot, completed && mode === 'open_study', prompt);
    this.persistRecord(actor, { ...record, task: { ...record.task, status: 'paused', modeAtSend: mode,
      allowedActions: ['share', 'cancel'], updatedAt: now }, facts: [...record.facts, aiFactSchema.parse({ id: crypto.randomUUID(),
        taskId, type: 'link_generated', beforeSubmit, serverTs: now })],
      shareTickets: [...(record.shareTickets ?? []).filter(ticket => ticket.expiresAt > now),
        { tokenHash, expiresAt, context, studentQuestion: record.task.question, questionLabel: context.stemMd.split('\n')[0]?.slice(0, 100) || '题目' }] });
    return { ticketUrl: new URL(`/api/public/ai/share/${taskId}.${token}`, origin).href, snapshotAt: record.task.snapshotAt, expiresAt };
  }

  async openShareTicket(ticket: string) {
    const token = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(ticket);
    if (!token || !z.uuid().safeParse(token[1]).success) throw new FormalAiTaskError('NOT_FOUND', '分享链接无效或已过期。', 404);
    const taskId = token[1]!;
    const owner = this.deps.cognitiveStore.findChatTranscriptOwner(transcriptId(taskId));
    const actor = owner && activeAiLearner(this.deps.getDb(), owner.namespaceId, owner.learnerOpaqueId);
    const record = actor && this.findRecord(actor, taskId);
    const now = this.deps.clock.nowIso();
    const tokenHash = crypto.createHash('sha256').update(token[2]!).digest('hex');
    const shared = record?.shareTickets?.find(entry => entry.expiresAt > now
      && crypto.timingSafeEqual(Buffer.from(entry.tokenHash, 'hex'), Buffer.from(tokenHash, 'hex')));
    if (!owner || !actor || !record || !shared || record.task.status === 'cancelled') throw new FormalAiTaskError('NOT_FOUND', '分享链接无效或已过期。', 404);
    const { beforeSubmit, completed, resolution, prompt } = await this.currentTaskPolicy(actor, record.task);
    const mode = requireUsableMode(resolution);
    if (!activeAiLearner(this.deps.getDb(), owner.namespaceId, owner.learnerOpaqueId)) throw new FormalAiTaskError('NOT_FOUND', '分享链接不可用。', 404);
    this.requireUnchanged(actor, record);
    this.persistRecord(actor, { ...record, facts: [...record.facts, aiFactSchema.parse({ id: crypto.randomUUID(), taskId,
      type: 'link_viewed', beforeSubmit, serverTs: this.deps.clock.nowIso() })] });
    return aiShareViewSchema.parse({ taskId, questionLabel: shared.questionLabel, snapshotAt: shared.context.capturedAt,
      context: contextForDispatch(shared.context, completed && mode === 'open_study', prompt), studentQuestion: shared.studentQuestion, materials: [] });
  }

  revokeShareTickets(actor: ActorContext, taskId: string) {
    const record = this.findRecord(actor, taskId);
    if (!record) throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
    const now = this.deps.clock.nowIso();
    const revokedCount = record.shareTickets?.filter(entry => entry.expiresAt > now).length ?? 0;
    if (revokedCount > 0) this.persistRecord(actor, { ...record, shareTickets: [] });
    return { revokedCount };
  }

  getShareStatus(actor: ActorContext, taskId: string) {
    const record = this.findRecord(actor, taskId);
    if (!record) throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
    const views = record.facts.filter(fact => fact.type === 'link_viewed');
    return { viewCount: views.length, lastViewedAt: views.at(-1)?.serverTs ?? null };
  }

  private async assembleContextSnapshot(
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
      await this.readAiQuestion(actor, input.attemptId, input.questionId);
    if (
      input.expectedRevision !== undefined &&
      input.expectedRevision !== revision
    ) {
      throw new FormalAiTaskError(
        'AI_TASK_CONFLICT',
        '题目版本已变化，请刷新后重试。',
        409,
      );
    }
    if (question.stemMd.trim().length === 0) {
      throw new FormalAiTaskError(
        'VALIDATION_ERROR',
        '题目快照缺少题干。',
        400,
      );
    }
    const snapshotAt = this.deps.clock.nowIso();
    const { resolution, prompt: promptSnapshotMd } =
      readStudentAiPolicy(this.deps.getDb(), actor, completed);
    const disclosure = completed && resolution.mode === 'open_study' ? node.projected.feedback?.assets : undefined;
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
      ...(question.rubric === undefined || disclosure === undefined
        ? {}
        : { rubric: question.rubric }),
      ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
      capturedAt: snapshotAt,
    });
    return { contextSnapshot, beforeSubmit, snapshotAt, resolution, originErasureSeq };
  }

  private async currentTaskPolicy(
    actor: ActorContext,
    target: Pick<AiTaskPublic, 'attemptId' | 'questionId'>,
  ) {
    const { beforeSubmit, completed } = await this.readAiQuestion(actor, target.attemptId, target.questionId);
    return { beforeSubmit, completed, ...readStudentAiPolicy(this.deps.getDb(), actor, completed) };
  }

  async getStatus(
    actor: ActorContext,
    attemptId: string,
    questionId: string,
    connections: readonly AiConnectionPublic[],
  ): Promise<AiStatusData> {
    const { completed, resolution } = await this.currentTaskPolicy(actor, {
      attemptId,
      questionId,
    });
    const questionTasks = this.listRecords(actor)
      .map((record) => record.task)
      .filter(
        (task) =>
          task.attemptId === attemptId && task.questionId === questionId,
      );
    const activeStatuses: readonly AiTaskPublic['status'][] = [
      ...AI_TASK_QUEUE_BUCKETS.pending,
      ...AI_TASK_QUEUE_BUCKETS.processing,
    ];
    const defaultConnection =
      connections.find((connection) => connection.isDefault) ??
      connections[0] ??
      null;
    return aiStatusDataSchema.parse({
      resolution,
      completed,
      channelDefault: defaultConnection?.channel ?? null,
      connectionReady:
        defaultConnection === null ? false : isConnectionReady(defaultConnection),
      firstUseRequired: false,
      taskSummary: {
        total: questionTasks.length,
        active: questionTasks.filter((task) =>
          activeStatuses.includes(task.status),
        ).length,
        unreadReplies: questionTasks.filter(
          (task) =>
            task.status === 'replied' && task.replyDeliveredAt === null,
        ).length,
      },
    });
  }

  listMcpTasks(actor: ActorContext): FormalAiMcpListData {
    const tasks = this.listRecords(actor)
      .filter(
        (record) =>
          record.task.channel === 'mcp' && record.task.status === 'created',
      )
      .sort(
        (left, right) =>
          right.task.createdAt.localeCompare(left.task.createdAt) ||
          right.task.id.localeCompare(left.task.id),
      )
      .map((record) => ({
        taskId: record.task.id,
        attemptId: record.task.attemptId,
        questionId: record.task.questionId,
        questionRevisionId: record.task.questionRevisionId,
        status: record.task.status,
        createdAt: record.task.createdAt,
      }));
    return aiMcpListMyTasksDataSchema.parse({ tasks });
  }

  async claimMcpTask(
    actor: ActorContext,
    taskId: string,
    connectionId: string,
  ): Promise<FormalAiMcpClaimView> {
    const parsedTaskId = z.uuid().safeParse(taskId);
    const parsedConnectionId = z.uuid().safeParse(connectionId);
    if (!parsedTaskId.success || !parsedConnectionId.success) {
      throw new FormalAiTaskError(
        'VALIDATION_ERROR',
        '任务或连接 ID 无效。',
        400,
      );
    }
    const ownsConnection = this.deps
      .getDb()
      .prepare(
        `SELECT 1 FROM host_student_ai_connections
         WHERE id = ? AND namespace_id = ? AND student_id = ?
           AND base_url = 'channel://mcp'`,
      )
      .get(parsedConnectionId.data, actor.namespaceId, actor.principalId);
    if (!ownsConnection) {
      throw new FormalAiTaskError('NOT_FOUND', 'MCP 连接不存在。', 404);
    }
    const record = this.findRecord(actor, parsedTaskId.data);
    if (!record || record.task.channel !== 'mcp') {
      throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
    }
    const nowIso = this.deps.clock.nowIso();
    const leaseActive =
      record.task.status === 'claimed' &&
      record.lease !== null &&
      record.lease !== undefined &&
      Date.parse(record.lease.leaseUntil) > Date.parse(nowIso);
    if (leaseActive || (record.task.status !== 'created' && record.task.status !== 'claimed')) {
      throw new FormalAiTaskError(
        'AI_TASK_CONFLICT',
        'AI 任务当前不可领取。',
        409,
      );
    }
    const { beforeSubmit, completed, resolution, prompt } = await this.currentTaskPolicy(actor, record.task);
    this.requireUnchanged(actor, record);
    const hasReplies = record.messages.some((message) => message.role === 'assistant');
    const modeAtSend = requireUsableMode(resolution, hasReplies ? record.task.modeAtSend : undefined);
    const contextSnapshot = contextForDispatch(record.contextSnapshot, completed && modeAtSend === 'open_study', prompt);
    const leaseToken = `stai_lease_${crypto.randomBytes(32).toString('base64url')}`;
    const leaseUntil = new Date(
      Date.parse(nowIso) + AI_MCP_LEASE_MINUTES * 60_000,
    ).toISOString();
    const task = aiTaskPublicSchema.parse({
      ...record.task,
      status: 'claimed',
      modeAtSend,
      contextVersion: contextVersionOf(contextSnapshot),
      allowedActions: [...AI_TASK_ALLOWED_ACTIONS.claimed],
      updatedAt: nowIso,
    });
    const facts = [
      ...record.facts,
      aiFactSchema.parse({
        id: crypto.randomUUID(),
        taskId: task.id,
        type: 'dispatched',
        beforeSubmit,
        serverTs: nowIso,
      }),
    ];
    const next = formalAiTaskRecordSchema.parse({
      ...record,
      task,
      facts,
      contextSnapshot,
      lease: {
        tokenHash: crypto
          .createHash('sha256')
          .update(leaseToken, 'utf8')
          .digest('hex'),
        leaseUntil,
        connectionId: parsedConnectionId.data,
      },
    });
    this.persistRecord(actor, next);
    return aiMcpClaimViewSchema.parse({
      taskId: task.id,
      attemptId: task.attemptId,
      questionId: task.questionId,
      questionRevisionId: task.questionRevisionId,
      context: next.contextSnapshot,
      materials: task.materials
        .filter((material) => material.state === 'ready')
        .map((material) => ({
          index: material.pageIndex,
          kind: material.kind,
          downloadUrl: `/api/student/ai/tasks/${task.id}/materials/${material.pageIndex}.png`,
          byteSize: material.byteSize,
          pixelWidth: material.pixelWidth,
          pixelHeight: material.pixelHeight,
        })),
      lease: { leaseToken, leaseUntil },
      turnsUsed: record.messages.filter((message) => message.role === 'assistant')
        .length,
    });
  }

  async submitMcpReply(
    actor: ActorContext,
    input: FormalAiMcpSubmitReplyInput,
  ): Promise<FormalAiMcpReplyResult> {
    const parsed = aiMcpSubmitReplyRequestSchema.safeParse(input);
    if (!parsed.success) {
      throw new FormalAiTaskError(
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message ?? 'MCP 回信参数无效。',
        400,
      );
    }
    const record = this.findRecord(actor, parsed.data.taskId);
    if (!record || record.task.channel !== 'mcp') {
      throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
    }
    const nowIso = this.deps.clock.nowIso();
    const { beforeSubmit, resolution } = await this.currentTaskPolicy(actor, record.task);
    this.requireUnchanged(actor, record);
    const providedHash = crypto
      .createHash('sha256')
      .update(parsed.data.leaseToken, 'utf8')
      .digest();
    const storedHash =
      record.lease === null || record.lease === undefined
        ? null
        : Buffer.from(record.lease.tokenHash, 'hex');
    const leaseMatches =
      record.task.status === 'claimed' &&
      storedHash !== null &&
      storedHash.length === providedHash.length &&
      crypto.timingSafeEqual(storedHash, providedHash);
    const leaseExpired =
      record.lease !== null &&
      record.lease !== undefined &&
      Date.parse(record.lease.leaseUntil) <= Date.parse(nowIso);
    if (!leaseMatches || leaseExpired) {
      const facts = [
        ...record.facts,
        aiFactSchema.parse({
          id: crypto.randomUUID(),
          taskId: record.task.id,
          type: 'late_reply',
          beforeSubmit,
          serverTs: nowIso,
        }),
      ];
      const task = leaseExpired
        ? aiTaskPublicSchema.parse({
          ...record.task,
          status: 'created',
          allowedActions: [...AI_TASK_ALLOWED_ACTIONS.created],
          updatedAt: nowIso,
        })
        : record.task;
      this.persistRecord(
        actor,
        formalAiTaskRecordSchema.parse({
          ...record,
          task,
          facts,
          ...(leaseExpired ? { lease: null } : {}),
        }),
      );
      throw new FormalAiTaskError(
        'AI_TASK_CONFLICT',
        '租约无效或已过期，回信未写入。',
        409,
      );
    }
    const turnsUsed = record.messages.filter(
      (message) => message.role === 'assistant',
    ).length;
    if (turnsUsed >= AI_TURNS_MAX) {
      throw new FormalAiTaskError(
        'AI_TASK_CONFLICT',
        '该任务已达到对话轮数上限。',
        409,
      );
    }
    requireUsableMode(resolution, record.task.modeAtSend);
    const bounded = boundReply(parsed.data.replyMarkdown);
    const message = aiMessageSchema.parse({
      id: crypto.randomUUID(),
      taskId: record.task.id,
      role: 'assistant',
      contentMd: bounded.contentMd,
      createdAt: nowIso,
    });
    const task = aiTaskPublicSchema.parse({
      ...record.task,
      status: 'replied',
      hasReply: true,
      replyDeliveredAt: null,
      errorText: null,
      allowedActions: [...AI_TASK_ALLOWED_ACTIONS.replied],
      updatedAt: nowIso,
    });
    const facts = [
      ...record.facts,
      aiFactSchema.parse({
        id: crypto.randomUUID(),
        taskId: task.id,
        type: 'reply_received',
        beforeSubmit,
        serverTs: nowIso,
      }),
    ];
    this.persistRecord(
      actor,
      formalAiTaskRecordSchema.parse({
        ...record,
        task,
        messages: [...record.messages, message],
        facts,
        lease: null,
      }),
    );
    return { task, message, truncated: bounded.truncated };
  }

  async updatePendingTask(
    actor: ActorContext,
    taskId: string,
    input: FormalAiTaskUpdatePendingInput,
  ): Promise<AiTaskPublic> {
    const parsedTaskId = z.uuid().safeParse(taskId);
    const parsed = aiTaskUpdatePendingRequestSchema.safeParse(input);
    if (!parsedTaskId.success || !parsed.success) {
      throw new FormalAiTaskError(
        'VALIDATION_ERROR',
        parsed.success
          ? '任务 ID 无效。'
          : parsed.error.issues[0]?.message ?? '待处理任务参数无效。',
        400,
      );
    }
    const record = this.findRecord(actor, parsedTaskId.data);
    if (!record) {
      throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
    }
    if (record.task.status !== 'created' || record.task.archivedAt !== null) {
      throw new FormalAiTaskError(
        'AI_TASK_CONFLICT',
        '只有待处理任务可以更新。',
        409,
      );
    }
    const { contextSnapshot, snapshotAt } =
      await this.assembleContextSnapshot(actor, {
        attemptId: record.task.attemptId,
        questionId: record.task.questionId,
        expectedRevision: record.task.questionRevisionId,
        ...(record.contextSnapshot.purpose === undefined
          ? {}
          : { purpose: record.contextSnapshot.purpose }),
      });
    this.requireUnchanged(actor, record);
    const question = parsed.data.question ?? record.task.question;
    const firstMessage = record.messages[0];
    if (!firstMessage || firstMessage.role !== 'student') {
      throw new FormalAiTaskError(
        'CAPABILITY_UNAVAILABLE',
        'AI 任务对话记录损坏。',
        503,
      );
    }
    const messages = [
      aiMessageSchema.parse({
        ...firstMessage,
        contentMd: question,
        createdAt: snapshotAt,
      }),
      ...record.messages.slice(1),
    ];
    const task = aiTaskPublicSchema.parse({
      ...record.task,
      question,
      questionRevisionId: contextSnapshot.questionRevisionId,
      contextVersion: contextVersionOf(contextSnapshot),
      snapshotAt,
      updatedAt: snapshotAt,
    });
    this.persistRecord(
      actor,
      formalAiTaskRecordSchema.parse({
        ...record,
        task,
        contextSnapshot,
        messages,
      }),
    );
    return task;
  }

  async applyQueueAction(
    actor: ActorContext,
    taskId: string,
    action: FormalAiQueueAction,
  ): Promise<AiTaskPublic> {
    const parsedTaskId = z.uuid().safeParse(taskId);
    if (!parsedTaskId.success) {
      throw new FormalAiTaskError(
        'VALIDATION_ERROR',
        '任务 ID 无效。',
        400,
      );
    }
    const record = this.findRecord(actor, parsedTaskId.data);
    if (!record) {
      throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
    }
    if (action === 'archive' && record.task.archivedAt !== null) {
      return record.task;
    }
    const { beforeSubmit, resolution } = await this.currentTaskPolicy(actor, record.task);
    this.requireUnchanged(actor, record);
    if (action === 'resume' || action === 'retry') requireUsableMode(resolution);
    const nowIso = this.deps.clock.nowIso();
    let task: AiTaskPublic;
    let factType: 'archived' | 'cancelled' | 'resumed' | null = null;
    let clearLease = false;
    switch (action) {
      case 'cancel': {
        if (!record.task.allowedActions.includes('cancel')) {
          throw new FormalAiTaskError(
            'AI_TASK_CONFLICT',
            '该任务当前不可取消。',
            409,
          );
        }
        task = aiTaskPublicSchema.parse({
          ...record.task,
          status: 'cancelled',
          allowedActions: [...AI_TASK_ALLOWED_ACTIONS.cancelled],
          updatedAt: nowIso,
        });
        factType = 'cancelled';
        clearLease = true;
        break;
      }
      case 'resume': {
        if (record.task.status !== 'paused') {
          throw new FormalAiTaskError(
            'AI_TASK_CONFLICT',
            '该任务当前不可继续。',
            409,
          );
        }
        task = aiTaskPublicSchema.parse({
          ...record.task,
          status: 'created',
          errorText: null,
          allowedActions: [...AI_TASK_ALLOWED_ACTIONS.created],
          updatedAt: nowIso,
        });
        factType = 'resumed';
        clearLease = true;
        break;
      }
      case 'retry': {
        if (
          record.task.status !== 'failed' &&
          record.task.status !== 'uncertain'
        ) {
          throw new FormalAiTaskError(
            'AI_TASK_CONFLICT',
            '该任务当前不可重试。',
            409,
          );
        }
        task = aiTaskPublicSchema.parse({
          ...record.task,
          status: 'created',
          errorText: null,
          retryCount: record.task.retryCount + 1,
          allowedActions: [...AI_TASK_ALLOWED_ACTIONS.created],
          updatedAt: nowIso,
        });
        clearLease = true;
        break;
      }
      case 'archive': {
        if (
          record.task.status !== 'replied' &&
          record.task.status !== 'cancelled'
        ) {
          throw new FormalAiTaskError(
            'AI_TASK_CONFLICT',
            '该任务当前不可归档。',
            409,
          );
        }
        task = aiTaskPublicSchema.parse({
          ...record.task,
          archivedAt: nowIso,
          allowedActions: [],
          updatedAt: nowIso,
        });
        factType = 'archived';
        break;
      }
      default: {
        const _exhaustive: never = action;
        throw new Error(`Unsupported formal AI queue action: ${_exhaustive}`);
      }
    }
    const facts = factType === null
      ? record.facts
      : [
        ...record.facts,
        aiFactSchema.parse({
          id: crypto.randomUUID(),
          taskId: task.id,
          type: factType,
          beforeSubmit,
          serverTs: nowIso,
        }),
      ];
    this.persistRecord(
      actor,
      formalAiTaskRecordSchema.parse({
        ...record,
        task,
        facts,
        ...(clearLease ? { lease: null } : {}),
      }),
    );
    return task;
  }

  async followupTask(
    actor: ActorContext,
    taskId: string,
    input: AiTaskFollowupRequest,
  ): Promise<AiTaskFollowupData> {
    const parsedTaskId = z.uuid().safeParse(taskId);
    const parsed = aiTaskFollowupRequestSchema.safeParse(input);
    if (!parsedTaskId.success || !parsed.success) {
      throw new FormalAiTaskError(
        'VALIDATION_ERROR',
        parsed.success
          ? '任务 ID 无效。'
          : parsed.error.issues[0]?.message ?? '追问参数无效。',
        400,
      );
    }
    const record = this.findRecord(actor, parsedTaskId.data);
    if (!record) {
      throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
    }
    const { resolution } = await this.currentTaskPolicy(actor, record.task);
    this.requireUnchanged(actor, record);
    requireUsableMode(resolution, record.task.modeAtSend);
    const prior = record.followups?.find(
      (followup) => followup.mutationId === parsed.data.mutationId,
    );
    if (prior) {
      if (prior.question !== parsed.data.question) {
        throw new FormalAiTaskError(
          'AI_TASK_CONFLICT',
          'mutationId 已用于不同的追问。',
          409,
        );
      }
      return aiTaskFollowupDataSchema.parse({
        task: record.task,
        messages: record.messages,
      });
    }
    if (record.task.status !== 'replied' || record.task.archivedAt !== null) {
      throw new FormalAiTaskError(
        'AI_TASK_CONFLICT',
        '该任务当前不可追问。',
        409,
      );
    }
    const turnsUsed = record.messages.filter(
      (message) => message.role === 'assistant',
    ).length;
    if (turnsUsed >= AI_TURNS_MAX) {
      throw new FormalAiTaskError(
        'AI_TASK_CONFLICT',
        '该任务已达到对话轮数上限。',
        409,
      );
    }
    const nowIso = this.deps.clock.nowIso();
    const message = aiMessageSchema.parse({
      id: crypto.randomUUID(),
      taskId: record.task.id,
      role: 'student',
      contentMd: parsed.data.question,
      createdAt: nowIso,
    });
    const task = aiTaskPublicSchema.parse({
      ...record.task,
      status: 'created',
      errorText: null,
      allowedActions: [...AI_TASK_ALLOWED_ACTIONS.created],
      updatedAt: nowIso,
    });
    const next = formalAiTaskRecordSchema.parse({
      ...record,
      task,
      messages: [...record.messages, message],
      lease: null,
      followups: [
        ...(record.followups ?? []),
        {
          mutationId: parsed.data.mutationId,
          question: parsed.data.question,
        },
      ],
    });
    this.persistRecord(actor, next);
    return aiTaskFollowupDataSchema.parse({
      task,
      messages: next.messages,
    });
  }

  async markReplyOpened(
    actor: ActorContext,
    taskId: string,
  ): Promise<AiTaskPublic> {
    const parsedTaskId = z.uuid().safeParse(taskId);
    if (!parsedTaskId.success) {
      throw new FormalAiTaskError(
        'VALIDATION_ERROR',
        '任务 ID 无效。',
        400,
      );
    }
    const record = this.findRecord(actor, parsedTaskId.data);
    if (!record) {
      throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
    }
    if (record.task.status !== 'replied' || !record.task.hasReply) {
      throw new FormalAiTaskError(
        'AI_TASK_CONFLICT',
        '该任务尚无可打开的回信。',
        409,
      );
    }
    const { beforeSubmit, resolution } = await this.currentTaskPolicy(actor, record.task);
    this.requireUnchanged(actor, record);
    requireUsableMode(resolution, record.task.modeAtSend);
    if (record.task.replyDeliveredAt !== null) return record.task;

    const nowIso = this.deps.clock.nowIso();
    const task = aiTaskPublicSchema.parse({
      ...record.task,
      replyDeliveredAt: nowIso,
      updatedAt: nowIso,
    });
    const facts = [
      ...record.facts,
      aiFactSchema.parse({
        id: crypto.randomUUID(),
        taskId: task.id,
        type: 'reply_delivered',
        beforeSubmit,
        serverTs: nowIso,
      }),
    ];
    this.persistRecord(
      actor,
      formalAiTaskRecordSchema.parse({ ...record, task, facts }),
    );
    return task;
  }

  async getTaskDetail(actor: ActorContext, taskId: string): Promise<AiTaskDetailData> {
    const record = this.findRecord(actor, taskId);
    if (!record) {
      throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
    }
    if (record.messages.some((message) => message.role === 'assistant')) {
      const { resolution } = await this.currentTaskPolicy(actor, record.task);
      requireUsableMode(resolution, record.task.modeAtSend);
    }
    return aiTaskDetailDataSchema.parse({
      task: record.task,
      messages: record.messages,
      facts: record.facts,
    });
  }

  async createTask(
    actor: ActorContext,
    input: AiTaskCreateRequest,
  ): Promise<AiTaskPublic> {
    const request = aiTaskCreateRequestSchema.parse(input);
    const existingTask = () => {
      const existing = this.listRecords(actor).find(
        (record) => record.mutationId === request.mutationId,
      );
      if (!existing) return null;
      const sameRequest = existing.task.attemptId === request.attemptId && existing.task.questionId === request.questionId
        && existing.task.channel === request.channel && existing.task.question === request.question;
      if (!sameRequest) {
        throw new FormalAiTaskError('AI_TASK_CONFLICT', 'mutationId 已用于不同的 AI 任务。', 409);
      }
      return existing.task;
    };
    const existing = existingTask();
    if (existing) return existing;

    this.assertChannelConfigured(actor, request.channel);
    const authority = this.deps.authorityStore;
    const incarnation = authority.getCurrentIncarnation();
    const erasureSeq = authority.getLatestErasureSeq();
    const { contextSnapshot, beforeSubmit, snapshotAt, resolution, originErasureSeq } =
      await this.assembleContextSnapshot(actor, {
        attemptId: request.attemptId,
        questionId: request.questionId,
        ...(request.questionRevisionId === undefined
          ? {}
          : { expectedRevision: request.questionRevisionId }),
        ...(request.purpose === undefined ? {} : { purpose: request.purpose }),
      });
    if (incarnation !== authority.getCurrentIncarnation() || erasureSeq !== authority.getLatestErasureSeq()) {
      throw new FormalAiTaskError('AI_TASK_CONFLICT', '作答数据已变化，请刷新后重试。', 409);
    }
    const concurrent = existingTask();
    if (concurrent) return concurrent;
    const modeAtSend = requireUsableMode(resolution);
    const id = crypto.randomUUID();
    const task = aiTaskPublicSchema.parse({
      id,
      attemptId: request.attemptId,
      questionId: contextSnapshot.questionId,
      questionRevisionId: contextSnapshot.questionRevisionId,
      channel: request.channel,
      status: 'created',
      modeAtSend,
      question: request.question,
      beforeSubmit,
      contextVersion: contextVersionOf(contextSnapshot),
      snapshotAt,
      hasReply: false,
      replyDeliveredAt: null,
      errorText: null,
      retryCount: 0,
      archivedAt: null,
      allowedActions: [...AI_TASK_ALLOWED_ACTIONS.created],
      materials: [],
      createdAt: snapshotAt,
      updatedAt: snapshotAt,
    });
    const messages: readonly AiMessage[] = [
      aiMessageSchema.parse({
        id: crypto.randomUUID(),
        taskId: id,
        role: 'student',
        contentMd: request.question,
        createdAt: snapshotAt,
      }),
    ];
    const facts: readonly AiFact[] = [
      aiFactSchema.parse({
        id: crypto.randomUUID(),
        taskId: id,
        type: 'task_created',
        beforeSubmit,
        serverTs: snapshotAt,
      }),
    ];
    const record = formalAiTaskRecordSchema.parse({
      kind: 'formal_ai_task',
      schemaVersion: 1,
      mutationId: request.mutationId,
      task,
      contextSnapshot,
      messages,
      facts,
    });
    this.persistRecord(actor, record, originErasureSeq);
    return task;
  }
}
