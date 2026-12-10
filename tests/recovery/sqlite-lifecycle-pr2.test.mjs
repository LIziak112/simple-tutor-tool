import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ProductRecoveryCoordinator } from '../../packages/authority-store/dist/index.js';
import { ensureAssignmentSchema, runForeignKeySafeTableRebuild } from '../../apps/server/dist/assignment-schema.js';
import { hostMemoOwnerKeyHash } from '../../apps/server/dist/host-memo-store.js';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const require = createRequire(import.meta.url);
const Database = require('../../packages/better-sqlite3/lib/index.js');

function readPragmas(db) {
  return {
    journal_mode: String(db.pragma('journal_mode', { simple: true })).toLowerCase(),
    foreign_keys: Number(db.pragma('foreign_keys', { simple: true })),
    busy_timeout: Number(db.pragma('busy_timeout', { simple: true })),
    synchronous: Number(db.pragma('synchronous', { simple: true })),
  };
}

function countProcessFdsForFile(targetPath) {
  if (process.platform !== 'linux' || !fs.existsSync('/proc/self/fd')) {
    return null;
  }
  const realTarget = fs.realpathSync(targetPath);
  let count = 0;
  for (const entry of fs.readdirSync('/proc/self/fd')) {
    try {
      if (fs.readlinkSync(`/proc/self/fd/${entry}`) === realTarget) {
        count += 1;
      }
    } catch {
      // fd closed during directory scan
    }
  }
  return count;
}

test('IR-01a: custom addon fallback Database class applies default 5000ms and custom busy_timeout PRAGMAs', () => {
  const executedSql = [];
  const fakeAddon = {
    open: (_name, _ro) => ({ id: 1 }),
    inTx: () => false,
    prepare: (_h, sql) => ({ sql }),
    exec: (_h, sql) => {
      executedSql.push(sql);
    },
    run: () => ({ changes: 0, lastInsertRowid: 0 }),
    get: () => 5000,
    all: () => [],
    close: () => {},
  };
  const AddonDb = Database.__createCustomAddonDatabaseClass(fakeAddon);

  const dbDefault = new AddonDb(':memory:');
  dbDefault.close();
  assert.deepEqual(executedSql, ['PRAGMA busy_timeout = 5000']);

  executedSql.length = 0;
  const dbCustom = new AddonDb(':memory:', { timeout: 8250 });
  dbCustom.close();
  assert.deepEqual(executedSql, ['PRAGMA busy_timeout = 8250']);

  executedSql.length = 0;
  const dbReadonly = new AddonDb(':memory:', { readonly: true });
  dbReadonly.close();
  assert.deepEqual(executedSql, []);
});

test('IR-01b & Single-Handle Authority: 4 DBs enforce exact PRAGMAs across open/restore/rollback, share 1 authority.db handle, and pass 200 concurrent writes with zero SQLITE_BUSY', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-pr2-4db-authority-'));
  const dbBase = path.join(dir, 'ownclass.db');
  const blobDir = path.join(dir, 'blobs');
  const backupDir = path.join(dir, 'backups');
  const server = createOwnClassV3Server({
    databasePath: dbBase,
    blobDir,
    backupDir,
    clock: { nowIso: () => '2026-12-10T00:00:00.000Z' },
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const expectedNormal = { journal_mode: 'wal', foreign_keys: 1, busy_timeout: 5000, synchronous: 1 };
  const expectedAuthorityFull = { journal_mode: 'wal', foreign_keys: 1, busy_timeout: 5000, synchronous: 2 };

  assert.deepEqual(readPragmas(server.handle.app.kernel.store.db), expectedNormal, 'kernel.db initial PRAGMAs');
  assert.deepEqual(readPragmas(server.annotationStore.getDb()), expectedNormal, 'annotation.db initial PRAGMAs');
  assert.deepEqual(readPragmas(server.cognitiveStore.getDb()), expectedNormal, 'cognitive.db initial PRAGMAs');
  assert.deepEqual(
    readPragmas(server.authorityStore.getDb()),
    expectedAuthorityFull,
    'authority.db synchronous=FULL (2) must never be downgraded to NORMAL (1) by SCHEMA_SQL',
  );

  // Single authority.db connection proof (adapter registry + exact reference identity + OS /proc/self/fd)
  assert.equal(server.memoDurability.getDb(), server.authorityStore.getDb());
  assert.equal(Database.countOpenConnections(server.authorityStore.dbPath), 1);
  const osFdCount = countProcessFdsForFile(server.authorityStore.dbPath);
  if (osFdCount !== null) {
    assert.equal(osFdCount, 1, 'Expected exactly 1 OS file descriptor open to authority.db in-process');
  }

  // 200 concurrent interleaved reserveClientKey + recordRunOriginErasureSeq operations: zero SQLITE_BUSY
  const ownerHash = hostMemoOwnerKeyHash('ns_conc', 'student_conc');
  const tasks = [];
  for (let i = 0; i < 200; i += 1) {
    tasks.push(
      Promise.resolve().then(() =>
        server.memoDurability.reserveClientKey({
          clientId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
          ownerKeyHash: ownerHash,
          memoId: `memo_${i + 1}`,
          originErasureSeq: 1,
        }),
      ),
      Promise.resolve().then(() =>
        server.authorityStore.recordRunOriginErasureSeq({
          runId: `run_conc_${i + 1}`,
          namespaceId: 'ns_conc',
          learnerOpaqueId: `opq_${(i % 10) + 1}`,
          nowMs: 1_700_000_000_000 + i,
        }),
      ),
    );
  }
  const results = await Promise.all(tasks);
  const memoReservations = results.filter((_, idx) => idx % 2 === 0);
  assert.equal(memoReservations.length, 200);
  assert.deepEqual(
    memoReservations.map((r) => r.memoSeq),
    Array.from({ length: 200 }, (_, i) => i + 1),
  );
  assert.equal(server.authorityStore.getRunOriginErasureSeq('run_conc_200', 'ns_conc'), 1);

  // Full-stack HTTP backup & restore across kernel.db + annotation.db + cognitive.db
  const password = 'Synthetic-Pr2-Password-123!';
  const setup = await server.app.request('http://localhost/api/public/teacher/setup', {
    method: 'POST',
    headers: { 'x-portal': 'teacher', 'content-type': 'application/json' },
    body: JSON.stringify({ loginName: 'pr2_admin_teacher', password }),
  });
  assert.equal(setup.status, 201);
  const teacherCookie = setup.headers.get('set-cookie').split(';')[0];

  const dl = await server.app.request('http://localhost/api/teacher/backup/download', {
    headers: { cookie: teacherCookie, 'x-portal': 'teacher' },
  });
  assert.equal(dl.status, 200);
  const zipBytes = await dl.arrayBuffer();

  const form = new FormData();
  form.set('password', password);
  form.set('zip', new File([zipBytes], 'pr2-snap.zip', { type: 'application/zip' }));
  const restored = await server.app.request('http://localhost/api/teacher/backup/restore', {
    method: 'POST',
    headers: { cookie: teacherCookie, 'x-portal': 'teacher' },
    body: form,
  });
  assert.equal(restored.status, 200);

  assert.deepEqual(readPragmas(server.handle.app.kernel.store.db), expectedNormal, 'kernel.db PRAGMAs after full restore');
  assert.deepEqual(readPragmas(server.annotationStore.getDb()), expectedNormal, 'annotation.db PRAGMAs after full restore');
  assert.deepEqual(readPragmas(server.cognitiveStore.getDb()), expectedNormal, 'cognitive.db PRAGMAs after full restore');
  assert.deepEqual(readPragmas(server.authorityStore.getDb()), expectedAuthorityFull, 'authority.db PRAGMAs after full restore');

  // Exercise rollbackRestore on annotation.db & cognitive.db and verify PRAGMAs survive rollback
  const snapDir = path.join(dir, 'snaps');
  fs.mkdirSync(snapDir, { recursive: true });
  const annSnap = path.join(snapDir, 'bk1.annotation.db');
  const cogSnap = path.join(snapDir, 'bk1.cognitive.db');
  const authSnap = path.join(snapDir, 'bk1.authority.db');
  server.annotationStore.backupToFile(annSnap);
  server.cognitiveStore.backupToFile(cogSnap);
  server.authorityStore.backupToFile(authSnap);

  const rollbackCoord = new ProductRecoveryCoordinator(server.authorityStore);
  rollbackCoord.registerAuthoritativeStore(server.annotationStore.asRecoveryParticipant(() => annSnap));
  rollbackCoord.registerAuthoritativeStore(server.cognitiveStore.asAuthoritativeRecoveryParticipant(() => cogSnap));
  rollbackCoord.registerAuthoritativeStore({
    storeId: 'z_failing_tail',
    restoreFromBackup() {
      throw new Error('injected tail failure to trigger rollback');
    },
    rollbackRestore() {},
    forceApplyErasure() {},
  });
  await assert.rejects(
    rollbackCoord.restoreFromManifest(
      {
        backupId: 'bk1',
        takenFromFrozenSnapshotCursor: 'seq:0',
        blobLockedRevisions: {},
        createdAt: '2026-12-10T00:06:00.000Z',
      },
      Date.parse('2026-12-10T00:06:00.000Z'),
    ),
    /injected tail failure/,
  );
  assert.deepEqual(readPragmas(server.annotationStore.getDb()), expectedNormal, 'annotation.db PRAGMAs after rollback');
  assert.deepEqual(readPragmas(server.cognitiveStore.getDb()), expectedNormal, 'cognitive.db PRAGMAs after rollback');

  // Hot replace authorityStore and verify dynamic handle synchronization + synchronous=2 preservation
  const oldAuthDbHandle = server.authorityStore.getDb();
  server.authorityStore.restoreFromFile(authSnap);
  const newAuthDbHandle = server.authorityStore.getDb();
  assert.notEqual(newAuthDbHandle, oldAuthDbHandle, 'restoreFromFile must open a fresh Database handle');
  assert.equal(oldAuthDbHandle.open, false, 'Previous authority handle must be closed');
  assert.equal(
    server.memoDurability.getDb(),
    newAuthDbHandle,
    'HostMemoDurabilityStore must dynamically rebind to the reopened authorityStore handle',
  );
  assert.deepEqual(readPragmas(newAuthDbHandle), expectedAuthorityFull, 'authority.db PRAGMAs after reopen');
  assert.equal(Database.countOpenConnections(server.authorityStore.dbPath), 1);
  const osFdAfterRebind = countProcessFdsForFile(server.authorityStore.dbPath);
  if (osFdAfterRebind !== null) {
    assert.equal(osFdAfterRebind, 1, 'Expected exactly 1 OS file descriptor open to authority.db after hot rebind');
  }

  const postRebindReservation = server.memoDurability.reserveClientKey({
    clientId: '00000000-0000-4000-8000-000000000999',
    ownerKeyHash: ownerHash,
    memoId: 'memo_post_rebind',
    originErasureSeq: 1,
  });
  assert.equal(postRebindReservation.kind, 'reserved');
  assert.equal(postRebindReservation.memoSeq, 201);

  // Closing authorityStore immediately closes shared visibility for memoDurability with zero dangling handle
  server.authorityStore.close();
  assert.equal(Database.countOpenConnections(server.authorityStore.dbPath), 0);
  assert.throws(() => server.memoDurability.readClientKey('00000000-0000-4000-8000-000000000001'), /AUTHORITY_UNAVAILABLE/);
});

test('Fault Injection 1 (IR-03 anti-row-loss): Step 1 staging failure on corrupt or unmerged-WAL source leaves live DB and uncheckpointed -wal rows 100% intact', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-pr2-fi1-wal-preserve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const livePath = path.join(dir, 'live.db');
  const liveDb = Database.openManagedDatabase(livePath, 'normal');
  liveDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)');
  liveDb.prepare('INSERT INTO items (id, payload) VALUES (?, ?)').run(1, 'checkpointed_base_row');
  liveDb.pragma('wal_checkpoint(TRUNCATE)');

  // Disable auto-checkpoint so subsequent committed transactions reside ONLY in live.db-wal
  liveDb.pragma('wal_autocheckpoint = 0');
  for (let id = 2; id <= 25; id += 1) {
    liveDb.prepare('INSERT INTO items (id, payload) VALUES (?, ?)').run(id, `wal_only_committed_row_${id}`);
  }
  const walPath = `${livePath}-wal`;
  assert.ok(fs.existsSync(walPath) && fs.statSync(walPath).size > 0, 'Expected committed frames in live.db-wal');
  const walBytesBefore = fs.readFileSync(walPath);

  // Case A: Corrupt SQLite file (broken B-tree / garbage bytes) fails quick_check in Step 1
  const corruptSource = path.join(dir, 'corrupt-backup.db');
  fs.writeFileSync(corruptSource, Buffer.from('SQLite format 3\0corrupted-btree-page-content-that-fails-quick-check'));

  assert.throws(
    () =>
      Database.atomicReplaceDbFile({
        targetDbPath: livePath,
        sourceFilePath: corruptSource,
        activeDb: liveDb,
        profile: 'normal',
      }),
    /quick_check|not a database|malformed|corrupt/i,
  );

  // Case B: Unmerged source file carrying a non-empty -wal sidecar is rejected in Step 1
  const unmergedSource = path.join(dir, 'unmerged-source.db');
  const unmergedDb = Database.openManagedDatabase(unmergedSource, 'normal');
  unmergedDb.pragma('wal_autocheckpoint = 0');
  unmergedDb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, payload TEXT NOT NULL); INSERT INTO items VALUES (99, 'unmerged');");
  assert.ok(fs.statSync(`${unmergedSource}-wal`).size > 0);

  assert.throws(
    () =>
      Database.atomicReplaceDbFile({
        targetDbPath: livePath,
        sourceFilePath: unmergedSource,
        activeDb: liveDb,
        profile: 'normal',
      }),
    /WAL sidecar/i,
  );
  unmergedDb.close();

  // Zero .stage-* residue left behind, liveDb remains open, and -wal bytes are byte-for-byte intact
  assert.equal(liveDb.open, true);
  assert.deepEqual(
    fs.readdirSync(dir).filter((f) => f.includes('.stage-')),
    [],
  );
  assert.equal(Buffer.compare(fs.readFileSync(walPath), walBytesBefore), 0);

  // Close and reopen livePath in a fresh managed connection: all 25 rows (including 24 -wal rows) are 100% preserved
  liveDb.close();
  const reopened = Database.openManagedDatabase(livePath, 'normal');
  try {
    const rows = reopened.prepare('SELECT id, payload FROM items ORDER BY id ASC').all();
    assert.equal(rows.length, 25);
    assert.equal(rows[0].payload, 'checkpointed_base_row');
    assert.equal(rows[24].payload, 'wal_only_committed_row_25');
  } finally {
    reopened.close();
  }
});

test('Fault Injection 2 (IR-03 anti-stale-WAL-corruption): residual multi-page -wal sidecar on disk is purged after renameSync before reopen so integrity_check=ok and zero ghost rows resurrect', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-pr2-fi2-stale-wal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const targetPath = path.join(dir, 'target.db');
  const backupPath = path.join(dir, 'clean-backup.db');

  // 1. Seed initial baseline and take a clean VACUUM INTO snapshot
  const seedDb = Database.openManagedDatabase(targetPath, 'normal');
  seedDb.exec('CREATE TABLE ledger (id INTEGER PRIMARY KEY, tag TEXT NOT NULL, blob TEXT NOT NULL)');
  seedDb.prepare('INSERT INTO ledger (id, tag, blob) VALUES (?, ?, ?)').run(1, 'baseline_clean', 'B'.repeat(512));
  seedDb.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);

  // 2. Write 200 multi-page transactions into -wal without checkpointing and capture the raw crash-state sidecars
  seedDb.pragma('wal_autocheckpoint = 0');
  seedDb.exec('CREATE TABLE ghost_table (gid INTEGER PRIMARY KEY, payload TEXT NOT NULL)');
  const insertLedger = seedDb.prepare('INSERT INTO ledger (id, tag, blob) VALUES (?, ?, ?)');
  const insertGhost = seedDb.prepare('INSERT INTO ghost_table (gid, payload) VALUES (?, ?)');
  for (let i = 2; i <= 200; i += 1) {
    insertLedger.run(i, `ghost_row_${i}`, crypto.randomBytes(384).toString('hex'));
    insertGhost.run(i, crypto.randomBytes(384).toString('hex'));
  }
  const crashMainBytes = fs.readFileSync(targetPath);
  const crashWalBytes = fs.readFileSync(`${targetPath}-wal`);
  assert.ok(crashWalBytes.length > 65_536, `Expected multi-page WAL >64KB, got ${crashWalBytes.length}`);
  seedDb.close();

  // 3. Reconstruct exact post-crash disk state: target.db + multi-page target.db-wal + dummy target.db-shm
  fs.writeFileSync(targetPath, crashMainBytes);
  fs.writeFileSync(`${targetPath}-wal`, crashWalBytes);
  fs.writeFileSync(`${targetPath}-shm`, Buffer.alloc(32_768, 0xaa));

  // 4. Execute atomicReplaceDbFile with clean VACUUM INTO backup
  const reopened = Database.atomicReplaceDbFile({
    targetDbPath: targetPath,
    sourceFilePath: backupPath,
    activeDb: null,
    profile: 'normal',
  });
  try {
    assert.equal(reopened.pragma('integrity_check', { simple: true }), 'ok');
    assert.deepEqual(readPragmas(reopened), {
      journal_mode: 'wal',
      foreign_keys: 1,
      busy_timeout: 5000,
      synchronous: 1,
    });
    const survivingRows = reopened.prepare('SELECT id, tag FROM ledger ORDER BY id ASC').all();
    assert.deepEqual(survivingRows, [{ id: 1, tag: 'baseline_clean' }]);
    const ghostTableExists = reopened
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ghost_table'")
      .get();
    assert.equal(ghostTableExists, undefined, 'Stale WAL table must never replay onto replaced database');
  } finally {
    reopened.close();
  }
});

test('Fault Injection 2b: atomicReplaceDbFile refuses replacement when a concurrent open handle holds target database', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-pr2-fi2b-busy-handle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const targetPath = path.join(dir, 'shared.db');
  const backupPath = path.join(dir, 'backup.db');
  const primary = Database.openManagedDatabase(targetPath, 'normal');
  primary.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'v1');");
  primary.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
  primary.exec("INSERT INTO t VALUES (2, 'v2_live');");

  const leakedPeer = new Database(targetPath);
  try {
    assert.throws(
      () =>
        Database.atomicReplaceDbFile({
          targetDbPath: targetPath,
          sourceFilePath: backupPath,
          activeDb: primary,
          profile: 'normal',
        }),
      /concurrent in-process SQLite connection/i,
    );
    assert.equal(primary.open, true, 'Primary handle must stay open when concurrent handle blocks replacement');
    assert.equal(primary.prepare('SELECT COUNT(*) AS c FROM t').get().c, 2);
  } finally {
    leakedPeer.close();
    primary.close();
  }
});

test('Fault Injection 3 (IR-02 anti-draft-wipe): ensureAssignmentSchema rebuilds legacy host_learning_attempts with ON DELETE CASCADE child drafts 100% preserved, enforces new partial unique & CHECK constraints, and blocks in-transaction rebuild calls', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-pr2-fi3-fk-rebuild-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const dbPath = path.join(dir, 'kernel-host.db');
  const db = Database.openManagedDatabase(dbPath, 'normal');
  t.after(() => db.close());
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);

  // Seed legacy pre-'wrong' host_learning_attempts + child host_learning_answer_drafts (ON DELETE CASCADE)
  db.exec(`
    CREATE TABLE host_learning_attempts (
      namespace_id TEXT NOT NULL,
      run_id TEXT PRIMARY KEY,
      student_id TEXT NOT NULL,
      source_type TEXT NOT NULL CHECK(source_type IN ('assignment', 'course')),
      assignment_id TEXT,
      course_id TEXT,
      unit_id TEXT,
      started_at TEXT NOT NULL,
      submitted_at TEXT,
      attempt_no INTEGER NOT NULL,
      feedback_mode TEXT NOT NULL CHECK(feedback_mode IN ('per_question', 'after_attempt')),
      UNIQUE(namespace_id, student_id, assignment_id, attempt_no)
    );
    CREATE TABLE host_learning_answer_drafts (
      namespace_id TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES host_learning_attempts(run_id) ON DELETE CASCADE,
      node_id TEXT NOT NULL,
      slot_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision > 0),
      value_json TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      PRIMARY KEY(namespace_id, run_id, node_id, slot_id)
    );
  `);

  db.prepare(
    `INSERT INTO host_learning_attempts VALUES
      ('ns1', 'run_assign_1', 'stu1', 'assignment', 'asgn_1', 'course_1', 'unit_1', '2026-12-01T00:00:00Z', NULL, 1, 'after_attempt'),
      ('ns1', 'run_course_1', 'stu1', 'course', NULL, 'course_1', 'unit_1', '2026-12-01T01:00:00Z', NULL, 1, 'per_question'),
      ('ns1', 'run_probe_cascade', 'stu1', 'assignment', 'asgn_probe', NULL, 'unit_1', '2026-12-01T02:00:00Z', NULL, 1, 'after_attempt')`,
  ).run();

  db.prepare(
    `INSERT INTO host_learning_answer_drafts VALUES
      ('ns1', 'run_assign_1', 'q1', 'response', 3, '{"kind":"final","finalAnswer":"42"}', '2026-12-01T00:05:00Z'),
      ('ns1', 'run_assign_1', 'q2', 'response', 1, '{"kind":"choice","index":1}', '2026-12-01T00:06:00Z'),
      ('ns1', 'run_course_1', 'q1', 'response', 2, '{"kind":"final","finalAnswer":"x+1"}', '2026-12-01T01:02:00Z'),
      ('ns1', 'run_probe_cascade', 'q1', 'response', 1, '{"kind":"final","finalAnswer":"temp"}', '2026-12-01T02:01:00Z')`,
  ).run();

  // Prove ON DELETE CASCADE is actively armed prior to migration
  db.prepare("DELETE FROM host_learning_attempts WHERE run_id = 'run_probe_cascade'").run();
  assert.equal(
    db.prepare("SELECT COUNT(*) AS c FROM host_learning_answer_drafts WHERE run_id = 'run_probe_cascade'").get().c,
    0,
  );

  const draftsBefore = db
    .prepare('SELECT namespace_id, run_id, node_id, slot_id, revision, value_json, saved_at FROM host_learning_answer_drafts ORDER BY run_id, node_id')
    .all();
  assert.equal(draftsBefore.length, 3);

  // Run table-rebuilding schema upgrade
  ensureAssignmentSchema(db);

  // Student drafts must remain 100% intact, foreign_keys must be restored to 1, and foreign_key_check must be clean
  const draftsAfter = db
    .prepare('SELECT namespace_id, run_id, node_id, slot_id, revision, value_json, saved_at FROM host_learning_answer_drafts ORDER BY run_id, node_id')
    .all();
  assert.deepEqual(draftsAfter, draftsBefore, 'Student answer drafts must be 100% preserved across table rebuild');
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  assert.deepEqual(db.pragma('foreign_key_check'), []);

  // Verify partial unique indexes and CHECK constraints on host_learning_attempts
  const insertAttempt = db.prepare(
    'INSERT INTO host_learning_attempts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  insertAttempt.run('ns1', 'run_wrong_1', 'stu1', 'wrong', null, null, null, '2026-12-02T00:00:00Z', null, 1, 'per_question');
  assert.throws(
    () => insertAttempt.run('ns1', 'run_wrong_dup', 'stu1', 'wrong', null, null, null, '2026-12-02T00:01:00Z', null, 1, 'per_question'),
    /UNIQUE constraint failed/,
  );
  assert.throws(
    () => insertAttempt.run('ns1', 'run_course_dup', 'stu1', 'course', null, 'course_1', 'unit_1', '2026-12-02T00:02:00Z', null, 1, 'per_question'),
    /UNIQUE constraint failed/,
  );
  assert.throws(
    () => insertAttempt.run('ns1', 'run_bad_no', 'stu1', 'wrong', null, null, null, '2026-12-02T00:03:00Z', null, 0, 'per_question'),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => insertAttempt.run('ns1', 'run_bad_asgn', 'stu1', 'assignment', null, null, 'unit_1', '2026-12-02T00:03:00Z', null, 1, 'after_attempt'),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => insertAttempt.run('ns1', 'run_bad_wrong', 'stu1', 'wrong', null, 'course_1', null, '2026-12-02T00:03:00Z', null, 2, 'per_question'),
    /CHECK constraint failed/,
  );

  // Calling runForeignKeySafeTableRebuild inside an active transaction MUST throw immediately
  assert.throws(
    () => {
      db.transaction(() => {
        runForeignKeySafeTableRebuild(db, () => {});
      })();
    },
    /outside any open transaction/i,
  );
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);

  // If rebuildFn introduces an orphan FK violation, foreign_key_check rejects and rolls back while restoring foreign_keys=1
  assert.throws(
    () =>
      runForeignKeySafeTableRebuild(db, (tx) => {
        tx.prepare("DELETE FROM host_learning_attempts WHERE run_id = 'run_assign_1'").run();
      }),
    /Foreign key integrity check failed/,
  );
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS c FROM host_learning_attempts WHERE run_id = 'run_assign_1'").get().c,
    1,
    'Failed foreign_key_check inside runForeignKeySafeTableRebuild must roll back parent deletion',
  );
});
