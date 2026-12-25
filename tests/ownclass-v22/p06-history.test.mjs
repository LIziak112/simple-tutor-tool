import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openStores } from '../../packages/authority-store/v22/storage.mjs';
import { lock, readLockedComponent, save } from '../../packages/ownclass-l1/assets.mjs';
import { install } from '../../packages/ownclass-l2/kernel.mjs';
import { createHistory, question } from './fixtures/p05-contracts.mjs';
import { sha256 } from './fixtures/p06-storage.mjs';

const originalQuestions = [
  {
    type: 'matching', stemMd: '填入对应的方位。', materialRefs: [{ material: 'sun', slots: 'east' }],
    matchingOptions: { allowRepeat: false, options: [{ id: 'rise', text: '日出', distractor: false }] },
    answers: { kind: 'matching', pairs: { east: 'rise' } },
  },
  {
    type: 'response', stemMd: '说明理由。', wordMin: 10, wordMax: 60,
    rubric: { levels: 4, items: [{ id: 'r1', title: '结论' }, { id: 'r2', title: '理由' }] },
  },
];

// 只构造旧库已有的七列锁单。当前发布逻辑会生成不同的公开投影和纪元。
function seedOldLocks(db) {
  const insert = db.prepare("INSERT INTO snapshot_locks VALUES(?,'space1',?,0,'[10000]',?,?)");
  for (const q of originalQuestions) {
    const raw = JSON.stringify(q);
    insert.run(q.type, sha256(raw), JSON.stringify({ type: q.type, stemMd: q.stemMd }), raw);
  }
}

for (const version of [0, 1]) {
  test('P06 历史结构 ' + version + ' 的旧锁保留纪元 0 和原字节，新锁使用新修订', t => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p06-history-'));
    let stores;
    let reader;
    t.after(() => {
      reader?.close();
      stores?.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    stores = openStores(dir);
    const { revision, pub } = createHistory(stores.workspace, version);
    seedOldLocks(stores.workspace);
    reader = new DatabaseSync(join(dir, 'workspace.db'), { readOnly: true });
    const row = id => reader.prepare('SELECT * FROM snapshot_locks WHERE lock_id=?').get(id);
    const before = row('lock1');
    const originals = originalQuestions.map(q => row(q.type));
    assert.equal(before.errata_epoch, 0);
    assert.equal(before.rev, revision);
    assert.equal(before.public, JSON.stringify(pub));
    assert.equal(before.restricted, JSON.stringify(question));
    install(stores.workspace);
    const updated = { ...question, stemMd: '请计算 2+2=?' };
    const newRevision = save(stores.workspace, 'space1', 'q1', updated);
    assert.notEqual(newRevision, revision);
    lock(stores.workspace, 'space1', 'q1', 'space1', 'lock2', [10000], stores);
    reader.close();
    stores.close();
    stores = openStores(dir);
    install(stores.workspace);
    reader = new DatabaseSync(join(dir, 'workspace.db'), { readOnly: true });
    assert.deepEqual(row('lock1'), before);
    const old = readLockedComponent(stores.workspace, 'lock1');
    assert.equal(old.revision, revision);
    assert.deepEqual(old.public, pub);
    assert.deepEqual(old.restricted, question);
    for (const [index, q] of originalQuestions.entries()) {
      assert.deepEqual(row(q.type), originals[index]);
      const legacy = readLockedComponent(stores.workspace, q.type);
      assert.equal(legacy.revision, originals[index].rev);
      assert.deepEqual(legacy.restricted, q);
      assert.equal(legacy.public.stemMd, q.stemMd);
      assert.ok(!('rubric' in legacy.public));
    }
    const current = readLockedComponent(stores.workspace, 'lock2');
    assert.equal(current.revision, newRevision);
    assert.deepEqual(current.restricted, updated);
    assert.equal(row('lock2').errata_epoch, 1);
  });
}
