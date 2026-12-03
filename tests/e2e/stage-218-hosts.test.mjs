import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loopback, practice, upload } from './fixtures/pr229-b-loopback.mjs';

const chromium = process.env.OWNCLASS_PR229_CHROMIUM;
const python = process.platform === 'win32' ? 'py.exe' : 'python3';
const browser = fileURLToPath(new URL('./stage-218-ordering.py', import.meta.url));
const orderingSource = readFileSync('samples/qm/valid-05-固定项排序.md', 'utf8').split('::::question{id=px-2')[0];
const order = { kind: 'ordering', sequence: ['it-2', 'it-4'] };

async function drive(actor, data) {
  const origin = new URL((await actor.raw('/api/kernel/runs/' + data.runId + '/view')).url).origin;
  console.log(execFileSync(python, [browser], {
    input: JSON.stringify({ ...data, chromium, origin, cookie: actor.cookie }),
    encoding: 'utf8', timeout: 45000, env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  }).trim());
}

async function paper(admin, runId) {
  const { attempts } = await admin.data('/api/teacher/attempts');
  const { attemptId } = attempts.find(a => a.runId === runId);
  return { attemptId, ...await admin.data('/api/teacher/attempts/' + attemptId) };
}

async function record(student, runId) {
  const { records } = await student.data('/api/student/records');
  return records.find(r => r.runId === runId);
}

const boot = (student, runId) => student.data('/api/kernel/runs/' + runId + '/bootstrap');
const settings = (admin, enabled) => admin.data('/api/teacher/settings/practice-feedback', 'PUT', { studentSelfReviewEnabled: enabled });

async function assign(admin, student, unitId) {
  const { assignments: [assignment] } = await admin.data('/api/teacher/assignments', 'POST', {
    operationId: randomUUID(), unitIds: [unitId], studentIds: [student.id], unitGrouping: 'merged',
    allowPerQuestionFeedback: true, allowRedo: true, answerRelease: 'on_submit',
  });
  return { ...await student.data('/api/student/assignments/' + assignment.id + '/attempt', 'POST', {}), assignmentId: assignment.id };
}

test('stage #218 course freezes a completable ordering policy and accepts a teacher mark after submission', { skip: !chromium }, async t => {
  const app = await loopback(t);
  const { admin } = app;
  const student = await app.student(admin);
  const { unitId } = await upload(admin, orderingSource);
  const course = await admin.data('/api/teacher/courses', 'POST', { name: '合成排序讲练' });
  const route = '/api/teacher/courses/' + course.id;
  await admin.data(route + '/members', 'POST', { studentIds: [student.id] });
  await admin.data(route + '/items', 'POST', { items: [{ kind: 'unit', refId: unitId }], visible: true });
  const suffix = '/courses/' + course.id + '/units/' + unitId;
  const courseApi = '/api/student' + suffix;
  await settings(admin, true);
  const { runId } = await student.data(courseApi + '/attempt', 'POST', {});
  await settings(admin, false);
  await app.restart();
  const initial = await boot(student, runId);
  const { nodeId, slots: [{ itemRef }] } = initial.spec.nodes[0];
  assert.equal(initial.publicItems.find(i => i.itemId === itemRef.itemId).publicPayload.gradingPolicy, 'manual_only');
  assert.equal(initial.orderingReferences, undefined);
  const args = { runId, nodeId, path: '/s' + suffix };
  await drive(student, { ...args, submitOne: 'order' });
  const draft = await boot(student, runId);
  assert.equal(draft.orderingReferences, undefined);
  const result = await paper(admin, runId);
  assert.deepEqual([result.pendingCount, result.selfReviewPendingCount], [1, 0]);
  assert.equal(result.questions[0].gradingPolicy, 'manual_only');
  assert.deepEqual(result.questions[0].answer, order);
  assert.equal(result.questions[0].finalCorrect, null);
  const pending = await record(student, runId);
  assert.deepEqual([pending.resultCounts.pendingCount, pending.resultCounts.pendingSelfReviewCount, pending.score], [1, 0, null]);
  assert.equal((await student.data('/api/kernel/runs/' + runId + '/view')).nodes[nodeId].feedback?.assets?.answer, undefined);
  await drive(admin, { ...args, teacherGrade: true, attemptId: result.attemptId, outcome: 'incorrect' });
  await app.restart();
  const teacher = await paper(admin, runId);
  assert.deepEqual([teacher.questions[0].finalCorrect, teacher.pendingCount, teacher.selfReviewPendingCount], [false, 0, 0]);
  const graded = await record(student, runId);
  assert.deepEqual([graded.status, graded.score, graded.submittedAt], ['graded', 0, pending.submittedAt]);
  const marked = await student.data('/api/kernel/runs/' + runId + '/view');
  assert.equal(marked.nodes[nodeId].feedback?.verdictFields?.outcome, 'incorrect');
  assert.equal(marked.nodes[nodeId].feedback?.assets?.answer, undefined);
  await drive(student, { ...args, readCourseMark: true });
  await settings(admin, true);
  const redo = await student.data(courseApi + '/redo', 'POST', { runId });
  assert.notEqual(redo.runId, runId);
  assert.equal(redo.attemptNo, 2);
  assert.equal((await paper(admin, runId)).questions[0].finalCorrect, false);
  console.log('Course: teacher-only pending, graded after submit, both readbacks after restart, redo is a separate round.');
});

for (const [kind, enabled] of [['order', false], ['order', true], ['choice', true]]) {
  test('stage #218 wrong practice automatic score ' + kind + ' self-review ' + enabled, { skip: !chromium }, async t => {
    const app = await loopback(t);
    const { admin } = app;
    const student = await app.student(admin);
    const { unitId } = await upload(admin, kind === 'order' ? orderingSource : practice('合成重练单选', '自动判分题'));
    await settings(admin, false);
    const seed = await assign(admin, student, unitId);
    const initial = await boot(student, seed.runId);
    await drive(student, { runId: seed.runId, nodeId: initial.spec.nodes[0].nodeId, path: '/s/assignments/' + seed.assignmentId, submitOne: kind });
    if (kind === 'order') {
      const original = await paper(admin, seed.runId);
      await drive(admin, { runId: seed.runId, nodeId: initial.spec.nodes[0].nodeId, teacherGrade: true,
        attemptId: original.attemptId, outcome: 'incorrect' });
    }
    const { questions: [wrong] } = await student.data('/api/student/wrong-questions');
    assert.ok(wrong);
    await settings(admin, enabled);
    const replay = await student.data('/api/student/wrong-practice', 'POST', { questionIds: [wrong.questionId], operationId: randomUUID() });
    await settings(admin, !enabled);
    const { spec: { nodes: [{ nodeId }] } } = await boot(student, replay.runId);
    const args = { runId: replay.runId, nodeId, path: '/s/attempts/' + replay.attemptId };
    const detail = () => student.data('/api/student/wrong-practice/' + replay.runId);
    const expected = kind === 'choice' ? 0 : null;
    await drive(student, { ...args, submitOne: kind, expectScoreAuto: expected });
    const submitted = await detail();
    assert.deepEqual([submitted.scoreAuto, submitted.status], [expected, kind === 'choice' ? 'graded' : 'submitted']);
    const view = await student.data('/api/kernel/runs/' + replay.runId + '/view');
    assert.ok(view.summary);
    const row = (await paper(admin, replay.runId)).questions[0];
    assert.equal(row.autoCorrect, kind === 'choice' ? false : null);
    if (kind === 'order' && enabled) {
      await drive(student, { ...args, selfGrade: true, outcome: 'incorrect' });
    }
    await app.restart();
    const persisted = await detail();
    assert.deepEqual([persisted.scoreAuto, persisted.status], [expected, kind === 'choice' ? 'graded' : 'submitted']);
    const reread = (await paper(admin, replay.runId)).questions[0];
    assert.deepEqual([reread.autoCorrect, reread.finalCorrect, reread.selfReview?.verdict ?? null],
      kind === 'choice' ? [false, false, null] : [null, null, enabled ? 'wrong' : null]);
    if (kind === 'order' && enabled) await drive(student, { ...args, readSelfGrade: true });
    console.log('Wrong practice:', kind, 'automatic score', expected, 'self review', reread.selfReview?.verdict ?? null);
  });
}
