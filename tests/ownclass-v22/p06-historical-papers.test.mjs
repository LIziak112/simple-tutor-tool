import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { lock, readComponent, readLockedComponent, readLockedPaper, save } from '../../packages/ownclass-l1/assets.mjs';
import { install } from '../../packages/ownclass-l2/kernel.mjs';
import { createHistory, question } from './fixtures/p05-contracts.mjs';
import { checkPublic, sha256 } from './fixtures/p06-storage.mjs';

const paper = {
  type: 'lecture', stemMd: '口算练习',
  manifest: { items: [{ id: 'entry', order: 0, entityId: 'q1', weightBp: 10000 }] },
};
const oldPublic = ({ type, stemMd }) => ({ type, stemMd });
const storedLock = (db, key) => db.prepare('SELECT * FROM snapshot_locks WHERE lock_id=?').get(key);

function memory(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  return db;
}

// d20f9678 已标记组件版本 2，但公开槽没有字数和排序项，锁单也没有子修订表。
function versionTwo(t) {
  const db = memory(t);
  db.exec(`
    CREATE TABLE entities(space_id TEXT,id TEXT,rev TEXT NOT NULL,
      lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('incubating','active','deprecated')),superseded_by TEXT,
      component_schema_version INTEGER NOT NULL DEFAULT 2 CHECK(component_schema_version = 2),PRIMARY KEY(space_id,id)) STRICT;
    CREATE TABLE entity_components(space_id TEXT,id TEXT,slot TEXT CHECK(slot IN ('public','restricted','manifest')),
      body TEXT NOT NULL,PRIMARY KEY(space_id,id,slot),FOREIGN KEY(space_id,id) REFERENCES entities ON DELETE CASCADE) STRICT;
    CREATE TABLE entity_revisions(space_id TEXT,id TEXT,rev TEXT,body TEXT NOT NULL,parent_rev TEXT,
      PRIMARY KEY(space_id,id,rev)) STRICT;
    CREATE TABLE knowledge_edges(space_id TEXT,src TEXT,dst TEXT,kind TEXT CHECK(kind IN
      ('Contains','Derives','Explains','Assesses','Contrasts','Anchors')),PRIMARY KEY(space_id,src,dst,kind),
      FOREIGN KEY(space_id,src) REFERENCES entities ON DELETE CASCADE,FOREIGN KEY(space_id,dst) REFERENCES entities ON DELETE CASCADE) STRICT;
    CREATE TABLE snapshot_locks(lock_id TEXT PRIMARY KEY,space_id TEXT NOT NULL,rev TEXT NOT NULL,
      errata_epoch INTEGER NOT NULL DEFAULT 0,weights TEXT NOT NULL,public TEXT NOT NULL,restricted TEXT NOT NULL) STRICT;
    CREATE TABLE lock_concepts(lock_id TEXT REFERENCES snapshot_locks(lock_id),concept TEXT,PRIMARY KEY(lock_id,concept)) STRICT;
  `);
  return db;
}

function seed(db, id, body, pub = oldPublic(body)) {
  const raw = JSON.stringify(body);
  const revision = sha256(raw);
  db.prepare("INSERT INTO entities(space_id,id,rev) VALUES('space1',?,?)").run(id, revision);
  db.prepare("INSERT INTO entity_revisions VALUES('space1',?,?,?,NULL)").run(id, revision, raw);
  const slot = db.prepare("INSERT INTO entity_components VALUES('space1',?,?,?)");
  slot.run(id, 'public', JSON.stringify(pub));
  slot.run(id, 'restricted', raw);
  if (body.manifest) {
    slot.run(id, 'manifest', JSON.stringify(body.manifest));
    db.prepare("INSERT INTO knowledge_edges VALUES('space1',?,'q1','Contains')").run(id);
  }
  return revision;
}

function oldLock(db, body) {
  const raw = JSON.stringify(body);
  db.prepare("INSERT INTO snapshot_locks VALUES('old','space1',?,0,'[10000]',?,?)")
    .run(sha256(raw), JSON.stringify(oldPublic(body)), raw);
  return storedLock(db, 'old');
}

test('P06 95461de0 三槽父卷不改稿直接发布，锁住原父子修订与题序', t => {
  const db = memory(t);
  const { revision, pub } = createHistory(db, 1);
  const parent = seed(db, 'paper', paper);
  const before = storedLock(db, 'lock1');
  install(db);
  lock(db, 'space1', 'paper', 'class', 'new', [10000]);
  assert.deepEqual(storedLock(db, 'lock1'), before);
  const frozen = readLockedPaper(db, 'class', 'new');
  assert.equal(frozen.errataEpoch, 1);
  assert.equal(frozen.revision, parent);
  assert.deepEqual(frozen.restricted, paper);
  assert.deepEqual(frozen.weights, [10000]);
  assert.deepEqual(frozen.items, [{
    slotId: 'entry', entityId: 'q1', revision, weightBp: 10000, public: pub, restricted: question,
  }]);
});

const originals = [
  {
    type: 'response', stemMd: '说明水的三态。', wordMin: 10, wordMax: 60,
    answers: { kind: 'response', referenceMd: '水有固态、液态和气态。' },
  },
  {
    type: 'ordering', stemMd: '按时间先后排列。',
    orderingItems: [{ id: 'late', text: '结果' }, { id: 'early', text: '开花' }],
    answers: { kind: 'ordering', sequence: ['early', 'late'] },
  },
];

for (const body of originals) {
  test('P06 d20f9678 的 ' + body.type + ' 可复读、重锁和改稿，保留旧锁与原修订', t => {
    const db = versionTwo(t);
    const revision = seed(db, 'origin', body);
    const before = oldLock(db, body);
    install(db);
    const original = readComponent(db, 'space1', 'origin', 'restricted');
    assert.equal(original.revision, revision);
    assert.deepEqual(original.body, body);
    lock(db, 'space1', 'origin', 'class', 'new', [10000]);
    assert.equal(readLockedPaper(db, 'class', 'new').errataEpoch, 1);
    assert.equal(db.prepare("SELECT body FROM entity_components WHERE id='origin' AND slot='public'").get().body, before.public);
    const edited = { ...body, stemMd: '修改后的题干。' };
    const next = save(db, 'space1', 'origin', edited);
    assert.equal(next, sha256(JSON.stringify(edited)));
    const row = db.prepare("SELECT body,parent_rev FROM entity_revisions WHERE space_id='space1' AND id='origin' AND rev=?");
    assert.equal(row.get(next).parent_rev, revision);
    assert.equal(row.get(revision).body, before.restricted);
    assert.deepEqual(readComponent(db, 'space1', 'origin', 'restricted').body, edited);
    install(db);
    for (const [space, key] of [['space1', 'old'], ['class', 'new']]) {
      const frozen = readLockedPaper(db, space, key);
      assert.equal(frozen.revision, revision);
      assert.deepEqual(frozen.restricted, body);
      assert.deepEqual(frozen.items[0].restricted, body);
      assert.equal(frozen.public.stemMd, body.stemMd);
      checkPublic(JSON.stringify(frozen.public));
    }
    assert.deepEqual(storedLock(db, 'old'), before);
  });

  test('P06 ' + body.type + ' 旧稿不符或同库新写缺公开字段均拒读、拒锁', t => {
    const db = versionTwo(t);
    seed(db, 'wrong', body, { ...oldPublic(body), stemMd: '另一题' });
    seed(db, 'origin', body);
    install(db);
    save(db, 'space1', 'current', body);
    const update = db.prepare("UPDATE entity_components SET body=? WHERE id=? AND slot=?");
    const reject = id => {
      const mismatch = { message: 'REVISION_MISMATCH' };
      assert.throws(() => readComponent(db, 'space1', id, 'public'), mismatch);
      assert.throws(() => lock(db, 'space1', id, 'class', 'new', [10000]), mismatch);
      assert.equal(storedLock(db, 'new'), undefined);
    };
    reject('wrong');
    assert.equal(update.run(JSON.stringify({ ...body, answers: undefined }), 'origin', 'restricted').changes, 1);
    reject('origin');
    const current = db.prepare("SELECT body FROM entity_components WHERE id='current' AND slot='public'").get().body;
    assert.equal(update.run(JSON.stringify(oldPublic(body)), 'current', 'public').changes, 1);
    reject('current');
    assert.equal(update.run(current, 'current', 'public').changes, 1);
    lock(db, 'space1', 'current', 'class', 'new', [10000]);
    assert.deepEqual(readLockedPaper(db, 'class', 'new').restricted, body);
  });
}

test('P06 d20f9678 仅锁父清单时，父标题和同名现题都不能证明当年的子题', t => {
  const db = versionTwo(t);
  seed(db, 'q1', question, { ...oldPublic(question), blankCount: 1 });
  const revision = seed(db, 'paper', paper);
  const before = oldLock(db, paper);
  install(db);
  const edited = { ...question, stemMd: '改稿后的题干。' };
  save(db, 'space1', 'q1', edited);
  assert.deepEqual(readComponent(db, 'space1', 'q1', 'restricted').body, edited);
  assert.deepEqual(readLockedComponent(db, 'old'), { revision, public: oldPublic(paper), restricted: paper });
  assert.throws(() => readLockedPaper(db, 'space1', 'old'), { message: 'LOCK_SOURCE_MISSING' });
  assert.deepEqual(storedLock(db, 'old'), before);
});
