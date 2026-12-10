'use strict';
/**
 * Zero-C++-Compilation `better-sqlite3` Compatible Adapter & Managed SQLite Lifecycle Primitives
 *
 * Primary Engine: Node.js 22.5+ / 24+ built-in `node:sqlite` (`DatabaseSync`),
 * which ships compiled directly inside official `node.exe` / `node` binaries —
 * requiring ZERO `node-gyp`, ZERO Visual Studio C++ Build Tools, and ZERO GitHub
 * binary downloads on Windows, macOS, and Linux.
 *
 * Fallback Engine: Prebuilt N-API SQLite addon (for older Node 18/20 runtimes).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

class SqliteError extends Error {
  constructor(message, code = 'SQLITE_ERROR') {
    super(message);
    this.name = 'SqliteError';
    this.code = code;
  }
}

const activeDatabaseHandles = new Set();

function isMemorySqliteTarget(target) {
  const s = String(target);
  return (
    s === ':memory:' ||
    s.startsWith('file::memory:') ||
    (s.startsWith('file:') && /[?&]mode=memory(?:&|$)/.test(s))
  );
}

function resolveSqliteFsPath(target) {
  const s = String(target);
  if (isMemorySqliteTarget(s)) return null;
  if (s.startsWith('file:')) {
    const cleanUri = s.split('?', 1)[0];
    if (cleanUri.startsWith('file:///') || cleanUri.startsWith('file://localhost/')) {
      return path.resolve(fileURLToPath(cleanUri));
    }
    return path.resolve(decodeURIComponent(cleanUri.slice('file:'.length)));
  }
  return path.resolve(s);
}

function normalizeConnectionKey(target) {
  const s = String(target);
  if (s === ':memory:' || s === 'file::memory:') return null;
  if (isMemorySqliteTarget(s)) {
    const base = s.split('?', 1)[0];
    return /[?&]cache=shared(?:&|$)/.test(s) ? `mem-shared:${base}` : null;
  }
  const fsPath = resolveSqliteFsPath(s);
  if (!fsPath) return null;
  return process.platform === 'win32' ? fsPath.toLowerCase() : fsPath;
}

function registerOpenHandle(db) {
  activeDatabaseHandles.add(db);
}

function unregisterOpenHandle(db) {
  activeDatabaseHandles.delete(db);
}

function countOpenConnections(dbPath) {
  const targetKey = normalizeConnectionKey(dbPath);
  if (!targetKey) return 0;
  let count = 0;
  for (const handle of activeDatabaseHandles) {
    if (handle.open && normalizeConnectionKey(handle.name) === targetKey) {
      count += 1;
    }
  }
  return count;
}

function mapNodeSqliteError(err) {
  if (!err || typeof err !== 'object') return err;
  if (err instanceof SqliteError) return err;
  const msg = String(err.message || err);
  let code = 'SQLITE_ERROR';
  if (typeof err.errstr === 'string' && err.errstr.includes('constraint')) {
    code = msg.includes('UNIQUE') ? 'SQLITE_CONSTRAINT_UNIQUE' : 'SQLITE_CONSTRAINT';
  } else if (msg.includes('UNIQUE constraint failed')) {
    code = 'SQLITE_CONSTRAINT_UNIQUE';
  } else if (msg.includes('FOREIGN KEY constraint failed')) {
    code = 'SQLITE_CONSTRAINT_FOREIGNKEY';
  } else if (msg.includes('NOT NULL constraint failed')) {
    code = 'SQLITE_CONSTRAINT_NOTNULL';
  } else if (msg.includes('CHECK constraint failed')) {
    code = 'SQLITE_CONSTRAINT_CHECK';
  } else if (msg.includes('constraint failed')) {
    code = 'SQLITE_CONSTRAINT';
  } else if (msg.includes('database is locked') || msg.includes('busy')) {
    code = 'SQLITE_BUSY';
  } else if (msg.includes('attempt to write a readonly database')) {
    code = 'SQLITE_READONLY';
  } else if (msg.includes('unable to open database')) {
    code = 'SQLITE_CANTOPEN';
  }
  const wrapped = new SqliteError(msg, code);
  wrapped.cause = err;
  return wrapped;
}

function isPlainNamedParamObject(val) {
  if (val === null || typeof val !== 'object') return false;
  if (Array.isArray(val) || ArrayBuffer.isView(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function sanitizeBindValue(val) {
  if (val === undefined) return null;
  return val;
}

function normalizeBindArgs(params) {
  let list = params;
  if (list.length === 1 && Array.isArray(list[0])) {
    list = list[0];
  }
  return list.map((item) => {
    if (isPlainNamedParamObject(item)) {
      const clean = {};
      for (const k of Object.keys(item)) {
        clean[k] = sanitizeBindValue(item[k]);
      }
      return clean;
    }
    return sanitizeBindValue(item);
  });
}

function normalizeColumnValue(val) {
  if (val instanceof Uint8Array && !Buffer.isBuffer(val)) {
    return Buffer.from(val.buffer, val.byteOffset, val.byteLength);
  }
  if (typeof val === 'bigint' && val <= BigInt(Number.MAX_SAFE_INTEGER) && val >= BigInt(Number.MIN_SAFE_INTEGER)) {
    return Number(val);
  }
  return val;
}

function formatResultRow(rawRow, mode) {
  if (rawRow === undefined || rawRow === null) return undefined;
  if (mode === 1) {
    if (Array.isArray(rawRow)) return normalizeColumnValue(rawRow[0]);
    const keys = Object.keys(rawRow);
    return keys.length > 0 ? normalizeColumnValue(rawRow[keys[0]]) : undefined;
  }
  if (mode === 2) {
    if (Array.isArray(rawRow)) return rawRow.map(normalizeColumnValue);
    return Object.keys(rawRow).map((k) => normalizeColumnValue(rawRow[k]));
  }
  const out = {};
  for (const k of Object.keys(rawRow)) {
    out[k] = normalizeColumnValue(rawRow[k]);
  }
  return out;
}

function loadBackendDriver() {
  if (globalThis.__TEST_NODE_SQLITE__) {
    return { kind: 'node-sqlite', mod: globalThis.__TEST_NODE_SQLITE__ };
  }
  try {
    const mod = require('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      return { kind: 'node-sqlite', mod };
    }
  } catch {
    // Node < 22.5 does not have built-in `node:sqlite`
  }

  const addonCandidates = [
    process.env.OWNCLASS_SQLITE_ADDON,
    '/home/spark/.local/native-addons/better_sqlite3_v2.node',
  ].filter(Boolean);
  for (const p of addonCandidates) {
    if (fs.existsSync(p)) {
      return { kind: 'custom-addon', addon: require(p) };
    }
  }

  throw new Error(
    `当前 Node.js 版本 (${process.version}) 未包含内置 node:sqlite 模块。请使用 Node.js 22.5+ 或 Node.js 24 LTS 版本运行（官网安装包开箱即用，无需安装 Visual Studio C++）。`
  );
}

let txSavepointSeq = 0;

function createNodeSqliteDatabaseClass(DatabaseSync) {
  class NodeSqliteStatement {
    constructor(db, rawStmt, source) {
      this.database = db;
      this._stmt = rawStmt;
      this.source = source;
      this._mode = 0;
      if (typeof this._stmt.setAllowBareNamedParameters === 'function') {
        this._stmt.setAllowBareNamedParameters(true);
      }
    }

    pluck(toggle = true) {
      this._mode = toggle ? 1 : 0;
      if (typeof this._stmt.setReturnArrays === 'function') {
        this._stmt.setReturnArrays(false);
      }
      return this;
    }

    raw(toggle = true) {
      this._mode = toggle ? 2 : 0;
      if (typeof this._stmt.setReturnArrays === 'function') {
        this._stmt.setReturnArrays(Boolean(toggle));
      }
      return this;
    }

    run(...params) {
      if (!this.database.open) throw new TypeError('The database connection is not open');
      try {
        const args = normalizeBindArgs(params);
        const res = this._stmt.run(...args);
        const lastId = res.lastInsertRowid;
        return {
          changes: Number(res.changes ?? 0),
          lastInsertRowid:
            typeof lastId === 'bigint' &&
            lastId <= BigInt(Number.MAX_SAFE_INTEGER) &&
            lastId >= BigInt(Number.MIN_SAFE_INTEGER)
              ? Number(lastId)
              : (lastId ?? 0),
        };
      } catch (err) {
        throw mapNodeSqliteError(err);
      }
    }

    get(...params) {
      if (!this.database.open) throw new TypeError('The database connection is not open');
      try {
        const args = normalizeBindArgs(params);
        const row = this._stmt.get(...args);
        return formatResultRow(row, this._mode);
      } catch (err) {
        throw mapNodeSqliteError(err);
      }
    }

    all(...params) {
      if (!this.database.open) throw new TypeError('The database connection is not open');
      try {
        const args = normalizeBindArgs(params);
        const rows = this._stmt.all(...args);
        return rows.map((r) => formatResultRow(r, this._mode));
      } catch (err) {
        throw mapNodeSqliteError(err);
      }
    }

    *iterate(...params) {
      if (!this.database.open) throw new TypeError('The database connection is not open');
      if (typeof this._stmt.iterate === 'function') {
        let iter;
        try {
          const args = normalizeBindArgs(params);
          iter = this._stmt.iterate(...args);
        } catch (err) {
          throw mapNodeSqliteError(err);
        }
        for (const r of iter) {
          yield formatResultRow(r, this._mode);
        }
      } else {
        const rows = this.all(...params);
        for (const r of rows) yield r;
      }
    }
  }

  class Database {
    constructor(filename = ':memory:', options = {}) {
      this.name = String(filename);
      this.readonly = Boolean(options && options.readonly);
      this.memory = isMemorySqliteTarget(this.name);
      this._txActive = false;

      if (options && options.fileMustExist && !this.memory && !this.name.startsWith('file:')) {
        if (!fs.existsSync(this.name)) {
          throw new SqliteError(`Database file does not exist: ${this.name}`, 'SQLITE_CANTOPEN');
        }
      }

      try {
        this._raw = new DatabaseSync(this.name, {
          open: true,
          readOnly: this.readonly,
        });
        this.open = true;
        registerOpenHandle(this);
        if (!this.readonly) {
          const timeoutMs = Number(options?.timeout ?? 5000);
          if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
            try {
              this._raw.exec(`PRAGMA busy_timeout = ${Math.floor(timeoutMs)}`);
            } catch {}
          }
        }
      } catch (err) {
        unregisterOpenHandle(this);
        throw mapNodeSqliteError(err);
      }
    }

    get inTransaction() {
      if (!this.open) return false;
      if (typeof this._raw.isTransaction === 'boolean') {
        return this._raw.isTransaction;
      }
      return this._txActive;
    }

    prepare(sql) {
      if (!this.open) throw new TypeError('The database connection is not open');
      try {
        const rawStmt = this._raw.prepare(String(sql));
        return new NodeSqliteStatement(this, rawStmt, String(sql));
      } catch (err) {
        throw mapNodeSqliteError(err);
      }
    }

    exec(sql) {
      if (!this.open) throw new TypeError('The database connection is not open');
      const str = String(sql);
      try {
        this._raw.exec(str);
        const upper = str.trim().toUpperCase();
        if (/^BEGIN\b/.test(upper)) this._txActive = true;
        else if (/^(COMMIT|END|ROLLBACK)\b/.test(upper) && !upper.includes('TO SAVEPOINT') && !upper.includes('TO SP_')) {
          this._txActive = false;
        }
        return this;
      } catch (err) {
        throw mapNodeSqliteError(err);
      }
    }

    pragma(source, options = {}) {
      if (!this.open) throw new TypeError('The database connection is not open');
      const cleaned = String(source).trim().replace(/;+$/, '');
      const stmt = this.prepare(`PRAGMA ${cleaned}`);
      if (options && options.simple) {
        return stmt.pluck(true).get();
      }
      return stmt.all();
    }

    transaction(fn) {
      if (typeof fn !== 'function') throw new TypeError('Expected first argument to be a function');
      const db = this;
      const makeRunner = (beginSql) =>
        function (...args) {
          if (db.inTransaction) {
            const sp = `sp_bs3_${++txSavepointSeq}`;
            db.exec(`SAVEPOINT ${sp}`);
            try {
              const ret = fn.apply(this, args);
              db.exec(`RELEASE SAVEPOINT ${sp}`);
              return ret;
            } catch (err) {
              if (db.inTransaction) {
                try {
                  db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
                } catch {}
              }
              throw err;
            }
          } else {
            db.exec(beginSql);
            try {
              const ret = fn.apply(this, args);
              if (db.inTransaction) db.exec('COMMIT');
              return ret;
            } catch (err) {
              if (db.inTransaction) {
                try {
                  db.exec('ROLLBACK');
                } catch {}
              }
              throw err;
            }
          }
        };
      const def = makeRunner('BEGIN');
      def.default = def;
      def.deferred = makeRunner('BEGIN DEFERRED');
      def.immediate = makeRunner('BEGIN IMMEDIATE');
      def.exclusive = makeRunner('BEGIN EXCLUSIVE');
      def.database = db;
      return def;
    }

    async backup(destinationFile) {
      if (!this.open) throw new TypeError('The database connection is not open');
      const dst = String(destinationFile);
      if (fs.existsSync(dst)) fs.rmSync(dst, { force: true });
      const escaped = dst.replace(/'/g, "''");
      this.exec(`VACUUM INTO '${escaped}'`);
      return { totalPages: 1, remainingPages: 0 };
    }

    close() {
      if (this.open) {
        try {
          this._raw.close();
        } finally {
          this.open = false;
          this._txActive = false;
          unregisterOpenHandle(this);
        }
      }
      return this;
    }
  }

  Database.SqliteError = SqliteError;
  return Database;
}

function createCustomAddonDatabaseClass(addon) {
  class AddonStatement {
    constructor(db, handle, source) {
      this.database = db;
      this._handle = handle;
      this.source = source;
      this._mode = 0;
    }
    pluck(toggle = true) { this._mode = toggle ? 1 : 0; return this; }
    raw(toggle = true) { this._mode = toggle ? 2 : 0; return this; }
    run(...params) { return addon.run(this._handle, params); }
    get(...params) { return addon.get(this._handle, params, this._mode); }
    all(...params) { return addon.all(this._handle, params, this._mode); }
    *iterate(...params) {
      for (const r of this.all(...params)) yield r;
    }
  }

  class Database {
    constructor(filename = ':memory:', options = {}) {
      this.name = String(filename);
      this.readonly = Boolean(options?.readonly);
      this.memory = isMemorySqliteTarget(this.name);
      if (options?.fileMustExist && !this.memory && !this.name.startsWith('file:')) {
        if (!fs.existsSync(this.name)) {
          throw new SqliteError(`Database file does not exist: ${this.name}`, 'SQLITE_CANTOPEN');
        }
      }
      this._handle = addon.open(this.name, this.readonly);
      this.open = true;
      registerOpenHandle(this);
      if (!this.readonly) {
        const timeoutMs = Number(options?.timeout ?? 5000);
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          try {
            addon.exec(this._handle, `PRAGMA busy_timeout = ${Math.floor(timeoutMs)}`);
          } catch {}
        }
      }
    }
    get inTransaction() {
      return this.open ? addon.inTx(this._handle) : false;
    }
    prepare(sql) {
      if (!this.open) throw new TypeError('The database connection is not open');
      return new AddonStatement(this, addon.prepare(this._handle, String(sql)), String(sql));
    }
    exec(sql) {
      if (!this.open) throw new TypeError('The database connection is not open');
      addon.exec(this._handle, String(sql));
      return this;
    }
    pragma(source, options = {}) {
      const cleaned = String(source).trim().replace(/;+$/, '');
      const stmt = this.prepare(`PRAGMA ${cleaned}`);
      return options?.simple ? stmt.pluck(true).get() : stmt.all();
    }
    transaction(fn) {
      const db = this;
      const makeRunner = (beginSql) =>
        function (...args) {
          if (db.inTransaction) {
            const sp = `sp_bs3_${++txSavepointSeq}`;
            db.exec(`SAVEPOINT ${sp}`);
            try {
              const ret = fn.apply(this, args);
              db.exec(`RELEASE SAVEPOINT ${sp}`);
              return ret;
            } catch (err) {
              if (db.inTransaction) db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
              throw err;
            }
          } else {
            db.exec(beginSql);
            try {
              const ret = fn.apply(this, args);
              if (db.inTransaction) db.exec('COMMIT');
              return ret;
            } catch (err) {
              if (db.inTransaction) {
                try { db.exec('ROLLBACK'); } catch {}
              }
              throw err;
            }
          }
        };
      const def = makeRunner('BEGIN');
      def.default = def;
      def.deferred = makeRunner('BEGIN DEFERRED');
      def.immediate = makeRunner('BEGIN IMMEDIATE');
      def.exclusive = makeRunner('BEGIN EXCLUSIVE');
      def.database = db;
      return def;
    }
    async backup(destinationFile) {
      const dst = String(destinationFile);
      if (fs.existsSync(dst)) fs.rmSync(dst, { force: true });
      this.exec(`VACUUM INTO '${dst.replace(/'/g, "''")}'`);
      return { totalPages: 1, remainingPages: 0 };
    }
    close() {
      if (this.open) {
        try {
          addon.close(this._handle);
        } finally {
          this.open = false;
          unregisterOpenHandle(this);
        }
      }
      return this;
    }
  }

  Database.SqliteError = SqliteError;
  return Database;
}

const backend = loadBackendDriver();
const DatabaseImpl =
  backend.kind === 'node-sqlite'
    ? createNodeSqliteDatabaseClass(backend.mod.DatabaseSync)
    : createCustomAddonDatabaseClass(backend.addon);

function assertValidDurabilityProfile(profile) {
  if (profile !== 'normal' && profile !== 'authority_full') {
    throw new TypeError(`Invalid SqliteDurabilityProfile: "${String(profile)}". Expected "normal" or "authority_full".`);
  }
}

function assertManagedDatabasePragmas(db, profile, expectedTimeoutMs = 5000) {
  assertValidDurabilityProfile(profile);
  if (!db || !db.open) {
    throw new Error('Managed SQLite database connection is not open.');
  }
  const isMem = isMemorySqliteTarget(db.name) || Boolean(db.memory);
  const expectedJournal = isMem ? 'memory' : 'wal';
  const expectedSync = profile === 'authority_full' ? 2 : 1;
  const expectedBusyTimeout = Math.floor(Number(expectedTimeoutMs));

  const actualJournal = String(db.pragma('journal_mode', { simple: true }) ?? '').toLowerCase();
  if (actualJournal !== expectedJournal) {
    throw new Error(`Managed SQLite PRAGMA journal_mode mismatch for "${db.name}": expected "${expectedJournal}", got "${actualJournal}"`);
  }
  const actualFk = Number(db.pragma('foreign_keys', { simple: true }));
  if (actualFk !== 1) {
    throw new Error(`Managed SQLite PRAGMA foreign_keys mismatch for "${db.name}": expected 1, got ${String(actualFk)}`);
  }
  const actualBusy = Number(db.pragma('busy_timeout', { simple: true }));
  if (actualBusy !== expectedBusyTimeout) {
    throw new Error(`Managed SQLite PRAGMA busy_timeout mismatch for "${db.name}": expected ${expectedBusyTimeout}, got ${String(actualBusy)}`);
  }
  const actualSync = Number(db.pragma('synchronous', { simple: true }));
  if (actualSync !== expectedSync) {
    throw new Error(`Managed SQLite PRAGMA synchronous mismatch for "${db.name}" (${profile}): expected ${expectedSync}, got ${String(actualSync)}`);
  }
}

function openManagedDatabase(dbPath, profile, options = {}) {
  assertValidDurabilityProfile(profile);
  const target = String(dbPath);
  const fsPath = resolveSqliteFsPath(target);
  if (fsPath) {
    fs.mkdirSync(path.dirname(fsPath), { recursive: true });
  }
  const timeoutMs = Math.floor(Number(options?.timeout ?? 5000));
  const db = new DatabaseImpl(target, {
    ...(options?.fileMustExist ? { fileMustExist: true } : {}),
    timeout: timeoutMs,
  });
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma(`busy_timeout = ${timeoutMs}`);
    db.pragma(`synchronous = ${profile === 'authority_full' ? 'FULL' : 'NORMAL'}`);
    assertManagedDatabasePragmas(db, profile, timeoutMs);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {}
    throw err;
  }
}

function removeFileAndSidecars(basePath) {
  for (const suffix of ['', '-wal', '-shm']) {
    const candidate = `${basePath}${suffix}`;
    if (fs.existsSync(candidate)) {
      fs.rmSync(candidate, { force: true });
    }
  }
}

function removeSidecarsOnly(basePath) {
  for (const suffix of ['-wal', '-shm']) {
    const candidate = `${basePath}${suffix}`;
    if (fs.existsSync(candidate)) {
      fs.rmSync(candidate, { force: true });
    }
  }
}

function fsyncDirectoryBestEffort(dirPath) {
  let dirFd;
  try {
    dirFd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(dirFd);
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : undefined;
    if (code !== 'EINVAL' && code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EBADF' && code !== 'EISDIR') {
      throw err;
    }
  } finally {
    if (dirFd !== undefined) {
      try {
        fs.closeSync(dirFd);
      } catch {}
    }
  }
}

function atomicReplaceDbFile(options) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('atomicReplaceDbFile requires an options object.');
  }
  const {
    targetDbPath,
    sourceFilePath,
    activeDb = null,
    closeActive,
    profile,
    timeout = 5000,
    reopenWith,
    selectDb,
  } = options;

  assertValidDurabilityProfile(profile);
  const resolvedTargetPath = resolveSqliteFsPath(targetDbPath);
  if (!resolvedTargetPath) {
    throw new Error(`Cannot atomically replace in-memory SQLite target: "${String(targetDbPath)}"`);
  }
  const resolvedSourcePath = resolveSqliteFsPath(sourceFilePath);
  if (!resolvedSourcePath || !fs.existsSync(resolvedSourcePath)) {
    throw new Error(`SQLite replacement source file does not exist: "${String(sourceFilePath)}"`);
  }
  const sourceStat = fs.statSync(resolvedSourcePath);
  if (!sourceStat.isFile()) {
    throw new Error(`SQLite replacement source is not a regular file: "${resolvedSourcePath}"`);
  }
  const sourceWalPath = `${resolvedSourcePath}-wal`;
  if (fs.existsSync(sourceWalPath) && fs.statSync(sourceWalPath).size > 0) {
    throw new Error(
      `Refusing uncheckpointed SQLite replacement source with non-empty WAL sidecar: "${sourceWalPath}". Produce a self-contained backup first.`,
    );
  }

  const targetDir = path.dirname(resolvedTargetPath);
  fs.mkdirSync(targetDir, { recursive: true });

  // Step 1: Build sibling staging copy, run readonly quick_check === 'ok', and fsync staging fd BEFORE touching live DB.
  const stagingPath = `${resolvedTargetPath}.stage-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.copyFileSync(resolvedSourcePath, stagingPath);
    let probe;
    try {
      probe = new DatabaseImpl(stagingPath, { readonly: true, fileMustExist: true });
      const check = probe.pragma('quick_check', { simple: true });
      if (check !== 'ok') {
        throw new Error(`SQLite staging quick_check failed for "${resolvedSourcePath}": ${String(check)}`);
      }
    } finally {
      if (probe) probe.close();
      removeSidecarsOnly(stagingPath);
    }

    let stageFd;
    try {
      stageFd = fs.openSync(stagingPath, 'r+');
      fs.fsyncSync(stageFd);
    } finally {
      if (stageFd !== undefined) fs.closeSync(stageFd);
    }
  } catch (err) {
    removeFileAndSidecars(stagingPath);
    throw err;
  }

  // Step 2: Fold active DB WAL via wal_checkpoint(TRUNCATE) (asserting busy === 0 and no sibling handles) and close activeDb.
  const targetKey = normalizeConnectionKey(resolvedTargetPath);
  try {
    for (const handle of activeDatabaseHandles) {
      if (handle.open && handle !== activeDb && normalizeConnectionKey(handle.name) === targetKey) {
        throw new Error(
          `Cannot replace "${resolvedTargetPath}" while a concurrent in-process SQLite connection remains open.`,
        );
      }
    }
    if (activeDb && activeDb.open) {
      if (activeDb.inTransaction) {
        throw new Error(`Cannot replace "${resolvedTargetPath}" while activeDb has an open transaction.`);
      }
      const ckRows = activeDb.pragma('wal_checkpoint(TRUNCATE)');
      const firstRow = Array.isArray(ckRows) ? ckRows[0] : undefined;
      if (firstRow && typeof firstRow.busy === 'number' && firstRow.busy !== 0) {
        throw new Error(
          `SQLite wal_checkpoint(TRUNCATE) busy (${firstRow.busy}) on "${resolvedTargetPath}"; refusing unsafe truncation while concurrent reader/writer holds lock.`,
        );
      }
    }
  } catch (err) {
    removeFileAndSidecars(stagingPath);
    throw err;
  }

  try {
    if (typeof closeActive === 'function') {
      closeActive();
    } else if (activeDb && activeDb.open) {
      activeDb.close();
    }
    if (activeDb && activeDb.open) {
      throw new Error(`closeActive callback failed to close active SQLite handle for "${resolvedTargetPath}".`);
    }

    // Step 3: Atomic rename over main DB file.
    fs.renameSync(stagingPath, resolvedTargetPath);
  } catch (err) {
    removeFileAndSidecars(stagingPath);
    throw err;
  }

  // Step 4: Immediately after renameSync and BEFORE opening the new connection, purge any residual -wal / -shm sidecars.
  removeSidecarsOnly(resolvedTargetPath);

  // Step 5: Directory fsync (ignoring EINVAL/EPERM) and reopen managed connection with original SqliteDurabilityProfile.
  fsyncDirectoryBestEffort(targetDir);

  if (typeof reopenWith === 'function') {
    const reopened = reopenWith();
    const reopenedDb = typeof selectDb === 'function' ? selectDb(reopened) : reopened;
    assertManagedDatabasePragmas(reopenedDb, profile, timeout);
    return reopened;
  }
  return openManagedDatabase(targetDbPath, profile, { timeout });
}

function runForeignKeySafeTableRebuild(db, rebuildFn) {
  if (!db || !db.open) {
    throw new Error('runForeignKeySafeTableRebuild requires an open SQLite database connection.');
  }
  if (typeof rebuildFn !== 'function') {
    throw new TypeError('runForeignKeySafeTableRebuild requires a rebuildFn callback.');
  }
  if (db.inTransaction) {
    throw new Error(
      'runForeignKeySafeTableRebuild must be invoked outside any open transaction (PRAGMA foreign_keys = OFF is a silent no-op inside a transaction).',
    );
  }

  db.pragma('foreign_keys = OFF');
  const fkOff = Number(db.pragma('foreign_keys', { simple: true }));
  if (fkOff !== 0) {
    throw new Error(`Failed to disable PRAGMA foreign_keys before table rebuild (got ${String(fkOff)}).`);
  }

  try {
    return db
      .transaction(() => {
        const result = rebuildFn(db);
        const fkErrors = db.pragma('foreign_key_check');
        if (Array.isArray(fkErrors) && fkErrors.length > 0) {
          throw new Error(
            `Foreign key integrity check failed after table rebuild (${fkErrors.length} violation(s)): ${JSON.stringify(fkErrors[0])}`,
          );
        }
        return result;
      })
      .immediate();
  } finally {
    if (db.open) {
      db.pragma('foreign_keys = ON');
      const fkOn = Number(db.pragma('foreign_keys', { simple: true }));
      if (fkOn !== 1) {
        throw new Error(`Failed to re-enable PRAGMA foreign_keys = ON after table rebuild (got ${String(fkOn)}).`);
      }
    }
  }
}

DatabaseImpl.openManagedDatabase = openManagedDatabase;
DatabaseImpl.assertManagedDatabasePragmas = assertManagedDatabasePragmas;
DatabaseImpl.atomicReplaceDbFile = atomicReplaceDbFile;
DatabaseImpl.runForeignKeySafeTableRebuild = runForeignKeySafeTableRebuild;
DatabaseImpl.countOpenConnections = countOpenConnections;

module.exports = DatabaseImpl;
module.exports.default = DatabaseImpl;
module.exports.Database = DatabaseImpl;
module.exports.SqliteError = SqliteError;
module.exports.openManagedDatabase = openManagedDatabase;
module.exports.assertManagedDatabasePragmas = assertManagedDatabasePragmas;
module.exports.atomicReplaceDbFile = atomicReplaceDbFile;
module.exports.runForeignKeySafeTableRebuild = runForeignKeySafeTableRebuild;
module.exports.countOpenConnections = countOpenConnections;
module.exports.__createNodeSqliteDatabaseClass = createNodeSqliteDatabaseClass;
module.exports.__createCustomAddonDatabaseClass = createCustomAddonDatabaseClass;
