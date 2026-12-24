import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { files, readSnapshot, rows, separateRoots } from './v22-migrator-reconcile-io.mjs';

function scalar(value) {
  if (value === null || typeof value === 'string' || Number.isSafeInteger(value)) return value;
  if (Number.isFinite(value) && !Number.isInteger(value)) return value;
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : { int64: String(value) };
  if (value instanceof Uint8Array) return { blob: Buffer.from(value).toString('hex') };
  if (typeof value === 'object' && Object.hasOwn(value, 'real') && Object.keys(value).length === 1 &&
      Number.isInteger(value.real)) return { real: value.real };
  throw new Error('INVALID_RECONCILIATION_VALUE');
}

function encode(key) {
  if (typeof key?.pool === 'string' && typeof key.path === 'string') {
    return JSON.stringify({ pool: key.pool, path: key.path });
  }
  if (typeof key?.db !== 'string' || typeof key.table !== 'string' || !Array.isArray(key.pk) || !key.pk.length) {
    throw new Error('INVALID_RECONCILIATION_KEY');
  }
  return JSON.stringify({ db: key.db, table: key.table, pk: key.pk.map(scalar) });
}

function digest(row) {
  const fields = Object.keys(row).sort().map(name => [name, scalar(row[name])]);
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function validDisposition({ action, reason, targets }) {
  if (!Array.isArray(targets)) return false;
  if (action === 'map') return targets.length > 0;
  return ['discard', 'quarantine', 'tombstone'].includes(action) &&
    targets.length === 0 && typeof reason === 'string' && reason.trim().length > 0;
}

// 每条来源只有一个处置。独立推导的去向、写端登记的去向和实际落盘对象分开保存。
function buildIndex(index, issue) {
  index.exec(`
    PRAGMA cache_size=-4096;
    PRAGMA temp_store=FILE;
    CREATE TABLE original(source TEXT PRIMARY KEY, action TEXT, reason TEXT) WITHOUT ROWID;
    CREATE TABLE expected(source TEXT, target TEXT, digest TEXT, PRIMARY KEY(source,target)) WITHOUT ROWID;
    CREATE INDEX expected_by_target ON expected(target);
    CREATE TABLE disposition(source TEXT PRIMARY KEY, action TEXT, reason TEXT) WITHOUT ROWID;
    CREATE TABLE link(source TEXT, target TEXT, PRIMARY KEY(source,target)) WITHOUT ROWID;
    CREATE INDEX link_by_target ON link(target);
    CREATE TABLE actual(target TEXT PRIMARY KEY, digest TEXT) WITHOUT ROWID;
    BEGIN;
  `);
  const original = index.prepare('INSERT INTO original VALUES(?,?,?) ON CONFLICT DO NOTHING');
  const expected = index.prepare('INSERT INTO expected VALUES(?,?,?) ON CONFLICT DO NOTHING');
  const disposition = index.prepare('INSERT INTO disposition VALUES(?,?,?) ON CONFLICT DO NOTHING');
  const link = index.prepare('INSERT INTO link VALUES(?,?) ON CONFLICT DO NOTHING');
  const actual = index.prepare('INSERT INTO actual VALUES(?,?) ON CONFLICT DO NOTHING');

  function addSource(key, rule) {
    const source = encode(key);
    const valid = validDisposition(rule);
    if (!original.run(source, valid ? rule.action : null, valid ? rule.reason ?? null : null).changes) {
      issue('SOURCE_DUPLICATE', source);
    }
    if (!valid) {
      issue('DISPOSITION_INVALID', source);
      return;
    }
    for (const { key, content } of rule.targets) {
      const target = encode(key);
      const hash = key.pool ? content : digest(content);
      if (!expected.run(source, target, hash).changes) issue('MAPPING_MISMATCH', source, target);
    }
  }

  function register(item) {
    const source = encode(item.source);
    if (item.missingParent) {
      issue('SOURCE_UNKNOWN', source);
      return;
    }
    if (!validDisposition(item)) {
      issue('DISPOSITION_INVALID', source);
      return;
    }
    if (item.invalidDisposition) issue('DISPOSITION_INVALID', source);
    if (!disposition.run(source, item.action, item.reason ?? null).changes) {
      issue('SOURCE_DUPLICATE', source);
      return;
    }
    for (const key of item.targets) {
      const target = encode(key);
      if (!link.run(source, target).changes) issue('MAPPING_DUPLICATE', source, target);
    }
  }

  function addTarget(key, hash) {
    const target = encode(key);
    if (!actual.run(target, hash).changes) issue('TARGET_DUPLICATE', null, target);
  }
  return { addSource, register, addTarget };
}

function compare(index, issue) {
  index.exec('COMMIT');
  const checks = [
    ['SOURCE_MISSING', 'SELECT source FROM original LEFT JOIN disposition USING(source) WHERE disposition.source IS NULL'],
    ['SOURCE_UNKNOWN', 'SELECT source FROM disposition LEFT JOIN original USING(source) WHERE original.source IS NULL'],
    ['DISPOSITION_INVALID', `SELECT source FROM original o JOIN disposition d USING(source)
        WHERE o.action <> d.action OR o.reason IS NOT d.reason`],
    ['MAPPING_MISMATCH', `SELECT source,target FROM expected JOIN disposition USING(source)
        LEFT JOIN link USING(source,target) WHERE link.source IS NULL`],
    ['MAPPING_MISMATCH', `SELECT source,target FROM link LEFT JOIN expected USING(source,target)
        WHERE expected.source IS NULL`],
    ['TARGET_MISSING', 'SELECT source,target FROM expected LEFT JOIN actual USING(target) WHERE actual.target IS NULL'],
    ['TARGET_ORPHAN', `SELECT target FROM actual a WHERE NOT EXISTS (
        SELECT 1 FROM link JOIN expected USING(source,target) WHERE link.target=a.target)`],
    ['CONTENT_MISMATCH', 'SELECT source,target FROM expected JOIN actual USING(target) WHERE expected.digest <> actual.digest'],
  ];
  for (const [code, sql] of checks) {
    for (const { source, target } of index.prepare(sql).iterate()) {
      issue(code, source, target);
    }
  }
}

export function reconcileSnapshot({ source, target, policy, manifest }) {
  const started = performance.now();
  const issues = [];
  let differenceCount = 0;
  function issue(code, source, target, column) {
    differenceCount += 1;
    if (issues.length < 24) {
      const key = target && JSON.parse(target);
      issues.push({
        code: code === 'CONTENT_MISMATCH' && key?.pool ? 'FILE_MISMATCH' : code,
        ...(source && { source: JSON.parse(source) }),
        ...(key && { target: key }),
        ...(column !== undefined && { column }),
      });
    }
  }

  // 空文件名让 SQLite 在独立临时库缓存大集合，关闭后自动清理。
  using index = new DatabaseSync('');
  const { addSource, addTarget, register } = buildIndex(index, issue);
  const fileCounts = { source: {}, target: {} };
  function* scanPool(side, dir, pool) {
    let count = 0;
    let bytes = 0;
    for (const file of files(dir, pool)) {
      count++;
      bytes += file.size;
      yield file;
    }
    fileCounts[side][pool] = { count, bytes };
  }
  const targetPools = new Set(policy.targetPools);
  for (const { sourcePool, targetPool, expect } of policy.files ?? []) {
    if (targetPool) targetPools.add(targetPool);
    for (const file of scanPool('source', source.dir, sourcePool)) {
      const rule = expect ? expect(file) : {
        action: 'map',
        targets: [{ key: { pool: targetPool, path: file.key.path }, content: file.sha256 }],
      };
      addSource(file.key, rule);
    }
  }
  for (const scope of policy.sources ?? []) {
    for (const { key, row, invalidText } of rows(source, scope)) {
      for (const column of invalidText) issue('TEXT_NOT_LOSSLESS', encode(key), null, column);
      addSource(key, scope.expect(row));
    }
  }
  for (const item of manifest) register(item);
  for (const scope of policy.targets ?? []) {
    for (const { key, row, invalidText } of rows(target, scope)) {
      for (const column of invalidText) issue('TEXT_NOT_LOSSLESS', null, encode(key), column);
      addTarget(key, digest(row));
    }
  }
  for (const pool of targetPools) {
    for (const file of scanPool('target', target.dir, pool)) addTarget(file.key, file.sha256);
  }

  compare(index, issue);
  return {
    ok: differenceCount === 0,
    differenceCount,
    issues,
    fileCounts,
    checkedSources: index.prepare('SELECT count(*) AS n FROM original').get().n,
    checkedTargets: index.prepare('SELECT count(*) AS n FROM actual').get().n,
    elapsedMs: performance.now() - started,
  };
}

export function reconcileMigration({ sourceDir, targetDir, manifest, policy }) {
  if (!policy?.sources?.length && !policy?.targets?.length && !policy?.files?.length) {
    const code = 'EMPTY_RECONCILIATION_SCOPE';
    throw Object.assign(new Error(code), { code });
  }
  using stack = new DisposableStack();
  const roots = separateRoots(sourceDir, targetDir);
  const source = readSnapshot(stack, roots[0], (policy.sources ?? []).map(scope => scope.db), roots);
  const target = readSnapshot(stack, roots[1], (policy.targets ?? []).map(scope => scope.db), roots);
  return reconcileSnapshot({ source, target, manifest, policy });
}
