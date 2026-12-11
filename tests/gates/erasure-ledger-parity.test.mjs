import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import {
  ERASURE_EXEMPT_TABLES,
  ERASURE_REGISTERED_TABLES,
} from '../../apps/server/dist/host-blob-erasure.js';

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

test('PR-10 Redline 6 [UNREGISTERED_ERASURE_TABLE]: 100% of live V3 SQLite tables with student/run/principal columns are registered in host-blob-erasure.ts', (t) => {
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
  assert.ok(
    cleanAudit.discovered.size >= 45,
    `Expected >= 45 subject/run-bearing tables across 4 DBs, got ${cleanAudit.discovered.size}`,
  );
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
});
