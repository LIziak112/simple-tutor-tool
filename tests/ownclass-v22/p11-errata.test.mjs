import assert from 'node:assert/strict';
import test from 'node:test';
import { readLockedPaper } from '../../packages/ownclass-l1/assets.mjs';
import { readRunMarks } from '../../packages/ownclass-l3/flow.mjs';
import { events, readView, space, student, teacher } from './fixtures/p05-service-bench.mjs';
import { evidence, one, portal, snapshot, write } from './fixtures/p07-ledger-room.mjs';
import { choice, examRoom, issue, peer, publish, submit, view } from './fixtures/p11-exam.mjs';

const path = '/teacher/errata';
const lock = (room, id) => room.db.prepare('SELECT * FROM snapshot_locks WHERE lock_id=?').get(id);
const items = (room, id) => room.db.prepare('SELECT * FROM snapshot_lock_items WHERE lock_id=? ORDER BY position').all(id);
const version = (room, run) => view(room, run).then(v => v.slots[0].epoch);
const correction = (entityId, descriptor, runs, nonce = 'change') => ({ entityId, descriptor, runs, nonce, slot: 0 });

function frozen(room) {
  return {
    ...snapshot(room.db),
    locks: room.db.prepare('SELECT * FROM snapshot_locks ORDER BY lock_id').all(),
    items: room.db.prepare('SELECT * FROM snapshot_lock_items ORDER BY lock_id,position').all(),
    live: room.db.prepare('SELECT * FROM entities ORDER BY space_id,id').all(),
    revisions: room.db.prepare('SELECT * FROM entity_revisions ORDER BY space_id,id,rev').all(),
  };
}

async function correct(room, body) {
  const { data } = await room.request(teacher, path, body);
  assert.equal(data.ok, true);
  assert.deepEqual(data.results.map(r => r.runId).sort(), body.runs.toSorted());
  return data.results;
}

test('K04 新锁首版为 1，连续三答只改变尝试，手批指向最后一答且不增加细则纪元', async t => {
  const room = await examRoom(t);
  const run = 'attempts';
  room.create(run);
  const original = lock(room, 'lock_manual');
  assert.equal(original.errata_epoch, 1);
  await write(room, run, 'begin', { type: 'begin' });
  const seqs = [];
  for (const answer of ['甲', '乙', '丙']) {
    seqs.push((await write(room, run, 'try_' + seqs.length, { type: 'attempt', i: 0, answer })).seq);
  }
  const epoch = await version(room, run);
  const grade = { type: 'grade', i: 0, epoch, bp: 7400 };
  const ack = await write(room, run, 'current', grade, teacher);
  const first = one(room.db, run, 'Evaluate');
  assert.deepEqual([first.bp, first.skeleton.parentSeqs], [7400, [seqs[2]]]);
  assert.deepEqual(evidence(room.db, run, 'Attempt').map(a => a.seq), seqs);
  assert.ok(seqs[0] < seqs[1] && seqs[1] < seqs[2]);
  const saved = frozen(room);
  await room.restart();
  assert.deepEqual(await write(room, run, 'current', grade, teacher), ack);
  assert.deepEqual(frozen(room), saved);
  assert.deepEqual(lock(room, 'lock_manual'), original);
  const rows = [...evidence(room.db, run, 'Attempt'), one(room.db, run, 'Evaluate')];
  assert.deepEqual(rows.map(r => [r.errata_epoch, r.skeleton.errataEpoch, r.skeleton.revision]),
    [...seqs, first.seq].map(() => [1, 1, original.rev]));
});

// 早期七列锁没有母题绑定。原五元收据没有操作摘要。只在全新临时课堂插入合成历史，
// 不以请求中的 epoch 数值推断存储来源，亦不把新锁改造成旧锁。
function seedLegacy(room) {
  const run = 'history';
  const lockId = 'old_lock';
  const cmd = { type: 'attempt', i: 0, answer: '第一答' };
  const db = room.svc.db;
  db.prepare(`INSERT INTO snapshot_locks(lock_id,space_id,rev,errata_epoch,weights,public,restricted)
    SELECT ?,space_id,rev,0,weights,public,restricted FROM snapshot_locks WHERE lock_id='lock_manual'`).run(lockId);
  const { rev } = db.prepare('SELECT rev FROM snapshot_locks WHERE lock_id=?').get(lockId);
  const phase = 'IN_PROGRESS';
  const state = { phase, published: false, slots: [
    { kind: 'manual', epoch: 0, bp: null, unlocked: false, needs_human_recheck: false, submitted: true },
  ] };
  db.prepare('INSERT INTO run_order(rid) VALUES(?)').run(run);
  db.prepare('INSERT INTO oc_runs(id,space,student,lock,target,state) VALUES(?,?,?,?,?,?)')
    .run(run, space, student, lockId, JSON.stringify([space, student, 'q_manual']), JSON.stringify(state));
  const envelope = { authority: 'student', exposure: 0, ai: 0, container: 'assignment' };
  const skeleton = {
    schemaVersion: 2, kind: 'Attempt', spaceId: space, slot: 0, errataEpoch: 0,
    graderId: null, ruleVersion: null, parentSeqs: [],
    envelope: { ...envelope, authorityWeight: 1, outputForm: 'constructed', studentFlag: null }, revision: rev,
  };
  const payload = { body: { cmd, dispatch: [], snapshot: { rev: 0, text: '' }, round: { rev: 0, text: '' } }, envelope };
  const { lastInsertRowid: seq } = db.prepare(`INSERT INTO causal_events
    (event_id,lock_id,event_space,actor_role,errata_epoch,concept_ids,occurred_at,recorded_at,skeleton_json,payload)
    VALUES('history_attempt',?,?,'student',0,'[]',1700000000000,1700000000001,?,?)`)
    .run(lockId, space, JSON.stringify(skeleton), JSON.stringify(payload));
  db.prepare('INSERT INTO event_links(seq,run,actor) VALUES(?,?,?)').run(seq, run, student);
  db.prepare('INSERT INTO oc_marks(run,seq,slot,attempt,epoch,human) VALUES(?,?,0,NULL,0,0)').run(run, seq);
  const key = JSON.stringify([space, 'student', student, run, 'again']);
  const ack = { seq, phase };
  db.prepare('INSERT INTO oc_commands(k,body,ack) VALUES(?,?,?)').run(key, JSON.stringify(cmd), JSON.stringify(ack));
  return { run, lockId, cmd, ack };
}

test('K04 旧 0 锁逻辑读取为 1，原始行、作答与旧回执在重启和重发后保持原字节', async t => {
  const room = await examRoom(t);
  const { run, lockId, cmd, ack } = seedLegacy(room);
  const raw = () => ({
    lock: lock(room, lockId), events: events(room.db, run),
    marks: room.db.prepare('SELECT * FROM oc_marks WHERE run=? ORDER BY seq').all(run),
    receipts: room.db.prepare('SELECT * FROM oc_commands WHERE k=?').all(JSON.stringify([space, 'student', student, run, 'again'])),
  });
  const before = raw();
  assert.deepEqual([before.lock.errata_epoch, items(room, lockId), before.events[0].errata_epoch,
    before.receipts[0].operation_key], [0, [], 0, null]);
  await room.restart();
  assert.deepEqual(await write(room, run, 'again', cmd), ack);
  assert.deepEqual(readRunMarks(room.db, run).map(mark => mark.seq), [ack.seq]);
  const paper = readLockedPaper(room.db, space, lockId);
  assert.equal(paper.revision, before.lock.rev);
  assert.deepEqual(raw(), before);
  assert.equal(paper.errataEpoch, 1);
});

async function sharedPaper(room, composite) {
  const child = choice('选择符合条件的数。');
  const parent = {
    type: 'lecture', stemMd: '共同母题',
    manifest: { items: [{ id: 'local_1', entityId: 'shared', order: 0, weightBp: 10000 }] },
  };
  const entityId = composite ? 'worksheet' : 'shared';
  const children = composite ? [{ id: 'shared', descriptor: child }] : [];
  await issue(room, entityId, composite ? parent : child, [['A1'], ['A2', peer]], { tag: 'A', children });
  await issue(room, entityId, null, [['B']], { tag: 'B' });
  await issue(room, 'control', choice('另一题。'), [['C']], { tag: 'C' });
  for (const [run, id, index] of [['A1', student, 1], ['A2', peer, 0], ['B', student, 1], ['C', student, 1]]) {
    await submit(room, run, [index], id);
    await publish(room, run);
    assert.equal((await view(room, run, id)).score, index === 1 ? 10000 : 0);
  }
  return correction('shared', choice(child.stemMd, 0), ['A1', 'A2']);
}

function releaseHistory(room, run) {
  return events(room.db, run).map(r => [JSON.parse(r.skeleton_json).kind, r.bp])
    .filter(([kind]) => ['Govern.RunReleased', 'Govern.RunUnpublished'].includes(kind));
}

async function controls(room) {
  return Promise.all(['B', 'C'].map(async run => ({
    events: events(room.db, run), student: await view(room, run, student), teacher: await view(room, run),
    paper: lock(room, 'lock_' + run), items: items(room, 'lock_' + run),
  })));
}

for (const composite of [false, true]) {
  test('K04 ' + (composite ? '复合卷子题' : '单题') + '只改 A，按两人的原答重判并各再放榜一次', async t => {
    const room = await examRoom(t);
    const body = await sharedPaper(room, composite);
    const original = lock(room, 'lock_A');
    const bindings = items(room, 'lock_A');
    const before = await controls(room);
    const initial = body.runs.map(run => one(room.db, run, 'Attempt'));
    const receipt = await correct(room, body);
    room.svc.core.drain();
    assert.deepEqual(await controls(room), before);
    assert.deepEqual([lock(room, 'lock_A'), items(room, 'lock_A')], [original, bindings]);
    const scores = await Promise.all([[student, 'A1'], [peer, 'A2']].map(async ([id, run]) => {
      const v = await view(room, run, id);
      return [v.phase, v.effectiveReleased, v.score];
    }));
    assert.deepEqual(scores, [['RELEASED', true, 0], ['RELEASED', true, 10000]]);
    const revisions = room.db.prepare('SELECT lock_id FROM snapshot_locks WHERE errata_epoch=2').all();
    assert.ok(revisions.length > 0);
    for (const { lock_id } of revisions) {
      const paper = readLockedPaper(room.db, space, lock_id);
      assert.deepEqual([paper.weights, paper.items[0].restricted.answers], [[10000], { kind: 'choice', index: 0 }]);
    }
    for (const [i, run] of body.runs.entries()) {
      const [oldBp, bp] = i === 0 ? [10000, 0] : [0, 10000];
      assert.deepEqual(one(room.db, run, 'Attempt'), initial[i]);
      const grades = evidence(room.db, run, 'Evaluate');
      assert.deepEqual(grades.map(r => [r.bp, r.errata_epoch, r.skeleton.errataEpoch, r.actor_role, r.skeleton.parentSeqs]), [
        [oldBp, 1, 1, 'deterministic', [initial[i].seq]], [bp, 2, 2, 'deterministic', [initial[i].seq]],
      ]);
      assert.deepEqual(releaseHistory(room, run), [
        ['Govern.RunReleased', oldBp], ['Govern.RunUnpublished', null], ['Govern.RunReleased', bp],
      ]);
      const withdrawal = one(room.db, run, 'Govern.RunUnpublished');
      assert.ok(withdrawal.seq < grades[1].seq && grades[1].seq < evidence(room.db, run, 'Govern.RunReleased')[1].seq);
    }
    const committed = frozen(room);
    await room.restart();
    assert.deepEqual(await correct(room, body), receipt);
    assert.deepEqual(frozen(room), committed);
    assert.deepEqual(await controls(room), before);
  });
}

test('K04 不能用 newAutoBp 把两个不同作答统一改成 2700，拒绝后原成绩和原锁不动', async t => {
  const room = await examRoom(t);
  const body = await sharedPaper(room, false);
  const saved = frozen(room);
  // 既有夹具会把非预期 HTTP 状态作为断言错误抛出。仅认可明确的业务拒绝。
  let rejected = false;
  try {
    await room.request(teacher, path, { ...body, newAutoBp: 2700 });
  } catch (error) {
    if (error.code !== 'ERR_ASSERTION' || error.expected !== 200 || ![400, 403, 409, 422].includes(error.actual)) throw error;
    rejected = true;
  }
  const scores = [(await view(room, 'A1', student)).score, (await view(room, 'A2', peer)).score];
  assert.deepEqual({ rejected, scores }, { rejected: true, scores: [10000, 0] });
  assert.deepEqual(frozen(room), saved);
});

test('K04 勘误同号异文冲突，不能越过既有收据改动母题', async t => {
  const room = await examRoom(t);
  const body = await sharedPaper(room, false);
  const receipt = await correct(room, body);
  const saved = frozen(room);
  const changed = { ...body, descriptor: choice('改成其他题干。', 1) };
  const { data } = await room.request(teacher, path, changed, 409);
  assert.equal(data.error.code, 'WORKFLOW_MUTATION_CONFLICT');
  assert.deepEqual(frozen(room), saved);
  assert.deepEqual(await correct(room, body), receipt);
  assert.deepEqual(frozen(room), saved);
});

function awaiting(stemMd) {
  return { type: 'choice', stemMd, options: ['1', '2'] };
}

for (const pending of [false, true]) {
  for (const phase of ['IN_PROGRESS', 'LOCKED_EXPIRED', 'SUBMITTED_FROZEN']) {
    test('K04 ' + phase + (pending ? ' 在途' : ' 已判') + '的自动槽重判原作答并舍弃旧包', async t => {
      const room = await examRoom(t);
      const run = 'work';
      const stem = '选择符合条件的一项。';
      await issue(room, 'current', pending ? awaiting(stem) : choice(stem), [[run]]);
      await submit(room, run, [0], student, phase === 'SUBMITTED_FROZEN');
      if (phase === 'LOCKED_EXPIRED') await write(room, run, 'time', { type: 'expire' }, teacher);
      const previous = await view(room, run);
      const protocol = previous.slots[0].epoch;
      assert.deepEqual([previous.phase, previous.slots[0].submitted, previous.slots[0].bp], [phase, true, pending ? null : 0]);
      const attempt = one(room.db, run, 'Attempt');
      assert.equal(evidence(room.db, run, 'Evaluate').length, pending ? 0 : 1);
      await correct(room, correction('current', choice(stem, 0), [run]));
      room.svc.core.drain();
      const fresh = evidence(room.db, run, 'Evaluate');
      const current = await view(room, run);
      await write(room, run, 'late', { type: 'grade', i: 0, epoch: protocol, bp: 2700 }, teacher);
      assert.deepEqual(evidence(room.db, run, 'Evaluate'), fresh);
      assert.deepEqual(one(room.db, run, 'Attempt'), attempt);
      assert.deepEqual(releaseHistory(room, run), []);
      assert.deepEqual([current.phase, current.slots[0].bp], [phase, 10000]);
      assert.equal(fresh.length, pending ? 1 : 2);
      const mark = fresh.at(-1);
      assert.deepEqual([mark.errata_epoch, mark.skeleton.errataEpoch, mark.actor_role, mark.skeleton.parentSeqs, mark.bp],
        [2, 2, 'deterministic', [attempt.seq], 10000]);
      const after = await view(room, run);
      assert.deepEqual([after.phase, after.slots[0].bp], [phase, 10000]);
      if (phase === 'LOCKED_EXPIRED') assert.equal(after.slots[0].unlocked, current.slots[0].unlocked);
    });
  }
}

test('K04 勘误后暂无答案时撤榜，旧包不能恢复成绩，补齐细则后只再放榜一次', async t => {
  const room = await examRoom(t);
  const run = 'withdraw';
  const stem = '选择正确的一项。';
  await issue(room, 'problem', choice(stem), [[run]]);
  await submit(room, run, [1]);
  await publish(room, run);
  const old = await version(room, run);
  assert.equal((await view(room, run, student)).score, 10000);
  const wait = correction('problem', awaiting(stem), [run]);
  const ack = await correct(room, wait);
  assert.deepEqual(await correct(room, wait), ack);
  const initial = one(room.db, run, 'Evaluate');
  await write(room, run, 'old_packet', { type: 'grade', i: 0, epoch: old, bp: 9000 }, teacher);
  assert.deepEqual(one(room.db, run, 'Evaluate'), initial);
  const studentView = await view(room, run, student);
  assert.deepEqual([studentView.phase, studentView.score, studentView.effectiveReleased],
    ['SUBMITTED_FROZEN', undefined, false]);
  assert.deepEqual(releaseHistory(room, run), [['Govern.RunReleased', 10000], ['Govern.RunUnpublished', null]]);
  await room.restart();
  const next = correction('problem', choice(stem, 0), [run], 'resolve');
  const receipt = await correct(room, next);
  assert.deepEqual(await correct(room, next), receipt);
  assert.deepEqual(releaseHistory(room, run), [
    ['Govern.RunReleased', 10000], ['Govern.RunUnpublished', null], ['Govern.RunReleased', 0],
  ]);
  assert.deepEqual(evidence(room.db, run, 'Evaluate').map(r => [r.errata_epoch, r.bp]), [[1, 10000], [3, 0]]);
  assert.equal((await view(room, run, student)).score, 0);
});

test('K04 仅手批命中勘误仍保留 6800，未撤榜，教师名册明确标记复核', async t => {
  const room = await examRoom(t);
  const run = 'manual';
  room.create(run);
  await write(room, run, 'begin', { type: 'begin' });
  await write(room, run, 'answer', { type: 'attempt', i: 0, answer: '等量关系。' });
  await write(room, run, 'seal', { type: 'seal' });
  const grade = { type: 'grade', i: 0, bp: 6800, epoch: await version(room, run) };
  await write(room, run, 'manual', grade, teacher);
  await publish(room, run);
  const mark = one(room.db, run, 'Evaluate');
  const original = lock(room, 'lock_manual');
  const descriptor = { ...JSON.parse(original.restricted), answers: { kind: 'response', referenceMd: '补充等式性质。' } };
  await correct(room, correction('q_manual', descriptor, [run]));
  const current = await view(room, run);
  const { data: roster } = await room.request(teacher, '/cohort/roster', { cohort: 'cohort_manual' });
  assert.deepEqual(roster.entries.map(r => [r.runId, r.phase, r.score, r.needsHumanRecheck]), [[run, 'RELEASED', 6800, true]]);
  assert.equal(roster.counts.needsHumanRecheck, 1);
  assert.deepEqual([current.phase, current.score, current.needsHumanRecheck, current.slots[0].needsHumanRecheck],
    ['RELEASED', 6800, true, true]);
  assert.equal((await view(room, run, student)).score, 6800);
  assert.deepEqual(releaseHistory(room, run), [['Govern.RunReleased', 6800]]);
  assert.deepEqual(one(room.db, run, 'Evaluate'), mark);
  assert.deepEqual(lock(room, 'lock_manual'), original);
});

test('K04 自动槽已有教师覆盖时新规则只替换自动分，旧人工半分保留并标复核', async t => {
  const room = await examRoom(t);
  const run = 'mixed';
  const stem = '选择合理的答案。';
  await issue(room, 'mixed_target', choice(stem), [[run]]);
  await submit(room, run, [1]);
  const [delivery] = (await readView(room, run, teacher)).nodes.node_0.attempts[0].deliveries;
  await portal(room, {
    kind: 'record_verdict', action: 'assert', runId: run, operationId: 'manual',
    target: { scope: 'slot', deliveryId: delivery.factId, slotId: delivery.entries[0].slotId },
    lane: 'manual', outcome: 'partial', expectedRevision: 'append_only',
  }, teacher);
  await publish(room, run);
  assert.equal((await view(room, run, student)).score, 5000);
  const prior = evidence(room.db, run, 'Evaluate');
  assert.deepEqual(prior.map(m => [m.actor_role, m.bp]), [['deterministic', 10000], ['teacher', 5000]]);
  await correct(room, correction('mixed_target', choice(stem, 0), [run]));
  const v = await view(room, run);
  assert.deepEqual([v.phase, v.score, v.slots[0].bp, v.needsHumanRecheck], ['RELEASED', 5000, 5000, true]);
  const grades = evidence(room.db, run, 'Evaluate');
  assert.deepEqual(grades.slice(0, 2), prior);
  assert.deepEqual(grades.slice(2).map(g => [g.actor_role, g.errata_epoch, g.bp]), [['deterministic', 2, 0]]);
});
