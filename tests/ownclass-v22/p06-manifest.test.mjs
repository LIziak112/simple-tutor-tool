import assert from 'node:assert/strict';
import test from 'node:test';
import { linkEdge, lock, save } from '../../packages/ownclass-l1/assets.mjs';
import { checkPublic, openPaper, sha256 } from './fixtures/p06-storage.mjs';

const side = {
  type: 'judge', stemMd: '正方形是长方形。', answers: { kind: 'judge', value: true }, hints: ['私有提示，看直角。'],
};
const angle = {
  type: 'response', stemMd: '说明正方形两条对角线的关系。', answers: { kind: 'response', referenceMd: '互相垂直平分。' },
};
const parent = {
  type: 'lecture', stemMd: '四边形测验',
  manifest: { items: [
    { id: 'intro', entityId: 'side', order: 0, weightBp: 6000, visible: true },
    { id: 'detail', entityId: 'angle', order: 1, weightBp: 4000, visible: true },
  ] },
};

function setup(t) {
  const env = openPaper(t);
  const { db, stores } = env;
  save(db, 'author', 'side', side);
  save(db, 'author', 'angle', angle);
  save(db, 'author', 'concept', { type: 'lecture', stemMd: '四边形性质' });
  save(db, 'author', 'paper', parent);
  linkEdge(db, 'author', 'paper', 'concept', 'Assesses');
  lock(db, 'author', 'side', 'author', 'control', [10000], stores);
  return env;
}

function frozenRows(reader) {
  return {
    locks: reader.prepare('SELECT * FROM snapshot_locks ORDER BY lock_id').all(),
    concepts: reader.prepare('SELECT * FROM lock_concepts ORDER BY lock_id,concept').all(),
    copies: reader.prepare("SELECT * FROM entity_revisions WHERE space_id='class' ORDER BY id,rev").all(),
  };
}

function publish({ db, reader, stores }, weights = [6000, 4000]) {
  lock(db, 'author', 'paper', 'class', 'exam', weights, stores);
  return reader.prepare("SELECT * FROM snapshot_locks WHERE lock_id='exam'").get();
}

function checkRecovery(env, before) {
  const row = publish(env);
  const after = frozenRows(env.reader);
  assert.equal(after.locks.length, 2);
  assert.deepEqual(after.locks.find(item => item.lock_id === 'control'), before.locks[0]);
  assert.deepEqual(JSON.parse(row.weights), [6000, 4000]);
  assert.deepEqual(JSON.parse(row.restricted).manifest, parent.manifest);
  assert.deepEqual(after.concepts.map(r => [r.lock_id, r.concept]), [['exam', 'concept']]);
}

test('P06 教学空间保留父卷和两道子题的发布修订、顺序与静态激活关系', t => {
  const env = setup(t);
  const { db, reader } = env;
  const paper = structuredClone(parent);
  Object.assign(paper.manifest.items[1], { parentId: 'intro', publishAtMs: 1700000000000 });
  save(db, 'author', 'paper', paper);
  const original = reader.prepare(`SELECT id,rev,body FROM entity_revisions JOIN entities USING(space_id,id,rev)
    WHERE space_id='author' AND id IN ('paper','side','angle') ORDER BY id`).all();
  assert.deepEqual(original.map(r => r.id), ['angle', 'paper', 'side']);
  for (const row of original) assert.equal(row.rev, sha256(row.body));
  const locked = publish(env);
  assert.equal(locked.rev, original[1].rev);
  assert.deepEqual(JSON.parse(locked.restricted).manifest, paper.manifest);
  assert.deepEqual(JSON.parse(locked.weights), [6000, 4000]);
  checkPublic(locked.public);
  const copies = () => reader.prepare("SELECT id,rev,body FROM entity_revisions WHERE space_id='class' ORDER BY id").all();
  assert.deepEqual(copies(), original);
  save(db, 'author', 'side', { ...side, stemMd: '请判断。正方形是长方形。' });
  save(db, 'author', 'paper', { ...paper, stemMd: '四边形测验修订稿' });
  for (const row of original.filter(r => r.id !== 'angle')) {
    const updated = reader.prepare(`SELECT rev,parent_rev FROM entity_revisions JOIN entities USING(space_id,id,rev)
      WHERE space_id='author' AND id=?`).get(row.id);
    assert.notEqual(updated.rev, row.rev);
    assert.equal(updated.parent_rev, row.rev);
  }
  assert.deepEqual(copies(), original);
  assert.deepEqual(reader.prepare("SELECT * FROM snapshot_locks WHERE lock_id='exam'").get(), locked);
});

for (const [name, alter, weights] of [
  ['子项指向不存在的题', items => { items[1].entityId = 'missing'; }],
  ['有配分却没有子题引用', items => { delete items[1].entityId; }],
  ['两道同级题共用一个题序', items => { items[1].order = 0; }],
  ['子题缺配分', items => { delete items[0].weightBp; }],
  ['父清单合计 9999', items => { items[1].weightBp = 3999; }],
  ['父清单合计 10001', items => { items[1].weightBp = 4001; }],
  ['清单和锁单同为满分但配分错位', null, [4000, 6000]],
  ['锁单只给一题配分', null, [10000]],
]) {
  test('P06 ' + name + '应拒绝正式发布，修正后复用原锁号', t => {
    const env = setup(t);
    const { db, reader } = env;
    const draft = structuredClone(parent);
    alter?.(draft.manifest.items);
    save(db, 'author', 'paper', draft, { lifecycle: 'incubating' });
    const before = frozenRows(reader);
    assert.throws(() => publish(env, weights), /MANIFEST|WEIGHTS|ENTITY_NOT_FOUND|LOCK_SOURCE|MISSING_ENTITY/);
    assert.deepEqual(frozenRows(reader), before);
    save(db, 'author', 'paper', parent);
    checkRecovery(env, before);
  });
}

test('P06 原有卷面权重守卫拒绝缺项、零、负数、小数和非 10000 总和', t => {
  const env = setup(t);
  const before = frozenRows(env.reader);
  for (const weights of [[], [0, 10000], [-1, 10001], [5000.1, 4999.9], [5999, 4000], [6001, 4000]]) {
    assert.throws(() => publish(env, weights), /WEIGHTS/);
    assert.deepEqual(frozenRows(env.reader), before);
  }
  checkRecovery(env, before);
});

test('P06 父清单项标识冲突、断父、自指和成环均拒写，原配分与关系不变', t => {
  const env = setup(t);
  const { db, reader } = env;
  const read = () => ({
    components: reader.prepare("SELECT slot,body FROM entity_components WHERE space_id='author' AND id='paper' ORDER BY slot").all(),
    revisions: reader.prepare("SELECT rev FROM entity_revisions WHERE space_id='author' AND id='paper' ORDER BY rev").all(),
    edges: reader.prepare("SELECT kind,src,dst FROM knowledge_edges WHERE space_id='author' ORDER BY kind,src,dst").all(),
  });
  const before = read();
  assert.deepEqual(before.edges.filter(e => e.kind === 'Contains').map(e => e.dst), ['angle', 'side']);
  for (const [alter, error] of [
    [items => { items[1].id = 'intro'; }, /INVALID_MANIFEST/],
    [items => { items[1].parentId = 'unknown'; }, /INVALID_MANIFEST_TREE/],
    [items => { items[1].parentId = 'detail'; }, /INVALID_MANIFEST_TREE/],
    [items => { items[0].parentId = 'detail'; items[1].parentId = 'intro'; }, /MANIFEST_CYCLE/],
  ]) {
    const draft = structuredClone(parent);
    alter(draft.manifest.items);
    assert.throws(() => save(db, 'author', 'paper', draft), error);
    assert.deepEqual(read(), before);
  }
  checkRecovery(env, frozenRows(reader));
});

for (const kind of ['Derives', 'Assesses']) {
  test('P06 ' + kind + ' 写入阻止自环、同类环和混合环，不阻止合法分支', t => {
    const { db, reader } = openPaper(t);
    for (const id of ['a', 'b', 'c', 'd']) save(db, 'author', id, { type: 'lecture', stemMd: '知识点 ' + id });
    const other = kind === 'Derives' ? 'Assesses' : 'Derives';
    const edges = () => reader.prepare('SELECT src,dst,kind FROM knowledge_edges ORDER BY src,dst').all()
      .map(row => [row.src, row.dst, row.kind]);
    linkEdge(db, 'author', 'a', 'b', kind);
    linkEdge(db, 'author', 'b', 'c', other);
    const expected = [['a', 'b', kind], ['b', 'c', other]];
    assert.deepEqual(edges(), expected);
    for (const [src, dst] of [['b', 'b'], ['b', 'a'], ['c', 'a']]) {
      assert.throws(() => linkEdge(db, 'author', src, dst, kind), /CYCLE/);
      assert.deepEqual(edges(), expected);
    }
    linkEdge(db, 'author', 'c', 'd', kind);
    assert.deepEqual(edges(), [...expected, ['c', 'd', kind]]);
  });
}
