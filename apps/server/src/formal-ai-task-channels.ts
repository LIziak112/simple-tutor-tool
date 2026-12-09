import crypto from 'node:crypto';
import { z } from 'zod';
import type { ActorContext } from '@learning-kernel/core';
import {
  AI_MCP_LEASE_MINUTES,
  AI_SHARE_DEFAULT_VALID_HOURS,
  AI_TASK_ALLOWED_ACTIONS,
  AI_TURNS_MAX,
  aiFactSchema,
  aiMcpClaimViewSchema,
  aiMcpListMyTasksDataSchema,
  aiMcpSubmitReplyRequestSchema,
  aiMessageSchema,
  aiShareViewSchema,
  aiTaskPublicSchema,
  type AiTeachingMode,
} from '@tutor/contract';
import type { AiProviderPromptImage } from './ai-provider-diagnostics.js';
import {
  allowedActionsForChannel,
  boundReply,
  contextForDispatch,
  contextVersionOf,
  FormalAiTaskError,
  formalAiTaskRecordSchema,
  ownsMcpConnection,
  readFormalAiCurrentTaskPolicy,
  requireUsableMode,
  resolveFormalAiBlobDir,
  transcriptId,
  type FormalAiMcpClaimView,
  type FormalAiMcpListData,
  type FormalAiMcpReplyResult,
  type FormalAiMcpSubmitReplyInput,
  type FormalAiTaskLockingRepo,
  type FormalAiTaskRecord,
  type FormalAiTaskUnlockedRepo,
} from './formal-ai-task-context.js';
import { readFormalAiTaskMaterialBytes } from './formal-ai-task-materials.js';
import { activeAiLearner, completeStudentAiTask } from './student-ai-provider.js';

type InappPhase1Outcome =
  | { readonly kind: 'done'; readonly handled: boolean }
  | {
      readonly kind: 'dispatch';
      readonly dispatchedRecord: FormalAiTaskRecord;
      readonly modeAtSend: AiTeachingMode;
      readonly outbound: string;
      readonly images: readonly AiProviderPromptImage[];
    };

function normalizeRubricOpinionReply(replyMarkdown: string): string {
  const trimmed = replyMarkdown.trim();
  const fenceMatches = trimmed.match(/^```/gm);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    return `${trimmed}\n\`\`\``;
  }
  return replyMarkdown;
}

function loadBackedTaskMaterials(
  repo: FormalAiTaskUnlockedRepo,
  actor: ActorContext,
  record: FormalAiTaskRecord,
) {
  const ready = record.task.materials.filter((m) => m.state === 'ready');
  if (ready.length === 0) return [];
  let blobDir: string;
  try {
    blobDir = resolveFormalAiBlobDir(repo.deps);
  } catch {
    return [];
  }
  const backed: {
    readonly material: FormalAiTaskRecord['task']['materials'][number];
    readonly bytes: Buffer;
  }[] = [];
  for (const material of ready) {
    const bytes = readFormalAiTaskMaterialBytes({
      blobDir,
      namespaceId: actor.namespaceId,
      taskId: record.task.id,
      materialIdOrFile: material.id,
      allowedMaterials: record.task.materials,
    });
    if (bytes) {
      backed.push({ material, bytes });
    }
  }
  return backed;
}

function loadReadyTaskImages(
  repo: FormalAiTaskUnlockedRepo,
  actor: ActorContext,
  record: FormalAiTaskRecord,
): readonly AiProviderPromptImage[] {
  return loadBackedTaskMaterials(repo, actor, record).map(({ bytes }) => ({
    mimeType: 'image/png',
    base64: bytes.toString('base64'),
  }));
}

function persistDispatchFailure(
  repo: FormalAiTaskUnlockedRepo,
  actor: ActorContext,
  record: FormalAiTaskRecord,
  error: unknown,
): void {
  const finishedAt = repo.deps.clock.nowIso();
  const policyBlocked = error instanceof FormalAiTaskError && error.code === 'AI_POLICY_DISABLED';
  const status = policyBlocked ? 'paused' : 'failed';
  repo.persistRecord(actor, {
    ...record,
    task: {
      ...record.task,
      status,
      allowedActions: allowedActionsForChannel(record.task.channel, AI_TASK_ALLOWED_ACTIONS[status]),
      errorText: policyBlocked
        ? '当前教学策略不允许该 AI 任务。'
        : 'AI 服务未返回可用的回信。请检查连接后重试。',
      updatedAt: finishedAt,
    },
    facts: [
      ...record.facts,
      aiFactSchema.parse({
        id: crypto.randomUUID(),
        taskId: record.task.id,
        type: policyBlocked ? 'paused' : 'failed',
        beforeSubmit: record.task.beforeSubmit,
        serverTs: finishedAt,
      }),
    ],
  });
}

export async function consumeFormalAiInappTask(
  repo: FormalAiTaskLockingRepo,
  actor: ActorContext,
  taskId: string,
  signal: AbortSignal,
): Promise<boolean> {
  const opaqueId = repo.learnerOpaqueId(actor);
  const canUpdate = (record: FormalAiTaskRecord) =>
    !signal.aborted &&
    activeAiLearner(repo.deps.getDb(), actor.namespaceId, opaqueId) !== null &&
    repo.unchanged(actor, record);

  const phase1: InappPhase1Outcome = await repo.exclusive(actor, async () => {
    const initial = repo.readRawRecord(actor, taskId);
    if (!initial || initial.task.channel !== 'inapp' || initial.task.archivedAt !== null || signal.aborted) {
      return { kind: 'done', handled: false };
    }
    if (initial.task.status === 'dispatching') {
      repo.persistRecord(actor, {
        ...initial,
        task: {
          ...initial.task,
          status: 'uncertain',
          allowedActions: allowedActionsForChannel(initial.task.channel, AI_TASK_ALLOWED_ACTIONS.uncertain),
          errorText: '上次发送中断。请确认后显式重试。',
          updatedAt: repo.deps.clock.nowIso(),
        },
      });
      return { kind: 'done', handled: true };
    }
    if (initial.task.status !== 'created') {
      return { kind: 'done', handled: false };
    }
    const nowCheck = repo.deps.clock.nowIso();
    if (
      initial.awaitingMaterialsUntil !== null &&
      initial.awaitingMaterialsUntil !== undefined &&
      Date.parse(initial.awaitingMaterialsUntil) > Date.parse(nowCheck)
    ) {
      return { kind: 'done', handled: false };
    }
    try {
      const { beforeSubmit, completed, resolution, prompt } = await readFormalAiCurrentTaskPolicy(
        repo.deps,
        actor,
        initial.task,
      );
      const modeAtSend = requireUsableMode(
        resolution,
        initial.messages.some((message) => message.role === 'assistant')
          ? initial.task.modeAtSend
          : undefined,
      );
      if (!canUpdate(initial)) return { kind: 'done', handled: false };
      const contextSnapshot = contextForDispatch(
        initial.contextSnapshot,
        completed && modeAtSend === 'open_study',
        prompt,
      );
      const now = repo.deps.clock.nowIso();
      const task = {
        ...initial.task,
        modeAtSend,
        status: 'dispatching' as const,
        updatedAt: now,
        allowedActions: allowedActionsForChannel(initial.task.channel, AI_TASK_ALLOWED_ACTIONS.dispatching),
        contextVersion: contextVersionOf(contextSnapshot),
      };
      const dispatchedRecord: FormalAiTaskRecord = {
        ...initial,
        ...(initial.awaitingMaterialsUntil !== undefined ? { awaitingMaterialsUntil: null } : {}),
        task,
        contextSnapshot,
        facts: [
          ...initial.facts,
          aiFactSchema.parse({
            id: crypto.randomUUID(),
            taskId,
            type: 'dispatched',
            beforeSubmit,
            serverTs: now,
          }),
        ],
      };
      repo.persistRecord(actor, dispatchedRecord);
      const images = loadReadyTaskImages(repo, actor, dispatchedRecord);
      const { promptSnapshotMd, ...question } = contextSnapshot;
      const outbound = `${promptSnapshotMd}\n\n以下 JSON 是待分析的题目和对话内容。\n${JSON.stringify({
        question,
        messages: dispatchedRecord.messages.map(({ role, contentMd }) => ({ role, contentMd })),
      })}`;
      return { kind: 'dispatch', dispatchedRecord, modeAtSend, outbound, images };
    } catch (error) {
      if (!canUpdate(initial)) return { kind: 'done', handled: false };
      persistDispatchFailure(repo, actor, initial, error);
      return { kind: 'done', handled: true };
    }
  });

  if (phase1.kind === 'done') return phase1.handled;

  let providerOutcome: { readonly ok: true; readonly reply: string } | { readonly ok: false; readonly error: unknown };
  try {
    const reply = await completeStudentAiTask(
      repo.deps.getDb(),
      actor,
      null,
      phase1.outbound,
      signal,
      phase1.images,
    );
    providerOutcome = { ok: true, reply };
  } catch (error) {
    providerOutcome = { ok: false, error };
  }

  return repo.exclusive(actor, async () => {
    const { dispatchedRecord, modeAtSend } = phase1;
    if (!canUpdate(dispatchedRecord)) return false;
    if (!providerOutcome.ok) {
      persistDispatchFailure(repo, actor, dispatchedRecord, providerOutcome.error);
      return true;
    }
    try {
      const current = await readFormalAiCurrentTaskPolicy(
        repo.deps,
        actor,
        dispatchedRecord.task,
      );
      requireUsableMode(current.resolution, modeAtSend);
      if (!canUpdate(dispatchedRecord)) return false;
      const finishedAt = repo.deps.clock.nowIso();
      const rawReply =
        dispatchedRecord.contextSnapshot.purpose === 'rubric_opinion'
          ? normalizeRubricOpinionReply(providerOutcome.reply)
          : providerOutcome.reply;
      const message = aiMessageSchema.parse({
        id: crypto.randomUUID(),
        taskId,
        role: 'assistant',
        contentMd: boundReply(rawReply).contentMd,
        createdAt: finishedAt,
      });
      repo.persistRecord(actor, {
        ...dispatchedRecord,
        task: {
          ...dispatchedRecord.task,
          status: 'replied',
          hasReply: true,
          replyDeliveredAt: null,
          allowedActions: allowedActionsForChannel(dispatchedRecord.task.channel, AI_TASK_ALLOWED_ACTIONS.replied),
          errorText: null,
          updatedAt: finishedAt,
        },
        messages: [...dispatchedRecord.messages, message],
        facts: [
          ...dispatchedRecord.facts,
          aiFactSchema.parse({
            id: crypto.randomUUID(),
            taskId,
            type: 'reply_received',
            beforeSubmit: current.beforeSubmit,
            serverTs: finishedAt,
          }),
        ],
      });
    } catch (error) {
      if (!canUpdate(dispatchedRecord)) return false;
      persistDispatchFailure(repo, actor, dispatchedRecord, error);
    }
    return true;
  });
}

export async function createFormalAiShareTicketUnlocked(
  repo: FormalAiTaskUnlockedRepo,
  actor: ActorContext,
  taskId: string,
  origin: string,
  validHours?: number,
) {
  const record = repo.readRawRecord(actor, taskId);
  if (!record || record.task.channel !== 'link') {
    throw new FormalAiTaskError('NOT_FOUND', '链接任务不存在。', 404);
  }
  if (!record.task.allowedActions.includes('share')) {
    throw new FormalAiTaskError('AI_TASK_CONFLICT', '当前任务不可分享。', 409);
  }
  const { beforeSubmit, completed, resolution, prompt } = await readFormalAiCurrentTaskPolicy(
    repo.deps,
    actor,
    record.task,
  );
  const mode = requireUsableMode(resolution);
  repo.requireUnchanged(actor, record);
  const now = repo.deps.clock.nowIso();
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const expiresAt = new Date(
    Date.parse(now) + (validHours ?? AI_SHARE_DEFAULT_VALID_HOURS) * 3600_000,
  ).toISOString();
  const context = contextForDispatch(
    record.contextSnapshot,
    completed && mode === 'open_study',
    prompt,
  );
  repo.persistRecord(actor, {
    ...record,
    task: {
      ...record.task,
      status: 'paused',
      modeAtSend: mode,
      allowedActions: allowedActionsForChannel(record.task.channel, ['share', 'cancel']),
      updatedAt: now,
    },
    facts: [
      ...record.facts,
      aiFactSchema.parse({
        id: crypto.randomUUID(),
        taskId,
        type: 'link_generated',
        beforeSubmit,
        serverTs: now,
      }),
    ],
    shareTickets: [
      ...(record.shareTickets ?? []).filter((ticket) => ticket.expiresAt > now),
      {
        tokenHash,
        expiresAt,
        context,
        studentQuestion: record.task.question,
        questionLabel: context.stemMd.split('\n')[0]?.slice(0, 100) || '题目',
      },
    ],
  });
  return {
    ticketUrl: new URL(`/api/public/ai/share/${taskId}.${token}`, origin).href,
    snapshotAt: record.task.snapshotAt,
    expiresAt,
  };
}

export async function openFormalAiShareTicket(
  repo: FormalAiTaskLockingRepo,
  ticket: string,
) {
  const token = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(ticket);
  if (!token || !z.uuid().safeParse(token[1]).success) {
    throw new FormalAiTaskError('NOT_FOUND', '分享链接无效或已过期。', 404);
  }
  const taskId = token[1]!;
  const tokenSecret = token[2]!;
  const owner = repo.deps.cognitiveStore.findChatTranscriptOwner(transcriptId(taskId));
  const actor = owner && activeAiLearner(repo.deps.getDb(), owner.namespaceId, owner.learnerOpaqueId);
  if (!owner || !actor) {
    throw new FormalAiTaskError('NOT_FOUND', '分享链接无效或已过期。', 404);
  }
  const tokenHash = crypto.createHash('sha256').update(tokenSecret).digest('hex');

  return repo.exclusive(actor, async () => {
    const record = repo.readRawRecord(actor, taskId);
    const now = repo.deps.clock.nowIso();
    const shared = record?.shareTickets?.find(
      (entry) =>
        entry.expiresAt > now &&
        crypto.timingSafeEqual(Buffer.from(entry.tokenHash, 'hex'), Buffer.from(tokenHash, 'hex')),
    );
    if (!record || !shared || record.task.status === 'cancelled') {
      throw new FormalAiTaskError('NOT_FOUND', '分享链接无效或已过期。', 404);
    }
    const { beforeSubmit, completed, resolution, prompt } = await readFormalAiCurrentTaskPolicy(
      repo.deps,
      actor,
      record.task,
    );
    const mode = requireUsableMode(resolution);
    if (!activeAiLearner(repo.deps.getDb(), owner.namespaceId, owner.learnerOpaqueId)) {
      throw new FormalAiTaskError('NOT_FOUND', '分享链接不可用。', 404);
    }
    repo.requireUnchanged(actor, record);
    repo.persistRecord(actor, {
      ...record,
      facts: [
        ...record.facts,
        aiFactSchema.parse({
          id: crypto.randomUUID(),
          taskId,
          type: 'link_viewed',
          beforeSubmit,
          serverTs: repo.deps.clock.nowIso(),
        }),
      ],
    });
    const shareMaterials = loadBackedTaskMaterials(repo, actor, record).map(({ material }, index) => ({
      index,
      kind: material.kind,
      downloadUrl: `/api/student/ai/tasks/${taskId}/materials/${material.id}.png`,
      byteSize: material.byteSize,
    }));
    return aiShareViewSchema.parse({
      taskId,
      questionLabel: shared.questionLabel,
      snapshotAt: shared.context.capturedAt,
      context: contextForDispatch(shared.context, completed && mode === 'open_study', prompt),
      studentQuestion: shared.studentQuestion,
      materials: shareMaterials,
    });
  });
}

export function revokeFormalAiShareTicketsUnlocked(
  repo: FormalAiTaskUnlockedRepo,
  actor: ActorContext,
  taskId: string,
) {
  const record = repo.readRawRecord(actor, taskId);
  if (!record) throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
  const now = repo.deps.clock.nowIso();
  const revokedCount = record.shareTickets?.filter((entry) => entry.expiresAt > now).length ?? 0;
  if (revokedCount > 0) repo.persistRecord(actor, { ...record, shareTickets: [] });
  return { revokedCount };
}

export function getFormalAiShareStatusUnlocked(
  repo: FormalAiTaskUnlockedRepo,
  actor: ActorContext,
  taskId: string,
) {
  const record = repo.readRawRecord(actor, taskId);
  if (!record) throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
  const views = record.facts.filter((fact) => fact.type === 'link_viewed');
  return { viewCount: views.length, lastViewedAt: views.at(-1)?.serverTs ?? null };
}

export function listFormalAiMcpTasksUnlocked(
  repo: FormalAiTaskUnlockedRepo,
  actor: ActorContext,
): FormalAiMcpListData {
  const tasks = repo
    .listRecords(actor)
    .filter((record) => record.task.channel === 'mcp' && record.task.status === 'created')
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

export async function claimFormalAiMcpTaskUnlocked(
  repo: FormalAiTaskUnlockedRepo,
  actor: ActorContext,
  taskId: string,
  connectionId: string,
): Promise<FormalAiMcpClaimView> {
  const parsedTaskId = z.uuid().safeParse(taskId);
  const parsedConnectionId = z.uuid().safeParse(connectionId);
  if (!parsedTaskId.success || !parsedConnectionId.success) {
    throw new FormalAiTaskError('VALIDATION_ERROR', '任务或连接 ID 无效。', 400);
  }
  if (!ownsMcpConnection(repo.deps.getDb(), actor, parsedConnectionId.data)) {
    throw new FormalAiTaskError('NOT_FOUND', 'MCP 连接不存在。', 404);
  }
  const raw = repo.readRawRecord(actor, parsedTaskId.data);
  if (!raw || raw.task.channel !== 'mcp') {
    throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
  }
  const record = repo.reconcileRecordInLock(actor, raw);
  if (record.task.status !== 'created') {
    throw new FormalAiTaskError('AI_TASK_CONFLICT', 'AI 任务当前不可领取。', 409);
  }
  const nowIso = repo.deps.clock.nowIso();
  const { beforeSubmit, completed, resolution, prompt } = await readFormalAiCurrentTaskPolicy(
    repo.deps,
    actor,
    record.task,
  );
  repo.requireUnchanged(actor, record);
  const hasReplies = record.messages.some((message) => message.role === 'assistant');
  const modeAtSend = requireUsableMode(resolution, hasReplies ? record.task.modeAtSend : undefined);
  const contextSnapshot = contextForDispatch(
    record.contextSnapshot,
    completed && modeAtSend === 'open_study',
    prompt,
  );
  const leaseToken = `stai_lease_${crypto.randomBytes(32).toString('base64url')}`;
  const leaseUntil = new Date(
    Date.parse(nowIso) + AI_MCP_LEASE_MINUTES * 60_000,
  ).toISOString();
  const task = aiTaskPublicSchema.parse({
    ...record.task,
    status: 'claimed',
    modeAtSend,
    contextVersion: contextVersionOf(contextSnapshot),
    allowedActions: allowedActionsForChannel(record.task.channel, AI_TASK_ALLOWED_ACTIONS.claimed),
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
      tokenHash: crypto.createHash('sha256').update(leaseToken, 'utf8').digest('hex'),
      leaseUntil,
      connectionId: parsedConnectionId.data,
    },
  });
  repo.persistRecord(actor, next);
  const claimMaterials = loadBackedTaskMaterials(repo, actor, next).map(({ material }, index) => ({
    index,
    kind: material.kind,
    downloadUrl: `/api/student/ai/tasks/${task.id}/materials/${material.id}.png`,
    byteSize: material.byteSize,
    pixelWidth: material.pixelWidth,
    pixelHeight: material.pixelHeight,
  }));
  return aiMcpClaimViewSchema.parse({
    taskId: task.id,
    attemptId: task.attemptId,
    questionId: task.questionId,
    questionRevisionId: task.questionRevisionId,
    context: next.contextSnapshot,
    materials: claimMaterials,
    lease: { leaseToken, leaseUntil },
    turnsUsed: record.messages.filter((message) => message.role === 'assistant').length,
  });
}

export async function submitFormalAiMcpReplyUnlocked(
  repo: FormalAiTaskUnlockedRepo,
  actor: ActorContext,
  input: FormalAiMcpSubmitReplyInput,
  connectionId?: string,
): Promise<FormalAiMcpReplyResult> {
  const parsed = aiMcpSubmitReplyRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new FormalAiTaskError(
      'VALIDATION_ERROR',
      parsed.error.issues[0]?.message ?? 'MCP 回信参数无效。',
      400,
    );
  }
  const record = repo.readRawRecord(actor, parsed.data.taskId);
  if (!record || record.task.channel !== 'mcp') {
    throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
  }
  const nowIso = repo.deps.clock.nowIso();
  const { beforeSubmit, resolution } = await readFormalAiCurrentTaskPolicy(
    repo.deps,
    actor,
    record.task,
  );
  repo.requireUnchanged(actor, record);

  const providedHash = crypto.createHash('sha256').update(parsed.data.leaseToken, 'utf8').digest();
  const storedHash =
    record.lease === null || record.lease === undefined
      ? null
      : Buffer.from(record.lease.tokenHash, 'hex');
  const leaseConnectionId = record.lease?.connectionId;
  const connectionActive =
    typeof leaseConnectionId === 'string' &&
    ownsMcpConnection(repo.deps.getDb(), actor, leaseConnectionId);
  const connectionMatches =
    connectionActive && (connectionId === undefined || leaseConnectionId === connectionId);
  const leaseMatches =
    record.task.status === 'claimed' &&
    connectionMatches &&
    storedHash !== null &&
    storedHash.length === providedHash.length &&
    crypto.timingSafeEqual(storedHash, providedHash);
  const leaseExpired =
    record.lease !== null &&
    record.lease !== undefined &&
    Date.parse(record.lease.leaseUntil) <= Date.parse(nowIso);

  if (!leaseMatches || leaseExpired) {
    const revertClaim = record.task.status === 'claimed' && (leaseExpired || !connectionActive);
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
    const task = revertClaim
      ? aiTaskPublicSchema.parse({
          ...record.task,
          status: 'created',
          allowedActions: allowedActionsForChannel(record.task.channel, AI_TASK_ALLOWED_ACTIONS.created),
          updatedAt: nowIso,
        })
      : record.task;
    repo.persistRecord(
      actor,
      formalAiTaskRecordSchema.parse({
        ...record,
        task,
        facts,
        ...(revertClaim ? { lease: null } : {}),
      }),
    );
    throw new FormalAiTaskError('AI_TASK_CONFLICT', '租约无效或已过期，回信未写入。', 409);
  }

  const turnsUsed = record.messages.filter((message) => message.role === 'assistant').length;
  if (turnsUsed >= AI_TURNS_MAX) {
    throw new FormalAiTaskError('AI_TASK_CONFLICT', '该任务已达到对话轮数上限。', 409);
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
    allowedActions: allowedActionsForChannel(record.task.channel, AI_TASK_ALLOWED_ACTIONS.replied),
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
  repo.persistRecord(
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
