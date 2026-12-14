import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CoalescingSingleFlightSlot,
  computeExponentialBackoffMs,
  SingleFlightKeyedRunner,
} from '../dist/index.js';

test('PR-3 Single-Flight Sync: computeExponentialBackoffMs clamps exponentially between baseMs and maxMs', () => {
  assert.equal(computeExponentialBackoffMs(0, { baseMs: 1000, maxMs: 16_000 }), 1000);
  assert.equal(computeExponentialBackoffMs(1, { baseMs: 1000, maxMs: 16_000 }), 2000);
  assert.equal(computeExponentialBackoffMs(2, { baseMs: 1000, maxMs: 16_000 }), 4000);
  assert.equal(computeExponentialBackoffMs(3, { baseMs: 1000, maxMs: 16_000 }), 8000);
  assert.equal(computeExponentialBackoffMs(4, { baseMs: 1000, maxMs: 16_000 }), 16_000);
  assert.equal(computeExponentialBackoffMs(20, { baseMs: 1000, maxMs: 16_000 }), 16_000);
});

test('PR-3 SingleFlightKeyedRunner: serializes same-key work while allowing disjoint keys concurrently and cleaning up after settlement', async () => {
  const runner = new SingleFlightKeyedRunner();
  const order = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const p1 = runner.run('node:q1', async () => {
    order.push('q1:start:1');
    await firstGate;
    order.push('q1:end:1');
    return 'res1';
  });

  const p2 = runner.run('node:q1', async () => {
    order.push('q1:start:2');
    order.push('q1:end:2');
    return 'res2';
  });

  const pOther = runner.run('node:q2', async () => {
    order.push('q2:run');
    return 'other';
  });

  assert.equal(runner.hasInFlight('node:q1'), true);
  assert.equal(await pOther, 'other');
  assert.deepEqual(order, ['q1:start:1', 'q2:run']);

  releaseFirst();
  assert.equal(await p1, 'res1');
  assert.equal(await p2, 'res2');
  assert.deepEqual(order, ['q1:start:1', 'q2:run', 'q1:end:1', 'q1:start:2', 'q1:end:2']);
  await runner.waitForInFlight('node:q1');
  assert.equal(runner.hasInFlight('node:q1'), false);
});

test('PR-3 CoalescingSingleFlightSlot: coalesces dirty flushNow calls arrived mid-flight into exactly one follow-up pass', async () => {
  let runCount = 0;
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const slot = new CoalescingSingleFlightSlot({
    baseRetryMs: 100,
    maxRetryMs: 1000,
    execute: async () => {
      runCount += 1;
      if (runCount === 1) {
        await firstGate;
      }
    },
  });

  const f1 = slot.flushNow();
  // Three dirty strokes arrive while PUT #1 is in flight -> coalesced into one follow-up PUT #2
  const f2 = slot.flushNow();
  const f3 = slot.flushNow();
  const f4 = slot.flushNow();

  assert.equal(slot.isRunning(), true);
  assert.equal(runCount, 1);

  releaseFirst();
  await Promise.all([f1, f2, f3, f4]);
  assert.equal(runCount, 2);
  assert.equal(slot.isRunning(), false);
  slot.dispose();
});
