'use strict';
/**
 * Zero-C++-Compilation `better-sqlite3` Compatible Adapter
 *
 * Primary Engine: Node.js 22.5+ / 24+ built-in `node:sqlite` (`DatabaseSync`),
 * which ships compiled directly inside official `node.exe` / `node` binaries —
 * requiring ZERO `node-gyp`, ZERO Visual Studio C++ Build Tools, and ZERO GitHub
 * binary downloads on Windows, macOS, and Linux.
 *
 * Fallback Engine: Prebuilt N-API SQLite addon (for older Node 18/20 runtimes).
 */
const fs = require('node:fs');

class SqliteError extends Error {
  constructor(message, code = 'SQLITE_ERROR') {
    super(message);
    this.name = 'SqliteError';
    this.code = code;
  }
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
    // pluck(true): first column scalar
    if (Array.isArray(rawRow)) return normalizeColumnValue(rawRow[0]);
    const keys = Object.keys(rawRow);
    return keys.length > 0 ? normalizeColumnValue(rawRow[keys[0]]) : undefined;
  }
  if (mode === 2) {
    // raw(true): array of column values
    if (Array.isArray(rawRow)) return rawRow.map(normalizeColumnValue);
    return Object.keys(rawRow).map((k) => normalizeColumnValue(rawRow[k]));
  }
  // mode === 0: standard Object.prototype plain object (critical: node:sqlite returns null-prototype objects!)
  const out = {};
  for (const k of Object.keys(rawRow)) {
    out[k] = normalizeColumnValue(rawRow[k]);
  }
  return out;
}

function loadBackendDriver() {
  // Allow unit tests to inject a mock `node:sqlite` module via globalThis.__TEST_NODE_SQLITE__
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
      this._mode = 0; // 0 = object, 1 = pluck, 2 = raw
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
      this.memory = this.name === ':memory:' || this.name.startsWith('file::memory:');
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
        if (!this.readonly) {
          const timeoutMs = Number(options?.timeout ?? 5000);
          if (timeoutMs > 0) {
            try {
              this._raw.exec(`PRAGMA busy_timeout = ${Math.floor(timeoutMs)}`);
            } catch {}
          }
        }
      } catch (err) {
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
      this.memory = this.name === ':memory:' || this.name.startsWith('file::memory:');
      if (options?.fileMustExist && !this.memory && !this.name.startsWith('file:')) {
        if (!fs.existsSync(this.name)) {
          throw new SqliteError(`Database file does not exist: ${this.name}`, 'SQLITE_CANTOPEN');
        }
      }
      this._handle = addon.open(this.name, this.readonly);
      this.open = true;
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
        addon.close(this._handle);
        this.open = false;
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

module.exports = DatabaseImpl;
module.exports.default = DatabaseImpl;
module.exports.Database = DatabaseImpl;
module.exports.SqliteError = SqliteError;
module.exports.__createNodeSqliteDatabaseClass = createNodeSqliteDatabaseClass;
