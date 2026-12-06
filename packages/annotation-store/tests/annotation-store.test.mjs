import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteAnnotationStore } from '../dist/index.js';

test('annotation recovery rollback removes stale WAL sidecars and cleans up pre-restore snapshot', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-ann-rollback-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const dbPath = path.join(tmpDir, 'annotation.db');
  const backupPath = path.join(tmpDir, 'annotation-backup.db');
  const store = new SqliteAnnotationStore(dbPath);
  t.after(() => store.close());

  store.saveAnnotation({
    scopeKey: 'ns1|opq1|run1|n1',
    namespaceId: 'ns1',
    learnerOpaqueId: 'opq1',
    runId: 'run1',
    nodeId: 'n1',
    originErasureSeq: 1,
    expectedRevision: 0,
    mutationId: 'm_snap',
    payloadSchemaVersion: 1,
    draft: { stage: 'snapshot' },
    nowMs: 100,
  });
  store.backupToFile(backupPath);

  store.saveAnnotation({
    scopeKey: 'ns1|opq1|run1|n2',
    namespaceId: 'ns1',
    learnerOpaqueId: 'opq1',
    runId: 'run1',
    nodeId: 'n2',
    originErasureSeq: 1,
    expectedRevision: 0,
    mutationId: 'm_live',
    payloadSchemaVersion: 1,
    draft: { stage: 'live' },
    nowMs: 200,
  });

  const participant = store.asRecoveryParticipant(() => backupPath);
  participant.restoreFromBackup('bk_1');
  store.saveAnnotation({
    scopeKey: 'ns1|opq1|run1|n3',
    namespaceId: 'ns1',
    learnerOpaqueId: 'opq1',
    runId: 'run1',
    nodeId: 'n3',
    originErasureSeq: 1,
    expectedRevision: 0,
    mutationId: 'm_aborted',
    payloadSchemaVersion: 1,
    draft: { stage: 'aborted' },
    nowMs: 300,
  });

  participant.rollbackRestore();

  assert.deepEqual(store.getAnnotation('ns1|opq1|run1|n2')?.draft, { stage: 'live' });
  assert.equal(store.getAnnotation('ns1|opq1|run1|n3'), undefined);
  assert.equal(fs.existsSync(`${dbPath}.pre-restore.bak`), false);
});
