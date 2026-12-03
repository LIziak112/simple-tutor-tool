import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { FormalAiTaskError } from '../../apps/server/dist/formal-ai-task-service.js';
import { mountStudentPortalRoutes } from '../../apps/server/dist/student-portal-routes.js';

function portal(t, formalAiTasks) {
  const app = new Hono();
  const db = new Database(':memory:');
  t.after(() => db.close());
  mountStudentPortalRoutes({
    app, getDb: () => db, formalAiTasks,
    clock: { nowIso: () => '2026-12-01T00:00:00.000Z' },
    sessionStore: { findByToken: token => token === 'valid'
      ? { subjectType: 'student', subjectId: 'learner', namespaceId: 'class' }
      : null },
    readJsonBounded: () => assert.fail('Body read before session and capability checks'),
  });
  return app;
}

test('formal task routes check the student session and service before validating input', async t => {
  const app = portal(t);
  for (const [method, suffix] of [
    ['GET', 'status'], ['POST', 'tasks'], ['GET', 'tasks/bad'],
    ['POST', 'tasks/bad/update-pending'], ['POST', 'tasks/bad/followup'],
    ['POST', 'tasks/bad/opened'], ['POST', 'tasks/bad/unknown'],
  ]) {
    const path = '/api/student/ai/' + suffix;
    const anonymous = await app.request(path, { method });
    assert.equal(anonymous.status, 401, path);
    assert.deepEqual(await anonymous.json(), { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' });
    const signedIn = await app.request(path, { method, headers: { cookie: 'tutor_student_session=valid' } });
    assert.equal(signedIn.status, 503, path);
    assert.deepEqual(await signedIn.json(), { ok: false, error: 'CAPABILITY_UNAVAILABLE', message: '正式 AI 任务存储不可用。' });
  }
});

test('public AI share errors preserve the ticket response and privacy headers without a session', async t => {
  const app = portal(t, { openShareTicket(ticket) {
    assert.equal(ticket, 'expired');
    throw new FormalAiTaskError('NOT_FOUND', '分享链接无效或已过期。', 404);
  } });
  const response = await app.request('/api/public/ai/share/expired');
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { ok: false, error: 'NOT_FOUND', message: '分享链接无效或已过期。' });
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
});
