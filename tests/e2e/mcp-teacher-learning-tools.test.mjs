import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const markdown = (unit = 'learning_source', stem = 'Frozen original source') => `---\nkind: practice\nunit: ${unit}\n---\n\n::::question{id=shared_q type=choice difficulty=1}\n${stem}\n- [x] First\n- [ ] Second\n::::\n`;
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-teacher-learning-'));
  let now = '2026-11-27T10:00:00.000Z';
  const server = createOwnClassV3Server({ databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups'), clock: { nowIso: () => now, monotonicMs: () => Date.parse(now) } });
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    server.close(); fs.rmSync(dir, { recursive: true, force: true });
  });
  async function raw(cookie, url, body, method = body === undefined ? 'GET' : 'POST') {
    return server.app.request('http://localhost' + url, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-portal': cookie.includes('student') ? 'student' : 'teacher' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function req(cookie, url, body, status = 200, method) {
    const response = await raw(cookie, url, body, method); const json = await response.json();
    assert.equal(response.status, status, url + ': ' + JSON.stringify(json)); return json.data ?? json.value;
  }
  let hasTeacher = false;
  async function teacher(username) {
    const response = await raw('', hasTeacher ? '/api/public/teacher/register' : '/api/public/teacher/setup', { loginName: username, password: 'Synthetic-only-123!' });
    assert.equal(response.status, 201); hasTeacher = true; const cookie = response.headers.get('set-cookie').split(';')[0];
    const { token } = await req(cookie, '/api/teacher/api-token', {}); return { cookie, token };
  }
  async function student(owner, name) {
    const created = await req(owner.cookie, '/api/teacher/students', { displayName: name }, 201);
    const login = await raw('', '/api/public/s/' + encodeURIComponent(created.linkToken));
    assert.equal(login.status, 200); return { id: created.student.id, cookie: login.headers.get('set-cookie').split(';')[0] };
  }
  async function connect(token, endpoint = '/mcp') {
    const client = new Client({ name: 'isolated-teacher-learning-regression', version: '1' }); clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL('http://localhost' + endpoint), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        assert.equal(new URL(request.url).origin, 'http://localhost');
        return server.app.request(request);
      },
    }));
    return client;
  }
  async function call(client, name, args = {}) {
    const result = await client.callTool({ name, arguments: args }); assert.notEqual(result.isError, true, JSON.stringify(result));
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  }
  async function denied(client, name, args) {
    const result = await client.callTool({ name, arguments: args }); assert.equal(result.isError, true, JSON.stringify(result)); return result;
  }
  const owner = await teacher('learning_teacher'); const learner = await student(owner, 'Learner');
  const unit = await req(owner.cookie, '/api/teacher/import/commit', { markdown: markdown() });
  const client = await connect(owner.token);
  async function assignment(options = {}) {
    return (await req(owner.cookie, '/api/teacher/assignments', { title: 'Learning assignment', unitIds: [unit.unitId], studentIds: [learner.id], ...options }, 201)).assignments[0];
  }
  async function start(a, who = learner) { return req(who.cookie, `/api/student/assignments/${a.id}/attempt`, {}); }
  async function answer(open, value = 'B', who = learner) {
    const bootstrap = open.view ? null : await req(who.cookie, `/api/kernel/runs/${open.runId}/bootstrap`);
    const nodeId = open.view ? Object.keys(open.view.nodes)[0] : bootstrap.spec.nodes[0].nodeId;
    await req(who.cookie, `/api/kernel/runs/${open.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: open.runId, nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: 'response', payload: { kind: 'scalar', value } }] });
    return nodeId;
  }
  async function complete(a, value = 'B', who = learner) { const opened = await start(a, who); const nodeId = await answer(opened, value, who); await req(who.cookie, `/api/student/assignments/${a.id}/submit`, { runId: opened.runId }); return { ...opened, nodeId }; }
  return { server, owner, learner, unit, client, teacher, student, connect, call, denied, req, assignment, start, answer, complete, tick: value => { now = value; } };
}

test('real SDK advertises both teacher learning tools and returns an honest empty statistics page', async t => {
  const f = await fixture(t); const tools = (await f.client.listTools()).tools;
  for (const name of ['get_question_learning_record', 'get_question_stats']) assert.ok(tools.some(tool => tool.name === name), name + ' must be registered');
  const stats = await f.call(f.client, 'get_question_stats', { days: 'all' });
  assert.deepEqual(stats.questions, []); assert.equal(stats.total, 0); assert.equal(stats.nextOffset, null);
  await f.denied(f.client, 'get_question_learning_record', { studentId: f.learner.id, questionId: 'missing-question' });
});

test('teacher tools aggregate proven source across assignments and preserve per-learner records', async t => {
  const f = await fixture(t); const other = await f.student(f.owner, 'Second learner');
  const first = await f.complete(await f.assignment({ answerRelease: 'after_due', dueAt: '2026-11-28T10:00:00.000Z' }), 'B');
  assert.equal((await f.req(f.learner.cookie, `/api/kernel/runs/${first.runId}/bootstrap`)).initialView.summary, undefined, 'learner feedback is still gated while the teacher projection is authorized');
  f.tick('2026-11-27T10:01:00.000Z'); const second = await f.complete(await f.assignment(), 'A');
  await f.complete(await f.assignment({ studentIds: [other.id] }), 'B', other);
  assert.notEqual(first.nodeId, second.nodeId);
  const stats = await f.call(f.client, 'get_question_stats', { days: 'all' }); assert.equal(stats.total, 1);
  const q = stats.questions[0]; assert.match(q.questionId, /^source_[a-f0-9]{64}$/);
  assert.equal(q.unitId, f.unit.unitId); assert.equal(q.submittedCount, 3); assert.equal(q.correctCount, 1); assert.equal(q.wrongCount, 2); assert.equal(q.pendingCount, 0);
  const scoped = await f.call(f.client, 'get_question_stats', { days: 'all', studentId: f.learner.id, questionId: first.nodeId });
  assert.equal(scoped.questions[0].questionId, q.questionId); assert.equal(scoped.questions[0].submittedCount, 2);
  const record = await f.call(f.client, 'get_question_learning_record', { studentId: f.learner.id, questionId: first.nodeId, limit: 1 });
  assert.equal(record.questionId, q.questionId); assert.equal(record.total, 2); assert.equal(record.nextOffset, 1);
  assert.equal(record.rounds[0].runId, first.runId); assert.equal(record.rounds[0].outcome, 'incorrect');
  assert.ok(record.rounds[0].question.stemMd.includes('Frozen original'));
  assert.equal(record.rounds[0].deliveries[0].entries[0].payload.value, 'B');
  const next = await f.call(f.client, 'get_question_learning_record', { studentId: f.learner.id, questionId: q.questionId, limit: 1, offset: 1 });
  assert.equal(next.rounds[0].runId, second.runId); assert.equal(next.rounds[0].outcome, 'correct'); assert.equal(next.nextOffset, null);
  assert.ok(next.rounds.every(row => row.studentId === f.learner.id));
  const peer = await f.call(f.client, 'get_question_learning_record', { studentId: other.id, questionId: q.questionId }); assert.equal(peer.total, 1);
  f.tick('2026-11-29T10:00:00.000Z');
  assert.equal((await f.call(f.client, 'get_question_stats', { days: 1 })).total, 0);
});

test('teacher source identity separates identical q.ids and keeps frozen versions instead of live library content', async t => {
  const f = await fixture(t); const first = await f.complete(await f.assignment());
  const otherUnit = await f.req(f.owner.cookie, '/api/teacher/import/commit', { markdown: markdown('other_source', 'Separate source same q.id') });
  await f.complete(await f.assignment({ unitIds: [otherUnit.unitId] }));
  await f.req(f.owner.cookie, '/api/teacher/import/commit', { markdown: markdown('learning_source', 'Revised frozen source') });
  f.tick('2026-11-27T10:01:00.000Z'); await f.complete(await f.assignment());
  await f.req(f.owner.cookie, '/api/teacher/import/commit', { markdown: markdown('learning_source', 'LIVE CONTENT MUST NOT REPLACE HISTORY') });
  const stats = await f.call(f.client, 'get_question_stats', { days: 'all' }); assert.equal(stats.total, 2);
  assert.equal((await f.call(f.client, 'get_question_stats', { days: 'all', limit: 1 })).nextOffset, 1);
  const record = await f.call(f.client, 'get_question_learning_record', { studentId: f.learner.id, questionId: first.nodeId });
  assert.equal(record.total, 2);
  assert.deepEqual(new Set(record.rounds.map(row => row.question.stemMd.trim())), new Set(['Frozen original source', 'Revised frozen source']));
  assert.equal(new Set(record.rounds.map(row => row.sourceRevision)).size, 2);
  assert.doesNotMatch(JSON.stringify(record), /Separate source|LIVE CONTENT/);
  await f.denied(f.client, 'get_question_learning_record', { studentId: f.learner.id, questionId: 'shared_q' });
});

test('teacher learning tools reject foreign students and sources without promoting learner or personal credentials', async t => {
  const f = await fixture(t); const opened = await f.complete(await f.assignment());
  const q = (await f.call(f.client, 'get_question_stats', { days: 'all' })).questions[0];
  const foreign = await f.teacher('foreign_teacher'); const foreignStudent = await f.student(foreign, 'Foreign learner'); const outsider = await f.connect(foreign.token);
  for (const args of [{ studentId: f.learner.id, questionId: q.questionId }, { studentId: foreignStudent.id, questionId: opened.nodeId }]) {
    const result = await f.denied(outsider, 'get_question_learning_record', args); assert.doesNotMatch(JSON.stringify(result), /Frozen original|Learning assignment/);
  }
  await f.denied(f.client, 'get_question_stats', { studentId: foreignStudent.id, days: 'all' });
  await f.denied(outsider, 'get_question_stats', { questionId: q.questionId, days: 'all' });
  assert.equal((await f.call(outsider, 'get_question_stats', { days: 'all' })).total, 0);
  const connection = await f.req(f.learner.cookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
  const learnerClient = await f.connect(connection.credential.token, '/mcp/student');
  const tools = (await learnerClient.listTools()).tools;
  assert.ok(!tools.some(tool => tool.name === 'get_question_stats'));
  const studentRecord = tools.find(tool => tool.name === 'get_question_learning_record'); assert.ok(studentRecord); assert.ok(!studentRecord.inputSchema.properties.studentId);
  const denied = await learnerClient.callTool({ name: 'get_question_learning_record', arguments: { questionId: opened.nodeId } }); assert.equal(denied.isError, true, 'live-context opt-in remains required');
  const session = f.server.sessionStore.findByToken(f.owner.cookie.split('=')[1]);
  f.server.handle.app.kernel.store.db.prepare("INSERT INTO host_kv_prefs(namespace_id,scope_id,pref_key,value_json,updated_at) VALUES (?,?,'account_kind','\"personal\"',?)").run(session.namespaceId, session.subjectId, '2026-11-27T10:00:00.000Z');
  const personal = await f.connect(connection.credential.token, '/mcp/personal');
  assert.ok(!(await personal.listTools()).tools.some(tool => tool.name === 'get_question_stats'));
  await assert.rejects(() => f.client.callTool({ name: 'get_question_stats', arguments: { days: 'all' } }), /401|Invalid or missing token/);
});

test('teacher records retain submitted course redos while statistics match first-course-attempt policy and exclude drafts', async t => {
  const f = await fixture(t); const course = await f.req(f.owner.cookie, '/api/teacher/courses', { name: 'Learning course' }, 201);
  await f.req(f.owner.cookie, `/api/teacher/courses/${course.id}/members`, { studentIds: [f.learner.id] });
  await f.req(f.owner.cookie, `/api/teacher/courses/${course.id}/items`, { items: [{ kind: 'unit', refId: f.unit.unitId }] }, 201);
  const base = `/api/student/courses/${course.id}/units/${f.unit.unitId}`;
  const first = await f.req(f.learner.cookie, base + '/attempt', {}); const nodeId = await f.answer(first, 'B');
  assert.equal((await f.call(f.client, 'get_question_stats', { days: 'all' })).total, 0);
  await f.req(f.learner.cookie, base + '/submit', { runId: first.runId });
  f.tick('2026-11-27T10:01:00.000Z'); const redo = await f.req(f.learner.cookie, base + '/redo', { runId: first.runId });
  await f.answer(redo, 'A'); await f.req(f.learner.cookie, base + '/submit', { runId: redo.runId });
  const record = await f.call(f.client, 'get_question_learning_record', { studentId: f.learner.id, questionId: nodeId }); assert.equal(record.total, 2);
  const stats = await f.call(f.client, 'get_question_stats', { days: 'all' }); assert.equal(stats.questions[0].submittedCount, 1); assert.equal(stats.questions[0].wrongCount, 1);
  const web = await f.req(f.owner.cookie, '/api/teacher/analytics/questions?days=all');
  for (const field of ['questionId', 'submittedCount', 'correctCount', 'wrongCount', 'pendingCount', 'correctRate']) assert.equal(stats.questions[0][field], web.questions[0][field]);
});

test('teacher learning tools fail closed when student ownership is absent and frozen source proof is missing', async t => {
  const f = await fixture(t); const a = await f.assignment(); const b = await f.assignment(); const first = await f.complete(a); await f.complete(b);
  const db = f.server.handle.app.kernel.store.db;
  db.prepare('DELETE FROM host_assignment_question_origins').run();
  assert.equal((await f.call(f.client, 'get_question_stats', { days: 'all' })).total, 1, 'exact frozen composition can recover source identity');
  db.prepare('DELETE FROM host_assignment_units WHERE assignment_id=?').run(b.id);
  assert.equal((await f.call(f.client, 'get_question_stats', { days: 'all' })).total, 2, 'unproven source stays isolated rather than merging by q.id');
  const record = await f.call(f.client, 'get_question_learning_record', { studentId: f.learner.id, questionId: first.nodeId }); assert.equal(record.total, 1);
  const session = f.server.sessionStore.findByToken(f.learner.cookie.split('=')[1]);
  db.prepare('DELETE FROM host_students WHERE namespace_id=? AND student_id=?').run(session.namespaceId, session.subjectId);
  assert.equal((await f.call(f.client, 'get_question_stats', { days: 'all' })).total, 0, 'namespace-only orphan runs cannot bypass host student ownership');
  await f.denied(f.client, 'get_question_learning_record', { studentId: f.learner.id, questionId: record.questionId });
});
