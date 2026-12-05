import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loopback, practice, upload } from './fixtures/pr229-b-loopback.mjs';

const orderingSource = readFileSync('samples/qm/valid-05-固定项排序.md', 'utf8').split('::::question{id=px-2')[0];
const order = { kind: 'ordering', sequence: ['it-2', 'it-4'] };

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

async function drive(actor, data) {
  const run = '/api/kernel/runs/' + data.runId;
  if (data.submitOne) {
    const initial = await actor.data(run + '/bootstrap');
    const node = initial.spec.nodes.find(entry => entry.nodeId === data.nodeId);
    const slotId = node.slots[0].slotId;
    const value = data.submitOne === 'order' ? JSON.stringify(order) : 'B';
    await actor.data(run + '/commands', 'POST', {
      kind: 'submit_delivery', operationId: randomUUID(), runId: data.runId, nodeId: data.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId, payload: { kind: 'scalar', value } }],
    });
    if (data.path.startsWith('/s/attempts/')) {
      const submitted = await actor.data('/api/student/wrong-practice/' + data.runId + '/submit', 'POST', {});
      if ('expectScoreAuto' in data) assert.equal(submitted.scoreAuto, data.expectScoreAuto);
      return;
    }
    const hostSubmit = '/api/student' + data.path.slice(2) + '/submit';
    await actor.data(hostSubmit, 'POST', { runId: data.runId });
    return;
  }
  if (data.teacherGrade) {
    const view = await actor.data(run + '/view');
    const nodeView = view.nodes[data.nodeId];
    const delivery = nodeView.attempts.at(-1).deliveries.at(-1);
    const slotId = delivery.entries[0].slotId;
    const target = nodeView.feedback?.unitVerdicts?.[0]?.target
      ?? { scope: 'slot', deliveryId: delivery.factId, slotId, unitId: 'teacher_manual' };
    await actor.data(run + '/commands', 'POST', {
      kind: 'record_verdict', action: 'assert', operationId: randomUUID(), runId: data.runId,
      target, lane: 'manual', expectedRevision: 'append_only',
      outcome: data.outcome, score: data.outcome === 'correct' ? 1 : 0,
    });
    return;
  }
  if (data.selfGrade) {
    const view = await actor.data(run + '/view');
    const delivery = view.nodes[data.nodeId].attempts.at(-1).deliveries.at(-1);
    const slotId = delivery.entries[0].slotId;
    await actor.data(run + '/commands', 'POST', {
      kind: 'record_verdict', action: 'assert', operationId: randomUUID(), runId: data.runId,
      target: { scope: 'slot', deliveryId: delivery.factId, slotId, unitId: 'auto_' + slotId },
      lane: 'self', expectedRevision: 0, outcome: data.outcome,
    });
    return;
  }
  if (data.readCourseMark) {
    const refreshed = await boot(actor, data.runId);
    assert.equal(refreshed.orderingReferences, undefined);
    const view = await actor.data(run + '/view');
    assert.equal(view.nodes[data.nodeId].feedback?.verdictFields?.outcome, 'incorrect');
    return;
  }
  if (data.readSelfGrade) {
    const refreshed = await boot(actor, data.runId);
    assert.equal(refreshed.historicalReview?.[data.nodeId]?.selfReview?.verdict, 'wrong');
  }
}

async function assign(admin, student, unitId) {
  const { assignments: [assignment] } = await admin.data('/api/teacher/assignments', 'POST', {
    operationId: randomUUID(), unitIds: [unitId], studentIds: [student.id], unitGrouping: 'merged',
    allowPerQuestionFeedback: true, allowRedo: true, answerRelease: 'on_submit',
  });
  return { ...await student.data('/api/student/assignments/' + assignment.id + '/attempt', 'POST', {}), assignmentId: assignment.id };
}

test('stage #218 course freezes a completable ordering policy and accepts a teacher mark after submission', async t => {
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
  await settings(admin, false);
  const { runId } = await student.data(courseApi + '/attempt', 'POST', {});
  await settings(admin, true);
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
  assert.deepEqual(marked.nodes[nodeId].feedback?.assets?.answer, {
    kind: 'ordering',
    sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'],
  });
  await drive(student, { ...args, readCourseMark: true });
  await settings(admin, true);
  const redo = await student.data(courseApi + '/redo', 'POST', { runId });
  await settings(admin, false);
  assert.notEqual(redo.runId, runId);
  assert.equal(redo.attemptNo, 2);
  assert.equal((await paper(admin, runId)).questions[0].finalCorrect, false);
  const redoBoot = await boot(student, redo.runId);
  assert.equal(redoBoot.publicItems.find(i => i.itemId === itemRef.itemId).publicPayload.gradingPolicy, 'reference_self');
  const redoArgs = { runId: redo.runId, nodeId, path: '/s' + suffix };
  await drive(student, { ...redoArgs, submitOne: 'order' });
  const redoReleased = await boot(student, redo.runId);
  assert.deepEqual(redoReleased.orderingReferences?.[nodeId], {
    kind: 'ordering',
    sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'],
  });
  assert.equal(redoReleased.historicalReview?.[nodeId]?.selfReviewAllowed, true);
  const redoPending = await record(student, redo.runId);
  assert.deepEqual([redoPending.resultCounts.pendingCount, redoPending.resultCounts.pendingSelfReviewCount, redoPending.score], [0, 1, null]);
  await drive(student, { ...redoArgs, selfGrade: true, outcome: 'incorrect' });
  await app.restart();
  assert.equal((await paper(admin, redo.runId)).questions[0].selfReview?.verdict, 'wrong');
  await drive(student, { ...redoArgs, readSelfGrade: true });
});

for (const [kind, enabled] of [['order', false], ['order', true], ['choice', true]]) {
  test('stage #218 wrong practice automatic score ' + kind + ' self-review ' + enabled, async t => {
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
  });
}
