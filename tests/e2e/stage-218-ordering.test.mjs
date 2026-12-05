import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { loopback, upload } from './fixtures/pr229-b-loopback.mjs';

async function submitNodeScalar(student, runId, nodeId, slotId, value) {
  await student.data('/api/kernel/runs/' + runId + '/commands', 'POST', {
    kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId, payload: { kind: 'scalar', value } }],
  });
}

for (const enabled of [true, false]) {
  test('stage #218 ordering freezes self-review ' + (enabled ? 'on' : 'off'), async (t) => {
    const app = await loopback(t);
    const { unitId } = await upload(app.admin, readFileSync('samples/qm/valid-05-固定项排序.md', 'utf8'));
    const cases = [
      { question: 0, sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'], outcome: 'correct' },
      { question: 1, sequence: ['it-3', 'it-2', 'it-1', 'it-5'], outcome: 'incorrect' },
      { question: 0, sequence: ['it-2', 'it-4'], outcome: 'incorrect' },
    ];
    for (const [index, c] of cases.entries()) {
      const student = await app.student(app.admin);
      const delayed = enabled && index === 2;
      const { assignments: [assignment] } = await app.admin.data('/api/teacher/assignments', 'POST', {
        operationId: randomUUID(), unitIds: [unitId], studentIds: [student.id],
        unitGrouping: 'merged', allowPerQuestionFeedback: !delayed, allowRedo: true,
        answerRelease: delayed ? 'after_due' : 'on_submit',
        ...(delayed ? { dueAt: new Date(Date.now() + 120_000).toISOString() } : {}),
      });
      const settings = '/api/teacher/settings/practice-feedback';
      await app.admin.data(settings, 'PUT', { studentSelfReviewEnabled: enabled });
      const { runId } = await student.data('/api/student/assignments/' + assignment.id + '/attempt', 'POST', {});
      await app.admin.data(settings, 'PUT', { studentSelfReviewEnabled: !enabled });
      if (index === 0) await app.restart();
      const run = '/api/kernel/runs/' + runId;
      const boot = await student.data(run + '/bootstrap');
      const { nodeId, slots: [{ slotId }] } = boot.spec.nodes[c.question];
      const item = boot.publicItems.find((entry) => entry.itemId === boot.spec.nodes[c.question].slots[0].itemRef.itemId);
      assert.ok(item);
      assert.equal(item.publicPayload.orderingItems.length, c.question === 0 ? 6 : 5);
      assert.equal(item.publicPayload.sortableCount, c.question === 0 ? 4 : 3);
      assert.ok(item.publicPayload.orderingItems.every((candidate) => !Object.hasOwn(candidate, 'distractor')));
      assert.ok(!Object.hasOwn(item.publicPayload, 'answers'));
      assert.equal(item.publicPayload.gradingPolicy, enabled ? 'reference_self' : 'manual_only');
      assert.equal(boot.orderingReferences, undefined);

      const expected = { kind: 'ordering', sequence: c.sequence };
      const draftPath = `${run}/answer-drafts/${nodeId}/${slotId}`;
      const scalar = JSON.stringify(expected);
      assert.deepEqual(
        await student.data(draftPath, 'PUT', { expectedRevision: 0, value: scalar }),
        { revision: 1, value: scalar },
      );
      assert.deepEqual(await student.data(draftPath), { revision: 1, value: scalar });
      await submitNodeScalar(student, runId, nodeId, slotId, scalar);

      const otherNode = boot.spec.nodes[1 - c.question];
      const otherScalar = index === 2
        ? ''
        : JSON.stringify({ kind: 'ordering', sequence: c.question === 0 ? ['it-3', 'it-1'] : ['it-2', 'it-1'] });
      await submitNodeScalar(student, runId, otherNode.nodeId, otherNode.slots[0].slotId, otherScalar);
      await student.data('/api/student/assignments/' + assignment.id + '/submit', 'POST', { runId });

      const view = await student.data(run + '/view');
      const node = view.nodes[nodeId];
      assert.equal(node.feedback?.verdictFields?.outcome, undefined, 'the frozen rubric is pending teacher review');
      const delivery = node.attempts.at(-1).deliveries.at(-1);
      assert.deepEqual(JSON.parse(delivery.entries[0].payload.value), expected);
      const { attempts } = await app.admin.data('/api/teacher/attempts');
      const attempt = attempts.find((entry) => entry.runId === runId);
      assert.ok(attempt);
      const read = async () => (await app.admin.data('/api/teacher/attempts/' + attempt.attemptId))
        .questions.find((question) => question.questionId === nodeId);
      const paper = await app.admin.data('/api/teacher/attempts/' + attempt.attemptId);
      const row = await read();
      assert.deepEqual(row.answer, expected);
      if (index === 2) assert.equal(paper.questions.find(question => question.questionId !== nodeId).answer, null);
      assert.equal(row.autoCorrect, null);
      assert.equal(row.finalCorrect, null);
      assert.equal(row.gradingPolicy, enabled ? 'reference_self' : 'manual_only');
      assert.deepEqual([paper.pendingCount, paper.selfReviewPendingCount], enabled ? [0, 2] : [2, 0]);
      if (delayed) {
        const sealed = await student.data(run + '/bootstrap');
        assert.equal(sealed.historicalReview, undefined);
        assert.equal(sealed.orderingReferences, undefined);
        await app.tick(180);
      }
      const released = await student.data(run + '/bootstrap');
      const { records } = await student.data('/api/student/records');
      const studentRow = records.find(entry => entry.runId === runId);
      assert.equal(studentRow?.score, null);
      assert.deepEqual(
        [studentRow?.resultCounts?.pendingCount, studentRow?.resultCounts?.pendingSelfReviewCount],
        enabled ? [0, 2] : [2, 0],
      );
      assert.equal(released.historicalReview?.[nodeId]?.selfReviewAllowed ?? false, enabled);
      const reference = released.orderingReferences?.[nodeId];
      if (enabled) {
        const expectedReference = c.question === 0
          ? ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'] : ['it-3', 'it-2', 'it-1', 'it-4'];
        assert.deepEqual(reference, { kind: 'ordering', sequence: expectedReference });
        await student.data(run + '/commands', 'POST', {
          kind: 'record_verdict', action: 'assert', operationId: randomUUID(), runId,
          target: { scope: 'slot', deliveryId: delivery.factId, slotId, unitId: 'auto_' + slotId },
          lane: 'self', expectedRevision: 0, outcome: c.outcome,
        });
        const self = await read();
        assert.deepEqual([self.selfReview?.verdict, self.selfReview?.revision, self.finalCorrect], [c.outcome === 'correct' ? 'correct' : 'wrong', 1, null]);
        assert.equal((await app.admin.data('/api/teacher/attempts/' + attempt.attemptId)).selfReviewPendingCount, 1);
        continue;
      }
      assert.equal(reference, undefined);
      const disallowed = await student.raw(run + '/commands', 'POST', {
        kind: 'record_verdict', action: 'assert', operationId: randomUUID(), runId,
        target: { scope: 'slot', deliveryId: delivery.factId, slotId, unitId: 'auto_' + slotId },
        lane: 'self', expectedRevision: 0, outcome: c.outcome,
      });
      assert.equal(disallowed.status, 409);
      assert.equal((await disallowed.json()).error, 'SELF_REVIEW_NOT_ALLOWED');
      const teacherNode = (await app.admin.data(run + '/view')).nodes[nodeId];
      const target = teacherNode.feedback?.unitVerdicts?.[0]?.target
        ?? { scope: 'slot', deliveryId: delivery.factId, slotId, unitId: 'teacher_manual' };
      await app.admin.data(run + '/commands', 'POST', {
        kind: 'record_verdict', action: 'assert', operationId: randomUUID(), runId,
        target, lane: 'manual', expectedRevision: 'append_only',
        outcome: c.outcome, score: c.outcome === 'correct' ? 1 : 0,
      });
      const teacher = await read();
      assert.deepEqual(teacher.answer, expected);
      assert.equal(teacher.finalCorrect, c.outcome === 'correct');
      const feedback = (await student.data(run + '/view')).nodes[nodeId].feedback;
      assert.equal(feedback?.verdictFields?.outcome, c.outcome);
    }
  });
}

test('stage #218 zero movable positions stay fixed and submit canonical sequence over HTTP', async (t) => {
  const app = await loopback(t);
  const student = await app.student(app.admin);
  const source = readFileSync('samples/qm/valid-05-固定项排序.md', 'utf8').split('::::question{id=px-2')[0]
    .replace(/:::item\{id=(it-[1345])\}/g, ':::item{id=$1 fixed=true}');
  const { unitId } = await upload(app.admin, source);
  const { assignments: [assignment] } = await app.admin.data('/api/teacher/assignments', 'POST', {
    operationId: randomUUID(), unitIds: [unitId], studentIds: [student.id], unitGrouping: 'merged',
    allowPerQuestionFeedback: true, allowRedo: true, answerRelease: 'on_submit',
  });
  const { runId } = await student.data('/api/student/assignments/' + assignment.id + '/attempt', 'POST', {});
  const boot = await student.data('/api/kernel/runs/' + runId + '/bootstrap');
  const { nodeId, slots: [{ slotId, itemRef }] } = boot.spec.nodes[0];
  const publicPayload = boot.publicItems.find(item => item.itemId === itemRef.itemId).publicPayload;
  assert.equal(publicPayload.sortableCount, 0);
  const sequence = ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'];
  await submitNodeScalar(student, runId, nodeId, slotId, JSON.stringify({ kind: 'ordering', sequence }));
  await student.data('/api/student/assignments/' + assignment.id + '/submit', 'POST', { runId });
  const view = await student.data('/api/kernel/runs/' + runId + '/view');
  const submission = view.nodes[nodeId].attempts.at(-1).deliveries.at(-1).entries[0];
  const { attempts } = await app.admin.data('/api/teacher/attempts');
  const paper = await app.admin.data('/api/teacher/attempts/' + attempts.find(a => a.runId === runId).attemptId);
  assert.deepEqual(JSON.parse(submission.payload.value), { kind: 'ordering', sequence });
  assert.deepEqual(paper.questions[0].answer, { kind: 'ordering', sequence });
});
