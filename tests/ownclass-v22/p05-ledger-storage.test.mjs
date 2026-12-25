import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { openStores } from '../../packages/authority-store/v22/storage.mjs';
import * as kernel from '../../packages/ownclass-l2/kernel.mjs';
import * as flow from '../../packages/ownclass-l3/flow.mjs';
import {
  append, buildSkeleton, install, lock, pending, redact, result, review, save, submit,
} from '../../packages/ownclass-l2/kernel.mjs';
import {
  createHistory, immutableColumns, insertOldEvent, kinds, oldSkeleton, question, sample, trail, writeInput,
} from './fixtures/p05-contracts.mjs';

const student = { role: 'student', space: 'space1', id: 'stu1' };
const teacher = { role: 'teacher', space: 'space1', id: 'teach1' };

function openLedger(t, prepare) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'oc-p05-ledger-')));
  let stores;
  t.after(() => {
    try { stores?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  stores = openStores(dir);
  const db = stores.workspace;
  if (prepare) prepare(db);
  install(db);
  if (!prepare) {
    save(db, 'space1', 'q1', structuredClone(question));
    lock(db, 'space1', 'q1', 'space1', 'lock1', [10000], stores);
  }
  return {
    db,
    reopen() {
      stores.close();
      stores = openStores(dir);
      install(stores.workspace);
      return stores.workspace;
    },
  };
}

function rows(db) {
  return db.prepare('SELECT * FROM causal_events ORDER BY seq').all();
}

function permanentDigest(db) {
  const names = immutableColumns.flatMap((name) => ['typeof(' + name + ')', name]);
  const values = db.prepare('SELECT ' + names.join(',') + ' FROM causal_events ORDER BY seq').all();
  assert.ok(values.length > 0);
  for (const row of values) {
    assert.deepEqual(Object.keys(row), names);
    for (const name of immutableColumns) assert.match(row['typeof(' + name + ')'], /^(text|integer|null)$/);
  }
  return createHash('sha256').update(JSON.stringify(values.map((row) => names.map((key) => [key, row[key]])))).digest('hex');
}

function assertGateClosed(db) {
  const gate = db.prepare('SELECT opened,active_erase_op_id FROM _erasure_gate WHERE id=1').get();
  assert.equal(gate.opened, 0);
  assert.equal(gate.active_erase_op_id, null);
}

function writeSeries(db) {
  const samples = [];
  let attemptSeq;
  for (const kind of [...kinds, 'Consume']) {
    const data = sample(kind, attemptSeq);
    const exploration = kind === 'Consume' && samples.length === kinds.length;
    if (exploration) {
      data.envelope.container = 'exploration';
      data.payload = structuredClone(trail);
    }
    const input = writeInput(buildSkeleton, kind, structuredClone(data));
    if (exploration) input.eventId = 'probe-trail';
    input.conceptIds = ['c2', 'c1', 'c2'];
    const start = Date.now();
    const seq = append(db, input);
    const end = Date.now();
    assert.equal(seq, samples.length + 1);
    if (kind === 'Attempt') attemptSeq = seq;
    samples.push({ kind, data, seq, start, end, eventId: exploration ? 'probe-trail' : 'probe-' + kind });
  }
  return samples;
}

test('K01 十一种事件及两类 Consume 落原始列，重开后保持时间、概念、前驱和可擦域', (t) => {
  const { db, reopen } = openLedger(t);
  const samples = writeSeries(db);
  const records = rows(db);
  assert.equal(records.length, 12);
  assert.deepEqual(db.prepare('PRAGMA table_xinfo(causal_events)').all().map((c) => c.name).sort(),
    [...immutableColumns, 'payload'].sort());
  for (const { kind, data, seq, eventId, start, end } of samples) {
    const row = records[seq - 1];
    const skeleton = JSON.parse(row.skeleton_json);
    assert.deepEqual([row.seq, row.event_id, row.lock_id, row.event_space, row.actor_role],
      [seq, eventId, 'lock1', 'space1', data.envelope?.authority ?? 'system']);
    assert.deepEqual([row.errata_epoch, row.grader_id, row.rule_version, row.bp],
      [0, data.graderId ?? null, data.ruleVersion ?? null, data.bp ?? null]);
    assert.equal(row.concept_ids, '["c1","c2"]');
    assert.equal(row.occurred_at, 1700000000123);
    assert.ok(Number.isSafeInteger(row.recorded_at) && row.recorded_at >= start && row.recorded_at <= end);
    assert.deepEqual([skeleton.kind, skeleton.spaceId, skeleton.slot, skeleton.parentSeqs],
      [kind, 'space1', data.slot ?? null, data.parentSeqs ?? []]);
    assert.deepEqual([skeleton.errataEpoch, skeleton.graderId, skeleton.ruleVersion],
      [0, data.graderId ?? null, data.ruleVersion ?? null]);
    if (data.envelope) {
      assert.deepEqual(skeleton.envelope, {
        ...data.envelope, authorityWeight: data.envelope.authority === 'teacher' ? 9 : 1,
        outputForm: 'constructed', studentFlag: null,
      });
    }
    assert.doesNotMatch(row.skeleton_json, /学生原答|私有笔迹|漏写负号|复查第二步|private/);
    assert.deepEqual(kind === 'Event' ? row.payload : JSON.parse(row.payload), data.payload);
  }
  assert.deepEqual(rows(reopen()), records);
});

test('K01 无场次的空答、待批、零分和满分可区分，擦一方不改其他人的行或永久列', (t) => {
  const { db, reopen } = openLedger(t);
  const other = { ...student, id: 'stu2' };
  assert.equal(submit(db, student, 'empty', 'lock1', undefined), null);
  assert.equal(result(db, student, 'empty'), null);
  assert.equal(rows(db)[0].payload, '{}');
  assert.deepEqual(pending(db, teacher), [{ id: 'empty', lockId: 'lock1', weights: [10000], answer: undefined }]);
  assert.equal(review(db, teacher, 'empty', [0]), 0);
  assert.equal(result(db, student, 'empty'), 0);
  assert.equal(submit(db, other, 'peer', 'lock1', { kind: 'fill', values: ['4'] }), null);
  assert.equal(review(db, teacher, 'peer', [10000]), 10000);
  assert.deepEqual(pending(db, teacher), []);
  const before = rows(db);
  assert.deepEqual(JSON.parse(before[1].skeleton_json).parentSeqs, [before[0].seq]);
  assert.deepEqual(JSON.parse(before[1].payload), { points: [0], teacher: 'teach1' });
  const digest = permanentDigest(db);
  assert.throws(() => redact(db, 'submit:empty', () => { throw new Error('STOP_ERASE'); }), /^Error: STOP_ERASE$/);
  assertGateClosed(db);
  assert.deepEqual(rows(db), before);
  for (const id of ['submit:empty', 'review:submit:empty']) redact(db, id);
  assertGateClosed(db);
  const after = reopen();
  assert.equal(permanentDigest(after), digest);
  assert.deepEqual(rows(after), before.map((row, index) => index < 2 ? { ...row, payload: null } : row));
  assert.equal(result(after, student, 'empty'), 0);
  assert.equal(result(after, other, 'peer'), 10000);
  assert.throws(() => result(after, other, 'empty'), /DENIED/);
});

test('K01 擦除门开启时仍禁止逐列改写、删除或覆盖，失败后载荷和门状态均复原', (t) => {
  const { db } = openLedger(t);
  lock(db, 'space1', 'q1', 'space1', 'lock2', [10000]);
  append(db, writeInput(buildSkeleton, 'Attempt', sample('Attempt')));
  const before = rows(db);
  const changes = {
    seq: 8, event_id: 'swapped', lock_id: 'lock2', event_space: 'space2', actor_role: 'teacher',
    errata_epoch: 1, grader_id: 'other', rule_version: 'v3', concept_ids: '["extra"]',
    occurred_at: 1, recorded_at: 2, bp: 0, skeleton_json: '{}', payload: 'replaced',
  };
  assert.deepEqual(Object.keys(changes), [...immutableColumns, 'payload']);
  for (const [key, value] of Object.entries(changes)) {
    assert.throws(() => redact(db, 'probe-Attempt', () => {
      assert.equal(rows(db)[0].payload, null);
      db.prepare('UPDATE causal_events SET ' + key + '=? WHERE seq=1').run(value);
    }), /IMMUTABLE/, key);
    assertGateClosed(db);
    assert.deepEqual(rows(db), before);
  }
  assert.throws(() => db.exec('UPDATE causal_events SET payload=NULL'), /IMMUTABLE/);
  assert.throws(() => db.exec('DELETE FROM causal_events'), /APPEND_ONLY/);
  assert.throws(() => db.exec('INSERT OR REPLACE INTO causal_events SELECT * FROM causal_events'), /APPEND_ONLY/);
  assert.deepEqual(rows(db), before);
});

function withPayload(alter) {
  return (x) => {
    const payload = JSON.parse(x.payload);
    alter(payload);
    x.payload = JSON.stringify(payload);
  };
}

const conflict = /^EVENT_CONFLICT\b/;
const shape = /^EVENT_SHAPE\b/;
const version = /^SCHEMA_VERSION\b/;
const badKey = /^(SKELETON_PII_FORBIDDEN|EVENT_SHAPE)\b/;

// 与 tests/gates/p02-v22-storage.test.mjs 的坏行注入分开。先构造合法输入，变更后直接交给 append。
for (const [title, kind, alter, reason] of [
  ['未登记的 NewObservation', 'Event', (x) => { x.skeleton.kind = 'NewObservation'; }, /^EVENT_KIND\b/],
  ['未知模式号', 'Attempt', (x) => { x.skeleton.schemaVersion = 99; }, version],
  ['删除模式号', 'Attempt', (x) => { delete x.skeleton.schemaVersion; }, version],
  ['以空骨架冒充旧版', 'Attempt', (x) => { x.skeleton = {}; }, version],
  ['调用方指定序号', 'Attempt', (x) => { x.seq = 50; }, shape],
  ['调用方指定入库时间', 'Attempt', (x) => { x.recordedAt = 90; }, shape],
  ['顶层未登记键', 'Attempt', (x) => { x.futureField = true; }, shape],
  ['骨架顶层带个人身份', 'Attempt', (x) => { x.skeleton.actor_id = 'sta'; }, /^SKELETON_PII_FORBIDDEN\b/],
  ['信封带原答', 'Attempt', (x) => { x.skeleton.envelope.answer = '学生原答'; }, /^SKELETON_PII_FORBIDDEN\b/],
  ['骨架信封的未知深层键', 'Attempt', (x) => { x.skeleton.envelope.container = { path: '私人文档' }; }, badKey],
  ['空缺必需槽字段', 'Attempt', (x) => { delete x.skeleton.slot; }, shape],
  ['现场水位越界', 'Attempt', (x) => { x.skeleton.envelope.exposure = 4; }, shape],
  ['非有限权重', 'Attempt', (x) => { x.skeleton.envelope.authorityWeight = Infinity; }, shape],
  ['非安全发生时间', 'Attempt', (x) => { x.occurred = 2 ** 53; }, shape],
  ['概念中夹带身份路径', 'Attempt', (x) => { x.conceptIds = ['stu/1']; }, /^CONCEPT\b/],
  ['物理空间与骨架冲突', 'Attempt', (x) => { x.skeleton.spaceId = 'space2'; }, conflict],
  ['空间与锁冲突', 'Attempt', (x) => { x.skeleton.spaceId = x.spaceId = 'space2'; }, conflict],
  ['纪元冲突', 'Attempt', (x) => { x.errataEpoch = 2; }, conflict],
  ['判分器冲突', 'Evaluate', (x) => { x.graderId = 'ownclass.deterministic-v22'; }, conflict],
  ['规则版本冲突', 'EvaluateSelf', (x) => { x.ruleVersion = '2.2.0'; }, conflict],
  ['评分与自评正文冲突', 'EvaluateSelf', (x) => { x.bp = 5800; }, conflict],
  ['前驱不存在', 'EvaluateSelf', (x) => { x.skeleton.parentSeqs = [999]; }, conflict],
  ['前驱槽不符', 'Evaluate', (x) => {
    x.skeleton.slot = 1;
    withPayload((p) => { p.body.i = 1; })(x);
  }, conflict],
  ['信封与正文冲突', 'Attempt', withPayload((p) => { p.envelope.exposure = 2; }), conflict],
  ['无法解码的正文', 'Attempt', (x) => { x.payload = '{'; }, shape],
  ['未登记的正文键', 'Attempt', withPayload((p) => { p.future = 1; }), shape],
  ['作答快照夹带未知键', 'Attempt', withPayload((p) => { p.body.snapshot.layer = 3; }), shape],
  ['作答命令里嵌入未知结构', 'Attempt', withPayload((p) => { p.body.cmd.answer = { invented: true }; }), shape],
  ['用任意对象代替讲义事件', 'Consume', (x) => { x.payload = '{"invented":1}'; }, shape],
  ['把纪元移到可擦域', 'Synthesize', withPayload((p) => { p.errataEpoch = 0; }), shape],
  ['提示事件冒充作答', 'ObserveAid', withPayload((p) => { p.body.cmd.type = 'attempt'; }), shape],
  ['派发中夹带额外信息', 'Govern', withPayload((p) => {
    p.body.dispatch.push({ i: 0, epoch: 0, extra: true });
  }), shape],
  ['放榜正文写成撤榜', 'Govern.RunReleased', withPayload((p) => { p.body.type = 'Govern.RunUnpublished'; }), shape],
  ['撤榜缺少场次标识', 'Govern.RunUnpublished', withPayload((p) => { delete p.body.id; }), shape],
  ['未登记的校准动作', 'Calibrate', withPayload((p) => { p.action = 'invented'; }), shape],
]) {
  test('K01 append 无副作用地拒绝' + title + '，还原后写入成功', (t) => {
    const { db } = openLedger(t);
    const seed = writeInput(buildSkeleton, 'Attempt', sample('Attempt'));
    seed.eventId = 'first';
    const seq = append(db, seed);
    const original = writeInput(buildSkeleton, kind, sample(kind, seq));
    const before = rows(db);
    const changed = structuredClone(original);
    alter(changed);
    let rejection;
    try { append(db, changed); } catch (error) { rejection = error; }
    const count = db.prepare('SELECT COUNT(*) AS n FROM causal_events').get().n;
    assert.equal(count, before.length, '拒绝后不得新增事件，实际新增 ' + (count - before.length) + ' 条');
    assert.deepEqual(rows(db), before);
    assertGateClosed(db);
    assert.match(rejection?.message ?? '', reason);
    assert.equal(append(db, original), seq + 1);
    assert.deepEqual(rows(db).slice(0, 1), before);
    assert.equal(rows(db)[1].event_id, original.eventId);
  });
}

test('K01 submit 先拒绝作答内未登记键，不留主体或事件，修正后同编号仍可用', (t) => {
  const { db } = openLedger(t);
  const answer = { kind: 'fill', values: ['4'] };
  let rejection;
  try { submit(db, student, 'repair', 'lock1', { ...answer, unexpectedPrivateText: '私人批注' }); }
  catch (error) { rejection = error; }
  assert.deepEqual([rows(db).length, db.prepare('SELECT count(*) AS n FROM submission_owner').get().n], [0, 0]);
  assert.match(rejection?.message ?? '', shape);
  assert.doesNotMatch(rejection.message, /私人批注/);
  assert.equal(submit(db, student, 'repair', 'lock1', answer), null);
  assert.deepEqual(pending(db, teacher)[0].answer, answer);
});

for (const [name, act] of [
  ['pending', (db) => pending(db, teacher)],
  ['review', (db) => review(db, teacher, 'bad', [9000])],
  ['result', (db) => result(db, student, 'bad')],
]) {
  test('K01 ' + name + ' 不能绕过版本校验消费已损坏作答', (t) => {
    const { db } = openLedger(t);
    db.exec('SAVEPOINT broken_submission');
    try {
      insertOldEvent(db, 'submit:bad', { answer: { kind: 'fill', values: ['4'] } }, {
        skeleton: oldSkeleton({ kind: 'Attempt', spaceId: 'space1', schemaVersion: 999 }),
        actorRole: 'student', spaceId: 'space1',
      });
      db.exec("INSERT INTO submission_owner VALUES('submit:bad','stu1')");
      const before = rows(db);
      let rejection;
      try { act(db); } catch (error) { rejection = error; }
      assert.deepEqual(rows(db), before);
      assert.match(rejection?.message ?? '', version);
      assertGateClosed(db);
    } finally {
      db.exec('ROLLBACK TO broken_submission; RELEASE broken_submission');
    }
    assert.equal(submit(db, student, 'bad', 'lock1', undefined), null);
    assert.equal(pending(db, teacher).length, 1);
    assert.equal(review(db, teacher, 'bad', [9000]), 9000);
    assert.equal(result(db, student, 'bad'), 9000);
  });
}

function oldestSubmissions(db) {
  createHistory(db, 0);
  insertOldEvent(db, 'submit:one', { answer: { kind: 'fill', values: ['4'] } });
  insertOldEvent(db, 'submit:empty', {});
  insertOldEvent(db, 'review:submit:one', { points: [0], teacher: 'teach1' }, { bp: 0 });
  db.exec("INSERT INTO submission_owner VALUES('submit:one','stu1'),('submit:empty','stu1')");
  insertOldEvent(db, 'text', 'private');
}

test('K01 原八列空答与零分经两次安装仍可待批与查分，八个原值和原始锁不变', (t) => {
  const original = 'SELECT seq,event_id,lock_id,concept_ids,occurred_at,recorded_at,bp,payload FROM causal_events ORDER BY seq';
  let initial;
  let locked;
  const { db, reopen } = openLedger(t, (old) => {
    oldestSubmissions(old);
    assert.equal(old.prepare('PRAGMA table_info(causal_events)').all().length, 8);
    initial = old.prepare(original).all();
    locked = old.prepare('SELECT * FROM snapshot_locks').get();
  });
  function check(active) {
    assert.deepEqual(active.prepare(original).all(), initial);
    assert.deepEqual(active.prepare('SELECT * FROM snapshot_locks').get(), locked);
    assert.equal(result(active, student, 'one'), 0);
    assert.deepEqual(pending(active, teacher), [{ id: 'empty', lockId: 'lock1', weights: [10000], answer: undefined }]);
  }
  check(db);
  check(reopen());
});

test('K01 只有十四列的混合表不得将无版空骨架当作原八列空答', (t) => {
  const { db } = openLedger(t, (old) => {
    createHistory(old, 1);
    insertOldEvent(old, 'submit:empty', {});
    old.exec("INSERT INTO submission_owner VALUES('submit:empty','stu1')");
  });
  const before = rows(db);
  assert.throws(() => pending(db, teacher), { message: /^LEGACY_SOURCE\b/ });
  assert.deepEqual(rows(db), before);
});

test('K01 擦除不依赖私密正文能否解码，重试后也不恢复坏正文', (t) => {
  const { db, reopen } = openLedger(t, (old) => {
    createHistory(old, 1);
    insertOldEvent(old, 'submit:broken', '{', {
      skeleton: oldSkeleton({ kind: 'Attempt', spaceId: 'space1' }), actorRole: 'student', spaceId: 'space1',
    });
    old.exec("INSERT INTO submission_owner VALUES('submit:broken','stu1')");
  });
  const before = permanentDigest(db);
  redact(db, 'submit:broken');
  redact(db, 'submit:broken');
  assertGateClosed(db);
  const after = reopen();
  assert.equal(rows(after)[0].payload, null);
  assert.equal(permanentDigest(after), before);
  assert.deepEqual(pending(after, teacher), []);
});

// 交付外形来自迁移器的 entries，笔迹来自 portal-kernel-gateway.mjs 写入的引用。
function delivery() {
  return {
    activeSec: null, changeCount: 0,
    entries: [
      { slotId: 'blank', payload: { kind: 'explicit_blank' } },
      { slotId: 'response', payload: { kind: 'artifact_ref', ref: {
        schemaVersion: 1, artifactId: 'ink_' + 'a'.repeat(24), revision: 1,
        driverId: 'ownclass.ink', driverVersion: '1.0.0', contentHash: 'sha256:jcs-v1:' + 'a'.repeat(64),
        mimeType: 'application/vnd.ownclass.ink+json+gzip',
      } } },
    ],
  };
}

function migrationInput(kind, payload) {
  const data = sample(kind);
  data.payload = payload;
  if (kind === 'Consume') data.envelope.container = 'exploration';
  return writeInput(buildSkeleton, kind, data);
}

test('K01 空交付、后续笔迹和合法空集合可保存，擦除不把笔迹标识留在永久列中', (t) => {
  const { db, reopen } = openLedger(t);
  const item = migrationInput('Attempt', delivery());
  append(db, item);
  const empty = { entries: [], activeSec: null, changeCount: null };
  append(db, { ...migrationInput('Attempt', empty), eventId: 'empty' });
  const before = rows(db);
  assert.deepEqual(JSON.parse(before[0].payload), delivery());
  assert.deepEqual(JSON.parse(before[1].payload), empty);
  const digest = permanentDigest(db);
  redact(db, item.eventId);
  const restored = reopen();
  assert.deepEqual(rows(restored), [{ ...before[0], payload: null }, before[1]]);
  assert.doesNotMatch(JSON.stringify(rows(restored)), /ink_aaaa|sha256:jcs-v1:/);
  assert.equal(permanentDigest(restored), digest);
});

for (const [title, kind, payload, mutate] of [
  ['第二项笔迹夹带未分类键', 'Attempt', delivery(), (p) => { p.entries[1].payload.ref.extra = true; }],
  ['后续笔迹引用缺必需字段', 'Attempt', delivery(), (p) => { delete p.entries[1].payload.ref.driverVersion; }],
  ['私池路径冒充产物 ID', 'Attempt', delivery(), (p) => {
    p.entries[1].payload.ref.artifactId = 'artifacts_principal/stu1/private';
  }],
  ['轨迹步骤夹带未分类键', 'Consume', trail, (p) => { p.entries[0].note = '原文'; }],
  ['未登记的轨迹状态', 'Consume', trail, (p) => { p.state = 'INVENTED'; }],
  ['任务节点循环越界', 'Consume', trail, (p) => { p.maxLoopVisitsPerNode = 11; }],
]) {
  test('K01 拒绝' + title + '，还原后原文可写入', (t) => {
    const { db } = openLedger(t);
    const changed = structuredClone(payload);
    mutate(changed);
    const input = migrationInput(kind, changed);
    assert.throws(() => append(db, input), { message: shape });
    assert.deepEqual(rows(db), []);
    assert.equal(append(db, migrationInput(kind, payload)), 1);
    assert.deepEqual(JSON.parse(rows(db)[0].payload), payload);
  });
}

const originalRevision = createHash('sha256').update(JSON.stringify(question)).digest('hex');

function expectedEvent({ kind, seq, eventId, data }, recordedAt) {
  const envelope = data.envelope ? {
    ...data.envelope, authorityWeight: data.envelope.authority === 'teacher' ? 9 : 1,
    studentFlag: null, outputForm: 'constructed',
  } : null;
  return {
    sourceVersion: 2,
    skeleton: {
      schemaVersion: 2, eventId, seq, lockId: 'lock1', revision: originalRevision, spaceId: 'space1',
      actorRole: data.envelope?.authority ?? 'system', conceptIds: ['c1', 'c2'], occurredAt: 1700000000123,
      recordedAt, bp: data.bp ?? null, kind, slot: data.slot ?? null, errataEpoch: 0,
      graderId: data.graderId ?? null, ruleVersion: data.ruleVersion ?? null,
      parentSeqs: data.parentSeqs ?? [], envelope,
    },
    payload: data.payload,
  };
}

test('K01 readEvent 逐类核锁定修订、现场与双时间，擦除后相同骨架可重读', (t) => {
  const { db, reopen } = openLedger(t);
  const samples = writeSeries(db);
  save(db, 'space1', 'q1', { ...question, stemMd: '换版' });
  const initial = rows(db);
  const digest = permanentDigest(db);
  const active = reopen();
  assert.equal(kernel.readEvent(active, 999), null);
  for (const item of samples) {
    const row = initial[item.seq - 1];
    const expected = expectedEvent(item, row.recorded_at);
    const stored = JSON.parse(row.skeleton_json);
    assert.equal(stored.schemaVersion, 2);
    assert.equal(stored.revision, originalRevision);
    assert.deepEqual(kernel.readEvent(active, item.seq), expected);
    assert.deepEqual(kernel.readEvent(active, item.seq), expected);
  }
  assert.deepEqual(rows(active), initial);
  for (const item of samples) redact(active, item.eventId);
  const after = reopen();
  assert.deepEqual(rows(after), initial.map((row) => ({ ...row, payload: null })));
  assert.equal(permanentDigest(after), digest);
  for (const item of samples) {
    const expected = expectedEvent(item, initial[item.seq - 1].recorded_at);
    assert.deepEqual(kernel.readEvent(after, item.seq), { ...expected, payload: null });
  }
});

test('K01 省略骨架保留通用 Event 的原载荷和空空间，真实空答有独立形状', (t) => {
  const { db, reopen } = openLedger(t);
  const seq = append(db, {
    eventId: 'text', lockId: 'lock1', conceptIds: [], occurred: 123, payload: 'private', bp: null,
  });
  submit(db, student, 'empty', 'lock1', undefined);
  submit(db, student, 'blank', 'lock1', '');
  const active = reopen();
  const text = kernel.readEvent(active, seq);
  assert.equal(text.sourceVersion, 2);
  assert.deepEqual([text.skeleton.kind, text.skeleton.spaceId, text.skeleton.envelope, text.payload],
    ['Event', '', null, 'private']);
  assert.deepEqual(kernel.readEvent(active, seq + 1).payload, {});
  assert.deepEqual(kernel.readEvent(active, seq + 2).payload, { answer: '' });
  redact(active, 'submit:empty');
  assert.equal(kernel.readEvent(active, seq + 1).payload, null);
  assert.deepEqual(kernel.readEvent(active, seq + 2).payload, { answer: '' });
});

test('K01 迁入入口保留原双时间，未知键、重复键和笔迹内部错位不落库', (t) => {
  const { db, reopen } = openLedger(t);
  const original = delivery();
  const input = migrationInput('Attempt', original);
  assert.deepEqual(kernel.assertDeliveryEntries(structuredClone(original.entries)), original.entries);
  const changed = structuredClone(original);
  changed.entries[1].payload.ref.revision = '1';
  assert.throws(() => kernel.assertDeliveryEntries(changed.entries), { message: shape });
  for (const bad of [
    { ...input, recordedAt: input.occurred },
    { ...input, payload: JSON.stringify(changed) },
    { ...input, payload: '{"entries":[],"entries":[],"activeSec":null,"changeCount":0}' },
  ]) {
    assert.throws(() => kernel.appendImported(db, bad), { message: shape });
    assert.deepEqual(rows(db), []);
  }
  const seq = kernel.appendImported(db, input);
  const [row] = rows(db);
  assert.deepEqual([row.seq, row.occurred_at, row.recorded_at], [seq, 1700000000123, 1700000000123]);
  assert.deepEqual(kernel.readEvent(reopen(), seq).payload, original);
});

test('K01 原八列只有确证的旧行可转换，安装后仿旧、漏版与显式降版均被挡住', (t) => {
  const { db, reopen } = openLedger(t, oldestSubmissions);
  const before = rows(db);
  const text = kernel.readEvent(db, 4);
  assert.deepEqual(text, {
    sourceVersion: 0,
    skeleton: {
      schemaVersion: 2, seq: 4, eventId: 'text', lockId: 'lock1', revision: originalRevision,
      spaceId: null, actorRole: null, conceptIds: [], occurredAt: 1700000000000, recordedAt: 1700000000037,
      bp: null, kind: 'Event', slot: null, errataEpoch: null, graderId: null, ruleVersion: null,
      parentSeqs: null, envelope: null,
    },
    payload: 'private',
  });
  const empty = kernel.readEvent(db, 2);
  assert.deepEqual([empty.sourceVersion, empty.skeleton.kind, empty.payload], [0, 'Attempt', {}]);
  const evaluation = kernel.readEvent(db, 3);
  assert.deepEqual([evaluation.sourceVersion, evaluation.skeleton.kind, evaluation.skeleton.parentSeqs,
    evaluation.skeleton.bp, evaluation.payload], [0, 'Evaluate', [1], 0, { points: [0], teacher: 'teach1' }]);
  assert.deepEqual(rows(db), before);
  const seq = append(db, writeInput(buildSkeleton, 'Attempt', sample('Attempt')));
  const missing = insertOldEvent(db, 'copy', 'private');
  const downgraded = insertOldEvent(db, 'copy2', 'private', { skeleton: oldSkeleton() });
  const active = reopen();
  const mixed = rows(active);
  assert.deepEqual(mixed.slice(0, 4), before);
  assert.equal(kernel.readEvent(active, seq).sourceVersion, 2);
  assert.throws(() => kernel.readEvent(active, missing), { message: /^SCHEMA_VERSION\b/ });
  assert.throws(() => kernel.readEvent(active, downgraded), { message: /^SCHEMA_VERSION\b/ });
  assert.deepEqual(kernel.readEvent(active, 4), text);
  assert.deepEqual(rows(active), mixed);
});

test('K01 原十四列中的空骨架不能借已知 v1 邻行或提交前缀获得来源证明', (t) => {
  const { db, reopen } = openLedger(t, (old) => {
    createHistory(old, 1);
    insertOldEvent(old, 'valid', 'private', { skeleton: oldSkeleton() });
    insertOldEvent(old, 'submit:bad', {});
    old.exec("INSERT INTO submission_owner VALUES('submit:bad','stu1')");
  });
  const before = rows(db);
  assert.equal(kernel.readEvent(db, 1).sourceVersion, 1);
  assert.throws(() => kernel.readEvent(db, 2), { message: /^LEGACY_SOURCE\b/ });
  const active = reopen();
  assert.throws(() => kernel.readEvent(active, 2), { message: /^LEGACY_SOURCE\b/ });
  assert.deepEqual(rows(active), before);
});

test('K01 未安装的真实八列表可只读，核验时不创建列、触发器或标记', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  oldestSubmissions(db);
  const before = rows(db);
  const schema = db.prepare('SELECT * FROM sqlite_schema ORDER BY rowid').all();
  db.exec('PRAGMA query_only=ON');
  const event = kernel.readEvent(db, 3);
  assert.deepEqual([event.sourceVersion, event.skeleton.kind, event.skeleton.parentSeqs, event.skeleton.bp],
    [0, 'Evaluate', [1], 0]);
  assert.deepEqual(rows(db), before);
  assert.deepEqual(db.prepare('SELECT * FROM sqlite_schema ORDER BY rowid').all(), schema);
});

test('K01 只有同名八列但缺分值约束的表不能获得旧来源，拒绝后保留原值', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  createHistory(db, 0, { omitScoreCheck: true });
  insertOldEvent(db, 'text', 'private');
  const before = rows(db);
  assert.equal(Object.keys(before[0]).length, 8);
  assert.throws(() => {
    install(db);
    kernel.readEvent(db, 1);
  }, { message: /^LEGACY_SOURCE\b/ });
  const after = db.prepare('SELECT seq,event_id,lock_id,concept_ids,occurred_at,recorded_at,bp,payload FROM causal_events').all();
  assert.deepEqual(after, before);
});

// 三个时段的 L3 正文、关系和擦除后匿名边按历史写端各自构造。安装前不用新版追加函数造旧行。
function markedHistory(db, commit) {
  createHistory(db, commit === '24ffa5c1' ? 0 : 1);
  db.exec(`
    CREATE TABLE event_links(seq INTEGER PRIMARY KEY,run TEXT,actor TEXT) STRICT;
    CREATE TABLE oc_marks(run TEXT,seq INTEGER PRIMARY KEY REFERENCES causal_events(seq),
      slot INTEGER,attempt INTEGER REFERENCES causal_events(seq),epoch INTEGER,human INTEGER) STRICT;
    CREATE INDEX oc_marks_run ON oc_marks(run,slot,seq);
    CREATE TABLE erased_mark_edges(seq INTEGER PRIMARY KEY REFERENCES causal_events(seq),
      attempt INTEGER REFERENCES causal_events(seq) CHECK(attempt<seq),slot INTEGER NOT NULL,
      epoch INTEGER NOT NULL,human INTEGER NOT NULL CHECK(human IN (0,1))) STRICT;
  `);
  const authority = { authority: 'teacher', exposure: 0, ai: 0, container: 'assignment' };
  const attempt = sample('Attempt');
  const grade = { body: { cmd: { type: 'grade', i: 0, epoch: 0, bp: 0 }, dispatch: [] }, envelope: authority };
  const evaluation = sample('Evaluate', 1);
  const facts = [['Attempt', attempt.payload], ['Govern', grade], ['Evaluate', evaluation.payload]];
  for (const [i, [kind, payload]] of facts.entries()) {
    const fields = { bp: kind === 'Evaluate' ? 0 : null };
    if (commit === '95461de0') fields.skeleton = oldSkeleton();
    if (commit === 'cab93b1b') {
      fields.actorRole = payload.envelope.authority;
      fields.spaceId = 'space1';
      fields.graderId = kind === 'Evaluate' ? 'ownclass.teacher-rubric' : null;
      fields.ruleVersion = kind === 'Evaluate' ? '2.2.0' : null;
      fields.skeleton = oldSkeleton({
        kind, spaceId: 'space1', slot: 0, graderId: fields.graderId, ruleVersion: fields.ruleVersion,
        envelope: {
          ...payload.envelope, authorityWeight: i === 0 ? 1 : 9, outputForm: 'constructed', studentFlag: null,
        },
      });
    }
    insertOldEvent(db, 'evt:10000000-0000-4000-8000-00000000000' + i, payload, fields);
  }
  db.exec(`
    INSERT INTO event_links VALUES(1,'run1','stu1'),(2,'run1','teach1'),(3,'run1','teach1');
    INSERT INTO oc_marks VALUES('run1',1,0,NULL,0,0),('run1',3,0,1,0,1);
  `);
}

for (const commit of ['24ffa5c1', '95461de0', 'cab93b1b']) {
  test('K01 ' + commit + ' 原动作和评分按确证补读，关系冲突不生造前驱，擦后只取匿名边', (t) => {
    const { db, reopen } = openLedger(t, (old) => markedHistory(old, commit));
    const original = rows(db);
    const sourceVersion = commit === '24ffa5c1' ? 0 : 1;
    const attempt = kernel.readEvent(db, 1);
    const mark = kernel.readEvent(db, 3);
    assert.deepEqual([attempt.sourceVersion, attempt.skeleton.kind, attempt.skeleton.slot, attempt.payload],
      [sourceVersion, 'Attempt', 0, sample('Attempt').payload]);
    assert.equal(kernel.readEvent(db, 2).skeleton.kind, 'Govern');
    assert.deepEqual([mark.sourceVersion, mark.skeleton.kind, mark.skeleton.slot, mark.skeleton.parentSeqs,
      mark.skeleton.bp, mark.payload], [sourceVersion, 'Evaluate', 0, [1], 0, sample('Evaluate', 1).payload]);
    if (commit !== 'cab93b1b') {
      assert.deepEqual(attempt.skeleton.envelope, {
        authority: 'student', exposure: 0, ai: 0, container: 'assignment',
        authorityWeight: null, outputForm: null, studentFlag: null,
      });
      assert.equal(attempt.skeleton.actorRole, sourceVersion === 0 ? null : 'system');
      assert.equal(attempt.skeleton.spaceId, sourceVersion === 0 ? null : '');
      assert.deepEqual(attempt.skeleton.parentSeqs, sourceVersion === 0 ? null : []);
      assert.equal(mark.skeleton.graderId, null);
    } else {
      assert.deepEqual(JSON.parse(original[2].skeleton_json).parentSeqs, []);
      assert.equal(mark.skeleton.envelope.authorityWeight, 9);
      assert.equal(mark.skeleton.graderId, 'ownclass.teacher-rubric');
    }
    const linked = flow.readLinkedEvent(db, 3);
    assert.deepEqual(linked.skeleton.parentSeqs, [1]);
    assert.equal(flow.readLinkedEvent(db, 999), null);
    for (const change of [
      'UPDATE oc_marks SET attempt=2 WHERE seq=3',
      'UPDATE oc_marks SET slot=1 WHERE seq=3',
      'UPDATE oc_marks SET epoch=1 WHERE seq=3',
      'INSERT INTO erased_mark_edges VALUES(3,2,0,0,1)',
    ]) {
      db.exec('SAVEPOINT conflict');
      try {
        db.exec(change);
        assert.throws(() => flow.readLinkedEvent(db, 3), { message: conflict }, change);
        assert.deepEqual(kernel.readEvent(db, 3), mark);
      } finally {
        db.exec('ROLLBACK TO conflict; RELEASE conflict');
      }
      assert.deepEqual(flow.readLinkedEvent(db, 3), linked);
    }
    assert.deepEqual(rows(db), original);
    // 和 replay.mjs 的擦除结果一致。先去掉载荷与可识别链接，评分边保留原序号。
    db.exec(`
      INSERT INTO erased_mark_edges SELECT seq,attempt,slot,epoch,human FROM oc_marks WHERE run='run1';
      DELETE FROM event_links WHERE run='run1';
      DELETE FROM oc_marks WHERE run='run1';
    `);
    for (const fact of original) redact(db, fact.event_id);
    const after = reopen();
    assert.equal(kernel.readEvent(after, 3).skeleton.parentSeqs, null);
    const anonymous = flow.readLinkedEvent(after, 3);
    assert.deepEqual([anonymous.sourceVersion, anonymous.payload, anonymous.skeleton.parentSeqs,
      anonymous.skeleton.slot, anonymous.skeleton.bp], [sourceVersion, null, [1], 0, 0]);
    assert.deepEqual(rows(after), original.map((fact) => ({ ...fact, payload: null })));
  });
}

test('K01 旧评分只剩骨架且无关联证据时，不用同槽最近一次尝试代填', (t) => {
  const { db, reopen } = openLedger(t, (old) => markedHistory(old, 'cab93b1b'));
  const mark = rows(db)[2];
  redact(db, mark.event_id);
  db.exec('DELETE FROM oc_marks WHERE seq=3');
  const after = reopen();
  const before = rows(after);
  const read = kernel.readEvent(after, 3);
  assert.equal(read.skeleton.kind, 'Evaluate');
  assert.equal(read.skeleton.parentSeqs, null);
  assert.equal(read.payload, null);
  assert.throws(() => flow.readLinkedEvent(after, 3), { message: /^LEGACY_SOURCE\b/ });
  assert.deepEqual(rows(after), before);
});

const selfAssessment = {
  source: 'self', ratings: [{ id: 'c1', level: 2, evidence: '原稿第二行' }], note: '应复核', at: '2026-03-08T12:00:00Z',
};

function historicalSelfReview(db, partial = false) {
  createHistory(db, 1);
  // migrator-runs-cognitive.mjs:517、537。原迁入时间在两列相同，旧自评没有把骨架上的两列传给追加器。
  const common = { actorRole: 'student', spaceId: 'space1', recordedAt: 1700000000000 };
  insertOldEvent(db, 'mig_rub_att:run1:0', { syntheticForRubric: true }, {
    ...common, skeleton: oldSkeleton({ kind: 'Attempt', spaceId: 'space1', slot: 0 }),
  });
  insertOldEvent(db, 'mig_rub_self:run1:n1', selfAssessment, {
    ...common, bp: 0, ruleVersion: partial ? '2.2.0' : null,
    skeleton: oldSkeleton({
      kind: 'EvaluateSelf', spaceId: 'space1', slot: 0, graderId: 'ownclass.student-self-review',
      ruleVersion: '2.2.0', parentSeqs: [1],
    }),
  });
  db.exec(`
    CREATE TABLE event_links(seq INTEGER PRIMARY KEY,run TEXT,actor TEXT) STRICT;
    CREATE TABLE oc_marks(run TEXT,seq INTEGER PRIMARY KEY REFERENCES causal_events(seq),
      slot INTEGER,attempt INTEGER REFERENCES causal_events(seq),epoch INTEGER,human INTEGER) STRICT;
    CREATE TABLE slot_self_reviews(review_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_seq INTEGER NOT NULL REFERENCES causal_events(seq),run_id TEXT NOT NULL,slot INTEGER NOT NULL,
      attempt_seq INTEGER NOT NULL REFERENCES causal_events(seq),bp INTEGER NOT NULL CHECK(bp >= 0 AND bp <= 10000)) STRICT;
    INSERT INTO event_links VALUES(1,'run1','stu1'),(2,'run1','stu1');
    INSERT INTO oc_marks VALUES('run1',1,0,NULL,0,0);
    INSERT INTO slot_self_reviews(event_seq,run_id,slot,attempt_seq,bp) VALUES(2,'run1',0,1,0);
  `);
}

test('K01 原 v1 迁入量表自评只从原骨架取规则，0 分与两列空值保留', (t) => {
  const { db, reopen } = openLedger(t, (old) => historicalSelfReview(old));
  const before = rows(db);
  assert.deepEqual([before[1].grader_id, before[1].rule_version], [null, null]);
  const read = kernel.readEvent(db, 2);
  assert.deepEqual([read.sourceVersion, read.skeleton.kind, read.skeleton.graderId, read.skeleton.ruleVersion,
    read.skeleton.parentSeqs, read.skeleton.bp, read.payload],
  [1, 'EvaluateSelf', 'ownclass.student-self-review', '2.2.0', [1], 0, selfAssessment]);
  const active = reopen();
  assert.deepEqual(kernel.readEvent(active, 2), read);
  assert.deepEqual(rows(active), before);
});

test('K01 同一迁入前缀不能掩盖规则仅缺一列的冲突', (t) => {
  const { db } = openLedger(t, (old) => historicalSelfReview(old, true));
  const before = rows(db);
  assert.equal(kernel.readEvent(db, 1).skeleton.kind, 'Attempt');
  assert.throws(() => kernel.readEvent(db, 2), { message: conflict });
  assert.deepEqual(rows(db), before);
});

test('K01 原始行被篡改时 readEvent 停读该行，不吞错误、不更改原字节', (t) => {
  const { db } = openLedger(t);
  const seq = append(db, writeInput(buildSkeleton, 'Attempt', sample('Attempt')));
  const original = rows(db);
  const good = kernel.readEvent(db, seq);
  assert.equal(good.sourceVersion, 2);
  const columns = [...immutableColumns.slice(1), 'payload'];
  const insert = db.prepare('INSERT INTO causal_events(' + columns.join(',') +
    ') VALUES(' + columns.map(() => '?').join(',') + ')');
  for (const [title, change, reason] of [
    ['缺版本', (s) => { delete s.schemaVersion; }, version],
    ['字符串版本', (s) => { s.schemaVersion = '2'; }, version],
    ['缺种类', (s) => { delete s.kind; }, shape],
    ['未登记骨架键', (s) => { s.extra = true; }, /^SKELETON_PII_FORBIDDEN\b/],
    ['深层身份', (s) => { s.envelope.actor_id = 'stu1'; }, /^SKELETON_PII_FORBIDDEN\b/],
    ['假锁修订', (s) => { s.revision = 'b'.repeat(64); }, conflict],
    ['纪元冲突', (s, row) => { row.errata_epoch = 1; }, conflict],
    ['概念错域', (s, row) => { row.concept_ids = '["user/1"]'; }, /^CONCEPT\b/],
    ['嵌套重复键', (s, row) => { row.payload = row.payload.replace('"rev":2', '"rev":9,"rev":2'); }, shape],
    ['伪空擦除', (s, row) => { row.payload = 'null'; }, shape],
    ['正文缺字段', (s, row) => { row.payload = '{"body":{"cmd":{"type":"attempt"}}}'; }, shape],
  ]) {
    db.exec('SAVEPOINT broken_event');
    try {
      const row = { ...original[0], event_id: 'damaged' };
      const skeleton = JSON.parse(row.skeleton_json);
      change(skeleton, row);
      row.skeleton_json = JSON.stringify(skeleton);
      const bad = insert.run(...columns.map((name) => row[name])).lastInsertRowid;
      const broken = rows(db);
      assert.throws(() => kernel.readEvent(db, bad), { message: reason }, title);
      assert.deepEqual(rows(db), broken);
      assert.deepEqual(kernel.readEvent(db, seq), good);
    } finally {
      db.exec('ROLLBACK TO broken_event; RELEASE broken_event');
    }
    assert.deepEqual(rows(db), original);
    assert.deepEqual(kernel.readEvent(db, seq), good);
  }
});

test('K01 跨代手批 原八列作答升级后批 7500，依次擦除两份正文并重开仍有确证前驱', (t) => {
  const peer = { ...student, id: 'stu2' };
  const { db, reopen } = openLedger(t, (old) => {
    createHistory(old, 0);
    insertOldEvent(old, 'submit:mine', { answer: { kind: 'fill', values: ['4'] } });
    insertOldEvent(old, 'submit:peer', { answer: { kind: 'fill', values: ['5'] } });
    old.exec("INSERT INTO submission_owner VALUES('submit:mine','stu1'),('submit:peer','stu2')");
  });
  assert.deepEqual(pending(db, teacher).map((r) => r.id), ['mine', 'peer']);
  assert.equal(review(db, teacher, 'mine', [7500]), 7500);
  const mark = kernel.readEvent(db, 3);
  assert.deepEqual([mark.sourceVersion, mark.skeleton.kind, mark.skeleton.parentSeqs, mark.skeleton.bp],
    [2, 'Evaluate', [1], 7500]);
  assert.equal(result(db, student, 'mine'), 7500);
  const original = rows(db);
  const digest = permanentDigest(db);
  const checks = [];
  function verify(active, stage, erasedReview) {
    assertGateClosed(active);
    assert.equal(permanentDigest(active), digest);
    assert.deepEqual(rows(active), [
      { ...original[0], payload: null }, original[1], erasedReview ? { ...original[2], payload: null } : original[2],
    ]);
    assert.equal(result(active, peer, 'peer'), null);
    assert.throws(() => result(active, peer, 'mine'), /DENIED/);
    assert.deepEqual(pending(active, teacher).map((r) => [r.id, r.answer]), [['peer', { kind: 'fill', values: ['5'] }]]);
    // 分别留取两条读路径的结果，保证前一步失败时仍能检验双擦与真正的重新打开。
    for (const [name, read] of [
      ['readEvent', () => kernel.readEvent(active, 3)],
      ['result', () => result(active, student, 'mine')],
    ]) {
      let value;
      try { value = read(); } catch (error) { value = error.message; }
      checks.push([stage, name, value]);
    }
  }
  redact(db, 'submit:mine');
  verify(db, '擦作答', false);
  redact(db, 'review:submit:mine');
  verify(db, '擦评分', true);
  const after = reopen();
  verify(after, '重开', true);
  // 对照行只把评分标识换成他人提交，骨架仍指向序号 1。不能只凭 review:submit: 前缀准入。
  after.exec('SAVEPOINT wrong_pair');
  try {
    after.exec(`
      INSERT INTO causal_events(event_id,lock_id,event_space,actor_role,errata_epoch,grader_id,rule_version,
        concept_ids,occurred_at,recorded_at,bp,skeleton_json,payload)
      SELECT 'review:submit:peer',lock_id,event_space,actor_role,errata_epoch,grader_id,rule_version,
        concept_ids,occurred_at,recorded_at,bp,skeleton_json,payload FROM causal_events WHERE seq=3
    `);
    assert.throws(() => kernel.readEvent(after, 4), { message: /^EVENT_CONFLICT\b/ });
    assert.throws(() => result(after, peer, 'peer'), { message: /^EVENT_CONFLICT\b/ });
  } finally {
    after.exec('ROLLBACK TO wrong_pair; RELEASE wrong_pair');
  }
  assert.equal(permanentDigest(after), digest);
  assert.equal(result(after, peer, 'peer'), null);
  assertGateClosed(after);
  const erased = { ...mark, payload: null };
  assert.deepEqual(checks, [
    ['擦作答', 'readEvent', mark], ['擦作答', 'result', 7500],
    ['擦评分', 'readEvent', erased], ['擦评分', 'result', 7500],
    ['重开', 'readEvent', erased], ['重开', 'result', 7500],
  ]);
});
