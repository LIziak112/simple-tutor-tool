import assert from 'node:assert/strict';
import test from 'node:test';
import { events, readView, student, teacher } from './fixtures/p05-service-bench.mjs';
import { classroom, evidence, one, portal, sealed, snapshot, write } from './fixtures/p07-ledger-room.mjs';

const route = '/teacher/grade-and-release';

async function interaction(room, run) {
  return (await room.request(student, '/view/interaction', { run })).data;
}

test('P07 同号手批只记一次，改成同时放榜必须冲突并保持封卷', async t => {
  const room = await classroom(t);
  const run = 'manual_grade';
  const attempt = await sealed(room, run, null);
  const request = { run, nonce: 'g', grades: [{ slot: 0, epoch: 0, bp: 5000 }], release: false };
  const first = (await room.request(teacher, route, request)).data;
  assert.equal(first.phase, 'SUBMITTED_FROZEN');
  const grade = one(room.db, run, 'Evaluate');
  assert.deepEqual([grade.bp, grade.skeleton.parentSeqs], [5000, [attempt]]);
  const saved = snapshot(room.db);
  assert.deepEqual((await room.request(teacher, route, request)).data, first);
  assert.deepEqual(snapshot(room.db), saved);
  const conflict = await room.request(teacher, route, { ...request, release: true }, 409);
  assert.equal(conflict.data.error.code, 'WORKFLOW_MUTATION_CONFLICT');
  const view = await interaction(room, run);
  assert.deepEqual([view.phase, view.effectiveReleased, view.score], ['SUBMITTED_FROZEN', false, undefined]);
  assert.deepEqual(evidence(room.db, run, 'Govern.RunReleased'), []);
  assert.deepEqual(snapshot(room.db), saved);
});

for (const directFirst of [true, false]) {
  test('P07 独立放榜与空批改放榜共用同一操作号，先走' + (directFirst ? '/write' : route), async t => {
    const room = await classroom(t);
    const run = 'empty_grades';
    await sealed(room, run, 5000);
    const nonce = 'same_publish';
    const direct = () => write(room, run, nonce, { type: 'publish' }, teacher);
    const dedicated = async () => (await room.request(teacher, route, { run, nonce, grades: [], release: true })).data;
    const [first, retry] = directFirst ? [direct, dedicated] : [dedicated, direct];
    const receipt = await first();
    assert.equal(receipt.phase, 'RELEASED');
    assert.equal(one(room.db, run, 'Govern.RunReleased').bp, 5000);
    const committed = snapshot(room.db);
    assert.equal((await retry()).phase, 'RELEASED');
    assert.deepEqual(await first(), receipt);
    assert.equal((await interaction(room, run)).score, 5000);
    assert.deepEqual(events(room.db, run).map(e => e.seq), committed.causal_events.map(e => e.seq));
    assert.deepEqual(snapshot(room.db), committed);
  });
}

for (const paused of [false, true]) {
  test('P07 班级放榜后补批最后一题，' + (paused ? '暂停消费再重启' : '正常消费再重启') + '仍只晋升一次', async t => {
    const room = await classroom(t);
    await sealed(room, 'A', 5000);
    const attempt = await sealed(room, 'B', null);
    const release = { kind: 'update_runtime_override', runId: 'A', operationId: 'class_publish',
      patch: { reviewReleased: true } };
    await portal(room, release, teacher);
    const a = await interaction(room, 'A');
    const b = await interaction(room, 'B');
    assert.deepEqual([a.phase, a.score, b.phase, b.effectiveReleased, b.score],
      ['RELEASED', 5000, 'SUBMITTED_FROZEN', false, undefined]);
    const firstRelease = one(room.db, 'A', 'Govern.RunReleased');
    assert.equal(firstRelease.bp, 5000);
    assert.deepEqual(evidence(room.db, 'B', 'Govern.RunReleased'), []);
    const view = await readView(room, 'B', teacher);
    const [delivery] = view.nodes.node_0.attempts[0].deliveries;
    const mark = {
      kind: 'record_verdict', action: 'assert', runId: 'B', operationId: 'final_mark',
      target: { scope: 'slot', deliveryId: delivery.factId, slotId: delivery.entries[0].slotId },
      lane: 'manual', expectedRevision: 'append_only', outcome: 'partial',
    };
    room.svc.core.pause(paused);
    const { fact } = await portal(room, mark, teacher);
    const promoted = await interaction(room, 'B');
    assert.deepEqual([promoted.phase, promoted.effectiveReleased, promoted.score], ['RELEASED', true, 5000]);
    const grade = one(room.db, 'B', 'Evaluate');
    assert.deepEqual([grade.bp, grade.skeleton.parentSeqs], [5000, [attempt]]);
    const committed = snapshot(room.db);
    assert.deepEqual((await portal(room, mark, teacher)).fact, fact);
    assert.deepEqual(snapshot(room.db), committed);
    if (paused) await room.request(student, '/scores', { entity: 'q_manual' }, 403);
    else assert.deepEqual((await room.request(student, '/scores', { entity: 'q_manual' })).data, [5000, 5000]);
    const recorded = evidence(room.db, 'B', 'Govern.RunReleased').map(row => row.bp);
    await room.restart();
    const restored = snapshot(room.db);
    assert.deepEqual(restored.causal_events, committed.causal_events);
    assert.deepEqual((await portal(room, mark, teacher)).fact, fact);
    assert.deepEqual((await room.request(student, '/scores', { entity: 'q_manual' })).data, [5000, 5000]);
    assert.deepEqual(one(room.db, 'A', 'Govern.RunReleased'), firstRelease);
    assert.deepEqual(snapshot(room.db), restored);
    assert.deepEqual(recorded, [5000], '末笔判分触发晋升的同一次提交须有一条 B 的放榜事实');
    assert.equal(one(room.db, 'B', 'Govern.RunReleased').bp, 5000);
  });
}
