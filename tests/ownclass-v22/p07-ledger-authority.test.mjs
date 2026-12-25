import assert from 'node:assert/strict';
import test from 'node:test';
import { readRunMarks, reduce } from '../../packages/ownclass-l3/flow.mjs';
import { bootstrap, concepts, portalCommands, readView, student, teacher } from './fixtures/p05-service-bench.mjs';
import { classroom, evidence, one, portal, snapshot, write } from './fixtures/p07-ledger-room.mjs';

const types = [
  ['choice', '1', 'recognition', { options: ['1', '2'], answers: { kind: 'choice', index: 1 } }],
  ['fill', '2', 'cued', { answers: { kind: 'fill', blanks: [['2']] } }],
  ['response', '两边同时减去一', 'constructed', {}],
];

for (const [type, value, outputForm, fields] of types) {
  test('P07 ' + type + ' 以真实题型、场次、提示、学生伴学和存疑签章', async t => {
    const room = await classroom(t);
    const runId = 'run_' + type;
    const entityId = 'item_' + type;
    const lockId = 'item_lock_' + type;
    const cohortId = 'session_' + type;
    const policy = { containerKind: 'inline_lecture', aiAssistance: 'open' };
    const kind = type === 'choice' ? 'auto' : 'manual';
    const authored = await room.request(teacher, '/teacher/author', {
      entities: [{ id: entityId, descriptor: { type, stemMd: '等式平衡', ...fields } }],
      edges: [{ src: entityId, dst: 'equation', kind: 'Assesses' }],
      locks: [{ entityId, lockId, weights: [10000] }],
      cohorts: [{ cohortId, lockId, entityId, policy }],
      runs: [{ runId, studentId: student, entityId, lockId, cohortId, kinds: [kind] }],
    });
    assert.deepEqual(authored.data.createdRuns, [runId]);
    const opened = await bootstrap(room, runId);
    const { data } = await room.request(student, '/api/kernel/runs/' + runId + '/bootstrap');
    const { publicItems, spec } = data.value;
    assert.equal(publicItems[0].publicPayload.questionType, type);
    const [{ nodeId, slots }] = spec.nodes;
    assert.deepEqual(opened, { runId, nodeId, slotId: slots[0].slotId });
    const [hint, submit] = portalCommands({ runId, nodeId, slotId: slots[0].slotId }, value);
    assert.equal(one(room.db, runId, 'Govern').skeleton.envelope.exposure, 0);
    await portal(room, hint);
    await room.request(student, '/draft/progress', { run: runId, slot: 0, studentFlag: 'unsure' });
    await room.request(student, '/ai', { run: runId, suggestion: '等式两边做了相同的操作吗？' });
    await room.restart();
    const refreshed = await room.request(student, '/portal/snapshot', {});
    assert.equal(refreshed.data.runs.find(r => r.runId === runId).exposureWatermark, 2);
    await portal(room, submit);
    const attempt = one(room.db, runId, 'Attempt');
    assert.deepEqual(JSON.parse(attempt.concept_ids), ['equation']);
    assert.equal(attempt.lock_id, lockId);
    assert.equal(attempt.skeleton.slot, 0);
    assert.deepEqual(attempt.skeleton.envelope, {
      authority: 'student', authorityWeight: 1, exposure: 2, ai: 1,
      container: 'inline_lecture', outputForm, studentFlag: 'unsure',
    });
    if (kind === 'auto') {
      const evaluation = one(room.db, runId, 'Evaluate');
      assert.deepEqual(evaluation.skeleton.parentSeqs, [attempt.seq]);
      assert.deepEqual(evaluation.skeleton.envelope, {
        authority: 'deterministic', authorityWeight: 5, exposure: 2, ai: 1,
        container: 'inline_lecture', outputForm, studentFlag: 'unsure',
      });
    }
  });
}

test('P07 教师暂存的建议不算学生使用伴学，同题另一场的提示不污染本场', async t => {
  const room = await classroom(t);
  for (const run of ['first', 'second']) {
    room.create(run);
    await write(room, run, 'begin', { type: 'begin' });
  }
  await write(room, 'first', 'hint', { type: 'hint' });
  await room.request(teacher, '/ai', { run: 'second', suggestion: '教师的批阅意见' });
  await write(room, 'second', 'answer', { type: 'attempt', i: 0, answer: '独立作答' });
  assert.deepEqual(one(room.db, 'second', 'Attempt').skeleton.envelope, {
    authority: 'student', authorityWeight: 1, exposure: 0, ai: 0,
    container: 'assignment', outputForm: 'constructed', studentFlag: null,
  });
});

test('P07 已看答案后刷新再点提示，暴露保留在最高水位', async t => {
  const room = await classroom(t);
  const run = 'exposure';
  room.create(run);
  const [hint, submit] = portalCommands(await bootstrap(room, run));
  await portal(room, { ...hint, observationType: 'reveal', operationId: 'reveal' });
  await room.request(student, '/api/kernel/runs/' + run + '/bootstrap');
  await portal(room, hint);
  await portal(room, submit);
  assert.deepEqual(evidence(room.db, run, 'ObserveAid').map(e => e.skeleton.envelope.exposure), [3, 3]);
  assert.equal(one(room.db, run, 'Attempt').skeleton.envelope.exposure, 3);
  assert.equal((await room.request(teacher, '/exam/rollup', { run, slot: 0 })).data.hadPostRevealOnly, true);
});

test('P07 伪造签章被拒后原号可正常交付，不能留下作答或升权', async t => {
  const room = await classroom(t);
  for (const [name, value] of Object.entries({
    authority: 'teacher', authorityWeight: 9, exposure: 0, ai: 3, container: 'course',
  })) {
    await t.test(name, async () => {
      const run = 'tamper_' + name;
      room.create(run);
      const [hint, submit] = portalCommands(await bootstrap(room, run));
      await portal(room, hint);
      const before = snapshot(room.db);
      const forged = { [name]: value };
      const cmd = { type: 'attempt', i: 0, answer: submit.entries[0].payload.value };
      await write(room, run, submit.operationId, { ...cmd, ...forged }, student, 403);
      assert.deepEqual(snapshot(room.db), before);
      const denied = await portal(room, { ...submit, ...forged }, student, 400);
      assert.equal(denied.error.code, 'VALIDATION_FAILED');
      assert.deepEqual(snapshot(room.db), before);
      await portal(room, submit);
      const { envelope } = one(room.db, run, 'Attempt').skeleton;
      assert.deepEqual([envelope.authority, envelope.authorityWeight, envelope.exposure, envelope.ai, envelope.container],
        ['student', 1, 2, 0, 'assignment']);
    });
  }
});

for (const origin of ['portal', 'exam']) {
  test('P07 ' + origin + ' 自动评分的已存签章和仲裁都取规则判分器权重', async t => {
    const room = await classroom(t);
    room.create(origin, student, 'auto');
    const [hint, submit] = portalCommands(await bootstrap(room, origin), '1');
    await portal(room, hint);
    if (origin === 'portal') {
      await portal(room, submit);
    } else {
      await room.request(student, '/exam/submit', {
        run: origin, nonce: submit.operationId, answers: [{ slot: 0, answer: { kind: 'choice', index: 1 } }],
      });
    }
    const attempt = one(room.db, origin, 'Attempt');
    const row = one(room.db, origin, 'Evaluate');
    const { authority, authorityWeight, exposure } = row.skeleton.envelope;
    const marks = readRunMarks(room.db, origin);
    const result = marks.find(e => e.seq === row.seq);
    assert.equal(row.bp, 10000);
    assert.deepEqual(JSON.parse(row.concept_ids), concepts);
    assert.deepEqual(row.skeleton.parentSeqs, [attempt.seq]);
    assert.deepEqual([row.grader_id, row.rule_version, result.attempt, exposure],
      ['ownclass.deterministic-v22', '2.2.0', attempt.seq, 2]);
    assert.deepEqual([row.actor_role, authority, authorityWeight, result.weight, result.human],
      ['deterministic', 'deterministic', 5, 5, false]);
  });
}

test('P07 教师在提示后手批，保留学生现场、知识点与所指尝试', async t => {
  const room = await classroom(t);
  const run = 'manual';
  room.create(run);
  const [hint, submit] = portalCommands(await bootstrap(room, run));
  await portal(room, hint);
  await room.request(student, '/draft/progress', { run, slot: 0, studentFlag: 'confident' });
  const delivery = await portal(room, submit);
  await write(room, run, 'seal', { type: 'seal' });
  const graded = await portal(room, {
    kind: 'record_verdict', action: 'assert', runId: run, operationId: 'manual_mark',
    target: { scope: 'slot', deliveryId: delivery.fact.factId, slotId: submit.entries[0].slotId },
    lane: 'manual', outcome: 'partial', rationale: '列式正确',
  }, teacher);
  const row = one(room.db, run, 'Evaluate');
  assert.equal(JSON.parse(row.payload).factId, graded.fact.factId);
  assert.deepEqual(row.skeleton.parentSeqs, [one(room.db, run, 'Attempt').seq]);
  assert.deepEqual([row.grader_id, row.actor_role, row.bp], ['ownclass.teacher-rubric', 'teacher', 5000]);
  assert.deepEqual(row.skeleton.envelope, {
    authority: 'teacher', authorityWeight: 9, exposure: 2, ai: 0,
    container: 'assignment', outputForm: 'constructed', studentFlag: 'confident',
  });
  assert.deepEqual(JSON.parse(row.concept_ids), concepts);
  assert.equal(readRunMarks(room.db, run).find(e => e.seq === row.seq).weight, 9);
});

function replay(marks, epoch, score, recheck) {
  const expected = { status: 'EVALUATED', score, needs_human_recheck: recheck };
  for (const input of [marks, marks.toReversed(), [...marks.slice(1), ...marks.toReversed(), marks[0]]]) {
    assert.deepEqual(reduce([10000], [epoch], input, true), expected);
  }
}

test('P07 旧纪元自动回包失效，教师改判胜过新自动分，重放与现场一致', async t => {
  const room = await classroom(t);
  const run = 'mixed';
  room.create(run, student, 'auto');
  const [, submit] = portalCommands(await bootstrap(room, run), '1');
  const delivered = await portal(room, submit);
  await write(room, run, 'seal', { type: 'seal' });
  const change = {
    kind: 'record_verdict', action: 'assert', runId: run, operationId: 'mark',
    target: { scope: 'slot', deliveryId: delivered.fact.factId, slotId: submit.entries[0].slotId },
    lane: 'manual', outcome: 'partial', rationale: '保留部分得分',
  };
  const first = await portal(room, change, teacher);
  await write(room, run, 'publish', { type: 'publish' }, teacher);
  const view = async () => (await room.request(teacher, '/view/interaction', { run })).data;
  assert.equal((await view()).score, 5000);
  const correction = { entityId: 'q_auto', runs: [run], slot: 0, nonce: 'new_rules' };
  const locked = () => room.db.prepare("SELECT * FROM snapshot_locks WHERE lock_id='lock_auto'").get();
  const original = locked();
  assert.equal(original.errata_epoch, 1);
  const saved = snapshot(room.db);
  const changes = () => room.svc.db.prepare('SELECT total_changes() AS n').get().n;
  const count = changes();
  await room.request(teacher, '/teacher/errata', { ...correction, newAutoBp: 0 }, 403);
  assert.equal(changes(), count);
  assert.deepEqual(snapshot(room.db), saved);
  assert.deepEqual(locked(), original);
  const descriptor = { type: 'choice', stemMd: '一加一等于几？', options: ['1', '2'], answers: { kind: 'choice', index: 0 } };
  const { data } = await room.request(teacher, '/teacher/errata', { ...correction, descriptor });
  assert.deepEqual(data.results, [{ runId: run, phaseAfterErrata: 'RELEASED', immediateAckPhase: 'RELEASED' }]);
  assert.deepEqual(locked(), original);
  const late = { type: 'grade', i: 0, epoch: 0, bp: 9700 };
  const before = evidence(room.db, run, 'Evaluate');
  await write(room, run, 'late', late, teacher);
  assert.deepEqual(evidence(room.db, run, 'Evaluate'), before);
  assert.deepEqual(before.map(e => [e.bp, e.errata_epoch, e.skeleton.errataEpoch]), [[10000, 1, 1], [5000, 1, 1], [0, 2, 2]]);
  const attempt = one(room.db, run, 'Attempt');
  for (const event of before) {
    assert.deepEqual([event.lock_id, event.skeleton.revision, event.skeleton.parentSeqs],
      ['lock_auto', original.rev, [attempt.seq]]);
  }
  const latest = await view();
  const marks = readRunMarks(room.db, run);
  replay(marks, 1, 5000, true);
  assert.deepEqual(marks.map(m => [m.epoch, m.errataEpoch]), [[0, 1], [0, 1], [0, 1], [1, 2]]);
  assert.deepEqual([latest.score, latest.needsHumanRecheck, latest.slots[0].bp, latest.slots[0].needsHumanRecheck],
    [5000, true, 5000, true]);
  assert.deepEqual(marks.slice(1).map(m => [m.weight, m.human]), [[5, false], [9, true], [5, false]]);
  assert.deepEqual(before.map(e => e.skeleton.envelope.authorityWeight), [5, 9, 5]);
  const [seen] = (await readView(room, run, teacher)).nodes[submit.nodeId].feedback.unitVerdicts;
  assert.deepEqual([seen.latestCasRevision, seen.winningFactId], [1, first.fact.factId]);
  const current = await portal(room, {
    ...change, operationId: 'confirm', outcome: 'correct', expectedRevision: seen.latestCasRevision,
  }, teacher);
  assert.ok(current.fact.factId);
  assert.equal(current.fact.casRevision, 2);
  const verified = await view();
  assert.deepEqual([verified.score, verified.needsHumanRecheck], [10000, false]);
  replay(readRunMarks(room.db, run), 1, 10000, false);
  await room.restart();
  assert.deepEqual(await view(), verified);
});

test('P07 锁单修订不随重答改变，评分只指向同一槽的最新尝试', async t => {
  const room = await classroom(t);
  const run = 'epoch';
  room.create(run);
  const lock = () => room.db.prepare("SELECT rev,errata_epoch FROM snapshot_locks WHERE lock_id='lock_manual'").get();
  const original = lock();
  assert.equal(original.errata_epoch, 1);
  await write(room, run, 'open', { type: 'begin' });
  const a = await write(room, run, 'a', { type: 'attempt', i: 0, answer: '第一答' });
  const b = await write(room, run, 'b', { type: 'attempt', i: 0, answer: '第二答' });
  await write(room, run, 'late', { type: 'grade', i: 0, epoch: 0, bp: 9700 }, teacher);
  assert.deepEqual(evidence(room.db, run, 'Evaluate'), []);
  await write(room, run, 'current', { type: 'grade', i: 0, epoch: 1, bp: 7400 }, teacher);
  assert.deepEqual(lock(), original);
  const evaluation = one(room.db, run, 'Evaluate');
  assert.deepEqual(evaluation.skeleton.parentSeqs, [b.seq]);
  const rows = [...evidence(room.db, run, 'Attempt'), evaluation];
  assert.deepEqual(rows.map(e => [e.seq, e.errata_epoch, e.skeleton.errataEpoch, e.skeleton.revision]),
    [[a.seq, 1, 1, original.rev], [b.seq, 1, 1, original.rev], [evaluation.seq, 1, 1, original.rev]]);
  const marks = readRunMarks(room.db, run);
  assert.deepEqual(marks.map(m => [m.seq, m.epoch]), [[a.seq, 0], [b.seq, 1], [evaluation.seq, 1]]);
  replay(marks, 1, 7400, false);
});

test('P07 同一尝试的低权重覆写无效，旧人工须经本纪元人工复核', () => {
  const answer = { seq: 1, i: 0 };
  const auto = { seq: 2, i: 0, attempt: 1, epoch: 0, human: false, weight: 5, bp: 9700 };
  const human = { ...auto, seq: 3, human: true, weight: 9, bp: 7200, overrides: [2] };
  const regrade = { ...auto, seq: 4, epoch: 1, bp: 0, overrides: [3] };
  const confirmed = { ...human, seq: 5, epoch: 1, bp: 8200, overrides: [3] };
  assert.deepEqual(reduce([10000], [1], [auto, answer], true),
    { status: 'PENDING_EVAL', score: null, needs_human_recheck: false });
  replay([answer, auto, human, regrade], 1, 7200, true);
  replay([answer, auto, human, regrade, confirmed], 1, 8200, false);
  assert.throws(() => reduce([10000], [1], [answer, auto, { ...auto, bp: 0 }], true), /INVALID_OR_DENIED/);
});
