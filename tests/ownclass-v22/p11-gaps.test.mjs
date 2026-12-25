import assert from 'node:assert/strict';
import test from 'node:test';
import { events, space, student, teacher } from './fixtures/p05-service-bench.mjs';
import { evidence, one, write } from './fixtures/p07-ledger-room.mjs';
import { choice, examRoom, gapReaders, issue, peer, publish, submit, view } from './fixtures/p11-exam.mjs';

function unit(name, ...stems) {
  return { type: 'lecture', stemMd: name, questions: stems.map((stem, i) => ({ ...choice(stem), id: 'local_' + (i + 1) })) };
}

async function finish(room, run, indices, id = student) {
  await submit(room, run, indices, id);
  await publish(room, run);
  const { data } = await room.request(id, '/api/student/attempts/' + run + '/context');
  assert.equal(data.data.runId, run);
  assert.equal(data.data.status, 'graded');
  return data.data.attemptId;
}

// 从只读连接按槽取最后一次作答及其实际裁决，不使用门户的正确数、整卷分或场次编号排序。
function replay(room, runs, slot = 0) {
  return runs.flatMap(runId => {
    const rows = events(room.db, runId).map(r => ({ ...r, s: JSON.parse(r.skeleton_json) }));
    const last = rows.findLast(r => ['Govern.RunReleased', 'Govern.RunUnpublished'].includes(r.s.kind));
    if (last?.s.kind !== 'Govern.RunReleased') return [];
    const attempt = rows.findLast(r => r.s.kind === 'Attempt' && r.s.slot === slot);
    const mark = rows.findLast(r => r.s.kind === 'Evaluate' && r.s.slot === slot && r.s.parentSeqs[0] === attempt.seq);
    assert.equal(mark.actor_role, 'deterministic');
    assert.ok(mark.seq < last.seq);
    return [{ runId, seq: attempt.seq, evaluation: mark.seq, bp: mark.bp, exposure: attempt.s.envelope.exposure }];
  }).sort((a, b) => a.seq - b.seq);
}

async function detail(readers, runId) {
  const all = await readers.gaps();
  assert.deepEqual(await readers.mcp(), all);
  const found = all.filter(g => g.whyTrace.some(r => r.runId === runId));
  assert.equal(found.length, 1, '没有关联知识点的单题只产生一个错题目标');
  const [item] = found;
  assert.deepEqual([item.spaceId, item.principalId], [space, student]);
  const query = { targetKey: item.targetKey, includeCleared: true };
  assert.deepEqual(await readers.gaps(query), [item]);
  assert.deepEqual(await readers.mcp(query), [item]);
  return item;
}

for (const wrong of [0, 1]) {
  test('K12 一对一错，第 ' + (wrong + 1) + ' 题的错因和证据只取本题零分', async t => {
    const room = await examRoom(t);
    const readers = await gapReaders(room);
    const run = 'pair';
    await issue(room, 'unit_pair', unit('两题卷', '甲题', '乙题'), [[run]], { weights: [5000, 5000] });
    const attemptId = await finish(room, run, wrong === 0 ? [0, 1] : [1, 0]);
    const score = await view(room, run, student);
    assert.deepEqual([score.score, score.slots.map(s => s.bp)], [5000, wrong === 0 ? [0, 10000] : [10000, 0]]);
    const [source] = replay(room, [run], wrong);
    assert.equal(source.bp, 0);
    const [card, ...others] = await readers.cards(false);
    assert.deepEqual(others, []);
    assert.deepEqual([card.originUnitId, card.questionId, card.wrongCount, card.resolved],
      ['unit_pair', 'local_' + (wrong + 1), 1, false]);
    assert.deepEqual(card.rounds.map(r => [r.attemptId, r.correct]), [[attemptId, false]]);
    const gap = await detail(readers, run);
    assert.equal(gap.status, 'open_gap');
    assert.deepEqual(gap.whyTrace.map(r => [r.runId, r.bp, r.reason]), [[run, 0, 'incorrect_verdict_exposed_gap']]);
    assert.ok([source.seq, source.evaluation].includes(gap.whyTrace[0].seq));
  });
}

test('K12 不同单元共用 local_1，按学生和母题分别保留两张卡及各自作答', async t => {
  const room = await examRoom(t);
  const readers = await gapReaders(room);
  await issue(room, 'unit_blue', unit('蓝卷', '蓝卷首题'), [['blue'], ['other', peer]]);
  await issue(room, 'unit_red', unit('红卷', '红卷首题'), [['red']]);
  const blue = await finish(room, 'blue', [0]);
  const other = await finish(room, 'other', [0], peer);
  const red = await finish(room, 'red', [0]);
  const select = cards => cards.map(c => [c.originUnitId, c.questionId, c.stemMd, c.rounds.map(r => r.attemptId)])
    .sort(([a], [b]) => a.localeCompare(b));
  const a = await detail(readers, 'blue');
  const b = await detail(readers, 'red');
  assert.notEqual(a.targetKey, b.targetKey);
  assert.deepEqual(a.whyTrace.map(r => r.runId), ['blue']);
  assert.deepEqual(b.whyTrace.map(r => r.runId), ['red']);
  assert.deepEqual(select(await readers.cards(false, peer)), [['unit_blue', 'local_1', '蓝卷首题', [other]]]);
  assert.deepEqual(select(await readers.cards(false)), [
    ['unit_blue', 'local_1', '蓝卷首题', [blue]], ['unit_red', 'local_1', '红卷首题', [red]],
  ]);
});

async function study(t, names) {
  const room = await examRoom(t);
  const readers = await gapReaders(room);
  await issue(room, 'arithmetic', choice('判断等式。'), names.map(name => [name]));
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const advance = minutes => { time += minutes * 60_000; };
  return { room, readers, advance };
}

test('K12 看提示后答对仍待巩固，门户的未解决列表与学生和 MCP 详情一致', async t => {
  const { room, readers, advance } = await study(t, ['bad', 'helped']);
  const bad = await finish(room, 'bad', [0]);
  advance(1);
  await write(room, 'helped', 'open', { type: 'begin' });
  await write(room, 'helped', 'help', { type: 'hint' });
  const helped = await finish(room, 'helped', [1]);
  const prior = replay(room, ['helped', 'bad']);
  assert.deepEqual(prior.map(r => [r.runId, r.bp, r.exposure]), [['bad', 0, 0], ['helped', 10000, 2]]);
  const gap = await detail(readers, 'bad');
  assert.equal(gap.status, 'assisted_fragile');
  assert.deepEqual(gap.whyTrace.map(r => [r.type, r.reason]), [
    ['gap_exposed', 'incorrect_verdict_exposed_gap'], ['assisted_or_warm_pass', 'aid_or_answer_exposed_in_run'],
  ]);
  const cards = await readers.cards();
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].rounds.map(r => r.attemptId), [bad, helped]);
  assert.equal(cards[0].resolved, false);
  assert.deepEqual(await readers.cards(false), cards);
});

test('K12 以事件序号认定独立答对和之后的新错，重启不按场次名重排', async t => {
  const names = ['z_first', 'a_verify', 'm_again'];
  const { room, readers, advance } = await study(t, names);
  const [first, verify, again] = names;
  const bad = await finish(room, first, [0]);
  advance(31);
  const good = await finish(room, verify, [1]);
  const cleared = await detail(readers, first);
  const clearedCards = await readers.cards();
  const active = await readers.cards(false);
  advance(1);
  const secondBad = await finish(room, again, [0]);
  const latest = await detail(readers, first);
  const cards = await readers.cards(false);
  const history = replay(room, names.toReversed());
  assert.deepEqual(history.map(r => [r.runId, r.bp]), [[first, 0], [verify, 10000], [again, 0]]);
  assert.deepEqual([cleared.status, cleared.whyTrace.at(-1).reason], ['cleared', 'unassisted_independent_construction']);
  assert.equal(latest.status, 'open_gap');
  assert.deepEqual(latest.whyTrace.map(r => [r.runId, r.bp, r.type]), [
    [first, 0, 'gap_exposed'], [verify, 10000, 'gap_cleared'], [again, 0, 'gap_exposed'],
  ]);
  await room.restart();
  assert.deepEqual(await detail(readers, first), latest);
  assert.deepEqual(await readers.cards(false), cards);
  assert.deepEqual(replay(room, names), history);
  assert.deepEqual(clearedCards.map(c => [c.resolved, c.rounds.map(r => r.attemptId)]), [[true, [bad, good]]]);
  assert.deepEqual(active, []);
  assert.deepEqual(cards.map(c => [c.resolved, c.rounds.map(r => r.attemptId)]), [[false, [bad, good, secondBad]]]);
});

test('K12 只撤回独立答对的场次时原错重开，重判放榜后只清除一次且无关目标版本不动', async t => {
  const { room, readers, advance } = await study(t, ['first', 'verify']);
  await issue(room, 'unrelated', choice('另一题。'), [['control']]);
  await finish(room, 'control', [0]);
  const bad = await finish(room, 'first', [0]);
  advance(31);
  const good = await finish(room, 'verify', [1]);
  const before = await detail(readers, 'first');
  assert.equal(before.status, 'cleared');
  const control = await detail(readers, 'control');
  const controlQuery = { targetKey: control.targetKey };
  const readVersion = () => room.db.prepare(
    'SELECT target_version,applied_version,facet_json FROM entity_facets WHERE principal_id=? AND space_id=? AND target_key=?',
  ).all(student, space, control.targetKey);
  const saved = readVersion();
  assert.ok(saved.length);
  const query = { targetKey: before.targetKey, includeCleared: false };
  room.svc.core.pause(true);
  await write(room, 'verify', 'change', { type: 'errata', i: 0 }, teacher);
  assert.equal(one(room.db, 'verify', 'Govern.RunUnpublished').skeleton.kind, 'Govern.RunUnpublished');
  assert.deepEqual(replay(room, ['first', 'verify']).map(r => r.runId), ['first']);
  const paused = room.db.prepare('SELECT count(*) AS n FROM causal_events').get();
  await readers.gaps(query, student, 403);
  await readers.mcp(query, 403);
  assert.deepEqual(await readers.gaps(controlQuery), [control]);
  assert.deepEqual(await readers.mcp(controlQuery), [control]);
  assert.deepEqual(room.db.prepare('SELECT count(*) AS n FROM causal_events').get(), paused);
  room.svc.core.pause(false);
  room.svc.core.drain();
  const reopened = await detail(readers, 'first');
  const prior = await readers.cards(false);
  assert.deepEqual([reopened.status, reopened.whyTrace.map(r => [r.runId, r.bp])], ['open_gap', [['first', 0]]]);
  assert.ok(reopened.version > before.version);
  const { epoch } = (await view(room, 'verify')).slots[0];
  const finishAgain = () => write(room, 'verify', 'complete', { type: 'grade', i: 0, epoch, bp: 10000 }, teacher);
  const receipt = await finishAgain();
  assert.equal(receipt.phase, 'RELEASED');
  const restored = await detail(readers, 'first');
  assert.deepEqual(await finishAgain(), receipt);
  assert.deepEqual(await detail(readers, 'first'), restored);
  assert.ok(restored.version > reopened.version);
  assert.equal(restored.status, 'cleared');
  assert.deepEqual(restored.whyTrace.map(r => [r.runId, r.bp]), [['first', 0], ['verify', 10000]]);
  assert.equal(evidence(room.db, 'verify', 'Govern.RunReleased').length, 2);
  assert.deepEqual(await detail(readers, 'control'), control);
  assert.deepEqual(readVersion(), saved);
  const rounds = cards => cards.filter(c => c.originUnitId === 'arithmetic').map(c => c.rounds.map(r => r.attemptId));
  assert.deepEqual(rounds(prior), [[bad]]);
  assert.deepEqual(rounds(await readers.cards()), [[bad, good]]);
  assert.deepEqual(rounds(await readers.cards(false)), []);
});
