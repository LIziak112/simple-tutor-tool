import assert from 'node:assert/strict';
import test from 'node:test';
import {
  answer, assertDelivery, bootstrap, portalCommands, readView, student, teacher,
} from './fixtures/p05-service-bench.mjs';
import { classroom, evidence, one, owner, portal, sealed, snapshot, write } from './fixtures/p07-ledger-room.mjs';

for (const [path, kind, value] of [['/write', 'manual', answer], ['/exam/submit', 'auto', '1']]) {
  test('P07 ' + path + ' 先提交，丢弃响应后重启再从门户补发同一作答', async t => {
    const room = await classroom(t);
    const run = 'reverse_' + kind;
    room.create(run, student, kind);
    const [, submit] = portalCommands(await bootstrap(room, run), value);
    const nonce = submit.operationId;
    // 不把首次响应的序号或服务端生成的交付标识传给门户。
    if (kind === 'manual') {
      await write(room, run, nonce, { type: 'attempt', i: 0, answer: value });
    } else {
      await room.request(student, path, {
        run, nonce, seal: false, answers: [{ slot: 0, answer: { kind: 'choice', index: 1 } }],
      });
    }
    const attempt = one(room.db, run, 'Attempt');
    const grades = evidence(room.db, run, 'Evaluate');
    assert.deepEqual(grades.map(g => [g.bp, g.skeleton.parentSeqs]), kind === 'auto' ? [[10000, [attempt.seq]]] : []);
    const committed = snapshot(room.db);
    await room.restart();
    assert.deepEqual(snapshot(room.db), committed);
    const { fact } = await portal(room, submit);
    assert.deepEqual(one(room.db, run, 'Attempt'), attempt);
    assert.deepEqual(evidence(room.db, run, 'Evaluate'), grades);
    assert.ok(fact.factId);
    assertDelivery(await readView(room, run), submit, fact.factId);
    const after = snapshot(room.db);
    assert.deepEqual(after.causal_events, committed.causal_events);
    assert.deepEqual(after.oc_marks, committed.oc_marks);
    assert.deepEqual(after.oc_runs, committed.oc_runs);
    assert.deepEqual(after.oc_views, committed.oc_views);
    assert.deepEqual(after.oc_pages.filter(p => p.layer === 'exam').map(p => p.rev), [1]);
    const changed = structuredClone(submit);
    changed.entries[0].payload.value = kind === 'auto' ? '0' : '另一份答案';
    const conflict = await portal(room, changed, student, 409);
    assert.equal(conflict.error.code, 'WORKFLOW_MUTATION_CONFLICT');
    assert.deepEqual((await portal(room, submit)).fact, fact);
    assert.deepEqual(snapshot(room.db), after);
  });
}

async function verdict(t) {
  const room = await classroom(t);
  const run = 'revocation';
  room.create(run);
  const [, submit] = portalCommands(await bootstrap(room, run));
  const delivery = await portal(room, submit);
  await write(room, run, 'seal', { type: 'seal' });
  const mark = {
    kind: 'record_verdict', action: 'assert', runId: run, operationId: 'initial_mark',
    target: { scope: 'slot', deliveryId: delivery.fact.factId, slotId: submit.entries[0].slotId },
    lane: 'manual', expectedRevision: 'append_only', outcome: 'partial', rationale: '需要补充过程',
  };
  const first = await portal(room, mark, teacher);
  assert.equal(room.svc.core.inspect(owner, run).slots[0].bp, 5000);
  const revoke = {
    kind: 'record_verdict', action: 'revoke', runId: run, operationId: 'revoke_mark', revokedFactId: first.fact.factId,
  };
  return { room, run, mark, revoke };
}

test('P07 学生不能撤销手批，教师找不到目标时不得改动现有裁定', async t => {
  const { room, run, revoke } = await verdict(t);
  const before = snapshot(room.db);
  const denied = await portal(room, revoke, student, 403);
  assert.equal(denied.error.code, 'UNAUTHORIZED');
  const missing = await portal(room, { ...revoke, revokedFactId: 'missing_mark' }, teacher, 404);
  assert.equal(missing.error.code, 'STATE_NOT_ALLOWED');
  assert.deepEqual(snapshot(room.db), before);
  const { fact } = await portal(room, revoke, teacher);
  assert.ok(fact.factId);
  assert.notEqual(fact.factId, revoke.revokedFactId);
  assert.equal(room.svc.core.inspect(owner, run).slots[0].bp, null);
});

test('P07 手批撤销同号重发及重启后仅返回原收据，页面和裁定只变更一次', async t => {
  const { room, run, revoke } = await verdict(t);
  const before = snapshot(room.db);
  const { fact } = await portal(room, revoke, teacher);
  const stored = snapshot(room.db);
  const page = state => state.oc_pages.find(p => p.run === run && p.layer === 'exam');
  assert.equal(page(stored).rev, page(before).rev + 1);
  assert.equal(room.svc.core.inspect(owner, run).slots[0].bp, null);
  assert.deepEqual((await portal(room, revoke, teacher)).fact, fact);
  assert.deepEqual(snapshot(room.db), stored);
  await room.restart();
  assert.deepEqual((await portal(room, revoke, teacher)).fact, fact);
  assert.deepEqual(snapshot(room.db), stored);
});

async function changedTarget(t, legacy) {
  const { room, run, mark, revoke } = await verdict(t);
  const seen = async () => (await readView(room, run, teacher)).nodes.node_0.feedback.unitVerdicts[0];
  const initial = await seen();
  assert.deepEqual([initial.latestCasRevision, initial.winningFactId], [1, revoke.revokedFactId]);
  const original = legacy ? revoke : { ...revoke, expectedRevision: initial.latestCasRevision };
  const first = await portal(room, original, teacher);
  const after = await seen();
  assert.equal(after.latestCasRevision, 2);
  const retry = { ...mark, operationId: 'second_mark', outcome: 'correct' };
  const empty = snapshot(room.db);
  await portal(room, retry, teacher, 400);
  assert.deepEqual(snapshot(room.db), empty);
  const next = await portal(room, { ...retry, expectedRevision: after.latestCasRevision }, teacher);
  assert.notEqual(next.fact.factId, revoke.revokedFactId);
  const latest = await seen();
  assert.deepEqual([latest.latestCasRevision, latest.winningFactId], [3, next.fact.factId]);
  const current = snapshot(room.db);
  assert.equal(room.svc.core.inspect(owner, run).slots[0].bp, 10000);
  const changed = { ...revoke, revokedFactId: next.fact.factId };
  const conflict = await portal(room, legacy ? changed : { ...changed, expectedRevision: latest.latestCasRevision }, teacher, 409);
  assert.equal(conflict.error.code, 'WORKFLOW_MUTATION_CONFLICT');
  assert.deepEqual(snapshot(room.db), current);
  assert.deepEqual((await portal(room, original, teacher)).fact, first.fact);
  assert.deepEqual(snapshot(room.db), current);
}

test('P07 同一撤销号换成新的有效目标必须冲突，重放旧撤销不影响新批阅', t => changedTarget(t, true));
test('P07 按教师所见版本撤销再评分，携新目标与新版重用旧撤销号也必须冲突', t => changedTarget(t, false));

test('P07 两次新写自评都保留锁单和原答的非空概念，旧调用不要求操作号', async t => {
  const room = await classroom(t);
  const run = 'self_concepts';
  const seq = await sealed(room, run, null);
  const attempt = one(room.db, run, 'Attempt');
  assert.equal(attempt.seq, seq);
  const locked = room.db.prepare('SELECT concept FROM lock_concepts WHERE lock_id=? ORDER BY concept')
    .all(attempt.lock_id).map(row => row.concept);
  assert.deepEqual(locked, ['algebra', 'equation']);
  assert.deepEqual(JSON.parse(attempt.concept_ids), locked);
  const receipts = [];
  for (const bp of [4100, 7200]) {
    const { data } = await room.request(student, '/exam/self-review', { run, slot: 0, bp });
    assert.deepEqual([data.attemptSeq, data.scoreSelf], [seq, bp]);
    receipts.push(data.eventSeq);
  }
  const reviews = evidence(room.db, run, 'EvaluateSelf');
  assert.deepEqual(reviews.map(r => r.seq), receipts);
  assert.deepEqual(reviews.map(r => r.bp), [4100, 7200]);
  await room.restart();
  assert.deepEqual(evidence(room.db, run, 'EvaluateSelf'), reviews);
  for (const row of reviews) {
    assert.equal(row.lock_id, attempt.lock_id);
    assert.deepEqual(row.skeleton.parentSeqs, [seq]);
  }
  assert.deepEqual(reviews.map(r => JSON.parse(r.concept_ids)), [locked, locked]);
});
