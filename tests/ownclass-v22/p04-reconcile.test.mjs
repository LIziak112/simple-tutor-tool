import assert from 'node:assert/strict';
import {
  constants, copyFileSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { reconcileMigration } from '../../scripts/v22-migrator-reconcile.mjs';
import { snapshotDirectory } from './fixtures/p04-directory-snapshot.mjs';

const sourceTable = { db: 'old.db', table: 'answers' };
const targetTable = { db: 'new.db', table: 'responses' };
const sourceA = { ...sourceTable, pk: ['A:B', 'C', 1] };
const sourceB = { ...sourceTable, pk: ['A', 'B:C', 1] };
const targetA = { ...targetTable, pk: ['A:B', 'C', 1] };
const targetB = { ...targetTable, pk: ['A', 'B:C', 1] };
const sourceFile = { pool: 'blobs/media', path: '课本/图.png' };
const targetFile = { pool: 'media_public', path: '课本/图.png' };
const rowA = { source: sourceA, action: 'map', targets: [targetA] };
const rowB = { source: sourceB, action: 'map', targets: [targetB] };
const media = { source: sourceFile, action: 'map', targets: [targetFile] };

function execute(dir, dbName, sql) {
  const db = new DatabaseSync(join(dir, dbName));
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

function expectedAnswer({ room, item, rev, note }) {
  return {
    action: 'map',
    targets: [{
      key: { ...targetTable, pk: [room, item, rev] },
      content: { space: room, question: item, version: rev, body: note.trim() },
    }],
  };
}

function sample(t) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'oc-p04-reconcile-'));
  t.after(() => tmp.remove());
  const sourceDir = join(tmp.path, 'source');
  const targetDir = join(tmp.path, 'target');
  for (const [dir, file] of [[sourceDir, sourceFile], [targetDir, targetFile]]) {
    mkdirSync(join(dir, file.pool, '课本'), { recursive: true });
    writeFileSync(join(dir, file.pool, file.path), Buffer.from([0, 255, 42, 7]));
  }
  // 两个主键用冒号拼接会相同。主键顺序也刻意不同于物理列顺序。
  execute(sourceDir, 'old.db', `
    CREATE TABLE answers(rev ANY, item TEXT, room TEXT, note TEXT, PRIMARY KEY(room,item,rev)) STRICT, WITHOUT ROWID;
    INSERT INTO answers VALUES (1,'C','A:B','  私有原文甲 '), (1,'B:C','A',' 私有原文乙  ');
  `);
  execute(targetDir, 'new.db', `
    CREATE TABLE responses(question TEXT, body TEXT, space TEXT, version ANY,
      PRIMARY KEY(space,question,version)) STRICT, WITHOUT ROWID;
    INSERT INTO responses VALUES ('C','私有原文甲','A:B',1), ('B:C','私有原文乙','A',1);
  `);
  return {
    sourceDir, targetDir,
    manifest: [rowA, rowB, media],
    policy: {
      sources: [{ ...sourceTable, expect: expectedAnswer }],
      targets: [targetTable],
      files: [{ sourcePool: 'blobs/media', targetPool: 'media_public' }],
    },
  };
}

function check(input) {
  const snapshot = () => [snapshotDirectory(input.sourceDir), snapshotDirectory(input.targetDir)];
  const before = snapshot();
  const result = reconcileMigration(input);
  assert.deepEqual(snapshot(), before, '对账不得改源或目标，不能留下索引或日志');
  assert.doesNotMatch(JSON.stringify(result), /私有原文|待删载荷|隔离载荷/, '差异和审计不得携带记录正文');
  return result;
}

function passes(input) {
  const result = check(input);
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.equal(result.differenceCount, 0);
  assert.deepEqual(result.issues, []);
}

function rejects(input, ...expected) {
  const result = check(input);
  assert.equal(result.ok, false);
  assert.ok(result.differenceCount >= expected.length);
  for (const [code, key] of expected) {
    assert.ok(result.issues.some(issue => issue.code === code &&
      (isDeepStrictEqual(issue.source, key) || isDeepStrictEqual(issue.target, key))),
    `应报告 ${code} 和 ${JSON.stringify(key)}，实际 ${JSON.stringify(result.issues)}`);
  }
}

test('M01 拒绝没有规则的空范围，但已声明且实际为空的表应通过', t => {
  const input = sample(t);
  input.manifest = [];
  for (const policy of [undefined, {}, { sources: [], targets: [], files: [] }]) {
    assert.throws(() => reconcileMigration({ ...input, policy }), { code: 'EMPTY_RECONCILIATION_SCOPE' });
  }
  execute(input.sourceDir, 'old.db', 'DELETE FROM answers');
  execute(input.targetDir, 'new.db', 'DELETE FROM responses');
  input.policy.files = [];
  passes(input);
});

test('M01 同一份文件不能与自身对账，目录别名和双向嵌套也须拒绝', t => {
  const { sourceDir } = sample(t);
  const alias = join(sourceDir, '..', 'alias');
  symlinkSync(sourceDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const child = join(sourceDir, 'blobs');
  const before = snapshotDirectory(sourceDir);
  for (const [left, right] of [[sourceDir, sourceDir], [sourceDir, alias], [sourceDir, child], [child, sourceDir]]) {
    assert.throws(() => reconcileMigration({
      sourceDir: left, targetDir: right,
      manifest: [{ source: sourceFile, action: 'map', targets: [sourceFile] }],
      policy: { files: [{ sourcePool: 'blobs/media', targetPool: 'blobs/media' }] },
    }), { code: 'RECONCILIATION_PATH_OVERLAP' });
  }
  assert.deepEqual(snapshotDirectory(sourceDir), before);
});

const phantom = { ...sourceTable, pk: ['A', 'B:C', 2] };
for (const [name, entries, errors] of [
  ['漏登 B', [rowA], [['SOURCE_MISSING', sourceB]]],
  ['重复登记 A', [rowA, rowB, rowA], [['SOURCE_DUPLICATE', sourceA]]],
  ['重复和漏登不能互抵', [rowA, rowA], [['SOURCE_MISSING', sourceB], ['SOURCE_DUPLICATE', sourceA]]],
  ['多登不存在的版本', [rowA, rowB, { ...rowB, source: phantom }], [['SOURCE_UNKNOWN', phantom]]],
  ['交换两条来源的目标', [{ ...rowA, targets: [targetB] }, { ...rowB, targets: [targetA] }],
    [['MAPPING_MISMATCH', sourceA], ['MAPPING_MISMATCH', sourceB]]],
  ['无依据剔除', [rowA, { source: sourceB, action: 'discard', reason: '过期', targets: [] }],
    [['DISPOSITION_INVALID', sourceB]]],
]) {
  test(`M01 清单${name}，定位原键并在还原后通过`, t => {
    const input = sample(t);
    passes(input);
    rejects({ ...input, manifest: [...entries, media] }, ...errors);
    passes(input);
  });
}

const swap = "UPDATE responses SET body=CASE body WHEN '私有原文甲' THEN '私有原文乙' ELSE '私有原文甲' END";
for (const [name, alter, restore, errors] of [
  ['目标 B 丢失', "DELETE FROM responses WHERE space='A'", "INSERT INTO responses VALUES ('B:C','私有原文乙','A',1)",
    [['TARGET_MISSING', targetB]]],
  ['等行数交换内容', swap, swap, [['CONTENT_MISMATCH', targetA], ['CONTENT_MISMATCH', targetB]]],
  ['目标多出无来源的版本', "INSERT INTO responses VALUES ('B:C','孤儿','A',2)", "DELETE FROM responses WHERE version=2",
    [['TARGET_ORPHAN', { ...targetTable, pk: ['A', 'B:C', 2] }]]],
]) {
  test(`M01 ${name}时定位实存目标，还原后通过`, t => {
    const input = sample(t);
    passes(input);
    execute(input.targetDir, 'new.db', alter);
    rejects(input, ...errors);
    execute(input.targetDir, 'new.db', restore);
    passes(input);
  });
}

test('M01 等长换图、缺图、遗漏文件登记和反向多余文件分别定位，恢复后通过', t => {
  const input = sample(t);
  passes(input);
  const image = join(input.targetDir, targetFile.pool, targetFile.path);
  writeFileSync(image, Buffer.from([0, 255, 42, 8]));
  rejects(input, ['FILE_MISMATCH', targetFile]);
  writeFileSync(image, Buffer.from([0, 255, 42, 7]));
  passes(input);
  unlinkSync(image);
  rejects(input, ['TARGET_MISSING', targetFile]);
  writeFileSync(image, Buffer.from([0, 255, 42, 7]));
  passes(input);
  rejects({ ...input, manifest: [rowA, rowB] }, ['SOURCE_MISSING', sourceFile]);
  passes(input);
  const extra = { pool: 'media_public', path: '课本/无来源.png' };
  writeFileSync(join(input.targetDir, extra.pool, extra.path), '多余文件');
  rejects(input, ['TARGET_ORPHAN', extra]);
  unlinkSync(join(input.targetDir, extra.pool, extra.path));
  passes(input);
});

test('M01 同名跨库、不同版本和整数与文本键各自独立，取错其中一键会被定位', t => {
  const input = sample(t);
  execute(input.sourceDir, 'old.db', `
    INSERT INTO answers VALUES ('1','C','A:B','文本版本'),(2,'C','A:B','第二版');
  `);
  execute(input.targetDir, 'new.db', `
    INSERT INTO responses VALUES ('C','文本版本','A:B','1'),('C','第二版','A:B',2);
  `);
  for (const rev of ['1', 2]) {
    input.manifest.push({
      source: { ...sourceTable, pk: ['A:B', 'C', rev] },
      action: 'map',
      targets: [{ ...targetTable, pk: ['A:B', 'C', rev] }],
    });
  }
  execute(input.sourceDir, 'archive.db', `
    CREATE TABLE answers(room TEXT, item TEXT, rev INTEGER, note TEXT, PRIMARY KEY(room,item,rev)) WITHOUT ROWID;
    INSERT INTO answers VALUES ('A:B','C',1,'待删载荷');
  `);
  const archived = { ...sourceA, db: 'archive.db' };
  input.policy.sources.push({
    db: 'archive.db', table: 'answers',
    expect: () => ({ action: 'discard', reason: '已批准的临时缓存', targets: [] }),
  });
  input.manifest.push({ source: archived, action: 'discard', reason: '已批准的临时缓存', targets: [] });
  passes(input);
  for (const omitted of input.manifest.filter(entry => entry.source.table === 'answers')) {
    rejects({ ...input, manifest: input.manifest.filter(entry => entry !== omitted) },
      ['SOURCE_MISSING', omitted.source]);
    passes(input);
  }
});

function commitToWal(dir, name, change) {
  const file = join(dir, name);
  const writer = join(dir, '..', 'writer-' + name);
  copyFileSync(file, writer, constants.COPYFILE_EXCL);
  const db = new DatabaseSync(writer);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
    const base = readFileSync(writer);
    assert.equal(db.prepare(change).run().changes, 1);
    assert.deepEqual(readFileSync(writer), base, '变更应仅存在于 WAL 中');
    copyFileSync(writer, file);
    copyFileSync(writer + '-wal', file + '-wal', constants.COPYFILE_EXCL);
  } finally {
    db.close();
  }
  assert.equal(existsSync(file + '-shm'), false);
}

test('M01 单独对账读取源和目标各自的 WAL，不得写回共享内存文件', t => {
  const input = sample(t);
  passes(input);
  commitToWal(input.sourceDir, 'old.db', "UPDATE answers SET note=' 新的私有原文 ' WHERE room='A:B'");
  rejects(input, ['CONTENT_MISMATCH', targetA]);
  commitToWal(input.targetDir, 'new.db', "UPDATE responses SET body='新的私有原文' WHERE space='A:B'");
  passes(input);
});

test('M01 一条拆成两条、两条合为一条，遗漏任一关系或合并结果错误都要失败', t => {
  const input = sample(t);
  const combined = { ...targetTable, pk: ['班级', '汇总', 1] };
  execute(input.targetDir, 'new.db', `
    DELETE FROM responses WHERE space='A';
    INSERT INTO responses VALUES ('汇总','班级 A','班级',1);
  `);
  input.policy.sources[0].expect = row => {
    const joint = {
      key: combined,
      content: { question: '汇总', body: '班级 ' + row.room.split(':')[0], space: '班级', version: row.rev },
    };
    return { action: 'map', targets: row.room === 'A:B' ? [...expectedAnswer(row).targets, joint] : [joint] };
  };
  const split = { ...rowA, targets: [combined, targetA] };
  const merged = { ...rowB, targets: [combined] };
  input.manifest = [split, merged, media];
  passes(input);
  rejects({ ...input, manifest: [rowA, merged, media] }, ['MAPPING_MISMATCH', sourceA]);
  passes(input);
  execute(input.targetDir, 'new.db', "UPDATE responses SET body='私有原文甲' WHERE space='班级'");
  rejects(input, ['CONTENT_MISMATCH', combined]);
  execute(input.targetDir, 'new.db', "UPDATE responses SET body='班级 A' WHERE space='班级'");
  passes(input);
});

for (const [action, reason] of [
  ['discard', '已批准的临时缓存'],
  ['quarantine', '孤立的已删除缓存'],
  ['tombstone', '已有删除墓碑'],
]) {
  test(`M01 ${action} 要求处置依据和对应理由，差异样本隐藏正文`, t => {
    const input = sample(t);
    execute(input.sourceDir, 'old.db', "UPDATE answers SET note='隔离载荷' WHERE room='A'");
    execute(input.targetDir, 'new.db', "DELETE FROM responses WHERE space='A'");
    input.policy.sources[0].expect = row => row.room === 'A' ? { action, reason, targets: [] } : expectedAnswer(row);
    const disposed = { source: sourceB, action, reason, targets: [] };
    input.manifest = [rowA, disposed, media];
    passes(input);
    for (const change of [{ reason: undefined }, { reason: '其他依据' }, { targets: [targetA] }]) {
      rejects({ ...input, manifest: [rowA, { ...disposed, ...change }, media] }, ['DISPOSITION_INVALID', sourceB]);
      passes(input);
    }
    const approved = input.policy.sources[0].expect;
    input.policy.sources[0].expect = row => row.room === 'A' ? { action, reason: ' ', targets: [] } : expectedAnswer(row);
    rejects({ ...input, manifest: [rowA, { ...disposed, reason: ' ' }, media] }, ['DISPOSITION_INVALID', sourceB]);
    input.policy.sources[0].expect = approved;
    passes(input);
  });
}

test('M01 同一批多处错误要有完整差异总数，样本只留少量带键的定位', t => {
  const input = sample(t);
  const revisions = Array.from({ length: 128 }, (_, i) => i + 2);
  const values = revisions.map(n => `(${n},'C','A:B','私有原文甲')`).join(',');
  execute(input.sourceDir, 'old.db', 'INSERT INTO answers VALUES ' + values);
  execute(input.targetDir, 'new.db', 'INSERT INTO responses(version,question,space,body) VALUES ' + values);
  function* manifest() {
    yield* input.manifest;
    for (const n of revisions) {
      const pk = ['A:B', 'C', n];
      yield { source: { ...sourceTable, pk }, action: 'map', targets: [{ ...targetTable, pk }] };
    }
  }
  passes({ ...input, manifest: manifest() });
  execute(input.targetDir, 'new.db', "UPDATE responses SET body='私有原文乙' WHERE version>=2");
  const result = check({ ...input, manifest: manifest() });
  assert.equal(result.ok, false);
  assert.equal(result.differenceCount, revisions.length);
  assert.ok(result.issues.length > 0 && result.issues.length < revisions.length);
  for (const issue of result.issues) {
    assert.equal(issue.code, 'CONTENT_MISMATCH');
    assert.ok(revisions.includes(issue.target.pk[2]));
  }
  execute(input.targetDir, 'new.db', "UPDATE responses SET body='私有原文甲' WHERE version>=2");
  passes({ ...input, manifest: manifest() });
});
