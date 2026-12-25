import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  answer, assertDelivery, assertTime, bootstrap, command, concepts, events, kinds, measureCommand,
  openClass, portalCommands, question, readView, space, student, teacher, worksheet,
} from './fixtures/p05-service-bench.mjs';

async function setup(t, students) {
  const room = await openClass({ students });
  t.after(() => room.close());
  return room;
}

async function write(room, run, nonce, cmd, actor = student, status = 200) {
  const result = await room.request(actor, '/write', { run, nonce, command: cmd }, status);
  if (status === 200) {
    assert.deepEqual(command(room.db, run, nonce, actor), { body: cmd, ack: result.data });
    const row = events(room.db, run).find(e => e.seq === result.data.seq);
    assert.ok(row, '收据指向本场次已提交的事实');
    assertTime(row, result);
  }
  return result.data;
}

async function rollup(room, run, status = 200) {
  const out = await room.request(teacher, '/exam/rollup', { run, slot: 0, policy: 'latest_attempt' }, status);
  return out.data;
}

test('P05 原生命令有独立收据，首次有效手批另增一条有作答前驱的裁定', async t => {
  const room = await setup(t);
  const run = 'run_native';
  room.create(run);
  await write(room, run, 'start', { type: 'begin' });
  await write(room, run, 'hint', { type: 'hint' });
  const attempt = await write(room, run, 'answer', { type: 'attempt', i: 0, answer });
  const pending = await rollup(room, run);
  assert.equal(pending.attemptCount, 1);
  assert.equal(pending.winningAttemptSeq, attempt.seq);
  assert.equal(pending.hadPostRevealOnly, true);
  assert.equal(pending.effectiveBp, null);
  const grade = await write(room, run, 'grade', { type: 'grade', i: 0, epoch: 0, bp: 7300 }, teacher);
  const rows = events(room.db, run);
  assert.deepEqual(kinds(rows), ['Govern', 'ObserveAid', 'Attempt', 'Govern', 'Evaluate']);
  assert.equal(rows[2].seq, attempt.seq);
  assert.equal(JSON.parse(rows[2].payload).body.cmd.answer, answer);
  assert.equal(rows[3].seq, grade.seq);
  assert.equal(rows[4].bp, 7300);
  assert.equal(room.db.prepare('SELECT attempt FROM oc_marks WHERE seq=?').get(rows[4].seq).attempt, attempt.seq);
  assert.equal((await rollup(room, run)).scoreManual, 7300);
  assert.deepEqual((await room.request(teacher, '/view/interaction', { run })).data.concepts, concepts);
  assert.equal((await room.request(student, '/view/interaction', { run })).data.slots[0].submitted, true);
});

test('P05 K01 作答拒绝未登记的嵌套正文，原操作号可改回合法输入', async t => {
  const room = await setup(t);
  const run = 'run_bad_body';
  room.create(run);
  await write(room, run, 'start', { type: 'begin' });
  const before = events(room.db, run);
  const cmd = { type: 'attempt', i: 0, answer: { unexpectedPrivateText: '未登记的私密字段' } };
  await write(room, run, 'retry', cmd, student, 403);
  assert.deepEqual(events(room.db, run), before);
  assert.equal(room.db.prepare('SELECT count(*) AS n FROM causal_events').get().n, before.length);
  assert.equal(room.db.prepare('SELECT count(*) AS n FROM oc_commands').get().n, 1);
  assert.equal((await rollup(room, run)).attemptCount, 0);
  await write(room, run, 'retry', { ...cmd, answer });
  assert.deepEqual(kinds(events(room.db, run)), ['Govern', 'Attempt']);
  assert.equal((await rollup(room, run)).attemptCount, 1);
});

// 在可抛库中临时追加受损副本。保留原行及全部触发器，回滚后再从接口核原值。
async function withAttemptCopy(room, original, mutate, verify, orphan = false) {
  const db = room.svc.db;
  const skeleton = JSON.parse(original.skeleton_json);
  mutate(skeleton);
  db.exec('BEGIN IMMEDIATE');
  try {
    const { lastInsertRowid: seq } = db.prepare(`
      INSERT INTO causal_events(event_id, lock_id, event_space, actor_role, errata_epoch, grader_id, rule_version,
        concept_ids, occurred_at, recorded_at, bp, skeleton_json, payload)
      SELECT ?, lock_id, event_space, actor_role, errata_epoch, grader_id, rule_version,
        concept_ids, occurred_at, recorded_at, bp, ?, payload FROM causal_events WHERE seq=?`)
      .run('evt:' + randomUUID(), JSON.stringify(skeleton), original.seq);
    assert.equal(db.prepare('INSERT INTO event_links SELECT ?, run, actor FROM event_links WHERE seq=?')
      .run(seq, original.seq).changes, 1);
    if (orphan) {
      assert.equal(db.prepare('UPDATE oc_marks SET seq=? WHERE seq=?').run(seq, original.seq).changes, 1);
    } else {
      assert.equal(db.prepare('INSERT INTO oc_marks SELECT run,?,slot,attempt,epoch,human FROM oc_marks WHERE seq=?')
        .run(seq, original.seq).changes, 1);
    }
    await verify(seq);
  } finally {
    db.exec('ROLLBACK');
  }
}

test('P05 K01 教师汇总必须拒读受损作答，逐一恢复后读回原值', async t => {
  const room = await setup(t);
  const run = 'run_bad_skeleton';
  room.create(run);
  await write(room, run, 'start', { type: 'begin' });
  await write(room, run, 'help', { type: 'hint' });
  const attempt = await write(room, run, 'answer', { type: 'attempt', i: 0, answer });
  const original = events(room.db, run);
  const expected = await rollup(room, run);
  assert.equal(expected.winningAttemptSeq, attempt.seq);
  assert.equal(expected.hadPostRevealOnly, true);
  await t.test('原作答与副本各有一条完整关联，汇总选择最新一笔', async () => {
    await withAttemptCopy(room, original.at(-1), () => {}, async seq => {
      assert.deepEqual(await rollup(room, run), { ...expected, attemptCount: expected.attemptCount + 1, winningAttemptSeq: seq });
    });
    assert.deepEqual(events(room.db, run), original);
    assert.deepEqual(await rollup(room, run), expected);
  });
  await t.test('把评分关联移到副本会使原尝试缺边，即使两条正文都合法也须拒绝', async () => {
    await withAttemptCopy(room, original.at(-1), () => {}, async () => {
      assert.equal(await rollup(room, run, 403), null);
    }, true);
    assert.deepEqual(events(room.db, run), original);
    assert.deepEqual(await rollup(room, run), expected);
  });
  for (const [name, mutate] of [
    ['未知版本', s => { s.schemaVersion = 9001; }],
    ['未知种类', s => { s.kind = 'UnknownAttempt'; }],
    ['信封夹带私密正文', s => { s.envelope.answer = '私密文字'; }],
    ['缺少必需版本', s => { delete s.schemaVersion; }],
  ]) {
    await t.test(name, async () => {
      try {
        await withAttemptCopy(room, original.at(-1), mutate, async () => {
          assert.equal(await rollup(room, run, 403), null);
        });
      } finally {
        assert.deepEqual(events(room.db, run), original);
        assert.deepEqual(await rollup(room, run), expected);
      }
    });
  }
});

test('P05 门户开场、展开提示和交付分别新增一条事实，同操作号重试不多写', async t => {
  const room = await setup(t);
  const run = 'run_portal';
  room.create(run);
  const target = await bootstrap(room, run);
  const [hint, submit] = portalCommands(target);
  const before = (await room.request(student, '/portal/snapshot', {})).data;
  assert.equal(before.runs.find(item => item.runId === run).exposureWatermark, 0);
  const observed = await measureCommand(room, hint);
  const delivered = await measureCommand(room, submit);
  const rows = events(room.db, run);
  assert.deepEqual(kinds(rows), ['Govern', 'ObserveAid', 'Attempt']);
  assert.deepEqual(rows.slice(1).map(row => row.seq), [observed.seq, delivered.seq]);
  assert.equal(new Set(rows.map(row => row.event_id)).size, 3);
  assert.equal(rows[2].bp, null);
  assert.equal(rows[2].skeleton_json.includes(answer), false);
  const reply = await room.request(student, `/api/kernel/runs/${run}/commands`, submit);
  assert.deepEqual(reply.data.value.fact, delivered.fact);
  assertDelivery(await readView(room, run), submit, delivered.fact.factId);
  assert.deepEqual(events(room.db, run), rows);
  assert.equal(room.db.prepare('SELECT count(*) n FROM oc_commands').get().n, 3);
});

test('P05 客观题交付同步产生尝试、判分命令与裁定，原始分和教师读数均为满分', async t => {
  const room = await setup(t);
  const run = 'run_choice';
  room.create(run, student, 'auto');
  const [hint, submit] = portalCommands(await bootstrap(room, run), '1');
  await measureCommand(room, hint);
  await measureCommand(room, submit, { auto: true });
  const rows = events(room.db, run);
  assert.deepEqual(kinds(rows), ['Govern', 'ObserveAid', 'Attempt', 'Govern', 'Evaluate']);
  assert.equal(command(room.db, run, 'autograde:' + submit.operationId, 'system_auto_grader').ack.seq, rows[3].seq);
  assert.equal(rows[4].bp, 10000);
  assert.equal((await rollup(room, run)).scoreAuto, 10000);
});

test('P05 教师发题，学生提示后交卷，教师手批，重启后原答、前驱、时间和成绩不变', async t => {
  const room = await setup(t);
  const mutate = async (op, params) => (await room.request(teacher, '/portal/mutate', { op, params })).data.data;
  const { units } = await mutate('teacher.commitImport', { markdown: worksheet, filename: 'equation.md' });
  assert.equal(units.length, 1);
  const { assignments } = await mutate('teacher.createAssignment', {
    title: '等式性质', studentIds: [student], unitIds: [units[0].id], answerRelease: 'on_submit',
    allowPerQuestionFeedback: false, allowRedo: false,
  });
  const path = '/api/student/assignments/' + assignments[0].id;
  const opened = await room.request(student, path + '/attempt', { feedbackMode: 'after_attempt', redo: false });
  const run = opened.data.data.runId;
  const [hint, submit] = portalCommands(await bootstrap(room, run));
  // 正式发布从试卷实体锁卷。当前未把题目知识标签转换为试卷的 Assesses 边。
  await measureCommand(room, hint, { expectedConcepts: [] });
  const delivered = await measureCommand(room, submit, { expectedConcepts: [] });
  const sealed = await room.request(student, path + '/submit', { runId: run });
  assert.ok(sealed.data.data.submittedAt);
  const pending = await room.request(teacher, '/portal/query', { op: 'teacher.pendingMarks', params: {} });
  const cards = pending.data.data.marks;
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.equal(card.questionId, 'eq-p05');
  assert.equal(card.deliveryId, delivered.fact.factId);
  const frozen = (await room.request(student, '/view/interaction', { run })).data;
  assert.deepEqual([frozen.phase, frozen.effectiveReleased, frozen.score], ['SUBMITTED_FROZEN', false, undefined]);
  const beforeGrade = events(room.db, run);
  assert.deepEqual(kinds(beforeGrade), ['Govern', 'ObserveAid', 'Attempt', 'Govern', 'Govern']);
  assert.deepEqual(beforeGrade.map(row => JSON.parse(row.payload).body.cmd.type),
    ['begin', 'hint', 'attempt', 'seal', 'publish']);
  const rationale = '说明了移项依据。';
  const graded = await room.request(teacher, `/api/kernel/runs/${run}/commands`, {
    kind: 'record_verdict', action: 'assert', runId: run, operationId: randomUUID(),
    target: { scope: 'slot', deliveryId: card.deliveryId, slotId: card.slotId, unitId: card.targetUnitId },
    lane: 'manual', expectedRevision: 'append_only', outcome: 'correct', score: 1, rationale,
  });
  assert.ok(graded.data.value.fact.factId);
  const original = events(room.db, run);
  assert.deepEqual(original.slice(0, beforeGrade.length), beforeGrade);
  const added = original.slice(beforeGrade.length);
  assert.deepEqual(kinds(added), ['Evaluate', 'Govern.RunReleased']);
  const [evaluation, release] = added;
  assertTime(evaluation, graded);
  assert.equal(evaluation.bp, 10000);
  assert.deepEqual(JSON.parse(evaluation.skeleton_json).parentSeqs, [delivered.seq]);
  assert.equal(evaluation.skeleton_json.includes(rationale), false);
  assert.equal(JSON.parse(evaluation.payload).factId, graded.data.value.fact.factId);
  assert.equal(JSON.parse(evaluation.payload).rationale, rationale);
  assertTime(release, graded);
  assert.equal(release.bp, 10000);
  assert.deepEqual(JSON.parse(release.payload).body, { type: 'Govern.RunReleased', id: run });
  async function verify() {
    assert.deepEqual(events(room.db, run), original);
    assert.equal(room.db.prepare('SELECT attempt FROM oc_marks WHERE seq=?').get(evaluation.seq).attempt, delivered.seq);
    const detail = await rollup(room, run);
    assert.equal(detail.winningAttemptSeq, delivered.seq);
    assert.equal(detail.scoreManual, 10000);
    assert.equal(detail.scoreAuto, null);
    const view = await readView(room, run);
    assert.equal(view.runCompleted, true);
    assertDelivery(view, submit, delivered.fact.factId);
    const released = (await room.request(student, '/view/interaction', { run })).data;
    assert.deepEqual([released.phase, released.effectiveReleased], ['RELEASED', true]);
    assert.equal(released.score, 10000);
  }
  await verify();
  await room.restart();
  await verify();
});

const immutable = [
  'seq', 'event_id', 'lock_id', 'event_space', 'actor_role', 'errata_epoch', 'grader_id',
  'rule_version', 'concept_ids', 'occurred_at', 'recorded_at', 'bp', 'skeleton_json',
];

function fingerprint(rows) {
  const values = rows.map(row => {
    assert.deepEqual(Object.keys(row), [...immutable, 'payload']);
    return immutable.map(name => [name, typeof row[name], row[name]]);
  });
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

async function reviewedRun(room, run) {
  room.create(run);
  const [hint, submit] = portalCommands(await bootstrap(room, run));
  await measureCommand(room, hint);
  const attempt = await measureCommand(room, submit);
  await write(room, run, 'seal', { type: 'seal' });
  const self = await room.request(student, '/exam/self-review', { run, slot: 0, bp: 7500 });
  assert.equal(self.data.attemptSeq, attempt.seq);
  assert.equal(self.data.scoreSelf, 7500);
  assert.equal(self.data.scoreAuto, null);
  await write(room, run, 'grade', { type: 'grade', i: 0, epoch: 0, bp: 7300 }, teacher);
  const rows = events(room.db, run);
  assert.deepEqual(kinds(rows), ['Govern', 'ObserveAid', 'Attempt', 'Govern', 'EvaluateSelf', 'Govern', 'Evaluate']);
  assert.equal(self.data.eventSeq, rows[4].seq);
  assertTime(rows[4], self);
  assert.deepEqual(JSON.parse(rows[4].skeleton_json).parentSeqs, [attempt.seq]);
  assert.equal(JSON.parse(rows[6].payload).body.attempt, attempt.seq);
  assert.deepEqual(JSON.parse(rows[2].concept_ids), concepts);
  const view = await rollup(room, run);
  assert.equal(view.winningAttemptSeq, attempt.seq);
  assert.equal(view.scoreSelf, 7500);
  assert.equal(view.scoreManual, 7300);
  assert.equal(view.scoreAuto, null);
  return { rows, view, submit, attempt };
}

function removeRun(room, run) {
  const eraseOpId = randomUUID();
  room.svc.stores.store.append({
    namespaceId: space, eraseOpId, scope: { kind: 'run', runId: run }, participants: ['workspace'],
  });
  const authority = new DatabaseSync(join(room.dir, 'authority.db'), { readOnly: true });
  try {
    const entry = authority.prepare('SELECT * FROM erasure_ledger WHERE erase_op_id=?').get(eraseOpId);
    assert.deepEqual([entry.namespace_id, entry.scope_kind, entry.run_id], [space, 'run', run]);
  } finally {
    authority.close();
  }
  return eraseOpId;
}

test('P05 重启保留双时间和自评前驱，按场次移除后重放两次，另一名学生的原答不变', async t => {
  const other = 'student_b';
  const room = await setup(t, [student, other]);
  const run = 'run_retire';
  const { rows, view, submit, attempt } = await reviewedRun(room, run);
  const originalDigest = fingerprint(rows);
  const edges = room.db.prepare('SELECT seq, attempt, slot, epoch, human FROM oc_marks WHERE run=? ORDER BY seq').all(run);
  assert.equal(edges.length, 2);
  assert.equal(edges[1].attempt, attempt.seq);
  const kept = 'run_keep';
  room.create(kept, other);
  const [hint, keepAnswer] = portalCommands(await bootstrap(room, kept, other), '移项就是两边同加或同减。');
  await measureCommand(room, hint, { id: other });
  const keptDelivery = await measureCommand(room, keepAnswer, { id: other });
  const keptRows = events(room.db, kept);
  await room.restart();
  assert.deepEqual(events(room.db, run), rows);
  assert.deepEqual(await rollup(room, run), view);
  assertDelivery(await readView(room, run), submit, attempt.fact.factId);
  assert.equal(command(room.db, run, 'sub:' + submit.operationId).ack.seq, attempt.seq);
  const op = removeRun(room, run);
  for (let pass = 1; pass <= 2; pass++) {
    await room.restart();
    const { db } = room;
    assert.equal(db.prepare('SELECT count(*) n FROM replayed WHERE op=?').get(op).n, 1);
    assert.equal(room.svc.stores.gateOpen(), false);
    const removed = rows.map(row => db.prepare('SELECT * FROM causal_events WHERE seq=?').get(row.seq));
    assert.equal(fingerprint(removed), originalDigest);
    assert.ok(removed.every(row => row.payload === null));
    assert.deepEqual(db.prepare('SELECT * FROM erased_mark_edges ORDER BY seq').all(), edges);
    for (const table of ['event_links', 'oc_marks', 'oc_pages']) {
      assert.equal(db.prepare(`SELECT count(*) n FROM ${table} WHERE run=?`).get(run).n, 0);
    }
    assert.equal(db.prepare("SELECT count(*) n FROM oc_commands WHERE json_extract(k, '$[3]')=?").get(run).n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM slot_self_reviews WHERE run_id=?').get(run).n, 0);
    const result = await room.request(student, `/api/kernel/runs/${run}/view`, undefined, 404);
    assert.equal(result.data.error.code, 'STATE_NOT_ALLOWED');
    assert.equal(result.data.tombstone.kind, 'run_erased');
    assert.deepEqual(events(db, kept), keptRows);
    assertDelivery(await readView(room, kept, other), keepAnswer, keptDelivery.fact.factId);
  }
});

test('P05 计时排除正常重试命中的旧交付收据，下一场新交付仍可采样', async t => {
  const room = await setup(t);
  for (const run of ['run_first', 'run_next']) {
    room.create(run);
    const [hint, submit] = portalCommands(await bootstrap(room, run));
    await measureCommand(room, hint);
    const receipt = await measureCommand(room, submit);
    const original = events(room.db, run);
    await assert.rejects(measureCommand(room, submit), {
      code: 'ERR_ASSERTION', message: /每条命令都须新增相应事实/,
    });
    assert.deepEqual(events(room.db, run), original);
    assertDelivery(await readView(room, run), submit, receipt.fact.factId);
  }
});

test('P05 新版正式写入持久化判分前驱，L2 与 L3 在重启和移除后按同一修订读回', async t => {
  const room = await setup(t);
  const run = 'run_read';
  const { rows, attempt } = await reviewedRun(room, run);
  assert.deepEqual(JSON.parse(rows[6].skeleton_json).parentSeqs, [attempt.seq], '教师判分应在不可擦骨架保存本次作答前驱');
  const { readEvent } = await import('../../packages/ownclass-l2/kernel.mjs');
  const { readLinkedEvent } = await import('../../packages/ownclass-l3/flow.mjs');
  const revision = createHash('sha256').update(JSON.stringify(question)).digest('hex');
  const rules = [
    ['Govern', 'student', null, 0, null],
    ['ObserveAid', 'student', null, 0, null],
    ['Attempt', 'student', 0, 1, null],
    ['Govern', 'student', null, 0, null],
    ['EvaluateSelf', 'student', 0, 1, 7500, 'ownclass.student-self-review', 'v2.2.0'],
    ['Govern', 'teacher', 0, 0, null],
    ['Evaluate', 'teacher', 0, 1, 7300, 'ownclass.teacher-rubric', '2.2.0'],
  ];
  function verify(erased) {
    for (const [i, row] of rows.entries()) {
      const [kind, actorRole, slot, errataEpoch, bp, graderId = null, ruleVersion = null] = rules[i];
      assert.equal(row.errata_epoch, errataEpoch);
      const skeleton = {
        schemaVersion: 2, kind, spaceId: space, revision, errataEpoch, slot, graderId, ruleVersion,
        parentSeqs: bp === null ? [] : [attempt.seq],
        envelope: { authority: actorRole, authorityWeight: actorRole === 'teacher' ? 9 : 1,
          exposure: i === 0 ? 0 : 2, ai: 0, container: 'assignment', outputForm: 'constructed', studentFlag: null },
      };
      assert.deepEqual(JSON.parse(row.skeleton_json), skeleton);
      const expected = {
        sourceVersion: 2, payload: erased ? null : JSON.parse(row.payload),
        skeleton: { ...skeleton, seq: row.seq, eventId: row.event_id, lockId: 'lock_manual', actorRole,
          conceptIds: concepts, occurredAt: row.occurred_at, recordedAt: row.recorded_at, bp },
      };
      assert.deepEqual(readEvent(room.svc.db, row.seq), expected);
      assert.deepEqual(readLinkedEvent(room.svc.db, row.seq), expected);
    }
  }
  verify(false);
  await room.restart();
  verify(false);
  removeRun(room, run);
  await room.restart();
  verify(true);
  await room.restart();
  verify(true);
});

function portalState(db) {
  const tables = ['causal_events', 'event_links', 'oc_marks', 'oc_pages', 'oc_commands', 'oc_runs',
    'snapshot_locks', 'lock_concepts', 'cohort_sessions'];
  return Object.fromEntries(tables.map(table => [table, db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()]));
}

async function rejectPortal(t, room, db, path, body) {
  const before = portalState(db);
  let after;
  try {
    const { data } = await room.request(student, path, body, 400);
    assert.equal(data.ok, false);
    assert.equal(Object.hasOwn(data, 'value'), false);
  } finally {
    after = portalState(db);
    for (const table of Object.keys(before)) {
      const delta = after[table].length - before[table].length;
      if (delta) t.diagnostic(table + ' 行数变化 ' + delta);
    }
    for (const row of after.causal_events.slice(before.causal_events.length)) {
      if (row.bp !== null) t.diagnostic('新增裁定分值 ' + row.bp);
    }
  }
  assert.deepEqual(after, before, '拒绝前后原始事实、关联、页面、收据、场次和锁均不得改变');
}

async function freezeCompanion(room, { runId, nodeId }) {
  const rawContent = {
    engine: 'atrament', logicalWidth: 1000, deleted: [],
    strokes: [{
      id: 'p05_note', tool: 'pen', color: '#0f4c81', weight: 3,
      points: [{ x: 100, y: 90, p: 0.5, t: 0 }, { x: 260, y: 210, p: 0.6, t: 30 }],
    }],
  };
  const { data } = await room.request(student, '/api/kernel/artifacts/freeze', {
    driverKey: 'ownclass.ink@1.0.0', runId, nodeId, rawContent,
  });
  assert.equal(data.ok, true);
  assert.match(data.value.artifactId, /^ink_[a-f0-9]{24}$/);
  assert.equal(data.value.driverId, 'ownclass.ink');
  return data.value;
}

for (const [label, change] of [
  ['合法随答附笔随原答读回', null],
  ['随答附笔多出未声明字段时拒绝，纠正后同号可交', { unexpected: '未声明' }],
  ['随答附笔标识传入私池路径时拒绝，纠正后同号可交', { artifactId: 'artifacts_principal/student_a/p05_note' }],
]) {
  test('P05 U ' + label + '，重试不改快照和收据', async t => {
    const room = await setup(t);
    const run = 'run_ink';
    room.create(run);
    const target = await bootstrap(room, run);
    const [hint, submit] = portalCommands(target);
    await measureCommand(room, hint);
    const ref = await freezeCompanion(room, target);
    const path = '/api/kernel/runs/' + run + '/commands';
    if (change) {
      const before = await readView(room, run);
      await rejectPortal(t, room, room.db, path, { ...submit, companionInk: { ...ref, ...change } });
      assert.deepEqual(await readView(room, run), before);
    }

    const input = { ...submit, companionInk: ref };
    const delivered = await measureCommand(room, input);
    const page = room.db.prepare("SELECT rev, content FROM oc_pages WHERE run=? AND slot=0 AND layer='exam'").get(run);
    const attempt = events(room.db, run).at(-1);
    assert.equal(attempt.seq, delivered.seq);
    assert.deepEqual(JSON.parse(attempt.payload).body.snapshot, { rev: page.rev, text: page.content });
    assert.deepEqual(JSON.parse(page.content).companionInk, ref);
    assert.deepEqual(JSON.parse(page.content).deliveries, [delivered.fact]);
    assert.equal(attempt.skeleton_json.includes(ref.artifactId), false);
    const committed = portalState(room.db);
    const retry = await room.request(student, path, input);
    assert.deepEqual(retry.data.value, { fact: delivered.fact, view: delivered.view });
    assert.deepEqual(portalState(room.db), committed);
  });
}

// 只临时新增锁，原锁和全部触发器保持不变。事务内从服务连接查写入，回滚后另用只读连接核原值。
async function withPortalLock(room, run, changeStem, check) {
  const db = room.svc.db;
  const original = portalState(room.db);
  const lockId = 'lock_copy';
  const { public: raw } = db.prepare("SELECT public FROM snapshot_locks WHERE lock_id='lock_auto'").get();
  const question = JSON.parse(raw);
  assert.equal(question.stemMd, '一加一等于几？');
  if (changeStem) question.stemMd = '三减二等于几？';
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO snapshot_locks(lock_id,space_id,rev,errata_epoch,weights,public,restricted)
      SELECT ?,space_id,rev,errata_epoch,weights,?,restricted FROM snapshot_locks WHERE lock_id='lock_auto'`)
      .run(lockId, JSON.stringify(question));
    db.prepare("INSERT INTO lock_concepts SELECT ?,concept FROM lock_concepts WHERE lock_id='lock_auto'").run(lockId);
    assert.equal(db.prepare('UPDATE oc_runs SET lock=? WHERE id=?').run(lockId, run).changes, 1);
    assert.equal(db.prepare("UPDATE cohort_sessions SET lock_id=? WHERE cohort_id='cohort_auto'").run(lockId).changes, 1);
    return await check(db);
  } finally {
    db.exec('ROLLBACK');
    assert.deepEqual(portalState(room.db), original);
  }
}

for (const [action, started] of [
  ['bootstrap', false], ['submit_delivery', false], ['bootstrap', true], ['submit_delivery', true],
]) {
  const phase = started ? '已开场' : '未开场';
  test('P05 U 锁题公开与受限题干不同时门户拒绝 ' + phase + '的 ' + action + '，恢复原题后可交', async t => {
    const room = await setup(t);
    const run = 'run_stem';
    room.create(run, student, 'auto');
    const base = '/api/kernel/runs/' + run;
    if (started) await bootstrap(room, run);
    // 同一换锁过程先用一致的副本取真实节点和槽，并确认按原题可得满分。
    const submit = await withPortalLock(room, run, false, async db => {
      const state = portalState(db);
      const { data } = await room.request(student, base + '/bootstrap');
      assert.deepEqual(portalState(db), state);
      assert.equal(data.value.publicItems[0].publicPayload.stemMd, '一加一等于几？');
      const [{ nodeId, slots }] = data.value.spec.nodes;
      assert.equal(data.value.initialView.nodes[nodeId].allowedCommands.includes('submit_delivery'), started);
      if (!started) {
        const start = await room.request(student, '/write', { run, nonce: 'open_copy', command: { type: 'begin' } });
        assert.equal(start.data.phase, 'IN_PROGRESS');
      }
      const [, input] = portalCommands({ runId: run, nodeId, slotId: slots[0].slotId }, '1');
      await room.request(student, base + '/commands', input);
      assert.equal(events(db, run).at(-1).bp, 10000);
      return input;
    });
    try {
      await withPortalLock(room, run, true, async db => {
        // 开场前学生原生接口仅返回空题面。教师此时可以读题，开场后再对照学生本人。
        await room.request(started ? student : teacher, '/view/interaction', { run }, 403);
        if (action === 'bootstrap') await rejectPortal(t, room, db, base + '/bootstrap');
        else await rejectPortal(t, room, db, base + '/commands', submit);
      });
    } finally {
      const before = portalState(room.db);
      const restored = await room.request(student, base + '/bootstrap');
      assert.deepEqual(portalState(room.db), before);
      assert.equal(restored.data.value.publicItems[0].publicPayload.stemMd, '一加一等于几？');
      if (!started) {
        const unopened = await room.request(student, '/view/interaction', { run });
        assert.equal(unopened.data.phase, 'NOT_STARTED');
        assert.equal(unopened.data.question, null);
        await bootstrap(room, run);
      }
      const native = await room.request(student, '/view/interaction', { run });
      assert.equal(native.data.question.stemMd, '一加一等于几？');
      const result = await room.request(student, base + '/commands', submit);
      assertDelivery(await readView(room, run), submit, result.data.value.fact.factId);
      assert.deepEqual(kinds(events(room.db, run)), ['Govern', 'Attempt', 'Govern', 'Evaluate']);
      assert.equal((await rollup(room, run)).scoreAuto, 10000);
    }
  });
}

test('P05 U 未开场的非法附笔不得触发自动开场，同号纠正后才写入开场与作答', async t => {
  const room = await setup(t);
  const run = 'run_ink_open';
  room.create(run);
  const base = '/api/kernel/runs/' + run;
  // 从正式门户读取本题的节点和槽，读取本身不应开场。
  let target;
  room.svc.db.exec('BEGIN IMMEDIATE');
  try {
    const before = portalState(room.svc.db);
    const { data } = await room.request(student, base + '/bootstrap');
    assert.deepEqual(portalState(room.svc.db), before);
    const [{ nodeId, slots }] = data.value.spec.nodes;
    target = { runId: run, nodeId, slotId: slots[0].slotId };
  } finally {
    room.svc.db.exec('ROLLBACK');
  }
  const [, submit] = portalCommands(target);
  const ref = await freezeCompanion(room, target);
  assert.deepEqual(events(room.db, run), []);
  await rejectPortal(t, room, room.db, base + '/commands', { ...submit, companionInk: { ...ref, unexpected: true } });
  const accepted = await room.request(student, base + '/commands', { ...submit, companionInk: ref });
  const rows = events(room.db, run);
  assert.deepEqual(kinds(rows), ['Govern', 'Attempt']);
  assert.equal(command(room.db, run, 'sub:' + submit.operationId).ack.seq, rows[1].seq);
  assert.deepEqual(JSON.parse(JSON.parse(rows[1].payload).body.snapshot.text).companionInk, ref);
  assertDelivery(await readView(room, run), submit, accepted.data.value.fact.factId);
});
