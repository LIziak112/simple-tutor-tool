import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProductRecoveryCoordinator, SqliteAuthorityStore } from '../../packages/authority-store/dist/index.js';

test('recovery rolls back the participant that throws after starting its own mutation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-recovery-partial-'));
  const authority = new SqliteAuthorityStore(path.join(dir, 'authority.db'));
  t.after(() => { authority.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const coordinator = new ProductRecoveryCoordinator(authority);
  const fixture = path.join(dir, 'data'); fs.writeFileSync(fixture, 'before');
  coordinator.registerAuthoritativeStore({
    storeId: 'partial-file-participant',
    restoreFromBackup() { fs.writeFileSync(fixture, 'after'); throw new Error('fixture write failed after replacement'); },
    rollbackRestore() { fs.writeFileSync(fixture, 'before'); },
    forceApplyErasure() {},
  });
  await assert.rejects(coordinator.restoreFromManifest({ backupId: 'fixture', takenFromFrozenSnapshotCursor: 'seq:0', blobLockedRevisions: {}, createdAt: '2026-11-27T00:00:00Z' }, Date.now()), /fixture write failed/);
  assert.equal(fs.readFileSync(fixture, 'utf8'), 'before');
  assert.equal(coordinator.isWritesPaused(), false);
});

test('rollback failure in the failing participant keeps all access paused', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-recovery-halt-'));
  const authority = new SqliteAuthorityStore(path.join(dir, 'authority.db'));
  t.after(() => { authority.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const coordinator = new ProductRecoveryCoordinator(authority);
  coordinator.registerAuthoritativeStore({
    storeId: 'unrecoverable-participant',
    restoreFromBackup() { throw new Error('restore failure'); },
    rollbackRestore() { throw new Error('rollback failure'); },
    forceApplyErasure() {},
  });
  await assert.rejects(coordinator.restoreFromManifest({ backupId: 'fixture', takenFromFrozenSnapshotCursor: 'seq:0', blobLockedRevisions: {}, createdAt: '2026-11-27T00:00:00Z' }, Date.now()), /restore failure/);
  assert.equal(coordinator.isWritesPaused(), true);
});
