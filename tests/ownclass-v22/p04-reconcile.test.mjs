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

const oldValue = { db: 'old.db', table: 'test' };
const newValue = { db: 'new.db', table: 'test' };

function valueSample(t, values, keys, encoding = 'UTF-8') {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'oc-p04-value-'));
  t.after(() => tmp.remove());
  const sourceDir = join(tmp.path, 'source');
  const targetDir = join(tmp.path, 'target');
  for (const [dir, table] of [[sourceDir, oldValue], [targetDir, newValue]]) {
    mkdirSync(dir);
    execute(dir, table.db, `
      PRAGMA encoding='${encoding}';
      CREATE TABLE test(z ANY PRIMARY KEY,x ANY) STRICT, WITHOUT ROWID;
      INSERT INTO test VALUES ${values};
    `);
  }
  const expect = ({ z, x }) => ({
    action: 'map', targets: [{ key: { ...newValue, pk: [z] }, content: { z, x } }],
  });
  return {
    sourceDir, targetDir,
    manifest: keys.map(key => ({
      source: { ...oldValue, pk: [key] }, action: 'map', targets: [{ ...newValue, pk: [key] }],
    })),
    policy: { sources: [{ ...oldValue, expect }], targets: [newValue] },
  };
}

function readValues(dir, table, columns) {
  using db = new DatabaseSync(join(dir, table.db), { readOnly: true });
  return db.prepare('SELECT ' + columns + ' FROM test ORDER BY z').all().map(row => Object.values(row));
}

const realSeven = { real: 7 };
for (const [side, column, errors] of [
  ['source', 'z', [
    ['SOURCE_MISSING', { ...oldValue, pk: [realSeven] }], ['SOURCE_UNKNOWN', { ...oldValue, pk: [7] }],
  ]],
  ['target', 'z', [
    ['TARGET_MISSING', { ...newValue, pk: [7] }], ['TARGET_ORPHAN', { ...newValue, pk: [realSeven] }],
  ]],
  ['source', 'x', [['CONTENT_MISMATCH', { ...newValue, pk: [7] }]]],
  ['target', 'x', [['CONTENT_MISMATCH', { ...newValue, pk: [7] }]]],
]) {
  test(`M01 ${side} 的 ${column} 只从 INTEGER 变为等值 REAL 仍要报差异，改回后通过`, t => {
    const input = valueSample(t, '(7,3)', [7]);
    const dir = side === 'source' ? input.sourceDir : input.targetDir;
    const table = side === 'source' ? oldValue : newValue;
    const value = column === 'z' ? 7 : 3;
    const physical = () => readValues(dir, table, 'typeof(z),z,typeof(x),x');
    assert.deepEqual(physical(), [['integer', 7, 'integer', 3]]);
    passes(input);
    execute(dir, table.db, `UPDATE test SET ${column}=${value}.0`);
    assert.deepEqual(physical(), [[column === 'z' ? 'real' : 'integer', 7, column === 'x' ? 'real' : 'integer', 3]]);
    try {
      rejects(input, ...errors);
    } finally {
      execute(dir, table.db, `UPDATE test SET ${column}=${value}`);
      assert.deepEqual(physical(), [['integer', 7, 'integer', 3]]);
      passes(input);
    }
  });
}

test('M01 整值 REAL 可以显式登记，源规则须能辨认 REAL 主键和正文', t => {
  const input = valueSample(t, '(7.0,3.0)', [realSeven]);
  for (const [dir, table] of [[input.sourceDir, oldValue], [input.targetDir, newValue]]) {
    assert.deepEqual(readValues(dir, table, 'typeof(z),z,typeof(x),x'), [['real', 7, 'real', 3]]);
  }
  input.policy.sources[0].expect = row => {
    assert.deepEqual(row.z, realSeven);
    assert.deepEqual(row.x, { real: 3 });
    return { action: 'map', targets: [{
      key: { ...newValue, pk: [realSeven] }, content: { z: realSeven, x: { real: 3 } },
    }] };
  };
  passes(input);
  const [entry] = input.manifest;
  rejects({ ...input, manifest: [{ ...entry, targets: [{ ...newValue, pk: [7] }] }] },
    ['MAPPING_MISMATCH', { ...newValue, pk: [realSeven] }]);
  passes(input);
});

test('M01 负数、小数、文本、二进制和相邻的 64 位整数各自可查，不得舍入或混型', t => {
  const input = valueSample(t, `
    (-7,-3),(-2.5,0.75),('7','3'),(X'0037FF',X'0003FF'),
    (9223372036854775806,9223372036854775806),(9223372036854775807,9223372036854775807)
  `, [-7n, -2.5, '7', Uint8Array.of(0, 55, 255), 9223372036854775806n, 9223372036854775807n]);
  const keys = [-7, -2.5, '7', { blob: '0037ff' }, { int64: '9223372036854775806' }, { int64: '9223372036854775807' }];
  for (const [dir, table] of [[input.sourceDir, oldValue], [input.targetDir, newValue]]) {
    assert.deepEqual(readValues(dir, table, 'typeof(z),quote(z),typeof(x)'), [
      ['integer', '-7', 'integer'], ['real', '-2.5', 'real'],
      ['integer', '9223372036854775806', 'integer'], ['integer', '9223372036854775807', 'integer'],
      ['text', "'7'", 'text'], ['blob', "X'0037FF'", 'blob'],
    ]);
  }
  passes(input);
  for (const [index, key] of keys.entries()) {
    rejects({ ...input, manifest: input.manifest.filter((_, i) => i !== index) },
      ['SOURCE_MISSING', { ...oldValue, pk: [key] }]);
    passes(input);
  }
  execute(input.targetDir, newValue.db, 'UPDATE test SET x=9223372036854775806 WHERE z=9223372036854775807');
  rejects(input, ['CONTENT_MISMATCH', { ...newValue, pk: [keys[5]] }]);
  execute(input.targetDir, newValue.db, 'UPDATE test SET x=z WHERE z=9223372036854775807');
  passes(input);
});

test('M01 不接受能强转为数值的对象充当主键', t => {
  const input = valueSample(t, '(7,3)', [7]);
  passes(input);
  for (const value of [{ valueOf: () => 7 }, { real: '7' }, { real: 7, other: 1 }]) {
    const source = { ...oldValue, pk: [value] };
    assert.throws(() => reconcileMigration({ ...input, manifest: [{ ...input.manifest[0], source }] }),
      /INVALID_RECONCILIATION_VALUE/);
    passes(input);
  }
});

for (const [encoding, valid, invalid] of [
  ['UTF-8', 'E4B8AD00E5AD97EFBFBD', 'E4B8AD00E5AD97FF'],
  ['UTF-16le', '2D4E0000575BFDFF', '2D4E0000575B00D8'],
  ['UTF-16be', '4E2D00005B57FFFD', '4E2D00005B57D800'],
]) {
  for (const side of ['source', 'target']) {
    test(`M01 ${side} 的 ${encoding} 文本可含中文、NUL 和替换字符，但不可静默替换坏字节`, t => {
      const input = valueSample(t, `(7,CAST(X'${valid}' AS TEXT))`, [7], encoding);
      const dir = side === 'source' ? input.sourceDir : input.targetDir;
      const table = side === 'source' ? oldValue : newValue;
      const physical = () => readValues(dir, table, 'typeof(x),hex(CAST(x AS BLOB))');
      assert.deepEqual(physical(), [['text', valid]]);
      assert.deepEqual(readValues(dir, table, 'x'), [['中\0字\uFFFD']]);
      passes(input);
      execute(dir, table.db, `UPDATE test SET x=CAST(X'${invalid}' AS TEXT)`);
      assert.deepEqual(physical(), [['text', invalid]]);
      try {
        const result = check(input);
        assert.equal(result.ok, false);
        assert.ok(result.differenceCount > 0);
        assert.ok(result.issues.some(issue => issue.code === 'TEXT_NOT_LOSSLESS' && issue.column === 'x' &&
          isDeepStrictEqual(issue[side], { ...table, pk: [7] })), JSON.stringify(result.issues));
        assert.doesNotMatch(JSON.stringify(result), new RegExp(`中|字|${valid}|${invalid}`, 'i'));
      } finally {
        execute(dir, table.db, `UPDATE test SET x=CAST(X'${valid}' AS TEXT)`);
        assert.deepEqual(physical(), [['text', valid]]);
        passes(input);
      }
    });
  }
}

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
