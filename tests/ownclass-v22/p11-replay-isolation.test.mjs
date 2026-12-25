import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { replay } from '../../apps/server/v22/replay.mjs';
import { lock, save } from '../../packages/ownclass-l1/assets.mjs';
import { events, space, student, teacher } from './fixtures/p05-service-bench.mjs';
import { evidence, owner, snapshot } from './fixtures/p07-ledger-room.mjs';
import { choice, examRoom, issue, peer, publish, submit, view } from './fixtures/p11-exam.mjs';

const path = '/teacher/errata';
const a = 'target_alpha';
const b = 'target_beta';
const other = 'not_selected';
const entityId = 'chapter';
const nonce = 'original_batch';
const body = { entityId, slot: 0, runs: [b, a], descriptor: choice('三减二是多少？', 0), nonce };
const frozen = 'SUBMITTED_FROZEN';
const expected = [
  { runId: b, phaseAfterErrata: frozen, immediateAckPhase: frozen },
  { runId: a, phaseAfterErrata: 'RELEASED', immediateAckPhase: frozen },
];

function state(db) {
  return {
    ...snapshot(db),
    order: db.prepare('SELECT * FROM run_order ORDER BY seq').all(),
    locks: db.prepare('SELECT * FROM snapshot_locks ORDER BY lock_id').all(),
    items: db.prepare('SELECT * FROM snapshot_lock_items ORDER BY lock_id,position').all(),
    revisions: db.prepare('SELECT * FROM entity_revisions ORDER BY space_id,id,rev').all(),
  };
}

function erase(room, namespaceId, scope) {
  room.svc.stores.store.append({ namespaceId, eraseOpId: randomUUID(), scope });
  replay(room.svc.stores);
}

async function setup(t) {
  const room = await examRoom(t);
  await issue(room, entityId, choice('三减一是多少？'), [[a], [b, peer], [other]]);
  await submit(room, a, [1]);
  await publish(room, a);
  await submit(room, b, [0], peer);
  await submit(room, other, [1]);
  await publish(room, other);
  return room;
}

async function correct(room, command = body) {
  const { data } = await room.request(teacher, path, command);
  assert.equal(data.ok, true);
  assert.ok(Number.isFinite(data.elapsedMs) && data.elapsedMs >= 0);
  return data.results;
}

async function unchanged(room, action) {
  const before = state(room.db);
  await action();
  assert.deepEqual(state(room.db), before);
}

async function rejected(room, command, status, actor = teacher) {
  await unchanged(room, async () => {
    const { data } = await room.request(actor, path, command, status);
    assert.equal(data?.results, undefined);
    if (status === 409) assert.equal(data.error.code, 'WORKFLOW_MUTATION_CONFLICT');
  });
}

test('K04 原批次只重放获准的两场与当时的状态，放榜、新增场次、重启均不能改动旧收据', async t => {
  const room = await setup(t);
  const untouched = events(room.db, other);
  await rejected(room, body, 403, student);
  assert.deepEqual(await correct(room), expected);
  assert.deepEqual(events(room.db, other), untouched);
  for (const [id, scores] of [[a, [10000, 0]], [b, [0, 10000]]]) {
    assert.deepEqual(evidence(room.db, id, 'Evaluate').map(row => row.bp), scores);
    assert.equal(evidence(room.db, id, 'Govern.Errata').length, 1);
  }
  const receipts = room.db.prepare("SELECT * FROM oc_commands WHERE json_extract(body,'$.type')='errata'").all();
  assert.equal(receipts.length, 1);
  const [receipt] = receipts;
  assert.deepEqual(JSON.parse(receipt.ack), expected.map(({ phaseAfterErrata, immediateAckPhase }) =>
    ({ phaseAfterErrata, immediateAckPhase })));
  for (const value of [a, b, other, student, peer, body.descriptor.stemMd]) {
    assert.equal(JSON.stringify(receipt).includes(value), false);
  }
  await publish(room, b);
  assert.equal((await view(room, b, peer)).score, 10000);
  const added = 'new_run';
  room.svc.core.create(owner, added, peer, 'lock_chapter', entityId, ['auto'], { cohortId: 'class_chapter' });
  for (const runs of [[a, b], [b], [b, other], [b, a, added]]) {
    await rejected(room, { ...body, runs }, 409);
  }
  await rejected(room, { ...body, runs: [a, a] }, 403);
  await unchanged(room, async () => assert.deepEqual(await correct(room), expected));
  await room.restart();
  await unchanged(room, async () => assert.deepEqual(await correct(room), expected));
  assert.equal((await view(room, b, peer)).phase, 'RELEASED');
  assert.deepEqual(events(room.db, other), untouched);
  assert.deepEqual(events(room.db, added), []);
});

test('K04 删除目标及同名同人同锁重建均不能认领旧批次，只有全新操作能命中新场次', async t => {
  const room = await setup(t);
  assert.deepEqual(await correct(room), expected);
  const order = () => room.db.prepare('SELECT seq FROM run_order WHERE rid=?').get(b)?.seq;
  const old = order();
  const surviving = events(room.db, a);
  erase(room, space, { kind: 'run', runId: b });
  assert.equal(order(), undefined);
  await rejected(room, body, 403);
  await room.restart();
  await rejected(room, body, 403);
  room.svc.core.create(owner, b, peer, 'lock_chapter', entityId, ['auto'], { cohortId: 'class_chapter' });
  assert.ok(order() > old);
  await rejected(room, body, 403);
  await room.restart();
  await rejected(room, body, 403);
  assert.deepEqual(events(room.db, b), []);
  assert.deepEqual(events(room.db, a), surviving);
  assert.deepEqual(await correct(room, { ...body, nonce: 'new_batch', runs: [b] }),
    [{ runId: b, phaseAfterErrata: 'NOT_STARTED', immediateAckPhase: 'NOT_STARTED' }]);
  assert.equal(evidence(room.db, b, 'Govern.Errata').length, 1);
  assert.deepEqual(evidence(room.db, b, 'Evaluate'), []);
  assert.deepEqual(events(room.db, a), surviving);
  await rejected(room, body, 403);
});

test('K04 跨空间混批整批拒绝，整空间删除后旧令不能返回旧结果或重新生成评价', async t => {
  const room = await setup(t);
  const area = 'separate_class';
  const grader = { space: area, role: 'teacher', id: 'second_teacher' };
  const learner = { space: area, role: 'student', id: 'second_learner' };
  const { db, stores, core } = room.svc;
  for (const actor of [grader, learner]) await room.svc.enroll(actor.id, area, actor.role, randomUUID(), randomUUID());
  save(db, area, entityId, choice('三减一是多少？'));
  lock(db, area, entityId, area, 'separate_lock', [10000], stores);
  const runs = ['separate_a', 'separate_b'];
  for (const id of runs) {
    core.create(grader, id, learner.id, 'separate_lock', entityId, ['auto']);
    core.write(learner, id, 'open', { type: 'begin' });
    core.write(learner, id, 'answer', { type: 'attempt', i: 0, answer: '1' });
    core.write(learner, id, 'seal', { type: 'seal' });
    core.write(grader, id, 'publish', { type: 'publish' });
  }
  await rejected(room, { ...body, runs: [a, runs[0]] }, 403);
  assert.deepEqual(await correct(room), expected);
  const request = { entityId, runs, descriptor: body.descriptor, slot: 0 };
  const result = core.errata(grader, nonce, request);
  assert.deepEqual(result, runs.map(runId => ({ runId, phaseAfterErrata: 'RELEASED', immediateAckPhase: frozen })));
  await unchanged(room, async () => assert.deepEqual(core.errata(grader, nonce, request), result));
  erase(room, area, { kind: 'space', spaceId: area });
  const retired = async () => {
    assert.deepEqual(room.db.prepare('SELECT id FROM oc_runs WHERE space=?').all(area), []);
    for (const id of runs) {
      assert.deepEqual(events(room.db, id), []);
      assert.deepEqual(room.db.prepare('SELECT * FROM oc_marks WHERE run=?').all(id), []);
    }
    await unchanged(room, async () => {
      assert.throws(() => room.svc.core.errata(grader, nonce, request), /INVALID_OR_DENIED/);
      assert.deepEqual(await correct(room), expected);
    });
  };
  await retired();
  await room.restart();
  replay(room.svc.stores);
  await retired();
});
