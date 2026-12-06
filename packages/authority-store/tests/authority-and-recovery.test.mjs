import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { SqliteAuthorityStore } from '../dist/index.js';

test('run origin erasure tracking isolates identical runIds across tenant namespaces and preserves tombstones', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-auth-ns-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const store = new SqliteAuthorityStore(path.join(tmpDir, 'authority.db'));
  t.after(() => store.close());

  const seqA = store.recordRunOriginErasureSeq({
    namespaceId: 'ns_alpha',
    runId: 'run_shared',
    learnerOpaqueId: 'opq_alpha',
  });
  const seqB = store.recordRunOriginErasureSeq({
    namespaceId: 'ns_beta',
    runId: 'run_shared',
    learnerOpaqueId: 'opq_beta',
  });

  assert.equal(seqA, 1);
  assert.equal(seqB, 1);
  assert.deepEqual(store.listRunOrigins('ns_beta', 'opq_beta'), [{ runId: 'run_shared', originErasureSeq: 1 }]);
  assert.equal(store.getRunOriginErasureSeq('run_shared', 'ns_alpha'), 1);
  assert.equal(store.getRunOriginErasureSeq('run_shared', 'ns_beta'), 1);

  store.acceptErasure({
    eraseOpId: 'erase_beta_subject',
    namespaceId: 'ns_beta',
    scope: { scope: 'subject', learnerOpaqueId: 'opq_beta', erasedThroughSeq: 1 },
    nowMs: 1700000002000,
  });

  assert.deepEqual(store.getRunTombstone('ns_beta', 'run_shared', 'opq_beta'), {
    kind: 'subject_erased',
    learnerOpaqueId: 'opq_beta',
    erasedThroughSeq: 1,
  });
  assert.equal(store.getRunTombstone('ns_alpha', 'run_shared', 'opq_alpha'), undefined);
});

test('run origin lookup returns undefined instead of null for unknown runs and uses injected clock', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-auth-clock-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let clockCalls = 0;
  const dbPath = path.join(tmpDir, 'authority.db');
  const store = new SqliteAuthorityStore(dbPath, () => {
    clockCalls += 1;
    return 1712345678000 + clockCalls;
  });
  const callsAfterInit = clockCalls;

  assert.strictEqual(store.getRunOriginErasureSeq('run_missing'), undefined);
  assert.strictEqual(store.getRunOriginErasureSeq('run_missing', 'ns_alpha'), undefined);

  store.recordRunOriginErasureSeq({
    namespaceId: 'ns_alpha',
    runId: 'run_clock',
    learnerOpaqueId: 'opq_1',
  });
  assert.equal(clockCalls, callsAfterInit + 1);
  store.close();

  const rawDb = new Database(dbPath, { readonly: true });
  try {
    const row = rawDb
      .prepare('SELECT created_at_ms FROM run_erasure_origins WHERE namespace_id = ? AND run_id = ?')
      .get('ns_alpha', 'run_clock');
    assert.equal(row.created_at_ms, 1712345678000 + callsAfterInit + 1);
  } finally {
    rawDb.close();
  }
});

test('existing single-column run_erasure_origins table upgrades losslessly to composite primary key with run_id index', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-auth-mig-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const dbPath = path.join(tmpDir, 'legacy-authority.db');
  const seed = new Database(dbPath);
  seed.exec(`
    CREATE TABLE run_erasure_origins (
      run_id TEXT PRIMARY KEY,
      namespace_id TEXT NOT NULL,
      learner_opaque_id TEXT NOT NULL,
      origin_erasure_seq INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL
    );
    INSERT INTO run_erasure_origins (run_id, namespace_id, learner_opaque_id, origin_erasure_seq, created_at_ms)
    VALUES ('run_hist_1', 'ns_hist', 'opq_hist', 4, 1700000000000);
  `);
  seed.close();

  const store = new SqliteAuthorityStore(dbPath);
  assert.equal(store.getRunOriginErasureSeq('run_hist_1', 'ns_hist'), 4);
  assert.equal(store.getRunOriginErasureSeq('run_hist_1'), 4);

  const seqOtherTenant = store.recordRunOriginErasureSeq({
    namespaceId: 'ns_other',
    runId: 'run_hist_1',
    learnerOpaqueId: 'opq_other',
    nowMs: 1700000005000,
  });
  assert.equal(seqOtherTenant, 1);
  assert.equal(store.getRunOriginErasureSeq('run_hist_1'), 1);
  store.close();

  const inspect = new Database(dbPath, { readonly: true });
  try {
    const pkCols = inspect
      .pragma('table_info(run_erasure_origins)')
      .filter((col) => col.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((col) => col.name);
    assert.deepEqual(pkCols, ['namespace_id', 'run_id']);
    const indexNames = inspect.pragma('index_list(run_erasure_origins)').map((idx) => idx.name);
    assert.ok(indexNames.includes('idx_run_origins_run_id'));
  } finally {
    inspect.close();
  }
});
