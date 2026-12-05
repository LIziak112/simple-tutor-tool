import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  teacherAttemptListDataSchema, teacherAttemptDetailDataSchema, pendingMarkListDataSchema,
  analyticsOverviewDataSchema, analyticsStudentDataSchema, analyticsQuestionsDataSchema,
} from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

async function fixture(t, questionType = 'choice') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teacher-learning-projection-'));
  let now = '2026-11-27T10:00:00.000Z';
  const server = createOwnClassV3Server({ databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups'), clock: { nowIso: () => now, monotonicMs: () => Date.parse(now) } });
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function raw(cookie, url, body) {
    return server.app.request('http://localhost' + url, { headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-portal': cookie.includes('student') ? 'student' : 'teacher' }, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) });
  }
  async function req(cookie, url, body, status = 200) {
    const response = await raw(cookie, url, body); const json = await response.json();
    assert.equal(response.status, status, url + ': ' + JSON.stringify(json));
    return json.data ?? json.value;
  }
  let hasTeacher = false;
  async function register(name) {
    const response = await raw('', hasTeacher ? '/api/public/teacher/register' : '/api/public/teacher/setup', { loginName: name, password: 'Synthetic-only-123!' });
    assert.equal(response.status, 201);
    hasTeacher = true;
    return response.headers.get('set-cookie').split(';')[0];
  }
  const tc = await register('projection_teacher');
  // Seed a non-UUID stu_* row deliberately: portal responses must alias this non-UUID student ID everywhere.
  const native = { studentId: 'stu_' + randomBytes(8).toString('hex'), loginToken: 'stulnk_' + randomBytes(16).toString('hex') };
  const ownerNs = server.sessionStore.findByToken(tc.split('=')[1]).namespaceId;
  server.handle.app.kernel.store.db.prepare('INSERT INTO host_students (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(native.studentId, ownerNs, 'Projection student', createHash('sha256').update(native.loginToken, 'utf8').digest('hex'), '2099-01-01T00:00:00.000Z', now);
  const login = await raw('', '/api/public/s/' + encodeURIComponent(native.loginToken));
  assert.equal(login.status, 200);
  const sc = login.headers.get('set-cookie').split(';')[0];
  const students = await req(tc, '/api/teacher/students');
  const sid = students.students[0].id;
  assert.notEqual(sid, native.studentId);
  const markdown = questionType === 'choice'
    ? '---\nkind: practice\nunit: projection_unit\ntitle: Projection unit\n---\n\n::::question{id=q1 type=choice difficulty=1}\nOne plus one?\n- [x] 2\n- [ ] 3\n::::\n'
    : '---\nkind: practice\nunit: projection_unit\ntitle: Projection unit\n---\n\n::::question{id=q1 type=solve difficulty=1}\nExplain your reasoning.\n::::\n';
  const unit = await req(tc, '/api/teacher/import/commit', { markdown });
  const created = await req(tc, '/api/teacher/assignments', { operationId: randomUUID(), title: 'Projection assignment', unitIds: [unit.unitId], studentIds: [sid], allowRedo: true }, 201);
  const assignment = created.assignments[0];
  const open = (extra = {}) => req(sc, `/api/student/assignments/${assignment.id}/attempt`, extra);
  const submit = runId => req(sc, `/api/student/assignments/${assignment.id}/submit`, { runId });
  const boot = (runId, cookie = tc) => req(cookie, `/api/kernel/runs/${runId}/bootstrap`);
  const command = (runId, input) => req(tc, `/api/kernel/runs/${runId}/commands`, { operationId: randomUUID(), runId, ...input });
  async function answer(runId, value = 'B') {
    const b = await boot(runId, sc); const node = b.spec.nodes[0];
    return req(sc, `/api/kernel/runs/${runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId: node.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value } }] });
  }
  const cards = async (query = '') => teacherAttemptListDataSchema.parse(await req(tc, '/api/teacher/attempts' + query)).attempts;
  const detail = async id => teacherAttemptDetailDataSchema.parse(await req(tc, '/api/teacher/attempts/' + id));
  const pending = async (query = '') => pendingMarkListDataSchema.parse(await req(tc, '/api/teacher/pending-marks' + query)).marks;
  const overview = async (query = '?days=all') => analyticsOverviewDataSchema.parse(await req(tc, '/api/teacher/analytics/overview' + query));
  const questions = async (query = '?days=all') => analyticsQuestionsDataSchema.parse(await req(tc, '/api/teacher/analytics/questions' + query)).questions;
  return { server, req, tc, sc, sid, native, assignment, open, submit, boot, command, answer, cards, detail, pending, overview, questions, register, tick: value => { now = value; } };
}

test('teacher records preserve explicit submit, assignment origin, redo ordinal and public student aliases', async t => {
  const f = await fixture(t); const first = await f.open(); await f.answer(first.runId, 'A');
  const [draft] = await f.cards();
  assert.equal(draft.status, 'draft', 'delivery is not whole-paper submission');
  assert.equal(draft.submittedAt, null); assert.equal(draft.scoreFinal, null); assert.equal(draft.pendingCount, 0);
  assert.equal(draft.sourceType, 'assignment'); assert.equal(draft.assignmentId, f.assignment.id); assert.equal(draft.assignmentTitle, 'Projection assignment');
  assert.equal(draft.studentId, f.sid); assert.equal(draft.unitId, null); assert.equal(draft.attemptNo, 1);
  const draftDetail = await f.detail(draft.attemptId);
  assert.equal(draftDetail.status, 'draft'); assert.equal(draftDetail.studentId, f.sid);
  assert.equal(draftDetail.questions[0].finalCorrect, null); assert.equal(draftDetail.questions[0].answers, undefined);
  assert.match(draftDetail.questions[0].stemMd, /One plus one/);
  assert.deepEqual(await f.pending(), []);
  assert.equal((await f.overview()).overall.judgedCount, 0);
  assert.deepEqual(await f.questions(), []);
  f.tick('2026-11-27T10:05:00.000Z'); await f.submit(first.runId);
  const [graded] = await f.cards(`?assignmentId=${f.assignment.id}&sourceType=assignment&studentId=${f.sid}`);
  assert.equal(graded.status, 'graded'); assert.equal(graded.submittedAt, '2026-11-27T10:05:00.000Z'); assert.equal(graded.scoreFinal, 100);
  assert.equal((await f.detail(graded.attemptId)).questions[0].finalCorrect, true);
  const next = await f.open({ redo: true }); await f.answer(next.runId, 'A');
  const second = (await f.cards()).find(a => a.runId === next.runId);
  assert.equal(second.attemptNo, 2); assert.equal(second.status, 'draft'); assert.equal(second.assignmentId, f.assignment.id);
  assert.equal((await f.detail(second.attemptId)).attemptNo, 2);
  const studentAnalytics = analyticsStudentDataSchema.parse(await f.req(f.tc, `/api/teacher/analytics/student/${f.sid}?days=all`));
  assert.equal(studentAnalytics.studentId, f.sid); assert.equal(studentAnalytics.totals.correctCount, 1);
  assert.equal((await f.overview()).matrix.students[0].studentId, f.sid);
});

test('teacher lists, details, analytics and pending marks follow Kernel lane precedence and targeted revokes', async t => {
  const f = await fixture(t); const { runId } = await f.open(); await f.answer(runId); await f.submit(runId);
  const bootstrap = await f.boot(runId); const nodeId = bootstrap.spec.nodes[0].nodeId;
  const initial = bootstrap.initialView.nodes[nodeId].feedback.unitVerdicts[0];
  assert.equal(initial.outcome, 'incorrect');
  const target = initial.target;
  const manual = await f.command(runId, { kind: 'record_verdict', action: 'assert', target, lane: 'manual', expectedRevision: initial.latestCasRevision, outcome: 'correct' });
  const newerManual = await f.command(runId, { kind: 'record_verdict', action: 'assert', target, lane: 'manual', expectedRevision: manual.fact.casRevision, outcome: 'correct' });
  const lateAuto = await f.command(runId, { kind: 'record_verdict', action: 'assert', target, lane: 'auto', expectedRevision: newerManual.fact.casRevision, outcome: 'incorrect' });
  async function checkCounts(correct, wrong, pending) {
    const view = (await f.boot(runId)).initialView;
    assert.equal(view.summary.numerator, correct, 'hand-checked Kernel truth');
    const [card] = await f.cards();
    assert.equal(card.resultCounts.correctCount, correct); assert.equal(card.pendingCount, pending);
    const detail = await f.detail(card.attemptId);
    assert.equal(detail.correctCount, correct); assert.equal(detail.wrongCount, wrong); assert.equal(detail.pendingCount, pending);
    assert.equal(detail.questions[0].finalCorrect, pending ? null : correct === 1);
    const overview = await f.overview(); assert.equal(overview.overall.correctCount, correct); assert.equal(overview.overall.judgedCount, correct + wrong); assert.equal(overview.pendingMarkCount, pending);
    const [question] = await f.questions();
    assert.equal(question.correctCount, correct); assert.equal(question.judgedCount - question.correctCount, wrong); assert.equal(question.pendingCount, pending); assert.equal(question.judgedCount, correct + wrong);
    const marks = await f.pending(`?studentId=${f.sid}`); assert.equal(marks.length, pending);
    if (pending) {
      assert.equal(marks[0].studentId, f.sid); assert.equal(marks[0].sourceType, 'assignment'); assert.equal(marks[0].assignmentId, f.assignment.id);
      assert.match(marks[0].stemMd, /One plus one/); assert.equal(marks[0].answerText, 'B');
      assert.equal(marks[0].responseId, (await f.pending())[0].responseId, 'stable response identity');
    }
  }
  await checkCounts(1, 0, 0);
  const revokeOldManual = await f.command(runId, { kind: 'record_verdict', action: 'revoke', revokedFactId: manual.fact.factId, expectedRevision: lateAuto.fact.casRevision });
  await checkCounts(1, 0, 0);
  await f.command(runId, { kind: 'record_verdict', action: 'revoke', revokedFactId: newerManual.fact.factId, expectedRevision: revokeOldManual.fact.casRevision });
  await checkCounts(0, 1, 0);
});

test('ungraded submitted deliveries enter pending marks and a manual revoke restores the real queue', async t => {
  const f = await fixture(t, 'solve'); const { runId } = await f.open(); await f.answer(runId, 'My reasoning');
  assert.equal((await f.cards())[0].status, 'draft'); assert.deepEqual(await f.pending(), []);
  f.tick('2026-11-27T10:06:00.000Z'); await f.submit(runId);
  const [card] = await f.cards(); assert.equal(card.status, 'submitted'); assert.equal(card.pendingCount, 1);
  const [mark] = await f.pending(`?studentId=${f.sid}`);
  assert.equal(mark.studentId, f.sid); assert.equal(mark.sourceType, 'assignment'); assert.equal(mark.assignmentId, f.assignment.id);
  assert.equal(mark.answerText, 'My reasoning'); assert.match(mark.stemMd, /Explain/); assert.equal(mark.submittedAt, '2026-11-27T10:06:00.000Z');
  assert.equal(mark.responseId, (await f.pending())[0].responseId);
  const q = (await f.questions())[0]; assert.equal(q.judgedCount, 0); assert.equal(q.pendingCount, 1); assert.equal(q.correctCount, 0);
  const rawMark = (await f.req(f.tc, '/api/teacher/pending-marks')).marks[0];
  const manual = await f.command(runId, { kind: 'record_verdict', action: 'assert', target: { scope: 'slot', deliveryId: rawMark.deliveryId, slotId: rawMark.slotId, unitId: 'manual_response' }, lane: 'manual', expectedRevision: 'append_only', outcome: 'correct' });
  assert.equal((await f.cards())[0].status, 'graded'); assert.equal((await f.detail(card.attemptId)).questions[0].finalCorrect, true);
  assert.deepEqual(await f.pending(), []);
  await f.command(runId, { kind: 'record_verdict', action: 'revoke', revokedFactId: manual.fact.factId, expectedRevision: manual.fact.casRevision });
  assert.equal((await f.cards())[0].status, 'submitted'); assert.equal((await f.pending()).length, 1);
  assert.equal((await f.overview()).pendingMarkCount, 1); assert.equal((await f.questions())[0].judgedCount, 0);
});

test('teacher detail resolves same-named specs only through the authorized namespace bootstrap', async t => {
  const f = await fixture(t); const other = await f.register('same_spec_teacher');
  const student = await f.req(other, '/api/teacher/students', { displayName: 'Other student' }, 201);
  const login = await f.server.app.request('http://localhost/api/public/s/' + encodeURIComponent(student.linkToken));
  assert.equal(login.status, 200); const cookie = login.headers.get('set-cookie').split(';')[0];
  for (const [teacher, stem] of [[f.tc, 'Private teacher A content'], [other, 'Teacher B content']]) {
    await f.req(teacher, '/api/kernel/documents/publish', { documentKind: 'ownclass.md-dsl', specId: 'shared_projection_spec', specVersion: '1.0.0', presetId: 'instant_practice', source: `---\nkind: practice\nunit: shared_projection_spec\n---\n\n::::question{id=shared_question type=choice difficulty=1}\n${stem}\n- [x] 2\n- [ ] 3\n::::\n` });
  }
  const started = await f.req(cookie, '/api/kernel/runs', { operationId: randomUUID(), spec: { kind: 'registered', specId: 'shared_projection_spec', specVersion: '1.0.0' } });
  const rows = teacherAttemptListDataSchema.parse(await f.req(other, '/api/teacher/attempts')).attempts;
  assert.equal(rows.length, 1); assert.equal(rows[0].runId, started.run.runId);
  const detail = teacherAttemptDetailDataSchema.parse(await f.req(other, '/api/teacher/attempts/' + rows[0].attemptId));
  assert.match(detail.questions[0].stemMd, /Teacher B content/); assert.doesNotMatch(JSON.stringify(detail), /Private teacher A/);
  await f.req(f.tc, '/api/teacher/attempts/' + rows[0].attemptId, undefined, 404);
});

test('teacher projections reject foreign namespace IDs and isolate public aliases and filters', async t => {
  const f = await fixture(t); const { runId } = await f.open(); await f.answer(runId); await f.submit(runId);
  const [card] = await f.cards(); const other = await f.register('other_projection_teacher');
  assert.deepEqual((await f.req(other, '/api/teacher/attempts')).attempts, []);
  await f.req(other, '/api/teacher/attempts/' + card.attemptId, undefined, 404);
  await f.req(other, `/api/teacher/analytics/student/${f.sid}`, undefined, 404);
  assert.deepEqual((await f.req(other, '/api/teacher/pending-marks')).marks, []);
  assert.equal((await f.req(other, '/api/teacher/analytics/overview?days=all')).overall.judgedCount, 0);
  assert.deepEqual(await f.cards('?courseId=' + randomUUID()), []);
  assert.deepEqual((await f.overview('?days=all&courseId=' + randomUUID())).trend, []);
  f.tick('2026-11-29T10:00:00.000Z');
  assert.deepEqual(await f.questions('?days=1'), []);
});
