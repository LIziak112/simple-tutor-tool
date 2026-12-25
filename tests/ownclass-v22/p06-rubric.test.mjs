import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSlots, lock, save } from '../../packages/ownclass-l1/assets.mjs';
import { rubricDraft } from './fixtures/p06-corpus.mjs';
import { checkPublic, openPaper } from './fixtures/p06-storage.mjs';

function proof(weights, ids = ['r1', 'r2']) {
  const [{ restricted }] = compileSlots(rubricDraft);
  for (const [index, item] of restricted.rubric.items.entries()) {
    item.id = ids[index];
    if (weights[index] !== undefined) item.weightBp = weights[index];
  }
  return restricted;
}

function readRubric(reader) {
  const row = reader.prepare("SELECT body FROM entity_components WHERE id='proof' AND space_id='author' AND slot='restricted'").get();
  return JSON.parse(row.body).rubric.items.map(item => [item.id, item.weightBp]);
}

function verifyCorrected({ db, reader, stores }, weights = [6000, 4000]) {
  save(db, 'author', 'proof', proof(weights));
  lock(db, 'author', 'proof', 'class', 'exam', [10000], stores);
  const row = reader.prepare("SELECT public,restricted,weights FROM snapshot_locks WHERE lock_id='exam'").get();
  assert.deepEqual(JSON.parse(row.weights), [10000]);
  assert.deepEqual(JSON.parse(row.restricted).rubric.items.map(item => [item.id, item.weightBp]), [
    ['r1', weights[0]], ['r2', weights[1]],
  ]);
  assert.equal(reader.prepare("SELECT count(*) AS n FROM snapshot_locks WHERE lock_id='exam'").get().n, 1);
  checkPublic(row.public);
  assert.doesNotMatch(row.public, /准确描述位置关系|给出论证过程|weightBp/);
}

test('P06 每一项可占 1 基点，合计 10000 的题内细则不受本题卷面权重影响', t => {
  verifyCorrected(openPaper(t), [1, 9999]);
});

for (const [name, weights, ids] of [
  ['缺少第二项权重', [6000]],
  ['分项合计 9999', [6000, 3999]],
  ['分项合计 10001', [6000, 4001]],
  ['合计正确但分项标识重复', [6000, 4000], ['r1', 'r1']],
]) {
  test('P06 题内' + name + '不得正式锁定，纠正后同号仅有一份锁', t => {
    const env = openPaper(t);
    const { db, reader, stores } = env;
    const input = proof(weights, ids);
    save(db, 'author', 'proof', input, { lifecycle: 'incubating' });
    assert.deepEqual(readRubric(reader), [['r1', 6000], [ids?.[1] ?? 'r2', weights[1]]]);
    assert.throws(() => lock(db, 'author', 'proof', 'class', 'exam', [10000], stores), /RUBRIC|DUPLICATE_SLOT/);
    assert.equal(reader.prepare('SELECT count(*) AS n FROM snapshot_locks').get().n, 0);
    assert.equal(reader.prepare('SELECT count(*) AS n FROM lock_concepts').get().n, 0);
    assert.equal(reader.prepare("SELECT count(*) AS n FROM entity_revisions WHERE space_id='class'").get().n, 0);
    verifyCorrected(env);
  });
}

test('P06 分项不接受零、负数、小数、字符串和超过 10000 的权重，拒写不损坏原稿', t => {
  const env = openPaper(t);
  const { db, reader } = env;
  save(db, 'author', 'proof', proof([6000, 4000]));
  const revisions = () => reader.prepare("SELECT rev,body FROM entity_revisions WHERE space_id='author' AND id='proof'").all();
  const before = revisions();
  assert.equal(before.length, 1);
  for (const weights of [[0, 10000], [-1, 10001], [6000.5, 3999.5], ['6000', 4000], [10001, 1]]) {
    assert.throws(() => save(db, 'author', 'proof', proof(weights)), /COMPONENT_SHAPE|RUBRIC_WEIGHTS/);
    assert.deepEqual(revisions(), before);
    assert.deepEqual(readRubric(reader), [['r1', 6000], ['r2', 4000]]);
  }
  verifyCorrected(env);
});

test('P06 不能通过把缺权重题挂进满分父清单绕过锁卷校验', t => {
  const { db, reader, stores } = openPaper(t);
  save(db, 'author', 'proof', proof([]));
  save(db, 'author', 'paper', {
    type: 'lecture', stemMd: '课堂证明题',
    manifest: { items: [{ id: 'geometry', entityId: 'proof', order: 0, weightBp: 10000 }] },
  });
  assert.throws(() => lock(db, 'author', 'paper', 'class', 'exam', [10000], stores), /RUBRIC/);
  assert.equal(reader.prepare('SELECT count(*) AS n FROM snapshot_locks').get().n, 0);
  assert.equal(reader.prepare("SELECT count(*) AS n FROM entity_revisions WHERE space_id='class'").get().n, 0);
  save(db, 'author', 'proof', proof([6000, 4000]));
  lock(db, 'author', 'paper', 'class', 'exam', [10000], stores);
  const rows = reader.prepare("SELECT body FROM entity_revisions WHERE space_id='class' AND id='proof'").all();
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].body).rubric.items.map(item => item.weightBp), [6000, 4000]);
});
