import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loopback, upload } from './fixtures/pr229-b-loopback.mjs';

const chromium = process.env.OWNCLASS_PR229_CHROMIUM;

test('stage #218 ordering preserves keyboard and touch drafts, manual verdicts and teacher readback', { skip: !chromium }, async (t) => {
  const app = await loopback(t);
  const { unitId } = await upload(app.admin, readFileSync('samples/qm/valid-05-固定项排序.md', 'utf8'));
  const cases = [
    { question: 0, selected: ['it-5', 'it-4', 'it-1', 'it-3'], sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'], outcome: 'correct' },
    { question: 1, selected: ['it-2', 'it-1', 'it-5'], sequence: ['it-3', 'it-2', 'it-1', 'it-5'], outcome: 'incorrect' },
    { question: 0, selected: ['it-4'], sequence: ['it-2', 'it-4'], outcome: 'incorrect' },
  ];
  for (const [index, c] of cases.entries()) {
    const student = await app.student(app.admin);
    const { assignments: [assignment] } = await app.admin.data('/api/teacher/assignments', 'POST', {
      operationId: randomUUID(), unitIds: [unitId], studentIds: [student.id],
      unitGrouping: 'merged', allowPerQuestionFeedback: true, allowRedo: true, answerRelease: 'on_submit',
    });
    const { runId } = await student.data('/api/student/assignments/' + assignment.id + '/attempt', 'POST', {});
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
    const expected = { kind: 'ordering', sequence: c.sequence };
    const data = { ...c, index, chromium, origin, nodeId, slotId, assignmentId: assignment.id, cookie: student.cookie };
    const browser = fileURLToPath(new URL('./stage-218-ordering.py', import.meta.url));
    const python = process.platform === 'win32' ? 'py.exe' : 'python3';
    const childEnv = { ...process.env, PYTHONIOENCODING: 'utf-8' };
    console.log(execFileSync(python, [browser], { input: JSON.stringify(data), encoding: 'utf8', timeout: 45000, env: childEnv }).trim());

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
    assert.deepEqual((await read()).answer, expected);
    await app.admin.data(run + '/commands', 'POST', {
      kind: 'record_verdict', action: 'assert', operationId: randomUUID(), runId,
      target: { scope: 'slot', deliveryId: delivery.factId, slotId, unitId: 'teacher_manual' },
      lane: 'manual', expectedRevision: 'append_only', outcome: c.outcome, score: c.outcome === 'correct' ? 1 : 0,
    });
    const teacher = await read();
    assert.deepEqual(teacher.answer, expected);
    assert.equal(teacher.finalCorrect, c.outcome === 'correct');
    const feedback = (await student.data(run + '/view')).nodes[nodeId].feedback;
    assert.equal(feedback?.verdictFields?.outcome, c.outcome);
  }
});
