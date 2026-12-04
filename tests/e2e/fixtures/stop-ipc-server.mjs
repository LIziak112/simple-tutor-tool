import assert from 'node:assert/strict';
import { once } from 'node:events';

export async function stopIpcServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(5_000) });
  try {
    child.send({ type: 'ownclass.shutdown' });
    assert.deepEqual(await exited, [0, null], 'server must close SQLite before restart');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const terminated = once(child, 'exit', { signal: AbortSignal.timeout(5_000) });
      child.kill('SIGKILL');
      await terminated;
    }
  }
}
