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
    [[0, 0, null, 0, null], [0, 1, null, 0, null], [0, 1, second.seq, 1, 7500]]);
  assert.deepEqual([one.seq, two.seq], [first.seq, second.seq]);
  assert.ok(score.seq > receipt.seq && receipt.seq > other.seq);
  assert.deepEqual(JSON.parse(score.payload).body, { type: 'Evaluate', attempt: second.seq, epoch, i: 0 });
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

test('K01 第二次实际作答的物理纪元及骨架均取当次评分关系纪元', (t) => {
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
    [marks[0].seq, 'Attempt', 0, [], null],
    [second.seq, 'Attempt', 1, [], null],
    [control[0].seq, 'Attempt', 0, [], null],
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
