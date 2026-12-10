/**
 * Restartable Kernel Handle (Backup & Restore Compatibility)
 *
 * - `backupToFile` VACUUMs into a sibling temp file, then atomically renames over targetBackupPath.
 * - `restoreFromFile` uses `atomicReplaceDbFile` to validate backup integrity on a sibling `.stage-*`
 *   copy BEFORE touching the live DB or its `-wal`, fold active WAL cleanly, swap via `renameSync`,
 *   purge stale `-wal`/`-shm` before reopen, and auto-roll back via `atomicReplaceDbFile` on error.
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { sqliteFilePath } from '@learning-kernel/runtime';
import { OwnClassKernelApp, type OwnClassKernelAppOptions } from '../server/kernel-app.js';

export class RestartableOwnClassKernel {
  private readonly options: OwnClassKernelAppOptions;
  private current: OwnClassKernelApp;
  private generation = 1;
  private restoring = false;

  constructor(options: OwnClassKernelAppOptions) {
    this.options = options;
    const resolved = sqliteFilePath(options.databasePath);
    if (resolved !== ':memory:' && !resolved.startsWith('file:')) {
      fs.mkdirSync(path.dirname(path.resolve(resolved)), { recursive: true });
    }
    this.current = new OwnClassKernelApp(options);
    try {
      Database.assertManagedDatabasePragmas(this.current.kernel.store.db, 'normal');
    } catch (err) {
      this.current.close();
      throw err;
    }
  }

  get app(): OwnClassKernelApp {
    if (this.restoring) {
      throw new Error('Kernel is temporarily paused for hot restore.');
    }
    return this.current;
  }

  get openGeneration(): number {
    return this.generation;
  }

  /** Atomic point-in-time SQLite backup: VACUUM INTO temp file -> atomic rename. */
  backupToFile(targetBackupPath: string): void {
    const tmpPath = `${targetBackupPath}.tmp-${process.pid}-${Date.now()}`;
    if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    try {
      const escaped = tmpPath.replace(/'/g, "''");
      this.current.kernel.store.db.exec(`VACUUM INTO '${escaped}'`);
      fs.renameSync(tmpPath, targetBackupPath);
    } catch (err) {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      throw err;
    }
  }

  /**
   * Transactional WAL-safe hot-restore with sibling staging quick_check and automatic rollback.
   */
  restoreFromFile(backupFilePath: string): void {
    if (this.restoring) {
      throw new Error('Another restore operation is already in progress.');
    }
    if (!fs.existsSync(backupFilePath)) {
      throw new Error(`Backup file not found: ${backupFilePath}`);
    }

    const source = sqliteFilePath(this.options.databasePath);
    if (source === ':memory:' || this.current.kernel.store.db.memory) {
      throw new Error('Cannot file-restore an in-memory kernel database.');
    }
    const rollbackPath = `${source}.pre-restore.bak`;
    this.backupToFile(rollbackPath);

    this.restoring = true;
    let activeClosed = false;
    try {
      this.current = Database.atomicReplaceDbFile({
        targetDbPath: source,
        sourceFilePath: backupFilePath,
        activeDb: this.current.kernel.store.db,
        closeActive: () => {
          this.current.close();
          activeClosed = true;
        },
        profile: 'normal',
        reopenWith: () => new OwnClassKernelApp(this.options),
        selectDb: (app) => app.kernel.store.db,
      });
      this.generation += 1;
      if (fs.existsSync(rollbackPath)) fs.rmSync(rollbackPath, { force: true });
    } catch (err) {
      if (!activeClosed) {
        if (fs.existsSync(rollbackPath)) fs.rmSync(rollbackPath, { force: true });
        throw err;
      }
      if (fs.existsSync(rollbackPath)) {
        this.current = Database.atomicReplaceDbFile({
          targetDbPath: source,
          sourceFilePath: rollbackPath,
          activeDb: null,
          profile: 'normal',
          reopenWith: () => new OwnClassKernelApp(this.options),
          selectDb: (app) => app.kernel.store.db,
        });
        fs.rmSync(rollbackPath, { force: true });
      }
      throw err;
    } finally {
      this.restoring = false;
    }
  }

  close(): void {
    this.current.close();
  }
}
