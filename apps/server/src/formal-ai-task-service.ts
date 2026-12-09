import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { ActorContext, ActorOpaqueId } from '@learning-kernel/core';
import {
  AI_TASK_ALLOWED_ACTIONS, AI_TASK_QUEUE_BUCKETS, AI_TURNS_MAX, aiFactSchema,
  aiMaterialBatchUploadRequestSchema, aiMaterialUploadReceiptDataSchema, aiMessageSchema,
  aiStatusDataSchema, aiTaskCreateRequestSchema, aiTaskDetailDataSchema, aiTaskFollowupDataSchema,
  aiTaskFollowupRequestSchema, aiTaskPublicSchema, aiTaskUpdatePendingRequestSchema,
  type AiConnectionPublic, type AiFact, type AiMaterialBatchUploadRequest, type AiMaterialUploadReceiptData,
  type AiMessage, type AiStatusData, type AiTaskCreateRequest, type AiTaskDetailData,
  type AiTaskFollowupData, type AiTaskFollowupRequest, type AiTaskPublic,
} from '@tutor/contract';
import {
  claimFormalAiMcpTaskUnlocked, consumeFormalAiInappTask, createFormalAiShareTicketUnlocked,
  getFormalAiShareStatusUnlocked, listFormalAiMcpTasksUnlocked, openFormalAiShareTicket,
  revokeFormalAiShareTicketsUnlocked, submitFormalAiMcpReplyUnlocked,
} from './formal-ai-task-channels.js';
import {
  allowedActionsForChannel, assembleFormalAiContextSnapshot, configuredChannelBaseUrl,
  contextVersionOf, FormalAiTaskError, formalAiTaskRecordSchema, isConnectionReady,
  projectExpiredMcpLease, readFormalAiCurrentTaskPolicy, requireUsableMode,
  resolveFormalAiBlobDir, transcriptId, type FormalAiMcpClaimView, type FormalAiMcpListData,
  type FormalAiMcpReplyResult, type FormalAiMcpSubmitReplyInput, type FormalAiQueueAction,
  type FormalAiTaskErrorCode, type FormalAiTaskLockingRepo, type FormalAiTaskRecord,
  type FormalAiTaskServiceDeps, type FormalAiTaskUnlockedRepo, type FormalAiTaskUpdatePendingInput,
} from './formal-ai-task-context.js';
import { readFormalAiTaskMaterialBytes, storeFormalAiTaskMaterials } from './formal-ai-task-materials.js';

export {
  FormalAiTaskError, formalAiTaskRecordSchema, type FormalAiMcpClaimView, type FormalAiMcpListData,
  type FormalAiMcpReplyResult, type FormalAiMcpSubmitReplyInput, type FormalAiQueueAction,
  type FormalAiTaskErrorCode, type FormalAiTaskRecord, type FormalAiTaskServiceDeps,
  type FormalAiTaskUpdatePendingInput,
} from './formal-ai-task-context.js';

const MATERIAL_WAIT_TIMEOUT_MS = 15_000;
const heldLockKeys = new AsyncLocalStorage<ReadonlySet<string>>();

export class FormalAiTaskService {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly materialWaitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly unlockedRepo: FormalAiTaskUnlockedRepo;
  private readonly lockingRepo: FormalAiTaskLockingRepo;

  constructor(private readonly deps: FormalAiTaskServiceDeps) {
    this.unlockedRepo = {
      deps: this.deps,
      learnerOpaqueId: (actor) => this.learnerOpaqueId(actor),
      readRawRecord: (actor, taskId) => this.readRawRecord(actor, taskId),
      readReconciledRecord: (actor, taskId) => this.readReconciledRecord(actor, taskId),
      reconcileRecordInLock: (actor, record) => this.reconcileRecordInLock(actor, record),
      listRecords: (actor) => this.listRecords(actor),
      persistRecord: (actor, record, createOrigin) =>
        this.persistRecord(actor, record, createOrigin),
      unchanged: (actor, record) => this.unchanged(actor, record),
      requireUnchanged: (actor, record) => this.requireUnchanged(actor, record),
    };
    this.lockingRepo = {
      ...this.unlockedRepo,
      exclusive: (actor, fn) => this.exclusive(actor, fn),
    };
  }

  private learnerOpaqueId(actor: ActorContext): ActorOpaqueId {
    return this.deps.resolveActorOpaqueId(actor);
  }

  private lockKey(actor: ActorContext): string {
    return `${actor.namespaceId}:${this.learnerOpaqueId(actor)}`;
  }

  private isLocked(actor: ActorContext): boolean {
    return this.locks.has(this.lockKey(actor));
  }

  private isAwaitingMaterials(record: FormalAiTaskRecord, nowIso = this.deps.clock.nowIso()): boolean {
    return Boolean(
      record.awaitingMaterialsUntil !== null &&
        record.awaitingMaterialsUntil !== undefined &&
        Date.parse(record.awaitingMaterialsUntil) > Date.parse(nowIso),
    );
  }

  private clearMaterialWaitTimer(taskId: string): void {
    const existing = this.materialWaitTimers.get(taskId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.materialWaitTimers.delete(taskId);
    }
  }

  private notifyWakeWorker(): void {
    heldLockKeys.exit(() => {
      this.deps.wakeWorker?.();
    });
  }

  private scheduleMaterialWaitTimer(taskId: string, delayMs = MATERIAL_WAIT_TIMEOUT_MS): void {
    this.clearMaterialWaitTimer(taskId);
    heldLockKeys.exit(() => {
      const timer = setTimeout(() => {
        this.materialWaitTimers.delete(taskId);
        this.notifyWakeWorker();
      }, delayMs);
      timer.unref?.();
      this.materialWaitTimers.set(taskId, timer);
    });
  }

  private wakeIfMaterialWaitExpired(records: readonly FormalAiTaskRecord[], nowIso: string): void {
    let shouldWake = false;
    const nowMs = Date.parse(nowIso);
    for (const record of records) {
      if (
        record.task.channel === 'inapp' &&
        record.task.status === 'created' &&
        record.awaitingMaterialsUntil !== null &&
        record.awaitingMaterialsUntil !== undefined &&
        Date.parse(record.awaitingMaterialsUntil) <= nowMs
      ) {
        this.clearMaterialWaitTimer(record.task.id);
        shouldWake = true;
      }
    }
    if (shouldWake) {
      this.notifyWakeWorker();
    }
  }

  private async exclusive<T>(
    actor: ActorContext,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const key = this.lockKey(actor);
    const activeKeys = heldLockKeys.getStore();
    if (activeKeys?.has(key)) {
      throw new Error(`Reentrant FormalAiTaskService.exclusive lock acquisition for ${key}`);
    }
    const nextKeys = new Set(activeKeys);
    nextKeys.add(key);
    const previous = this.locks.get(key) ?? Promise.resolve();
    const pending = previous
      .catch(() => undefined)
      .then(() => heldLockKeys.run(nextKeys, fn));
    this.locks.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.locks.get(key) === pending) this.locks.delete(key);
    }
  }

  private readRawRecords(actor: ActorContext): readonly FormalAiTaskRecord[] {
    return this.deps.cognitiveStore
      .listChatTranscriptRecords(actor.namespaceId, this.learnerOpaqueId(actor), 'ai_task_')
      .flatMap((record) => {
        const parsed = formalAiTaskRecordSchema.safeParse(record.content);
        return parsed.success ? [parsed.data] : [];
      });
  }

  private readRawRecord(actor: ActorContext, taskId: string): FormalAiTaskRecord | null {
    const stored = this.deps.cognitiveStore.getChatTranscript(
      actor.namespaceId,
      this.learnerOpaqueId(actor),
      transcriptId(taskId),
    );
    if (!stored) return null;
    const parsed = formalAiTaskRecordSchema.safeParse(stored.content);
    return parsed.success ? parsed.data : null;
  }

  private reconcileRecordInLock(
    actor: ActorContext,
    record: FormalAiTaskRecord,
  ): FormalAiTaskRecord {
    const projected = projectExpiredMcpLease(record, this.deps.clock.nowIso());
    if (projected.changed) this.persistRecord(actor, projected.record);
    return projected.record;
  }

  private sweepExpiredLeasesUnlocked(actor: ActorContext): void {
    const nowIso = this.deps.clock.nowIso();
    for (const raw of this.readRawRecords(actor)) {
      const projected = projectExpiredMcpLease(raw, nowIso);
      if (projected.changed) this.persistRecord(actor, projected.record);
    }
  }

  private scheduleDeferredLeaseSweep(actor: ActorContext): void {
    void this.exclusive(actor, () => {
      this.sweepExpiredLeasesUnlocked(actor);
    }).catch(() => undefined);
  }

  reconcileExpiredLeases(actor: ActorContext): void {
    const nowIso = this.deps.clock.nowIso();
    const rawRecords = this.readRawRecords(actor);
    this.wakeIfMaterialWaitExpired(rawRecords, nowIso);
    const expiredRecords: FormalAiTaskRecord[] = [];
    for (const raw of rawRecords) {
      const projected = projectExpiredMcpLease(raw, nowIso);
      if (projected.changed) expiredRecords.push(projected.record);
    }
    if (expiredRecords.length === 0) return;
    if (this.isLocked(actor)) {
      this.scheduleDeferredLeaseSweep(actor);
      return;
    }
    for (const next of expiredRecords) {
      this.persistRecord(actor, next);
    }
  }

  private readReconciledRecord(actor: ActorContext, taskId: string): FormalAiTaskRecord | null {
    const raw = this.readRawRecord(actor, taskId);
    if (!raw) return null;
    const projected = projectExpiredMcpLease(raw, this.deps.clock.nowIso());
    if (!projected.changed) return raw;
    if (this.isLocked(actor)) {
      this.scheduleDeferredLeaseSweep(actor);
      return projected.record;
    }
    this.persistRecord(actor, projected.record);
    return projected.record;
  }

  private listRecords(actor: ActorContext): readonly FormalAiTaskRecord[] {
    const nowIso = this.deps.clock.nowIso();
    const locked = this.isLocked(actor);
    let sawExpired = false;
    const result = this.readRawRecords(actor).map((raw) => {
      const projected = projectExpiredMcpLease(raw, nowIso);
      if (!projected.changed) return raw;
      sawExpired = true;
      if (!locked) this.persistRecord(actor, projected.record);
      return projected.record;
    });
    if (sawExpired && locked) this.scheduleDeferredLeaseSweep(actor);
    this.wakeIfMaterialWaitExpired(result, nowIso);
    return result;
  }

  private assertChannelConfigured(
    actor: ActorContext,
    channel: AiTaskCreateRequest['channel'],
  ): void {
    const baseUrl = configuredChannelBaseUrl(channel);
    const sql =
      channel === 'inapp'
        ? `SELECT 1 FROM host_student_ai_connections
           WHERE namespace_id = ? AND student_id = ? AND base_url LIKE ? LIMIT 1`
        : `SELECT 1 FROM host_student_ai_connections
           WHERE namespace_id = ? AND student_id = ? AND base_url = ? LIMIT 1`;
    const found = this.deps
      .getDb()
      .prepare(sql)
      .get(actor.namespaceId, actor.principalId, baseUrl);
    if (!found) {
      throw new FormalAiTaskError('AI_CONNECTION_REQUIRED', '请先配置所选 AI 通道。', 409);
    }
  }

  private persistRecord(
    actor: ActorContext,
    record: FormalAiTaskRecord,
    createOrigin?: number,
  ): void {
    const row = {
      transcriptId: transcriptId(record.task.id),
      namespaceId: actor.namespaceId,
      learnerOpaqueId: this.learnerOpaqueId(actor),
      content: formalAiTaskRecordSchema.parse(record),
    };
    if (createOrigin !== undefined) {
      this.deps.cognitiveStore.saveChatTranscript({
        ...row,
        originErasureSeq: createOrigin,
        createdAt: record.task.createdAt,
      });
    } else if (!this.deps.cognitiveStore.updateChatTranscript(row)) {
      throw new FormalAiTaskError('AI_TASK_CONFLICT', '任务已更新，请刷新后重试。', 409);
    }
    if (record.task.status !== 'created' || record.awaitingMaterialsUntil === null) {
      this.clearMaterialWaitTimer(record.task.id);
    }
    if (
      record.task.channel === 'inapp' &&
      record.task.status === 'created' &&
      !this.isAwaitingMaterials(record)
    ) {
      this.notifyWakeWorker();
    }
  }

  private unchanged(actor: ActorContext, record: FormalAiTaskRecord): boolean {
    return JSON.stringify(this.readRawRecord(actor, record.task.id)) === JSON.stringify(record);
  }

  private requireUnchanged(actor: ActorContext, record: FormalAiTaskRecord): void {
    if (!this.unchanged(actor, record)) {
      throw new FormalAiTaskError('AI_TASK_CONFLICT', '任务已更新，请刷新后重试。', 409);
    }
  }

  consumeInappTask(actor: ActorContext, taskId: string, signal: AbortSignal): Promise<boolean> {
    return consumeFormalAiInappTask(this.lockingRepo, actor, taskId, signal);
  }

  createShareTicket(actor: ActorContext, taskId: string, origin: string, validHours?: number) {
    return this.exclusive(actor, () =>
      createFormalAiShareTicketUnlocked(this.unlockedRepo, actor, taskId, origin, validHours),
    );
  }

  openShareTicket(ticket: string) {
    return openFormalAiShareTicket(this.lockingRepo, ticket);
  }

  revokeShareTickets(actor: ActorContext, taskId: string) {
    return this.exclusive(actor, () =>
      revokeFormalAiShareTicketsUnlocked(this.unlockedRepo, actor, taskId),
    );
  }

  getShareStatus(actor: ActorContext, taskId: string) {
    return getFormalAiShareStatusUnlocked(this.unlockedRepo, actor, taskId);
  }

  async getStatus(
    actor: ActorContext,
    attemptId: string,
    questionId: string,
    connections: readonly AiConnectionPublic[],
  ): Promise<AiStatusData> {
    const { completed, resolution } = await readFormalAiCurrentTaskPolicy(this.deps, actor, {
      attemptId,
      questionId,
    });
    const questionTasks = this.listRecords(actor)
      .map((record) => record.task)
      .filter((task) => task.attemptId === attemptId && task.questionId === questionId);
    const activeStatuses: readonly AiTaskPublic['status'][] = [
      ...AI_TASK_QUEUE_BUCKETS.pending,
      ...AI_TASK_QUEUE_BUCKETS.processing,
    ];
    const defaultConnection =
      connections.find((connection) => connection.isDefault) ?? connections[0] ?? null;
    return aiStatusDataSchema.parse({
      resolution,
      completed,
      channelDefault: defaultConnection?.channel ?? null,
      connectionReady: defaultConnection === null ? false : isConnectionReady(defaultConnection),
      firstUseRequired: false,
      taskSummary: {
        total: questionTasks.length,
        active: questionTasks.filter((task) => activeStatuses.includes(task.status)).length,
        unreadReplies: questionTasks.filter(
          (task) => task.status === 'replied' && task.replyDeliveredAt === null,
        ).length,
      },
    });
  }

  listMcpTasks(actor: ActorContext): FormalAiMcpListData {
    return listFormalAiMcpTasksUnlocked(this.unlockedRepo, actor);
  }

  claimMcpTask(
    actor: ActorContext,
    taskId: string,
    connectionId: string,
  ): Promise<FormalAiMcpClaimView> {
    return this.exclusive(actor, () =>
      claimFormalAiMcpTaskUnlocked(this.unlockedRepo, actor, taskId, connectionId),
    );
  }

  submitMcpReply(
    actor: ActorContext,
    input: FormalAiMcpSubmitReplyInput,
    connectionId?: string,
  ): Promise<FormalAiMcpReplyResult> {
    return this.exclusive(actor, () =>
      submitFormalAiMcpReplyUnlocked(this.unlockedRepo, actor, input, connectionId),
    );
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
        parsed.success ? '任务 ID 无效。' : parsed.error.issues[0]?.message ?? '待处理任务参数无效。',
        400,
      );
    }
    return this.exclusive(actor, async () => {
      const raw = this.readRawRecord(actor, parsedTaskId.data);
      if (!raw) throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
      const record = this.reconcileRecordInLock(actor, raw);
      if (record.task.status !== 'created' || record.task.archivedAt !== null) {
        throw new FormalAiTaskError('AI_TASK_CONFLICT', '只有待处理任务可以更新。', 409);
      }
      const question = parsed.data.question ?? record.task.question;
      if (record.messages.length > 1) {
        const lastIdx = record.messages.length - 1;
        const lastMessage = record.messages[lastIdx];
        const hasAssistantHistory = record.messages.some((message) => message.role === 'assistant');
        if (!lastMessage || lastMessage.role !== 'student' || !hasAssistantHistory) {
          throw new FormalAiTaskError('CAPABILITY_UNAVAILABLE', 'AI 任务对话记录损坏。', 503);
        }
        const { resolution } = await readFormalAiCurrentTaskPolicy(this.deps, actor, record.task);
        this.requireUnchanged(actor, record);
        requireUsableMode(resolution, record.task.modeAtSend);
        const nowIso = this.deps.clock.nowIso();
        const createdAt =
          Date.parse(nowIso) >= Date.parse(lastMessage.createdAt) ? nowIso : lastMessage.createdAt;
        const messages = [
          ...record.messages.slice(0, lastIdx),
          aiMessageSchema.parse({
            ...lastMessage,
            contentMd: question,
            createdAt,
          }),
        ];
        const task = aiTaskPublicSchema.parse({
          ...record.task,
          question,
          updatedAt: nowIso,
        });
        this.persistRecord(
          actor,
          formalAiTaskRecordSchema.parse({
            ...record,
            task,
            messages,
          }),
        );
        return task;
      }

      const { contextSnapshot, snapshotAt } = await assembleFormalAiContextSnapshot(
        this.deps,
        actor,
        {
          attemptId: record.task.attemptId,
          questionId: record.task.questionId,
          expectedRevision: record.task.questionRevisionId,
          ...(record.contextSnapshot.purpose === undefined
            ? {}
            : { purpose: record.contextSnapshot.purpose }),
        },
      );
      this.requireUnchanged(actor, record);
      const firstMessage = record.messages[0];
      if (!firstMessage || firstMessage.role !== 'student') {
        throw new FormalAiTaskError('CAPABILITY_UNAVAILABLE', 'AI 任务对话记录损坏。', 503);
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
    });
  }

  async applyQueueAction(
    actor: ActorContext,
    taskId: string,
    action: FormalAiQueueAction,
  ): Promise<AiTaskPublic> {
    const parsedTaskId = z.uuid().safeParse(taskId);
    if (!parsedTaskId.success) {
      throw new FormalAiTaskError('VALIDATION_ERROR', '任务 ID 无效。', 400);
    }
    return this.exclusive(actor, async () => {
      const raw = this.readRawRecord(actor, parsedTaskId.data);
      if (!raw) throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
      const record = this.reconcileRecordInLock(actor, raw);
      if (action === 'archive' && record.task.archivedAt !== null) {
        return record.task;
      }
      if (!record.task.allowedActions.includes(action)) {
        throw new FormalAiTaskError('AI_TASK_CONFLICT', '该任务当前不允许执行此队列操作。', 409);
      }
      const { beforeSubmit, resolution } = await readFormalAiCurrentTaskPolicy(
        this.deps,
        actor,
        record.task,
      );
      this.requireUnchanged(actor, record);
      if (action === 'resume' || action === 'retry') {
        const hasAssistantHistory = record.messages.some((message) => message.role === 'assistant');
        requireUsableMode(resolution, hasAssistantHistory ? record.task.modeAtSend : undefined);
      }
      const nowIso = this.deps.clock.nowIso();
      let task: AiTaskPublic;
      let factType: 'archived' | 'cancelled' | 'resumed' | null = null;
      let clearLease = false;
      switch (action) {
        case 'cancel': {
          task = aiTaskPublicSchema.parse({
            ...record.task,
            status: 'cancelled',
            allowedActions: allowedActionsForChannel(record.task.channel, AI_TASK_ALLOWED_ACTIONS.cancelled),
            updatedAt: nowIso,
          });
          factType = 'cancelled';
          clearLease = true;
          break;
        }
        case 'resume': {
          if (record.task.status !== 'paused') {
            throw new FormalAiTaskError('AI_TASK_CONFLICT', '该任务当前不可继续。', 409);
          }
          task = aiTaskPublicSchema.parse({
            ...record.task,
            status: 'created',
            errorText: null,
            allowedActions: allowedActionsForChannel(record.task.channel, AI_TASK_ALLOWED_ACTIONS.created),
            updatedAt: nowIso,
          });
          factType = 'resumed';
          clearLease = true;
          break;
        }
        case 'retry': {
          if (record.task.status !== 'failed' && record.task.status !== 'uncertain') {
            throw new FormalAiTaskError('AI_TASK_CONFLICT', '该任务当前不可重试。', 409);
          }
          task = aiTaskPublicSchema.parse({
            ...record.task,
            status: 'created',
            errorText: null,
            retryCount: record.task.retryCount + 1,
            allowedActions: allowedActionsForChannel(record.task.channel, AI_TASK_ALLOWED_ACTIONS.created),
            updatedAt: nowIso,
          });
          clearLease = true;
          break;
        }
        case 'archive': {
          if (record.task.status !== 'replied' && record.task.status !== 'cancelled') {
            throw new FormalAiTaskError('AI_TASK_CONFLICT', '该任务当前不可归档。', 409);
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
      const facts =
        factType === null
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
    });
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
        parsed.success ? '任务 ID 无效。' : parsed.error.issues[0]?.message ?? '追问参数无效。',
        400,
      );
    }
    return this.exclusive(actor, async () => {
      const record = this.readRawRecord(actor, parsedTaskId.data);
      if (!record) throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
      const { resolution } = await readFormalAiCurrentTaskPolicy(this.deps, actor, record.task);
      this.requireUnchanged(actor, record);
      requireUsableMode(resolution, record.task.modeAtSend);
      const prior = record.followups?.find(
        (followup) => followup.mutationId === parsed.data.mutationId,
      );
      if (prior) {
        if (prior.question !== parsed.data.question) {
          throw new FormalAiTaskError('AI_TASK_CONFLICT', 'mutationId 已用于不同的追问。', 409);
        }
        return aiTaskFollowupDataSchema.parse({
          task: record.task,
          messages: record.messages,
        });
      }
      if (record.task.status !== 'replied' || record.task.archivedAt !== null) {
        throw new FormalAiTaskError('AI_TASK_CONFLICT', '该任务当前不可追问。', 409);
      }
      const turnsUsed = record.messages.filter((message) => message.role === 'assistant').length;
      if (turnsUsed >= AI_TURNS_MAX) {
        throw new FormalAiTaskError('AI_TASK_CONFLICT', '该任务已达到对话轮数上限。', 409);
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
        allowedActions: allowedActionsForChannel(record.task.channel, AI_TASK_ALLOWED_ACTIONS.created),
        updatedAt: nowIso,
      });
      const next = formalAiTaskRecordSchema.parse({
        ...record,
        task,
        messages: [...record.messages, message],
        lease: null,
        followups: [
          ...(record.followups ?? []),
          { mutationId: parsed.data.mutationId, question: parsed.data.question },
        ],
      });
      this.persistRecord(actor, next);
      return aiTaskFollowupDataSchema.parse({ task, messages: next.messages });
    });
  }

  async markReplyOpened(actor: ActorContext, taskId: string): Promise<AiTaskPublic> {
    const parsedTaskId = z.uuid().safeParse(taskId);
    if (!parsedTaskId.success) {
      throw new FormalAiTaskError('VALIDATION_ERROR', '任务 ID 无效。', 400);
    }
    return this.exclusive(actor, async () => {
      const record = this.readRawRecord(actor, parsedTaskId.data);
      if (!record) throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
      if (record.task.status !== 'replied' || !record.task.hasReply) {
        throw new FormalAiTaskError('AI_TASK_CONFLICT', '该任务尚无可打开的回信。', 409);
      }
      const { beforeSubmit, resolution } = await readFormalAiCurrentTaskPolicy(
        this.deps,
        actor,
        record.task,
      );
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
      this.persistRecord(actor, formalAiTaskRecordSchema.parse({ ...record, task, facts }));
      return task;
    });
  }

  async getTaskDetail(actor: ActorContext, taskId: string): Promise<AiTaskDetailData> {
    const record = this.readReconciledRecord(actor, taskId);
    if (!record) {
      throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
    }
    this.wakeIfMaterialWaitExpired([record], this.deps.clock.nowIso());
    if (record.messages.some((message) => message.role === 'assistant')) {
      const { resolution } = await readFormalAiCurrentTaskPolicy(this.deps, actor, record.task);
      requireUsableMode(resolution, record.task.modeAtSend);
    }
    return aiTaskDetailDataSchema.parse({
      task: record.task,
      messages: record.messages,
      facts: record.facts,
    });
  }

  async uploadMaterials(
    actor: ActorContext,
    taskId: string,
    input: AiMaterialBatchUploadRequest,
    blobDir?: string,
  ): Promise<AiMaterialUploadReceiptData> {
    const parsedTaskId = z.uuid().safeParse(taskId);
    const parsed = aiMaterialBatchUploadRequestSchema.safeParse(input);
    if (!parsedTaskId.success || !parsed.success) {
      throw new FormalAiTaskError(
        'VALIDATION_ERROR',
        parsed.success ? '任务 ID 无效。' : parsed.error.issues[0]?.message ?? '材料上传参数无效。',
        400,
      );
    }
    return this.exclusive(actor, async () => {
      const raw = this.readRawRecord(actor, parsedTaskId.data);
      if (!raw) throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
      const record = this.reconcileRecordInLock(actor, raw);
      if (record.task.archivedAt !== null || record.task.status !== 'created') {
        throw new FormalAiTaskError('AI_TASK_CONFLICT', '当前任务状态不允许上传材料。', 409);
      }
      if (record.task.materials.length > 0) {
        throw new FormalAiTaskError('AI_TASK_CONFLICT', '该任务材料已定稿，不可重复覆盖。', 409);
      }
      const stored =
        parsed.data.items.length === 0
          ? { publicMaterials: [], internalMaterials: [], totalBytes: 0 }
          : storeFormalAiTaskMaterials({
              blobDir: resolveFormalAiBlobDir(this.deps, blobDir),
              namespaceId: actor.namespaceId,
              taskId: record.task.id,
              items: parsed.data.items,
            });
      this.clearMaterialWaitTimer(record.task.id);
      const nowIso = this.deps.clock.nowIso();
      const task = aiTaskPublicSchema.parse({
        ...record.task,
        materials: [...stored.publicMaterials],
        updatedAt: nowIso,
      });
      const next = formalAiTaskRecordSchema.parse({
        ...record,
        task,
        awaitingMaterialsUntil: null,
        internalMaterials: [...stored.internalMaterials],
      });
      this.persistRecord(actor, next);
      return aiMaterialUploadReceiptDataSchema.parse({
        materials: task.materials,
        totalBytes: stored.totalBytes,
      });
    });
  }

  readTaskMaterialPng(
    actor: ActorContext,
    taskId: string,
    materialIdOrFile: string,
    blobDir?: string,
  ): Buffer | null {
    const parsedTaskId = z.uuid().safeParse(taskId);
    if (!parsedTaskId.success) return null;
    const record = this.readRawRecord(actor, parsedTaskId.data);
    if (!record) return null;
    let targetBlobDir: string;
    try {
      targetBlobDir = resolveFormalAiBlobDir(this.deps, blobDir);
    } catch {
      return null;
    }
    return readFormalAiTaskMaterialBytes({
      blobDir: targetBlobDir,
      namespaceId: actor.namespaceId,
      taskId: record.task.id,
      materialIdOrFile,
      allowedMaterials: record.task.materials,
    });
  }

  async createTask(actor: ActorContext, input: AiTaskCreateRequest): Promise<AiTaskPublic> {
    const request = aiTaskCreateRequestSchema.parse(input);
    return this.exclusive(actor, async () => {
      const existingTask = () => {
        const existing = this.listRecords(actor).find(
          (record) => record.mutationId === request.mutationId,
        );
        if (!existing) return null;
        const sameRequest =
          existing.task.attemptId === request.attemptId &&
          existing.task.questionId === request.questionId &&
          existing.task.channel === request.channel &&
          existing.task.question === request.question;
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
        await assembleFormalAiContextSnapshot(this.deps, actor, {
          attemptId: request.attemptId,
          questionId: request.questionId,
          ...(request.questionRevisionId === undefined
            ? {}
            : { expectedRevision: request.questionRevisionId }),
          ...(request.purpose === undefined ? {} : { purpose: request.purpose }),
        });
      if (
        incarnation !== authority.getCurrentIncarnation() ||
        erasureSeq !== authority.getLatestErasureSeq()
      ) {
        throw new FormalAiTaskError('AI_TASK_CONFLICT', '作答数据已变化，请刷新后重试。', 409);
      }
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
        allowedActions: allowedActionsForChannel(request.channel, AI_TASK_ALLOWED_ACTIONS.created),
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
      const wantsMaterials =
        request.materials.annotation || request.materials.draft || request.materials.formalInk;
      const awaitingMaterialsUntil =
        request.channel === 'inapp' && wantsMaterials
          ? new Date(Date.parse(snapshotAt) + MATERIAL_WAIT_TIMEOUT_MS).toISOString()
          : null;
      const record = formalAiTaskRecordSchema.parse({
        kind: 'formal_ai_task',
        schemaVersion: 1,
        mutationId: request.mutationId,
        task,
        contextSnapshot,
        messages,
        facts,
        ...(awaitingMaterialsUntil !== null ? { awaitingMaterialsUntil } : {}),
      });
      this.persistRecord(actor, record, originErasureSeq);
      if (awaitingMaterialsUntil !== null) {
        this.scheduleMaterialWaitTimer(id, MATERIAL_WAIT_TIMEOUT_MS);
      }
      return task;
    });
  }
}
