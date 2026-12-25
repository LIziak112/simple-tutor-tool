import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openClass, space, student, teacher } from './p05-service-bench.mjs';
import { write } from './p07-ledger-room.mjs';

export const peer = 'student_b';

export async function examRoom(t) {
  const room = await openClass({ students: [student, peer] });
  t.after(() => room.close());
  return room;
}

export const choice = (stemMd, index = 1) => ({
  type: 'choice', stemMd, options: ['1', '2'], answers: { kind: 'choice', index },
});

export async function issue(room, entityId, descriptor, roster, {
  tag = entityId, weights = [10000], kinds = weights.map(() => 'auto'), children = [],
} = {}) {
  const lockId = 'lock_' + tag;
  const cohortId = 'class_' + tag;
  const policy = { disclosure: 'on_cohort_release' };
  const runs = roster.map(([runId, studentId = student]) => ({ runId, studentId, lockId, entityId, cohortId, kinds }));
  const { data } = await room.request(teacher, '/teacher/author', {
    entities: descriptor ? [...children, { id: entityId, descriptor }] : [],
    locks: [{ entityId, lockId, weights }], cohorts: [{ cohortId, entityId, lockId, policy }], runs,
  });
  assert.deepEqual(data.createdRuns, runs.map(row => row.runId));
  return lockId;
}

export async function submit(room, run, indices, id = student, seal = true) {
  const answers = indices.map((index, slot) => ({ slot, answer: { kind: 'choice', index } }));
  const { data } = await room.request(id, '/exam/submit', { run, nonce: 'send_' + run, answers, seal });
  assert.equal(data.runId, run);
  return data;
}

export async function publish(room, run) {
  const ack = await write(room, run, 'publish', { type: 'publish' }, teacher);
  assert.equal(ack.phase, 'RELEASED');
}

export async function view(room, run, id = teacher) {
  return (await room.request(id, '/view/interaction', { run })).data;
}

export async function gapReaders(room) {
  const token = randomUUID();
  await room.svc.issueMcpToken(student, space, token);
  const gaps = async (body = {}, id = student, status = 200) => (await room.request(id, '/facets/gaps', body, status)).data;
  async function mcp(body = {}, status = 200) {
    const response = await fetch(room.svc.url + '/facets/gaps', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const raw = await response.text();
    assert.equal(response.status, status);
    return raw ? JSON.parse(raw) : null;
  }
  async function cards(includeResolved = true, id = student) {
    const { data } = await room.request(id, '/portal/query', { op: 'student.wrongQuestions', params: { includeResolved } });
    assert.equal(data.ok, true);
    return data.data.questions;
  }
  return { gaps, mcp, cards };
}
