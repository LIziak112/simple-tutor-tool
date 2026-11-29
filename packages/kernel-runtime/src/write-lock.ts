/**
 * Layer 1 Single-Process Startup Exclusive Lock & Serial Write Queue (withRunWriteLock)
 *
 * Enforces v2.7 Chapter 1.1 Single-Process / Single-Writer deployment constraint
 * while abstracting `withRunWriteLock(runId)` for seamless future Postgres migration.
 */
import fs from 'node:fs';

export class StartupExclusiveLock {
  private readonly lockFilePath: string;
  private acquired = false;

  constructor(databasePath: string) {
    this.lockFilePath = `${databasePath}.lock`;
  }

  acquire(nowIso: string): { readonly ok: true } | { readonly ok: false; readonly message: string } {
    if (this.acquired) return { ok: true };
    try {
      const fd = fs.openSync(this.lockFilePath, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: nowIso }) + '\n');
      fs.closeSync(fd);
      this.acquired = true;
      return { ok: true };
    } catch {
      return {
        ok: false,
        message: `Startup exclusive lock already held (${this.lockFilePath}). Multi-process mounting of a single SQLite file is strictly forbidden.`,
      };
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

  /**
   * Serializes all write transactions in-process (avoiding SQLite OS file-lock jitter).
   * Signature accepts runId so Postgres implementation can swap in row-level FOR UPDATE.
   */
  withRunWriteLock<T>(_runId: string, fn: () => T | Promise<T>): Promise<T> {
    const run = this.tail.then(() => fn());
    this.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}
