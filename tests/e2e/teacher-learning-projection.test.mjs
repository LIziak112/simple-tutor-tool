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

test('pending marks filter by courseId/assignmentId, preserve Kernel coordinates and scratchpad, and allow course revoke', async t => {
  const f = await fixture(t, 'solve');
  const unitResp = await f.req(f.tc, '/api/teacher/import/commit', {
    markdown: '---\nkind: practice\nunit: course_unit_resp\ntitle: 课程主观题单元\n---\n\n::::question{id=q_resp type=response difficulty=2}\n简述相反数的性质。\n::::\n',
  });
  const course = await f.req(f.tc, '/api/teacher/courses', { name: '初一数学班' }, 201);
  const rawSid = f.native?.studentId ?? f.sid;
  await f.req(f.tc, `/api/teacher/courses/${course.id}/members`, { studentIds: [rawSid] });
  await f.req(f.tc, `/api/teacher/courses/${course.id}/items`, { items: [{ kind: 'unit', refId: unitResp.unitId }], visible: true }, 201);

  const courseAsgCreated = await f.req(f.tc, '/api/teacher/assignments', {
    operationId: randomUUID(), title: '挂靠课程作业', courseId: course.id, unitIds: [unitResp.unitId], studentIds: [f.sid],
  }, 201);
  const courseAsg = courseAsgCreated.assignments[0];

  // 1) Independent assignment (f.assignment) with sealed scratchpad
  const openInd = await f.open();
  const bootInd = await f.boot(openInd.runId, f.sc);
  const indNode = bootInd.spec.nodes[0];
  const scratchRes = await f.server.app.request(`http://localhost/api/v3/scratch-drafts/${encodeURIComponent(openInd.runId)}/${encodeURIComponent(indNode.nodeId)}`, {
    method: 'PUT',
    headers: { Cookie: f.sc, 'Content-Type': 'application/json', 'x-portal': 'student' },
    body: JSON.stringify({
      expectedRevision: 0,
      mutationId: 'mut_pending_scratch_1',
      document: {
        version: 1, paperHeightLogical: 400, background: 'grid',
        ink: { width: 1000, strokes: [{ id: 'stroke_pending_01', tool: 'pen', color: '#111111', weight: 2, points: [{ x: 10, y: 20, p: 0.5, t: 0 }, { x: 40, y: 60, p: 0.6, t: 25 }] }] },
      },
    }),
  });
  assert.equal(scratchRes.status, 200);
  await f.answer(openInd.runId, '独立作业推理');
  f.tick('2026-11-27T10:10:00.000Z');
  await f.submit(openInd.runId);

  // 2) Course-attached assignment
  const openAsgCourse = await f.req(f.sc, `/api/student/assignments/${courseAsg.id}/attempt`, {});
  const bootAsgCourse = await f.boot(openAsgCourse.runId, f.sc);
  await f.req(f.sc, `/api/kernel/runs/${openAsgCourse.runId}/commands`, {
    kind: 'submit_delivery', operationId: randomUUID(), runId: openAsgCourse.runId, nodeId: bootAsgCourse.spec.nodes[0].nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: bootAsgCourse.spec.nodes[0].slots[0].slotId, payload: { kind: 'scalar', value: '互为相反数之和为0' } }],
  });
  f.tick('2026-11-27T10:12:00.000Z');
  await f.req(f.sc, `/api/student/assignments/${courseAsg.id}/submit`, { runId: openAsgCourse.runId });

  // 3) Course practice attempt
  const openCourse = await f.req(f.sc, `/api/student/courses/${course.id}/units/${unitResp.unitId}/attempt`, {});
  const bootCourse = await f.boot(openCourse.runId, f.sc);
  await f.req(f.sc, `/api/kernel/runs/${openCourse.runId}/commands`, {
    kind: 'submit_delivery', operationId: randomUUID(), runId: openCourse.runId, nodeId: bootCourse.spec.nodes[0].nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: bootCourse.spec.nodes[0].slots[0].slotId, payload: { kind: 'scalar', value: '课程练习作答' } }],
  });
  f.tick('2026-11-27T10:15:00.000Z');
  await f.req(f.sc, `/api/student/courses/${course.id}/units/${unitResp.unitId}/submit`, { runId: openCourse.runId });

  await f.req(f.tc, '/api/teacher/pending-marks?courseId=not-a-uuid', undefined, 400);
  const allMarks = await f.pending();
  assert.equal(allMarks.length, 3);
  const courseMarks = await f.pending(`?courseId=${course.id}`);
  assert.equal(courseMarks.length, 2);
  const indMarks = await f.pending(`?assignmentId=${f.assignment.id}`);
  assert.equal(indMarks.length, 1);

  const indCard = indMarks[0];
  assert.equal(indCard.runId, openInd.runId);
  assert.equal(indCard.unitId, null);
  assert.equal(indCard.targetUnitId, `auto_${indCard.slotId}`);
  assert.equal(indCard.hasScratch, true);
  assert.equal(indCard.scratchEvidence?.state, 'frozen');

  const courseCard = courseMarks.find(m => m.sourceType === 'course');
  assert.ok(courseCard);
  assert.equal(courseCard.unitId, unitResp.unitId);
  assert.equal(courseCard.runId, openCourse.runId);
  assert.equal(courseCard.targetUnitId, `auto_${courseCard.slotId}`);

  const indDetail = await f.detail(indCard.attemptId);
  assert.equal(indDetail.runId, openInd.runId);

  // Course practice manual grade + revoke must return 200 (not 409 ALREADY_SUBMITTED)
  const asserted = await f.command(courseCard.runId, {
    kind: 'record_verdict', action: 'assert',
    target: { scope: 'slot', deliveryId: courseCard.deliveryId, slotId: courseCard.slotId, unitId: courseCard.targetUnitId },
    lane: 'manual', expectedRevision: 'append_only', outcome: 'correct', score: 1, rationale: '课程主观题通过',
  });
  assert.equal((await f.pending(`?courseId=${course.id}`)).length, 1);
  await f.command(courseCard.runId, {
    kind: 'record_verdict', action: 'revoke',
    revokedFactId: asserted.fact.factId, expectedRevision: asserted.fact.casRevision,
  });
  assert.equal((await f.pending(`?courseId=${course.id}`)).length, 2);
});

test('personal account pending queue grades and echoes released rationale without leaking after_due blind runs', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-pending-'));
  let now = '2026-12-05T10:00:00.000Z';
  const srv = createOwnClassV3Server({
    databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups'),
    clock: { nowIso: () => now, monotonicMs: () => Date.parse(now) },
  });
  t.after(() => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const call = async (cookie, portal, method, url, body, expected = 200) => {
    const res = await srv.app.request('http://localhost' + url, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(portal ? { 'x-portal': portal } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json();
    assert.equal(res.status, expected, `${method} ${url}: ${JSON.stringify(json)}`);
    return { res, data: json.data ?? json.value };
  };

  const setup = await call('', 'teacher', 'POST', '/api/public/teacher/setup', { loginName: 'root_admin', password: 'Synthetic-Password-123!' }, 201);
  const adminCookie = setup.res.headers.get('set-cookie').split(';')[0];
  await call(adminCookie, 'teacher', 'PATCH', '/api/admin/settings', { allowRegistration: true, personalInviteCode: 'PERSONAL-2026' });

  const reg = await call('', 'teacher', 'POST', '/api/public/personal/register', {
    loginName: 'self_user', password: 'Synthetic-Password-123!', displayName: '自学小陈', inviteCode: 'PERSONAL-2026',
  }, 201);
  const pc = reg.res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  const { students } = (await call(pc, 'teacher', 'GET', '/api/teacher/students')).data;
  const sid = students[0].id;

  const unit = (await call(pc, 'teacher', 'POST', '/api/teacher/import/commit', {
    markdown: '---\nkind: practice\nunit: p_unit\ntitle: 自学主观与客观\n---\n\n::::question{id=pq_resp type=response difficulty=1}\n自学简答\n::::\n\n::::question{id=pq_choice type=choice difficulty=1}\n1+1=?\n- [x] 2\n- [ ] 3\n::::\n',
  })).data;

  // Released on_submit assignment
  const asgReleased = (await call(pc, 'teacher', 'POST', '/api/teacher/assignments', {
    operationId: randomUUID(), title: '即时公布自学作业', unitIds: [unit.unitId], studentIds: [sid], answerRelease: 'on_submit',
  }, 201)).data.assignments[0];
  const openRel = (await call(pc, 'student', 'POST', `/api/student/assignments/${asgReleased.id}/attempt`, {})).data;
  const bootRel = (await call(pc, 'student', 'GET', `/api/kernel/runs/${openRel.runId}/bootstrap`)).data;
  await call(pc, 'student', 'POST', `/api/kernel/runs/${openRel.runId}/commands`, {
    kind: 'submit_delivery', operationId: randomUUID(), runId: openRel.runId, nodeId: bootRel.spec.nodes[0].nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '我的简答' } }],
  });
  await call(pc, 'student', 'POST', `/api/kernel/runs/${openRel.runId}/commands`, {
    kind: 'submit_delivery', operationId: randomUUID(), runId: openRel.runId, nodeId: bootRel.spec.nodes[1].nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
  });
  await call(pc, 'student', 'POST', `/api/student/assignments/${asgReleased.id}/submit`, { runId: openRel.runId });

  const marksBefore = pendingMarkListDataSchema.parse((await call(pc, 'teacher', 'GET', '/api/teacher/pending-marks')).data).marks;
  assert.equal(marksBefore.length, 1);
  const pCard = marksBefore[0];
  const graded = (await call(pc, 'teacher', 'POST', `/api/kernel/runs/${pCard.runId}/commands`, {
    kind: 'record_verdict', action: 'assert', operationId: randomUUID(), runId: pCard.runId,
    target: { scope: 'slot', deliveryId: pCard.deliveryId, slotId: pCard.slotId, unitId: pCard.targetUnitId },
    lane: 'manual', expectedRevision: 'append_only', outcome: 'correct', score: 1, rationale: '自批备注清晰',
  })).data;
  assert.equal((await call(pc, 'teacher', 'GET', '/api/teacher/pending-marks')).data.marks.length, 0);
  const relDetail = teacherAttemptDetailDataSchema.parse((await call(pc, 'teacher', 'GET', `/api/teacher/attempts/${pCard.attemptId}`)).data);
  assert.equal(relDetail.questions[0].teacherMark, 'correct');
  assert.equal(relDetail.questions[0].teacherComment, '自批备注清晰');
  assert.equal(relDetail.questions[1].autoCorrect, true);

  await call(pc, 'teacher', 'POST', `/api/kernel/runs/${pCard.runId}/commands`, {
    kind: 'record_verdict', action: 'revoke', operationId: randomUUID(), runId: pCard.runId,
    revokedFactId: graded.fact.factId, expectedRevision: graded.fact.casRevision,
  });
  assert.equal((await call(pc, 'teacher', 'GET', '/api/teacher/pending-marks')).data.marks.length, 1);

  // Unreleased after_due assignment must stay blind before dueAt
  const asgBlind = (await call(pc, 'teacher', 'POST', '/api/teacher/assignments', {
    operationId: randomUUID(), title: '未到期盲测作业', unitIds: [unit.unitId], studentIds: [sid],
    answerRelease: 'after_due', dueAt: '2026-12-06T10:00:00.000Z',
  }, 201)).data.assignments[0];
  const openBlind = (await call(pc, 'student', 'POST', `/api/student/assignments/${asgBlind.id}/attempt`, {})).data;
  const bootBlind = (await call(pc, 'student', 'GET', `/api/kernel/runs/${openBlind.runId}/bootstrap`)).data;
  await call(pc, 'student', 'POST', `/api/kernel/runs/${openBlind.runId}/commands`, {
    kind: 'submit_delivery', operationId: randomUUID(), runId: openBlind.runId, nodeId: bootBlind.spec.nodes[0].nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '盲测简答' } }],
  });
  await call(pc, 'student', 'POST', `/api/kernel/runs/${openBlind.runId}/commands`, {
    kind: 'submit_delivery', operationId: randomUUID(), runId: openBlind.runId, nodeId: bootBlind.spec.nodes[1].nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
  });
  await call(pc, 'student', 'POST', `/api/student/assignments/${asgBlind.id}/submit`, { runId: openBlind.runId });
  const blindDetail = teacherAttemptDetailDataSchema.parse((await call(pc, 'teacher', 'GET', `/api/teacher/attempts/${openBlind.runId}`)).data);
  assert.equal(blindDetail.questions[1].autoCorrect, null, 'unreleased after_due run must not disclose raw verdicts to personal account');
});

test('P1-Track 2: teacherReview multi-target dynamic-CAS revoke, personal draft/blind gate, and released V3 native teacherComment without blind leak', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-t2-projection-'));
  let now = '2026-12-05T12:00:00.000Z';
  const server = createOwnClassV3Server({
    databasePath: path.join(dir, 'db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    clock: { nowIso: () => now, monotonicMs: () => Date.parse(now) },
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const call = async (cookie, portal, method, url, body, expected = 200) => {
    const res = await server.app.request('http://localhost' + url, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        'x-portal': portal,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json();
    assert.equal(res.status, expected, `${method} ${url}: ${JSON.stringify(json)}`);
    return { res, rawJson: json, data: json.data ?? json.value };
  };

  // 1. Class teacher + student setup
  const setup = await call('', 'teacher', 'POST', '/api/public/teacher/setup', {
    loginName: 't2_admin',
    password: 'Synthetic-Password-123!',
  }, 201);
  const tc = setup.res.headers.get('set-cookie').split(';')[0];
  await call(tc, 'teacher', 'PATCH', '/api/admin/settings', {
    allowRegistration: true,
    personalInviteCode: 'P1T2-INVITE',
  });

  const createdStudent = (await call(tc, 'teacher', 'POST', '/api/teacher/students', {
    displayName: '测试学生甲',
    loginName: 'stu_t2',
    password: 'Synthetic-Password-123!',
  }, 201)).data;
  const stuLogin = await call('', 'student', 'POST', '/api/public/student/login', {
    loginName: 'stu_t2',
    password: 'Synthetic-Password-123!',
  });
  const sc = stuLogin.res.headers.get('set-cookie').split(';')[0];

  const unit = (await call(tc, 'teacher', 'POST', '/api/teacher/import/commit', {
    markdown: [
      '---',
      'kind: practice',
      'unit: t2_unit',
      'title: 主客观混合批改单元',
      '---',
      '',
      '::::question{id=q_subj type=response difficulty=2}',
      '简述函数单调性证明步骤。',
      '::::',
      '',
      '::::question{id=q_obj type=choice difficulty=1}',
      '2+2=?',
      '- [x] 4',
      '- [ ] 5',
      '::::',
      '',
    ].join('\n'),
  })).data;

  // Create after_due assignment due at 2026-12-06T10:00:00.000Z
  const asg = (await call(tc, 'teacher', 'POST', '/api/teacher/assignments', {
    operationId: randomUUID(),
    title: '盲测延后公布作业',
    unitIds: [unit.unitId],
    studentIds: [createdStudent.student.id],
    answerRelease: 'after_due',
    dueAt: '2026-12-06T10:00:00.000Z',
  }, 201)).data.assignments[0];

  const opened = (await call(sc, 'student', 'POST', `/api/student/assignments/${asg.id}/attempt`, {})).data;
  const stuBoot0 = (await call(sc, 'student', 'GET', `/api/kernel/runs/${opened.runId}/bootstrap`)).data;
  const subjNodeId = stuBoot0.spec.nodes[0].nodeId;
  const objNodeId = stuBoot0.spec.nodes[1].nodeId;

  const delSubj = (await call(sc, 'student', 'POST', `/api/kernel/runs/${opened.runId}/commands`, {
    kind: 'submit_delivery',
    operationId: randomUUID(),
    runId: opened.runId,
    nodeId: subjNodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '任取 x1 < x2 作差变形' } }],
  })).data.fact;

  const delObj = (await call(sc, 'student', 'POST', `/api/kernel/runs/${opened.runId}/commands`, {
    kind: 'submit_delivery',
    operationId: randomUUID(),
    runId: opened.runId,
    nodeId: objNodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }],
  })).data.fact;

  // Submit whole assignment while still before dueAt
  now = '2026-12-05T12:05:00.000Z';
  await call(sc, 'student', 'POST', `/api/student/assignments/${asg.id}/submit`, { runId: opened.runId });

  // Teacher asserts twice on q_subj (comment update) + overrides q_obj across BOTH legacy 'teacher_manual' AND standard 'auto_response'
  const m1 = (await call(tc, 'teacher', 'POST', `/api/kernel/runs/${opened.runId}/commands`, {
    kind: 'record_verdict',
    action: 'assert',
    operationId: randomUUID(),
    runId: opened.runId,
    target: { scope: 'slot', deliveryId: delSubj.factId, slotId: 'response', unitId: 'auto_response' },
    lane: 'manual',
    expectedRevision: 'append_only',
    outcome: 'correct',
    score: 1,
    rationale: '初评步骤扎实',
  })).data.fact;

  const m2 = (await call(tc, 'teacher', 'POST', `/api/kernel/runs/${opened.runId}/commands`, {
    kind: 'record_verdict',
    action: 'assert',
    operationId: randomUUID(),
    runId: opened.runId,
    target: { scope: 'slot', deliveryId: delSubj.factId, slotId: 'response', unitId: 'auto_response' },
    lane: 'manual',
    expectedRevision: 'append_only',
    outcome: 'correct',
    score: 1,
    rationale: '复核评语：定义域完整',
  })).data.fact;

  const mObjLegacy = (await call(tc, 'teacher', 'POST', `/api/kernel/runs/${opened.runId}/commands`, {
    kind: 'record_verdict',
    action: 'assert',
    operationId: randomUUID(),
    runId: opened.runId,
    target: { scope: 'slot', deliveryId: delObj.factId, slotId: 'response', unitId: 'teacher_manual' },
    lane: 'manual',
    expectedRevision: 'append_only',
    outcome: 'correct',
    score: 1,
    rationale: '历史遗留单元覆写',
  })).data.fact;

  const mObjAuto = (await call(tc, 'teacher', 'POST', `/api/kernel/runs/${opened.runId}/commands`, {
    kind: 'record_verdict',
    action: 'assert',
    operationId: randomUUID(),
    runId: opened.runId,
    target: { scope: 'slot', deliveryId: delObj.factId, slotId: 'response', unitId: 'auto_response' },
    lane: 'manual',
    expectedRevision: 'append_only',
    outcome: 'correct',
    score: 1,
    rationale: '选项印刷容错给分',
  })).data.fact;

  // Verify teacher bootstrap teacherReview groups & stack
  const teacherBoot = (await call(tc, 'teacher', 'GET', `/api/kernel/runs/${opened.runId}/bootstrap`)).data;
  assert.ok(teacherBoot.teacherReview, 'teacher bootstrap must include teacherReview');
  const subjState = teacherBoot.teacherReview[`${delSubj.factId}:response`];
  assert.equal(subjState.defaultUnitId, 'auto_response');
  assert.equal(subjState.outcome, 'correct');
  assert.equal(subjState.rationale, '复核评语：定义域完整');
  assert.equal(subjState.hasAutoVerdict, false);
  assert.deepEqual(subjState.manualTargets, [
    {
      unitId: 'auto_response',
      latestCasRevision: 2,
      activeManualFactIds: [m1.factId, m2.factId],
    },
  ]);

  const objState = teacherBoot.teacherReview[`${delObj.factId}:response`];
  assert.equal(objState.defaultUnitId, 'auto_response');
  assert.equal(objState.hasAutoVerdict, true);
  assert.equal(objState.outcome, 'correct');
  assert.equal(objState.rationale, '选项印刷容错给分');
  assert.deepEqual(objState.manualTargets, [
    {
      unitId: 'teacher_manual',
      latestCasRevision: 1,
      activeManualFactIds: [mObjLegacy.factId],
    },
    {
      unitId: 'auto_response',
      latestCasRevision: 2,
      activeManualFactIds: [mObjAuto.factId],
    },
  ]);

  // BLIND ANTI-LEAK CHECK before dueAt
  const blindStudentBoot = (await call(sc, 'student', 'GET', `/api/kernel/runs/${opened.runId}/bootstrap`)).data;
  assert.equal(blindStudentBoot.initialView.summary, undefined);
  assert.equal(blindStudentBoot.historicalReview, undefined);
  assert.equal(blindStudentBoot.teacherReview, undefined);
  const serializedBlind = JSON.stringify(blindStudentBoot);
  assert.doesNotMatch(serializedBlind, /初评步骤扎实|复核评语|历史遗留单元覆写|选项印刷容错/);
  assert.equal(serializedBlind.includes(m1.factId), false);
  assert.equal(serializedBlind.includes(m2.factId), false);

  // Advance clock past dueAt -> student bootstrap echoes teacherMark + teacherComment
  now = '2026-12-06T10:01:00.000Z';
  const releasedStudentBoot = (await call(sc, 'student', 'GET', `/api/kernel/runs/${opened.runId}/bootstrap`)).data;
  assert.equal(releasedStudentBoot.initialView.summary.numerator, 2);
  assert.deepEqual(releasedStudentBoot.historicalReview[subjNodeId], {
    teacherMark: 'correct',
    teacherComment: '复核评语：定义域完整',
    selfReview: null,
    selfReviewAllowed: false,
  });
  assert.deepEqual(releasedStudentBoot.historicalReview[objNodeId], {
    teacherMark: 'correct',
    teacherComment: '选项印刷容错给分',
    selfReview: null,
    selfReviewAllowed: false,
  });

  // Chained dynamic-CAS revoke across multi-assert stack + multi-target groups
  let cursorCas = subjState.manualTargets[0].latestCasRevision;
  const revokedExpectedRevs = [];
  for (const fid of [...subjState.manualTargets[0].activeManualFactIds].reverse()) {
    revokedExpectedRevs.push(cursorCas);
    const revOut = (await call(tc, 'teacher', 'POST', `/api/kernel/runs/${opened.runId}/commands`, {
      kind: 'record_verdict',
      action: 'revoke',
      operationId: randomUUID(),
      runId: opened.runId,
      revokedFactId: fid,
      expectedRevision: cursorCas,
    })).data;
    cursorCas = revOut.fact.casRevision;
  }
  assert.deepEqual(revokedExpectedRevs, [2, 3], 'expectedRevision must increment dynamically per revoke');

  for (const group of [...objState.manualTargets].reverse()) {
    let groupCursor = group.latestCasRevision;
    for (const fid of [...group.activeManualFactIds].reverse()) {
      const revOut = (await call(tc, 'teacher', 'POST', `/api/kernel/runs/${opened.runId}/commands`, {
        kind: 'record_verdict',
        action: 'revoke',
        operationId: randomUUID(),
        runId: opened.runId,
        revokedFactId: fid,
        expectedRevision: groupCursor,
      })).data;
      groupCursor = revOut.fact.casRevision;
    }
  }

  const pendingAfterRevoke = pendingMarkListDataSchema.parse((await call(tc, 'teacher', 'GET', '/api/teacher/pending-marks')).data).marks;
  assert.equal(pendingAfterRevoke.length, 1);
  assert.equal(pendingAfterRevoke[0].questionId, subjNodeId);

  const studentAfterRevoke = (await call(sc, 'student', 'GET', `/api/kernel/runs/${opened.runId}/bootstrap`)).data;
  assert.equal(studentAfterRevoke.initialView.nodes[objNodeId].feedback.verdictFields.outcome, 'incorrect');
  assert.equal(studentAfterRevoke.historicalReview, undefined, 'ordinary V3 run with zero active manual verdicts omits historicalReview');

  // 2. Personal account: unsubmitted per_question draft & blind after_due must NOT leak teacherReview
  const pReg = await call('', 'teacher', 'POST', '/api/public/personal/register', {
    loginName: 'p_t2_user',
    password: 'Synthetic-Password-123!',
    displayName: '个人学习者乙',
    inviteCode: 'P1T2-INVITE',
  }, 201);
  const pc = pReg.res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const pSid = (await call(pc, 'teacher', 'GET', '/api/teacher/students')).data.students[0].id;
  const pUnit = (await call(pc, 'teacher', 'POST', '/api/teacher/import/commit', {
    markdown: '---\nkind: practice\nunit: p_t2\ntitle: 个人自批闭环\n---\n\n::::question{id=pq1 type=response difficulty=1}\n个人简答题\n::::\n',
  })).data;

  // Per-question draft where node is delivered (so summary !== undefined), but host attempt is NOT submitted yet
  const pAsgDraft = (await call(pc, 'teacher', 'POST', '/api/teacher/assignments', {
    operationId: randomUUID(),
    title: '逐题反馈未交卷草稿',
    unitIds: [pUnit.unitId],
    studentIds: [pSid],
    answerRelease: 'on_submit',
    allowPerQuestionFeedback: true,
  }, 201)).data.assignments[0];
  const pOpenDraft = (await call(pc, 'student', 'POST', `/api/student/assignments/${pAsgDraft.id}/attempt`, {
    workflowVersion: 1,
    feedbackMode: 'per_question',
  })).data;
  const pDraftStuBoot = (await call(pc, 'student', 'GET', `/api/kernel/runs/${pOpenDraft.runId}/bootstrap`)).data;
  await call(pc, 'student', 'POST', `/api/kernel/runs/${pOpenDraft.runId}/commands`, {
    kind: 'submit_delivery',
    operationId: randomUUID(),
    runId: pOpenDraft.runId,
    nodeId: pDraftStuBoot.spec.nodes[0].nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '草稿答案' } }],
  });
  const pDraftManageBoot = (await call(pc, 'teacher', 'GET', `/api/kernel/runs/${pOpenDraft.runId}/bootstrap`)).data;
  assert.equal(pDraftManageBoot.teacherReview, undefined, 'unsubmitted host draft must never expose teacherReview');

  // Submit the personal attempt -> now settled AND released -> teacherReview is exposed!
  await call(pc, 'student', 'POST', `/api/student/assignments/${pAsgDraft.id}/submit`, { runId: pOpenDraft.runId });
  const pSettledManageBoot = (await call(pc, 'teacher', 'GET', `/api/kernel/runs/${pOpenDraft.runId}/bootstrap`)).data;
  assert.ok(pSettledManageBoot.teacherReview, 'settled & released personal run exposes teacherReview');

  // Unreleased after_due personal run -> teacherReview must stay undefined
  const pAsgBlind = (await call(pc, 'teacher', 'POST', '/api/teacher/assignments', {
    operationId: randomUUID(),
    title: '个人未到期盲测',
    unitIds: [pUnit.unitId],
    studentIds: [pSid],
    answerRelease: 'after_due',
    dueAt: '2026-12-10T00:00:00.000Z',
  }, 201)).data.assignments[0];
  const pOpenBlind = (await call(pc, 'student', 'POST', `/api/student/assignments/${pAsgBlind.id}/attempt`, {})).data;
  const pBlindStuBoot = (await call(pc, 'student', 'GET', `/api/kernel/runs/${pOpenBlind.runId}/bootstrap`)).data;
  await call(pc, 'student', 'POST', `/api/kernel/runs/${pOpenBlind.runId}/commands`, {
    kind: 'submit_delivery',
    operationId: randomUUID(),
    runId: pOpenBlind.runId,
    nodeId: pBlindStuBoot.spec.nodes[0].nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '盲测答案' } }],
  });
  await call(pc, 'student', 'POST', `/api/student/assignments/${pAsgBlind.id}/submit`, { runId: pOpenBlind.runId });
  const pBlindManageBoot = (await call(pc, 'teacher', 'GET', `/api/kernel/runs/${pOpenBlind.runId}/bootstrap`)).data;
  assert.equal(pBlindManageBoot.teacherReview, undefined, 'unreleased personal blind run must never expose teacherReview');
});
