import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import SQLite from 'better-sqlite3';

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function segment(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,199}$/.test(s)) fail('INVALID_PATH');
  return s;
}

export function computeLegacyOwnerKeyHash(legacyNamespaceId, legacySubjectId) {
  if (
    typeof legacyNamespaceId !== 'string' ||
    typeof legacySubjectId !== 'string' ||
    !legacyNamespaceId.length ||
    !legacySubjectId.length ||
    legacyNamespaceId.includes('\0') ||
    legacySubjectId.includes('\0')
  ) {
    fail('INVALID_SCOPE');
  }
  return createHash('sha256').update(`${legacyNamespaceId}\0${legacySubjectId}`, 'utf8').digest('hex');
}

function decode(r) {
  const kind = r.scope_kind;
  switch (kind) {
    case 'run':
      return { kind, runId: segment(r.run_id) };
    case 'subject':
      if (!Number.isSafeInteger(r.erased_through_seq) || r.erased_through_seq < 0) fail('INVALID_SCOPE');
      return { kind, learnerOpaqueId: segment(r.learner_opaque_id), erasedThroughSeq: r.erased_through_seq };
    case 'entity':
      return { kind, entityId: segment(r.entity_id) };
    case 'space':
      return { kind, spaceId: segment(r.space_id) };
    default:
      fail('INVALID_SCOPE');
  }
}

function list(db) {
  const hasTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='erasure_ledger'")
    .get();
  if (!hasTable) return [];
  return db
    .prepare('SELECT * FROM erasure_ledger ORDER BY erasure_seq')
    .all()
    .map((r) => ({
      erasureSeq: r.erasure_seq,
      namespaceId: r.namespace_id,
      eraseOpId: r.erase_op_id,
      scope: decode(r),
      requiredParticipants: JSON.parse(r.required_participants_json),
      acceptedAtMs: r.accepted_at_ms,
    }));
}

function listMemoTombstones(db) {
  const hasMemoKeys = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_memo_client_keys'")
    .get();
  if (!hasMemoKeys) return [];
  const cols = new Set(db.prepare('PRAGMA table_info(host_memo_client_keys)').all().map((c) => c.name));
  if (cols.has('namespace_id')) {
    return db
      .prepare(
        "SELECT namespace_id, owner_account_id, client_memo_key, memo_id, state FROM host_memo_client_keys WHERE state IN ('deleted','erased') ORDER BY rowid",
      )
      .all();
  }
  return db
    .prepare(
      "SELECT client_id_hash, owner_key_hash, memo_id, memo_seq, origin_erasure_seq, state FROM host_memo_client_keys WHERE state IN ('deleted','erased') ORDER BY rowid",
    )
    .all();
}

export function inspectLegacy(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return list(db);
  } finally {
    db.close();
  }
}

export function inspectLegacyMemoTombstones(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return listMemoTombstones(db);
  } finally {
    db.close();
  }
}

/**
 * Atomically upgrades a legacy V3 authority.db (`CHECK (scope_kind IN ('run','subject'))`)
 * to v2.2 4-scope `erasure_ledger` (`application_id = 22001`) ONLY upon cutover to new writes,
 * preserving every existing row, `erasure_seq` monotonic watermark, and companion tables intact.
 */
export function cutoverLegacyAuthority(authorityDbPath, workspaceDbPath = null) {
  const resolvedWs = workspaceDbPath ?? join(dirname(authorityDbPath), 'workspace.db');
  let wsTombstoneRows = [];
  if (resolvedWs && existsSync(resolvedWs)) {
    const wsRo = new DatabaseSync(resolvedWs, { readOnly: true });
    try {
      const hasWsIdx = wsRo
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tombstone_key_index'")
        .get();
      if (hasWsIdx) {
        wsTombstoneRows = wsRo.prepare('SELECT ns, key_hash, principal_id FROM tombstone_key_index').all();
      }
    } finally {
      wsRo.close();
    }
  }

  const db = SQLite.openManagedDatabase(authorityDbPath, 'authority_full');
  try {
    const existing = list(db);
    db.exec('BEGIN IMMEDIATE');
    try {
      const hasLedger = db
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='erasure_ledger'")
        .get();
      const prevSeqRow = db
        .prepare("SELECT seq FROM sqlite_sequence WHERE name='erasure_ledger'")
        .get();
      const prevMaxIdRow = hasLedger
        ? db.prepare('SELECT COALESCE(MAX(erasure_seq), 0) AS m FROM erasure_ledger').get()
        : { m: 0 };
      const highWaterSeq = Math.max(Number(prevSeqRow?.seq ?? 0), Number(prevMaxIdRow?.m ?? 0));
      if (hasLedger && !String(hasLedger.sql).includes("'entity'")) {
        db.exec(`
          CREATE TABLE erasure_ledger_v22_upgrade(
            erasure_seq INTEGER PRIMARY KEY AUTOINCREMENT,
            erase_op_id TEXT UNIQUE NOT NULL,
            namespace_id TEXT NOT NULL,
            scope_kind TEXT NOT NULL CHECK(scope_kind IN ('run','subject','space','entity')),
            run_id TEXT,
            learner_opaque_id TEXT,
            erased_through_seq INTEGER,
            entity_id TEXT,
            space_id TEXT,
            required_participants_json TEXT NOT NULL,
            accepted_at_ms INTEGER NOT NULL
          );
          INSERT INTO erasure_ledger_v22_upgrade(
            erasure_seq, erase_op_id, namespace_id, scope_kind, run_id,
            learner_opaque_id, erased_through_seq, entity_id, space_id,
            required_participants_json, accepted_at_ms
          )
          SELECT
            erasure_seq, erase_op_id, namespace_id, scope_kind, run_id,
            learner_opaque_id, erased_through_seq, NULL, NULL,
            required_participants_json, accepted_at_ms
          FROM erasure_ledger ORDER BY erasure_seq;
          DROP TABLE erasure_ledger;
          ALTER TABLE erasure_ledger_v22_upgrade RENAME TO erasure_ledger;
        `);
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS erasure_ledger(
          erasure_seq INTEGER PRIMARY KEY AUTOINCREMENT,
          erase_op_id TEXT UNIQUE NOT NULL,
          namespace_id TEXT NOT NULL,
          scope_kind TEXT NOT NULL CHECK(scope_kind IN ('run','subject','space','entity')),
          run_id TEXT,
          learner_opaque_id TEXT,
          erased_through_seq INTEGER,
          entity_id TEXT,
          space_id TEXT,
          required_participants_json TEXT NOT NULL,
          accepted_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS alias_history(ns TEXT, old_id TEXT, current_id TEXT, PRIMARY KEY(ns, old_id)) STRICT;
        CREATE TABLE IF NOT EXISTS tombstone_key_index(
          ns TEXT NOT NULL,
          key_hash TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          PRIMARY KEY(ns, key_hash)
        ) STRICT;
        PRAGMA application_id=22001;
      `);
      if (wsTombstoneRows.length > 0) {
        const insIdx = db.prepare('INSERT OR REPLACE INTO tombstone_key_index(ns, key_hash, principal_id) VALUES(?,?,?)');
        for (const r of wsTombstoneRows) {
          insIdx.run(r.ns, r.key_hash, r.principal_id);
        }
      }
      if (highWaterSeq > 0) {
        const curSeq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='erasure_ledger'").get();
        if (!curSeq) {
          db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES('erasure_ledger', ?)").run(highWaterSeq);
        } else if (Number(curSeq.seq) < highWaterSeq) {
          db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'erasure_ledger'").run(highWaterSeq);
        }
      }
      const after = list(db);
      if (after.length !== existing.length) fail('WATERMARK_REGRESSION');
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  } finally {
    db.close();
  }
}

export function openStores(path, { allowLegacyReadOnly = false } = {}) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const root = realpathSync(path);
  if (root !== resolve(path)) fail('INVALID_PATH');

  function folder(...parts) {
    let dir = root;
    for (const part of parts) {
      dir = join(dir, segment(part));
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      if (!lstatSync(dir).isDirectory()) fail('INVALID_PATH');
    }
    return dir;
  }

  function file(actor, key) {
    segment(key);
    return join(actor === null ? folder('media_public') : folder('artifacts_principal', actor), key);
  }

  function safe(name) {
    const f = join(root, name);
    const st = lstatSync(f, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1)) fail('INVALID_PATH');
    return f;
  }

  folder('media_public');
  folder('artifacts_principal');

  let authority;
  let workspace;
  let legacyReadOnly = false;
  function close() {
    try {
      workspace?.close();
    } finally {
      authority?.close();
    }
  }

  try {
    const authPath = safe('authority.db');
    if (lstatSync(authPath, { throwIfNoEntry: false })?.size) {
      const probe = new DatabaseSync(authPath, { readOnly: true });
      try {
        const appId = probe.prepare('PRAGMA application_id').get().application_id;
        if (appId !== 22001) {
          if (!allowLegacyReadOnly) fail('LEGACY_READ_ONLY');
          legacyReadOnly = true;
        }
      } finally {
        probe.close();
      }
    }

    if (legacyReadOnly) {
      authority = new DatabaseSync(authPath, { readOnly: true });
    } else {
      authority = SQLite.openManagedDatabase(authPath, 'authority_full');
      authority.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS erasure_ledger(
          erasure_seq INTEGER PRIMARY KEY AUTOINCREMENT, erase_op_id TEXT UNIQUE NOT NULL,
          namespace_id TEXT NOT NULL, scope_kind TEXT NOT NULL CHECK(scope_kind IN ('run','subject','space','entity')),
          run_id TEXT, learner_opaque_id TEXT, erased_through_seq INTEGER, entity_id TEXT, space_id TEXT,
          required_participants_json TEXT NOT NULL, accepted_at_ms INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS alias_history(ns TEXT, old_id TEXT, current_id TEXT, PRIMARY KEY(ns, old_id)) STRICT;
        CREATE TABLE IF NOT EXISTS tombstone_key_index(
          ns TEXT NOT NULL,
          key_hash TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          PRIMARY KEY(ns, key_hash)
        ) STRICT;
        PRAGMA application_id=22001; COMMIT;`);
    }

    workspace = SQLite.openManagedDatabase(safe('workspace.db'), 'normal');
    workspace.exec(`CREATE TABLE IF NOT EXISTS _erasure_gate(id INTEGER PRIMARY KEY CHECK(id=1), opened INTEGER NOT NULL CHECK(opened IN(0,1)));
      INSERT OR IGNORE INTO _erasure_gate(id, opened) VALUES(1, 0);`);
    if (!workspace.prepare('pragma table_info(_erasure_gate)').all().some((c) => c.name === 'active_erase_op_id')) {
      workspace.exec('ALTER TABLE _erasure_gate ADD COLUMN active_erase_op_id TEXT CHECK(length(active_erase_op_id)>0)');
    }
    const gateOpen = () =>
      workspace.prepare('SELECT (opened OR active_erase_op_id IS NOT NULL) AS opened FROM _erasure_gate WHERE id=1').get()
        ?.opened === 1;
    if (gateOpen()) fail('GATE_OPEN');

    return {
      workspace,
      authority,
      legacyReadOnly,
      gateOpen,
      close,
      store: {
        listAllErasures: () => list(authority),
        listLegacyMemoTombstones: () => listMemoTombstones(authority),
        bindAlias(ns, oldId, currentId) {
          if (legacyReadOnly) fail('LEGACY_READ_ONLY');
          const cleanNs = segment(ns);
          const cleanOld = segment(oldId);
          const cleanCur = segment(currentId);
          authority.prepare('INSERT OR REPLACE INTO alias_history VALUES(?,?,?)').run(cleanNs, cleanOld, cleanCur);
          authority
            .prepare('INSERT OR REPLACE INTO tombstone_key_index VALUES(?,?,?)')
            .run(cleanNs, computeLegacyOwnerKeyHash(cleanNs, cleanOld), cleanCur);
        },
        bindTombstoneKey(ns, legacyNs, legacySubjectId, principalId) {
          if (legacyReadOnly) fail('LEGACY_READ_ONLY');
          authority
            .prepare('INSERT OR REPLACE INTO tombstone_key_index VALUES(?,?,?)')
            .run(segment(ns), computeLegacyOwnerKeyHash(legacyNs, legacySubjectId), segment(principalId));
        },
        unlink(id, key) {
          rmSync(file(segment(id), key), { force: true });
        },
        purgePool(id) {
          rmSync(folder('artifacts_principal', id), { recursive: true, force: true });
        },
        append({ namespaceId, eraseOpId, scope, participants = [] }) {
          if (legacyReadOnly) fail('LEGACY_READ_ONLY');
          const { kind, runId, learnerOpaqueId, erasedThroughSeq, entityId, spaceId } = scope;
          decode({
            scope_kind: kind,
            run_id: runId,
            learner_opaque_id: learnerOpaqueId,
            erased_through_seq: erasedThroughSeq,
            entity_id: entityId,
            space_id: spaceId,
          });
          return authority
            .prepare(
              `INSERT INTO erasure_ledger(
                erase_op_id, namespace_id, scope_kind, run_id, learner_opaque_id,
                erased_through_seq, entity_id, space_id, required_participants_json, accepted_at_ms
              ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(
              segment(eraseOpId),
              segment(namespaceId),
              kind,
              kind === 'run' ? runId : null,
              kind === 'subject' ? learnerOpaqueId : null,
              kind === 'subject' ? erasedThroughSeq : null,
              kind === 'entity' ? entityId : null,
              kind === 'space' ? spaceId : null,
              JSON.stringify([...new Set(participants)].sort()),
              Date.now(),
            ).lastInsertRowid;
        },
      },
      put(actor, key, data) {
        writeFileSync(file(actor, key), data, { flag: 'wx', mode: 0o600 });
        return Object.freeze({ actor, key });
      },
      get(actor, ref) {
        if (actor !== ref.actor) fail('POOL_MISMATCH');
        const name = file(actor, ref.key);
        const st = lstatSync(name);
        if (!st.isFile() || st.nlink !== 1) fail('INVALID_PATH');
        const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          return readFileSync(fd);
        } finally {
          closeSync(fd);
        }
      },
    };
  } catch (e) {
    close();
    throw e;
  }
}
