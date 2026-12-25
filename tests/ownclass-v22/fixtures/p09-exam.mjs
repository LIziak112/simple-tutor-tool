import assert from 'node:assert/strict';
import { student, teacher } from './p05-service-bench.mjs';
import { classroom } from './p08-settlement.mjs';

export const instant = Date.UTC(2026, 11, 24, 8);
export async function exam(t) {
  t.mock.timers.enable({ apis: ['Date'], now: instant });
  return classroom(t);
}

export async function author(room, name, {
  questions, type = 'practice', kinds = questions.map(() => 'auto'), students = [student],
  policy = { disclosure: 'on_cohort_release' }, deadlineMs = null,
}) {
  const entityId = 'entity_' + name;
  const lockId = 'lock_' + name;
  const cohortId = policy ? 'class_' + name : undefined;
  const descriptor = { type, title: '测验', stemMd: '题干', questions };
  const weights = questions.map(() => 10000 / questions.length);
  const runs = students.map(studentId => ({ entityId, lockId, cohortId, kinds, studentId, runId: name + '_' + studentId }));
  const { data } = await room.request(teacher, '/teacher/author', {
    entities: [{ id: entityId, descriptor }],
    locks: [{ lockId, entityId, weights }],
    cohorts: policy ? [{ entityId, lockId, cohortId, policy, deadlineMs }] : [],
    runs,
  });
  assert.deepEqual(data.createdRuns, runs.map(run => run.runId));
  return runs;
}

export async function query(room, op, params = {}, id = student) {
  const { data } = await room.request(id, '/portal/query', { op, params });
  assert.equal(data.ok, true, op);
  return data.data;
}

export async function phase(room, run, id = student) {
  const { data } = await room.request(id, '/view/interaction', { run: run.runId });
  assert.equal(data.runId, run.runId);
  return data;
}

export async function kernel(room, run, resource, id = student) {
  const { data } = await room.request(id, '/api/kernel/runs/' + run.runId + '/' + resource);
  assert.equal(data.ok, true);
  return data.value;
}

export function assignment(run, action) {
  return '/api/student/assignments/' + run.cohortId + '/' + action;
}

export async function begin(room, run, feedbackMode = 'after_attempt') {
  const { data } = await room.request(run.studentId, assignment(run, 'attempt'), { feedbackMode });
  assert.equal(data.ok, true);
  assert.equal(data.data.runId, run.runId);
  return data.data;
}

export function runStatus(room, run) {
  const row = room.db.prepare('SELECT state, deadline_override_ms AS deadline FROM oc_runs WHERE id=?').get(run.runId);
  assert.ok(row);
  return { ...JSON.parse(row.state), deadline: row.deadline };
}
