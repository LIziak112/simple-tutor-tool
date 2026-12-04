/**
 * Layer 1 Single-Process Startup Exclusive Lock & Serial Write Queue (withRunWriteLock)
 *
 * Enforces v2.7 Chapter 1.1 Single-Process / Single-Writer deployment constraint
 * while abstracting `withRunWriteLock(runId)` for seamless future Postgres migration.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
}

export class WriteQueueBusyError extends Error {}

/** File locks and restore sidecars follow the file SQLite opens, independent of URI parameters. */
export function sqliteFilePath(databasePath: string): string {
  if (!databasePath.startsWith('file:')) return databasePath;
  const uri = new URL(databasePath);
  const name = databasePath.slice('file:'.length).split(/[?#]/, 1)[0] ?? '';
  if (name === ':memory:' || uri.searchParams.get('mode') === 'memory') return ':memory:';
  return name.startsWith('/') ? fileURLToPath(uri) : decodeURIComponent(name);
}

export class StartupExclusiveLock {
  private readonly lockFilePath: string;
  private acquired = false;

  private readonly databasePath: string;

  constructor(databasePath: string) {
    this.databasePath = sqliteFilePath(databasePath);
    this.lockFilePath = `${this.databasePath}.lock`;
  }

  acquire(nowIso: string): { readonly ok: true } | { readonly ok: false; readonly message: string } {
    if (this.acquired) return { ok: true };
    if (this.databasePath === ':memory:') return { ok: true };
    try {
      try {
        this.create(nowIso);
      } catch (error) {
        if (errorCode(error) !== 'EEXIST' || !this.ownerIsDead()) throw error;
        // Serialize competing reclaimers across processes and check the PID again while holding the lock.
        const db = new Database(this.databasePath, { timeout: 5000 });
        try {
          db.transaction(() => {
            if (this.ownerIsDead()) fs.unlinkSync(this.lockFilePath);
            this.create(nowIso);
          }).immediate();
        } finally {
          db.close();
        }
      }
      return { ok: true };
    } catch {
      this.release();
      return {
        ok: false,
        message: `Startup exclusive lock already held (${this.lockFilePath}). Multi-process mounting of a single SQLite file is strictly forbidden.`,
      };
    }
  }

  private create(nowIso: string): void {
    const candidate = `${this.lockFilePath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(candidate, JSON.stringify({ pid: process.pid, startedAt: nowIso }) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      fs.linkSync(candidate, this.lockFilePath);
      this.acquired = true;
    } finally {
      try { fs.rmSync(candidate, { force: true }); } catch { /* The published lock remains valid. */ }
    }
  }

  private ownerIsDead(): boolean {
    try {
      const data: unknown = JSON.parse(fs.readFileSync(this.lockFilePath, 'utf8'));
      if (typeof data !== 'object' || data === null || !('pid' in data)
        || typeof data.pid !== 'number' || !Number.isSafeInteger(data.pid) || data.pid < 1) return false;
      process.kill(data.pid, 0);
      return false;
    } catch (error) {
      return errorCode(error) === 'ESRCH';
    }
  }

  release(): void {
    if (!this.acquired) return;
    try {
      fs.unlinkSync(this.lockFilePath);
    } catch {
      // ignore if already cleaned
    }
    this.acquired = false;
  }
}

export class SingleWriterQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly context = new AsyncLocalStorage<{ active: boolean }>();
  private pending = 0;

  /**
   * Serializes all write transactions in-process (avoiding SQLite OS file-lock jitter).
   * Signature accepts runId so Postgres implementation can swap in row-level FOR UPDATE.
   */
  async withRunWriteLock<T>(_runId: string, fn: () => T | Promise<T>): Promise<T> {
    if (this.context.getStore()?.active) return fn();
    this.pending += 1;
    const run = this.tail.then(() => {
      const owner = { active: true };
      return this.context.run(owner, async () => {
        try {
          return await fn();
        } finally {
          owner.active = false;
          this.pending -= 1;
        }
      });
    });
    this.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  withSyncWriteLock<T>(fn: () => T): T {
    if (this.pending > 0 && !this.context.getStore()?.active) {
      throw new WriteQueueBusyError('A kernel write is already in progress.');
    }
    return fn();
  }
}
