import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertDelivery, bootstrap, events, portalCommands, readView, student, teacher,
} from './fixtures/p05-service-bench.mjs';
import { classroom, one, portal, snapshot, write } from './fixtures/p07-ledger-room.mjs';

test('P07 门户提示重发返回同一张回执，专用命令认得同一个操作号', async t => {
  const room = await classroom(t);
  const run = 'hint';
  room.create(run);
  const [hint] = portalCommands(await bootstrap(room, run));
  const first = await portal(room, hint);
  const row = one(room.db, run, 'ObserveAid');
  const before = snapshot(room.db);
  assert.ok(first.fact.factId);
  assert.deepEqual((await portal(room, hint)).fact, first.fact);
  const ack = await write(room, run, hint.operationId, { type: 'hint' });
  assert.equal(ack.seq, row.seq);
  assert.deepEqual(snapshot(room.db), before);
});

for (const endpoint of ['/write', '/exam/submit']) {
  test('P07 门户交付后经 ' + endpoint + ' 重试，原作答、裁定与页面各一份', async t => {
    const room = await classroom(t);
    const run = 'answer';
    room.create(run, student, 'auto');
    const [, submit] = portalCommands(await bootstrap(room, run), '1');
    const first = await portal(room, submit);
    const initial = snapshot(room.db);
    const attempt = one(room.db, run, 'Attempt');
    const grade = one(room.db, run, 'Evaluate');
    assert.equal(grade.bp, 10000);
    assert.deepEqual(grade.skeleton.parentSeqs, [attempt.seq]);
    assert.equal(initial.oc_pages.find(p => p.layer === 'exam').rev, 1);
    const nonce = submit.operationId;
    if (endpoint === '/write') {
      const ack = await write(room, run, nonce, { type: 'attempt', i: 0, answer: '1' });
      assert.equal(ack.seq, attempt.seq);
    } else {
      const answer = { kind: 'choice', index: 1 };
      await room.request(student, endpoint, { run, nonce, answers: [{ slot: 0, answer }], seal: false });
    }
    assert.equal(one(room.db, run, 'Attempt').seq, attempt.seq);
    assert.equal(one(room.db, run, 'Evaluate').seq, grade.seq);
    assertDelivery(await readView(room, run), submit, first.fact.factId);
    assert.deepEqual(snapshot(room.db), initial);
  });
}

test('P07 并发交付同键同答复用回执，同键改答返回冲突且保留原答', async t => {
  const room = await classroom(t);
  const run = 'retry';
  room.create(run);
  const [, submit] = portalCommands(await bootstrap(room, run));
  const [a, b] = await Promise.all([portal(room, submit), portal(room, submit)]);
  assert.deepEqual(a.fact, b.fact);
  assertDelivery(a.view, submit, a.fact.factId);
  one(room.db, run, 'Attempt');
  const before = snapshot(room.db);
  const [{ payload, slotId }] = submit.entries;
  const reordered = { ...submit, entries: [{ payload: { value: payload.value, kind: 'scalar' }, slotId }] };
  assert.deepEqual((await portal(room, reordered)).fact, a.fact);
  const changed = { ...submit, entries: [{ slotId, payload: { kind: 'scalar', value: '另一份作答' } }] };
  const error = await portal(room, changed, student, 409);
  assert.equal(error.ok, false);
  assert.equal(error.error.code, 'WORKFLOW_MUTATION_CONFLICT');
  assert.deepEqual((await portal(room, submit)).fact, a.fact);
  assert.deepEqual(snapshot(room.db), before);
});

test('P07 手批收据跨入口仅关联一次原答，重试不能新增命令或改写批语', async t => {
  const room = await classroom(t);
  const run = 'mark';
  room.create(run);
  const [, submit] = portalCommands(await bootstrap(room, run));
  const delivery = await portal(room, submit);
  await write(room, run, 'seal', { type: 'seal' });
  const mark = {
    kind: 'record_verdict', action: 'assert', runId: run, operationId: 'first_mark',
    target: { scope: 'slot', deliveryId: delivery.fact.factId, slotId: submit.entries[0].slotId },
    lane: 'manual', expectedRevision: 'append_only', outcome: 'partial', rationale: '理由需补充',
  };
  const first = await portal(room, mark, teacher);
  const evaluation = one(room.db, run, 'Evaluate');
  assert.equal(evaluation.bp, 5000);
  assert.deepEqual(evaluation.skeleton.parentSeqs, [one(room.db, run, 'Attempt').seq]);
  assert.equal(JSON.parse(evaluation.payload).factId, first.fact.factId);
  const before = snapshot(room.db);
  assert.deepEqual((await portal(room, mark, teacher)).fact, first.fact);
  await room.request(teacher, '/teacher/grade-and-release', {
    run, nonce: mark.operationId, grades: [{ slot: 0, epoch: 0, bp: 5000 }], release: false,
  });
  one(room.db, run, 'Evaluate');
  assert.deepEqual(snapshot(room.db), before);
  await portal(room, { ...mark, rationale: '改写批语' }, teacher, 409);
  assert.deepEqual(snapshot(room.db), before);
});

test('P07 暂存建议不追加事实，不替换现有发布内容', async t => {
  const room = await classroom(t);
  const run = 'suggestion';
  room.create(run);
  await write(room, run, 'begin', { type: 'begin' });
  const before = snapshot(room.db);
  const original = (await room.request(teacher, '/view', { run })).data;
  const suggestion = '建议把题干换成另一道题';
  const { data } = await room.request(teacher, '/ai', { run, suggestion });
  assert.ok(data.key);
  const staged = room.db.prepare('SELECT id,run,suggestion FROM staging_proposals_v22 WHERE key=?').get(data.key);
  assert.deepEqual({ ...staged }, { id: teacher, run, suggestion });
  assert.equal(events(room.db, run).length, 1);
  assert.deepEqual(snapshot(room.db), before);
  assert.deepEqual((await room.request(teacher, '/view', { run })).data, original);
});
