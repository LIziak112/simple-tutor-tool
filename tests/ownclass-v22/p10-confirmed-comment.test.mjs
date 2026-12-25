import assert from 'node:assert/strict';
import test from 'node:test';
import { readView, student, teacher } from './fixtures/p05-service-bench.mjs';
import { classroom, evidence, one, sealed, snapshot, write } from './fixtures/p07-ledger-room.mjs';
import { accepted, client, rate, send, unit } from './fixtures/p10-verdict.mjs';

const run = 'confirm_comment';
const node = 'node_0';
const author = 'original_reviewer';
const note = '第一步变形正确，第二步请写出依据。';

function page(room, layer) {
  const row = room.db.prepare('SELECT content FROM oc_pages WHERE run=? AND slot=0 AND layer=?').get(run, layer);
  return row ? JSON.parse(row.content) : {};
}

function gradingFields(red) {
  return Object.fromEntries(['teacherComment', 'teacherBp', 'updatedAt']
    .filter(key => Object.hasOwn(red, key)).map(key => [key, red[key]]));
}

async function visible(room) {
  const { data } = await room.request(student, '/portal/snapshot', {});
  const published = data.runs.find(r => r.runId === run);
  assert.equal(published.interaction.phase, 'RELEASED');
  const red = published.slotRollups[0].redPenLayer.text;
  const feedback = [];
  for (const who of [student, teacher]) {
    const { verdictFields, unitVerdicts: [unit] } = (await readView(room, run, who)).nodes[node].feedback;
    feedback.push([verdictFields.score, verdictFields.rationale, unit.score, unit.rationale]);
  }
  return {
    score: published.interaction.score, feedback,
    stored: gradingFields(page(room, 'red')), published: gradingFields(red ? JSON.parse(red) : {}),
  };
}

test('K11 门户首批附评语，原生确认改分清除旧评语，撤回确认恢复原评与原时间', async t => {
  const room = await classroom(t);
  const reviewer = await client(room, author);
  const attempt = await sealed(room, run, null);
  const draft = { version: 1, strokes: [{ id: 'ink', color: '#dc2626', points: [{ x: 5, y: 6 }] }] };
  await room.request(teacher, '/api/v3/annotations/' + run + '/' + node,
    { expectedRevision: 0, mutationId: 'ink', draft });
  const ink = page(room, 'red').annotation;
  assert.deepEqual(ink.draft, draft);
  const first = accepted(await send(reviewer, {
    ...rate(run, await unit(reviewer, run, node), 'first', 0.8), rationale: note,
  }));
  await write(room, run, 'release', { type: 'publish' }, teacher);
  const original = page(room, 'exam').manualVerdict;
  assert.deepEqual([original.factId, original.gradedBy, original.bp], [first.factId, author, 8000]);
  assert.ok(Date.parse(original.gradedAt));
  const red = { teacherComment: note, teacherBp: 8000, updatedAt: original.gradedAt };
  const before = await visible(room);
  assert.deepEqual(before, {
    score: 8000, feedback: [[0.8, note, 0.8, note], [0.8, note, 0.8, note]], stored: red, published: red,
  });
  const confirm = { type: 'confirm', i: 0, epoch: 0, bp: 3000 };
  const ack = await write(room, run, 'confirm', confirm, teacher);
  const marks = evidence(room.db, run, 'Evaluate');
  assert.deepEqual(marks.map(row => [row.bp, row.skeleton.parentSeqs]), [[8000, [attempt]], [3000, [attempt]]]);
  assert.deepEqual(marks.map(row => room.db.prepare('SELECT actor FROM event_links WHERE seq=?').get(row.seq).actor),
    [author, teacher]);
  const changed = await visible(room);
  const committed = snapshot(room.db);
  await room.restart();
  assert.deepEqual(await write(room, run, 'confirm', confirm, teacher), ack);
  assert.deepEqual(snapshot(room.db), committed);
  assert.deepEqual(page(room, 'red').annotation, ink);
  await t.test('新评价生效及重启后，师生均看不到首批评语，红笔层不再带原分或原时间', async () => {
    const expected = {
      score: 3000, feedback: [[0.3, undefined, 0.3, undefined], [0.3, undefined, 0.3, undefined]], stored: {}, published: {},
    };
    assert.deepEqual([changed, await visible(room)], [expected, expected]);
  });
  await t.test('按新事实号撤回，原事实、分数、批改人、时间和评语同时恢复', async () => {
    const current = await unit(reviewer, run, node);
    assert.deepEqual([current.latestCasRevision, current.score], [2, 0.3]);
    assert.ok(current.winningFactId && current.winningFactId !== first.factId);
    const undo = {
      kind: 'record_verdict', action: 'revoke', runId: run, operationId: 'undo', target: current.target,
      expectedRevision: 2, revokedFactId: current.winningFactId,
    };
    const receipt = accepted(await send(reviewer, undo));
    assert.equal(receipt.casRevision, 3);
    assert.deepEqual(one(room.db, run, 'Govern.VerdictRevoked').skeleton.parentSeqs, [marks[1].seq]);
    assert.deepEqual(evidence(room.db, run, 'Evaluate'), marks);
    const restored = page(room, 'exam').manualVerdict;
    assert.deepEqual([restored.factId, restored.gradedBy, restored.gradedAt, restored.bp],
      [first.factId, author, original.gradedAt, 8000]);
    assert.deepEqual(page(room, 'red').annotation, ink);
    assert.deepEqual(await visible(room), before);
    await room.restart();
    assert.deepEqual(accepted(await send(reviewer, undo)), receipt);
    assert.deepEqual(await visible(room), before);
  });
});
