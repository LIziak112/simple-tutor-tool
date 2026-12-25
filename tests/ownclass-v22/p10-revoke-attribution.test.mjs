import assert from 'node:assert/strict';
import test from 'node:test';
import { replay } from '../../apps/server/v22/replay.mjs';
import { readRunSettlement } from '../../packages/ownclass-l3/flow.mjs';
import { readView, space, student, teacher } from './fixtures/p05-service-bench.mjs';
import { classroom, evidence, owner, sealed, snapshot, write } from './fixtures/p07-ledger-room.mjs';
import { accepted, client, rate, send, unit } from './fixtures/p10-verdict.mjs';

const run = 'attribution';
const node = 'node_0';
const author = 'reviewer_first';
const reviewer = 'reviewer_second';
const firstNote = '原评：第一步推理正确';
const secondNote = '复评：最后一步需复核';
const originalOp = 'evaluate_first_only';

function page(room, layer) {
  const row = room.db.prepare('SELECT content FROM oc_pages WHERE run=? AND slot=0 AND layer=?').get(run, layer);
  return row ? JSON.parse(row.content) : null;
}

function redFields(red) {
  return Object.fromEntries(['teacherComment', 'teacherBp', 'updatedAt']
    .filter(key => red && Object.hasOwn(red, key)).map(key => [key, red[key]]));
}

async function visible(room) {
  const { data } = await room.request(student, '/portal/snapshot', {});
  const actual = data.runs.find(r => r.runId === run);
  assert.equal(actual.interaction.phase, 'RELEASED');
  assert.equal(actual.slotRollups.length, 1);
  const text = actual.slotRollups[0].redPenLayer.text;
  const view = await readView(room, run, student);
  const feedback = view.nodes[node].feedback;
  return {
    red: redFields(page(room, 'red')), published: redFields(text ? JSON.parse(text) : null),
    score: actual.interaction.score, rationale: feedback.verdictFields.rationale,
    unitRationale: feedback.unitVerdicts[0].rationale,
  };
}

function retract(seen, operationId) {
  return {
    kind: 'record_verdict', action: 'revoke', runId: run, operationId, target: seen.target,
    expectedRevision: seen.latestCasRevision, revokedFactId: seen.winningFactId,
  };
}

async function twoTeachers(t, note, { native = false, withoutComment = false } = {}) {
  const room = await classroom(t);
  const a = await client(room, author);
  const b = await client(room, reviewer);
  const attempt = await sealed(room, run, null);
  const path = '/api/v3/annotations/' + run + '/' + node;
  const draft = { version: 1, strokes: [{ id: 'red_1', color: '#dc2626', points: [{ x: 55, y: 65 }] }] };
  const annotation = await room.request(teacher, path, { expectedRevision: 0, mutationId: 'stroke_only', draft });
  assert.equal(annotation.data.value.newRevision, 1);
  const originalInk = page(room, 'red').annotation;
  assert.deepEqual(originalInk.draft, draft);
  assert.ok(Date.parse(originalInk.updatedAt));
  const checkInk = async () => {
    assert.deepEqual(page(room, 'red').annotation, originalInk);
    const response = await room.request(student, path + '?phase=correction');
    assert.deepEqual(response.data.value, { revision: 1, draft });
  };
  const initial = await unit(a, run, node);
  assert.deepEqual([initial.status, initial.latestCasRevision], ['pending', 0]);
  if (native) {
    const reply = await a('/write', 'POST', { run, nonce: originalOp, command: { type: 'grade', i: 0, epoch: 0, bp: 8000 } });
    assert.equal(reply.status, 200);
  } else {
    const command = rate(run, initial, originalOp, 0.8);
    if (note) command.rationale = note;
    assert.equal(accepted(await send(a, command)).casRevision, 1);
  }
  await write(room, run, 'release', { type: 'publish' }, teacher);
  const first = page(room, 'exam').manualVerdict;
  const seen = await unit(b, run, node);
  assert.deepEqual([first.gradedBy, first.bp, seen.winningFactId, seen.latestCasRevision], [author, 8000, first.factId, 1]);
  const previous = await visible(room);
  const original = note ? { teacherComment: note, teacherBp: 8000, updatedAt: first.gradedAt } : {};
  assert.deepEqual(previous, { red: original, published: original, score: 8000, rationale: note, unitRationale: note });
  await checkInk();
  const change = rate(run, seen, 'evaluate_second', 0.2);
  if (!withoutComment) change.rationale = secondNote;
  const second = accepted(await send(b, change));
  const current = await unit(b, run, node);
  const manual = page(room, 'exam').manualVerdict;
  assert.deepEqual([manual.gradedBy, manual.bp, current.winningFactId, current.latestCasRevision], [reviewer, 2000, second.factId, 2]);
  assert.ok(Date.parse(manual.gradedAt) > Date.parse(first.gradedAt));
  const next = { teacherComment: secondNote, teacherBp: 2000, updatedAt: manual.gradedAt };
  await checkInk();
  if (!withoutComment) {
    assert.deepEqual(await visible(room), { red: next, published: next, score: 2000, rationale: secondNote, unitRationale: secondNote });
  }
  const rows = evidence(room.db, run, 'Evaluate');
  assert.deepEqual(rows.map(e => [e.bp, e.skeleton.parentSeqs]), [[8000, [attempt]], [2000, [attempt]]]);
  return { room, b, first, rows, previous, checkInk, undo: retract(current, 'undo_second') };
}

async function revokeOnce(room, grader, command, revision) {
  const receipt = accepted(await send(grader, command));
  assert.equal(receipt.casRevision, revision);
  const before = snapshot(room.db);
  assert.deepEqual(accepted(await send(grader, command)), receipt);
  assert.deepEqual(snapshot(room.db), before);
  return receipt;
}

for (const note of [firstNote, undefined]) {
  test('K11 跨教师撤回后' + (note ? '红笔与学生页均恢复原评语及原时间' : '无原评语则红笔、学生页同时清除评语、分数和时间'), async t => {
    const { room, b, first, rows, previous, checkInk, undo } = await twoTeachers(t, note);
    const receipt = await revokeOnce(room, b, undo, 3);
    const restored = async () => {
      const manual = page(room, 'exam').manualVerdict;
      assert.deepEqual([manual.factId, manual.gradedBy, manual.bp, manual.casRevision], [first.factId, author, 8000, 3]);
      assert.deepEqual(evidence(room.db, run, 'Evaluate'), rows);
      assert.deepEqual(evidence(room.db, run, 'Govern.VerdictRevoked').map(e => e.skeleton.parentSeqs), [[rows[1].seq]]);
      await checkInk();
      return { gradedAt: manual.gradedAt, ...await visible(room) };
    };
    const immediate = await restored();
    await room.restart();
    assert.deepEqual(accepted(await send(b, undo)), receipt);
    const restarted = await restored();
    const expected = { gradedAt: first.gradedAt, ...previous };
    assert.deepEqual({ immediate, restarted }, { immediate: expected, restarted: expected });
  });
}

test('K11 第二位教师未填评语时，不得向学生展示首笔的评语、分数与更新时间，独立笔迹保留', async t => {
  const { room, checkInk } = await twoTeachers(t, firstNote, { withoutComment: true });
  const before = await visible(room);
  await room.restart();
  await checkInk();
  const blank = { red: {}, published: {}, score: 2000, rationale: undefined, unitRationale: undefined };
  assert.deepEqual([before, await visible(room)], [blank, blank]);
});

for (const native of [false, true]) {
  test('K11 擦除首位教师后撤回第二笔，再撤匿名首笔，重发不回生身份及评语，首笔来自' + (native ? '原生' : '门户'), async t => {
    const { room, b, first, rows, checkInk, undo } = await twoTeachers(t, native ? undefined : firstNote, { native });
    const through = room.db.prepare('SELECT seq FROM run_order WHERE rid=?').get(run).seq;
    room.svc.stores.store.append({
      namespaceId: space, eraseOpId: 'forget_first',
      scope: { kind: 'subject', learnerOpaqueId: author, erasedThroughSeq: through },
    });
    replay(room.svc.stores);
    const anonymous = () => {
      const firstMark = room.db.prepare(
        'SELECT payload, actor FROM causal_events JOIN event_links USING(seq) WHERE seq=? AND run=?').get(rows[0].seq, run);
      assert.deepEqual([firstMark.payload, firstMark.actor], [null, null]);
      assert.equal(evidence(room.db, run, 'Evaluate')[1].payload, rows[1].payload);
      const surface = JSON.stringify([page(room, 'exam'), page(room, 'red')]);
      for (const token of [author, originalOp, firstNote, first.gradedAt]) assert.equal(surface.includes(token), false);
    };
    anonymous();
    assert.equal((await visible(room)).rationale, secondNote);
    if (native) await room.restart();
    const receipt = await revokeOnce(room, b, undo, 3);
    const restored = async () => {
      anonymous();
      await checkInk();
      const current = await unit(b, run, node);
      const manual = page(room, 'exam').manualVerdict;
      assert.deepEqual([current.latestCasRevision, current.winningFactId, current.score, current.rationale],
        [3, rows[0].event_id, 0.8, undefined]);
      assert.deepEqual([manual.factId, manual.casRevision, manual.bp, manual.evaluationSeq], [rows[0].event_id, 3, 8000, rows[0].seq]);
      for (const key of ['gradedAt', 'gradedBy', 'operationId', 'rationale']) assert.equal(Object.hasOwn(manual, key), false);
      assert.equal(readRunSettlement(room.db, owner, run).slots[0].bp, 8000);
      return visible(room);
    };
    const immediate = await restored();
    await room.restart();
    replay(room.svc.stores);
    assert.deepEqual(accepted(await send(b, undo)), receipt);
    const restarted = await restored();
    const removeFirst = retract(await unit(b, run, node), 'undo_anonymous');
    const last = await revokeOnce(room, b, removeFirst, 4);
    await room.restart();
    const committed = snapshot(room.db);
    assert.deepEqual(accepted(await send(b, undo)), receipt);
    assert.deepEqual(accepted(await send(b, removeFirst)), last);
    assert.deepEqual(snapshot(room.db), committed);
    anonymous();
    const status = readRunSettlement(room.db, owner, run);
    const pending = await unit(b, run, node);
    assert.deepEqual([status.phase, status.score, status.slots[0].bp, pending.status, pending.latestCasRevision, pending.winningFactId],
      ['SUBMITTED_FROZEN', null, null, 'pending', 4, undefined]);
    assert.deepEqual(evidence(room.db, run, 'Govern.VerdictRevoked').map(e => e.skeleton.parentSeqs),
      [[rows[1].seq], [rows[0].seq]]);
    assert.equal(evidence(room.db, run, 'Govern.RunUnpublished').length, 1);
    const expected = { red: {}, published: {}, score: 8000, rationale: undefined, unitRationale: undefined };
    assert.deepEqual([immediate, restarted], [expected, expected]);
  });
}
