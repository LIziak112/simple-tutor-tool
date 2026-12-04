/**
 * Stage 2B: Restartable Kernel Handle (OwnClass T4.5 Backup & Restore Compatibility)
 *
 * Hardened (H-2):
 * - `backupToFile` VACUUMs into a sibling temp file, then atomically renames over targetBackupPath.
 * - `restoreFromFile` validates backup integrity read-only BEFORE closing active DB, saves a
 *   `.pre-restore.bak` rollback snapshot, atomically swaps via rename, and auto-rolls back on error.
 */
import fs from 'node:fs';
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
    this.current = new OwnClassKernelApp(options);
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
   * Transactional hot-restore with read-only preflight check and automatic rollback.
   */
  restoreFromFile(backupFilePath: string): void {
    if (this.restoring) {
      throw new Error('Another restore operation is already in progress.');
    }
    if (!fs.existsSync(backupFilePath)) {
      throw new Error(`Backup file not found: ${backupFilePath}`);
    }

    // 1. Preflight read-only integrity check BEFORE touching live DB
    let probe: Database.Database | undefined;
    try {
      probe = new Database(backupFilePath, { readonly: true, fileMustExist: true });
      const check = probe.pragma('quick_check', { simple: true });
      if (check !== 'ok') {
        throw new Error(`Backup integrity check failed: ${String(check)}`);
      }
    } finally {
      probe?.close();
    }

    // 2. Save rollback snapshot of live DB before closing
    const source = sqliteFilePath(this.options.databasePath);
    const rollbackPath = `${source}.pre-restore.bak`;
    const stagingPath = `${source}.restore-stage`;
    this.backupToFile(rollbackPath);

    this.restoring = true;
    try {
      this.current.close();
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${source}${suffix}`;
        if (fs.existsSync(sidecar)) fs.rmSync(sidecar, { force: true });
      }
      fs.copyFileSync(backupFilePath, stagingPath);
      fs.renameSync(stagingPath, source);
      this.current = new OwnClassKernelApp(this.options);
      this.generation += 1;
      if (fs.existsSync(rollbackPath)) fs.rmSync(rollbackPath, { force: true });
    } catch (err) {
      // Automatic rollback to pre-restore snapshot
      if (fs.existsSync(stagingPath)) fs.rmSync(stagingPath, { force: true });
      if (fs.existsSync(rollbackPath)) {
        fs.copyFileSync(rollbackPath, source);
        this.current = new OwnClassKernelApp(this.options);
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
