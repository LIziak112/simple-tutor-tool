import type { Hono, Context } from 'hono';
import type { ActorContext, Clock } from '@learning-kernel/core';
import { resolveActorFromCookies } from '@ownclass/plugins';
import { aiAttemptReviewPreviewQuerySchema } from '@tutor/contract';
import type { SqliteSessionStore } from './sqlite-session-store.js';
import { AttemptReviewError, type AttemptReviewService } from './attempt-review-service.js';

export interface MountAttemptReviewRoutesDeps {
  readonly app: Hono;
  readonly attemptReviews: AttemptReviewService;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly readJsonBounded: (req: Request) => Promise<
    { readonly ok: true; readonly data: Record<string, unknown> } |
    { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }>;
}

export function mountAttemptReviewRoutes(deps: MountAttemptReviewRoutesDeps): void {
  const { app, attemptReviews, sessionStore, clock } = deps;
  async function respond(c: Context, operation: (actor: ActorContext) => Promise<unknown>, created = false) {
    c.header('Cache-Control', 'no-store');
    const actor = resolveActorFromCookies({ cookieHeader: c.req.header('cookie'), portal: 'student',
      nowIso: clock.nowIso(), sessions: { findByToken: token => sessionStore.findByToken(token, clock.nowIso()) } });
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '需要学生登录。' }, 401);
    try {
      const data = await operation(actor);
      // A mutation replay is 200; a newly allocated task is 201.
      const isCreated = created && typeof data === 'object' && data !== null && 'created' in data && data.created === true;
      return c.json({ ok: true, data }, isCreated ? 201 : 200);
    } catch (error) {
      if (error instanceof AttemptReviewError) return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      throw error;
    }
  }
  async function body(c: Context) {
    const result = await deps.readJsonBounded(c.req.raw);
    if (!result.ok) throw new AttemptReviewError('VALIDATION_ERROR', result.message, result.status === 413 ? 413 : 400);
    return result.data;
  }
  function query(c: Context): Record<string, string> {
    const all = c.req.queries();
    if (Object.values(all).some(values => values.length !== 1)) throw new AttemptReviewError('VALIDATION_ERROR', '查询参数不能重复。');
    return c.req.query();
  }
  const base = '/api/student/ai/attempt-reviews';
  app.get(`${base}/preview`, c => respond(c, actor => {
    const parsed = aiAttemptReviewPreviewQuerySchema.safeParse(query(c));
    if (!parsed.success) throw new AttemptReviewError('VALIDATION_ERROR', '复盘预览参数无效。');
    return attemptReviews.preview(actor, parsed.data.attemptId);
  }));
  app.get(base, c => respond(c, actor => {
    const input = query(c);
    return attemptReviews.list(actor, { ...input, ...(input['limit'] === undefined ? {} : { limit: Number(input['limit']) }) });
  }));
  app.post(base, c => respond(c, async actor => attemptReviews.create(actor, await body(c)), true));
  app.get(`${base}/:id`, c => respond(c, actor => attemptReviews.detail(actor, c.req.param('id'))));
  app.post(`${base}/:id/actions`, c => respond(c, async actor => attemptReviews.action(actor, c.req.param('id'), await body(c))));
}
