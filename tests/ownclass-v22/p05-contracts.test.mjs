import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { fieldRegistry } from '@ownclass/l0';
import { openStores } from '../../packages/authority-store/v22/storage.mjs';
import * as assets from '../../packages/ownclass-l1/assets.mjs';
import {
  append, appendImported, buildSkeleton, install, linkEdge, lock, readEvent, redact, save,
} from '../../packages/ownclass-l2/kernel.mjs';
import { V22_ERASURE_POLICY } from '../../scripts/audit-v22-erasure.mjs';
import { validateErasurePolicy } from '../../scripts/v22-erasure-rules.mjs';
import {
  createHistory, governanceInput, governanceKinds, immutableColumns, insertOldEvent, kinds, oldSkeleton,
  question, sample, writeInput,
} from './fixtures/p05-contracts.mjs';

// 按 portal-routes.mjs 的自评入口写入，只有正式前驱序号随样本变化。
function selfReview() {
  return {
    kind: 'EvaluateSelf',
    spaceId: 'space1',
    slot: 0,
    errataEpoch: 0,
    graderId: 'ownclass.student-self-review',
    ruleVersion: 'v2.2.0',
    parentSeqs: [3],
    envelope: { authority: 'student', exposure: 2, ai: 0, container: 'assignment' },
  };
}

test('K01 骨架保留自评前驱、零号槽、规则版本和已披露水位', () => {
  const skel = buildSkeleton(selfReview());
  assert.equal(skel.kind, 'EvaluateSelf');
  assert.equal(skel.slot, 0);
  assert.equal(skel.errataEpoch, 0);
  assert.equal(skel.ruleVersion, 'v2.2.0');
  assert.deepEqual(skel.parentSeqs, [3]);
  assert.deepEqual(skel.envelope, {
    authority: 'student', authorityWeight: 1, exposure: 2, ai: 0, container: 'assignment',
    outputForm: 'constructed', studentFlag: null,
  });
});

for (const [title, alter, reason] of [
  ['未登记种类', (x) => { x.kind = 'NewObservation'; }, /^EVENT_KIND\b/],
  ['未登记的额外字段', (x) => { x.futureField = 1; }, /^SKELETON_PII_FORBIDDEN\b/],
  ['顶层作答原文', (x) => { x.answer = '学生原答'; }, /^SKELETON_PII_FORBIDDEN\b/],
  ['现场信封夹带作答', (x) => { x.envelope.answer = '学生原答'; }, /^SKELETON_PII_FORBIDDEN\b/],
  ['前驱列表中夹入字符串', (x) => { x.parentSeqs.push('4'); }, /^EVENT_SHAPE\b/],
  ['把前驱序号写成零', (x) => { x.parentSeqs = [0]; }, /^EVENT_SHAPE\b/],
  ['把前驱数组写成单值', (x) => { x.parentSeqs = 3; }, /^EVENT_SHAPE\b/],
  ['槽位里夹带自由对象', (x) => { x.slot = { note: '个人批注' }; }, /^(EVENT_SHAPE|SKELETON_PII_FORBIDDEN)\b/],
  ['把披露水位写成文本', (x) => { x.envelope.exposure = '2'; }, /^EVENT_SHAPE\b/],
  ['把权重写成文本', (x) => { x.envelope.authorityWeight = '9'; }, /^EVENT_SHAPE\b/],
  ['非法存疑标记', (x) => { x.envelope.studentFlag = '未登记'; }, /^EVENT_SHAPE\b/],
]) {
  test('K01 构造骨架时拒绝' + title, () => {
    const input = selfReview();
    alter(input);
    assert.throws(() => buildSkeleton(input), { message: reason }, title);
    assert.deepEqual(buildSkeleton(selfReview()).parentSeqs, [3]);
  });
}

const course = {
  type: 'course', title: '代数导读', stemMd: '第一单元',
  manifest: { items: [
    { id: 'chapter', parentId: null, order: 1 },
    { id: 'ex', entityId: 'q1', parentId: 'chapter', order: 1, weightBp: 10000, publishAtMs: 1700000000000 },
  ] },
};
const lesson = {
  type: 'lecture', title: '移项', stemMd: '第一讲',
  blocks: [{ id: 'b1', kind: 'paragraph', md: '等号两边同时减去一。' }],
};
const choice = {
  type: 'choice', stemMd: '选出偶数', options: [{ text: '三' }, { text: '四' }],
  answers: { kind: 'choice', index: 1 }, hints: ['能被二整除'], solutionMd: '教师参考',
};
const componentCases = [
  { type: 'judge', stemMd: '一加一等于二', answers: { kind: 'judge', value: true } },
  choice,
  { type: 'multi', stemMd: '选出偶数', options: ['二', '八', '一'], answers: { kind: 'multi', indexes: [0, 1] } },
  question,
  { type: 'solve', stemMd: '2x=4', answers: { kind: 'final', answer: '2' } },
  { type: 'apply', stemMd: '每份三张，共四份。', answers: { kind: 'final', answer: '12' } },
  { type: 'find-error', stemMd: '找出第二步的错误。' },
  { type: 'response', stemMd: '补充说明', answers: { kind: 'response', referenceMd: '举例', variantsMd: ['反证'] } },
  { type: 'matching', stemMd: '配对', prompts: ['甲', '乙'], options: ['丙', '丁'], answers: { kind: 'matching', pairs: [1, 0] } },
  { type: 'ordering', stemMd: '排序', items: ['二', '一'], answers: { kind: 'ordering', order: [1, 0] } },
  lesson,
  course,
];

function componentDB(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  install(db);
  save(db, 'space1', 'q1', structuredClone(question));
  return db;
}

function revision(body) {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

function componentState(db) {
  return ['entities', 'entity_components', 'entity_revisions', 'knowledge_edges', 'snapshot_locks', 'lock_concepts']
    .map((table) => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
}

test('K01 三槽保留原四列，十类题、讲义和课程各有唯一原文修订，母题更新不改历史锁', (t) => {
  const db = componentDB(t);
  assert.deepEqual(db.prepare('PRAGMA table_xinfo(entity_components)').all().map((row) => row.name),
    ['space_id', 'id', 'slot', 'body']);
  const get = (id, slot) => db.prepare("SELECT body FROM entity_components WHERE space_id='space1' AND id=? AND slot=?")
    .get(id, slot)?.body;
  for (const value of componentCases) {
    const id = value.type;
    const rev = save(db, 'space1', id, structuredClone(value));
    assert.equal(rev, revision(value));
    assert.equal(get(id, 'restricted'), JSON.stringify(value));
    assert.deepEqual(db.prepare('SELECT rev,body FROM entity_revisions WHERE id=?').all(id),
      [{ rev, body: JSON.stringify(value) }]);
    assert.doesNotMatch(get(id, 'public'), /"answers"|"manifest"|"hints"|"solutionMd"|教师参考/);
  }
  assert.deepEqual(JSON.parse(get('choice', 'public')), {
    type: 'choice', stemMd: '选出偶数', options: [{ text: '三' }, { text: '四' }],
  });
  assert.deepEqual(JSON.parse(get('lecture', 'public')), lesson);
  assert.deepEqual(JSON.parse(get('course', 'public')), { type: 'course', stemMd: '第一单元', title: '代数导读' });
  assert.equal(get('course', 'manifest'), JSON.stringify(course.manifest));
  lock(db, 'space1', 'choice', 'space1', 'lock1', [10000]);
  const first = db.prepare('SELECT * FROM snapshot_locks').get();
  assert.deepEqual([first.rev, first.restricted, first.public],
    [revision(choice), JSON.stringify(choice), get('choice', 'public')]);
  const next = { ...choice, stemMd: '新版题干' };
  assert.equal(save(db, 'space1', 'choice', next), revision(next));
  assert.equal(db.prepare('SELECT parent_rev FROM entity_revisions WHERE rev=?').get(revision(next)).parent_rev, first.rev);
  assert.deepEqual(db.prepare('SELECT * FROM snapshot_locks').get(), first);
});

for (const [title, base, alter] of [
  ['未登记类型', question, (q) => { q.type = 'customFutureType'; }],
  ['受限正文夹带未分类键', question, (q) => { q.futureField = true; }],
  ['把空数写成文本', question, (q) => { q.blankCount = '1'; }],
  ['答案内新增未知字段', choice, (q) => { q.answers.note = '不应保留'; }],
  ['答案下标写成文本', choice, (q) => { q.answers.index = '1'; }],
  ['公开选项投影时吞掉未知字段', choice, (q) => { q.options[0].future = true; }],
  ['讲义块投影时吞掉未知字段', lesson, (q) => { q.blocks[0].futureField = 4; }],
  ['把讲义块编号强转成文本', lesson, (q) => { q.blocks[0].id = 9; }],
  ['课程清单嵌入其他对象', course, (q) => { q.manifest.extra = { items: [] }; }],
  ['清单子节点包含未知字段', course, (q) => { q.manifest.items[1].unknown = true; }],
]) {
  test('K01 save 拒绝' + title + '，修订、三槽、边和锁均不变', (t) => {
    const db = componentDB(t);
    save(db, 'space1', 'subject', structuredClone(course));
    lock(db, 'space1', 'subject', 'space1', 'frozen', [10000]);
    const before = componentState(db);
    const changed = structuredClone(base);
    alter(changed);
    let rejection;
    try { save(db, 'space1', 'subject', changed); } catch (error) { rejection = error; }
    assert.equal(db.prepare("SELECT rev FROM entities WHERE id='subject'").get().rev, revision(course),
      '非法组件不应产生新修订');
    assert.deepEqual(componentState(db), before);
    assert.match(rejection?.message ?? '', /^COMPONENT_SHAPE\b/);
    assert.equal(save(db, 'space1', 'subject', structuredClone(base)), revision(base));
  });
}

test('K01 移除清单时只撤掉对应清单及其 Contains 关系，保留其他边', (t) => {
  const db = componentDB(t);
  save(db, 'space1', 'course', structuredClone(course));
  linkEdge(db, 'space1', 'course', 'q1', 'Explains');
  const edges = () => db.prepare("SELECT kind FROM knowledge_edges WHERE src='course' ORDER BY kind").pluck().all();
  assert.deepEqual(edges(), ['Contains', 'Explains']);
  save(db, 'space1', 'course', { type: 'course', title: '代数导读', stemMd: '新大纲' });
  assert.equal(db.prepare("SELECT count(*) AS n FROM entity_components WHERE id='course' AND slot='manifest'").get().n,
    0, '不得沿用已移除的清单');
  assert.deepEqual(edges(), ['Explains']);
});

test('K01 公开槽原四值插入与更新都拦截重复键和深层答案，锁定拒绝修订不符', (t) => {
  const db = componentDB(t);
  const before = componentState(db);
  for (const payload of [
    '{"type":"fill","stemMd":"安全","stemMd":"重复"}',
    '{"type":"choice","stemMd":"公开","options":[{"text":"甲","answer":true}]}',
    '{"type":"lecture","stemMd":"公开","blocks":[{"id":"p1","kind":"p","md":"[[私有]]"}]}',
  ]) {
    assert.throws(() => db.prepare("INSERT OR REPLACE INTO entity_components VALUES('space1','q1','public',?)")
      .run(payload), /PUBLIC_SLOT/);
    assert.throws(() => db.prepare("UPDATE entity_components SET body=? WHERE id='q1' AND slot='public'")
      .run(payload), /PUBLIC_SLOT/);
    assert.deepEqual(componentState(db), before);
  }
  db.prepare("UPDATE entity_components SET body=? WHERE id='q1' AND slot='restricted'").run(JSON.stringify(choice));
  assert.throws(() => lock(db, 'space1', 'q1', 'space1', 'bad', [10000]), /REVISION_MISMATCH/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM snapshot_locks').get().n, 0);
});

for (const [title, corrupt] of [
  ['受限原文含未知字段且摘要自洽', (db) => {
    const body = { ...course, futureField: '未登记' };
    const rev = revision(body);
    db.prepare("UPDATE entities SET rev=? WHERE id='course'").run(rev);
    db.prepare("UPDATE entity_revisions SET rev=?, body=? WHERE id='course'").run(rev, JSON.stringify(body));
    db.prepare("UPDATE entity_components SET body=? WHERE id='course' AND slot='restricted'").run(JSON.stringify(body));
  }],
  ['清单与受限正文不符', (db) => {
    db.exec("UPDATE entity_components SET body='{\"items\":[]}' WHERE id='course' AND slot='manifest'");
  }],
  ['缺少必需的公开槽', (db) => {
    db.exec("DELETE FROM entity_components WHERE id='course' AND slot='public'");
  }],
]) {
  test('K01 lock 拒绝' + title + '且不写锁或跨空间修订', (t) => {
    const db = componentDB(t);
    save(db, 'space1', 'course', structuredClone(course));
    db.exec('SAVEPOINT damage');
    try {
      corrupt(db);
      const before = componentState(db);
      let rejection;
      try { lock(db, 'space1', 'course', 'space2', 'lock2', [10000]); } catch (error) { rejection = error; }
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM snapshot_locks').get().n, 0, '损坏组件被写入新锁');
      assert.deepEqual(componentState(db), before);
      assert.match(rejection?.message ?? '', /^COMPONENT_SHAPE\b/);
    } finally {
      db.exec('ROLLBACK TO damage; RELEASE damage');
    }
    lock(db, 'space1', 'course', 'space2', 'lock2', [10000]);
    assert.equal(db.prepare("SELECT rev FROM snapshot_locks WHERE lock_id='lock2'").get().rev, revision(course));
  });
}

function historicDB(t, version) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  createHistory(db, version);
  const original = db.prepare('SELECT * FROM entity_components ORDER BY slot').all();
  const oldLock = db.prepare('SELECT * FROM snapshot_locks').get();
  install(db);
  install(db);
  assert.deepEqual(db.prepare('SELECT * FROM entity_components ORDER BY slot').all(), original);
  assert.deepEqual(db.prepare('SELECT * FROM snapshot_locks').get(), oldLock);
  return db;
}

test('K01 24ffa5c1 原公开 JSON 没有 blankCount，原内容仍能再次锁定且不覆写旧锁', (t) => {
  const db = historicDB(t, 0);
  const first = db.prepare("SELECT * FROM snapshot_locks WHERE lock_id='lock1'").get();
  assert.equal(first.public, '{"type":"fill","stemMd":"2+2=?"}');
  lock(db, 'space1', 'q1', 'space1', 'copy', [10000]);
  assert.deepEqual(db.prepare("SELECT * FROM snapshot_locks WHERE lock_id='copy'").get(), { ...first, lock_id: 'copy' });
  assert.deepEqual(db.prepare("SELECT * FROM snapshot_locks WHERE lock_id='lock1'").get(), first);
});

test('K01 24ffa5c1 原双槽写第三槽整单回滚，原双槽仍可更新', (t) => {
  const db = historicDB(t, 0);
  const before = componentState(db);
  let rejection;
  try { save(db, 'space1', 'q1', structuredClone(course)); } catch (error) { rejection = error; }
  assert.deepEqual(componentState(db), before);
  assert.match(rejection?.message ?? '', /^COMPONENT_SLOT\b/);
  assert.equal(save(db, 'space1', 'q1', structuredClone(choice)), revision(choice));
  assert.deepEqual(db.prepare('SELECT slot FROM entity_components ORDER BY slot').pluck().all(), ['public', 'restricted']);
});

test('K01 95461de0 原三槽保存清单，正文原字节与清单一致', (t) => {
  const db = historicDB(t, 1);
  assert.equal(save(db, 'space1', 'course', structuredClone(course)), revision(course));
  const records = db.prepare("SELECT slot,body FROM entity_components WHERE id='course' ORDER BY slot").all();
  assert.deepEqual(records.map((r) => r.slot), ['manifest', 'public', 'restricted']);
  assert.equal(records[0].body, JSON.stringify(course.manifest));
  assert.equal(records[2].body, JSON.stringify(course));
});

function checkFrozen(value, path, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.ok(Object.isFrozen(value), path);
  for (const [key, member] of Object.entries(value)) checkFrozen(member, path + '.' + key, seen);
}

function checkDescriptor(desc, label) {
  assert.ok(desc && typeof desc === 'object' && !Array.isArray(desc), label);
  assert.ok(Object.keys(desc).length > 0, label + ' 缺实际声明');
}

function expectFields(descriptor, keys) {
  const found = new Set();
  const seen = new Set();
  function visit(node) {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    for (const key of Object.keys(node.properties ?? {})) found.add(key);
    for (const child of Object.values(node)) visit(child);
  }
  visit(descriptor);
  for (const key of keys) assert.ok(found.has(key), '字段声明缺少 ' + key);
}

test('K01 L0 逐代公开非空字段树，物理两域、事件和组件均深冻结', () => {
  assert.equal(fieldRegistry.version, 2);
  assert.deepEqual(fieldRegistry.immutable, immutableColumns);
  assert.deepEqual(fieldRegistry.redactable, ['payload']);
  assert.deepEqual(Object.keys(fieldRegistry.events).sort(), [...kinds, ...governanceKinds].sort());
  for (const kind of kinds) {
    const { versions } = fieldRegistry.events[kind];
    assert.deepEqual(Object.keys(versions).sort(), kind === 'Event' ? ['0', '1', '2'] : ['1', '2']);
    for (const [v, fields] of Object.entries(versions)) {
      checkDescriptor(fields.immutable, kind + v + ' 不可变域');
      checkDescriptor(fields.redactable, kind + v + ' 可擦域');
    }
  }
  assert.deepEqual(Object.keys(fieldRegistry.components).sort(), ['manifest', 'public', 'restricted']);
  for (const [slot, { versions }] of Object.entries(fieldRegistry.components)) {
    assert.deepEqual(Object.keys(versions).sort(), ['0', '2']);
    for (const [v, fields] of Object.entries(versions)) checkDescriptor(fields.body, slot + v);
  }
  const attempt = fieldRegistry.events.Attempt.versions[2];
  expectFields(attempt.immutable, ['kind', 'parentSeqs', 'envelope', 'authorityWeight', 'studentFlag', 'slot']);
  expectFields(attempt.redactable, ['answer', 'snapshot', 'round', 'entries', 'slotId', 'ref', 'artifactId', 'contentHash']);
  expectFields(fieldRegistry.events.Consume.versions[2].redactable, ['lectureId', 'viewId', 'trailId', 'checkpointDigest']);
  expectFields(fieldRegistry.components.public.versions[2].body, ['stemMd', 'options', 'text', 'blocks', 'md']);
  expectFields(fieldRegistry.components.restricted.versions[2].body, ['answers', 'solutionMd', 'matchingOptions']);
  expectFields(fieldRegistry.components.manifest.versions[2].body, ['items', 'id', 'entityId', 'parentId', 'weightBp']);
  checkFrozen(fieldRegistry, 'fieldRegistry');
});

for (const kind of governanceKinds) {
  test('K01 ' + kind + ' 只登记第 2 版，空账本也能查出漏登的擦除规则', () => {
    const { versions } = fieldRegistry.events[kind];
    assert.deepEqual(Object.keys(versions), ['2']);
    expectFields(versions[2].immutable, ['revision', 'slot', 'errataEpoch', 'parentSeqs', 'authorityWeight']);
    expectFields(versions[2].redactable, ['type', 'i', 'epoch', 'envelope']);
    if (kind === 'Govern.Errata') expectFields(versions[2].redactable, ['revision']);
    assert.deepEqual(validateErasurePolicy(V22_ERASURE_POLICY), []);
    const policy = structuredClone(V22_ERASURE_POLICY);
    delete policy.events[kind];
    assert.deepEqual(validateErasurePolicy(policy), [{ code: 'UNREGISTERED_ERASURE_EVENT', target: kind }]);
  });

  test('K01 ' + kind + ' 不得冒充旧版事件，也不能换成学生、零纪元或错误前驱数', t => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    createHistory(db, 1);
    const { skeleton, payload } = governanceInput(kind === 'Govern.Errata'
      ? { version: { versionId: 'unused', errataEpoch: 2, revision: 'a'.repeat(64) } } : { parent: 1 });
    assert.deepEqual(buildSkeleton(skeleton), skeleton);
    for (const fields of [
      { envelope: { ...skeleton.envelope, authority: 'student', authorityWeight: 1 } },
      { slot: null }, { errataEpoch: 0 }, { parentSeqs: kind === 'Govern.Errata' ? [1] : [] },
    ]) assert.throws(() => buildSkeleton({ ...skeleton, ...fields }), { message: 'EVENT_SHAPE' });
    const seq = insertOldEvent(db, 'fake-old', payload, {
      actorRole: 'teacher', spaceId: 'space1', skeleton: oldSkeleton({ ...skeleton, schemaVersion: 1 }),
    });
    install(db);
    assert.throws(() => readEvent(db, seq), { message: 'SCHEMA_VERSION' });
  });
}

test('K01 撤回和勘误原生写入后可擦除，重启仍能核对原裁决和新修订的来源', t => {
  const root = mkdtempSync(join(tmpdir(), 'oc-p05-govern-'));
  let stores;
  t.after(() => {
    try { stores?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  stores = openStores(root);
  const db = stores.workspace;
  install(db);
  const revision = save(db, 'space1', 'q1', question);
  lock(db, 'space1', 'q1', 'space1', 'lock1', [10000]);
  const attempt = append(db, writeInput(buildSkeleton, 'Attempt', sample('Attempt')));
  const parent = append(db, writeInput(buildSkeleton, 'Evaluate', sample('Evaluate', attempt)));
  const version = assets.appendLockedRevision(db, {
    spaceId: 'space1', lockId: 'lock1', slot: 0, entityId: 'q1', previousVersionId: null,
    descriptor: { ...question, stemMd: '请计算 2+2。' },
  });
  const inputs = [governanceInput({ parent }), governanceInput({ version })];
  const rows = db => db.prepare('SELECT * FROM causal_events ORDER BY seq').all();
  for (const input of inputs) {
    const before = rows(db);
    assert.throws(() => appendImported(db, input), { message: 'SCHEMA_VERSION' });
    const payload = JSON.parse(input.payload);
    const wrong = body => ({ ...input, payload: JSON.stringify({ ...payload, body }) });
    assert.throws(() => append(db, wrong({ ...payload.body, i: 1 })), { message: 'EVENT_CONFLICT' });
    assert.throws(() => append(db, wrong({ ...payload.body, answer: '私有作答' })), { message: 'EVENT_SHAPE' });
    assert.deepEqual(rows(db), before);
    const seq = append(db, input);
    const event = readEvent(db, seq);
    assert.equal(event.sourceVersion, 2);
    assert.deepEqual(event.payload, payload);
    assert.deepEqual(JSON.parse(rows(db).at(-1).skeleton_json), { ...input.skeleton, revision });
  }
  const before = rows(db);
  for (const { eventId } of inputs) redact(db, eventId);
  stores.close();
  stores = openStores(root);
  install(stores.workspace);
  assert.deepEqual(rows(stores.workspace), before.map(row => row.seq > parent ? { ...row, payload: null } : row));
  for (const row of before.slice(-2)) {
    const event = readEvent(stores.workspace, row.seq);
    assert.equal(event.payload, null);
    assert.deepEqual(event.skeleton.parentSeqs, row.seq === parent + 1 ? [parent] : []);
    assert.equal(event.skeleton.eventId, row.event_id);
  }
});

test('K01 骨架只允许新写版本 2，原型链键不可充作事件种类', () => {
  assert.equal(buildSkeleton().schemaVersion, 2);
  assert.deepEqual(buildSkeleton({ ...selfReview(), schemaVersion: 2 }), buildSkeleton(selfReview()));
  for (const schemaVersion of [0, 1, '2', 3, null]) {
    assert.throws(() => buildSkeleton({ ...selfReview(), schemaVersion }), { message: /^SCHEMA_VERSION\b/ });
  }
  for (const kind of ['constructor', '__proto__', 'toString']) {
    assert.throws(() => buildSkeleton({ kind }), { message: /^EVENT_KIND\b/ });
  }
});

function expectComponent(db, id, slot, sourceVersion, entity, body) {
  const expected = { sourceVersion, schemaVersion: 2, slot, revision: revision(entity), body };
  const first = assets.readComponent(db, 'space1', id, slot);
  assert.deepEqual(first, expected);
  assert.deepEqual(assets.readComponent(db, 'space1', id, slot), expected);
}

test('K01 readComponent 核三槽原文、版本和同一修订，只有未命中及可选缺槽才返回空', (t) => {
  const db = componentDB(t);
  const updated = { ...choice, version: 17 };
  save(db, 'space1', 'course', structuredClone(course));
  save(db, 'space1', 'updated', structuredClone(updated));
  const before = componentState(db);
  assert.deepEqual(db.prepare('SELECT DISTINCT component_schema_version FROM entities').pluck().all(), [2]);
  expectComponent(db, 'course', 'public', 2, course, { type: 'course', stemMd: '第一单元', title: '代数导读' });
  expectComponent(db, 'course', 'restricted', 2, course, course);
  expectComponent(db, 'course', 'manifest', 2, course, course.manifest);
  expectComponent(db, 'updated', 'restricted', 2, updated, updated);
  assert.equal(assets.readComponent(db, 'other', 'updated', 'public'), null);
  assert.equal(assets.readComponent(db, 'space1', 'updated', 'manifest'), null);
  assert.throws(() => assets.readComponent(db, 'space1', 'course', 'constructor'), { message: /^COMPONENT_SLOT\b/ });
  assert.equal(assets.readLockSource(db, 'space1', 'course').restricted, JSON.stringify(course));
  assert.deepEqual(componentState(db), before);
});

for (const era of [0, 1]) {
  test('K01 旧' + (era === 0 ? '双' : '三') + '槽经安装和新修订仍能区分来源，不改锁定原文', (t) => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    const { pub } = createHistory(db, era);
    if (era === 1) {
      const rev = revision(course);
      db.prepare("INSERT INTO entities(space_id,id,rev) VALUES('space1','course',?)").run(rev);
      db.prepare("INSERT INTO entity_revisions(space_id,id,rev,body) VALUES('space1','course',?,?)")
        .run(rev, JSON.stringify(course));
      db.prepare("INSERT INTO entity_components VALUES('space1','course','restricted',?)," +
        "('space1','course','public',?),('space1','course','manifest',?)")
        .run(JSON.stringify(course), JSON.stringify({ type: 'course', stemMd: '第一单元', title: '代数导读' }),
          JSON.stringify(course.manifest));
    }
    const rows = db.prepare('SELECT * FROM entity_components ORDER BY rowid').all();
    const original = db.prepare('SELECT * FROM snapshot_locks').get();
    install(db);
    install(db);
    assert.deepEqual(db.prepare('SELECT DISTINCT component_schema_version FROM entities').pluck().all(), [0]);
    expectComponent(db, 'q1', 'public', 0, question, pub);
    expectComponent(db, 'q1', 'restricted', 0, question, question);
    if (era === 1) expectComponent(db, 'course', 'manifest', 0, course, course.manifest);
    assert.deepEqual(db.prepare('SELECT * FROM entity_components ORDER BY rowid').all(), rows);
    save(db, 'space1', 'q1', structuredClone(choice));
    install(db);
    expectComponent(db, 'q1', 'restricted', 2, choice, choice);
    db.exec('SAVEPOINT backdate');
    try {
      let rejected;
      try { db.exec("UPDATE entities SET component_schema_version=0 WHERE id='q1'"); }
      catch (error) { rejected = error; }
      if (rejected) assert.match(rejected.message, /SCHEMA_VERSION|CHECK constraint/);
      else assert.throws(() => assets.readComponent(db, 'space1', 'q1', 'restricted'), { message: /^SCHEMA_VERSION\b/ });
    } finally {
      db.exec('ROLLBACK TO backdate; RELEASE backdate');
    }
    expectComponent(db, 'q1', 'restricted', 2, choice, choice);
    assert.deepEqual(db.prepare('SELECT * FROM snapshot_locks').get(), original);
    assert.equal(db.prepare("SELECT body FROM entity_revisions WHERE id='q1' AND rev=?").get(revision(question)).body,
      JSON.stringify(question));
  });
}

test('K01 组件损坏时拒绝读取与降级，逐项回滚后可还原', (t) => {
  const db = componentDB(t);
  save(db, 'space1', 'course', structuredClone(course));
  const before = componentState(db);
  for (const [slot, change, error] of [
    ['public', "DELETE FROM entity_components WHERE id='course' AND slot='public'", /^COMPONENT_SHAPE\b/],
    ['restricted', "DELETE FROM entity_components WHERE id='course' AND slot='restricted'", /^COMPONENT_SHAPE\b/],
    ['manifest', "UPDATE entity_components SET body='{\"items\":[]}' WHERE slot='manifest'", /^COMPONENT_SHAPE\b/],
    ['manifest', "UPDATE entity_components SET body='{' WHERE slot='manifest'", /^COMPONENT_SHAPE\b/],
    ['restricted', "UPDATE entities SET rev='invalid' WHERE id='course'", /^REVISION_MISMATCH\b/],
  ]) {
    db.exec('SAVEPOINT broken');
    try {
      db.exec(change);
      const changed = componentState(db);
      assert.throws(() => assets.readComponent(db, 'space1', 'course', slot), { message: error });
      assert.deepEqual(componentState(db), changed);
    } finally {
      db.exec('ROLLBACK TO broken; RELEASE broken');
    }
    assert.deepEqual(componentState(db), before);
    expectComponent(db, 'course', 'restricted', 2, course, course);
  }
  for (const value of [0, 1, 3, null]) {
    db.exec('SAVEPOINT downgrade');
    try {
      let blocked;
      try { db.prepare("UPDATE entities SET component_schema_version=? WHERE id='course'").run(value); }
      catch (error) { blocked = error; }
      if (blocked) assert.match(blocked.message, /SCHEMA_VERSION|CHECK constraint|NOT NULL/);
      else assert.throws(() => assets.readComponent(db, 'space1', 'course', 'restricted'), { message: /^SCHEMA_VERSION\b/ });
    } finally {
      db.exec('ROLLBACK TO downgrade; RELEASE downgrade');
    }
    assert.deepEqual(componentState(db), before);
  }
});

// G8 教师出题原稿和迁入样本 m_voice_1。公开投影不能带出子题、判分参数或私有文件引用。
const g8Practice = {
  type: 'practice', title: '测验', stemMd: '题干',
  questions: [
    { kind: 'choice', stemMd: 'Q1', answer: 'B' },
    { kind: 'numeric', stemMd: 'Q2', answer: 5, tolerance: 0 },
  ],
};
const g8Media = {
  kind: 'voice', sha256: '373614f7670c65f855d9aa9c7842262994565f8916724fa9c6ff4a534c57aed8', format: 'mp4',
};
const g8Memo = {
  type: 'memo', title: '随手记 m_voice_1', stemMd: '语音随手记笔记', tags: ['复习'],
  memoMeta: { tags: ['复习'], memoMedia: { ...g8Media, durationMs: 4200 } },
  memoArtifactKeys: ['6bc5f3752eae527e971ebbd430f30a8421719b6120c9ed76d7934f75a5e51ed9'],
  anchoredRunId: 'run_103', anchoredNodeId: 'an_a0c94c349b9349df8cf528840bf968733ac7577fce5054bb429b05165e156a35',
};

for (const [label, original, mutations] of [
  ['字母单选与零容差数值题', g8Practice, [
    (q) => { q.questions = q.questions[0]; },
    (q) => { q.questions[0].answer = ['B']; },
    (q) => { q.questions[0].extra = true; },
    (q) => { q.questions[0].kind = 'unknown'; },
    (q) => { q.questions[1].answer = false; },
    (q) => { q.questions[1].tolerance = '0'; },
  ]],
  // teacher-admin-routes.mjs 的简写判分还接受选项索引、多选、判断和非零容差。
  ['索引单选、多选、判断与小数容差', { ...g8Practice, questions: [
    { kind: 'choice', stemMd: 'Q1', answer: 0 },
    { kind: 'multi', stemMd: 'Q2', answer: ['A', 'C'] },
    { kind: 'judge', stemMd: 'Q3', answer: false },
    { kind: 'numeric', stemMd: 'Q4', answer: -1.5, tolerance: 0.125 },
  ] }, [
    (q) => { q.questions[0].answer = { index: 0 }; },
    (q) => { q.questions[1].answer = 'A'; },
    (q) => { q.questions[1].answer.push(false); },
    (q) => { q.questions[2].answer = 'false'; },
    (q) => { q.questions[3].answer = [5]; },
  ]],
  ['旧语音毫秒元数据', g8Memo, [
    (q) => { q.memoMeta.memoMedia.durationMs = '4200'; },
    (q) => { q.memoMeta.memoMedia.sha256 = 'invalid'; },
    (q) => { q.memoMeta.memoMedia.extra = true; },
    (q) => { q.memoMeta.memoMedia.durationSec = 4; },
    (q) => { q.memoMeta.extra = true; },
  ]],
  ['语音字节数和秒数', {
    ...g8Memo, memoMeta: { tags: ['复习'], memoMedia: { ...g8Media, bytes: 32, durationSec: 4 } },
  }, [
    (q) => { q.memoMeta.memoMedia.bytes = '32'; },
    (q) => { q.memoMeta.memoMedia.durationMs = 4200; },
  ]],
]) {
  const { type, stemMd, title } = original;
  const pub = { type, stemMd, title };
  const rev = revision(original);
  const raw = JSON.stringify(original);
  const visible = JSON.stringify(pub);
  const id = 'g8';
  function verify(db, version) {
    expectComponent(db, id, 'public', version, original, pub);
    expectComponent(db, id, 'restricted', version, original, original);
    assert.deepEqual(assets.readLockSource(db, 'space1', id), { revision: rev, public: visible, restricted: raw });
    assert.deepEqual(db.prepare('SELECT rev,body FROM entity_revisions WHERE id=?').all(id), [{ rev, body: raw }]);
  }

  test('K01 G8 ' + label + ' 旧库读回保持原文和版本，重存后只升级来源版本', (t) => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    createHistory(db, 1);
    db.prepare("INSERT INTO entities(space_id,id,rev) VALUES('space1',?,?)").run(id, rev);
    db.prepare("INSERT INTO entity_revisions(space_id,id,rev,body) VALUES('space1',?,?,?)").run(id, rev, raw);
    db.prepare("INSERT INTO entity_components VALUES('space1',?,'public',?),('space1',?,'restricted',?)")
      .run(id, visible, id, raw);
    install(db);
    verify(db, 0);
    assert.equal(save(db, 'space1', id, structuredClone(original)), rev);
    verify(db, 2);
  });

  test('K01 G8 ' + label + ' 非法原稿整单回滚，修复可写，损坏后拒读且不污染公开槽', (t) => {
    const db = componentDB(t);
    const invalid = mutations.map((alter) => {
      const copy = structuredClone(original);
      alter(copy);
      return copy;
    });
    const before = componentState(db);
    for (const bad of invalid) {
      assert.throws(() => assets.transaction(db, () => {
        save(db, 'space1', 'concept', lesson);
        save(db, 'space1', id, bad);
      }), { message: 'COMPONENT_SHAPE' });
      assert.deepEqual(componentState(db), before);
    }
    assert.equal(save(db, 'space1', id, structuredClone(original)), rev);
    verify(db, 2);
    if (type === 'practice') {
      const weights = original.questions.map(() => 10000 / original.questions.length);
      lock(db, 'space1', id, 'space1', 'paper', weights);
      assert.deepEqual(db.prepare("SELECT rev,public,restricted FROM snapshot_locks WHERE lock_id='paper'").get(),
        { rev, public: visible, restricted: raw });
    }
    const saved = componentState(db);
    for (const bad of invalid) {
      assert.throws(() => assets.transaction(db, () => {
        const digest = revision(bad);
        db.prepare('UPDATE entities SET rev=? WHERE id=?').run(digest, id);
        db.prepare('UPDATE entity_revisions SET rev=?,body=? WHERE id=?').run(digest, JSON.stringify(bad), id);
        db.prepare("UPDATE entity_components SET body=? WHERE id=? AND slot='restricted'").run(JSON.stringify(bad), id);
        assets.readComponent(db, 'space1', id, 'public');
      }), { message: 'COMPONENT_SHAPE' });
      assert.deepEqual(componentState(db), saved);
      verify(db, 2);
    }
  });
}
