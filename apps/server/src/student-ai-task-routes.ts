import type { ActorContext } from '@learning-kernel/core';
import {
  aiStatusQuerySchema, aiTaskCreateRequestSchema, aiTaskFollowupRequestSchema,
  aiTaskShareRequestSchema, aiTaskUpdatePendingRequestSchema,
} from '@tutor/contract';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import { listDecryptedStudentAiConnections } from './advanced-portal-routes.js';
import { FormalAiTaskError } from './formal-ai-task-service.js';
import { mountStudentAiQueueRoutes } from './student-ai-queue-routes.js';
import type { MountStudentPortalDeps } from './student-portal-routes.js';

export type StudentAiEnv = { Variables: { actor: ActorContext } };
type TaskDeps = Pick<MountStudentPortalDeps,
  'app' | 'formalAiTasks' | 'getDb' | 'readJsonBounded' | 'cognitiveStore' | 'resolveActorOpaqueId'>;
const queueActionSchema = z.enum(['cancel', 'resume', 'retry', 'archive']);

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
  c: Context, readJsonBounded: TaskDeps['readJsonBounded'], schema: z.ZodType<T>,
  invalidMessage: string, apply: (input: T) => unknown, status: 200 | 201 = 200,
) {
  const body = await readJsonBounded(c.req.raw);
  if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
  const input = schema.safeParse(body.data);
  if (!input.success) {
    return c.json({ ok: false, error: 'VALIDATION_ERROR', message: input.error.issues[0]?.message ?? invalidMessage }, 400);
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
  const connection = listDecryptedStudentAiConnections(getDb(), actor.namespaceId, actor.principalId)
    .find(conn => conn.channel === 'link');
  if (!connection) return c.json({ ok: false, error: 'AI_CONNECTION_REQUIRED', message: '请先配置链接通道。' }, 409);
  return taskResponse(c, async () => {
    const origin = process.env['PUBLIC_URL'] ?? new URL(c.req.url).origin;
    const data = await formalAiTasks.createShareTicket(actor, c.req.param('id'), origin, input.data.validHours ?? connection.defaultValidHours);
    c.header('Cache-Control', 'no-store');
    return data;
  });
}

function getStatus(c: Context<StudentAiEnv>, { getDb, formalAiTasks }: TaskDeps) {
  const input = aiStatusQuerySchema.safeParse(c.req.query());
  if (!input.success) {
    return c.json({ ok: false, error: 'VALIDATION_ERROR', message: input.error.issues[0]?.message ?? 'AI 状态查询参数无效。' }, 400);
  }
  const { actor } = c.var;
  const connections = listDecryptedStudentAiConnections(getDb(), actor.namespaceId, actor.principalId);
  return taskResponse(c, () => formalAiTasks.getStatus(actor, input.data.attemptId, input.data.questionId, connections));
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
    if (!formalAiTasks) return c.json({ ok: false, error: 'CAPABILITY_UNAVAILABLE', message: '正式 AI 任务存储不可用。' }, 503);
    await next();
  });

  app.get('/api/student/ai/status', requireStudent, requireFormalTasks, c => getStatus(c, deps));
  mountStudentAiQueueRoutes(deps, requireStudent);
  app.post('/api/student/ai/tasks', requireStudent, requireFormalTasks, c =>
    taskWithBody(c, readJsonBounded, aiTaskCreateRequestSchema, '任务参数无效。',
      input => formalAiTasks.createTask(c.var.actor, input), 201));
  app.get('/api/student/ai/tasks/:id', requireStudent, requireFormalTasks, c => {
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '任务 ID 无效。' }, 400);
    return taskResponse(c, () => formalAiTasks.getTaskDetail(c.var.actor, id.data));
  });
  app.post('/api/student/ai/tasks/:id/update-pending', requireStudent, requireFormalTasks, c =>
    taskWithBody(c, readJsonBounded, aiTaskUpdatePendingRequestSchema, '待处理任务参数无效。',
      input => formalAiTasks.updatePendingTask(c.var.actor, c.req.param('id'), input)));
  app.post('/api/student/ai/tasks/:id/followup', requireStudent, requireFormalTasks, c =>
    taskWithBody(c, readJsonBounded, aiTaskFollowupRequestSchema, '追问参数无效。',
      input => formalAiTasks.followupTask(c.var.actor, c.req.param('id'), input)));
  app.post('/api/student/ai/tasks/:id/opened', requireStudent, requireFormalTasks, c =>
    taskResponse(c, () => formalAiTasks.markReplyOpened(c.var.actor, c.req.param('id'))));

  app.post('/api/student/ai/tasks/:id/share', requireStudent, c => createShare(c, deps));
  app.delete('/api/student/ai/tasks/:id/share', requireStudent, c =>
    taskResponse(c, () => formalAiTasks.revokeShareTickets(c.var.actor, c.req.param('id'))));
  app.get('/api/student/ai/tasks/:id/share/status', requireStudent, c =>
    taskResponse(c, () => formalAiTasks.getShareStatus(c.var.actor, c.req.param('id'))));
  app.get('/api/public/ai/share/:ticket', c => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return taskResponse(c, () => formalAiTasks.openShareTicket(c.req.param('ticket')));
  });

  app.post('/api/student/ai/tasks/:id/:action', requireStudent, requireFormalTasks, c => {
    const action = queueActionSchema.safeParse(c.req.param('action'));
    if (!action.success) return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 任务操作不存在。' }, 404);
    return taskResponse(c, () => formalAiTasks.applyQueueAction(c.var.actor, c.req.param('id'), action.data));
  });
}
