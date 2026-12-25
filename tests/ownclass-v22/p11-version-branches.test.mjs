import assert from 'node:assert/strict';
import test from 'node:test';
import { appendLockedRevision, lock, readLockedPaper, save } from '../../packages/ownclass-l1/assets.mjs';
import { append, readEvent, redact } from '../../packages/ownclass-l2/kernel.mjs';
import { readRunSettlement } from '../../packages/ownclass-l3/flow.mjs';
import { governanceInput } from './fixtures/p05-contracts.mjs';
import { space, student, teacher } from './fixtures/p05-service-bench.mjs';
import { openPaper, sha256 } from './fixtures/p06-storage.mjs';
import { evidence, owner } from './fixtures/p07-ledger-room.mjs';
import { choice, examRoom, issue, peer, publish, submit, view } from './fixtures/p11-exam.mjs';

const book = {
  type: 'lecture', stemMd: '两道选择题',
  manifest: { items: [
    { id: 'left', order: 0, entityId: 'left_q', weightBp: 5000 },
    { id: 'right', order: 1, entityId: 'right_q', weightBp: 5000 },
  ] },
};
const questions = [choice('选第一个数。'), choice('选第二个数。')];
const children = book.manifest.items.map(({ entityId }, i) => ({ id: entityId, descriptor: questions[i] }));
const weights = [5000, 5000];
const revised = choice('左题修订。', 0);
const next = choice('左题再次修订。', 1);
const other = choice('右题修订。', 0);

function books(t) {
  const { db, reader } = openPaper(t);
  for (const { id, descriptor } of children) save(db, space, id, descriptor);
  save(db, space, 'book', book);
  for (const key of ['A', 'B']) lock(db, space, 'book', space, key, weights);
  const revise = (lockId, slot, descriptor, prior = null) => appendLockedRevision(db, {
    lockId, spaceId: space, slot, entityId: children[slot].id, descriptor, previousVersionId: prior,
  });
  const a2 = revise('A', 0, revised);
  const b2 = revise('B', 0, revised);
  const a3 = revise('A', 0, next, a2.versionId);
  const side = revise('A', 0, choice('左题另一修订。', 0));
  const right = revise('A', 1, other);
  assert.equal(a2.revision, b2.revision);
  assert.notEqual(a2.versionId, b2.versionId);
  assert.deepEqual([a2.errataEpoch, b2.errataEpoch, a3.errataEpoch, side.errataEpoch, right.errataEpoch], [2, 2, 3, 2, 2]);
  return { db, reader, a2, b2, a3, side, right };
}

const correction = (version, lockId = 'A', slot = 0) => governanceInput({ version, lockId, slot, spaceId: space });
const rows = db => db.prepare('SELECT * FROM causal_events ORDER BY seq').all();

test('K04 同形两锁可各自勘误，左题连续两版与右题独立一版，原卷原文不变', t => {
  const { db, reader, a2, b2, a3, right } = books(t);
  for (const [version, key, slot] of [[a2, 'A', 0], [b2, 'B', 0], [right, 'A', 1], [a3, 'A', 0]]) {
    const input = correction(version, key, slot);
    const seq = append(db, input);
    const event = readEvent(reader, seq);
    assert.equal(event.skeleton.eventId, input.eventId);
    assert.equal(event.skeleton.revision, sha256(JSON.stringify(book)));
    assert.deepEqual(event.payload.body, {
      type: 'Govern.Errata', i: slot, epoch: version.errataEpoch, revision: version.revision,
    });
  }
  const paper = readLockedPaper(reader, space, 'A', { versions: [a3.versionId, right.versionId] });
  assert.deepEqual(paper.items.map(i => [i.slotId, i.errataEpoch, i.restricted]), [['left', 3, next], ['right', 2, other]]);
  assert.deepEqual(readLockedPaper(reader, space, 'B', { versions: [b2.versionId, null] }).items.map(i => i.restricted),
    [revised, questions[1]]);
  for (const key of ['A', 'B']) {
    const original = readLockedPaper(reader, space, key);
    assert.deepEqual(original.restricted, book);
    assert.deepEqual(original.items.map(i => i.restricted), questions);
  }
});

for (const [title, invalid] of [
  ['甲锁不能借同修订的乙版', ({ b2 }) => correction(b2)],
  ['乙锁不能借甲版', ({ a2 }) => correction(a2, 'B')],
  ['左题勘误不能登记为右题', ({ a2 }) => correction(a2, 'A', 1)],
  ['第二版不能冒充原始锁登记第三版', ({ a2, a3 }) => correction(a3, a2.versionId)],
  ['同一勘误版本不能同时充当来源锁', ({ a2 }) => correction(a2, a2.versionId)],
  ['正文不能指向同锁另一支的修订', ({ a2, side }) => correction({ ...a2, revision: side.revision })],
  ['上代尚无治理事实不能直接登记第三版', ({ a3 }) => correction(a3)],
  ['同槽的旁支治理不能证明第三版的上代', ({ db, side, a3 }) => {
    append(db, correction(side));
    return correction(a3);
  }],
]) {
  test('K04 ' + title + '，拒绝后仍能落正确的勘误', t => {
    const fixture = books(t);
    const { db, reader, a2 } = fixture;
    const input = invalid(fixture);
    const before = rows(reader);
    assert.throws(() => append(db, input), { message: 'EVENT_CONFLICT' });
    assert.deepEqual(rows(reader), before);
    const valid = correction(a2);
    const seq = append(db, valid);
    assert.equal(readEvent(reader, seq).skeleton.eventId, valid.eventId);
  });
}

const runs = ['first_run', 'second_run'];

async function sharedClass(t) {
  const room = await examRoom(t);
  await issue(room, 'book', book, [[runs[0]], [runs[1], peer]], { children, weights });
  for (const [i, id] of [student, peer].entries()) {
    await submit(room, runs[i], [i, 1], id);
    await publish(room, runs[i]);
    assert.equal((await view(room, runs[i], id)).score, [5000, 10000][i]);
  }
  return room;
}

function slots(db, id) {
  return JSON.parse(db.prepare('SELECT state FROM oc_runs WHERE id=?').get(id).state).slots;
}

async function correct(room, nonce, selected, slot, descriptor) {
  const { data } = await room.request(teacher, '/teacher/errata', {
    nonce, runs: selected, slot, entityId: children[slot].id, descriptor,
  });
  assert.equal(data.ok, true);
  assert.deepEqual(data.results.map(row => row.runId), selected);
  const versions = selected.map(id => slots(room.db, id)[slot].versionId);
  assert.ok(versions[0]);
  assert.equal(new Set(versions).size, 1);
  return versions[0];
}

test('K04 同批两人共用左题连续修订，第二人独立改右题，擦除勘误正文重启仍可复核', async t => {
  const room = await sharedClass(t);
  const first = await correct(room, 'first', runs, 0, revised);
  const right = await correct(room, 'right', [runs[1]], 1, other);
  assert.deepEqual(runs.map(id => readRunSettlement(room.db, owner, id).score), [10000, 0]);
  const second = await correct(room, 'second', runs, 0, next);
  assert.equal(new Set([first, right, second]).size, 3);
  const before = runs.map(id => evidence(room.db, id, 'Govern.Errata'));
  for (const [index, facts] of before.entries()) {
    const expected = index ? [[0, 2, first], [1, 2, right], [0, 3, second]] : [[0, 2, first], [0, 3, second]];
    assert.deepEqual(facts.map(r => [r.skeleton.slot, r.errata_epoch, r.event_id.split(':')[1]]), expected);
    for (const fact of facts) {
      assert.ok(fact.payload);
      redact(room.svc.db, fact.event_id);
    }
  }
  await room.restart();
  for (const [i, id] of runs.entries()) {
    assert.deepEqual(slots(room.db, id).map(s => s.versionId ?? null), [second, i ? right : null]);
    const settled = readRunSettlement(room.db, owner, id);
    assert.deepEqual(settled.slots.map(s => s.bp), i ? [10000, 0] : [0, 10000]);
    assert.equal((await view(room, id, i ? peer : student)).score, 5000);
    assert.deepEqual(evidence(room.db, id, 'Govern.Errata'), before[i].map(row => ({ ...row, payload: null })));
    for (const fact of before[i]) assert.equal(readEvent(room.db, fact.seq).skeleton.eventId, fact.event_id);
  }
});

for (const [title, tamper] of [
  ['当前场次借用另一人已生效的同槽同代版本', (db, version) => db.prepare(
    "UPDATE oc_runs SET state=json_set(state,'$.slots[0].versionId',?) WHERE id=?",
  ).run(version, runs[0])],
  ['把同代旁支的治理事实也挂到当前场次', (db, version, seq) => db.prepare(
    'UPDATE event_links SET run=? WHERE seq=? AND run=?',
  ).run(runs[0], seq, runs[1])],
]) {
  test('K04 ' + title + '时拒绝结算，恢复后两场均可复读', async t => {
    const room = await sharedClass(t);
    const left = await correct(room, 'first', [runs[0]], 0, revised);
    const side = await correct(room, 'side', [runs[1]], 0, choice('同一母题另一份勘误。', 1));
    assert.notEqual(left, side);
    const [first, second] = runs.map(id => evidence(room.db, id, 'Govern.Errata').at(-1));
    assert.deepEqual([first.lock_id, first.errata_epoch, first.skeleton.slot],
      [second.lock_id, second.errata_epoch, second.skeleton.slot]);
    assert.deepEqual([first.event_id.split(':')[1], second.event_id.split(':')[1]], [left, side]);
    const db = room.svc.db;
    const before = runs.map(id => readRunSettlement(db, owner, id));
    assert.deepEqual(before.map(s => s.score), [10000, 10000]);
    db.exec('SAVEPOINT wrong_branch');
    try {
      assert.equal(tamper(db, side, second.seq).changes, 1);
      assert.throws(() => readRunSettlement(db, owner, runs[0]), { message: 'EVENT_CONFLICT' });
    } finally {
      db.exec('ROLLBACK TO wrong_branch; RELEASE wrong_branch');
      assert.deepEqual(runs.map(id => readRunSettlement(db, owner, id)), before);
    }
  });
}
