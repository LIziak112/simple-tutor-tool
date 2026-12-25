import assert from 'node:assert/strict';
import test from 'node:test';
import { readRunMarks, reduce } from '../../packages/ownclass-l3/flow.mjs';
import { events, readView, student, teacher } from './fixtures/p05-service-bench.mjs';
import { evidence } from './fixtures/p07-ledger-room.mjs';
import {
  choice, classroom, explanation, explicitBlank, issue, markHalf, peer, release, submit,
} from './fixtures/p08-settlement.mjs';

async function settlement(room, { runId: run, studentId }) {
  const { data: grader } = await room.request(teacher, '/view/interaction', { run });
  const { data: learner } = await room.request(studentId, '/view/interaction', { run });
  const row = room.db.prepare(`SELECT r.state, r.score, l.weights FROM oc_runs r
    JOIN snapshot_locks l ON l.lock_id=r.lock WHERE r.id=?`).get(run);
  const { phase, slots } = JSON.parse(row.state);
  const marks = readRunMarks(room.db, run);
  const replay = reduce(JSON.parse(row.weights), slots.map(s => s.epoch), [...marks, ...marks].reverse(), true);
  return {
    attempts: evidence(room.db, run, 'Attempt').map(e => e.skeleton.slot).sort(),
    submitted: slots.map(s => Boolean(s.submitted)),
    published: evidence(room.db, run, 'Govern.RunReleased').map(e => e.bp),
    stored: [phase, row.score],
    teacher: [grader.evaluationStatus, grader.score],
    learner: [learner.phase, learner.score],
    replay: [replay.status, replay.score],
  };
}

function expected(score, attempts) {
  return {
    attempts,
    submitted: [attempts.includes(0), attempts.includes(1)],
    published: [score],
    stored: ['RELEASED', score],
    teacher: ['EVALUATED', score],
    learner: ['RELEASED', score],
    replay: ['EVALUATED', score],
  };
}

for (const [name, label, answers, score, attempts] of [
  ['white', '全手工白卷得零分', [], 0, []],
  ['missing', '等权只交第一题且满分得五十分', [choice], 5000, [0]],
]) {
  test('P08 封卷不补造作答，' + label + '，重启后不变', async t => {
    const room = await classroom(t);
    const [paper] = await issue(room, name, { weights: [5000, 5000], manualOnly: name === 'white' });
    await submit(room, paper, answers);
    await release(room, paper);
    const first = await settlement(room, paper);
    const original = events(room.db, paper.runId);
    await room.restart();
    await submit(room, paper, answers);
    const restored = await settlement(room, paper);
    assert.deepEqual(events(room.db, paper.runId), original);
    assert.deepEqual(restored, first);
    assert.deepEqual(first, expected(score, attempts));
  });
}

test('P08 门户交混合白卷时不补作答，也不替未交的选择题生成自动评价', async t => {
  const room = await classroom(t);
  const [paper] = await issue(room, 'portal_white');
  const { runId, cohortId } = paper;
  const path = '/api/student/assignments/' + cohortId;
  const opened = await room.request(student, path + '/attempt', { feedbackMode: 'after_attempt', redo: false });
  assert.equal(opened.data.data.runId, runId);
  const closed = await room.request(student, path + '/submit', { runId });
  const { progress, runCompleted } = closed.data.data.view;
  assert.equal(runCompleted, true);
  await release(room, paper);
  assert.deepEqual({
    progress: [progress.submittedNodes, progress.explicitBlankNodes, progress.unansweredNodes],
    grades: evidence(room.db, runId, 'Evaluate').map(e => [e.skeleton.slot, e.bp]),
    result: await settlement(room, paper),
  }, { progress: [0, 0, 2], grades: [], result: expected(0, []) });
});

test('P08 明确交空和遗漏作答在交付、尝试和进度中可区分', async t => {
  const room = await classroom(t);
  const [blank, omitted] = await issue(room, 'intent', { students: [student, peer] });
  await submit(room, blank, [choice, explicitBlank]);
  await submit(room, omitted, [choice]);
  const inspect = async ({ runId, studentId }) => {
    const { nodes, progress } = await readView(room, runId, studentId);
    const attempts = evidence(room.db, runId, 'Attempt').filter(e => e.skeleton.slot === 1);
    const { data } = await room.request(teacher, '/view/interaction', { run: runId });
    return {
      submitted: data.slots[1].submitted,
      raw: attempts.map(e => JSON.parse(e.payload).body.cmd?.answer),
      entries: nodes.node_1.attempts.flatMap(a => a.deliveries.flatMap(d => d.entries.map(e => e.payload.kind))),
      counts: [progress.submittedNodes, progress.explicitBlankNodes, progress.unansweredNodes],
    };
  };
  assert.deepEqual([await inspect(blank), await inspect(omitted)], [
    { submitted: true, raw: [null], entries: ['explicit_blank'], counts: [1, 1, 0] },
    { submitted: false, raw: [], entries: [], counts: [1, 0, 1] },
  ]);
});

for (const [name, weights, bp] of [
  ['weighted', [6000, 4000], 8000],
  ['equal', [5000, 5000], 7500],
  // 3333 + 6667 × 1/2 = 6666.5，按整卷取整。
  ['fraction', [3333, 6667], 6667],
]) {
  test('P08 末笔手批半分，锁卷 ' + weights.join('/') + ' 应得 ' + bp + ' 基点', async t => {
    const room = await classroom(t);
    const [paper] = await issue(room, name, { weights });
    const { runId: run } = paper;
    await submit(room, paper, [explanation, choice]);
    await release(room, paper);
    const pending = await settlement(room, paper);
    assert.deepEqual(pending.stored, ['SUBMITTED_FROZEN', null]);
    assert.deepEqual(pending.published, []);
    assert.deepEqual(pending.teacher, ['PENDING_EVAL', null]);
    assert.deepEqual(pending.replay, ['PENDING_EVAL', null]);
    const [written, selected] = evidence(room.db, run, 'Attempt');
    assert.deepEqual([written, selected].map(e => [e.skeleton.slot, JSON.parse(e.payload).body.cmd.answer]),
      [[1, explanation.answer], [0, choice.answer]]);
    const fact = await markHalf(room, paper);
    const grades = evidence(room.db, run, 'Evaluate');
    assert.deepEqual(grades.map(e => [e.skeleton.slot, e.skeleton.parentSeqs, e.skeleton.envelope.authority, e.bp]), [
      [0, [selected.seq], 'deterministic', 10000],
      [1, [written.seq], 'teacher', 5000],
    ]);
    assert.equal(JSON.parse(grades[1].payload).factId, fact.factId);
    assert.deepEqual(await settlement(room, paper), expected(bp, [0, 1]));
    const original = events(room.db, run);
    await room.restart();
    assert.deepEqual(await markHalf(room, paper), fact);
    assert.deepEqual(events(room.db, run), original);
    assert.deepEqual(await settlement(room, paper), expected(bp, [0, 1]));
  });
}

test('P08 人工半分、自评和自动分分别读回，不能把人工判分当自动判分', async t => {
  const room = await classroom(t);
  const [paper] = await issue(room, 'channels');
  const { runId: run } = paper;
  await submit(room, paper, [choice, explanation]);
  await markHalf(room, paper);
  await release(room, paper);
  const { data: receipt } = await room.request(student, '/exam/self-review', { run, slot: 1, bp: 9000, nonce: 'self' });
  assert.deepEqual([receipt.scoreAuto, receipt.scoreSelf], [null, 9000]);
  for (const actor of [teacher, student]) {
    const channels = [];
    for (const slot of [0, 1]) {
      const { data } = await room.request(actor, '/exam/rollup', { run, slot });
      channels.push([data.attemptCount, data.scoreAuto, data.scoreManual, data.scoreSelf, data.effectiveBp]);
    }
    assert.deepEqual(channels, [[1, 10000, null, null, 10000], [1, null, 5000, 9000, 5000]]);
  }
  assert.deepEqual(await settlement(room, paper), expected(8000, [0, 1]));
});

test('P08 两题各得半分的卷面只舍入一次，1666.5 加 3333.5 恰好是 5000', () => {
  const rows = [
    { i: 0, seq: 1, epoch: 0 },
    { i: 1, seq: 2, epoch: 0 },
    { i: 0, seq: 3, attempt: 1, epoch: 0, bp: 5000, human: true, weight: 9 },
    { i: 1, seq: 4, attempt: 2, epoch: 0, bp: 5000, human: true, weight: 9 },
  ];
  const result = reduce([3333, 6667], [0, 0], rows, true);
  assert.deepEqual([result.status, result.score], ['EVALUATED', 5000]);
});

test('P08 自动评价过期即待判，旧人工分保留并标记复核，重复乱序不改变新裁决', () => {
  const first = { i: 0, seq: 1, epoch: 0 };
  const second = { i: 1, seq: 2, epoch: 0 };
  const auto = { i: 0, seq: 3, attempt: 1, epoch: 0, bp: 10000, human: false, weight: 5 };
  const manual = { i: 1, seq: 4, attempt: 2, epoch: 0, bp: 5000, human: true, weight: 9 };
  const replacement = { ...auto, seq: 5, epoch: 1, bp: 0 };
  const grade = rows => {
    const { status, score, needs_human_recheck } = reduce([6000, 4000], [1, 1], rows, true);
    return [status, score, needs_human_recheck];
  };
  assert.deepEqual(grade([manual, auto, second, first, auto]), ['PENDING_EVAL', null, true]);
  for (const rows of [
    [first, second, auto, manual, replacement],
    [replacement, manual, first, second, replacement, auto, manual],
  ]) {
    assert.deepEqual(grade(rows), ['EVALUATED', 2000, true]);
  }
});
