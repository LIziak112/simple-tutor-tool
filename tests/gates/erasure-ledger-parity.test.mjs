import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listen } from '../../apps/server/v22/server.mjs';
import { lock, save, submit } from '../../packages/ownclass-l2/kernel.mjs';

test('Q02 主体擦除重放清理本人作答与私有文件，保住因果骨架、他人成绩和共享文件', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-p02-replay-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const readAttempt = (db, id) => db.prepare(
    'SELECT skeleton_json, bp, payload FROM causal_events WHERE event_id = ?',
  ).get('submit:' + id);
  const server = await listen(dir, { trustProxy: false });
  let owner;
  let peer;
  try {
    const { stores } = server;
    const db = stores.workspace;
    save(db, 'room', 'q1', { type: 'judge', stemMd: '2+2=4', answers: { kind: 'judge', value: true } });
    lock(db, 'room', 'q1', 'room', 'lock1', [10000], stores);
    stores.put(null, 'ink', 'public');
    for (const id of ['owner', 'peer']) {
      await server.enrollPasswordlessStudent(id, 'room', 'synthetic-invite-' + id);
      stores.put(id, 'ink', id);
      submit(db, { role: 'student', id, space: 'room' }, id, 'lock1', { kind: 'judge', value: id === 'peer' });
    }
    owner = readAttempt(db, 'owner');
    peer = readAttempt(db, 'peer');
    assert.equal(peer.bp, 10000);
    assert.equal(owner.bp, 0);
    assert.equal(JSON.parse(owner.payload).answer.value, false);
    assert.equal(fs.readFileSync(path.join(dir, 'artifacts_principal/owner/ink'), 'utf8'), 'owner');
    stores.store.append({
      namespaceId: 'room', eraseOpId: 'erase-owner',
      scope: { kind: 'subject', learnerOpaqueId: 'owner', erasedThroughSeq: db.prepare('SELECT max(seq) AS seq FROM causal_events').get().seq },
    });
  } finally {
    await server.close();
  }

  for (const pass of ['首次恢复', '重复恢复']) {
    const restored = await listen(dir, { trustProxy: false });
    try {
      const { workspace, store } = restored.stores;
      const erased = readAttempt(workspace, 'owner');
      assert.equal(erased.payload, null, pass);
      assert.equal(erased.skeleton_json, owner.skeleton_json, pass);
      assert.equal(workspace.prepare("SELECT 1 FROM submission_owner WHERE principal = 'owner'").get(), undefined, pass);
      assert.deepEqual(readAttempt(workspace, 'peer'), peer, pass);
      assert.equal(fs.existsSync(path.join(dir, 'artifacts_principal/owner/ink')), false, pass);
      assert.equal(fs.readFileSync(path.join(dir, 'artifacts_principal/peer/ink'), 'utf8'), 'peer', pass);
      assert.equal(fs.readFileSync(path.join(dir, 'media_public/ink'), 'utf8'), 'public', pass);
      assert.deepEqual(store.listAllErasures().map((r) => r.eraseOpId), ['erase-owner'], pass);
      assert.equal(restored.stores.gateOpen(), false, pass);
    } finally {
      await restored.close();
    }
  }
});

const TRACKED_SUBJECT_COLUMNS = new Set([
  'student_id',
  'run_id',
  'learner_opaque_id',
  'actor_opaque_id',
  'principal_id',
]);

function scanSubjectBearingTables(dbEntries, registeredSet, exemptRecord) {
  const violations = [];
  const discovered = new Map();

  for (const [dbLabel, db] of dbEntries) {
    const tableNames = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .pluck()
      .all();
    for (const tableName of tableNames) {
      const cols = db
        .prepare(`PRAGMA table_info("${tableName.replaceAll('"', '""')}")`)
        .all()
        .map((row) => String(row.name));
      const matchedCols = cols.filter((col) => TRACKED_SUBJECT_COLUMNS.has(col));
      if (matchedCols.length === 0) continue;

      discovered.set(`${dbLabel}:${tableName}`, { tableName, matchedCols });
      const inRegistered = registeredSet.has(tableName);
      const exemptReason = Object.hasOwn(exemptRecord, tableName) ? exemptRecord[tableName] : undefined;
      const inExempt = typeof exemptReason === 'string' && exemptReason.trim().length > 0;

      if (!inRegistered && !inExempt) {
        violations.push(
          `[UNREGISTERED_ERASURE_TABLE] ${dbLabel}.${tableName} contains [${matchedCols.join(', ')}] but is missing from ERASURE_REGISTERED_TABLES and ERASURE_EXEMPT_TABLES in apps/server/src/host-blob-erasure.ts.`,
        );
      } else if (inRegistered && Object.hasOwn(exemptRecord, tableName)) {
        violations.push(
          `[UNREGISTERED_ERASURE_TABLE] ${dbLabel}.${tableName} cannot appear in both ERASURE_REGISTERED_TABLES and ERASURE_EXEMPT_TABLES.`,
        );
      }
    }
  }

  return { discovered, violations };
}

test('V3 独立对照保留四库登记、豁免理由、互斥性和漏表诊断', async (t) => {
  const { createOwnClassV3Server } = await import('../../apps/server/dist/v3-app.js');
  const { ERASURE_REGISTERED_TABLES, ERASURE_EXEMPT_TABLES } = await import('../../apps/server/dist/host-blob-erasure.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-erasure-parity-gate-'));
  const srv = createOwnClassV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    adminPrincipalIds: ['teacher_admin'],
  });
  t.after(() => {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const registeredSet = new Set(ERASURE_REGISTERED_TABLES);
  for (const [exemptTable, reason] of Object.entries(ERASURE_EXEMPT_TABLES)) {
    assert.ok(
      typeof reason === 'string' && reason.trim().length >= 10,
      `ERASURE_EXEMPT_TABLES["${exemptTable}"] must carry an explicit domain rationale`,
    );
    assert.equal(
      registeredSet.has(exemptTable),
      false,
      `Table "${exemptTable}" must not be duplicated across ERASURE_REGISTERED_TABLES and ERASURE_EXEMPT_TABLES`,
    );
  }

  const dbEntries = [
    ['ownclass.db', srv.handle.app.kernel.store.db],
    ['ownclass.authority.db', srv.authorityStore.db],
    ['ownclass.annotation.db', srv.annotationStore.db],
    ['ownclass.cognitive.db', srv.cognitiveStore.getDb()],
  ];

  const cleanAudit = scanSubjectBearingTables(dbEntries, registeredSet, ERASURE_EXEMPT_TABLES);
  for (const [dbLabel] of dbEntries) {
    assert.ok([...cleanAudit.discovered.keys()].some((key) => key.startsWith(dbLabel + ':')), dbLabel);
  }
  assert.deepEqual(cleanAudit.violations, [], cleanAudit.violations.join('\n'));

  // Negative proof: an unregistered student/run table is immediately flagged with [UNREGISTERED_ERASURE_TABLE]
  srv.handle.app.kernel.store.db.exec(
    'CREATE TABLE host_rogue_unregistered_probe (id TEXT PRIMARY KEY, student_id TEXT NOT NULL, run_id TEXT)',
  );
  const rogueAudit = scanSubjectBearingTables(dbEntries, registeredSet, ERASURE_EXEMPT_TABLES);
  assert.equal(rogueAudit.violations.length, 1);
  assert.match(
    rogueAudit.violations[0],
    /^\[UNREGISTERED_ERASURE_TABLE\] ownclass\.db\.host_rogue_unregistered_probe contains \[student_id, run_id\]/,
  );
  srv.handle.app.kernel.store.db.exec('DROP TABLE host_rogue_unregistered_probe');
  assert.deepEqual(scanSubjectBearingTables(dbEntries, registeredSet, ERASURE_EXEMPT_TABLES).violations, []);
});
