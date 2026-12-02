import type { Hono, Context } from 'hono';
import { z } from 'zod';
import type { ActorContext, RunId } from '@learning-kernel/core';
import { assignmentCheckRequestSchema, assignmentCreateRequestSchema, assignmentListQuerySchema, assignmentUpdateRequestSchema, attemptStartOptionsRequestSchema } from '@tutor/contract';
import type { AssignmentService } from './assignment-service.js';
import { AssignmentError } from './assignment-service.js';

export function mountAssignmentRoutes(deps: {
  app: Hono;
  service: AssignmentService;
  resolveActor: (c: Context, portal: 'teacher' | 'student') => ActorContext | null;
  readJsonBounded: (req: Request) => Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: 400 | 413 | 415; message: string }>;
  onAttemptSubmitted?: (actor: ActorContext, runId: RunId) => void | Promise<void>;
}): void {
  const { app, service } = deps;
  const actor = (c: Context, portal: 'teacher' | 'student') => {
    const resolved = deps.resolveActor(c, portal);
    if (!resolved) throw new AssignmentError('UNAUTHORIZED', '请先登录。', 403);
    return resolved;
  };
  const body = async <T>(c: Context, schema: z.ZodType<T>) => {
    const result = await deps.readJsonBounded(c.req.raw);
    if (!result.ok) throw new AssignmentError('VALIDATION_ERROR', result.message);
    const parsed = schema.safeParse(result.data);
    if (!parsed.success) throw new AssignmentError('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '请求参数无效。');
    return parsed.data;
  };
  app.get('/api/teacher/assignments', async c => {
    const parsed = assignmentListQuerySchema.safeParse(c.req.query());
    if (!parsed.success) throw new AssignmentError('VALIDATION_ERROR', '作业筛选参数无效。');
    return c.json({ ok: true, data: await service.list(actor(c, 'teacher'), parsed.data) });
  });
  app.post('/api/teacher/assignments/check', async c => c.json({ ok: true, data: service.check(actor(c, 'teacher'), await body(c, assignmentCheckRequestSchema)) }));
  app.post('/api/teacher/assignments', async c => c.json({ ok: true, data: await service.create(actor(c, 'teacher'), await body(c, assignmentCreateRequestSchema)) }, 201));
  app.get('/api/teacher/assignments/:id', async c => c.json({ ok: true, data: await service.detail(actor(c, 'teacher'), c.req.param('id')) }));
  app.patch('/api/teacher/assignments/:id', async c => c.json({ ok: true, data: await service.update(actor(c, 'teacher'), c.req.param('id'), await body(c, assignmentUpdateRequestSchema)) }));
  app.delete('/api/teacher/assignments/:id', async c => c.json({ ok: true, data: await service.delete(actor(c, 'teacher'), c.req.param('id')) }));
  app.get('/api/student/assignments', async c => c.json({ ok: true, data: await service.studentList(actor(c, 'student')) }));
  app.get('/api/student/assignments/:id/session', async c => {
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: await service.session(actor(c, 'student'), c.req.param('id')) });
  });
  app.post('/api/student/assignments/:id/attempt', async c => {
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: await service.open(actor(c, 'student'), c.req.param('id'), await body(c, attemptStartOptionsRequestSchema)) });
  });
  app.post('/api/student/assignments/:id/submit', async c => {
    const input = await body(c, z.object({ runId: z.string().min(1).max(128) }).strict());
    c.header('Cache-Control', 'private, no-store');
    const resolvedActor = actor(c, 'student');
    const out = await service.submit(resolvedActor, c.req.param('id'), input.runId);
    await deps.onAttemptSubmitted?.(resolvedActor, input.runId as RunId);
    return c.json({ ok: true, data: out });
  });
}
