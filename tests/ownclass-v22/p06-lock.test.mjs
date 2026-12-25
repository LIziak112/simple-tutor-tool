import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSlots, lock, save } from '../../packages/ownclass-l1/assets.mjs';
import { rubricDraft } from './fixtures/p06-corpus.mjs';
import { openPaper } from './fixtures/p06-storage.mjs';

test('P06 旧式量表全缺权重可作草稿，卷面配分完整也不能代替题内配分', t => {
  const { db, reader, stores } = openPaper(t);
  const [draft] = compileSlots(rubricDraft);
  save(db, 'author', 'proof', draft.restricted, { lifecycle: 'incubating' });
  const saved = reader.prepare("SELECT body FROM entity_components WHERE space_id='author' AND id='proof' AND slot='restricted'").get();
  assert.deepEqual(JSON.parse(saved.body).rubric, {
    levels: 4,
    items: [{ id: 'r1', title: '结论', desc: '准确描述位置关系' }, { id: 'r2', title: '说明', desc: '给出论证过程' }],
  });
  assert.throws(() => lock(db, 'author', 'proof', 'class', 'exam', [10000], stores), /RUBRIC_WEIGHTS/);
  assert.equal(reader.prepare('SELECT count(*) AS n FROM snapshot_locks').get().n, 0);
  assert.equal(reader.prepare("SELECT count(*) AS n FROM entity_revisions WHERE space_id='class'").get().n, 0);
});

test('P06 新正式锁单初始细则纪元为 1', t => {
  const { db, reader, stores } = openPaper(t);
  save(db, 'author', 'one', { type: 'judge', stemMd: '菱形是平行四边形。', answers: { kind: 'judge', value: true } });
  lock(db, 'author', 'one', 'class', 'exam', [10000], stores);
  const row = reader.prepare("SELECT * FROM snapshot_locks WHERE lock_id='exam'").get();
  assert.equal(row.space_id, 'class');
  assert.equal(JSON.parse(row.public).stemMd, '菱形是平行四边形。');
  assert.equal(row.errata_epoch, 1);
});
