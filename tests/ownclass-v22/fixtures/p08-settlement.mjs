import assert from 'node:assert/strict';
import { openClass, readView, student, teacher } from './p05-service-bench.mjs';
import { portal } from './p07-ledger-room.mjs';

export const peer = 'student_b';
export const choice = { slot: 0, answer: { kind: 'choice', index: 1 } };
export const explanation = { slot: 1, answer: { kind: 'response', body: '两边减去一。' } };
export const explicitBlank = { slot: 1, answer: null };

export async function classroom(t) {
  const room = await openClass({ students: [student, peer] });
  t.after(() => room.close());
  return room;
}

export async function issue(room, name, {
  weights = [6000, 4000], students = [student], manualOnly = false, withCohort = true,
  index = 1, referenceMd = '两边同时减去一，等式仍成立。',
} = {}) {
  const entityId = 'paper_' + name;
  const lockId = 'p08_lock_' + name;
  const cohortId = withCohort ? 'class_' + name : undefined;
  const questions = [
    manualOnly
      ? { type: 'response', stemMd: '写出等式的一个性质。' }
      : { type: 'choice', stemMd: '哪一个数满足等式？', options: ['1', '2'], answers: { kind: 'choice', index } },
    { type: 'response', stemMd: '请说明移项的理由。', answers: { kind: 'response', referenceMd } },
  ];
  const descriptor = { type: 'lecture', stemMd: '等式练习', title: '等式练习', questions };
  const kinds = [manualOnly ? 'manual' : 'auto', 'manual'];
  const runs = students.map(studentId => ({ runId: name + '_' + studentId, studentId, lockId, entityId, cohortId, kinds }));
  const { data } = await room.request(teacher, '/teacher/author', {
    entities: [{ id: entityId, descriptor }],
    locks: [{ entityId, lockId, weights }],
    cohorts: withCohort ? [{ cohortId, lockId, entityId, policy: { disclosure: 'on_cohort_release' } }] : [],
    runs,
  });
  assert.deepEqual(data.createdRuns, runs.map(r => r.runId));
  return runs;
}

export async function submit(room, { runId, studentId }, answers) {
  const { data } = await room.request(studentId, '/exam/submit', {
    run: runId, nonce: 'submit_' + runId, answers, seal: true,
  });
  assert.equal(data.runId, runId);
  return data;
}

export async function release(room, { runId }) {
  return portal(room, {
    kind: 'update_runtime_override', runId, operationId: 'publish_' + runId, patch: { reviewReleased: true },
  }, teacher);
}

export async function markHalf(room, { runId }) {
  const view = await readView(room, runId, teacher);
  const [delivery] = view.nodes.node_1.attempts[0].deliveries;
  const { fact } = await portal(room, {
    kind: 'record_verdict', action: 'assert', runId, operationId: 'half_' + runId,
    target: { scope: 'slot', deliveryId: delivery.factId, slotId: delivery.entries[0].slotId },
    lane: 'manual', expectedRevision: 'append_only', outcome: 'partial',
  }, teacher);
  assert.ok(fact.factId);
  return fact;
}

// 同一题面和作答，只有受控答案不同。两份都保留一题待批，供披露测试接续。
export async function pendingPair(room, { withCohort = true } = {}) {
  const pair = [];
  for (const index of [0, 1]) {
    const name = (withCohort ? 'class' : 'individual') + '_pending_' + index;
    const [run] = await issue(room, name, { index, referenceMd: '仅教师可见的参照答案' + index, withCohort });
    const receipt = await submit(room, run, [choice, explanation]);
    pair.push({ run, receipt });
  }
  return pair;
}
