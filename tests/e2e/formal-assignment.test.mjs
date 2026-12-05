import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { studentRecordsDataSchema, wrongQuestionsDataSchema, studentNotebookDataSchema, assignmentDetailDataSchema } from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const markdown = (title, answer) => `---\nkind: practice\nunit: ${title}\n---\n\n::::question{id=q1 type=choice difficulty=1}\n${title}\n- [${answer === 1 ? 'x' : ' '}] 1\n- [${answer === 2 ? 'x' : ' '}] 2\n::::\n`;
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'formal-assignment-'));
  let time = '2026-11-27T12:00:00.000Z';
  const options = { databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups'), clock: { nowIso: () => time, monotonicMs: () => Date.parse(time) } };
  let server = createOwnClassV3Server(options);
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function raw(cookie, url, data, method) {
    return server.app.request('http://localhost' + url, { headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-portal': cookie.includes('student') ? 'student' : 'teacher' }, ...(data === undefined ? {} : { method: method ?? 'POST', body: JSON.stringify(data) }) });
  }
  async function req(cookie, url, data, status = 200, method) {
    const res = await raw(cookie, url, data, method); const body = await res.json();
    assert.equal(res.status, status, url + ': ' + JSON.stringify(body));
    return body.data ?? body.value;
  }
  const register = await raw('', '/api/public/teacher/setup', { loginName: 'formal_teacher', password: 'Synthetic-only-123!' });
  assert.equal(register.status, 201); const tc = register.headers.get('set-cookie').split(';')[0];
  const students = [];
  for (const displayName of ['Selected', 'Not selected']) {
    const student = await req(tc, '/api/teacher/students', { displayName }, 201);
    const login = await raw('', '/api/public/s/' + encodeURIComponent(student.linkToken));
    students.push({ id: student.student.id, cookie: login.headers.get('set-cookie').split(';')[0] });
  }
  const units = [];
  for (const [name, answer] of [['First', 1], ['Second', 2]]) units.push(await req(tc, '/api/teacher/import/commit', { markdown: markdown(name, answer) }));
  const input = { operationId: randomUUID(), unitIds: units.map(x => x.unitId), studentIds: [students[0].id], unitGrouping: 'merged', allowPerQuestionFeedback: false, allowRedo: false };
  const create = async (extra = {}) => (await req(tc, '/api/teacher/assignments', { ...input, ...extra }, 201)).assignments;
  const open = (id, extra = {}) => req(students[0].cookie, `/api/student/assignments/${id}/attempt`, extra);
  const boot = run => req(students[0].cookie, `/api/kernel/runs/${run}/bootstrap`);
  async function answer(run, index, value) {
    const b = await boot(run); const node = b.spec.nodes[index];
    return req(students[0].cookie, `/api/kernel/runs/${run}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: run, nodeId: node.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value } }] });
  }
  return { raw, req, tc, students, units, input, create, open, boot, answer, snapshot: () => server.handle.app.kernel.engine.exportPersistenceSnapshot(), tick: value => { time = value; }, restart: () => { server.close(); server = createOwnClassV3Server(options); } };
}

test('formal publish keeps ordered units with colliding question ids and distinct answers', async t => {
  const f = await fixture(t); const [a] = await f.create();
  assert.deepEqual(a.units.map(x => x.unitId), f.input.unitIds); assert.equal(a.totalQuestionCount, 2);
  const { runId } = await f.open(a.id); const b = await f.boot(runId);
  assert.equal(b.spec.nodes.length, 2); assert.equal(new Set(b.spec.nodes.map(x => x.nodeId)).size, 2);
  const stems = b.spec.nodes.map(n => b.publicItems.find(i => i.itemId === n.slots[0].itemRef.itemId).publicPayload.stemMd);
  assert.match(stems[0], /First/); assert.match(stems[1], /Second/);
  await f.answer(runId, 0, 'A'); await f.answer(runId, 1, 'B');
  const before = await f.boot(runId); assert.equal(before.initialView.summary, undefined);
  const finished = await f.req(f.students[0].cookie, `/api/student/assignments/${a.id}/submit`, { runId });
  assert.equal(finished.view.summary.numerator, 2); assert.equal(finished.view.summary.denominator, 2);
});

test('separate batch is idempotent, rejects operation reuse, and rejects invalid roster atomically', async t => {
  const f = await fixture(t); const [a, b] = await f.create({ unitGrouping: 'separate' });
  assert.equal(a.units.length, 1); assert.equal(b.units.length, 1);
  assert.deepEqual((await f.create({ unitGrouping: 'separate' })).map(x => x.id), [a.id, b.id]);
  await f.req(f.tc, '/api/teacher/assignments', { ...f.input, title: 'Changed' }, 409);
  await f.req(f.tc, '/api/teacher/assignments', { ...f.input, operationId: randomUUID(), studentIds: [f.students[0].id, randomUUID()] }, 404);
  assert.equal((await f.req(f.tc, '/api/teacher/assignments')).assignments.length, 2);
});

test('assignment permissions apply to direct kernel starts and removed learners', async t => {
  const f = await fixture(t); const [a] = await f.create(); const { runId } = await f.open(a.id); const b = await f.boot(runId);
  for (const student of f.students) {
    await f.req(student.cookie, '/api/kernel/runs', { operationId: randomUUID(), spec: { kind: 'registered', specId: b.spec.specId, specVersion: b.spec.version } }, 403);
  }
  const confirmRes = await f.raw(f.tc, `/api/teacher/assignments/${a.id}`, { removeStudentIds: [f.students[0].id] }, 'PATCH');
  assert.equal(confirmRes.status, 409);
  const confirmBody = await confirmRes.json();
  assert.equal(confirmBody.error, 'CONFIRM_REQUIRED');
  assert.deepEqual(confirmBody._students, [{ studentId: f.students[0].id, displayName: 'Selected' }]);
  await f.req(f.tc, `/api/teacher/assignments/${a.id}`, { removeStudentIds: [f.students[0].id], confirmStarted: true }, 200, 'PATCH');
  await f.req(f.students[0].cookie, `/api/kernel/runs/${runId}/bootstrap`, undefined, 403);
  await f.req(f.students[0].cookie, `/api/kernel/runs/${runId}/view`, undefined, 403);
});

test('assignment start applies the selected Kernel hard deadline', async t => {
  const f = await fixture(t); const [a] = await f.create();
  const opened = await f.open(a.id, { timeLimitMinutes: 1 });
  assert.equal(opened.view.effectiveDeadline, '2026-11-27T12:01:00.000Z');
  assert.equal(opened.view.deadlinePassed, false);

  const resumed = await f.open(a.id, { timeLimitMinutes: 10 });
  assert.equal(resumed.runId, opened.runId);
  assert.equal(resumed.view.effectiveDeadline, '2026-11-27T12:01:00.000Z', 'an active draft keeps its original deadline');
  f.restart();
  assert.equal((await f.boot(opened.runId)).initialView.effectiveDeadline, '2026-11-27T12:01:00.000Z');

  f.tick('2026-11-27T12:01:00.000Z');
  const grace = (await f.boot(opened.runId)).initialView;
  assert.equal(grace.deadlinePassed, true);
  assert.equal(grace.nodes[Object.keys(grace.nodes)[0]].allowedCommands.includes('submit_delivery'), true, 'the Kernel grace window accepts pending synchronization');

  f.tick('2026-11-27T12:11:00.000Z');
  const locked = (await f.boot(opened.runId)).initialView;
  assert.equal(locked.runCompleted, true);
  assert.equal(Object.values(locked.nodes).some(node => node.allowedCommands.includes('submit_delivery')), false);
});

test('timed assignment redo starts a distinct deadline from the new run', async t => {
  const f = await fixture(t); const [a] = await f.create({ allowRedo: true });
  const first = await f.open(a.id, { timeLimitMinutes: 1 });
  await f.answer(first.runId, 0, 'A'); await f.answer(first.runId, 1, 'B');
  await f.req(f.students[0].cookie, `/api/student/assignments/${a.id}/submit`, { runId: first.runId });

  f.tick('2026-11-27T12:05:00.000Z');
  const next = await f.open(a.id, { redo: true, timeLimitMinutes: 2 });
  assert.notEqual(next.runId, first.runId);
  assert.equal(next.view.effectiveDeadline, '2026-11-27T12:07:00.000Z');
  assert.equal((await f.boot(first.runId)).initialView.effectiveDeadline, '2026-11-27T12:01:00.000Z');
});

test('after-due feedback stays blind until both explicit submission and the server deadline', async t => {
  const f = await fixture(t); const [a] = await f.create({ answerRelease: 'after_due', dueAt: '2026-11-27T13:00:00.000Z' });
  const { runId } = await f.open(a.id); await f.answer(runId, 0, 'A'); await f.answer(runId, 1, 'B');
  await f.req(f.students[0].cookie, `/api/student/assignments/${a.id}/submit`, { runId });
  assert.equal((await f.boot(runId)).initialView.summary, undefined);
  f.restart(); assert.equal((await f.boot(runId)).initialView.summary, undefined);
  f.tick('2026-11-27T13:00:01.000Z'); assert.equal((await f.boot(runId)).initialView.summary.numerator, 2);
});

test('explicit whole-paper redo preserves history, respects teacher policy, and resumes drafts', async t => {
  const f = await fixture(t); const [a] = await f.create(); const first = await f.open(a.id);
  assert.equal((await f.open(a.id, { redo: true })).runId, first.runId);
  await f.answer(first.runId, 0, 'A'); await f.answer(first.runId, 1, 'B');
  await f.req(f.students[0].cookie, `/api/student/assignments/${a.id}/submit`, { runId: first.runId });
  assert.equal((await f.open(a.id)).runId, first.runId);
  await f.req(f.students[0].cookie, `/api/student/assignments/${a.id}/attempt`, { redo: true }, 409);
  await f.req(f.tc, `/api/teacher/assignments/${a.id}`, { allowRedo: true }, 200, 'PATCH');
  const next = await f.open(a.id, { redo: true }); assert.notEqual(next.runId, first.runId); assert.equal(next.attemptNo, 2);
  assert.equal((await f.boot(first.runId)).initialView.summary.numerator, 2);
  await f.req(f.tc, `/api/teacher/assignments/${a.id}`, { allowRedo: false }, 200, 'PATCH');
  assert.equal((await f.open(a.id, { redo: true })).runId, next.runId);
  f.restart(); assert.equal((await f.open(a.id)).runId, next.runId);
});

test('student records and wrong book use released projections, not hidden verdict facts', async t => {
  const f = await fixture(t); const [a] = await f.create({ answerRelease: 'after_due', dueAt: '2026-11-27T13:00:00.000Z' });
  const { runId } = await f.open(a.id); const b = await f.boot(runId);
  await f.answer(runId, 0, 'B'); await f.answer(runId, 1, 'B');
  const records = async () => studentRecordsDataSchema.parse(await f.req(f.students[0].cookie, '/api/student/records')).records;
  const wrong = async () => wrongQuestionsDataSchema.parse(await f.req(f.students[0].cookie, '/api/student/wrong-questions')).questions;
  const notebook = async (id) => studentNotebookDataSchema.parse(await f.req(f.students[0].cookie, '/api/student/notebook/questions/' + id)).rounds;
  const [draft] = await records();
  assert.equal(draft.status, 'draft'); assert.equal(draft.submittedAt, null); assert.equal(draft.score, null); assert.equal(draft.resultCounts, null);
  assert.equal(draft.sourceType, 'assignment'); assert.equal(draft.assignmentId, a.id); assert.equal(draft.assignmentTitle, a.title);
  assert.deepEqual(await wrong(), []); assert.deepEqual(await notebook(b.spec.nodes[0].nodeId), []);
  await f.req(f.students[0].cookie, `/api/student/assignments/${a.id}/submit`, { runId });
  const [hidden] = await records();
  assert.equal(hidden.answersReleased, false); assert.equal(hidden.score, null); assert.equal(hidden.pendingCount, null); assert.equal(hidden.resultCounts, null);
  assert.deepEqual(await wrong(), []);
  assert.deepEqual(await notebook('not-in-this-run'), [], 'notebook must filter the requested question');
  const beforeRelease = await notebook(b.spec.nodes[0].nodeId); assert.equal(beforeRelease.length, 1); assert.equal(beforeRelease[0].release, null);
  f.restart(); f.tick('2026-11-27T13:00:01.000Z');
  const [released] = await records();
  assert.equal(released.answersReleased, true); assert.equal(released.score, 50); assert.equal(released.resultCounts.correctCount, 1);
  const questions = await wrong(); assert.equal(questions.length, 1); assert.match(questions[0].questionId, /^source_[a-f0-9]{64}$/); assert.match(questions[0].stemMd, /First/); assert.equal(questions[0].wrongCount, 1);
  assert.deepEqual(await notebook(questions[0].questionId), await notebook(b.spec.nodes[0].nodeId), 'stable source key and old node URL resolve the same authorized history');
  assert.equal((await notebook(b.spec.nodes[0].nodeId))[0].question.stemMd.includes('First'), true);
});

test('removed drafts cannot read records or artifacts, while submitted history remains readable', async t => {
  const f = await fixture(t); const [a] = await f.create(); const { runId } = await f.open(a.id); const b = await f.boot(runId);
  await f.req(f.tc, `/api/teacher/assignments/${a.id}`, { removeStudentIds: [f.students[0].id], confirmStarted: true }, 200, 'PATCH');
  assert.equal((await f.req(f.students[0].cookie, '/api/student/records')).records.length, 0);
  await f.req(f.students[0].cookie, `/api/kernel/artifacts/ownclass.annotation/by-node/latest?runId=${runId}&nodeId=${b.spec.nodes[0].nodeId}`, undefined, 403);
  await f.req(f.students[0].cookie, '/api/kernel/artifacts/freeze', { driverKey: 'ownclass.annotation@1.0.0', runId, nodeId: b.spec.nodes[0].nodeId, rawContent: {} }, 403);
  await f.req(f.tc, `/api/teacher/assignments/${a.id}`, { addStudentIds: [f.students[0].id] }, 200, 'PATCH');
  await f.answer(runId, 0, 'B'); await f.answer(runId, 1, 'B');
  await f.req(f.students[0].cookie, `/api/student/assignments/${a.id}/submit`, { runId });
  await f.req(f.tc, `/api/teacher/assignments/${a.id}`, { removeStudentIds: [f.students[0].id], confirmStarted: true }, 200, 'PATCH');
  const records = (await f.req(f.students[0].cookie, '/api/student/records')).records;
  assert.equal(records.length, 1); assert.equal(records[0].submittedAt, '2026-11-27T12:00:00.000Z');
  assert.equal((await f.boot(runId)).initialView.summary.numerator, 1);
});

test('assignment roster preserves the native run navigation key through contract validation', async t => {
  const f = await fixture(t); const [a] = await f.create(); const { runId } = await f.open(a.id);
  const detail = assignmentDetailDataSchema.parse(await f.req(f.tc, `/api/teacher/assignments/${a.id}`));
  assert.equal(detail.roster[0].runId, runId);
});

test('feedback policy changes never claim to hide already-open instant-feedback runs', async t => {
  const f = await fixture(t); const [a] = await f.create({ allowPerQuestionFeedback: true });
  const { runId } = await f.open(a.id, { workflowVersion: 1, feedbackMode: 'per_question' });
  await f.answer(runId, 0, 'B');
  await f.req(f.tc, `/api/teacher/assignments/${a.id}`, { answerRelease: 'after_due', dueAt: '2026-11-27T13:00:00.000Z', allowPerQuestionFeedback: false }, 409, 'PATCH');
  const current = await f.req(f.tc, `/api/teacher/assignments/${a.id}`);
  assert.equal(current.answerRelease, 'on_submit'); assert.equal(current.allowPerQuestionFeedback, true);
  await f.req(f.tc, `/api/teacher/assignments/${a.id}`, { allowRedo: true, title: 'New title' }, 200, 'PATCH');
});

test('malformed kernel commands are rejected before execution without changing progress', async t => {
  const f = await fixture(t); const [a] = await f.create(); const { runId } = await f.open(a.id); const b = await f.boot(runId);
  for (const command of [
    { kind: 'submit_delivery', entries: [] },
    { kind: 'submit_delivery', nodeId: b.spec.nodes[0].nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: 'response', value: 'A' }] },
    { kind: 'record_verdict', action: 'assert', outcome: 'correct' },
    { kind: 'finish_run' },
  ]) {
    await f.req(f.students[0].cookie, `/api/kernel/runs/${runId}/commands`, { ...command, operationId: randomUUID(), runId }, 400);
  }
  assert.equal((await f.boot(runId)).initialView.progress.submittedNodes, 0);
});

test('unrecognized run specification kinds cannot bypass ad-hoc authoring authorization', async t => {
  const f = await fixture(t); const [a] = await f.create(); const { runId } = await f.open(a.id); const b = await f.boot(runId);
  const original = f.snapshot().compiledSpecs.find(spec => spec.specId === b.spec.specId);
  const document = { ...original, specId: 'unauthorized_copy', ephemeral: true, lockedPolicyKeys: [], defaultPolicies: { ...original.defaultPolicies, feedback: { ...original.defaultPolicies.feedback, mode: 'immediate_full' } } };
  await f.req(f.students[0].cookie, '/api/kernel/runs', { operationId: randomUUID(), spec: { kind: 'unknown', document } }, 400);
  await f.req(f.students[0].cookie, '/api/kernel/runs', { operationId: randomUUID(), spec: { kind: 'ad_hoc', document } }, 403);
  for (const spec of [{}, { kind: 'registered' }, { kind: 'registered', specId: 'bad/id', specVersion: '1.0.0' }]) {
    await f.req(f.students[0].cookie, '/api/kernel/runs', { operationId: randomUUID(), spec }, 400);
  }
  for (const policyOverrides of [{ retry: {} }, { feedback: { mode: 'immediate_full' } }, { rollup: { lanePrecedence: null } }]) {
    await f.req(f.students[0].cookie, '/api/kernel/runs', { operationId: randomUUID(), spec: { kind: 'registered', specId: f.units[0].specId, specVersion: '1.0.0' }, policyOverrides }, 400);
  }
  assert.equal((await f.req(f.students[0].cookie, '/api/student/records')).records.length, 1, 'invalid inputs must create no extra runs');
});

test('malformed telemetry is rejected atomically before persistence', async t => {
  const f = await fixture(t); const [a] = await f.create(); const { runId } = await f.open(a.id); const b = await f.boot(runId);
  const valid = { runId, nodeId: b.spec.nodes[0].nodeId, eventType: 'focus', clientAt: '2026-11-27T12:00:00.000Z', payload: { activeMs: 10 } };
  const before = f.snapshot().telemetryEvents;
  for (const invalid of [{}, { ...valid, runId: 'bad/id' }, { ...valid, eventType: '' }, { ...valid, clientAt: 'yesterday' }, { ...valid, payload: null }]) {
    await f.req(f.students[0].cookie, '/api/kernel/telemetry', { events: [valid, invalid] }, 400);
    assert.deepEqual(f.snapshot().telemetryEvents, before);
  }
  assert.equal((await f.req(f.students[0].cookie, '/api/kernel/telemetry', { events: [valid] })).acceptedCount, 1);
  assert.equal(f.snapshot().telemetryEvents.length, before.length + 1);
});

test('telemetry cannot write to another learner or revoked draft and validates node membership', async t => {
  const f = await fixture(t); const [a] = await f.create(); const { runId } = await f.open(a.id); const b = await f.boot(runId);
  const valid = { runId, nodeId: b.spec.nodes[0].nodeId, eventType: 'focus', clientAt: '2026-11-27T12:00:00.000Z', payload: {} };
  const before = f.snapshot().telemetryEvents;
  await f.req(f.students[1].cookie, '/api/kernel/telemetry', { events: [valid] }, 403);
  await f.req(f.students[0].cookie, '/api/kernel/telemetry', { events: [valid, { ...valid, nodeId: 'nonexistent_node' }] }, 400);
  await f.req(f.tc, `/api/teacher/assignments/${a.id}`, { removeStudentIds: [f.students[0].id], confirmStarted: true }, 200, 'PATCH');
  await f.req(f.students[0].cookie, '/api/kernel/telemetry', { events: [valid] }, 403);
  assert.deepEqual(f.snapshot().telemetryEvents, before);
});

test('student feedback choice requires explicit teacher permission', async t => {
  const f = await fixture(t); const [restricted] = await f.create();
  await f.req(f.students[0].cookie, `/api/student/assignments/${restricted.id}/attempt`, { workflowVersion: 1, feedbackMode: 'per_question' }, 409);
  const [allowed] = await f.create({ operationId: randomUUID(), allowPerQuestionFeedback: true });
  const { runId } = await f.open(allowed.id, { workflowVersion: 1, feedbackMode: 'per_question' });
  await f.answer(runId, 0, 'A'); const bootstrap = await f.boot(runId);
  assert.equal(bootstrap.initialView.nodes[bootstrap.spec.nodes[0].nodeId].feedback.verdictFields.outcome, 'correct');
  assert.equal((await f.req(f.students[0].cookie, '/api/student/assignments')).assignments.find(x => x.id === allowed.id).status, 'in_progress');
});
