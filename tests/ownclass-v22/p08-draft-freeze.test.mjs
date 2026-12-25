import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recover } from '../../apps/server/v22/server.mjs';
import { openStores } from '../../packages/authority-store/v22/storage.mjs';
import { append, buildSkeleton, install, lock, readEvent, redact, save } from '../../packages/ownclass-l2/kernel.mjs';
import { readLinkedEvent, readRunMarks } from '../../packages/ownclass-l3/flow.mjs';
import {
  createHistory, insertOldEvent, oldSkeleton, question, sample, writeInput,
} from './fixtures/p05-contracts.mjs';

const teacher = { space: 'space1', id: 'teach1', role: 'teacher' };
const student = { space: 'space1', id: 'stu1', role: 'student' };
const site = { authority: 'student', exposure: 0, ai: 0, container: 'assignment' };
const missing = { rev: 0, text: '' };
const page = (text, rev = 1) => ({ rev, text });
const freeze = (i, snapshot, round, epoch = 0) => ({
  body: { cmd: { type: 'freeze_draft', i, epoch }, snapshot, round }, envelope: { ...site },
});
const rows = db => db.prepare('SELECT * FROM causal_events ORDER BY seq').all();
const permanent = db => rows(db).map(({ payload, ...rest }) => rest);
const facts = db => rows(db).map(row => readLinkedEvent(db, row.seq));
const freezes = db => facts(db).filter(e => e.payload?.body?.cmd?.type === 'freeze_draft');

function directory(t, close) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-p08-freeze-'));
  t.after(() => {
    try { close(); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
  });
  return dir;
}

function room(t, kinds = ['manual']) {
  let active;
  const dir = directory(t, () => active?.stores.close());
  active = recover(dir);
  const pair = kinds.length === 2;
  const paper = pair ? { type: 'lecture', title: '两题', stemMd: '计算', questions: [
    { type: 'choice', stemMd: '一加一等于几？', options: ['1', '2'], answers: { kind: 'choice', index: 1 } },
    { type: 'response', stemMd: '说明理由。' },
  ] } : question;
  save(active.db, 'space1', 'q1', paper);
  lock(active.db, 'space1', 'q1', 'space1', 'lock1', pair ? [5000, 5000] : [10000], active.stores);
  active.core.create(teacher, 'A', student.id, 'lock1', 'q1', kinds);
  const write = (actor, token, type, extra = {}) => active.core.write(actor, 'A', token, { type, ...extra });
  return {
    get db() { return active.db; },
    get core() { return active.core; },
    write,
    begin: () => write(student, 'begin', 'begin'),
    seal: () => write(student, 'end', 'seal'),
    edit: (layer, rev, text, i = 0, actor = student) =>
      write(actor, JSON.stringify([i, layer, rev, text]), 'draft', { i, layer, rev, text }),
    restart() {
      active.stores.close();
      active = recover(dir);
    },
    erase() {
      active.stores.store.append({ namespaceId: student.space, eraseOpId: 'erase-A', scope: { kind: 'run', runId: 'A' } });
    },
  };
}

function ledger(db) {
  return ['causal_events', 'event_links', 'oc_pages', 'oc_marks', 'oc_commands', 'oc_runs', 'oc_views']
    .map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
}

function checkFreeze(db, expected) {
  const found = freezes(db);
  assert.deepEqual(found.map(e => e.payload), expected);
  for (const { sourceVersion, skeleton: s, payload } of found) {
    assert.deepEqual([sourceVersion, s.kind, s.actorRole, s.slot, s.errataEpoch, s.envelope.authority, s.bp,
      s.parentSeqs, s.graderId, s.ruleVersion],
    [2, 'Govern', 'student', payload.body.cmd.i, payload.body.cmd.epoch, 'student', null, [], null, null]);
    const link = db.prepare('SELECT run,actor FROM event_links WHERE seq=?').get(s.seq);
    assert.deepEqual([link.run, link.actor], ['A', student.id]);
    assert.equal(db.prepare('SELECT 1 FROM oc_marks WHERE seq=? OR attempt=?').get(s.seq, s.seq), undefined);
  }
}

test('P08 保留 G3 草稿的私有修订、回滚、封卷一次、红笔与笔记、重启原文', t => {
  const r = room(t, ['auto']);
  const { edit, seal, write } = r;
  const read = (layer, actor = student) => r.core.page(actor, 'A', 0, layer);
  assert.throws(() => edit('exam', 0, 'one'));
  r.begin();
  assert.deepEqual(edit('exam', 0, 'one'), edit('exam', 0, 'one'));
  assert.throws(() => edit('exam', 0, 'two'));
  assert.throws(() => edit('red', 0, 'two'));
  for (const actor of [teacher, { ...student, id: 'other' }, { ...student, space: 'X' }]) {
    assert.throws(() => read('exam', actor));
    assert.throws(() => edit('exam', 1, 'wrong', 0, actor));
  }
  write(teacher, 'expire', 'expire');
  assert.throws(() => edit('exam', 1, 'two'));
  write(teacher, 'extend', 'extend');
  edit('exam', 1, 'two');
  const before = ledger(r.db);
  r.db.exec("CREATE TEMP TRIGGER abortSeal BEFORE UPDATE ON oc_runs BEGIN SELECT RAISE(ABORT,'rollback');END;");
  assert.throws(seal, /rollback/);
  r.db.exec('DROP TRIGGER abortSeal');
  assert.deepEqual(ledger(r.db), before);
  edit('exam', 2, 'three');
  const ack = seal();
  const committed = ledger(r.db);
  assert.deepEqual(seal(), ack);
  assert.deepEqual(ledger(r.db), committed);
  assert.throws(() => edit('exam', 3, 'four'));
  edit('red', 0, 'correction');
  edit('book', 0, 'note');
  const original = rows(r.db);
  r.restart();
  assert.deepEqual(seal(), ack);
  assert.deepEqual(rows(r.db), original);
  assert.deepEqual(read('exam'), page('three', 3));
  assert.equal(read('red').text, 'correction');
  assert.equal(read('book').text, 'note');
  assert.equal(r.db.prepare("SELECT count(*) n FROM causal_events WHERE json_extract(payload,'$.body.snapshot.text')='three'").get().n, 1);
  checkFreeze(r.db, [freeze(0, page('three', 3), missing)]);
  assert.deepEqual(readRunMarks(r.db, 'A'), []);
});

for (const [label, exam, round] of [
  ['仅轮次页', [], ['私有轮次']],
  ['清空仍有修订', ['私有原文', ''], []],
  ['两页各取最后一版', ['私有旧卷', '私有新卷'], ['私有轮次']],
]) {
  test('P08 无真实作答只冻结草稿，' + label, t => {
    const r = room(t);
    r.begin();
    for (const [layer, changes] of [['exam', exam], ['round', round]]) {
      changes.forEach((text, rev) => r.edit(layer, rev, text));
    }
    const ack = r.seal();
    const original = rows(r.db);
    r.restart();
    assert.deepEqual(r.seal(), ack);
    assert.deepEqual(rows(r.db), original);
    assert.throws(() => r.edit('round', round.length, '封卷后尝试改动'));
    assert.doesNotMatch(JSON.stringify(permanent(r.db)), /私有|snapshot|freeze_draft/);
    const last = changes => page(changes.at(-1) ?? '', changes.length);
    checkFreeze(r.db, [freeze(0, last(exam), last(round))]);
    assert.deepEqual(facts(r.db).filter(e => e.skeleton.kind === 'Attempt'), []);
    assert.deepEqual(readRunMarks(r.db, 'A'), []);
    assert.equal(Boolean(r.core.inspect(teacher, 'A').slots[0].submitted), false);
    r.write(teacher, 'publish', 'publish');
    assert.deepEqual(r.core.read(student, 'q1'), [0]);
  });
}

test('P08 两页都无修订的白卷不补冻结、尝试或评分，放榜读零分', t => {
  const r = room(t);
  r.begin();
  r.seal();
  r.write(teacher, 'publish', 'publish');
  checkFreeze(r.db, []);
  assert.deepEqual(facts(r.db).filter(e => ['Attempt', 'Evaluate'].includes(e.skeleton.kind)).map(e => e.skeleton.kind), []);
  assert.deepEqual(readRunMarks(r.db, 'A'), []);
  assert.deepEqual(r.core.read(student, 'q1'), [0]);
});

test('P08 真实作答已冻结本题，封卷与重启不改原答、不重复留草稿', t => {
  const r = room(t);
  r.begin();
  r.edit('round', 0, '私有轮次');
  const { seq } = r.write(student, 'answer', 'attempt', { i: 0, answer: '私有原答' });
  const attempt = readLinkedEvent(r.db, seq);
  assert.equal(attempt.skeleton.kind, 'Attempt');
  assert.equal(attempt.payload.body.cmd.answer, '私有原答');
  assert.deepEqual(attempt.payload.body.round, page('私有轮次'));
  r.seal();
  r.restart();
  checkFreeze(r.db, []);
  assert.deepEqual(facts(r.db).filter(e => e.skeleton.kind === 'Attempt'), [attempt]);
  assert.deepEqual(readRunMarks(r.db, 'A').map(m => m.seq), [seq]);
  assert.doesNotMatch(JSON.stringify(permanent(r.db)), /私有/);
});

test('P08 混合卷只冻未交题，评分只指向第一题的真实作答', t => {
  const r = room(t, ['auto', 'manual']);
  r.begin();
  r.edit('round', 0, '已答题的演算');
  r.edit('exam', 0, '未交题的草稿', 1);
  const { seq } = r.write(student, 'answer', 'attempt', { i: 0, answer: { kind: 'choice', index: 1 } });
  r.seal();
  r.write(teacher, 'publish', 'publish');
  r.restart();
  const marks = readRunMarks(r.db, 'A');
  assert.deepEqual(marks.map(m => [m.i, m.attempt, m.bp]), [[0, undefined, undefined], [0, seq, 10000]]);
  assert.deepEqual(facts(r.db).filter(e => e.skeleton.kind === 'Attempt').map(e => e.skeleton.seq), [seq]);
  checkFreeze(r.db, [freeze(1, page('未交题的草稿'), missing)]);
  assert.deepEqual(r.core.read(student, 'q1'), [5000]);
});

test('P08 冻结命令只供内部使用，教师不能给未交的草稿打分', t => {
  const r = room(t);
  r.begin();
  r.edit('exam', 0, '只有草稿');
  for (const actor of [student, teacher]) {
    assert.throws(() => r.write(actor, 'inject', 'freeze_draft', { i: 0, epoch: 0 }));
  }
  r.seal();
  const before = ledger(r.db);
  assert.throws(() => r.write(teacher, 'grade', 'grade', { i: 0, epoch: 0, bp: 5000 }));
  assert.deepEqual(ledger(r.db), before);
});

test('P08 擦除场次后原文不可读，治理骨架保留且不转成匿名评分边', t => {
  const r = room(t);
  r.begin();
  r.edit('exam', 0, '私有试卷');
  r.edit('round', 0, '私有演算');
  r.seal();
  const before = permanent(r.db);
  const archived = facts(r.db).filter(e => e.payload?.body?.snapshot);
  assert.equal(archived.length, 1);
  assert.doesNotMatch(JSON.stringify(before), /私有/);
  r.erase();
  for (let i = 0; i < 2; i++) {
    r.restart();
    assert.deepEqual(permanent(r.db), before);
    assert.ok(rows(r.db).every(e => e.payload === null));
    assert.deepEqual(readLinkedEvent(r.db, archived[0].skeleton.seq), { ...archived[0], payload: null });
    for (const table of ['event_links', 'oc_pages', 'oc_commands', 'oc_marks', 'oc_runs']) {
      assert.equal(r.db.prepare('SELECT count(*) n FROM ' + table).get().n, 0, table);
    }
    assert.deepEqual(r.db.prepare('SELECT * FROM erased_mark_edges').all(), []);
  }
  assert.equal(archived[0].skeleton.kind, 'Govern');
});

function frozenInput() {
  return writeInput(buildSkeleton, 'Govern', {
    slot: 0, envelope: { ...site }, payload: freeze(0, page('私有草稿'), missing),
  });
}

test('P08 v2 只接受学生冻结的严格载荷，禁止零修订夹带原文、槽位或纪元不符和额外字段', t => {
  const { db } = room(t);
  const original = rows(db);
  const badPayload = [
    p => { p.body.snapshot = missing; },
    p => { p.body.round = page('未修订', 0); },
    p => { p.body.round = page('', -1); },
    p => { p.body.snapshot.rev = 0.5; },
    p => { p.body.snapshot.text = 1; },
    p => { delete p.body.round; },
    p => { p.body.round.extra = true; },
    p => { p.body.cmd.i = 1; },
    p => { p.body.cmd.epoch = 1; },
    p => { p.body.cmd.answer = '伪造作答'; },
    p => { p.body.dispatch = []; },
    p => { p.envelope.authority = 'teacher'; },
    p => { p.extra = true; },
  ];
  const invalid = badPayload.map(change => {
    const input = frozenInput();
    const payload = JSON.parse(input.payload);
    change(payload);
    input.payload = JSON.stringify(payload);
    return input;
  });
  const asTeacher = writeInput(buildSkeleton, 'Govern', {
    slot: 0, envelope: { ...site, authority: 'teacher' },
    payload: { ...freeze(0, page('教师伪造'), missing), envelope: { ...site, authority: 'teacher' } },
  });
  const linked = frozenInput();
  linked.skeleton.parentSeqs = [1];
  invalid.push(asTeacher, linked, { ...frozenInput(), bp: 0 });
  for (const [index, input] of invalid.entries()) {
    assert.throws(() => append(db, input), { message: /^EVENT_(SHAPE|CONFLICT)$/ }, '冻结反例 ' + index);
    assert.deepEqual(rows(db), original);
  }
  // 写入同形的合法样本，排除把全部冻结事件拒绝掉的假阳性。
  const seq = append(db, frozenInput());
  assert.deepEqual(readEvent(db, seq).payload, freeze(0, page('私有草稿'), missing));
});

test('P08 正式作答能接受手批，冻结事件在擦除前后都不能当作评分前驱', t => {
  const { db } = room(t);
  const attempt = append(db, writeInput(buildSkeleton, 'Attempt', sample('Attempt')));
  const grade = parent => ({ ...writeInput(buildSkeleton, 'Evaluate', sample('Evaluate', parent)), eventId: 'grade-' + parent });
  assert.deepEqual(readEvent(db, append(db, grade(attempt))).skeleton.parentSeqs, [attempt]);
  const frozen = append(db, frozenInput());
  for (const erase of [false, true]) {
    if (erase) redact(db, readEvent(db, frozen).skeleton.eventId);
    const before = rows(db);
    assert.throws(() => append(db, grade(frozen)), { message: 'EVENT_CONFLICT' });
    assert.deepEqual(rows(db), before);
    assert.equal(readEvent(db, frozen).skeleton.kind, 'Govern');
  }
});

for (const [version, explicit] of [[0, false], [1, false], [1, true]]) {
  test('P08 v' + version + (explicit ? ' 具名治理' : ' 通用事件') + ' 仍识别旧命令，不能读入新冻结格式', t => {
    let stores;
    const dir = directory(t, () => stores?.close());
    stores = openStores(dir);
    const db = stores.workspace;
    createHistory(db, version);
    const fields = version === 0 ? {} : { skeleton: oldSkeleton() };
    if (explicit) {
      Object.assign(fields, { actorRole: 'student', spaceId: 'space1' });
      fields.skeleton = oldSkeleton({
        kind: 'Govern', spaceId: 'space1', slot: 0,
        envelope: { ...site, authorityWeight: 1, outputForm: 'constructed', studentFlag: null },
      });
    }
    const old = { body: { cmd: { type: 'seal' }, dispatch: [] }, envelope: { ...site } };
    const control = insertOldEvent(db, 'old-seal', old, fields);
    const bad = insertOldEvent(db, 'old-freeze', freeze(0, page('私有草稿'), missing), fields);
    install(db);
    const original = rows(db);
    const event = readEvent(db, control);
    assert.deepEqual([event.sourceVersion, event.skeleton.kind, event.payload], [version, 'Govern', old]);
    assert.throws(() => readEvent(db, bad), { message: /^EVENT_(SHAPE|CONFLICT)$/ });
    assert.deepEqual(rows(db), original);
  });
}
