import assert from 'node:assert/strict';
import test from 'node:test';
import { readView, student, teacher } from './fixtures/p05-service-bench.mjs';
import { classroom, evidence, one, portal, sealed, snapshot, write } from './fixtures/p07-ledger-room.mjs';

const run = 'manual_run';
const nonce = 'same_operation';
const frozen = 'SUBMITTED_FROZEN';
const route = '/teacher/grade-and-release';
const grade = { type: 'grade', i: 0, epoch: 0, bp: 5000 };
const firstMark = { slot: 0, epoch: 0, bp: 5000 };
const request = { run, nonce, grades: [firstMark], release: false };

async function beginPair(room) {
  const entityId = 'manual_pair';
  const lockId = 'pair_lock';
  const cohortId = 'pair_group';
  const children = ['写出等式的性质。', '给出一个例子。'].map((stemMd, i) => ({
    id: 'part_' + i, descriptor: { type: 'response', stemMd },
  }));
  const items = children.map(({ id: entityId }, order) => ({ id: 'item_' + order, entityId, order, weightBp: 5000 }));
  const descriptor = { type: 'lecture', stemMd: '依次说明。', manifest: { items } };
  const { data } = await room.request(teacher, '/teacher/author', {
    entities: [...children, { id: entityId, descriptor }],
    locks: [{ entityId, lockId, weights: [5000, 5000] }],
    cohorts: [{ cohortId, entityId, lockId, policy: { disclosure: 'on_cohort_release' } }],
    runs: [{ runId: run, studentId: student, lockId, entityId, cohortId, kinds: ['manual', 'manual'] }],
  });
  assert.deepEqual(data.createdRuns, [run]);
  assert.equal((await write(room, run, 'open', { type: 'begin' })).phase, 'IN_PROGRESS');
}

async function waiting(room) {
  const { data } = await room.request(student, '/view/interaction', { run });
  assert.deepEqual([data.phase, data.effectiveReleased, data.score], [frozen, false, undefined]);
  assert.deepEqual(evidence(room.db, run, 'Govern.RunReleased'), []);
  return data;
}

function recorded(room, type) {
  const rows = snapshot(room.db).oc_commands.filter(row => JSON.parse(row.body).type === type);
  assert.equal(rows.length, 1, type + ' 应只有一张命令收据');
  const ack = JSON.parse(rows[0].ack);
  assert.equal(ack.phase, frozen);
  assert.ok(Number.isSafeInteger(ack.seq) && ack.seq > 0);
  return ack;
}

// 先单独核原入口重发，再比较另一入口。重启组另开测试，前一组失败也会执行。
async function replay(room, restart, first, retry, receipt) {
  const committed = snapshot(room.db);
  if (restart) await room.restart();
  assert.deepEqual(await first(), receipt);
  assert.deepEqual(snapshot(room.db), committed);
  const other = await retry();
  assert.deepEqual(await retry(), other);
  assert.deepEqual(await first(), receipt);
  assert.deepEqual(snapshot(room.db), committed);
}

async function sealPair(room, directFirst, restart) {
  await beginPair(room);
  const direct = async () => {
    const ack = await write(room, run, nonce, { type: 'seal' });
    assert.deepEqual(ack, recorded(room, 'seal'));
    return ack;
  };
  const exam = async () => {
    const { data } = await room.request(student, '/exam/submit', { run, nonce, answers: [], seal: true });
    assert.equal(data.runId, run);
    assert.deepEqual(data.autoGraded, []);
    assert.deepEqual(data.view, await waiting(room));
    return data;
  };
  const [first, retry] = directFirst ? [direct, exam] : [exam, direct];
  const receipt = await first();
  const seals = evidence(room.db, run, 'Govern').filter(row => JSON.parse(row.payload).body.cmd.type === 'seal');
  assert.deepEqual(seals.map(row => row.seq), [recorded(room, 'seal').seq]);
  const initial = await waiting(room);
  assert.deepEqual(initial.slots.map(slot => slot.kind), ['manual', 'manual']);
  await replay(room, restart, first, retry, receipt);
  assert.deepEqual(await waiting(room), initial);
}

async function markPair(room, directFirst, restart, endpoint) {
  const attempt = await sealed(room, run, null);
  const [delivery] = (await readView(room, run, teacher)).nodes.node_0.attempts[0].deliveries;
  const mark = {
    kind: 'record_verdict', action: 'assert', runId: run, operationId: nonce,
    target: { scope: 'slot', deliveryId: delivery.factId, slotId: delivery.entries[0].slotId },
    lane: 'manual', expectedRevision: 'append_only', outcome: 'partial',
  };
  const direct = async () => {
    const ack = await write(room, run, nonce, grade, teacher);
    assert.deepEqual(ack, recorded(room, 'grade'));
    return ack;
  };
  const dedicated = async () => {
    const { data } = await room.request(teacher, route, request);
    assert.deepEqual(data, { ok: true, runId: run, phase: frozen });
    return data;
  };
  const verdict = async () => {
    const { fact } = await portal(room, mark, teacher);
    assert.ok(fact.factId);
    assert.equal(fact.factId, JSON.parse(one(room.db, run, 'Evaluate').payload).factId);
    return fact;
  };
  const other = endpoint === route ? dedicated : verdict;
  const [first, retry] = directFirst ? [direct, other] : [other, direct];
  const receipt = await first();
  const row = one(room.db, run, 'Evaluate');
  assert.deepEqual([row.actor_role, row.bp, row.skeleton.slot, row.skeleton.errataEpoch, row.skeleton.parentSeqs],
    ['teacher', 5000, 0, 0, [attempt]]);
  const { data } = await room.request(teacher, '/view/interaction', { run });
  assert.deepEqual([data.slots[0].bp, data.slots[0].epoch], [5000, 0]);
  recorded(room, 'grade');
  const initial = await waiting(room);
  await replay(room, restart, first, retry, receipt);
  assert.deepEqual(await waiting(room), initial);
  assert.deepEqual(one(room.db, run, 'Evaluate'), row);
}

for (const restart of [false, true]) {
  for (const directFirst of [true, false]) {
    for (const endpoint of ['/exam/submit', route, 'record_verdict']) {
      const seal = endpoint === '/exam/submit';
      const action = seal ? '两题空卷封卷' : '手工初判';
      const pair = directFirst ? '/write → ' + endpoint : endpoint + ' → /write';
      test('P07 ' + action + '同号重发 ' + pair + (restart ? '，重启后' : '，同一进程'), async t => {
        const room = await classroom(t);
        if (seal) await sealPair(room, directFirst, restart);
        else await markPair(room, directFirst, restart, endpoint);
      });
    }
  }
}

function conflict(data) {
  assert.equal(data.ok, false);
  assert.equal(data.error.code, 'WORKFLOW_MUTATION_CONFLICT');
}

test('P07 单笔手批同号改分、改纪元或增加放榜都必须冲突', async t => {
  const room = await classroom(t);
  await sealed(room, run, null);
  const first = await write(room, run, nonce, grade, teacher);
  const committed = snapshot(room.db);
  for (const change of [{ bp: 6400 }, { epoch: 1 }]) {
    const revised = { ...request, grades: [{ ...firstMark, ...change }] };
    conflict((await room.request(teacher, route, revised, 409)).data);
    assert.deepEqual(snapshot(room.db), committed);
  }
  conflict((await room.request(teacher, route, { ...request, release: true }, 409)).data);
  assert.deepEqual(await write(room, run, nonce, grade, teacher), first);
  await waiting(room);
  assert.deepEqual(snapshot(room.db), committed);
});

test('P07 专用入口单笔手批后，/write 同号显式改纪元或改分必须冲突', async t => {
  const room = await classroom(t);
  await sealed(room, run, null);
  const first = (await room.request(teacher, route, request)).data;
  const committed = snapshot(room.db);
  for (const change of [{ epoch: 1 }, { bp: 6400 }]) {
    conflict(await write(room, run, nonce, { ...grade, ...change }, teacher, 409));
    assert.deepEqual(snapshot(room.db), committed);
  }
  assert.deepEqual((await room.request(teacher, route, request)).data, first);
  assert.deepEqual(snapshot(room.db), committed);
});

test('P07 两题均有交付，单笔手批同号扩成批量不得追加第二笔', async t => {
  const room = await classroom(t);
  await beginPair(room);
  for (const i of [0, 1]) await write(room, run, 'attempt_' + i, { type: 'attempt', i, answer: '解答' + i });
  await write(room, run, 'seal', { type: 'seal' });
  const first = await write(room, run, nonce, grade, teacher);
  const committed = snapshot(room.db);
  const batch = { ...request, grades: [firstMark, { ...firstMark, slot: 1 }] };
  conflict((await room.request(teacher, route, batch, 409)).data);
  assert.deepEqual(await write(room, run, nonce, grade, teacher), first);
  assert.equal(one(room.db, run, 'Evaluate').skeleton.slot, 0);
  assert.deepEqual(snapshot(room.db), committed);
});

test('P07 自动判分与教师手批即使同号同分同期也不可互相冒充', async t => {
  const room = await classroom(t);
  room.create(run, student, 'auto');
  await write(room, run, 'open', { type: 'begin' });
  await write(room, run, 'answer', { type: 'attempt', i: 0, answer: '1' });
  await write(room, run, 'seal', { type: 'seal' });
  await write(room, run, 'change', { type: 'errata', i: 0 }, teacher);
  const auto = { ...grade, epoch: 1 };
  const first = await write(room, run, nonce, auto, teacher);
  const marks = evidence(room.db, run, 'Evaluate');
  assert.deepEqual(marks.map(row => [row.actor_role, row.skeleton.errataEpoch, row.bp]),
    [['deterministic', 0, 10000], ['deterministic', 1, 5000]]);
  const committed = snapshot(room.db);
  const manual = { ...request, grades: [{ ...firstMark, epoch: 1 }] };
  conflict((await room.request(teacher, route, manual, 409)).data);
  assert.deepEqual(await write(room, run, nonce, auto, teacher), first);
  assert.deepEqual(snapshot(room.db), committed);
});
