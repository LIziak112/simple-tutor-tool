import type { ActorContext, ActorOpaqueId } from '@learning-kernel/core';
import {
  AI_TASK_QUEUE_BUCKETS,
  aiQueueSummaryDataSchema,
  aiStatusQuerySchema,
  aiTaskCreateRequestSchema,
  aiTaskFollowupRequestSchema,
  aiTaskListDataSchema,
  aiTaskListQuerySchema,
  aiTaskPublicSchema,
  aiTaskShareRequestSchema,
  aiTaskUpdatePendingRequestSchema,
  type AiTaskListData,
  type AiTaskListQuery,
  type AiTaskPublic,
} from '@tutor/contract';
import type { Context, MiddlewareHandler } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import { FormalAiTaskError } from './formal-ai-task-service.js';
import { ensureStudentAiSchema, listDecryptedStudentAiConnections } from './student-ai-connection-service.js';
import type { MountStudentPortalDeps, StudentAiEnv } from './student-portal-types.js';

type TaskStore = Pick<MountStudentPortalDeps, 'cognitiveStore' | 'resolveActorOpaqueId'>;
type QueueDeps = Pick<MountStudentPortalDeps, 'app' | 'getDb' | 'cognitiveStore' | 'resolveActorOpaqueId'>;
type TaskDeps = Pick<
  MountStudentPortalDeps,
  'app' | 'formalAiTasks' | 'getDb' | 'readJsonBounded' | 'cognitiveStore' | 'resolveActorOpaqueId'
>;

const queueActionSchema = z.enum(['cancel', 'resume', 'retry', 'archive']);

const companionAiTaskRecordSchema = z.object({
  kind: z.literal('student_ai_task'),
  id: z.string().min(1).optional(),
  prompt: z.string().optional(),
  status: z.enum(['queued', 'running', 'completed', 'failed']).optional(),
  resultText: z.string().optional(),
  openedAt: z.string().nullable().optional(),
  createdAt: z.string().optional(),
});

const companionAiTaskSummaryRecordSchema = z.object({
  status: z.enum(['queued', 'running', 'completed', 'failed']),
  openedAt: z.string().nullable().optional(),
});

const companionAiTaskSqlRowSchema = z
  .object({
    id: z.string().min(1),
    prompt: z.string(),
    status: z.enum(['queued', 'running', 'completed', 'failed']),
    resultText: z.string(),
    openedAt: z.string().nullable(),
    createdAt: z.string().min(1),
  })
  .strict();

const legacyOpaqueId = z.custom<ActorOpaqueId>((value) => typeof value === 'string');
const taskEnvelope = z.object({ task: aiTaskPublicSchema });

function readTaskRecords({ cognitiveStore, resolveActorOpaqueId }: TaskStore, actor: ActorContext) {
  if (!cognitiveStore) return null;
  const owner = resolveActorOpaqueId ? resolveActorOpaqueId(actor) : legacyOpaqueId.parse(actor.principalId);
  return cognitiveStore.listChatTranscriptRecords(actor.namespaceId, owner, 'ai_task_');
}

type TaskRecords = NonNullable<ReturnType<typeof readTaskRecords>>;

function formalTask(content: unknown) {
  const direct = aiTaskPublicSchema.safeParse(content);
  if (direct.success) return direct.data;
  const envelope = taskEnvelope.safeParse(content);
  return envelope.success ? envelope.data.task : null;
}

function publicTasks(records: TaskRecords) {
  return records.flatMap((record) => formalTask(record.content) ?? []);
}

function companionTasks(records: TaskRecords) {
  const tasks = records.flatMap((record) => {
    const parsed = companionAiTaskRecordSchema.safeParse(record.content);
    if (!parsed.success) return [];
    const task = parsed.data;
    return [
      {
        id: task.id ?? record.transcriptId.slice('ai_task_'.length),
        prompt: task.prompt ?? '',
        status: task.status ?? 'queued',
        resultText: task.resultText ?? '',
        openedAt: task.openedAt ?? null,
        createdAt: task.createdAt ?? record.createdAt,
      },
    ];
  });
  return tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50);
}

function queueCounts(records: TaskRecords) {
  let pendingCount = 0;
  let processingCount = 0;
  let unreadReplyCount = 0;
  for (const record of records) {
    const formal = formalTask(record.content);
    if (formal !== null) {
      pendingCount += Number(AI_TASK_QUEUE_BUCKETS.pending.includes(formal.status));
      processingCount += Number(AI_TASK_QUEUE_BUCKETS.processing.includes(formal.status));
      unreadReplyCount += Number(formal.status === 'replied' && formal.replyDeliveredAt === null);
      continue;
    }
    const companion = companionAiTaskSummaryRecordSchema.safeParse(record.content);
    if (!companion.success) continue;
    const { status, openedAt } = companion.data;
    pendingCount += Number(status === 'queued');
    processingCount += Number(status === 'running');
    unreadReplyCount += Number(status === 'completed' && openedAt == null);
  }
  return { pendingCount, processingCount, unreadReplyCount };
}

const aiTaskListCursorPayloadSchema = z
  .object({
    createdAt: z.string().min(1),
    id: z.uuid(),
  })
  .strict();
type AiTaskListCursorPayload = z.infer<typeof aiTaskListCursorPayloadSchema>;

function compareAiTaskOrder(
  left: Pick<AiTaskPublic, 'createdAt' | 'id'>,
  right: Pick<AiTaskPublic, 'createdAt' | 'id'>,
): number {
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
}

function encodeAiTaskListCursor(task: Pick<AiTaskPublic, 'createdAt' | 'id'>): string {
  return Buffer.from(JSON.stringify({ createdAt: task.createdAt, id: task.id }), 'utf8').toString('base64url');
}

function decodeAiTaskListCursor(cursor: string): AiTaskListCursorPayload {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new Error('分页游标无效。');
  }
  const parsed = aiTaskListCursorPayloadSchema.safeParse(decoded);
  if (!parsed.success) throw new Error('分页游标无效。');
  return parsed.data;
}

function filteredAiTasks(tasks: readonly AiTaskPublic[], query: AiTaskListQuery) {
  return tasks
    .filter((task) => query.attemptId === undefined || task.attemptId === query.attemptId)
    .filter((task) => query.questionId === undefined || task.questionId === query.questionId)
    .filter((task) => query.status === undefined || task.status === query.status)
    .filter((task) => {
      if (query.archived === 'exclude') return task.archivedAt === null;
      if (query.archived === 'only') return task.archivedAt !== null;
      return true;
    })
    .sort(compareAiTaskOrder);
}

export function paginateStudentAiTasks(tasks: readonly AiTaskPublic[], query: AiTaskListQuery): AiTaskListData {
  const filtered = filteredAiTasks(tasks, query);
  const cursor = query.cursor === undefined ? null : decodeAiTaskListCursor(query.cursor);
  const remaining = cursor === null ? filtered : filtered.filter((task) => compareAiTaskOrder(task, cursor) > 0);
  const page = remaining.slice(0, query.limit);
  const last = page.at(-1);
  const nextCursor = remaining.length > query.limit && last !== undefined ? encodeAiTaskListCursor(last) : null;
  return aiTaskListDataSchema.parse({ tasks: page, nextCursor });
}

function getQueueSummary(c: Context<StudentAiEnv>, deps: QueueDeps) {
  const { getDb } = deps;
  const { actor } = c.var;
  const cognitive = queueCounts(readTaskRecords(deps, actor) ?? []);
  const db = getDb();
  ensureStudentAiSchema(db);
  const counts = aiQueueSummaryDataSchema.parse(
    db
      .prepare(
        `SELECT
          COUNT(*) FILTER (WHERE status = 'queued') AS pendingCount,
          COUNT(*) FILTER (WHERE status = 'running') AS processingCount,
          COUNT(*) FILTER (WHERE status = 'completed' AND opened_at IS NULL) AS unreadReplyCount
          FROM host_student_ai_tasks WHERE namespace_id = ? AND student_id = ?`,
      )
      .get(actor.namespaceId, actor.principalId),
  );
  return c.json({
    ok: true,
    data: {
      pendingCount: counts.pendingCount + cognitive.pendingCount,
      processingCount: counts.processingCount + cognitive.processingCount,
      unreadReplyCount: counts.unreadReplyCount + cognitive.unreadReplyCount,
    },
  });
}

function listCompanionTasks(c: Context<StudentAiEnv>, deps: QueueDeps) {
  const { getDb } = deps;
  const { actor } = c.var;
  const cognitiveTasks = companionTasks(readTaskRecords(deps, actor) ?? []);
  const db = getDb();
  ensureStudentAiSchema(db);
  const tasks = companionAiTaskSqlRowSchema.array().parse(
    db
      .prepare(
        `SELECT id, prompt, status, result_text AS resultText,
                opened_at AS openedAt, created_at AS createdAt
         FROM host_student_ai_tasks
         WHERE namespace_id = ? AND student_id = ?
         ORDER BY created_at DESC
         LIMIT 50`,
      )
      .all(actor.namespaceId, actor.principalId),
  );
  return c.json({
    ok: true,
    data: { tasks: [...tasks, ...cognitiveTasks].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50) },
  });
}

function listFormalTasks(c: Context<StudentAiEnv>, deps: QueueDeps) {
  const { getDb } = deps;
  const { actor } = c.var;
  const rawLimit = c.req.query('limit');
  const query = aiTaskListQuerySchema.safeParse({
    attemptId: c.req.query('attemptId'),
    questionId: c.req.query('questionId'),
    status: c.req.query('status'),
    archived: c.req.query('archived'),
    limit: rawLimit === undefined ? undefined : Number(rawLimit),
    cursor: c.req.query('cursor'),
  });
  if (!query.success) {
    return c.json(
      { ok: false, error: 'VALIDATION_ERROR', message: query.error.issues[0]?.message ?? '任务查询参数无效。' },
      400,
    );
  }
  try {
    const records = readTaskRecords(deps, actor);
    if (records !== null) {
      return c.json({ ok: true, data: paginateStudentAiTasks(publicTasks(records), query.data) });
    }
    ensureStudentAiSchema(getDb());
    return c.json({ ok: true, data: paginateStudentAiTasks([], query.data) });
  } catch (error) {
    if (error instanceof Error && error.message === '分页游标无效。') {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: error.message }, 400);
    }
    throw error;
  }
}

function mountStudentAiQueueRoutes(deps: QueueDeps, requireStudent: MiddlewareHandler<StudentAiEnv>) {
  const { app } = deps;
  app.get('/api/student/ai/queue-summary', requireStudent, (c) => getQueueSummary(c, deps));
  app.get('/api/student/ai/companion-tasks', requireStudent, (c) => listCompanionTasks(c, deps));
  app.get('/api/student/ai/tasks', requireStudent, (c) => listFormalTasks(c, deps));
}

async function taskResponse(c: Context, getData: () => unknown, status: 200 | 201 = 200) {
  try {
    return c.json({ ok: true, data: await getData() }, status);
  } catch (error) {
    if (error instanceof FormalAiTaskError) {
      return c.json({ ok: false, error: error.code, message: error.message }, error.status);
    }
    throw error;
  }
}

async function taskWithBody<T>(
  c: Context,
  readJsonBounded: TaskDeps['readJsonBounded'],
  schema: z.ZodType<T>,
  invalidMessage: string,
  apply: (input: T) => unknown,
  status: 200 | 201 = 200,
) {
  const body = await readJsonBounded(c.req.raw);
  if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
  const input = schema.safeParse(body.data);
  if (!input.success) {
    return c.json(
      { ok: false, error: 'VALIDATION_ERROR', message: input.error.issues[0]?.message ?? invalidMessage },
      400,
    );
  }
  return taskResponse(c, () => apply(input.data), status);
}

async function createShare(c: Context<StudentAiEnv, '/api/student/ai/tasks/:id/share'>, deps: TaskDeps) {
  const { actor } = c.var;
  const { readJsonBounded, getDb, formalAiTasks } = deps;
  const body = await readJsonBounded(c.req.raw);
  if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
  const input = aiTaskShareRequestSchema.safeParse(body.data);
  if (!input.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '链接有效期无效。' }, 400);
  const connection = listDecryptedStudentAiConnections(getDb(), actor.namespaceId, actor.principalId).find(
    (conn) => conn.channel === 'link',
  );
  if (!connection) return c.json({ ok: false, error: 'AI_CONNECTION_REQUIRED', message: '请先配置链接通道。' }, 409);
  return taskResponse(c, async () => {
    const origin = process.env['PUBLIC_URL'] ?? new URL(c.req.url).origin;
    const data = await formalAiTasks.createShareTicket(
      actor,
      c.req.param('id'),
      origin,
      input.data.validHours ?? connection.defaultValidHours,
    );
    c.header('Cache-Control', 'no-store');
    return data;
  });
}

async function getStatus(c: Context<StudentAiEnv>, { getDb, formalAiTasks }: TaskDeps) {
  const input = aiStatusQuerySchema.safeParse(c.req.query());
  if (!input.success) {
    return c.json(
      { ok: false, error: 'VALIDATION_ERROR', message: input.error.issues[0]?.message ?? 'AI 状态查询参数无效。' },
      400,
    );
  }
  const { actor } = c.var;
  const connections = listDecryptedStudentAiConnections(getDb(), actor.namespaceId, actor.principalId);
  return taskResponse(c, () =>
    formalAiTasks.getStatus(actor, input.data.attemptId, input.data.questionId, connections),
  );
}

export function mountStudentAiTaskRoutes(deps: TaskDeps, studentActor: (c: Context) => ActorContext | null) {
  const { app, formalAiTasks, readJsonBounded } = deps;
  const requireStudent = createMiddleware<StudentAiEnv>(async (c, next) => {
    const actor = studentActor(c);
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    c.set('actor', actor);
    await next();
  });
  const requireFormalTasks = createMiddleware<StudentAiEnv>(async (c, next) => {
    if (!formalAiTasks) {
      return c.json({ ok: false, error: 'CAPABILITY_UNAVAILABLE', message: '正式 AI 任务存储不可用。' }, 503);
    }
    await next();
  });

  app.get('/api/student/ai/status', requireStudent, requireFormalTasks, (c) => getStatus(c, deps));
  mountStudentAiQueueRoutes(deps, requireStudent);
  app.post('/api/student/ai/tasks', requireStudent, requireFormalTasks, (c) =>
    taskWithBody(
      c,
      readJsonBounded,
      aiTaskCreateRequestSchema,
      '任务参数无效。',
      (input) => formalAiTasks.createTask(c.var.actor, input),
      201,
    ),
  );
  app.get('/api/student/ai/tasks/:id', requireStudent, requireFormalTasks, (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '任务 ID 无效。' }, 400);
    return taskResponse(c, () => formalAiTasks.getTaskDetail(c.var.actor, id.data));
  });
  app.post('/api/student/ai/tasks/:id/update-pending', requireStudent, requireFormalTasks, (c) =>
    taskWithBody(c, readJsonBounded, aiTaskUpdatePendingRequestSchema, '待处理任务参数无效。', (input) =>
      formalAiTasks.updatePendingTask(c.var.actor, c.req.param('id'), input),
    ),
  );
  app.post('/api/student/ai/tasks/:id/followup', requireStudent, requireFormalTasks, (c) =>
    taskWithBody(c, readJsonBounded, aiTaskFollowupRequestSchema, '追问参数无效。', (input) =>
      formalAiTasks.followupTask(c.var.actor, c.req.param('id'), input),
    ),
  );
  app.post('/api/student/ai/tasks/:id/opened', requireStudent, requireFormalTasks, (c) =>
    taskResponse(c, () => formalAiTasks.markReplyOpened(c.var.actor, c.req.param('id'))),
  );

  app.post('/api/student/ai/tasks/:id/share', requireStudent, (c) => createShare(c, deps));
  app.delete('/api/student/ai/tasks/:id/share', requireStudent, (c) =>
    taskResponse(c, () => formalAiTasks.revokeShareTickets(c.var.actor, c.req.param('id'))),
  );
  app.get('/api/student/ai/tasks/:id/share/status', requireStudent, (c) =>
    taskResponse(c, () => formalAiTasks.getShareStatus(c.var.actor, c.req.param('id'))),
  );
  app.get('/api/public/ai/share/:ticket', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return taskResponse(c, () => formalAiTasks.openShareTicket(c.req.param('ticket')));
  });

  app.post('/api/student/ai/tasks/:id/:action', requireStudent, requireFormalTasks, (c) => {
    const action = queueActionSchema.safeParse(c.req.param('action'));
    if (!action.success) return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 任务操作不存在。' }, 404);
    return taskResponse(c, () => formalAiTasks.applyQueueAction(c.var.actor, c.req.param('id'), action.data));
  });
}
