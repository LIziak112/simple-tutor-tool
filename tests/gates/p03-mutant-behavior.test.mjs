import assert from 'node:assert/strict';
import test from 'node:test';
import { assertTargetOk } from '../../scripts/mutant-assertion.mjs';
import { isDeepStrictEqual } from 'node:util';
import SQLite from 'better-sqlite3';
import { install, linkEdge, lock, save } from '../../packages/ownclass-l2/kernel.mjs';
import { connect, reduce } from '../../packages/ownclass-l3/flow.mjs';
import { evaluateSlotRollupPolicy } from '../../packages/ownclass-l3/rollup.mjs';
import { start, step } from '../../packages/ownclass-l3/run.mjs';
import { attachProjections } from '../../packages/ownclass-l4/projections.mjs';
import { verifyV22Rule33 } from '../../specs/verify-models.mjs';

const teacher = { space: 'class-a', id: 't', role: 'teacher' };
const student = { space: 'class-a', id: 's', role: 'student' };
const publicQuestion = { type: 'fill', stemMd: '十二除以三等于多少？' };
const question = {
  ...publicQuestion,
  answers: { kind: 'fill', blanks: [['4']] },
  analysisMd: '因为三乘四等于十二，所以商是四。',
};

function beginRun(t) {
  const db = new SQLite(':memory:');
  t.after(() => db.close());
  install(db);
  save(db, teacher.space, 'q', question);
  save(db, teacher.space, 'division', { type: 'memo', stemMd: '除法' });
  linkEdge(db, teacher.space, 'q', 'division', 'Assesses');
  lock(db, teacher.space, 'q', teacher.space, 'lock', [10000]);
  const core = connect(db);
  core.create(teacher, 'run', student.id, 'lock', 'q', ['auto']);
  core.write(student, 'run', 'begin', { type: 'begin' });
  return { db, core };
}

function grade(core) {
  core.write(student, 'run', 'answer', { type: 'attempt', i: 0, answer: '4' });
  core.write(student, 'run', 'seal', { type: 'seal' });
  core.write(teacher, 'run', 'grade', { type: 'grade', i: 0, epoch: 0, bp: 10000 });
}

function gradedViews(t) {
  const { db, core } = beginRun(t);
  const { assembleInteractionView } = attachProjections(db, core);
  grade(core);
  const before = assembleInteractionView(student, 'run');
  const staff = assembleInteractionView(teacher, 'run');
  assert.equal(before.phase, 'SUBMITTED_FROZEN');
  assert.equal(before.effectiveReleased, false);
  assert.equal(staff.effectiveReleased, false);
  core.write(teacher, 'run', 'publish', { type: 'publish' });
  const after = assembleInteractionView(student, 'run');
  assert.equal(after.phase, 'RELEASED');
  assert.equal(after.effectiveReleased, true);
  return { before, staff, after };
}

function denied(core, actor) {
  try {
    core.view(actor, 'run');
    return false;
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'INVALID_OR_DENIED') throw error;
    return true;
  }
}

test('M01', t => {
  const { core } = beginRun(t);
  assert.deepEqual(core.view(student, 'run').question, publicQuestion);
  assertTargetOk(t, 'P03-M01', denied(core, { space: student.space, id: student.id }));
});

test('M02', t => {
  const { core } = beginRun(t);
  assert.deepEqual(core.view(student, 'run').question, publicQuestion);
  assertTargetOk(t, 'P03-M02', denied(core, { ...student, space: 'class-b' }));
});

test('M03', t => {
  const attempts = [{ seq: 1, epoch: 0 }];
  const self = { seq: 2, attemptSeq: 1, channel: 'self', epoch: 0, bp: 9000 };
  const auto = { seq: 3, attemptSeq: 1, channel: 'auto', epoch: 0, bp: 4000 };
  const graded = evaluateSlotRollupPolicy({ attempts, evaluations: [self, auto] });
  assert.equal(graded.scoreAuto, 4000);
  const reviewed = evaluateSlotRollupPolicy({ attempts, evaluations: [self] });
  assert.equal(reviewed.scoreSelf, 9000);
  assert.equal(reviewed.winningChannel, 'self');
  assertTargetOk(t, 'P03-M03', reviewed.scoreAuto === null);
});

const attempt = { i: 0, seq: 1 };
const verdict = { i: 0, seq: 2, attempt: 1, human: false, weight: 5, epoch: 0, bp: 0 };

test('M04', t => {
  const graded = reduce([10000], [0], [attempt, verdict], true);
  assert.equal(graded.status, 'EVALUATED');
  assert.equal(graded.score, 0);
  const pending = reduce([10000], [0], [attempt], true);
  assertTargetOk(t, 'P03-M04', pending.status === 'PENDING_EVAL' && pending.score === null);
});

test('M05', t => {
  const { before, staff, after } = gradedViews(t);
  const summary = { evaluationStatus: 'EVALUATED', score: 10000, needsHumanRecheck: false, concepts: ['division'] };
  assert.partialDeepStrictEqual(staff, summary);
  assert.partialDeepStrictEqual(after, summary);
  assertTargetOk(t, 'P03-M05', Object.keys(summary).every(key => !Object.hasOwn(before, key)));
});

test('M06', t => {
  const { before, staff, after } = gradedViews(t);
  const grading = { bp: 10000, epoch: 0, needsHumanRecheck: false };
  assert.partialDeepStrictEqual(staff.slots[0], grading);
  assert.partialDeepStrictEqual(after.slots[0], grading);
  assert.equal(before.slots.length, 1);
  assert.equal(before.slots[0].slot, 0);
  assertTargetOk(t, 'P03-M06', Object.keys(grading).every(key => !Object.hasOwn(before.slots[0], key)));
});

test('M06b', t => {
  const { before, staff, after } = gradedViews(t);
  assert.deepEqual(staff.question, question);
  assert.deepEqual(after.question, question);
  assertTargetOk(t, 'P03-M06b', isDeepStrictEqual(before.question, publicQuestion));
});

test('M07', t => {
  const later = { ...verdict, seq: 3, bp: 8200 };
  const forward = reduce([10000], [0], [attempt, verdict, later], true);
  const replay = reduce([10000], [0], [later, verdict, attempt, verdict], true);
  assertTargetOk(t, 'P03-M07', forward.score === 8200 && replay.score === 8200);
});

test('M08', t => {
  const active = step(start(['auto']), { type: 'begin' }).state;
  const expired = step(active, { type: 'expire' }).state;
  assert.equal(step(expired, { type: 'extend' }).state.phase, 'IN_PROGRESS');
  const published = step(expired, { type: 'publish' }).state;
  assert.equal(published.published, true);
  assert.equal(published.phase, 'LOCKED_EXPIRED');
  const extended = step(published, { type: 'extend' }).state;
  assertTargetOk(t, 'P03-M08', extended.phase === 'LOCKED_EXPIRED');
});

test('M09', t => {
  const active = step(start(['auto']), { type: 'begin' }).state;
  const publish = current => step(step(current, { type: 'seal' }).state, { type: 'publish' }).state;
  const grade = { type: 'grade', i: 0, epoch: 0, bp: 7500 };
  const empty = publish(active);
  const original = structuredClone(empty);
  assert.equal(empty.phase, 'RELEASED');
  assert.throws(() => step(empty, grade), /INVALID_OR_DENIED/);
  assert.deepEqual(empty, original);
  const answer = step(active, { type: 'attempt', i: 0, answer: '3' }).state;
  const state = publish(answer);
  assert.equal(state.phase, 'SUBMITTED_FROZEN');
  const released = step(state, grade);
  assert.equal(released.state.phase, 'RELEASED');
  assert.deepEqual(released.events, ['Govern.RunReleased']);
  const corrected = step(released.state, { type: 'errata', i: 0 });
  assert.equal(corrected.state.slots[0].bp, null);
  assert.deepEqual(corrected.dispatch, [{ i: 0, epoch: 1 }]);
  assertTargetOk(t, 'P03-M09', corrected.state.phase === 'SUBMITTED_FROZEN' &&
    isDeepStrictEqual(corrected.events, ['Govern.RunUnpublished']));
});

test('M10', t => {
  const { core } = beginRun(t);
  grade(core);
  const before = core.view(student, 'run');
  assert.deepEqual(before.question, publicQuestion);
  assert.deepEqual(core.view(teacher, 'run').concepts, ['division']);
  core.write(teacher, 'run', 'publish', { type: 'publish' });
  const after = core.view(student, 'run');
  assert.equal(after.score, 10000);
  assert.deepEqual(after.concepts, ['division']);
  assertTargetOk(t, 'P03-M10', !Object.hasOwn(before, 'score') && !Object.hasOwn(before, 'concepts'));
});

test('M11', t => {
  const old = { ...verdict, bp: 9000 };
  const current = { ...old, seq: 3, epoch: 1, bp: 5000 };
  assert.equal(reduce([10000], [0], [attempt, old], true).score, 9000);
  assert.equal(reduce([10000], [1], [attempt, old, current], true).score, 5000);
  const result = reduce([10000], [1], [attempt, old], true);
  assertTargetOk(t, 'P03-M11', result.status === 'PENDING_EVAL' && result.score === null);
});

test('M12', t => {
  const result = verifyV22Rule33();
  const target = 'V22-3.3 VIOLATION: out-of-order/duplicate DAG join diverged at epoch=0 (';
  if (!result.ok && !result.violation?.startsWith(target)) throw new Error(result.violation);
  assert.ok(result.statesExplored > 0 && result.transitions > 0);
  assertTargetOk(t, 'P03-M12', result.ok);
});
