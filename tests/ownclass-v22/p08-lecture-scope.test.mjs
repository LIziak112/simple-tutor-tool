import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  assertDelivery, bootstrap, openClass, portalCommands, readView, student, teacher,
} from './fixtures/p05-service-bench.mjs';
import { portal, snapshot } from './fixtures/p07-ledger-room.mjs';

const peer = 'student_b';
const alpha = '11111111-0000-4000-8000-000000000001';
const beta = '22222222-0000-4000-8000-000000000002';
const lecture = 'shared_lecture';
const unit = 'q_manual';
const path = (course, action) => '/api/student/lectures/' + lecture + '/lesson/' + action +
  '?unitId=' + unit + '&courseId=' + course;

async function setup(t) {
  const room = await openClass({ students: [student, peer] });
  t.after(() => room.close());
  await room.request(teacher, '/teacher/author', {
    entities: [
      { id: lecture, descriptor: {
        type: 'lecture', title: '共同讲义', stemMd: '等式性质',
        manifest: { items: [{ id: 'item_0', entityId: unit, order: 0, weightBp: 10000 }] },
      } },
      ...[alpha, beta].map((id, i) => ({
        id, descriptor: {
          type: 'course', title: ['课程甲', '课程乙'][i], stemMd: '等式单元',
          manifest: { items: [unit, lecture].map((entityId, order) => ({ id: 'entry_' + order, entityId, order })) },
        },
      })),
    ],
  });
  return room;
}

async function enter(room, id, course) {
  const { data } = await room.request(id, path(course, 'attempt'), {});
  assert.equal(data.ok, true);
  assert.equal(data.data.allowedActions.submit, true);
  return data.data;
}

async function answer(room, id, course, text) {
  const { runId, attemptId } = await enter(room, id, course);
  const [, command] = portalCommands(await bootstrap(room, runId, id), text);
  const { view, fact } = await portal(room, command, id);
  assertDelivery(view, command, fact.factId);
  return { id, course, runId, attemptId, command, factId: fact.factId };
}

async function revisit(room, { id, course, runId, attemptId, command, factId }) {
  const opened = await enter(room, id, course);
  assert.deepEqual([opened.runId, opened.attemptId], [runId, attemptId]);
  assertDelivery(opened.view, command, factId);
  assertDelivery(await readView(room, runId, id), command, factId);
  const { data } = await room.request(id, '/api/student/attempts/' + attemptId + '/context');
  assert.equal(data.ok, true);
  assert.deepEqual([data.data.runId, data.data.attemptId, data.data.courseId], [runId, attemptId, course]);
  const { policy_json } = room.db.prepare(
    'SELECT c.policy_json FROM oc_runs r JOIN cohort_sessions c ON c.space_id = r.space AND c.cohort_id = r.cohort_id WHERE r.id = ?',
  ).get(runId);
  const policy = JSON.parse(policy_json);
  assert.deepEqual([policy.courseId, policy.lectureId, policy.unitIds], [course, lecture, [unit]]);
}

function state(db) {
  const result = snapshot(db);
  for (const table of ['run_order', 'run_lineage', 'entities', 'snapshot_locks']) {
    result[table] = db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all();
  }
  return result;
}

async function refuseCrossCourse(room, course, runId) {
  const before = state(room.db);
  let status;
  try {
    await room.request(student, path(course, 'submit'), { runId });
    status = 200;
  } catch (error) {
    // 共享夹具按 200 校验请求，只接纳明确的越权或找不到场次响应。
    if (!(error instanceof assert.AssertionError) || error.expected !== 200 || ![403, 404].includes(error.actual)) throw error;
    status = error.actual;
  }
  const after = state(room.db);
  const changed = Object.keys(before).filter(key => !isDeepStrictEqual(before[key], after[key]));
  assert.deepEqual({ status: status === 200 ? 200 : '拒绝', changed }, { status: '拒绝', changed: [] });
}

test('P08 同一学生在两门课学习同一讲义和单元，场次和答案独立，重启后可原样回访', async t => {
  const room = await setup(t);
  const first = await answer(room, student, alpha, '甲课：移项相当于两边同减一。');
  const opened = await enter(room, student, beta);
  assert.notEqual(opened.runId, first.runId, '进入课程乙不能重用甲的场次');
  assert.notEqual(opened.attemptId, first.attemptId);
  assert.deepEqual(opened.view.nodes.node_0.attempts, []);
  const second = await answer(room, student, beta, '乙课：等式两边加上同一个数。');
  assert.deepEqual([second.runId, second.attemptId], [opened.runId, opened.attemptId]);
  await revisit(room, first);
  await revisit(room, second);
  await refuseCrossCourse(room, beta, first.runId);
  await refuseCrossCourse(room, alpha, second.attemptId);
  await room.restart();
  await revisit(room, first);
  await revisit(room, second);
});

test('P08 同一学生回访甲后，从乙的讲义入口交甲卷必须拒绝且不产生写入', async t => {
  const room = await setup(t);
  const first = await answer(room, student, alpha, '本次只在甲课作答。');
  await enter(room, student, beta);
  await revisit(room, first);
  await refuseCrossCourse(room, beta, first.runId);
  await room.restart();
  await revisit(room, first);
});

test('P08 第二名学生从乙进入同一讲义和单元，不能改写甲的班级归属或作答', async t => {
  const room = await setup(t);
  const first = await answer(room, student, alpha, '甲课学生的理由。');
  await revisit(room, first);
  const second = await answer(room, peer, beta, '乙课学生的理由。');
  assert.notEqual(first.runId, second.runId);
  for (const restart of [false, true]) {
    if (restart) await room.restart();
    const label = restart ? '重启后' : '重启前';
    await t.test(label + '回访甲', () => revisit(room, first));
    await t.test(label + '回访乙', () => revisit(room, second));
  }
});
