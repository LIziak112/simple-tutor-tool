import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openStores } from '../../packages/authority-store/v22/storage.mjs';
import { install, lock, save } from '../../packages/ownclass-l2/kernel.mjs';
import { connect } from '../../packages/ownclass-l3/flow.mjs';
import { events } from './fixtures/p05-service-bench.mjs';

const teacher = { space: 'B', role: 'teacher', id: 't' };
const student = { space: 'B', role: 'student', id: 's' };
const run = 'M';
function flow(t, pair = false) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-p07-review-'));
  let stores, core, db;
  let n = 0;
  t.after(() => {
    stores?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  function open() {
    stores?.close();
    stores = openStores(dir);
    db = stores.workspace;
    install(db);
  }
  open();
  const question = { type: 'fill', stemMd: 'Q', answers: { kind: 'fill', blanks: [['1']] } };
  const paper = { type: 'practice', title: '两题', stemMd: '计算', questions: [
    { kind: 'choice', stemMd: '选择第二项。', answer: 'B' },
    { kind: 'numeric', stemMd: '二加三是多少？', answer: 5, tolerance: 0 },
  ] };
  save(db, 'X', 'q', pair ? paper : question);
  lock(db, 'X', 'q', 'B', 'L', pair ? [5000, 5000] : [10000]);
  core = connect(db);
  core.create(teacher, run, student.id, 'L', 'q', pair ? ['manual', 'manual'] : ['manual']);
  function cmd(type, extra = {}, actor = type === 'begin' || type === 'seal' ? student : teacher) {
    return core.write(actor, run, String(++n), { type, ...extra });
  }
  return {
    get db() { return db; }, get core() { return core; }, cmd,
    restart() { open(); core = connect(db); },
  };
}

test('P07 未作答直接封卷放榜计零，拒绝给空卷追加手批且不写入', t => {
  const { db, core, cmd } = flow(t);
  cmd('begin');
  cmd('seal');
  cmd('publish');
  assert.deepEqual(core.read(student, 'q'), [0]);
  const original = events(db, run);
  assert.deepEqual(original.filter(row => ['Attempt', 'Evaluate'].includes(JSON.parse(row.skeleton_json).kind)), []);
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  assert.throws(() => cmd('grade', { i: 0, epoch: 0, bp: 5000 }), /INVALID_OR_DENIED/);
  assert.equal(changes(), before);
  assert.deepEqual(events(db, run), original);
  assert.deepEqual(core.read(student, 'q'), [0]);
});

test('P07 已放榜手批重发非法分值仍报 BP，勘误前无写入，原分保留', t => {
  const { db, core, cmd } = flow(t);
  cmd('begin');
  cmd('attempt', { i: 0, answer: '1' }, student);
  cmd('seal');
  cmd('publish');
  cmd('grade', { i: 0, epoch: 0, bp: 5000 });
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const errors = [];
  for (const bp of [-1, 1.5, 10001, null, '1']) {
    assert.throws(() => cmd('grade', { i: 0, epoch: 0, bp }), error => {
      errors.push([bp, error.message]);
      return error instanceof Error;
    });
    assert.equal(changes(), before);
  }
  cmd('errata', { i: 0 });
  assert.equal(core.inspect(teacher, run).phase, 'RELEASED');
  assert.equal(core.inspect(teacher, run).slots[0].needs_human_recheck, true);
  assert.deepEqual(core.read(student, 'q'), [5000]);
  assert.deepEqual(errors.filter(([, message]) => !/BP/.test(message)), [], '错误分值必须逐一报 BP');
});

for (const [label, hint, expected] of [
  ['单题原生无槽提示', 'native', [2]],
  ['单题明确提示后重启', 0, [2]],
  ['旧式两题均未提示后重启', null, [0, 0]],
  ['旧式两题无槽提示后重启', 'native', [2, 2]],
  ['旧式两题只提示第一题后重启', 0, [2, 0]],
  ['旧式两题只提示第二题后重启', 1, [0, 2]],
]) {
  test('P07 ' + label + '，原答不变，手批与两次确认按当时本题的暴露签章', t => {
    const pair = expected.length === 2;
    const room = flow(t, pair);
    const { cmd } = room;
    const slots = pair ? [0, 1] : [0];
    cmd('begin');
    const answers = pair ? ['B', '5'] : ['test'];
    const attempts = slots.map(i => cmd('attempt', { i, answer: answers[i] }, student).seq);
    const originals = events(room.db, run).slice(1);
    if (hint === 'native') cmd('hint', {}, student);
    else if (hint !== null) room.core.observe(student, run, 'hint', { slot: hint, observationType: 'hint' });
    if (pair || hint !== 'native') room.restart();
    const { db, core } = room;
    assert.equal(db.prepare("SELECT errata_epoch FROM snapshot_locks WHERE lock_id='L'").get().errata_epoch, 1);
    assert.deepEqual(core.inspect(teacher, run).slots.map(s => s.epoch), slots.map(() => 0));
    for (const i of slots) cmd('grade', { i, bp: 5000, epoch: 0 });
    cmd('seal');
    cmd('publish');
    assert.deepEqual(core.read(student, 'q'), [5000]);
    const old = core.prepare(student, 'q');
    for (const i of slots) cmd('errata', { i });
    assert.deepEqual(core.inspect(teacher, run).slots.map(s => s.epoch), slots.map(() => 1));
    assert.deepEqual(core.read(student, 'q'), [5000]);
    assert.ok(core.inspect(teacher, run).slots.every(slot => slot.needs_human_recheck === true));
    assert.throws(() => cmd('confirm', { i: 0, epoch: 1, bp: 8000 }, student));
    for (const i of slots) cmd('confirm', { i, epoch: 1, bp: 8000 });
    assert.throws(old);
    assert.ok(core.inspect(teacher, run).slots.every(slot => slot.needs_human_recheck === false));
    assert.deepEqual(core.read(student, 'q'), [8000]);
    for (const i of slots) cmd('confirm', { i, epoch: 1, bp: 9000 });
    assert.deepEqual(core.read(student, 'q'), [9000]);
    assert.throws(() => core.inspect({ ...student, id: 'other' }, run));

    const rows = events(db, run);
    const ofKind = kind => rows.filter(r => JSON.parse(r.skeleton_json).kind === kind);
    assert.deepEqual(ofKind('Attempt'), originals);
    const exposure = row => [JSON.parse(row.skeleton_json).envelope.exposure, JSON.parse(row.payload).envelope.exposure];
    assert.deepEqual(originals.map(exposure), slots.map(() => [0, 0]));
    const observations = ofKind('ObserveAid');
    assert.deepEqual(observations.map(exposure), hint === null ? [] : [[2, 2]]);
    if (pair && hint !== null) {
      assert.equal(JSON.parse(observations[0].skeleton_json).slot, hint === 'native' ? null : hint);
    }
    const grades = ofKind('Evaluate');
    const steps = [[5000, 1], [8000, 2], [9000, 2]];
    assert.deepEqual(grades.map(row => {
      const { slot, parentSeqs, errataEpoch } = JSON.parse(row.skeleton_json);
      assert.equal(errataEpoch, row.errata_epoch);
      return [slot, row.bp, row.errata_epoch, parentSeqs];
    }), steps.flatMap(([bp, epoch]) => slots.map(i => [i, bp, epoch, [attempts[i]]])));
    const last = db.prepare("SELECT json_extract(payload,'$.envelope.exposure') e FROM causal_events ORDER BY seq DESC LIMIT 1").get();
    assert.deepEqual({ last: last.e, grades: grades.map(exposure) }, {
      last: expected.at(-1), grades: steps.flatMap(() => expected.map(level => [level, level])),
    });
  });
}
