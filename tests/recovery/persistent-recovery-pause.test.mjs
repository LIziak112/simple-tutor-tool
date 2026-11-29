import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { ProductRecoveryCoordinator, SqliteAuthorityStore } from '../../packages/authority-store/dist/index.js';

const authorityModule = new URL('../../packages/authority-store/dist/index.js', import.meta.url).href;
const startedAtMs = 1_795_737_600_000;
const manifest = backupId => ({ backupId, takenFromFrozenSnapshotCursor: 'seq:0', blobLockedRevisions: {}, createdAt: '2026-11-27T00:00:00Z' });

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-recovery-interrupted-'));
  const dbPath = path.join(directory, 'authority.db');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { directory, dbPath };
}

for (const interruption of ['restore', 'rollback']) {
  test(`a process exit during ${interruption} keeps recovery paused after reopening authority`, async t => {
    const { directory, dbPath } = fixture(t);
    const changedFile = path.join(directory, 'participant-data');
    fs.writeFileSync(changedFile, 'before');
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import fs from 'node:fs';
      import { ProductRecoveryCoordinator, SqliteAuthorityStore } from ${JSON.stringify(authorityModule)};
      const authority = new SqliteAuthorityStore(${JSON.stringify(dbPath)});
      const coordinator = new ProductRecoveryCoordinator(authority);
      coordinator.registerAuthoritativeStore({
        storeId: 'interrupted-file-store',
        restoreFromBackup() {
          fs.writeFileSync(${JSON.stringify(changedFile)}, 'partially restored');
          if (${JSON.stringify(interruption)} === 'restore') process.exit(73);
          throw new Error('restore requires rollback');
        },
        rollbackRestore() { process.exit(73); },
        forceApplyErasure() {},
      });
      await coordinator.restoreFromManifest(${JSON.stringify(manifest(`interrupted-${interruption}`))}, ${startedAtMs});
    `], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(child.status, 73, child.stderr || String(child.error ?? 'child did not reach the interruption'));
    assert.equal(fs.readFileSync(changedFile, 'utf8'), 'partially restored');

    const reopened = new SqliteAuthorityStore(dbPath);
    try {
      const coordinator = new ProductRecoveryCoordinator(reopened);
      assert.equal(coordinator.isWritesPaused(), true, 'restart must not reopen partially restored data');
      assert.equal(coordinator.isIncarnationActive(reopened.getCurrentIncarnation()), false);
      const interrupted = reopened.getIncompleteRecovery();
      assert.equal(interrupted.backupId, `interrupted-${interruption}`);
      assert.equal(interrupted.status, 'in_progress');
      assert.equal(interrupted.startedAtMs, startedAtMs);
      const incarnation = reopened.getCurrentIncarnation();
      await assert.rejects(coordinator.restoreFromManifest(manifest('must-not-replace-diagnostics'), startedAtMs + 1), /Recovery already in progress|halted/);
      assert.equal(reopened.getCurrentIncarnation(), incarnation);
      assert.deepEqual(reopened.getIncompleteRecovery(), interrupted, 'a rejected retry must retain the interrupted operation for diagnosis');
    } finally { reopened.close(); }
  });
}

test('failed rollback remains paused and diagnosable after reopening authority', async t => {
  const { dbPath } = fixture(t);
  const authority = new SqliteAuthorityStore(dbPath);
  const coordinator = new ProductRecoveryCoordinator(authority);
  coordinator.registerAuthoritativeStore({
    storeId: 'unrecoverable-store',
    restoreFromBackup() { throw new Error('restore failed'); },
    rollbackRestore() { throw new Error('rollback failed'); },
    forceApplyErasure() {},
  });
  try {
    await assert.rejects(coordinator.restoreFromManifest(manifest('failed-rollback'), startedAtMs), /restore failed/);
    assert.equal(coordinator.isWritesPaused(), true);
  } finally { authority.close(); }
  const reopened = new SqliteAuthorityStore(dbPath);
  try {
    const restartedCoordinator = new ProductRecoveryCoordinator(reopened);
    assert.equal(restartedCoordinator.isWritesPaused(), true, 'failed rollback must survive a process restart');
    assert.equal(reopened.getIncompleteRecovery().backupId, 'failed-rollback');
    assert.equal(reopened.getIncompleteRecovery().status, 'rollback_failed');
    await assert.rejects(restartedCoordinator.restoreFromManifest(manifest('blocked-retry'), startedAtMs + 1), /Recovery already in progress|halted/);
  } finally { reopened.close(); }
});

test('recovery cannot mutate a participant if committing the persistent fence fails', async t => {
  const { directory, dbPath } = fixture(t);
  const changedFile = path.join(directory, 'participant-data');
  fs.writeFileSync(changedFile, 'before');
  const authority = new SqliteAuthorityStore(dbPath);
  const failureInjector = new Database(dbPath);
  failureInjector.exec(`CREATE TRIGGER reject_recovery_fence BEFORE INSERT ON recovery_operations
    BEGIN SELECT RAISE(ABORT, 'persistent fence write failed'); END;`);
  failureInjector.close();
  const coordinator = new ProductRecoveryCoordinator(authority);
  coordinator.registerAuthoritativeStore({
    storeId: 'file-store',
    restoreFromBackup() { fs.writeFileSync(changedFile, 'restored'); },
    rollbackRestore() { fs.writeFileSync(changedFile, 'rolled back'); },
    forceApplyErasure() {},
  });
  try {
    const incarnation = authority.getCurrentIncarnation();
    await assert.rejects(coordinator.restoreFromManifest(manifest('fence-not-writable'), startedAtMs), /persistent fence write failed/);
    assert.equal(fs.readFileSync(changedFile, 'utf8'), 'before');
    assert.equal(authority.getCurrentIncarnation(), incarnation, 'even incarnation advancement must wait for the persistent fence');
    assert.equal(coordinator.isWritesPaused(), false);
    assert.equal(authority.getIncompleteRecovery(), null);
  } finally { authority.close(); }
});

test('failure to retire the persistent fence keeps cleanly rolled-back data paused across restart', async t => {
  const { directory, dbPath } = fixture(t);
  const changedFile = path.join(directory, 'participant-data');
  fs.writeFileSync(changedFile, 'before');
  const authority = new SqliteAuthorityStore(dbPath);
  const failureInjector = new Database(dbPath);
  failureInjector.exec(`CREATE TRIGGER reject_recovery_completion BEFORE UPDATE ON recovery_operations
    BEGIN SELECT RAISE(ABORT, 'persistent fence completion failed'); END;`);
  failureInjector.close();
  const coordinator = new ProductRecoveryCoordinator(authority);
  coordinator.registerAuthoritativeStore({
    storeId: 'file-store',
    restoreFromBackup() { fs.writeFileSync(changedFile, 'restored'); },
    rollbackRestore() { fs.writeFileSync(changedFile, 'before'); },
    forceApplyErasure() {},
  });
  try {
    await assert.rejects(coordinator.restoreFromManifest(manifest('fence-not-retired'), startedAtMs), /persistent fence completion failed/);
    assert.equal(fs.readFileSync(changedFile, 'utf8'), 'before');
    assert.equal(coordinator.isWritesPaused(), true);
  } finally { authority.close(); }
  const reopened = new SqliteAuthorityStore(dbPath);
  try {
    assert.equal(new ProductRecoveryCoordinator(reopened).isWritesPaused(), true);
    assert.equal(reopened.getIncompleteRecovery().backupId, 'fence-not-retired');
    assert.equal(reopened.getIncompleteRecovery().status, 'in_progress');
  } finally { reopened.close(); }
});

for (const outcome of ['success', 'clean rollback']) {
  test(`${outcome} retires the persistent fence only after every participant completes`, async t => {
    const { directory, dbPath } = fixture(t);
    const changedFile = path.join(directory, 'participant-data');
    fs.writeFileSync(changedFile, 'before');
    const authority = new SqliteAuthorityStore(dbPath);
    const observer = new SqliteAuthorityStore(dbPath);
    const coordinator = new ProductRecoveryCoordinator(authority);
    const observerCoordinator = new ProductRecoveryCoordinator(observer);
    const fences = [];
    coordinator.registerAuthoritativeStore({
      storeId: 'file-store',
      restoreFromBackup() {
        fences.push(observerCoordinator.isWritesPaused());
        fs.writeFileSync(changedFile, 'restored');
        if (outcome === 'clean rollback') throw new Error('needs rollback');
      },
      rollbackRestore() {
        fences.push(observerCoordinator.isWritesPaused());
        fs.writeFileSync(changedFile, 'before');
      },
      forceApplyErasure() {},
    });
    try {
      const result = coordinator.restoreFromManifest(manifest(`completed-${outcome}`), startedAtMs);
      if (outcome === 'clean rollback') await assert.rejects(result, /needs rollback/);
      else await result;
      assert.deepEqual(fences, outcome === 'clean rollback' ? [true, true] : [true], 'an existing observer must see the durable fence before the first mutation and throughout rollback');
      assert.equal(coordinator.isWritesPaused(), false);
      assert.equal(observerCoordinator.isWritesPaused(), false);
      assert.equal(authority.getIncompleteRecovery(), null);
      assert.equal(fs.readFileSync(changedFile, 'utf8'), outcome === 'clean rollback' ? 'before' : 'restored');
    } finally { observer.close(); authority.close(); }
    const reopened = new SqliteAuthorityStore(dbPath);
    try {
      const restartedCoordinator = new ProductRecoveryCoordinator(reopened);
      assert.equal(restartedCoordinator.isWritesPaused(), false);
      await restartedCoordinator.restoreFromManifest(manifest('next-restore-is-allowed'), startedAtMs + 1);
    } finally { reopened.close(); }
  });
}
