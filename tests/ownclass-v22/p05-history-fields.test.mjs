import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import Database from 'better-sqlite3';
import { assertComponent, readComponent, save } from '../../packages/ownclass-l1/assets.mjs';
import { appendImported, buildSkeleton, install, readEvent } from '../../packages/ownclass-l2/kernel.mjs';
import { createHistory, insertOldEvent, oldSkeleton, question } from './fixtures/p05-contracts.mjs';

const prompt = { type: 'response', stemMd: '请说明你的依据。' };
const rubric = { items: [{ id: 'step', title: '列出过程' }], levels: 4 };
const weighted = { items: [{ ...rubric.items[0], weightBp: 10000 }], levels: 4 };
const additions = {
  materials: { materials: [{ id: 'source', contentMd: '示例', sourceMd: '材料原文' }] },
  groups: { groups: [{ id: 'group', introMd: '第一组', sourceMd: '分组原文' }] },
  weightBp: { rubric: weighted },
};

function insertResponse(db, id, fields) {
  const raw = JSON.stringify({ ...prompt, ...fields });
  const rev = createHash('sha256').update(raw).digest('hex');
  db.prepare("INSERT INTO entities(space_id,id,rev) VALUES('space1',?,?)").run(id, rev);
  db.prepare("INSERT INTO entity_revisions(space_id,id,rev,body) VALUES('space1',?,?,?)").run(id, rev, raw);
  db.prepare("INSERT INTO entity_components VALUES('space1',?,'public',?),('space1',?,'restricted',?)")
    .run(id, JSON.stringify(prompt), id, raw);
}

for (const layout of [0, 1]) {
  for (const after of [false, true]) {
    test('P05 旧' + (layout ? '三' : '双') + '槽安装' + (after ? '后' : '前') + '只认来源版本 0 的题面与细则', async t => {
      const db = new Database(':memory:');
      t.after(() => db.close());
      const { pub } = createHistory(db, layout);
      insertResponse(db, 'original', { rubric });
      for (const [name, fields] of Object.entries(additions)) insertResponse(db, name, fields);
      if (after) install(db);
      const read = id => readComponent(db, 'space1', id, 'restricted');
      assert.deepEqual(readComponent(db, 'space1', 'q1', 'public').body, pub);
      assert.deepEqual(read('q1').body, question);
      const original = read('original');
      assert.equal(original.sourceVersion, 0);
      assert.deepEqual(original.body, { ...prompt, rubric });
      for (const name of Object.keys(additions)) {
        await t.test(name, () => {
          assert.throws(() => read(name), { message: 'COMPONENT_SHAPE' });
          assert.deepEqual(read('original'), original);
        });
      }
    });
  }
}

test('P05 来源版本 2 可保存和读回正式题目的材料、分组和细则基点', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  install(db);
  const body = { ...prompt, ...additions.materials, ...additions.groups, rubric: weighted };
  const rev = save(db, 'space1', 'new', body);
  const row = readComponent(db, 'space1', 'new', 'restricted');
  assert.equal(row.sourceVersion, 2);
  assert.equal(row.revision, rev);
  assert.deepEqual(row.body, body);
});

for (const body of [
  { ...prompt, wordMin: 30, wordMax: 200 },
  { type: 'ordering', stemMd: '排序', orderingItems: [{ id: 'first', text: '起点' }] },
]) {
  test('P05 公开 ' + body.type + ' 的新增字段仅限来源版本 2', () => {
    assert.deepEqual(assertComponent('public', body, 2), body);
    assert.throws(() => assertComponent('public', body, 0), { message: 'COMPONENT_SHAPE' });
    const original = { type: body.type, stemMd: body.stemMd };
    assert.deepEqual(assertComponent('public', original, 0), original);
  });
}

const at = '2026-02-02T22:00:01.000Z';
const envelope = {
  authority: 'student', authorityWeight: 1, exposure: 1, ai: 1, container: 'ai_companion',
  outputForm: 'constructed', studentFlag: null,
};

// 与原迁入样本同形。任务和分享上下文各自持有独立快照。
function formalTask() {
  const task = {
    id: '44444444-4444-4444-8444-444444444444', attemptId: '22222222-2222-4222-8222-222222222222',
    questionId: 'q-formal', questionRevisionId: 'revision-formal', channel: 'inapp', status: 'created',
    modeAtSend: 'open_study', question: '请说明依据', beforeSubmit: true, contextVersion: 'context-formal',
    snapshotAt: at, hasReply: false, replyDeliveredAt: null, errorText: null, retryCount: 0,
    archivedAt: null, allowedActions: [], materials: [], createdAt: at, updatedAt: at,
  };
  const contextSnapshot = {
    questionRevisionId: task.questionRevisionId, questionId: task.questionId, questionType: 'fill',
    stemMd: '三加四是多少', knowledgePoints: ['加法'], difficulty: 1, studentAnswerText: '六',
    referenceAnswerMd: '七', solutionMd: '三加四为七', missingNote: null, promptSnapshotMd: '先给提示',
    capturedAt: at, rubric: structuredClone(rubric),
  };
  return {
    kind: 'formal_ai_task', schemaVersion: 1, mutationId: 'mutation-w', task, contextSnapshot, messages: [], facts: [],
    shareTickets: [{
      tokenHash: 'a'.repeat(64), expiresAt: at, studentQuestion: task.question, questionLabel: '第一题',
      context: structuredClone(contextSnapshot),
    }],
  };
}

function historicalAid(db, id, payload, outputForm = 'constructed') {
  const skeleton = oldSkeleton({ kind: 'ObserveAid', spaceId: 'space1', envelope: { ...envelope, outputForm } });
  return insertOldEvent(db, 'mig_comp:space1:' + id + ':ai_task_' + payload.task.id, payload, {
    actorRole: 'student', spaceId: 'space1', recordedAt: 1700000000000, skeleton,
  });
}

const contexts = [
  ['任务快照', p => p.contextSnapshot],
  ['分享快照', p => p.shareTickets[0].context],
];

for (const [name, context] of contexts) {
  test('P05 旧版伴学' + name + '不能借用题目细则的 weightBp', t => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    createHistory(db, 1);
    const good = historicalAid(db, 'student1', formalTask());
    const changed = formalTask();
    context(changed).rubric.items[0].weightBp = 10000;
    const bad = historicalAid(db, 'student2', changed);
    const before = readEvent(db, good);
    assert.equal(before.sourceVersion, 1);
    assert.deepEqual(before.payload, formalTask());
    install(db);
    assert.throws(() => readEvent(db, bad), { message: 'EVENT_SHAPE' });
    assert.deepEqual(readEvent(db, good), before);
  });

  test('P05 版本 2 伴学' + name + '拒收 weightBp，恢复原文后同键可迁入', t => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    createHistory(db, 1);
    install(db);
    const original = formalTask();
    const changed = structuredClone(original);
    context(changed).rubric.items[0].weightBp = 10000;
    const transcriptId = 'ai_task_' + original.task.id;
    const source = { namespaceId: 'space1', learnerOpaqueId: 'student1', transcriptId };
    const key = ['ownclass.cognitive.db', 'chat_session_transcripts', 'space1', 'student1', transcriptId];
    const eventId = 'mig_comp:' + createHash('sha256').update(JSON.stringify(key)).digest('hex');
    const put = payload => appendImported(db, {
      eventId, lockId: 'lock1', spaceId: 'space1', actorRole: 'student', conceptIds: [],
      occurred: 1700000000000, bp: null, payload: JSON.stringify(payload),
      skeleton: buildSkeleton({ kind: 'ObserveAid', spaceId: 'space1', envelope }),
    }, source);
    db.exec('SAVEPOINT valid_input');
    const control = readEvent(db, put(original));
    assert.equal(control.sourceVersion, 2);
    assert.deepEqual(control.payload, formalTask());
    db.exec('ROLLBACK TO valid_input; RELEASE valid_input');
    assert.throws(() => put(changed), { message: 'EVENT_SHAPE' });
    assert.equal(db.prepare('SELECT count(*) n FROM causal_events').get().n, 0);
    const restored = readEvent(db, put(original));
    assert.equal(restored.sourceVersion, 2);
    assert.deepEqual(restored.payload, formalTask());
  });
}

test('P05 旧事件仅保留原构造形态，新增形态和未知值均拒读', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  createHistory(db, 1);
  const good = historicalAid(db, 'student1', formalTask());
  const bad = ['recognition', 'cued', 'other'].map(form => historicalAid(db, form, formalTask(), form));
  const original = readEvent(db, good);
  assert.deepEqual(original.skeleton.envelope, envelope);
  install(db);
  for (const seq of bad) {
    assert.throws(() => readEvent(db, seq), { message: 'EVENT_SHAPE' });
    assert.deepEqual(readEvent(db, good), original);
  }
});
