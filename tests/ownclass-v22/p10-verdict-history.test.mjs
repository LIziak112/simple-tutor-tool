import assert from 'node:assert/strict';
import test from 'node:test';
import { readRunSettlement } from '../../packages/ownclass-l3/flow.mjs';
import { space, student, teacher } from './fixtures/p05-service-bench.mjs';
import { classroom, evidence, one, owner, snapshot, write } from './fixtures/p07-ledger-room.mjs';
import { accepted, client, rate, send, unit, unchanged } from './fixtures/p10-verdict.mjs';

const runId = 'native_mark';
const reviewer = 'reviewer_b';
const grade = { type: 'grade', i: 0, epoch: 0, bp: 8000 };
const revoke = (fact, version) => ({
  kind: 'record_verdict', action: 'revoke', runId, operationId: 'undo_' + version,
  revokedFactId: fact.factId, expectedRevision: version,
});

function originalCommand(db) {
  const key = JSON.stringify([space, 'teacher', teacher, runId, 'original']);
  return db.prepare('SELECT * FROM oc_commands WHERE k=?').get(key);
}

async function history(t) {
  const room = await classroom(t);
  const grader = await client(room, reviewer);
  room.create(runId, student, 'manual');
  await write(room, runId, 'begin', { type: 'begin' });
  const answer = await write(room, runId, 'answer', { type: 'attempt', i: 0, answer: '移项时要变号。' });
  await write(room, runId, 'seal', { type: 'seal' });
  const ack = await write(room, runId, 'original', grade, teacher);
  const original = originalCommand(room.db);
  assert.deepEqual(JSON.parse(original.ack), ack);
  const { fact: first, evaluationSeq } = JSON.parse(original.receipt).data;
  const evaluated = one(room.db, runId, 'Evaluate');
  assert.ok(first.factId);
  assert.deepEqual([evaluationSeq, evaluated.bp, evaluated.skeleton.parentSeqs], [evaluated.seq, 8000, [answer.seq]]);
  const seen = await unit(grader, runId, 'node_0');
  assert.deepEqual([seen.latestCasRevision, seen.winningFactId, seen.score], [1, first.factId, 0.8]);
  const update = rate(runId, seen, 'edit', 0.2);
  const second = accepted(await send(grader, update));
  assert.notEqual(second.factId, first.factId);
  assert.equal(second.casRevision, 2);
  await write(room, runId, 'publish', { type: 'publish' }, teacher);
  const prior = await unit(grader, runId, 'node_0');
  assert.deepEqual([prior.winningFactId, prior.score], [second.factId, 0.2]);
  const marks = evidence(room.db, runId, 'Evaluate');
  assert.deepEqual(marks.map(row => [
    room.db.prepare('SELECT actor FROM event_links WHERE seq=?').get(row.seq).actor, row.bp, row.skeleton.parentSeqs,
  ]), [[teacher, 8000, [answer.seq]], [reviewer, 2000, [answer.seq]]]);
  const undo = revoke(second, 2);
  const receipt = accepted(await send(grader, undo));
  assert.equal(receipt.casRevision, 3);
  assert.deepEqual(one(room.db, runId, 'Govern.VerdictRevoked').skeleton.parentSeqs, [marks[1].seq]);
  const restored = await unit(grader, runId, 'node_0');
  assert.deepEqual([restored.latestCasRevision, restored.winningLane, restored.score], [3, 'manual', 0.8]);
  assert.equal(readRunSettlement(room.db, owner, runId).score, 8000);
  const before = snapshot(room.db);
  await room.restart();
  assert.deepEqual(await write(room, runId, 'original', grade, teacher), ack);
  assert.deepEqual(accepted(await send(grader, update)), second);
  assert.deepEqual(accepted(await send(grader, undo)), receipt);
  assert.deepEqual(originalCommand(room.db), original);
  assert.deepEqual(snapshot(room.db), before);
  assert.deepEqual(await unit(grader, runId, 'node_0'), restored);
  return { room, grader, first, marks, restored, original };
}

test('K11 原生首批回落到 8000，重启和三条收据重发均保留原批改人和事实号', async t => {
  const { room, first, marks, restored } = await history(t);
  const page = room.db.prepare("SELECT content FROM oc_pages WHERE run=? AND slot=0 AND layer='exam'").get(runId);
  const { manualVerdict } = JSON.parse(page.content);
  assert.deepEqual([manualVerdict.gradedBy, manualVerdict.evaluationSeq], [teacher, marks[0].seq]);
  assert.deepEqual([restored.winningFactId, manualVerdict.factId], [first.factId, first.factId]);
});

test('K11 重启后按首笔原事实号再撤 8000，纯人工变待判，原命令和两笔评价不变', async t => {
  const { room, grader, first, marks, original } = await history(t);
  const request = revoke(first, 3);
  const receipt = accepted(await send(grader, request));
  assert.equal(receipt.casRevision, 4);
  const pending = await unit(grader, runId, 'node_0');
  assert.deepEqual([pending.latestCasRevision, pending.status, pending.score, pending.winningFactId],
    [4, 'pending', undefined, undefined]);
  const status = readRunSettlement(room.db, owner, runId);
  assert.deepEqual([status.phase, status.evaluationStatus, status.score], ['SUBMITTED_FROZEN', 'PENDING_EVAL', null]);
  assert.deepEqual(evidence(room.db, runId, 'Govern.VerdictRevoked').map(r => r.skeleton.parentSeqs),
    [[marks[1].seq], [marks[0].seq]]);
  one(room.db, runId, 'Govern.RunUnpublished');
  assert.deepEqual(evidence(room.db, runId, 'Evaluate'), marks);
  assert.deepEqual(originalCommand(room.db), original);
  const committed = snapshot(room.db);
  assert.deepEqual(accepted(await send(grader, request)), receipt);
  assert.deepEqual(snapshot(room.db), committed);
  await unchanged(room, () => send(grader, { ...request, operationId: 'duplicate', expectedRevision: 4 }));
});
