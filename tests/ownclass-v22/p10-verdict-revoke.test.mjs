import assert from 'node:assert/strict';
import test from 'node:test';
import { readLinkedEvent, readRunMarks, readRunSettlement, reduce } from '../../packages/ownclass-l3/flow.mjs';
import { events, space, student, teacher } from './fixtures/p05-service-bench.mjs';
import { classroom, evidence, learner, one, owner, snapshot, write } from './fixtures/p07-ledger-room.mjs';
import { accepted, client, conflict, rate, send, unchanged, unit } from './fixtures/p10-verdict.mjs';

const run = 'review';
const graderId = 'reviewer';
const node = 'node_0';

async function graded(t, kind, legacy, answer = '1') {
  const room = await classroom(t);
  const grader = await client(room, graderId);
  room.create(run, student, kind);
  await write(room, run, 'open', { type: 'begin' });
  const attempt = await write(room, run, 'a', { type: 'attempt', i: 0, answer: kind === 'auto' ? answer : '两边减一' });
  await write(room, run, 'seal', { type: 'seal' });
  const original = evidence(room.db, run, 'Evaluate');
  const auto = kind === 'auto' ? (answer === '1' ? 10000 : 0) : null;
  assert.deepEqual(original.map(row => [row.actor_role, row.bp, row.skeleton.parentSeqs]),
    auto === null ? [] : [['deterministic', auto, [attempt.seq]]]);
  const seen = await unit(grader, run, node);
  const mark = rate(run, seen, 'mark');
  if (legacy) {
    // P07 已有的首笔调用没有单元、数值比例及数值版本，撤回时只携带原事实号。
    delete mark.target.unitId;
    delete mark.score;
    mark.expectedRevision = 'append_only';
  }
  const first = accepted(await send(grader, mark));
  await write(room, run, 'publish', { type: 'publish' }, teacher);
  const current = await unit(grader, run, node);
  assert.deepEqual([current.latestCasRevision, current.winningFactId, current.score], [1, first.factId, 0.5]);
  const manual = evidence(room.db, run, 'Evaluate').filter(row => row.actor_role === 'teacher');
  assert.equal(manual.length, 1);
  assert.deepEqual(manual[0].skeleton.parentSeqs, [attempt.seq]);
  assert.equal(manual[0].bp, 5000);
  assert.equal(JSON.parse(manual[0].payload).factId, first.factId);
  const revoke = {
    kind: 'record_verdict', action: 'revoke', runId: run, operationId: 'revoke', revokedFactId: first.factId,
    ...(!legacy ? { expectedRevision: current.latestCasRevision } : {}),
  };
  return { room, grader, auto, mark, first, revoke, manual: manual[0], entity: 'q_' + kind };
}

function versions(db, entity, issued, applied) {
  const targets = ['algebra', 'equation', entity].sort();
  const state = snapshot(db);
  const expected = targets.map(target => [target, issued, applied]);
  assert.deepEqual(state.oc_views.map(r => [JSON.parse(r.target)[2], r.v, r.applied]).sort(), expected);
  assert.deepEqual(state.entity_facets.map(r => [r.target_key, r.target_version, r.applied_version]).sort(), expected);
  assert.deepEqual([state.oc_outbox.length, state.facet_outbox.length], [3 * applied, applied]);
}

async function stateAfter({ room, grader }) {
  const status = readRunSettlement(room.db, owner, run);
  const marks = readRunMarks(room.db, run);
  const replay = reduce([10000], [0], [...marks, ...marks].reverse(), true);
  const { data: view } = await room.request(teacher, '/view/interaction', { run });
  const { data: mine } = await room.request(student, '/view/interaction', { run });
  const { data: rollup } = await room.request(teacher, '/exam/rollup', { run, slot: 0, policy: 'latest_attempt' });
  const current = await unit(grader, run, node);
  const [slot] = status.slots;
  return {
    replay: [replay.status, replay.score],
    ledger: [status.phase, status.evaluationStatus, status.score, slot.bp, slot.scoreAuto, slot.scoreManual],
    teacher: [view.phase, view.score, view.slots[0].bp],
    student: [mine.phase, mine.score],
    channels: [rollup.scoreAuto, rollup.scoreManual, rollup.effectiveBp],
    portal: [current.latestCasRevision, current.status, current.winningLane, current.winningFactId, current.score],
  };
}

function expectedState(auto) {
  const manualOnly = auto === null;
  const status = manualOnly ? 'PENDING_EVAL' : 'EVALUATED';
  const phase = manualOnly ? 'SUBMITTED_FROZEN' : 'RELEASED';
  return {
    replay: [status, auto],
    ledger: [phase, status, auto, auto, auto, null],
    teacher: [phase, auto, auto],
    student: [phase, manualOnly ? undefined : auto],
    channels: [auto, null, auto],
    portal: manualOnly ? [2, 'pending', undefined, undefined, undefined]
      : [2, 'resolved', 'auto', undefined, auto / 10000],
  };
}

// 只从原始历史中移除被明确撤回的裁决，不调用判题器，也不使用页面上的赢家。
function replayFacts(db, manual) {
  const facts = events(db, run).map(row => readLinkedEvent(db, row.seq).skeleton);
  const revocations = facts.filter(f => f.kind === 'Govern.VerdictRevoked');
  const removed = new Set(revocations.flatMap(f => f.parentSeqs));
  const active = facts.filter(f => f.kind === 'Evaluate' && !removed.has(f.seq));
  const references = revocations.map(f => {
    const link = db.prepare('SELECT run, actor FROM event_links WHERE seq=?').get(f.seq);
    assert.ok(f.seq > manual.seq);
    return [link.run, link.actor, f.spaceId, f.actorRole, f.lockId, f.slot, f.parentSeqs];
  });
  return {
    references, active: active.map(f => [f.actorRole, f.bp, f.parentSeqs]),
    unpublished: facts.filter(f => f.kind === 'Govern.RunUnpublished').length,
  };
}

async function exercise(t, kind, mode, answer) {
  const legacy = mode !== 'version';
  const scenario = await graded(t, kind, legacy, answer);
  const { room, grader, entity, revoke, first, mark, auto, manual } = scenario;
  const before = snapshot(room.db);
  const old = room.svc.core.prepare(learner, entity);
  assert.deepEqual(old(), [5000]);
  versions(room.db, entity, 1, 1);
  if (legacy) room.svc.core.pause(true);
  const receipt = accepted(await send(grader, revoke));
  assert.equal(receipt.casRevision, 2);
  assert.notEqual(receipt.factId, first.factId);
  const committed = snapshot(room.db);
  assert.deepEqual(committed.causal_events.slice(0, before.causal_events.length), before.causal_events);
  assert.deepEqual(committed.oc_marks, before.oc_marks);
  assert.equal(committed.oc_commands.length, before.oc_commands.length + 1);
  assert.equal(committed.oc_pages[0].rev, before.oc_pages[0].rev + 1);
  assert.equal(one(room.db, run, 'Govern.RunReleased').bp, 5000);
  assert.equal(room.svc.core.inspect(owner, run).slots[0].bp, auto);
  assert.throws(old);
  const immediate = await stateAfter(scenario);
  const proof = replayFacts(room.db, manual);
  assert.deepEqual(accepted(await send(grader, revoke)), receipt);
  assert.deepEqual(snapshot(room.db), committed);
  if (legacy) {
    versions(room.db, entity, 2, 1);
    assert.throws(() => room.svc.core.read(learner, entity));
    assert.throws(() => room.svc.projections.readMistakeGaps(learner), /PROJECTION_CATCHUP_PENDING/);
    if (mode === 'restart') await room.restart();
    else {
      room.svc.core.pause(false);
      room.svc.core.drain();
    }
  }
  versions(room.db, entity, 2, 2);
  assert.deepEqual((await room.request(student, '/scores', { entity })).data, auto === null ? [] : [auto]);
  assert.deepEqual(await stateAfter(scenario), immediate);
  const recovered = snapshot(room.db);
  assert.deepEqual(recovered.causal_events, committed.causal_events);
  await room.restart();
  assert.deepEqual(accepted(await send(grader, mark)), first);
  assert.deepEqual(accepted(await send(grader, revoke)), receipt);
  assert.deepEqual(await stateAfter(scenario), immediate);
  assert.deepEqual(replayFacts(room.db, manual), proof);
  room.svc.core.drain();
  assert.deepEqual(snapshot(room.db), recovered);
  await unchanged(room, () => send(grader, { ...revoke, operationId: 'repeat' }));
  assert.deepEqual({ proof, immediate }, {
    proof: {
      references: [[run, graderId, space, 'teacher', manual.lock_id, 0, [manual.seq]]],
      active: auto === null ? [] : [['deterministic', auto, manual.skeleton.parentSeqs]],
      unpublished: auto === null ? 1 : 0,
    },
    immediate: expectedState(auto),
  });
}

for (const [kind, effect] of [['auto', '回到自动分'], ['manual', '纯人工转待判并撤榜']]) {
  for (const [mode, label] of [['version', '数值版本'], ['drain', '旧入口暂停后追平'], ['restart', '旧入口暂停后重启']]) {
    test('K11 ' + label + '撤回唯一人工评价，' + effect + '，重发和账本重放一致', async t => {
      await exercise(t, kind, mode);
    });
  }
}

test('K11 旧入口撤回后保留原自动零分，不转待评', async t => {
  await exercise(t, 'auto', 'drain', '0');
});

test('K11 撤回使用所见版本，旧版本冲突，正确版本成功，重发不得改版本', async t => {
  const { room, grader, revoke } = await graded(t, 'manual', false);
  const stale = { ...revoke, expectedRevision: 0 };
  await conflict(room, () => send(grader, stale));
  const receipt = accepted(await send(grader, revoke));
  assert.equal(receipt.casRevision, 2);
  await conflict(room, () => send(grader, stale));
  assert.deepEqual(accepted(await send(grader, revoke)), receipt);
});

test('K11 撤回不接受 append_only，学生不能撤销教师裁决', async t => {
  const { room, grader, revoke } = await graded(t, 'manual', false);
  await unchanged(room, () => send(grader, { ...revoke, expectedRevision: 'append_only' }));
  const before = snapshot(room.db);
  const { data } = await room.request(student, '/api/kernel/runs/' + run + '/commands', revoke, 403);
  assert.equal(data.error.code, 'UNAUTHORIZED');
  assert.deepEqual(snapshot(room.db), before);
});

test('K11 旧入口的未知裁决保持原内外错误，不能撤回他场或已失效的评价', async t => {
  const { room, grader, revoke } = await graded(t, 'manual', true);
  const stale = { ...revoke, revokedFactId: 'absent' };
  const before = snapshot(room.db);
  assert.throws(() => room.svc.core.revoke(owner, run, 'unknown', 'absent'), /MISSING_VERDICT/);
  assert.deepEqual(snapshot(room.db), before);
  await unchanged(room, () => send(grader, stale), 404, 'STATE_NOT_ALLOWED');
  room.create('other');
  await unchanged(room, () => send(grader, { ...revoke, runId: 'other' }), 404, 'STATE_NOT_ALLOWED');
  const next = rate(run, await unit(grader, run, node), 'new_mark');
  assert.equal(accepted(await send(grader, next)).casRevision, 2);
  await unchanged(room, () => send(grader, revoke), 404, 'STATE_NOT_ALLOWED');
});
