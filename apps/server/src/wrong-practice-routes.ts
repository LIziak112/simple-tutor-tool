import type { Context, Hono } from 'hono';
import type { ActorContext } from '@learning-kernel/core';
import { AssignmentError } from './assignment-service.js';
import type { WrongPracticeService } from './wrong-practice-service.js';

export function mountWrongPracticeRoutes(deps: {
  app: Hono;
  service: WrongPracticeService;
  resolveActor: (context: Context) => ActorContext | null;
  readJsonBounded: (request: Request) => Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: 400 | 413 | 415; message: string }>;
}): void {
  const actor = (context: Context) => {
    context.header('Cache-Control', 'private, no-store');
    const actor = deps.resolveActor(context);
    if (!actor) throw new AssignmentError('UNAUTHORIZED', '请先登录。', 403);
    return actor;
  };
  deps.app.post('/api/student/wrong-practice', async context => {
    const learner = actor(context);
    const body = await deps.readJsonBounded(context.req.raw);
    if (!body.ok) return context.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    return context.json({ ok: true, data: await deps.service.create(learner, body.data) }, 201);
  });
  deps.app.get('/api/student/wrong-practice/:id', async context => context.json({ ok: true, data: await deps.service.detail(actor(context), context.req.param('id')) }));
  deps.app.post('/api/student/wrong-practice/:id/submit', async context => context.json({ ok: true, data: await deps.service.submit(actor(context), context.req.param('id')) }));
}
