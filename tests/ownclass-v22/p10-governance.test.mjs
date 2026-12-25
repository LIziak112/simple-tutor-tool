import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import Database from 'better-sqlite3';
import { append, buildSkeleton, install, lock, readEvent, save } from '../../packages/ownclass-l2/kernel.mjs';
import {
  createHistory, governanceInput, insertOldEvent, oldSkeleton, question, sample, writeInput,
} from './fixtures/p05-contracts.mjs';

const occurred = 1700000000123;
const teacher = { authority: 'teacher', exposure: 0, ai: 0, container: 'assignment' };
const rows = db => db.prepare('SELECT * FROM causal_events ORDER BY seq').all();

function ledger(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  install(db);
  save(db, 'space1', 'q1', question);
  lock(db, 'space1', 'q1', 'space1', 'lock1', [10000]);
  return db;
}

function graded(t) {
  const db = ledger(t);
  const answer = writeInput(buildSkeleton, 'Attempt', { ...sample('Attempt'), errataEpoch: 1 });
  const attempt = append(db, { ...answer, errataEpoch: 1, eventId: 'evt:' + randomUUID() });
  function grade(authority, bp) {
    const envelope = { ...teacher, authority };
    const graderId = authority === 'teacher' ? 'ownclass.teacher-rubric' : 'ownclass.deterministic-v22';
    const ruleVersion = '2.2.0';
    return append(db, {
      eventId: 'evt:' + randomUUID(), lockId: 'lock1', spaceId: 'space1', actorRole: authority,
      errataEpoch: 1, occurred, conceptIds: [], bp, graderId, ruleVersion,
      skeleton: buildSkeleton({
        kind: 'Evaluate', spaceId: 'space1', slot: 0, errataEpoch: 1, parentSeqs: [attempt], graderId, ruleVersion, envelope,
      }),
      payload: JSON.stringify({ body: { type: 'Evaluate', i: 0, epoch: 1, attempt }, envelope }),
    });
  }
  const auto = grade('deterministic', 7000);
  const first = grade('teacher', 3000);
  const last = grade('teacher', 5000);
  assert.deepEqual([auto, first, last].map(seq => {
    const { parentSeqs, bp, actorRole } = readEvent(db, seq).skeleton;
    return [parentSeqs, bp, actorRole];
  }), [[[attempt], 7000, 'deterministic'], [[attempt], 3000, 'teacher'], [[attempt], 5000, 'teacher']]);
  return { db, auto, first, last };
}

function rejected(db, input) {
  const before = rows(db);
  assert.throws(() => append(db, input), { message: 'EVENT_CONFLICT' });
  assert.deepEqual(rows(db), before);
}

test('K11 只按手批相反次序撤 5000 和 3000，保留原自动评价 7000', t => {
  const { db, auto, first, last } = graded(t);
  const before = rows(db);
  for (const parent of [last, first]) {
    const seq = append(db, governanceInput({ parent }));
    const { skeleton } = readEvent(db, seq);
    assert.deepEqual([skeleton.kind, skeleton.parentSeqs, skeleton.bp], ['Govern.VerdictRevoked', [parent], null]);
  }
  const committed = rows(db);
  assert.deepEqual(committed.slice(0, before.length), before);
  const removed = committed.slice(before.length).flatMap(row => JSON.parse(row.skeleton_json).parentSeqs);
  assert.deepEqual(removed, [last, first]);
  assert.deepEqual(committed.filter(row => row.bp !== null && !removed.includes(row.seq)).map(row => [row.seq, row.bp]),
    [[auto, 7000]]);
  rejected(db, governanceInput({ parent: auto }));
});

test('K11 不可跳过最新手批直接撤旧裁决，拒绝后原事件号仍可指向当前裁决', t => {
  const { db, first, last } = graded(t);
  const skipped = governanceInput({ parent: first });
  rejected(db, skipped);
  const valid = governanceInput({ parent: last });
  const seq = append(db, { ...valid, eventId: skipped.eventId });
  assert.deepEqual(readEvent(db, seq).skeleton.parentSeqs, [last]);
});

test('K11 另一个事件号不能重复撤回同一手批，下一笔只能撤剩余手批', t => {
  const { db, first, last } = graded(t);
  const seq = append(db, governanceInput({ parent: last }));
  assert.deepEqual(readEvent(db, seq).skeleton.parentSeqs, [last]);
  rejected(db, governanceInput({ parent: last }));
  const next = append(db, governanceInput({ parent: first }));
  assert.deepEqual(readEvent(db, next).skeleton.parentSeqs, [first]);
});

function extension(newDeadlineMs) {
  const cmd = { type: 'extend' };
  if (newDeadlineMs !== undefined) cmd.newDeadlineMs = newDeadlineMs;
  return {
    eventId: 'evt:' + randomUUID(), lockId: 'lock1', spaceId: 'space1', actorRole: 'teacher', occurred, bp: null,
    conceptIds: [], skeleton: buildSkeleton({ kind: 'Govern', spaceId: 'space1', envelope: teacher }),
    payload: JSON.stringify({ body: { cmd, dispatch: [] }, envelope: teacher }),
  };
}

test('K07 延期必须晚于事件发生时间，拒绝后同号改为下一毫秒可写', t => {
  const db = ledger(t);
  const same = extension(occurred);
  rejected(db, same);
  const seq = append(db, { ...extension(occurred + 1), eventId: same.eventId });
  assert.equal(readEvent(db, seq).payload.body.cmd.newDeadlineMs, occurred + 1);
});

test('K07 旧延期无新期限仍按原文可查，新期限只允许在原生版本中写入', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  createHistory(db, 1);
  const old = {
    actorRole: 'teacher', spaceId: 'space1',
    skeleton: oldSkeleton({
      kind: 'Govern', spaceId: 'space1',
      envelope: { ...teacher, authorityWeight: 9, outputForm: 'constructed', studentFlag: null },
    }),
  };
  const original = insertOldEvent(db, 'original', extension().payload, old);
  const illegal = insertOldEvent(db, 'illegal', extension(occurred + 1).payload, old);
  const before = rows(db);
  install(db);
  const added = append(db, extension(occurred + 1));
  const current = append(db, extension());
  for (const [seq, version, cmd] of [
    [original, 1, { type: 'extend' }], [added, 2, { type: 'extend', newDeadlineMs: occurred + 1 }],
    [current, 2, { type: 'extend' }],
  ]) {
    const event = readEvent(db, seq);
    assert.equal(event.sourceVersion, version);
    assert.deepEqual(event.payload.body.cmd, cmd);
  }
  assert.throws(() => readEvent(db, illegal), { message: 'EVENT_SHAPE' });
  assert.deepEqual(rows(db).slice(0, 2), before);
});
