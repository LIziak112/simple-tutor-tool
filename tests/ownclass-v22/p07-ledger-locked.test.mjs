import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { compileSlots, deprecateEntity, readLockedComponent, readLockedPaper } from '../../packages/ownclass-l1/assets.mjs';
import { assertDelivery, events, kinds, portalCommands } from './fixtures/p05-service-bench.mjs';
import { practice } from './fixtures/p06-corpus.mjs';
import { classroom, space, student, teacher } from './fixtures/p06-server.mjs';
import { checkPublic } from './fixtures/p06-storage.mjs';
import { evidence, one, snapshot } from './fixtures/p07-ledger-room.mjs';

const ids = ['q-choice', 'q-response', 'q-matching'];
const weights = [5000, 3000, 2000];
const paper = {
  id: 'weather', descriptor: {
    type: 'lecture', stemMd: '书房练习',
    manifest: { items: ids.map((entityId, order) => ({ id: 'part_' + order, entityId, order, weightBp: weights[order] })) },
  },
};
const oldStem = '北门中午比清晨升高几摄氏度？';
const newStem = '清晨北门比零度低几摄氏度？';
const second = { kind: 'choice', index: 1 };

function children(markdown) {
  return compileSlots(markdown).filter(q => ids.includes(q.id)).map(q => ({ id: q.id, descriptor: q.restricted }));
}

async function twoEditions(t, direct) {
  const room = await classroom(t);
  const entityId = direct ? 'q-choice' : paper.id;
  const changed = practice.replace(oldStem, newStem).replace('[ ] 两度', '[x] 两度').replace('[x] 六度', '[ ] 六度');
  for (const tag of ['old', 'new']) {
    const entities = tag === 'old' ? [...children(practice), paper] : [children(changed)[0]];
    await room.json(teacher, '/teacher/author', { entities });
    const lockId = 'lock_' + tag;
    const cohortId = 'cohort_' + tag;
    const runId = 'run_' + tag;
    const { data } = await room.json(teacher, '/teacher/author', {
      locks: [{ lockId, entityId, weights: direct ? [10000] : weights, sourceSpace: space }],
      cohorts: [{ cohortId, lockId, entityId, policy: { disclosure: 'on_cohort_release' } }],
      runs: [{ runId, studentId: student, entityId, cohortId, lockId, kinds: direct ? ['auto'] : ['auto', 'manual', 'manual'] }],
    });
    assert.deepEqual(data.createdRuns, [runId]);
  }
  await room.restart();
  return room;
}

async function submission(room, tag, portal) {
  const run = 'run_' + tag;
  const before = snapshot(room.reader);
  const page = await room.bootstrap(student, run);
  checkPublic(page.raw);
  const { id, stemMd } = page.publicItems[0].publicPayload;
  assert.deepEqual([id, stemMd], ['q-choice', tag === 'old' ? oldStem : newStem]);
  const [{ nodeId, slots }] = page.spec.nodes;
  const grader = await room.bootstrap(teacher, run);
  assert.deepEqual(grader.initialView.nodes[nodeId].feedback.assets.referenceAnswer,
    { kind: 'choice', index: tag === 'old' ? 1 : 0 });
  assert.deepEqual(snapshot(room.reader), before);
  assert.deepEqual(events(room.reader, run), []);
  assert.equal(page.initialView.nodes[nodeId].allowedCommands.includes('submit_delivery'), false);
  const { data: opened } = await room.json(student, '/write', { run, nonce: 'open', command: { type: 'begin' } });
  assert.equal(opened.phase, 'IN_PROGRESS');
  const started = await room.bootstrap(student, run);
  assert.equal(started.initialView.nodes[nodeId].allowedCommands.includes('submit_delivery'), true);
  assert.deepEqual(started.publicItems, page.publicItems);
  assert.deepEqual(kinds(events(room.reader, run)), ['Govern']);
  assert.equal(one(room.reader, run, 'Govern').seq, opened.seq);
  const [, submit] = portalCommands({ runId: run, nodeId, slotId: slots[0].slotId }, '1');
  const path = portal ? '/api/kernel/runs/' + run + '/commands' : '/exam/submit';
  const body = portal ? submit : { run, nonce: submit.operationId, answers: [{ slot: 0, answer: second }], seal: false };
  return { run, path, body, submit, portal, lockId: 'lock_' + tag };
}

async function checkGrade(room, { run, path, body, submit, portal, lockId }, bp) {
  const { data } = await room.json(student, path, body);
  const committed = events(room.reader, run);
  await room.restart();
  assert.deepEqual((await room.json(student, path, body)).data, data);
  assert.deepEqual(events(room.reader, run), committed);
  const attempt = one(room.reader, run, 'Attempt');
  assert.deepEqual(JSON.parse(attempt.payload).body.cmd.answer, portal ? '1' : second);
  const { data: rollup } = await room.json(teacher, '/exam/rollup', { run, slot: 0, policy: 'latest_attempt' });
  const { data: view } = await room.json(teacher, '/view/interaction', { run });
  assert.deepEqual([rollup.attemptCount, rollup.winningAttemptSeq], [1, attempt.seq]);
  const grades = evidence(room.reader, run, 'Evaluate');
  assert.deepEqual({
    events: kinds(committed), outputForm: attempt.skeleton.envelope.outputForm,
    evaluations: grades.map(g => [g.bp, g.skeleton.parentSeqs]),
    scores: [rollup.scoreAuto, rollup.effectiveBp, view.slots[0].bp],
  }, {
    events: ['Govern', 'Attempt', 'Govern', 'Evaluate'], outputForm: 'recognition',
    evaluations: [[bp, [attempt.seq]]], scores: [bp, bp, bp],
  });
  const lock = readLockedComponent(room.reader, lockId);
  assert.equal(room.reader.prepare('SELECT errata_epoch FROM snapshot_locks WHERE lock_id=?').get(lockId).errata_epoch, 1);
  assert.equal(view.slots[0].epoch, 0);
  for (const [row, authority, authorityWeight] of [[attempt, 'student', 1], [grades[0], 'deterministic', 5]]) {
    assert.deepEqual([row.lock_id, row.skeleton.revision, row.skeleton.slot, row.errata_epoch, row.skeleton.errataEpoch],
      [lockId, lock.revision, 0, 1, 1]);
    assert.deepEqual(row.skeleton.envelope, {
      authority, authorityWeight, exposure: 0, ai: 0, container: 'assignment', outputForm: 'recognition', studentFlag: null,
    });
  }
  if (!portal) assert.deepEqual(data.autoGraded, [{ slot: 0 }]);
  const page = await room.bootstrap(student, run);
  checkPublic(JSON.stringify(page.publicItems));
  assert.equal(page.initialView.nodes[submit.nodeId].feedback?.assets?.referenceAnswer, undefined);
  const fact = page.initialView.nodes[submit.nodeId].attempts[0].deliveries[0];
  assert.ok(fact.factId);
  if (portal) assert.deepEqual(fact, data.value.fact);
  assertDelivery(page.initialView, submit, fact.factId);
}

// 只在本例新建的临时库里重现 P05 撤源，父卷反例保留同名新稿和完整父锁。
async function removeOriginal(room, direct) {
  const before = readLockedPaper(room.reader, space, 'lock_old');
  const root = readLockedComponent(room.reader, 'lock_old');
  const db = new DatabaseSync(room.reader.location());
  try {
    if (direct) {
      deprecateEntity(db, space, 'q-choice');
      assert.equal(db.prepare("DELETE FROM entities WHERE space_id=? AND id='q-choice'").run(space).changes, 1);
      assert.equal(db.prepare("DELETE FROM entity_revisions WHERE space_id=? AND id='q-choice'").run(space).changes, 2);
    } else {
      const remove = db.prepare("DELETE FROM entity_revisions WHERE space_id=? AND id='q-choice' AND rev=?");
      assert.equal(remove.run(space, before.items[0].revision).changes, 1);
    }
  } finally {
    db.close();
  }
  await room.restart();
  assert.deepEqual(readLockedComponent(room.reader, 'lock_old'), root);
  return before;
}

test('P07 独立题换稿撤源后完整锁单仍可按原文与原修订读回', async t => {
  const room = await twoEditions(t, true);
  const before = await removeOriginal(room, true);
  assert.deepEqual(readLockedPaper(room.reader, space, 'lock_old'), before);
});

for (const [entry, portal] of [['/exam/submit', false], ['门户', true]]) {
  for (const [label, direct] of [['独立锁题', true], ['父卷引用', false]]) {
    for (const [tag, bp] of [['old', 10000], ['new', 0]]) {
      test('P07 ' + entry + ' ' + label + (tag === 'old' ? '旧稿' : '新稿') + '同答第二项按锁定子题判分', async t => {
        const room = await twoEditions(t, direct);
        await checkGrade(room, await submission(room, tag, portal), bp);
      });
    }
  }

  test('P07 ' + entry + ' 独立题撤源后仍按原锁判分、重发和回读', async t => {
    const room = await twoEditions(t, true);
    const request = await submission(room, 'old', portal);
    await removeOriginal(room, true);
    await checkGrade(room, request, 10000);
  });

  test('P07 ' + entry + ' 缺失子题原修订时拒绝作答，不借父卷或同名新题入账', async t => {
    const room = await twoEditions(t, false);
    const { path, body } = await submission(room, 'old', portal);
    await removeOriginal(room, false);
    assert.deepEqual(readLockedPaper(room.reader, space, 'lock_new').items[0].restricted.answers, { kind: 'choice', index: 0 });
    assert.throws(() => readLockedPaper(room.reader, space, 'lock_old'), {
      message: /^(COMPONENT_SHAPE|LOCK_SOURCE_MISSING|REVISION_MISMATCH)\b/,
    });
    const before = snapshot(room.reader);
    const response = await room.request(student, path, body);
    await response.arrayBuffer();
    assert.ok([400, 409].includes(response.status), '缺失锁定子题应拒绝提交，实际 ' + response.status);
    assert.deepEqual(snapshot(room.reader), before);
  });
}
