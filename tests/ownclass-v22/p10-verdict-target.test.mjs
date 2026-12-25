import assert from 'node:assert/strict';
import test from 'node:test';
import { events, student } from './fixtures/p05-service-bench.mjs';
import { evidence, snapshot } from './fixtures/p07-ledger-room.mjs';
import { choice, classroom, explanation, issue, markHalf, peer, submit } from './fixtures/p08-settlement.mjs';
import { accepted, client, conflict, rate, send, unchanged, unit } from './fixtures/p10-verdict.mjs';

async function paper(t, { another = false, amend = false } = {}) {
  const room = await classroom(t);
  const grader = await client(room, 'reader_a');
  const [a, b] = await issue(room, 'target', { students: another ? [student, peer] : [student] });
  const { runId } = a;
  let old;
  if (amend) {
    await room.request(student, '/exam/submit', { run: runId, nonce: 'early', answers: [choice, explanation], seal: false });
    old = await unit(grader, runId);
    await submit(room, a, [{ slot: 1, answer: '新的作答' }]);
  } else {
    await submit(room, a, [choice, explanation]);
  }
  if (another) await submit(room, b, [choice, explanation]);
  const seen = await unit(grader, runId);
  assert.equal(seen.latestCasRevision, 0);
  return { room, grader, runId, seen, old, a, b };
}

function firstQuestion(room, runId) {
  const page = room.db.prepare("SELECT rev, content FROM oc_pages WHERE run=? AND slot=0 AND layer='exam'").get(runId);
  const state = room.db.prepare('SELECT state FROM oc_runs WHERE id=?').get(runId);
  const rows = events(room.db, runId).filter(row => JSON.parse(row.skeleton_json).slot === 0);
  return [page, JSON.parse(state.state).slots[0], rows];
}

function grades(room, runId) {
  return evidence(room.db, runId, 'Evaluate').filter(row => row.actor_role === 'teacher')
    .map(row => [row.skeleton.slot, row.bp, row.skeleton.parentSeqs]);
}

test('K10 两个节点使用同名局部槽，第二题按 30% 首判和 70% 改判，重发不回写旧分', async t => {
  const { room, grader, runId, seen } = await paper(t);
  const first = await unit(grader, runId, 'node_0');
  assert.equal(first.target.slotId, seen.target.slotId);
  assert.notEqual(first.target.deliveryId, seen.target.deliveryId);
  const before = firstQuestion(room, runId);
  const input = rate(runId, seen, 'thirty', 0.3);
  const receipt = accepted(await send(grader, input));
  const next = await unit(grader, runId);
  assert.deepEqual([receipt.casRevision, next.latestCasRevision, next.winningFactId], [1, 1, receipt.factId]);
  const updated = rate(runId, next, 'seventy', 0.7);
  const second = accepted(await send(grader, updated));
  const current = await unit(grader, runId);
  assert.notEqual(receipt.factId, second.factId);
  assert.deepEqual([second.casRevision, current.latestCasRevision, current.winningFactId], [2, 2, second.factId]);
  const committed = snapshot(room.db);
  await room.restart();
  assert.deepEqual(accepted(await send(grader, input)), receipt);
  assert.deepEqual(accepted(await send(grader, updated)), second);
  assert.deepEqual(snapshot(room.db), committed);
  await conflict(room, () => send(grader, { ...input, score: 0.7 }));
  assert.deepEqual(firstQuestion(room, runId), before);
  assert.deepEqual(await unit(grader, runId), current);
  const attempt = evidence(room.db, runId, 'Attempt').find(row => row.skeleton.slot === 1);
  assert.deepEqual({ scores: [next.score, current.score], marks: grades(room, runId) }, {
    scores: [0.3, 0.7], marks: [[1, 3000, [attempt.seq]], [1, 7000, [attempt.seq]]],
  });
});

test('K10 两位教师同版本改第二题仅一人成功，另一卷与第一题不变，刷新后可改', async t => {
  const { room, grader, runId, a, b } = await paper(t, { another: true });
  const other = await client(room, 'reader_b');
  const receipt = await markHalf(room, a);
  const windows = [grader, other];
  const views = await Promise.all(windows.map(w => unit(w, runId)));
  assert.deepEqual(views.map(v => v.latestCasRevision), [1, 1]);
  const before = firstQuestion(room, runId);
  const untouched = events(room.db, b.runId);
  const requests = views.map((v, i) => rate(runId, v, 'window_' + i, i ? 0.7 : 0.3));
  const replies = await Promise.all(windows.map((w, i) => send(w, requests[i])));
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
  const win = replies.findIndex(r => r.status === 200);
  const lose = 1 - win;
  const fact = accepted(replies[win]);
  assert.equal(replies[lose].data.error.code, 'WORKFLOW_MUTATION_CONFLICT');
  assert.equal(fact.casRevision, 2);
  assert.equal(grades(room, runId).length, 2);
  const saved = snapshot(room.db);
  assert.deepEqual(accepted(await send(windows[win], requests[win])), fact);
  assert.deepEqual(await markHalf(room, a), receipt);
  assert.deepEqual(snapshot(room.db), saved);
  await conflict(room, () => send(windows[lose], requests[lose]));
  const refreshed = await unit(windows[lose], runId);
  assert.equal(refreshed.winningFactId, fact.factId);
  const last = accepted(await send(windows[lose], rate(runId, refreshed, 'refreshed', requests[lose].score)));
  assert.equal(last.casRevision, 3);
  assert.deepEqual(firstQuestion(room, runId), before);
  assert.deepEqual(events(room.db, b.runId), untouched);
  assert.deepEqual(grades(room, runId).map(m => m[1]), [5000, win ? 7000 : 3000, lose ? 7000 : 3000]);
});

for (const [label, change] of [
  ['未知交付', { deliveryId: 'missing' }], ['错槽', { slotId: 'slot_1' }],
  ['错单元', { unitId: 'another_unit' }], ['冲突节点', { nodeId: 'node_0' }],
]) {
  test('K10 第二题目标含' + label + '时拒绝且无写入', async t => {
    const { room, grader, runId, seen } = await paper(t);
    const input = rate(runId, seen, 'bad');
    await unchanged(room, () => send(grader, { ...input, target: { ...input.target, ...change } }));
  });
}

test('K10 路径场次、正文场次和交付不能跨卷混用', async t => {
  const { room, grader, runId, seen, b } = await paper(t, { another: true });
  const input = rate(runId, seen, 'other_run');
  await unchanged(room, () => send(grader, input, b.runId));
  const foreign = await unit(grader, b.runId);
  await unchanged(room, () => send(grader, { ...input, target: foreign.target }));
});

test('K10 重答后旧交付不能改判，新交付指向第二次真实作答', async t => {
  const { room, grader, runId, old, seen } = await paper(t, { amend: true });
  assert.notEqual(old.target.deliveryId, seen.target.deliveryId);
  await conflict(room, () => send(grader, rate(runId, old, 'old')));
  accepted(await send(grader, rate(runId, seen, 'fresh')));
  const attempts = evidence(room.db, runId, 'Attempt').filter(row => row.skeleton.slot === 1);
  assert.equal(attempts.length, 2);
  assert.deepEqual(grades(room, runId), [[1, 5000, [attempts[1].seq]]]);
});

for (const [label, expectedRevision] of [['追加模式', 'append_only'], ['漏版本', undefined], ['字符串版本', '1']]) {
  test('K10 首笔允许追加，改判不能使用' + label, async t => {
    const { room, grader, runId, a } = await paper(t);
    const receipt = await markHalf(room, a);
    const input = rate(runId, await unit(grader, runId), 'edit');
    assert.equal(input.expectedRevision, receipt.casRevision);
    await unchanged(room, () => send(grader, { ...input, expectedRevision }));
    assert.deepEqual(await markHalf(room, a), receipt);
  });
}

async function corrections(t) {
  const room = await classroom(t);
  const actor = await client(room, 'writer', 'student');
  const [{ runId }] = await issue(room, 'correction', { students: ['writer'] });
  const submission = await actor('/exam/submit', 'POST', {
    run: runId, nonce: 'submit', answers: [choice, explanation], seal: true,
  });
  assert.equal(submission.status, 200);
  const base = '/api/student/attempts/' + runId + '/review-facts';
  const read = async () => {
    const response = await actor(base);
    assert.equal(response.status, 200);
    return response.data.data.questions;
  };
  const [first, second] = await read();
  assert.equal(first.correction, null);
  assert.equal(second.correction, null);
  const body = {
    kind: 'correction', operationId: 'correction_a', expectedRevision: second.correction?.revision ?? 0,
    stuckAt: '移项', errorCause: '漏了负号', note: '等式两边同减一。',
  };
  const put = (input, node = second.nodeId) => actor(base + '/' + node, 'PUT', input);
  return { room, put, body, read, runId };
}

test('K10 未知订正节点不能回退至第一题', async t => {
  const { room, put, body } = await corrections(t);
  await unchanged(room, () => put(body, 'node_bad'));
});

test('K10 第二题订正按所见版本更新，重启重发保留原收据和同一尝试', async t => {
  const { room, put, read, body, runId } = await corrections(t);
  const first = await put(body);
  assert.equal(first.status, 200);
  assert.equal(first.data.data.correction.revision, 1);
  const [, seen] = await read();
  const next = { ...body, operationId: 'correction_b', note: '第二次订正', expectedRevision: seen.correction.revision };
  const second = await put(next);
  assert.equal(second.status, 200);
  assert.equal(second.data.data.correction.revision, 2);
  const stored = snapshot(room.db);
  await room.restart();
  assert.deepEqual(await put(body), first);
  assert.deepEqual(await put(next), second);
  assert.deepEqual(snapshot(room.db), stored);
  const [other, current] = await read();
  assert.equal(other.correction, null);
  assert.deepEqual([current.correction.revision, current.correction.note], [2, next.note]);
  const attempt = evidence(room.db, runId, 'Attempt').find(a => a.skeleton.slot === 1);
  assert.deepEqual(evidence(room.db, runId, 'Synthesize').map(s => [s.skeleton.slot, s.skeleton.parentSeqs]),
    [[1, [attempt.seq]], [1, [attempt.seq]]]);
});

for (const [label, expectedRevision] of [['旧版本', 0], ['缺版本', undefined], ['追加模式', 'append_only']]) {
  test('K10 第二题已有订正，' + label + '不能覆盖', async t => {
    const { room, put, body } = await corrections(t);
    assert.equal((await put(body)).status, 200);
    const action = () => put({ ...body, operationId: 'stale', note: '另一窗口', expectedRevision });
    if (expectedRevision === 0) await conflict(room, action);
    else await unchanged(room, action);
  });
}
