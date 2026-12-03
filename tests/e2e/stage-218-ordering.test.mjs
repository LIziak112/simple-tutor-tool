import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loopback, upload } from './fixtures/pr229-b-loopback.mjs';

const chromium = process.env.OWNCLASS_PR229_CHROMIUM;

for (const enabled of [true, false]) {
  test('stage #218 ordering freezes self-review ' + (enabled ? 'on' : 'off'), { skip: !chromium }, async (t) => {
    const app = await loopback(t);
    const { unitId } = await upload(app.admin, readFileSync('samples/qm/valid-05-固定项排序.md', 'utf8'));
    const cases = [
      { question: 0, selected: ['it-5', 'it-4', 'it-1', 'it-3'], sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'], outcome: 'correct' },
      { question: 1, selected: ['it-2', 'it-1', 'it-5'], sequence: ['it-3', 'it-2', 'it-1', 'it-5'], outcome: 'incorrect' },
      { question: 0, selected: ['it-4'], sequence: ['it-2', 'it-4'], outcome: 'incorrect' },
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
      const origin = new URL((await student.raw('/api/student/assignments')).url).origin;
      const { nodeId, slots: [{ slotId }] } = boot.spec.nodes[c.question];
      const item = boot.publicItems.find((item) => item.itemId === boot.spec.nodes[c.question].slots[0].itemRef.itemId);
      assert.ok(item);
      assert.equal(item.publicPayload.orderingItems.length, c.question === 0 ? 6 : 5);
      assert.equal(item.publicPayload.sortableCount, c.question === 0 ? 4 : 3);
      assert.ok(item.publicPayload.orderingItems.every((candidate) => !Object.hasOwn(candidate, 'distractor')));
      assert.ok(!Object.hasOwn(item.publicPayload, 'answers'));
      assert.equal(item.publicPayload.gradingPolicy, enabled ? 'reference_self' : 'manual_only');
      assert.equal(boot.orderingReferences, undefined);
      const expected = { kind: 'ordering', sequence: c.sequence };
      const data = { ...c, index, chromium, origin, nodeId, slotId, assignmentId: assignment.id, cookie: student.cookie };
      const browser = fileURLToPath(new URL('./stage-218-ordering.py', import.meta.url));
      const python = process.platform === 'win32' ? 'py.exe' : 'python3';
      const childEnv = { ...process.env, PYTHONIOENCODING: 'utf-8' };
      const drive = (parameters) => console.log(execFileSync(python, [browser], {
        input: JSON.stringify(parameters), encoding: 'utf8', timeout: 45000, env: childEnv,
      }).trim());
      drive(data);

      const view = await student.data(run + '/view');
      const node = view.nodes[nodeId];
      assert.equal(node.feedback?.verdictFields?.outcome, undefined, 'the frozen rubric is pending teacher review');
      const delivery = node.attempts.at(-1).deliveries.at(-1);
      assert.deepEqual(JSON.parse(delivery.entries[0].payload.value), expected);
      const { attempts } = await app.admin.data('/api/teacher/attempts');
      const attempt = attempts.find((attempt) => attempt.runId === runId);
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
      const studentRow = records.find(row => row.runId === runId);
      assert.equal(studentRow?.score, null);
      assert.deepEqual(
        [studentRow?.resultCounts?.pendingCount, studentRow?.resultCounts?.pendingSelfReviewCount],
        enabled ? [0, 2] : [2, 0],
      );
      console.log(['correct', 'wrong', 'partial'][index], row.gradingPolicy, 'pending teacher/self', paper.pendingCount, paper.selfReviewPendingCount,
        delayed ? 'withheld until due' : 'published on submit');
      assert.equal(released.historicalReview?.[nodeId]?.selfReviewAllowed ?? false, enabled);
      const reference = released.orderingReferences?.[nodeId];
      if (enabled) {
        const expectedReference = c.question === 0
          ? ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'] : ['it-3', 'it-2', 'it-1', 'it-4'];
        assert.deepEqual(reference, { kind: 'ordering', sequence: expectedReference });
        drive({ ...data, selfGrade: true });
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
      drive({ ...data, teacherGrade: true, attemptId: attempt.attemptId, cookie: app.admin.cookie });
      const teacher = await read();
      assert.deepEqual(teacher.answer, expected);
      assert.equal(teacher.finalCorrect, c.outcome === 'correct');
      const feedback = (await student.data(run + '/view')).nodes[nodeId].feedback;
      assert.equal(feedback?.verdictFields?.outcome, c.outcome);
    }
  });
}

test('stage #218 zero movable positions stay fixed for keyboard and touch', { skip: !chromium }, async (t) => {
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
  const { nodeId, slots: [{ itemRef }] } = boot.spec.nodes[0];
  assert.equal(boot.publicItems.find(item => item.itemId === itemRef.itemId).publicPayload.sortableCount, 0);
  const origin = new URL((await student.raw('/api/student/assignments')).url).origin;
  const browser = fileURLToPath(new URL('./stage-218-ordering.py', import.meta.url));
  const sequence = ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'];
  const input = JSON.stringify({ fixedOnly: true, chromium, origin, nodeId, sequence, assignmentId: assignment.id, cookie: student.cookie });
  const python = process.platform === 'win32' ? 'py.exe' : 'python3';
  console.log(execFileSync(python, [browser], { input, encoding: 'utf8', timeout: 45000 }).trim());
  const view = await student.data('/api/kernel/runs/' + runId + '/view');
  const submission = view.nodes[nodeId].attempts.at(-1).deliveries.at(-1).entries[0];
  const { attempts } = await app.admin.data('/api/teacher/attempts');
  const paper = await app.admin.data('/api/teacher/attempts/' + attempts.find(a => a.runId === runId).attemptId);
  assert.deepEqual(JSON.parse(submission.payload.value), { kind: 'ordering', sequence });
  assert.deepEqual(paper.questions[0].answer, { kind: 'ordering', sequence });
});
