import { createHash } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, lstatSync, mkdtempDisposableSync, opendirSync, openSync, readSync, realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const slab = Buffer.allocUnsafe(64 * 1024);

function digestFile(file) {
  const hash = createHash('sha256');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let size = 0;
  try {
    for (let n; (n = readSync(fd, slab)) !== 0;) {
      hash.update(slab.subarray(0, n));
      size += n;
    }
  } finally {
    closeSync(fd);
  }
  return { sha256: hash.digest('hex'), size };
}

function checkPart(part) {
  if (!part || part === '.' || part === '..' || /[\\/\0]/.test(part) || /^[a-z]:/i.test(part)) {
    throw new Error('INVALID_RECONCILIATION_PATH');
  }
}

function entry(file) {
  const info = lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (info?.isSymbolicLink()) throw new Error('RECONCILIATION_LINK_NOT_ALLOWED');
  return info;
}

function contains(parent, child) {
  const tail = relative(parent, child);
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep);
}

export function separateRoots(sourceDir, targetDir) {
  const source = realpathSync.native(sourceDir);
  const target = realpathSync.native(targetDir);
  if (contains(source, target) || contains(target, source)) {
    const code = 'RECONCILIATION_PATH_OVERLAP';
    throw Object.assign(new Error(code), { code });
  }
  return [source, target];
}

export function* files(dir, pool) {
  let root = dir;
  for (const part of pool.split('/')) {
    checkPart(part);
    root = join(root, part);
    if (!entry(root)) return;
  }
  function* walk(folder, prefix) {
    const handle = opendirSync(folder);
    try {
      for (let item; (item = handle.readSync());) {
        checkPart(item.name);
        const full = join(folder, item.name);
        const path = prefix + item.name;
        if (item.isDirectory()) yield* walk(full, path + '/');
        else if (item.isFile()) yield { key: { pool, path }, ...digestFile(full) };
        else throw new Error('INVALID_RECONCILIATION_FILE');
      }
    } finally {
      handle.closeSync();
    }
  }
  yield* walk(root, '');
}

// 单独调用对账器时也只读停写快照。带 WAL 的库在隔离目录重建共享内存，不能改动原目录。
export function readSnapshot(stack, dir, names, roots, scratchParent = tmpdir()) {
  const databases = new Map();
  let scratch;
  for (const name of new Set(names)) {
    checkPart(name);
    const original = join(dir, name);
    const main = entry(original);
    const wal = entry(original + '-wal');
    if (!main?.isFile() || (wal && !wal.isFile())) throw new Error('INVALID_RECONCILIATION_DATABASE');
    let path = original;
    if (wal?.size) {
      if (!scratch) {
        const parent = realpathSync.native(scratchParent);
        if (roots.some(root => contains(root, parent))) throw new Error('RECONCILIATION_TEMP_OVERLAP');
        scratch = stack.use(mkdtempDisposableSync(join(parent, 'oc-v22-read-'))).path;
      }
      path = join(scratch, name);
      for (const suffix of ['', '-wal']) {
        const before = digestFile(original + suffix).sha256;
        copyFileSync(original + suffix, path + suffix, constants.COPYFILE_EXCL);
        if (digestFile(path + suffix).sha256 !== before) throw new Error('RECONCILIATION_SNAPSHOT_CHANGED');
      }
    }
    const uri = pathToFileURL(path).href + (wal?.size ? '?mode=ro' : '?mode=ro&immutable=1');
    const db = stack.use(new DatabaseSync(uri, { readOnly: true }));
    db.exec('PRAGMA cache_size=-4096; PRAGMA query_only=ON');
    databases.set(name, db);
  }
  return { dir, databases };
}

function identifier(table) {
  return '"' + table.replaceAll('"', '""') + '"';
}

function primaryKey(db, table) {
  return db.prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk').all(table).map(row => row.name);
}

export function inventory({ databases }) {
  const tables = [];
  for (const [db, handle] of databases) {
    for (const { name: table } of handle.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").iterate()) {
      const { n } = handle.prepare('SELECT COUNT(*) AS n FROM ' + identifier(table)).get();
      tables.push({ db, table, primaryKey: primaryKey(handle, table), count: n });
    }
  }
  return tables;
}

export function* rows({ databases }, { db, table }) {
  const handle = databases.get(db);
  const keys = primaryKey(handle, table);
  if (!keys.length) throw new Error('RECONCILIATION_PRIMARY_KEY_REQUIRED ' + db + '.' + table);
  const encoding = handle.prepare('PRAGMA encoding').get().encoding;
  const from = ' FROM ' + identifier(table);
  const names = handle.prepare('SELECT *' + from).columns().map(column => column.name);
  const rawText = names.map(identifier).map(name => `CASE WHEN typeof(${name})='text' THEN CAST(${name} AS BLOB) END`);
  const statement = handle.prepare('SELECT *, ' + rawText.join(', ') + from);
  statement.setReturnArrays(true);
  statement.setReadBigInts(true);
  for (const values of statement.iterate()) {
    const row = Object.create(null);
    const invalidText = [];
    for (const [i, name] of names.entries()) {
      const value = values[i];
      // 开启大整数读取后，SQLite 的 INTEGER 都是 bigint，只有 REAL 会读成 number。
      if (typeof value === 'bigint' && Number.isSafeInteger(Number(value))) row[name] = Number(value);
      else if (Number.isInteger(value)) row[name] = { real: value };
      else row[name] = value;
      if (typeof value === 'string') {
        const bytes = Buffer.from(value, encoding === 'UTF-8' ? 'utf8' : 'utf16le');
        if (encoding === 'UTF-16be') bytes.swap16();
        if (!bytes.equals(values[i + names.length])) invalidText.push(name);
      }
    }
    // 坏键不能用解码后的替换字符冒充合法来源。用原始键列的摘要定位，不回显损坏的内容。
    const pk = keys.map(name => invalidText.includes(name)
      ? 'sha256:' + createHash('sha256').update(values[names.length + names.indexOf(name)]).digest('hex')
      : row[name]);
    yield { key: { db, table, pk }, row, invalidText };
  }
}
