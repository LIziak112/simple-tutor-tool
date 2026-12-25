import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPersistentSessionStore } from '../../apps/server/v22/auth-security.mjs';
import { createContractUuidMapper } from '../../apps/server/v22/portal-readonly-util.mjs';
import { createMemosAndOutboxHandler } from '../../apps/server/v22/portal-write-memos.mjs';
import { recover } from '../../apps/server/v22/server.mjs';
import { openStores } from '../../packages/authority-store/v22/storage.mjs';
import * as assets from '../../packages/ownclass-l1/assets.mjs';
import * as kernel from '../../packages/ownclass-l2/kernel.mjs';
import * as flow from '../../packages/ownclass-l3/flow.mjs';
import { auditErasure, V22_ERASURE_POLICY } from '../../scripts/audit-v22-erasure.mjs';
import { createHistory, insertOldEvent, oldSkeleton, question, sample } from './fixtures/p05-contracts.mjs';

const teacher = { id: 'teacher1', space: 'space1', role: 'teacher' };
const student = { id: 'student1', space: 'space1', role: 'student' };
const peer = { ...student, id: 'student2' };
const sha = (text) => createHash('sha256').update(text).digest('hex');

// 与正式启动共用双库恢复和会话建表，不开启端口。旧结构在首次安装前生成。
function workspace(t, seed) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'oc-p05-linked-')));
  let active;
  t.after(() => {
    try { active?.stores.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  if (seed) {
    const stores = openStores(root);
    try { seed(stores.workspace); } finally { stores.close(); }
  }
  function reopen() {
    active?.stores.close();
    active = recover(root);
    createPersistentSessionStore(active.db);
    return { ...active, root, reopen };
  }
  return reopen();
}

function readOnlyAudit({ root, db, stores }, policy = V22_ERASURE_POLICY) {
  const before = db.prepare('SELECT * FROM causal_events ORDER BY seq').all();
  db.exec('PRAGMA query_only=ON');
  stores.authority.exec('PRAGMA query_only=ON');
  try {
    const result = auditErasure({ root, workspace: db, authority: stores.authority, policy });
    assert.deepEqual(db.prepare('SELECT * FROM causal_events ORDER BY seq').all(), before);
    return result;
  } finally {
    stores.authority.exec('PRAGMA query_only=OFF');
    db.exec('PRAGMA query_only=OFF');
  }
}

function seedEmptySubmission(db, era) {
  createHistory(db, era);
  insertOldEvent(db, 'submit:empty', {});
  db.exec("INSERT INTO submission_owner VALUES('submit:empty','student1')");
}

const invalidSkeleton = [{ code: 'INVALID_ERASURE_EVENT', target: 'causal_events.skeleton_json' }];

test('K01 审计承认原八列未答记录，旧原值不变，漏登 Attempt 有精确诊断', (t) => {
  const active = workspace(t, (db) => seedEmptySubmission(db, 0));
  const { db } = active;
  const before = db.prepare('SELECT * FROM causal_events').get();
  assert.equal(before.skeleton_json, '{}');
  assert.equal(before.payload, '{}');
  const audit = readOnlyAudit(active);
  assert.deepEqual(audit.errors, []);
  assert.deepEqual(audit.events, ['Attempt']);
  const policy = structuredClone(V22_ERASURE_POLICY);
  delete policy.events.Attempt;
  assert.deepEqual(readOnlyAudit(active, policy).errors, [{ code: 'UNREGISTERED_ERASURE_EVENT', target: 'Attempt' }]);
  const next = active.reopen();
  assert.deepEqual(readOnlyAudit(next).errors, []);
  assert.deepEqual(next.db.prepare('SELECT * FROM causal_events').get(), before);
});

test('K01 审计拒绝原十四列无来源空骨架，合法提交前缀和空答不足以证明历史', (t) => {
  const active = workspace(t, (db) => seedEmptySubmission(db, 1));
  assert.deepEqual(readOnlyAudit(active).errors, invalidSkeleton);
  assert.deepEqual(readOnlyAudit(active.reopen()).errors, invalidSkeleton);
});

test('K01 升级后追加无来源空骨架仍有独立错误，撤销后识别原行', (t) => {
  const active = workspace(t, (db) => seedEmptySubmission(db, 0));
  const { db } = active;
  db.exec('SAVEPOINT new_copy');
  try {
    insertOldEvent(db, 'copy', 'private');
    const audit = readOnlyAudit(active);
    assert.deepEqual(audit.errors, invalidSkeleton);
    assert.deepEqual(audit.events, ['Attempt']);
  } finally {
    db.exec('ROLLBACK TO new_copy; RELEASE new_copy');
  }
  assert.deepEqual(readOnlyAudit(active).errors, []);
});

function makeQuestion({ db, stores }) {
  assets.save(db, 'space1', 'q1', structuredClone(question));
  assets.lock(db, 'space1', 'q1', 'space1', 'lock1', [10000], stores);
}

function startRun(core, actor, run, lock = 'lock1') {
  core.create(teacher, run, actor.id, lock, 'q1', ['manual']);
  assert.equal(core.write(actor, run, 'start', { type: 'begin' }).phase, 'IN_PROGRESS');
}

function attemptRows(db, run) {
  return db.prepare(`
    SELECT m.seq, m.slot, m.attempt, m.epoch, m.human, e.errata_epoch, e.skeleton_json, e.payload, e.bp
    FROM oc_marks m JOIN causal_events e USING(seq) WHERE m.run=? ORDER BY m.seq
  `).all(run);
}

function reanswer(t) {
  const active = workspace(t);
  const { core, db } = active;
  makeQuestion(active);
  startRun(core, student, 'main');
  startRun(core, peer, 'control');
  const first = core.write(student, 'main', 'first', { type: 'attempt', i: 0, answer: '3' });
  assert.equal(core.inspect(teacher, 'main').slots[0].epoch, 0);
  const second = core.write(student, 'main', 'again', { type: 'attempt', i: 0, answer: '4' });
  assert.ok(second.seq > first.seq);
  const epoch = core.inspect(teacher, 'main').slots[0].epoch;
  assert.equal(epoch, 1);
  const other = core.write(peer, 'control', 'first', { type: 'attempt', i: 0, answer: '5' });
  assert.ok(other.seq > second.seq);
  const control = attemptRows(db, 'control');
  const receipt = core.write(teacher, 'main', 'grade', { type: 'grade', i: 0, epoch, bp: 7500 });
  const marks = attemptRows(db, 'main');
  const [one, two, score] = marks;
  assert.deepEqual(marks.map((r) => [r.slot, r.epoch, r.attempt, r.human, r.bp]),
    [[0, 1, null, 0, null], [0, 1, null, 0, null], [0, 1, second.seq, 1, 7500]]);
  assert.deepEqual(flow.readRunMarks(db, 'main').map((m) => [m.seq, m.epoch, m.errataEpoch]),
    [[first.seq, 0, 1], [second.seq, 1, 1], [score.seq, 1, 1]]);
  assert.deepEqual([one.seq, two.seq], [first.seq, second.seq]);
  assert.ok(score.seq > receipt.seq && receipt.seq > other.seq);
  assert.deepEqual(JSON.parse(score.payload).body, { type: 'Evaluate', attempt: second.seq, epoch: 1, i: 0 });
  assert.deepEqual(attemptRows(db, 'control'), control);
  assert.equal(core.inspect(teacher, 'main').slots[0].bp, 7500);
  assert.equal(core.inspect(teacher, 'control').slots[0].bp, null);
  return { ...active, first, second, marks, control };
}

test('K01 手批重答按第二次尝试批 7500，另一场次同槽和重复收据不影响关系', (t) => {
  const { db, core, marks, control, second, reopen } = reanswer(t);
  assert.deepEqual(core.write(student, 'main', 'again', { type: 'attempt', i: 0, answer: '4' }), second);
  assert.throws(() => core.write(student, 'main', 'again', { type: 'attempt', i: 0, answer: '5' }), /INVALID_OR_DENIED/);
  assert.deepEqual(attemptRows(db, 'main'), marks);
  const after = reopen();
  assert.deepEqual(attemptRows(after.db, 'main'), marks);
  assert.deepEqual(attemptRows(after.db, 'control'), control);
  assert.equal(after.core.inspect(teacher, 'main').slots[0].bp, 7500);
  assert.equal(after.core.inspect(teacher, 'control').slots[0].bp, null);
});

test('K01 重答只增加协议版本，两次作答的物理纪元与评分关系及骨架一致', (t) => {
  const { marks } = reanswer(t);
  assert.deepEqual(marks.map((r) => [r.errata_epoch, JSON.parse(r.skeleton_json).errataEpoch]),
    marks.map((r) => [r.epoch, r.epoch]));
});

test('K01 评分骨架唯一前驱是同场第二次尝试，不能指向批改命令或他人作答', (t) => {
  const { marks, second } = reanswer(t);
  assert.deepEqual(JSON.parse(marks[2].skeleton_json).parentSeqs, [second.seq]);
});

function memoHandler({ db, stores }) {
  db.exec(`
    INSERT INTO principals(id) VALUES('student1'),('teacher1');
    INSERT INTO memberships(id,space,role) VALUES('student1','space1','student'),('teacher1','space1','teacher');
    INSERT INTO spaces_v22(space_id,kind,owner_principal_id,title) VALUES('space1','class','teacher1','班级');
  `);
  return createMemosAndOutboxHandler({ db, stores, uuidMapper: createContractUuidMapper(db) });
}

function componentBody(db, space, id, slot) {
  return JSON.parse(db.prepare('SELECT body FROM entity_components WHERE space_id=? AND id=? AND slot=?')
    .get(space, id, slot).body);
}

// 使用本地 multipart 输入实际生成私有及分享副本，不从待测契约推导允许的空值。
async function photoMemos(t) {
  const active = workspace(t);
  const { db } = active;
  const handler = memoHandler(active);
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const form = new FormData();
  form.append('clientId', '10000000-0000-4000-8000-000000000001');
  form.append('kind', 'image');
  form.append('file', new Blob([bytes], { type: 'image/png' }), 'example.png');
  const body = new Response(form);
  const request = {
    url: '/api/student/memos/media', method: 'POST', headers: { 'content-type': body.headers.get('content-type') },
    async *[Symbol.asyncIterator]() { yield Buffer.from(await body.arrayBuffer()); },
  };
  let status, response;
  const handled = await handler.handleRestRoute(request, {
    writeHead(code) { status = code; },
    end(chunk) { response = JSON.parse(chunk); },
  }, student);
  assert.equal(handled, true);
  assert.equal(status, 200);
  assert.equal(response.ok, true);
  const id = response.data.id;
  assert.deepEqual([response.data.kind, response.data.text], ['image', null]);
  assert.equal(handler.handleMemosMutateOp(student, 'student.shareMemo', { id }).ok, true);
  const keys = [['personal_student1', id], ['space1', 'shared_memo_' + id]];
  for (const [space, key] of keys) {
    const raw = componentBody(db, space, key, 'restricted');
    assert.deepEqual([raw.kind, raw.content, raw.mediaKey], ['image', null, sha(bytes)]);
    assert.deepEqual(raw.media, { format: 'png', bytes: bytes.length, durationSec: null });
    const pub = componentBody(db, space, key, 'public');
    assert.equal(pub.type, 'memo');
    assert.deepEqual(Object.keys(pub).sort(), ['stemMd', 'title', 'type']);
    assert.ok(!JSON.stringify(pub).includes(sha(bytes)));
  }
  return { ...active, keys };
}

test('K01 无说明图片通过门户写入与分享，两个受限正文保留 null，重开不变', async (t) => {
  const { db, keys, reopen } = await photoMemos(t);
  const original = keys.map(([space, id]) => componentBody(db, space, id, 'restricted'));
  const next = reopen();
  assert.deepEqual(keys.map(([space, id]) => componentBody(next.db, space, id, 'restricted')), original);
});

function assertMemoRejected(db, space, id, alter) {
  const state = () => ['entities', 'entity_components', 'entity_revisions']
    .map((table) => db.prepare('SELECT * FROM ' + table + ' WHERE space_id=? AND id=? ORDER BY rowid').all(space, id));
  const before = state();
  const original = componentBody(db, space, id, 'restricted');
  const changed = structuredClone(original);
  alter(changed);
  let rejection;
  try { assets.save(db, space, id, changed); } catch (error) { rejection = error; }
  assert.equal(state()[0][0].rev, before[0][0].rev, '非法随笔生成了新修订');
  assert.deepEqual(state(), before);
  assert.match(rejection?.message ?? '', /^COMPONENT_SHAPE\b/);
  assert.equal(assets.save(db, space, id, original), before[0][0].rev);
}

test('K01 纯文字随笔不能沿用媒体说明的 null 特例', (t) => {
  const active = workspace(t);
  const handler = memoHandler(active);
  const invalid = handler.handleMemosMutateOp(student, 'student.createTextMemo', { input: { text: null } });
  assert.deepEqual([invalid.ok, invalid.status, invalid.error], [false, 400, 'VALIDATION_ERROR']);
  const created = handler.handleMemosMutateOp(student, 'student.createTextMemo', { input: { text: '笔记原文' } });
  assert.equal(created.ok, true);
  assert.equal(created.data.text, '笔记原文');
  assertMemoRejected(active.db, 'personal_student1', created.data.id, (q) => { q.content = null; });
});

for (const [index, label] of ['私有', '分享'].entries()) {
  test('K01 ' + label + '图片允许空说明但不接收媒体内未登记键', async (t) => {
    const { db, keys } = await photoMemos(t);
    assertMemoRejected(db, ...keys[index], (q) => { q.media.extra = true; });
  });
}

const publicQuestion = { type: 'fill', stemMd: '2+2=?', blankCount: 1 };
const earlyPublicQuestion = { type: 'fill', stemMd: '2+2=?' };
const restrictedText = JSON.stringify(question);
const revision = sha(restrictedText);
const locks = (db) => db.prepare('SELECT * FROM snapshot_locks ORDER BY lock_id').all();

function removeSource(db) {
  const changed = { ...question, stemMd: '4+4=?', answers: { kind: 'fill', blanks: [['8']] } };
  assert.equal(assets.save(db, 'space1', 'q1', changed), sha(JSON.stringify(changed)));
  assets.deprecateEntity(db, 'space1', 'q1');
  assert.equal(db.prepare("DELETE FROM entities WHERE space_id='space1' AND id='q1'").run().changes, 1);
  db.exec("DELETE FROM entity_revisions WHERE space_id='space1' AND id='q1'");
  assert.equal(db.prepare("SELECT count(*) AS n FROM entity_components WHERE id='q1'").get().n, 0);
}

for (const [label, seed, pub] of [
  ['当前', null, publicQuestion],
  ['原双槽', (db) => createHistory(db, 0), earlyPublicQuestion],
]) {
  test('K01 ' + label + '母题换版撤源后原锁与师生视图独立，重开仍保留原文', (t) => {
    const active = workspace(t, seed);
    if (!seed) makeQuestion(active);
    const { db, core } = active;
    startRun(core, student, 'main');
    const original = locks(db);
    assert.deepEqual([original[0].rev, original[0].public, original[0].restricted],
      [revision, JSON.stringify(pub), restrictedText]);
    assert.throws(() => db.exec("UPDATE snapshot_locks SET public='{}' WHERE lock_id='lock1'"), /LOCKED/);
    assert.throws(() => db.exec("DELETE FROM snapshot_locks WHERE lock_id='lock1'"), /LOCKED/);
    assert.throws(() => db.exec('INSERT OR REPLACE INTO snapshot_locks SELECT * FROM snapshot_locks'), /LOCKED/);
    removeSource(db);
    const check = (instance) => {
      assert.deepEqual(instance.core.view(teacher, 'main').question, question);
      assert.deepEqual(instance.core.view(student, 'main'), { question: pub });
      assert.deepEqual(locks(instance.db), original);
    };
    check(active);
    check(active.reopen());
    check(active.reopen());
  });
}

const wrongRevision = /^REVISION_MISMATCH\b/;
const invalidComponent = /^COMPONENT_SHAPE\b/;
const corruptLocks = [
  ['摘要与原文不符', { rev: 'a'.repeat(64) }, wrongRevision],
  ['公开与受限题干不符', { pub: JSON.stringify({ ...publicQuestion, stemMd: '另一个题干' }) }, wrongRevision],
  ['受限答案含未知嵌套键', {
    restricted: JSON.stringify({ ...question, answers: { ...question.answers, futureField: true } }),
  }, invalidComponent],
  ['正文重复同名字段', {
    restricted: restrictedText.replace('"blankCount":1', '"blankCount":1,"blankCount":1'),
  }, invalidComponent],
  ['公开槽重复同名字段', {
    pub: '{"type":"fill","stemMd":"2+2=?","stemMd":"2+2=?","blankCount":1}',
  }, invalidComponent],
  ['正文伪造未知模式号', {
    restricted: JSON.stringify({ ...question, schemaVersion: 999 }),
  }, /^(COMPONENT_SHAPE|SCHEMA_VERSION)\b/],
];

function addLock(db, { pub = JSON.stringify(publicQuestion), restricted = restrictedText, rev = sha(restricted) }) {
  // 另插独立锁，绝不改写已有锁或卸载保护触发器。
  db.prepare("INSERT INTO snapshot_locks VALUES('bad','space1',?,0,'[10000]',?,?)").run(rev, pub, restricted);
}

for (const [title, damage, reason] of corruptLocks) {
  test('K01 原生师生读卷拒绝快照锁' + title + '，撤销后可读', (t) => {
    const active = workspace(t);
    makeQuestion(active);
    const { db, core } = active;
    startRun(core, student, 'main');
    const original = locks(db);
    db.exec('SAVEPOINT broken_lock');
    try {
      addLock(db, damage);
      db.exec("UPDATE oc_runs SET lock='bad' WHERE id='main'");
      const before = locks(db);
      const errors = [student, teacher].map((actor) => {
        try { core.view(actor, 'main'); } catch (error) { return error.message; }
        return '';
      });
      assert.deepEqual(locks(db), before);
      assert.deepEqual(errors.map((message) => reason.test(message)), [true, true],
        '师生端均须拒读，实际诊断 ' + JSON.stringify(errors));
    } finally {
      db.exec('ROLLBACK TO broken_lock; RELEASE broken_lock');
    }
    assert.deepEqual(locks(db), original);
    assert.deepEqual(core.view(student, 'main'), { question: publicQuestion });
    assert.deepEqual(core.view(teacher, 'main').question, question);
  });
}

// 以下是新增读接口的独立约定。父版没有这些方法，不用缺接口代替上面的真实失败。
test('K01 新接口 重开后只读原生重答和确证评分前驱，不串入同锁另一场', (t) => {
  const { reopen, second, marks, control } = reanswer(t);
  const { db } = reopen();
  const expected = [
    [marks[0].seq, 'Attempt', 1, [], null],
    [second.seq, 'Attempt', 1, [], null],
    [control[0].seq, 'Attempt', 1, [], null],
    [marks[2].seq, 'Evaluate', 1, [second.seq], 7500],
  ];
  db.exec('PRAGMA query_only=ON');
  for (const [seq, kind, epoch, parents, bp] of expected) {
    const original = kernel.readEvent(db, seq);
    const linked = flow.readLinkedEvent(db, seq);
    assert.deepEqual(linked, original);
    const s = linked.skeleton;
    assert.deepEqual([linked.sourceVersion, s.seq, s.kind, s.errataEpoch, s.parentSeqs, s.bp],
      [2, seq, kind, epoch, parents, bp]);
  }
  assert.deepEqual(attemptRows(db, 'main'), marks);
  assert.deepEqual(attemptRows(db, 'control'), control);
});

function historicalAttempts(db, classified) {
  createHistory(db, 1);
  db.exec(`
    CREATE TABLE event_links(seq INTEGER PRIMARY KEY,run TEXT,actor TEXT) STRICT;
    CREATE TABLE oc_marks(run TEXT,seq INTEGER PRIMARY KEY REFERENCES causal_events(seq),
      slot INTEGER,attempt INTEGER REFERENCES causal_events(seq),epoch INTEGER,human INTEGER) STRICT;
    CREATE INDEX oc_marks_run ON oc_marks(run,slot,seq);
  `);
  for (const epoch of [0, 1]) {
    const { payload, envelope } = sample('Attempt');
    payload.body.cmd.answer = epoch === 0 ? '3' : '4';
    // 95461de0 写的是默认通用 Event，cab93b1b 已显式记录 Attempt 及纪元。
    const fields = classified ? {
      spaceId: 'space1', actorRole: 'student', skeleton: oldSkeleton({
        kind: 'Attempt', spaceId: 'space1', slot: 0, errataEpoch: 0,
        envelope: { ...envelope, authorityWeight: 1, outputForm: 'constructed', studentFlag: null },
      }),
    } : { skeleton: oldSkeleton() };
    const seq = insertOldEvent(db, 'evt:00000000-0000-4000-8000-00000000000' + epoch, payload, fields);
    db.prepare("INSERT INTO event_links VALUES(?,'main','student1')").run(seq);
    db.prepare("INSERT INTO oc_marks VALUES('main',?,0,NULL,?,0)").run(seq, epoch);
  }
}

test('K01 新接口 95461de0 通用 Event 不补造尝试纪元，按同序号关系补读零和一', (t) => {
  const { db } = workspace(t, (old) => historicalAttempts(old, false));
  const before = attemptRows(db, 'main');
  db.exec('PRAGMA query_only=ON');
  for (const [epoch, row] of before.entries()) {
    const plain = kernel.readEvent(db, row.seq);
    assert.deepEqual([plain.sourceVersion, plain.skeleton.kind, plain.skeleton.errataEpoch], [1, 'Attempt', null]);
    const linked = flow.readLinkedEvent(db, row.seq);
    assert.deepEqual([linked.skeleton.seq, linked.skeleton.errataEpoch, linked.skeleton.slot], [row.seq, epoch, 0]);
    assert.deepEqual(linked.payload, plain.payload);
    assert.deepEqual(kernel.readEvent(db, row.seq), plain);
  }
  assert.equal(before.length, 2);
  assert.deepEqual(attemptRows(db, 'main'), before);
});

test('K01 新接口 cab93b1b 已记录的尝试纪元与关系冲突须明确拒读，不覆盖历史原值', (t) => {
  const { db } = workspace(t, (old) => historicalAttempts(old, true));
  const before = attemptRows(db, 'main');
  db.exec('PRAGMA query_only=ON');
  assert.equal(flow.readLinkedEvent(db, 1).skeleton.errataEpoch, 0);
  assert.equal(kernel.readEvent(db, 2).skeleton.errataEpoch, 0);
  assert.equal(before[1].epoch, 1);
  assert.throws(() => flow.readLinkedEvent(db, 2), { message: /^EVENT_CONFLICT\b/ });
  assert.deepEqual(attemptRows(db, 'main'), before);
});

for (const [label, seed, pub] of [
  ['当前', null, publicQuestion],
  ['原双槽', (db) => createHistory(db, 0), earlyPublicQuestion],
]) {
  test('K01 新接口 ' + label + '原锁撤源再重开仍可独立、只读、无损取回', (t) => {
    const active = workspace(t, seed);
    if (!seed) makeQuestion(active);
    const { db } = active;
    const before = locks(db);
    const expected = { revision, public: pub, restricted: question };
    assert.deepEqual(assets.readLockedComponent(db, 'lock1'), expected);
    assert.equal(assets.readLockedComponent(db, 'not-found'), null);
    removeSource(db);
    assert.deepEqual(assets.readLockedComponent(db, 'lock1'), expected);
    for (let repeat = 0; repeat < 2; repeat += 1) {
      const opened = active.reopen();
      opened.db.exec('PRAGMA query_only=ON');
      assert.deepEqual(assets.readLockedComponent(opened.db, 'lock1'), expected);
      assert.deepEqual(locks(opened.db), before);
    }
  });
}

test('K01 新接口 逐个损坏锁的原文、摘要和公开投影，读取不修补也不改其他锁', (t) => {
  const active = workspace(t);
  makeQuestion(active);
  const { db } = active;
  const original = locks(db);
  const good = assets.readLockedComponent(db, 'lock1');
  assert.deepEqual(good, { revision, public: publicQuestion, restricted: question });
  for (const [title, damage, reason] of corruptLocks) {
    db.exec('SAVEPOINT invalid_lock');
    try {
      addLock(db, damage);
      const before = locks(db);
      assert.throws(() => assets.readLockedComponent(db, 'bad'), { message: reason }, title);
      assert.deepEqual(locks(db), before);
      assert.deepEqual(assets.readLockedComponent(db, 'lock1'), good);
    } finally {
      db.exec('ROLLBACK TO invalid_lock; RELEASE invalid_lock');
    }
    assert.equal(assets.readLockedComponent(db, 'bad'), null);
    assert.deepEqual(locks(db), original);
  }
});

const course = {
  type: 'course', title: '第一单元', stemMd: '代数入门',
  manifest: { items: [
    { id: 'section', parentId: null, order: 1 },
    { id: 'entry', parentId: 'section', entityId: 'q1', order: 1, weightBp: 10000, publishAtMs: null },
  ] },
};
const expectedCourse = {
  public: { type: 'course', title: '第一单元', stemMd: '代数入门' },
  restricted: course,
  manifest: course.manifest,
};

function courseDB(t) {
  const active = workspace(t);
  makeQuestion(active);
  assets.save(active.db, 'space1', 'course', structuredClone(course));
  return active;
}

function entityState(db) {
  return ['entities', 'entity_components', 'entity_revisions', 'knowledge_edges']
    .map((table) => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
}

test('K01 新接口 整实体只返回校验后的三个正文，区分对象不存在与可选清单缺省', (t) => {
  const active = courseDB(t);
  const original = entityState(active.db);
  const { db } = active.reopen();
  db.exec('PRAGMA query_only=ON');
  assert.deepEqual(assets.readEntityComponents(db, 'space1', 'course'), expectedCourse);
  assert.deepEqual(assets.readEntityComponents(db, 'space1', 'q1'),
    { public: publicQuestion, restricted: question, manifest: null });
  assert.equal(assets.readEntityComponents(db, 'other', 'course'), null);
  assert.equal(assets.readEntityComponents(db, 'space1', 'no-such-id'), null);
  assert.deepEqual(entityState(db), original);
});

test('K01 新接口 原双槽的精简公开正文只在有历史依据的实体上可读', (t) => {
  const { db } = workspace(t, (old) => createHistory(old, 0));
  const before = entityState(db);
  db.exec('PRAGMA query_only=ON');
  assert.deepEqual(assets.readEntityComponents(db, 'space1', 'q1'),
    { public: earlyPublicQuestion, restricted: question, manifest: null });
  assert.deepEqual(entityState(db), before);
});

test('K01 新接口 任何一个必需槽不符都不能以其余槽拼出整实体，回滚后恢复', (t) => {
  const { db } = courseDB(t);
  const before = entityState(db);
  assert.deepEqual(assets.readEntityComponents(db, 'space1', 'course'), expectedCourse);
  for (const [change, reason] of [
    ["DELETE FROM entity_components WHERE id='course' AND slot='public'", invalidComponent],
    ["DELETE FROM entity_components WHERE id='course' AND slot='restricted'", invalidComponent],
    ["DELETE FROM entity_components WHERE id='course' AND slot='manifest'", invalidComponent],
    ["UPDATE entity_components SET body='{\"items\":[]}' WHERE slot='manifest'", invalidComponent],
    ["UPDATE entity_components SET body='{\"items\":[],\"items\":[]}' WHERE slot='manifest'", invalidComponent],
    ["UPDATE entity_components SET body='{\"type\":\"course\",\"stemMd\":\"另一个单元\"}' WHERE id='course' AND slot='public'", wrongRevision],
    ["UPDATE entities SET rev='invalid' WHERE id='course'", wrongRevision],
  ]) {
    db.exec('SAVEPOINT broken_entity');
    try {
      db.exec(change);
      const broken = entityState(db);
      assert.throws(() => assets.readEntityComponents(db, 'space1', 'course'), { message: reason }, change);
      assert.deepEqual(entityState(db), broken);
      assert.deepEqual(assets.readEntityComponents(db, 'space1', 'q1'),
        { public: publicQuestion, restricted: question, manifest: null });
    } finally {
      db.exec('ROLLBACK TO broken_entity; RELEASE broken_entity');
    }
    assert.deepEqual(assets.readEntityComponents(db, 'space1', 'course'), expectedCourse);
    assert.deepEqual(entityState(db), before);
  }
});

test('K01 新接口 整实体不能降级读取或接受空版本，拒绝后原修订不变', (t) => {
  const { db } = courseDB(t);
  const before = entityState(db);
  assert.deepEqual(assets.readEntityComponents(db, 'space1', 'course'), expectedCourse);
  for (const value of [0, null, 99]) {
    db.exec('SAVEPOINT change_version');
    try {
      let rejection;
      try { db.prepare("UPDATE entities SET component_schema_version=? WHERE id='course'").run(value); }
      catch (error) { rejection = error; }
      if (rejection) assert.match(rejection.message, /SCHEMA_VERSION|CHECK constraint|NOT NULL/);
      else assert.throws(() => assets.readEntityComponents(db, 'space1', 'course'), { message: /^SCHEMA_VERSION\b/ });
    } finally {
      db.exec('ROLLBACK TO change_version; RELEASE change_version');
    }
    assert.deepEqual(entityState(db), before);
  }
});

test('K01 新接口 私有和分享图片的整实体视图各自保留合法无说明正文', async (t) => {
  const { db, keys } = await photoMemos(t);
  const before = entityState(db);
  db.exec('PRAGMA query_only=ON');
  for (const [space, id] of keys) {
    const expected = {
      public: componentBody(db, space, id, 'public'),
      restricted: componentBody(db, space, id, 'restricted'),
      manifest: null,
    };
    assert.equal(expected.restricted.content, null);
    assert.deepEqual(assets.readEntityComponents(db, space, id), expected);
  }
  assert.deepEqual(entityState(db), before);
});

// 原 V 组的 29 项保持不动。以下两个驱动均直接使用各自的真实连接和语句接口。
import { DatabaseSync } from 'node:sqlite';
import ProjectDatabase from 'better-sqlite3';

function memoryDB(t, Driver) {
  const db = new Driver(':memory:');
  t.after(() => db.close());
  return db;
}

function verifyQuestionLock(db) {
  const raw = db.prepare("SELECT rev,public,restricted FROM snapshot_locks WHERE lock_id='lock1'").get();
  assert.deepEqual([raw.rev, raw.public, raw.restricted], [revision, JSON.stringify(publicQuestion), restrictedText]);
  assert.equal(db.prepare("SELECT rev FROM entities WHERE space_id='space1' AND id='q1'").get().rev, revision);
}

function verifyBothViews(db) {
  const core = flow.connect(db);
  startRun(core, student, 'driver');
  assert.deepEqual(core.view(student, 'driver'), { question: publicQuestion });
  assert.deepEqual(core.view(teacher, 'driver'), { question, score: null, concepts: [] });
}

function beginCallerTransaction(db) {
  db.exec('CREATE TABLE caller_state(n INTEGER PRIMARY KEY) STRICT; BEGIN IMMEDIATE; INSERT INTO caller_state VALUES(1)');
}

function oldRows(db) {
  return db.prepare('SELECT seq,event_id,lock_id,concept_ids,occurred_at,recorded_at,bp,payload ' +
    'FROM causal_events WHERE seq<=3 ORDER BY seq').all();
}

function legacyGap(db) {
  createHistory(db, 0);
  insertOldEvent(db, 'first', 'private');
  db.exec("INSERT INTO causal_events VALUES(3,'third','lock1','[]',1700000000002,1700000000039,NULL,'private')");
  const original = oldRows(db);
  assert.deepEqual(original.map((r) => r.seq), [1, 3]);
  kernel.install(db);
  kernel.install(db);
  assert.deepEqual(oldRows(db), original);
  return original;
}

function verifyFreshAppend(db, original) {
  const seq = kernel.append(db, {
    eventId: 'fresh', lockId: 'lock1', conceptIds: [], occurred: 1700000000060, bp: null, payload: 'private',
  });
  assert.equal(seq, 4);
  assert.deepEqual(oldRows(db), original);
  const row = db.prepare('SELECT event_id,payload,skeleton_json FROM causal_events WHERE seq=?').get(seq);
  assert.deepEqual([row.event_id, row.payload, JSON.parse(row.skeleton_json).kind], ['fresh', 'private', 'Event']);
}

for (const [label, Driver] of [['原生 DatabaseSync', DatabaseSync], ['项目驱动', ProjectDatabase]]) {
  const title = 'K01 双驱动 ' + label + ' ';
  test(title + '空库安装、保存和锁定后师生各读原有权限内的正文', (t) => {
    const db = memoryDB(t, Driver);
    kernel.install(db);
    makeQuestion({ db });
    verifyQuestionLock(db);
    verifyBothViews(db);
    verifyQuestionLock(db);
  });

  for (const installInside of [true, false]) {
    for (const commit of [true, false]) {
      const operations = installInside ? '安装、保存、锁定' : '保存、锁定';
      test(title + '外层' + (commit ? '提交' : '回滚') + '控制' + operations, (t) => {
        const db = memoryDB(t, Driver);
        if (!installInside) kernel.install(db);
        beginCallerTransaction(db);
        if (installInside) kernel.install(db);
        makeQuestion({ db });
        verifyQuestionLock(db);
        db.exec(commit ? 'COMMIT' : 'ROLLBACK');
        assert.equal(db.prepare('SELECT count(*) AS n FROM caller_state').get().n, commit ? 1 : 0);
        if (commit) {
          verifyQuestionLock(db);
          verifyBothViews(db);
        } else if (installInside) {
          const created = db.prepare("SELECT name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name<>'caller_state'").all();
          assert.deepEqual(created, []);
        } else {
          for (const table of ['entities', 'entity_components', 'entity_revisions', 'snapshot_locks']) {
            assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0, table);
          }
        }
      });
    }
  }

  test(title + '跨空间锁号冲突回滚内层修订，外层仍能继续写和提交', (t) => {
    const db = memoryDB(t, Driver);
    kernel.install(db);
    makeQuestion({ db });
    const before = locks(db);
    const copy = (id) => assets.lock(db, 'space1', 'q1', 'space2', id, [10000]);
    const count = () => db.prepare("SELECT count(*) AS n FROM entity_revisions WHERE space_id='space2'").get().n;
    beginCallerTransaction(db);
    assert.throws(() => copy('lock1'), /LOCKED/);
    assert.deepEqual(locks(db), before);
    assert.equal(count(), 0);
    assert.equal(db.prepare('SELECT n FROM caller_state').get().n, 1);
    copy('lock2');
    db.exec('INSERT INTO caller_state VALUES(2); COMMIT');
    assert.deepEqual(db.prepare('SELECT n FROM caller_state ORDER BY n').all().map((r) => r.n), [1, 2]);
    assert.equal(count(), 1);
    assert.deepEqual(locks(db).map((row) => [row.lock_id, row.space_id, row.rev]),
      [['lock1', 'space1', revision], ['lock2', 'space2', revision]]);
  });

  test(title + '原八列的序号空洞不影响未指定序号的新追加', (t) => {
    const db = memoryDB(t, Driver);
    const original = legacyGap(db);
    verifyFreshAppend(db, original);
  });

  test(title + '禁止显式补入旧水位内的空洞，拒绝后仍能按自增序号追加', (t) => {
    const db = memoryDB(t, Driver);
    const original = legacyGap(db);
    const before = db.prepare('SELECT * FROM causal_events ORDER BY seq').all();
    let rejection;
    try {
      db.exec("INSERT INTO causal_events(seq,event_id,lock_id,concept_ids,occurred_at,recorded_at,bp,payload) " +
        "VALUES(2,'backfill','lock1','[]',1700000000001,1700000000038,NULL,'private')");
    } catch (error) { rejection = error; }
    assert.deepEqual(db.prepare('SELECT seq FROM causal_events ORDER BY seq').all().map((r) => r.seq), [1, 3]);
    assert.deepEqual(db.prepare('SELECT * FROM causal_events ORDER BY seq').all(), before);
    assert.match(rejection?.message ?? '', /APPEND_ONLY/);
    verifyFreshAppend(db, original);
  });

  test(title + '新接口 只读原锁，正文与保存时的字节和修订相符', (t) => {
    const db = memoryDB(t, Driver);
    kernel.install(db);
    makeQuestion({ db });
    verifyQuestionLock(db);
    db.exec('PRAGMA query_only=ON');
    assert.deepEqual(assets.readLockedComponent(db, 'lock1'),
      { revision, public: publicQuestion, restricted: question });
    assert.equal(assets.readLockedComponent(db, 'missing'), null);
    verifyQuestionLock(db);
  });
}

import { loadSpaceEntities } from '../../apps/server/v22/portal-readonly-util.mjs';

function classDirectory(t) {
  const { db } = workspace(t);
  db.exec(`
    INSERT INTO principals(id) VALUES('teacher1'),('student1'),('student2');
    INSERT INTO spaces_v22(space_id,kind,owner_principal_id,title)
      VALUES('space1','class','teacher1','甲班'),('space2','class','teacher1','乙班');
    INSERT INTO memberships(id,space,role) VALUES('teacher1','space1','teacher'),('teacher1','space2','teacher'),
      ('student1','space1','student'),('student2','space2','student');
  `);
  assets.save(db, 'space1', 'course', structuredClone(course));
  assets.save(db, 'space2', 'course', { ...course, title: '乙班课程' });
  assets.save(db, 'space1', 'old', structuredClone(question));
  assets.deprecateEntity(db, 'space1', 'old');
  const entities = [{
    id: 'course', type: 'course', title: course.title, lifecycle: 'active', supersededBy: null,
    rev: sha(JSON.stringify(course)), publicSlot: expectedCourse.public,
    restrictedSlot: course, manifestSlot: course.manifest,
  }];
  function grow(size) {
    while (entities.length < size) {
      const id = 'q' + entities.length;
      const body = { ...question, stemMd: '第 ' + entities.length + ' 题' };
      assets.save(db, 'space1', id, structuredClone(body));
      entities.push({
        id, type: 'fill', title: id, lifecycle: 'active', supersededBy: null, rev: sha(JSON.stringify(body)),
        publicSlot: { ...publicQuestion, stemMd: body.stemMd }, restrictedSlot: body, manifestSlot: null,
      });
    }
    return [...entities].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }
  return { db, grow };
}

// 在这一个临时库上计实际执行，不计 prepare。复用已编译语句也要按每次读取计数。
function directoryReads(db) {
  let calls = 0;
  const observed = new Proxy(db, {
    get(target, name) {
      if (name === 'prepare') return (...args) => {
        const stmt = target.prepare(...args);
        for (const method of ['get', 'all', 'iterate', 'run']) {
          const original = stmt[method];
          if (typeof original !== 'function') continue;
          stmt[method] = (...params) => {
            calls++;
            return original.apply(stmt, params);
          };
        }
        return stmt;
      };
      const member = Reflect.get(target, name, target);
      if (typeof member !== 'function') return member;
      return (...params) => {
        if (name === 'exec' || name === 'pragma') calls++;
        return member.apply(target, params);
      };
    },
  });
  return (expected) => {
    db.exec('PRAGMA query_only=ON');
    try {
      calls = 0;
      const actual = loadSpaceEntities(observed, 'space1');
      assert.deepEqual(actual, expected);
      assert.ok(calls > 0, '没有观测到数据库读取');
      return calls;
    } finally {
      db.exec('PRAGMA query_only=OFF');
    }
  };
}

test('K01 班级目录 逐项核对三槽正文，读库次数不随实体数成比例增长', (t) => {
  const { db, grow } = classDirectory(t);
  const measure = directoryReads(db);
  const small = grow(4);
  const few = measure(small);
  const large = grow(64);
  const many = measure(large);
  t.diagnostic('4 个实体执行 ' + few + ' 次，64 个实体执行 ' + many + ' 次，两组完整正文一致');
  // 给分批查询留出余量。实体量放大十六倍，执行次数容许增长到其平方根倍数。
  assert.ok(many <= few * Math.sqrt(large.length / small.length), '班级目录的读取仍随实体数逐个放大');
});

test('K01 班级目录 同号跨班隔离，默认排除已弃用项，公开读取不返回受限正文或清单', (t) => {
  const { db, grow } = classDirectory(t);
  const expected = grow(4);
  const visible = expected.map(({ id, rev, lifecycle, supersededBy, type, publicSlot }) =>
    ({ id, rev, lifecycle, supersededBy, type, publicSlot, title: publicSlot.title ?? null }));
  assert.deepEqual(loadSpaceEntities(db, 'space1', { publicOnly: true }), visible);
  const all = loadSpaceEntities(db, 'space1', { includeDeprecated: true });
  assert.deepEqual(all.map((r) => r.id), ['course', 'old', 'q1', 'q2', 'q3']);
  assert.equal(all[1].lifecycle, 'deprecated');
  assert.deepEqual(all[1].restrictedSlot, question);
  assert.deepEqual(loadSpaceEntities(db, 'space2').map((r) => [r.id, r.title]), [['course', '乙班课程']]);
  assert.deepEqual(loadSpaceEntities(db, 'space1'), expected);
});

test('K01 班级目录 事务内换版和回滚立即可见，不能用旧快照代替当前正文', (t) => {
  const { db, grow } = classDirectory(t);
  const expected = grow(4);
  assets.lock(db, 'space1', 'q1', 'space1', 'frozen', [10000]);
  assert.deepEqual(loadSpaceEntities(db, 'space1'), expected);
  const changed = { ...question, stemMd: '课堂修订' };
  db.exec('SAVEPOINT edit');
  try {
    assets.save(db, 'space1', 'q1', changed);
    const during = loadSpaceEntities(db, 'space1').find((r) => r.id === 'q1');
    assert.deepEqual([during.rev, during.publicSlot.stemMd, during.restrictedSlot],
      [sha(JSON.stringify(changed)), changed.stemMd, changed]);
    assert.deepEqual(assets.readLockedComponent(db, 'frozen').restricted, expected[1].restrictedSlot);
  } finally {
    db.exec('ROLLBACK TO edit; RELEASE edit');
  }
  assert.deepEqual(loadSpaceEntities(db, 'space1'), expected);
});

test('K01 班级目录 首次读取成功后仍核修订和槽，拒绝损坏项，回滚后恢复', (t) => {
  const { db, grow } = classDirectory(t);
  const expected = grow(4);
  assets.lock(db, 'space1', 'q1', 'space1', 'frozen', [10000]);
  const original = locks(db);
  for (const [id, slot, body, reason] of [
    ['q1', 'restricted', restrictedText, wrongRevision],
    ['course', 'manifest', '{"items":[]}', invalidComponent],
    ['q3', 'restricted', '{"type":"fill","type":"fill"}', invalidComponent],
  ]) {
    assert.deepEqual(loadSpaceEntities(db, 'space1'), expected);
    db.exec('SAVEPOINT damaged');
    try {
      const update = db.prepare("UPDATE entity_components SET body=? WHERE space_id='space1' AND id=? AND slot=?");
      assert.equal(update.run(body, id, slot).changes, 1);
      for (const publicOnly of [false, true]) {
        assert.throws(() => loadSpaceEntities(db, 'space1', { publicOnly }), { message: reason });
      }
      assert.deepEqual(locks(db), original);
      assert.equal(loadSpaceEntities(db, 'space2')[0].title, '乙班课程');
    } finally {
      db.exec('ROLLBACK TO damaged; RELEASE damaged');
    }
    assert.deepEqual(loadSpaceEntities(db, 'space1'), expected);
  }
});

// 24ffa5c1 建双槽库。95461de0 只扩实体、修订及事件列，保留原组件 CHECK，
// 此后保存的 q2 已经投影 title 和 blankCount。两次写入的公开原文均需按来源保留。
const middle = { type: 'fill', stemMd: '2+3=?', blankCount: 1, answers: { kind: 'fill', blanks: [['5']] }, title: 'Q2' };
const middlePub = { type: 'fill', stemMd: '2+3=?', title: 'Q2', blankCount: 1 };
const middleRevision = '39d936f6a5e70b507f47db02d15c196814548cb868b76fe50da4cc077b70a87e';

function mixedDualDB(t) {
  const db = memoryDB(t, ProjectDatabase);
  createHistory(db, 0);
  db.exec(`
    ALTER TABLE entities ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('incubating','active','deprecated'));
    ALTER TABLE entities ADD COLUMN superseded_by TEXT;
    ALTER TABLE entity_revisions ADD COLUMN parent_rev TEXT;
    ALTER TABLE causal_events ADD COLUMN event_space TEXT NOT NULL DEFAULT '';
    ALTER TABLE causal_events ADD COLUMN actor_role TEXT NOT NULL DEFAULT 'system';
    ALTER TABLE causal_events ADD COLUMN errata_epoch INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE causal_events ADD COLUMN grader_id TEXT;
    ALTER TABLE causal_events ADD COLUMN rule_version TEXT;
    ALTER TABLE causal_events ADD COLUMN skeleton_json TEXT NOT NULL DEFAULT '{}';
  `);
  const raw = JSON.stringify(middle);
  const pub = JSON.stringify(middlePub);
  assert.equal(sha(raw), middleRevision);
  db.prepare("INSERT INTO entities(space_id,id,rev) VALUES('space1','q2',?)").run(middleRevision);
  db.prepare("INSERT INTO entity_revisions VALUES('space1','q2',?,?,NULL)").run(middleRevision, raw);
  db.prepare("INSERT INTO entity_components VALUES('space1','q2','public',?),('space1','q2','restricted',?)").run(pub, raw);
  db.prepare("INSERT INTO snapshot_locks VALUES('l2','space1',?,0,'[10000]',?,?)").run(middleRevision, pub, raw);
  const before = locks(db);
  kernel.install(db);
  assert.deepEqual(locks(db), before);
  assert.deepEqual(assets.readLockedComponent(db, 'l2'), { revision: middleRevision, public: middlePub, restricted: middle });
  assert.deepEqual(assets.readComponent(db, 'space1', 'q1', 'public').body, earlyPublicQuestion);
  return db;
}

test('K01 跨代双槽 同库先后保存的精简与完整投影均须可读，不能更新原文', (t) => {
  const db = mixedDualDB(t);
  const before = entityState(db);
  db.exec('PRAGMA query_only=ON');
  assert.deepEqual(assets.readComponent(db, 'space1', 'q2', 'public'),
    { sourceVersion: 0, schemaVersion: 2, slot: 'public', revision: middleRevision, body: middlePub });
  assert.deepEqual(loadSpaceEntities(db, 'space1').map((row) => row.publicSlot), [earlyPublicQuestion, middlePub]);
  assert.deepEqual(entityState(db), before);
});

test('K01 跨代双槽 中期完整投影升级后可再锁，旧锁及新锁的原始字节同源', (t) => {
  const db = mixedDualDB(t);
  const before = locks(db);
  assets.lock(db, 'space1', 'q2', 'space1', 'repeat', [10000]);
  assert.deepEqual(locks(db), [...before, { ...before.find((r) => r.lock_id === 'l2'), lock_id: 'repeat' }]);
});

test('K01 跨代双槽 拒绝介于两种原公开格式之间的缺项，新写和三槽不得借用精简投影', (t) => {
  const dual = mixedDualDB(t);
  const triple = memoryDB(t, ProjectDatabase);
  createHistory(triple, 1);
  kernel.install(triple);
  assets.save(dual, 'space1', 'q3', structuredClone(middle));
  for (const [db, id, pub] of [
    [dual, 'q2', { type: 'fill', stemMd: '2+3=?', title: 'Q2' }],
    [dual, 'q3', { type: 'fill', stemMd: '2+3=?' }],
    [triple, 'q1', earlyPublicQuestion],
  ]) {
    const before = locks(db);
    db.exec('SAVEPOINT projected');
    try {
      const change = db.prepare("UPDATE entity_components SET body=? WHERE id=? AND slot='public'");
      assert.equal(change.run(JSON.stringify(pub), id).changes, 1);
      assert.throws(() => assets.readComponent(db, 'space1', id, 'public'), { message: wrongRevision });
      assert.throws(() => assets.lock(db, 'space1', id, 'space1', 'bad', [10000]), { message: wrongRevision });
      assert.deepEqual(locks(db), before);
    } finally {
      db.exec('ROLLBACK TO projected; RELEASE projected');
    }
  }
});

// 95461de0 的 L3 写两条通用 Event，尝试只在原正文和同序号的 oc_marks 中分类。
function originalRun(db) {
  createHistory(db, 1);
  db.exec(`
    CREATE TABLE run_order(seq INTEGER PRIMARY KEY AUTOINCREMENT,rid TEXT UNIQUE) STRICT;
    CREATE TABLE event_links(seq INTEGER PRIMARY KEY,run TEXT,actor TEXT) STRICT;
    CREATE TABLE oc_runs(id TEXT PRIMARY KEY,space TEXT,student TEXT,lock TEXT,target TEXT,state TEXT,score INTEGER) STRICT;
    CREATE TABLE oc_marks(run TEXT,seq INTEGER PRIMARY KEY REFERENCES causal_events(seq),
      slot INTEGER,attempt INTEGER REFERENCES causal_events(seq),epoch INTEGER,human INTEGER) STRICT;
    CREATE TABLE oc_commands(k TEXT PRIMARY KEY,body TEXT,ack TEXT) STRICT;
    INSERT INTO run_order(rid) VALUES('r');
  `);
  const state = { phase: 'IN_PROGRESS', published: false, slots: [
    { kind: 'manual', epoch: 0, bp: null, unlocked: false, needs_human_recheck: false, submitted: true },
  ] };
  db.prepare("INSERT INTO oc_runs VALUES('r','space1','student1','lock1',?,?,NULL)")
    .run(JSON.stringify(['space1', 'student1', 'q1']), JSON.stringify(state));
  const envelope = { authority: 'student', exposure: 0, ai: 0, container: 'assignment' };
  const begin = { cmd: { type: 'begin' }, dispatch: [] };
  const attempt = {
    cmd: { type: 'attempt', i: 0, answer: '4' }, dispatch: [],
    snapshot: { rev: 0, text: '' }, round: { rev: 0, text: '' },
  };
  for (const [token, body] of [['start', begin], ['ans', attempt]]) {
    const id = 'evt:10000000-0000-4000-8000-00000000000' + (token === 'start' ? '1' : '2');
    const seq = insertOldEvent(db, id, { body, envelope }, { skeleton: oldSkeleton() });
    db.prepare("INSERT INTO event_links VALUES(?,'r','student1')").run(seq);
    db.prepare('INSERT INTO oc_commands VALUES(?,?,?)').run(
      JSON.stringify(['space1', 'student', 'student1', 'r', token]),
      JSON.stringify(body.cmd), JSON.stringify({ seq, phase: 'IN_PROGRESS' }),
    );
  }
  db.exec("INSERT INTO oc_marks VALUES('r',2,0,NULL,0,0)");
}

function upgradedRun(t) {
  const active = workspace(t, originalRun);
  const { db, core } = active;
  assert.equal(flow.readLinkedEvent(db, 2).sourceVersion, 1);
  assert.equal(flow.readLinkedEvent(db, 2).skeleton.kind, 'Attempt');
  assert.equal(flow.readLinkedEvent(db, 2).skeleton.errataEpoch, 0);
  assert.deepEqual(core.write(teacher, 'r', 'grade', { type: 'grade', i: 0, epoch: 0, bp: 7500 }),
    { seq: 3, phase: 'IN_PROGRESS' });
  const mark = flow.readLinkedEvent(db, 4);
  assert.deepEqual([mark.sourceVersion, mark.skeleton.parentSeqs, mark.skeleton.bp], [2, [2], 7500]);
  assert.equal(mark.skeleton.errataEpoch, 1);
  assert.deepEqual(mark.payload.body, { type: 'Evaluate', attempt: 2, epoch: 1, i: 0 });
  const original = db.prepare('SELECT * FROM causal_events ORDER BY seq').all();
  for (const seq of [2, 4]) kernel.redact(db, original[seq - 1].event_id);
  const opened = active.reopen();
  assert.deepEqual(opened.db.prepare('SELECT * FROM causal_events ORDER BY seq').all(),
    original.map((row) => [2, 4].includes(row.seq) ? { ...row, payload: null } : row));
  assert.equal(opened.core.inspect(teacher, 'r').slots[0].bp, 7500);
  return { ...opened, mark };
}

test('K01 跨代场次 v1 尝试经 v2 手批，双擦重启后仍能核前驱、读评分并封卷', (t) => {
  const { db, core, mark } = upgradedRun(t);
  const evidence = attemptRows(db, 'r');
  assert.deepEqual(evidence.map((m) => [m.seq, m.slot, m.attempt, m.epoch, m.human, m.bp]),
    [[2, 0, null, 0, 0, null], [4, 0, 2, 1, 1, 7500]]);
  const values = [];
  for (const read of [
    () => flow.readLinkedEvent(db, 4),
    () => flow.readRunMarks(db, 'r').map((m) => [m.i, m.seq, m.epoch, m.errataEpoch, m.attempt, m.human, m.bp]),
    () => core.write(student, 'r', 'seal', { type: 'seal' }),
  ]) {
    try { values.push(read()); } catch (error) { values.push(error.message); }
  }
  assert.deepEqual(values, [
    { ...mark, payload: null },
    [[0, 2, 0, 0, undefined, undefined, undefined], [0, 4, 0, 1, 2, true, 7500]],
    { seq: 5, phase: 'SUBMITTED_FROZEN' },
  ]);
  assert.deepEqual(attemptRows(db, 'r'), evidence);
  assert.equal(core.inspect(teacher, 'r').slots[0].bp, 7500);
});

test('K01 跨代场次 双擦后缺前驱、错槽、错场次或错锁均不得按旧版豁免', (t) => {
  const { db } = upgradedRun(t);
  assets.lock(db, 'space1', 'q1', 'space1', 'other', [10000]);
  const before = attemptRows(db, 'r');
  for (const change of [
    'DELETE FROM oc_marks WHERE seq=2',
    'UPDATE oc_marks SET slot=1 WHERE seq=2',
    "UPDATE oc_marks SET run='elsewhere' WHERE seq=2",
    "UPDATE event_links SET run='elsewhere' WHERE seq=2",
    "UPDATE oc_runs SET lock='other' WHERE id='r'",
  ]) {
    db.exec('SAVEPOINT wrong_mark');
    try {
      assert.equal(db.prepare(change).run().changes, 1);
      assert.throws(() => flow.readLinkedEvent(db, 4), { message: /^EVENT_CONFLICT\b/ }, change);
      assert.throws(() => flow.readRunMarks(db, 'r'), { message: /^EVENT_CONFLICT\b/ }, change);
    } finally {
      db.exec('ROLLBACK TO wrong_mark; RELEASE wrong_mark');
    }
    assert.deepEqual(attemptRows(db, 'r'), before);
  }
});

for (const missing of [[4], [2, 4]]) {
  test(`K01 缺失评分边 原生裁定仍有关联，缺第 ${missing.join('、')} 行时读和封卷均须拒绝并回滚`, (t) => {
    const { db, core, mark } = upgradedRun(t);
    const seal = () => core.write(student, 'r', 'seal', { type: 'seal' });
    const snapshot = () => [
      'causal_events', 'event_links', 'oc_marks', 'erased_mark_edges', 'oc_runs', 'oc_commands',
      'oc_deps', 'oc_views', 'oc_outbox', 'sqlite_sequence',
    ].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const original = snapshot();
    let results;
    let before;
    let after;
    db.exec('SAVEPOINT missing_grade');
    try {
      for (const seq of missing) assert.equal(db.prepare('DELETE FROM oc_marks WHERE seq=?').run(seq).changes, 1);
      assert.equal(db.prepare("SELECT count(*) AS n FROM event_links WHERE run='r' AND seq IN (2,4)").get().n, 2);
      assert.deepEqual(db.prepare('SELECT * FROM erased_mark_edges').all(), []);
      // 原尝试擦除后，单看旧事件不能认定动作或题槽。
      const old = kernel.readEvent(db, 2);
      assert.deepEqual([old.sourceVersion, old.skeleton.kind, old.skeleton.slot, old.payload], [1, 'Event', null, null]);
      before = snapshot();
      results = [
        () => flow.readLinkedEvent(db, 4).skeleton.kind,
        () => flow.readRunMarks(db, 'r').map((row) => row.seq),
        () => flow.readRunMarks(db, 'r', 0).map((row) => row.seq),
        seal,
      ].map((action) => {
        try { return action(); } catch (error) { return error.message; }
      });
      after = snapshot();
    } finally {
      db.exec('ROLLBACK TO missing_grade; RELEASE missing_grade');
    }
    assert.deepEqual(snapshot(), original);
    assert.deepEqual(flow.readLinkedEvent(db, 4), { ...mark, payload: null });
    assert.deepEqual(flow.readRunMarks(db, 'r').map((row) => row.seq), [2, 4]);
    assert.deepEqual(seal(), { seq: 5, phase: 'SUBMITTED_FROZEN' });
    assert.equal(core.inspect(teacher, 'r').slots[0].bp, 7500);
    assert.deepEqual(results, Array(4).fill('EVENT_CONFLICT'));
    assert.deepEqual(after, before);
  });
}

test('K01 缺失评分边的对照 允许无评分边的命令和正式擦除后保留的匿名评分边', (t) => {
  const { db, stores, reopen, mark } = upgradedRun(t);
  assert.deepEqual(db.prepare('SELECT seq FROM oc_marks WHERE seq IN (1,3)').all(), []);
  for (const seq of [1, 3]) assert.deepEqual(flow.readLinkedEvent(db, seq), kernel.readEvent(db, seq));
  assert.equal(flow.readLinkedEvent(db, 3).skeleton.kind, 'Govern');
  stores.store.append({ namespaceId: 'space1', eraseOpId: 'erase-run-r', scope: { kind: 'run', runId: 'r' } });
  const { db: erased } = reopen();
  assert.deepEqual(erased.prepare('SELECT * FROM event_links').all(), []);
  assert.deepEqual(erased.prepare('SELECT * FROM oc_marks').all(), []);
  const edges = erased.prepare('SELECT * FROM erased_mark_edges ORDER BY seq').all();
  assert.deepEqual(edges.map((e) => [e.seq, e.attempt, e.slot, e.epoch, e.human]), [[2, null, 0, 0, 0], [4, 2, 0, 1, 1]]);
  assert.deepEqual(flow.readLinkedEvent(erased, 4), { ...mark, payload: null });
  assert.deepEqual(flow.readRunMarks(erased, 'r'), []);
});

// 目录计数器固定调用全班入口。这里直接观察两个驱动上按清单读取时的语句执行。
function countListReads(db, ids, expected) {
  let calls = 0;
  const observed = new Proxy(db, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== 'function') return value;
      return (...args) => {
        if (name === 'exec' || name === 'pragma') calls++;
        const result = value.apply(target, args);
        if (name === 'prepare') {
          for (const method of ['get', 'all', 'iterate', 'run']) {
            const execute = result[method];
            if (typeof execute === 'function') result[method] = (...params) => {
              calls++;
              return execute.apply(result, params);
            };
          }
        }
        return result;
      };
    },
  });
  db.exec('PRAGMA query_only=ON');
  try {
    assert.deepEqual(assets.readSpaceComponents(observed, 'space1', { ids }), expected);
    assert.ok(calls > 0, '未观测到清单读取');
    return calls;
  } finally {
    db.exec('PRAGMA query_only=OFF');
  }
}

for (const [label, Driver] of [['原生 DatabaseSync', DatabaseSync], ['项目驱动', ProjectDatabase]]) {
  function listDB(t) {
    const db = memoryDB(t, Driver);
    kernel.install(db);
    return db;
  }

  test(`K01 清单批读 ${label} 省略为全班，空表无结果，指定项按班级和弃用状态过滤后排序去重`, (t) => {
    const db = listDB(t);
    assets.save(db, 'space1', 'course', structuredClone(course));
    assets.save(db, 'space1', 'q1', structuredClone(question));
    assets.save(db, 'space1', 'q2', { ...question, stemMd: '不在清单中' });
    assets.save(db, 'space1', 'old', structuredClone(question));
    assets.deprecateEntity(db, 'space1', 'old');
    for (const id of ['q1', 'other']) assets.save(db, 'space2', id, { ...question, stemMd: '别班' });
    const read = (options) => assets.readSpaceComponents(db, 'space1', options);
    const all = read();
    assert.deepEqual(all.map((row) => row.id), ['course', 'q1', 'q2']);
    assert.deepEqual(all[0].components, expectedCourse);
    assert.deepEqual(all[1].components, { public: publicQuestion, restricted: question, manifest: null });
    const ids = ['q1', 'other', 'course', 'old', 'missing', 'q1'];
    const rows = read({ ids });
    const withOld = read({ ids, includeDeprecated: true });
    assert.deepEqual([read({ ids: [] }), rows.map((r) => r.id), withOld.map((r) => r.id)],
      [[], ['course', 'q1'], ['course', 'old', 'q1']]);
    assert.deepEqual(rows, all.slice(0, 2));
    assert.equal(withOld[1].lifecycle, 'deprecated');
  });

  test(`K01 清单批读 ${label} 事务内坏槽只阻断点名该项的读取，回滚恢复`, (t) => {
    const db = listDB(t);
    for (const id of ['q1', 'q2']) assets.save(db, 'space1', id, structuredClone(question));
    const read = (ids) => assets.readSpaceComponents(db, 'space1', { ids });
    const before = read(['q1', 'q2']);
    assert.deepEqual(before.map((row) => row.id), ['q1', 'q2']);
    db.exec('SAVEPOINT list_damage');
    try {
      assert.equal(db.prepare("UPDATE entity_components SET body='{}' WHERE id='q2' AND slot='restricted'").run().changes, 1);
      assert.throws(() => read(['q1', 'q2']), { message: invalidComponent });
      assert.deepEqual(read(['q1']), [before[0]]);
      assert.deepEqual(read([]), []);
    } finally {
      db.exec('ROLLBACK TO list_damage; RELEASE list_damage');
    }
    assert.deepEqual(read(['q1', 'q2']), before);
  });

  test(`K01 清单批读 ${label} 拒绝非数组或混有非字符串的清单`, (t) => {
    const db = listDB(t);
    assets.save(db, 'space1', 'q1', structuredClone(question));
    for (const ids of [null, 'q1', { id: 'q1' }, ['q1', 1], [null], [{ id: 'q1' }]]) {
      assert.throws(() => assets.readSpaceComponents(db, 'space1', { ids }), JSON.stringify(ids));
    }
  });

  test(`K01 清单批读 ${label} 增加清单长度仍成批核对正文`, (t) => {
    const db = listDB(t);
    const rows = [];
    function measure(size) {
      while (rows.length < size) {
        const id = 'q' + String(rows.length + 1).padStart(2, '0');
        const body = { ...question, stemMd: '试题 ' + id };
        assets.save(db, 'space1', id, structuredClone(body));
        rows.push({
          id, rev: sha(JSON.stringify(body)), lifecycle: 'active', supersededBy: null,
          components: { public: { ...publicQuestion, stemMd: body.stemMd }, restricted: body, manifest: null },
        });
      }
      return countListReads(db, rows.map((r) => r.id).reverse(), rows);
    }
    const few = measure(4);
    const many = measure(64);
    t.diagnostic(`${label} 4 项执行 ${few} 次，64 项执行 ${many} 次`);
    assert.ok(many <= few * Math.sqrt(64 / 4), '清单读取仍随题数逐个放大');
  });
}

import { createKernelProjectionEngine } from '../../apps/server/v22/portal-kernel-projection.mjs';

function lockedChapter(t, item) {
  const db = memoryDB(t, DatabaseSync);
  kernel.install(db);
  const core = flow.connect(db);
  const engine = createKernelProjectionEngine({ db, core, uuidMapper: createContractUuidMapper(db) });
  assets.save(db, 'space1', 'course', { ...course, manifest: { items: [item] } });
  function createRun(space) {
    const id = 'run_' + space;
    const lock = 'lock_' + space;
    assets.lock(db, 'space1', 'course', space, lock, [10000]);
    core.create({ ...teacher, space }, id, student.id, lock, 'course', ['manual']);
    return () => engine.extractRunQuestions(engine.resolveRunRow(space, id))
      .map((q) => [q.id, q.publicStemMd, q.answers]);
  }
  return { db, createRun };
}

test('K01 清单锁卷 没有 entityId 的章节保留原槽位和默认题干', (t) => {
  const { createRun } = lockedChapter(t, { id: 'chapter', parentId: null, order: 1 });
  assert.deepEqual(createRun('space1')(), [['q_1', '第 1 题', null]]);
});

test('K01 清单锁卷 目标班无母实体时同名子题不能改变异源锁的题干和答案', (t) => {
  const { db, createRun } = lockedChapter(t, { id: 'chapter', parentId: null, order: 1, entityId: 'q1' });
  const other = createRun('space2');
  const before = other();
  assets.save(db, 'space2', 'q1', {
    ...question, stemMd: '另一个班级的题干', answers: { kind: 'fill', blanks: [['仅属于乙班']] },
  });
  const after = other();
  assets.save(db, 'space1', 'q1', structuredClone(question));
  assert.deepEqual(createRun('space1')(), [['q1', question.stemMd, question.answers]]);
  const fallback = [['course', course.stemMd, null]];
  assert.deepEqual([before, after], [fallback, fallback]);
});
