import assert from 'node:assert/strict';
import test from 'node:test';
import { events, kinds, readView, space, student, teacher } from './fixtures/p05-service-bench.mjs';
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

function examPage(room) {
  const row = room.db.prepare("SELECT content FROM oc_pages WHERE run=? AND slot=0 AND layer='exam'").get(run);
  return JSON.parse(row.content);
}

async function markActions(room) {
  const [delivery] = (await readView(room, run, teacher)).nodes.node_0.attempts[0].deliveries;
  const mark = {
    kind: 'record_verdict', action: 'assert', runId: run, operationId: nonce,
    target: { scope: 'slot', deliveryId: delivery.factId, slotId: delivery.entries[0].slotId },
    lane: 'manual', expectedRevision: 'append_only', outcome: 'partial',
  };
  return {
    '/write': () => write(room, run, nonce, grade, teacher),
    [route]: async () => (await room.request(teacher, route, request)).data,
    record_verdict: async () => (await portal(room, mark, teacher)).fact,
  };
}

function checkFirstMark(room, origin, attempt, row) {
  const token = origin === route ? nonce + ':g:0:e0' : nonce;
  const key = JSON.stringify([space, 'teacher', teacher, run, token]);
  const stored = room.db.prepare('SELECT body,ack,receipt FROM oc_commands WHERE k=?').get(key);
  assert.ok(stored, '首写入口应保留五元收据键');
  assert.deepEqual(JSON.parse(stored.body), grade);
  const ack = JSON.parse(stored.ack);
  const receipt = JSON.parse(stored.receipt).data;
  const manual = examPage(room).manualVerdict;
  assert.ok(typeof manual.factId === 'string' && manual.factId.length > 0);
  assert.deepEqual([manual.operationId, manual.casRevision, manual.bp, manual.gradedBy], [nonce, 1, 5000, teacher]);
  assert.deepEqual(receipt.fact, { factId: manual.factId, casRevision: 1, runSeq: 1 });
  const history = events(room.db, run);
  assert.equal(history[1].seq, attempt);
  assert.equal(history.at(-1).seq, row.seq);
  assert.equal(row.errata_epoch, 1);
  assert.equal(history[1].errata_epoch, 1);
  const marks = snapshot(room.db).oc_marks.filter(m => m.run === run);
  assert.deepEqual(marks.map(m => [m.seq, m.slot, m.epoch, m.attempt, m.human]),
    [[attempt, 0, 1, null, 0], [row.seq, 0, 1, attempt, 1]]);
  if (origin === '/write') {
    assert.deepEqual(kinds(history), ['Govern', 'Attempt', 'Govern', 'Govern', 'Evaluate']);
    assert.equal(history[3].seq, ack.seq);
    assert.deepEqual(JSON.parse(history[3].payload).body.cmd, grade);
    assert.ok(attempt < ack.seq && ack.seq < row.seq);
    // 原生评价保留原文，门户事实由收据和页面共同指向同一笔评价。
    const payload = {
      body: { type: 'Evaluate', attempt, epoch: 1, i: 0 },
      envelope: { authority: 'teacher', exposure: 0, ai: 0, container: 'assignment' },
    };
    assert.deepEqual({
      payload: JSON.parse(row.payload), receiptSeq: receipt.evaluationSeq, pageSeq: manual.evaluationSeq,
    }, { payload, receiptSeq: row.seq, pageSeq: row.seq });
  } else {
    assert.deepEqual(kinds(history), ['Govern', 'Attempt', 'Govern', 'Evaluate']);
    assert.equal(ack.seq, row.seq);
    assert.deepEqual(JSON.parse(row.payload), { factId: manual.factId, rationale: null, bp: 5000 });
  }
}

async function markPair(room, directFirst, restart, endpoint) {
  const attempt = await sealed(room, run, null);
  const actions = await markActions(room);
  const direct = async () => {
    const ack = await actions['/write']();
    assert.deepEqual(ack, recorded(room, 'grade'));
    return ack;
  };
  const dedicated = async () => {
    const data = await actions[route]();
    assert.deepEqual(data, { ok: true, runId: run, phase: frozen });
    return data;
  };
  const verdict = async () => {
    const fact = await actions.record_verdict();
    assert.ok(fact.factId);
    assert.deepEqual(fact, { factId: examPage(room).manualVerdict.factId, casRevision: 1, runSeq: 1 });
    return fact;
  };
  const other = endpoint === route ? dedicated : verdict;
  const [first, retry] = directFirst ? [direct, other] : [other, direct];
  const receipt = await first();
  const row = one(room.db, run, 'Evaluate');
  assert.deepEqual([row.actor_role, row.bp, row.skeleton.slot, row.skeleton.errataEpoch, row.skeleton.parentSeqs],
    ['teacher', 5000, 0, 1, [attempt]]);
  const { data } = await room.request(teacher, '/view/interaction', { run });
  assert.deepEqual([data.slots[0].bp, data.slots[0].epoch], [5000, 0]);
  recorded(room, 'grade');
  const initial = await waiting(room);
  await replay(room, restart, first, retry, receipt);
  assert.deepEqual(await waiting(room), initial);
  assert.deepEqual(one(room.db, run, 'Evaluate'), row);
  checkFirstMark(room, directFirst ? '/write' : endpoint, attempt, row);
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

async function teacherRating(room, attempt, epoch, bp) {
  const { data: view } = await room.request(teacher, '/view/interaction', { run });
  const { data: rollup } = await room.request(teacher, '/exam/rollup', { run, slot: 0, policy: 'latest_attempt' });
  assert.deepEqual([view.slots[0].epoch, view.slots[0].bp, rollup.winningAttemptSeq, rollup.scoreManual],
    [epoch, bp, attempt, bp]);
  const { deliveries, manualVerdict } = examPage(room);
  const [winner] = (await readView(room, run, teacher)).nodes.node_0.feedback.unitVerdicts;
  assert.equal(winner.target.deliveryId, deliveries.at(-1).factId);
  return { manual: manualVerdict, winner };
}

async function nextRating(room, origin, reanswer) {
  room.create(run);
  await write(room, run, 'open', { type: 'begin' });
  const firstAttempt = await write(room, run, 'a', { type: 'attempt', i: 0, answer: 'a' });
  const actions = await markActions(room);
  const receipt = await actions[origin]();
  const first = one(room.db, run, 'Evaluate');
  assert.deepEqual([first.bp, first.skeleton.parentSeqs], [5000, [firstAttempt.seq]]);
  const initial = await teacherRating(room, firstAttempt.seq, 0, 5000);
  const factId = initial.manual.factId;
  assert.ok(factId);
  assert.deepEqual([initial.manual.bp, initial.manual.casRevision, initial.winner.winningFactId, initial.winner.outcome],
    [5000, 1, factId, 'partial']);

  let pending;
  let attempt = firstAttempt.seq;
  if (reanswer) {
    attempt = (await write(room, run, 'b', { type: 'attempt', i: 0, answer: 'b' })).seq;
    const attempts = evidence(room.db, run, 'Attempt');
    assert.deepEqual(attempts.map(a => [a.seq, a.errata_epoch, JSON.parse(a.payload).body.cmd.answer]),
      [[firstAttempt.seq, 1, 'a'], [attempt, 1, 'b']]);
    assert.deepEqual(one(room.db, run, 'Evaluate'), first);
    const { manual, winner } = await teacherRating(room, attempt, 1, null);
    pending = [manual, winner.status, winner.winningLane, winner.winningFactId];
  }
  const epoch = reanswer ? 1 : 0;
  const bp = reanswer ? 5000 : 10000;
  const outcome = reanswer ? 'partial' : 'correct';
  const command = { type: reanswer ? 'grade' : 'confirm', i: 0, epoch, bp };
  const ack = await write(room, run, 'next', command, teacher);
  const rows = evidence(room.db, run, 'Evaluate');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], first);
  const second = rows[1];
  assert.ok(first.seq < ack.seq && ack.seq < second.seq);
  assert.deepEqual([second.bp, second.errata_epoch, second.skeleton.errataEpoch, second.skeleton.parentSeqs],
    [bp, 1, 1, [attempt]]);
  assert.deepEqual(JSON.parse(second.payload).body, { type: 'Evaluate', attempt, epoch: 1, i: 0 });
  const current = await teacherRating(room, attempt, epoch, bp);
  const committed = snapshot(room.db);
  await room.restart();
  assert.deepEqual(await actions[origin](), receipt);
  assert.deepEqual(await actions.record_verdict(), { factId, casRevision: 1, runSeq: 1 });
  assert.deepEqual(snapshot(room.db), committed);
  assert.deepEqual(await teacherRating(room, attempt, epoch, bp), current);
  const { manual, winner } = current;
  assert.deepEqual({
    pending, page: [manual.operationId, manual.casRevision, manual.bp, manual.outcome],
    portal: [winner.latestCasRevision, winner.status, winner.winningLane, winner.outcome],
    changed: manual.factId !== factId, linked: winner.winningFactId === manual.factId,
  }, {
    pending: reanswer ? [null, 'pending', undefined, undefined] : undefined,
    page: ['next', 2, bp, outcome], portal: [2, 'resolved', 'manual', outcome], changed: true, linked: true,
  });
  assert.ok(manual.factId);
}

for (const origin of ['/write', route, 'record_verdict']) {
  test('P07 ' + origin + ' 首判 5000 后原生确认 10000，重发首判不回写旧评分', async t => {
    await nextRating(await classroom(t), origin, false);
  });
  test('P07 ' + origin + ' 首判 5000 后改答清空旧赢家，再判 5000 只认新答', async t => {
    await nextRating(await classroom(t), origin, true);
  });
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
  assert.deepEqual(marks.map(row => [row.actor_role, row.errata_epoch, row.skeleton.errataEpoch, row.bp]),
    [['deterministic', 1, 1, 10000], ['deterministic', 2, 2, 5000]]);
  const committed = snapshot(room.db);
  const manual = { ...request, grades: [{ ...firstMark, epoch: 1 }] };
  conflict((await room.request(teacher, route, manual, 409)).data);
  assert.deepEqual(await write(room, run, nonce, auto, teacher), first);
  assert.deepEqual(snapshot(room.db), committed);
});
