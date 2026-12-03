import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runWorkload, saveBaseline } from '../scripts/benchmark-baseline.mjs';

const scriptUrl = new URL('../scripts/benchmark-baseline.mjs', import.meta.url);

function runCli(patch) {
  const args = [];
  if (patch) {
    const runtime = import.meta.resolve('@learning-kernel/runtime');
    const preload = `import { TransactionalKernelEngine } from ${JSON.stringify(runtime)}; ${patch}`;
    args.push('--import', `data:text/javascript,${encodeURIComponent(preload)}`);
  }
  const result = spawnSync(process.execPath, [...args, fileURLToPath(scriptUrl)], { encoding: 'utf8', timeout: 15_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test('benchmark CLI reports timed successful kernel writes and separate warmup counts', () => {
  const result = runCli();
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.workload.storage, 'in-memory');
  for (const metrics of [report.observation, report.telemetry]) {
    assert.deepEqual(metrics.warmup, { attempted: 4, failed: 0 });
    assert.deepEqual(metrics.samples, { attempted: 24, succeeded: 24, failed: 0 });
    const { p50, p95, p99 } = metrics.latencyMs;
    assert.ok(Number.isFinite(p99) && 0 <= p50 && p50 <= p95 && p95 <= p99);
  }
});

test('benchmark CLI reports zero successful samples as a failure with no fabricated latencies', () => {
  const result = runCli('TransactionalKernelEngine.prototype.executeCommand = async () => ({ ok: false });');
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.deepEqual(report.observation, {
    warmup: { attempted: 4, failed: 4 },
    samples: { attempted: 24, succeeded: 0, failed: 24 },
    latencyMs: null,
  });
  assert.equal(report.telemetry.samples.succeeded, 24);
});

test('benchmark CLI exits nonzero on a workload exception', () => {
  const result = runCli('TransactionalKernelEngine.prototype.recordTelemetry = async () => { throw new Error("synthetic failure"); };');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Benchmark failed: synthetic failure/);
});

test('import stays silent and the original benchmark exports retain their contracts', async () => {
  const imported = spawnSync(process.execPath, ['--input-type=module', '--eval',
    `await import(${JSON.stringify(scriptUrl.href)})`], { encoding: 'utf8', timeout: 15_000 });
  assert.ifError(imported.error);
  assert.equal(imported.status, 0);
  assert.equal(imported.stdout, '');
  assert.equal(imported.stderr, '');
  assert.equal(typeof saveBaseline, 'function');

  const observations = [];
  const telemetry = [];
  const actor = { principalId: 'synthetic' };
  const result = await runWorkload({
    executeCommand(who, command) {
      assert.equal(who, actor);
      observations.push(command.operationId);
    },
    recordTelemetry(who, events) {
      assert.equal(who, actor);
      assert.equal(events[0].runId, 'run1');
      telemetry.push(events[0].payload.i);
    },
  }, { runId: 'run1', actor, submitCount: 2, telemetryCount: 3 });
  assert.deepEqual(observations, ['bench_obs_0', 'bench_obs_1']);
  assert.deepEqual(telemetry, [0, 1, 2]);
  assert.deepEqual(Object.keys(result), ['hardware', 'observationWriteMs', 'telemetryWriteMs']);
  assert.deepEqual(Object.keys(result.telemetryWriteMs), ['p50', 'p95', 'p99']);
});
