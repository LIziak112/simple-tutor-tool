import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recover } from '../../apps/server/v22/server.mjs';
import { lock, redact, save } from '../../packages/ownclass-l2/kernel.mjs';
import { evidenceWriter } from '../../packages/ownclass-l3/evidence.mjs';
import { readLinkedEvent, readRunMarks, readRunSettlement, reduce } from '../../packages/ownclass-l3/flow.mjs';
import { createReceipts } from '../../packages/ownclass-l3/receipts.mjs';

const teacher = { id: 'teacher', space: 'class', role: 'teacher' };
const student = { id: 'student', space: 'class', role: 'student' };
const question = { type: 'response', stemMd: '说明理由。' };
const pair = { type: 'lecture', title: '两题', stemMd: '计算', questions: [
  { type: 'choice', stemMd: '一加一等于几？', options: ['1', '2'], answers: { kind: 'choice', index: 1 } },
  question,
] };
const run = 'prior';
const seal = { type: 'seal' };
const publish = { type: 'publish' };
const grade = { type: 'grade', i: 0, epoch: 0, bp: 6300 };
const rows = db => db.prepare('SELECT * FROM causal_events ORDER BY seq').all();
const ledger = db => ['causal_events', 'event_links', 'oc_marks', 'oc_runs', 'oc_pages', 'oc_commands', 'oc_views', 'slot_self_reviews']
  .map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());

// ed145aa4 的封卷会为未交槽追加没有 cmd 的 Attempt。仅在全新临时库中构造这段旧历史，
// 不改写已经入账的事件。该版本允许教师给封卷补记打分，旧评分也须原样保留。
function priorSeal({ core, db }, i, scored) {
  const state = core.inspect(teacher, run);
  assert.equal(Boolean(state.slots[i].submitted), false);
  const row = { id: run, space: student.space, lock: 'L', policy: {} };
  const { record } = evidenceWriter(db, {
    all: (sql, ...args) => db.prepare(sql).all(...args),
    run: (sql, ...args) => db.prepare(sql).run(...args),
    concepts: () => [],
  });
  const once = createReceipts(db);
  const govern = (actor, cmd, slot = null) =>
    record(actor, row, state, 'Govern', { slot, body: { cmd, dispatch: [] } });
  const body = {
    type: 'Attempt', slot: i, snapshot: core.page(student, run, i, 'exam'), round: core.page(student, run, i, 'round'),
  };
  const mark = db.prepare('INSERT INTO oc_marks(run,seq,slot,attempt,epoch,human) VALUES(?,?,?,?,0,?)');
  core.atomically(() => {
    state.phase = 'SUBMITTED_FROZEN';
    let attempt;
    once(student, run, 'seal', 'seal', seal, () => {
      const seq = govern(student, seal);
      attempt = record(student, row, state, 'Attempt', { slot: i, body, question });
      mark.run(run, attempt, i, null, 0);
      return { ack: { seq, phase: state.phase } };
    });
    if (scored) {
      const intent = { type: 'grade', i, bp: grade.bp };
      once(teacher, run, 'grade', 'grade', intent, () => {
        const seq = govern(teacher, grade, i);
        const parent = readLinkedEvent(db, attempt).skeleton;
        const evaluation = record(teacher, row, state, 'Evaluate', {
          slot: i, bp: grade.bp, parent, body: { type: 'Evaluate', attempt, epoch: 0, i },
        });
        mark.run(run, evaluation, i, attempt, 1);
        state.slots[i].bp = grade.bp;
        return { ack: { seq, phase: state.phase }, epoch: 0, origin: 'write', epochs: [0], phase: state.phase };
      }, { body: grade });
      once(teacher, run, 'publish', 'release', publish, () => {
        state.phase = 'RELEASED';
        state.published = true;
        const seq = govern(teacher, publish);
        record(teacher, row, state, 'Govern.RunReleased', { bp: grade.bp, body: { type: 'Govern.RunReleased', id: run } });
        db.prepare('UPDATE oc_views SET v=v+1 WHERE target=(SELECT target FROM oc_runs WHERE id=?)').run(run);
        return { ack: { seq, phase: state.phase } };
      });
    }
    db.prepare('UPDATE oc_runs SET state=?, score=? WHERE id=?').run(JSON.stringify(state), scored ? grade.bp : null, run);
  });
  core.drain();
}

function sample(t, mode) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-p08-prior-'));
  let active;
  t.after(() => {
    try { active?.stores.close(); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
  });
  function restart() {
    active?.stores.close();
    active = recover(dir);
  }
  restart();
  const { db, stores, core } = active;
  const mixed = mode === 'mixed';
  save(db, student.space, 'item', mixed ? pair : question);
  const weights = mixed ? [5000, 5000] : [10000];
  lock(db, student.space, 'item', student.space, 'L', weights, stores);
  core.create(teacher, run, student.id, 'L', 'item', mixed ? ['auto', 'manual'] : ['manual']);
  const write = (actor, nonce, cmd) => active.core.write(actor, run, nonce, cmd);
  write(student, 'begin', { type: 'begin' });
  if (mixed) write(student, 'a', { type: 'attempt', i: 0, answer: '1' });
  if (['draft', 'mixed', 'scored'].includes(mode)) {
    const i = mixed ? 1 : 0;
    write(student, 'draft', { type: 'draft', i, layer: 'exam', rev: 0, text: '私有草稿' });
    priorSeal(active, i, mode === 'scored');
    const mark = db.prepare('SELECT seq FROM oc_marks WHERE run=? AND slot=? AND attempt IS NULL').get(run, i);
    const original = readLinkedEvent(db, mark.seq);
    assert.equal(original.skeleton.kind, 'Attempt');
    assert.deepEqual(original.payload.body, {
      type: 'Attempt', slot: i, snapshot: { rev: 1, text: '私有草稿' }, round: { rev: 0, text: '' },
    });
  } else {
    const answer = mode === 'explicit' ? null : '原答';
    const { seq } = write(student, 'a', { type: 'attempt', i: 0, answer });
    write(student, 'seal', seal);
    const original = readLinkedEvent(db, seq);
    assert.deepEqual(original.payload.body.cmd, { type: 'attempt', i: 0, answer });
    if (mode === 'redacted') {
      redact(db, original.skeleton.eventId);
      assert.equal(readLinkedEvent(db, seq).payload, null);
    }
  }
  const before = ledger(db);
  const oldAck = JSON.parse(db.prepare("SELECT ack FROM oc_commands WHERE json_extract(body,'$.type')='seal'").get().ack);
  restart();
  assert.deepEqual(write(student, 'seal', seal), oldAck);
  assert.deepEqual(ledger(active.db), before);
  return { get active() { return active; }, weights, write, restart };
}

function checkRead(room, score, submitted, released) {
  const { core, db, projections } = room.active;
  const status = score === null ? 'PENDING_EVAL' : 'EVALUATED';
  const expectedPhase = released ? 'RELEASED' : 'SUBMITTED_FROZEN';
  const marks = readRunMarks(db, run);
  const replay = reduce(room.weights, room.weights.map(() => 0), [...marks, ...marks].reverse(), true);
  const result = readRunSettlement(db, teacher, run);
  const grader = projections.assembleInteractionView(teacher, run);
  const learner = projections.assembleInteractionView(student, run);
  assert.deepEqual({
    score: result.score, status: result.evaluationStatus, pending: result.pendingCount,
    submitted: result.slots.map(s => s.submitted), replay: [replay.status, replay.score],
    teacher: [grader.phase, grader.evaluationStatus, grader.score, grader.slots.map(s => s.submitted)],
    learner: [learner.phase, learner.score, learner.slots.map(s => s.submitted)],
  }, {
    score, status, pending: score === null ? 1 : 0, submitted, replay: [status, score],
    teacher: [expectedPhase, status, score, submitted], learner: [expectedPhase, released ? score : undefined, submitted],
  });
  assert.deepEqual(core.read(student, 'item'), released ? [score] : []);
  return result;
}

function publishTwice(room, expectedPhase) {
  const original = rows(room.active.db);
  const ack = room.write(teacher, 'release', publish);
  assert.equal(ack.phase, expectedPhase);
  const saved = ledger(room.active.db);
  room.restart();
  assert.deepEqual(room.write(teacher, 'release', publish), ack);
  assert.deepEqual(ledger(room.active.db), saved);
  const current = rows(room.active.db);
  assert.deepEqual(current.slice(0, original.length), original);
  return current.filter(row => JSON.parse(row.skeleton_json).kind === 'Govern.RunReleased').map(row => row.bp);
}

for (const [mode, name, score, submitted] of [
  ['draft', '仅有草稿的旧白卷', 0, [false]],
  ['mixed', '旧等权混合卷只交第一题且满分', 5000, [true, false]],
]) {
  test('P08 ' + name + '，旧封卷补记留在账本，结算与重放不计为待评', t => {
    const room = sample(t, mode);
    const before = ledger(room.active.db);
    const result = checkRead(room, score, submitted, false);
    const omitted = result.slots.at(-1);
    assert.deepEqual([omitted.explicitBlank, omitted.attemptSeq, omitted.bp, omitted.scoreManual], [false, null, null, null]);
    assert.deepEqual(ledger(room.active.db), before);
  });

  test('P08 ' + name + '，原生放榜一次，重启重发保留原文与原分', t => {
    const room = sample(t, mode);
    assert.deepEqual(publishTwice(room, 'RELEASED'), [score]);
    checkRead(room, score, submitted, true);
  });
}

for (const [mode, label] of [['explicit', '明确交空'], ['text', '提交文本'], ['redacted', '原答事件正文已擦除']]) {
  test('P08 ' + label + '，无评价时仍待判，不能当成旧封卷补记', t => {
    const room = sample(t, mode);
    assert.deepEqual(publishTwice(room, 'SUBMITTED_FROZEN'), []);
    const [slot] = checkRead(room, null, [true], false).slots;
    assert.equal(slot.scoreAuto, null);
    assert.equal(slot.scoreManual, null);
    if (mode !== 'redacted') assert.equal(slot.explicitBlank, mode === 'explicit');
  });
}

test('P08 旧封卷补记曾合法手批并放榜，保留原分、唯一前驱和原收据', t => {
  const room = sample(t, 'scored');
  const before = ledger(room.active.db);
  const marks = readRunMarks(room.active.db, run);
  assert.equal(marks.length, 2);
  assert.deepEqual([marks[1].attempt, marks[1].human, marks[1].bp], [marks[0].seq, true, 6300]);
  assert.equal(room.write(teacher, 'grade', grade).phase, 'SUBMITTED_FROZEN');
  assert.deepEqual(publishTwice(room, 'RELEASED'), [6300]);
  const result = checkRead(room, 6300, [true], true);
  assert.equal(result.slots[0].scoreManual, 6300);
  assert.deepEqual(ledger(room.active.db), before);
});

test('P08 未交的旧封卷补记不能接受新手批', t => {
  const room = sample(t, 'draft');
  const { db, core } = room.active;
  const before = ledger(db);
  assert.throws(() => room.write(teacher, 'new', grade), /INVALID_OR_DENIED/);
  assert.throws(() => core.gradeAndRelease(teacher, run, 'batch', {
    grades: [{ slot: 0, epoch: 0, bp: 6300 }], release: false,
  }), /INVALID_OR_DENIED/);
  assert.deepEqual(ledger(db), before);
});

test('P08 未交的旧封卷补记不能成为新自评的前驱', t => {
  const { db, core } = sample(t, 'mixed').active;
  const before = ledger(db);
  assert.throws(() => core.selfReview(student, run, 'review', 1, 7300), /INVALID_OR_DENIED/);
  assert.deepEqual(ledger(db), before);
});
