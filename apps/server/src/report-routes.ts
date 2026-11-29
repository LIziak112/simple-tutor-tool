import type { Hono, Context } from 'hono';
import type { Clock } from '@learning-kernel/core';
import { resolveActorFromCookies } from '@ownclass/plugins';
import type { SqliteSessionStore } from './sqlite-session-store.js';
import { ReportError, type ReportService } from './report-service.js';

export function mountReportRoutes(deps: { app: Hono; reports: ReportService; sessionStore: SqliteSessionStore; clock: Clock }): void {
  const { app, reports, sessionStore, clock } = deps;
  function respond(c: Context, portal: 'teacher' | 'student', operation: (actor: NonNullable<ReturnType<typeof resolveActorFromCookies>>) => unknown) {
    const actor = resolveActorFromCookies({ cookieHeader: c.req.header('cookie'), portal, nowIso: clock.nowIso(), sessions: { findByToken: token => sessionStore.findByToken(token, clock.nowIso()) } });
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '需要登录。' }, 401);
    try { return c.json({ ok: true, data: operation(actor) }); }
    catch (error) {
      if (error instanceof ReportError) return c.json({ ok: false, error: error.code, message: error.code === 'STUDENT_NOT_FOUND' ? '学生不存在。' : '报告不存在。' }, error.status);
      throw error;
    }
  }
  app.get('/api/teacher/students/:id/reports', c => respond(c, 'teacher', actor => reports.list(actor, c.req.param('id'))));
  app.get('/api/teacher/reports/:id', c => respond(c, 'teacher', actor => reports.detail(actor, c.req.param('id'))));
  app.delete('/api/teacher/reports/:id', c => respond(c, 'teacher', actor => {
    reports.delete(actor, c.req.param('id'));
    return null;
  }));
  app.get('/api/student/reports', c => respond(c, 'student', actor => reports.list(actor)));
  app.get('/api/student/reports/:id', c => respond(c, 'student', actor => reports.detail(actor, c.req.param('id'))));
}
