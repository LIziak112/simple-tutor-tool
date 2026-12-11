#!/usr/bin/env node
/**
 * Run `npm run --silent bench:baseline` after building to measure synthetic,
 * in-memory kernel writes and print their latency distribution as JSON.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const BASELINE_PATH = path.join(process.cwd(), 'baselines', 'perf-baseline.json');
const BENCHMARK_TIME = '2026-11-24T00:00:00Z';

function latencySummary(latencies) {
  latencies.sort((a, b) => a - b);
  function percentile(p) {
    if (latencies.length === 0) return 0;
    const idx = Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length));
    return Number(latencies[idx].toFixed(3));
  }
  return { p50: percentile(50), p95: percentile(95), p99: percentile(99) };
}

function hardware() {
  return { platform: os.platform(), arch: os.arch(), cpus: os.cpus().length };
}

function observationWrite(engine, actor, runId) {
  return (i) => engine.executeCommand(actor, {
    kind: 'record_observation',
    operationId: `bench_obs_${i}`,
    runId,
    nodeId: 'n1',
    observationType: 'custom:bench',
    meta: { seq: i },
  });
}

function telemetryWrite(engine, actor, runId) {
  return (i) => engine.recordTelemetry(actor, [
    { runId, nodeId: 'n1', eventType: 'cursor_move', clientAt: BENCHMARK_TIME, payload: { i } },
  ]);
}

async function measure(operation, count, warmupCount = 0, accepted = () => true) {
  let warmupFailures = 0;
  for (let i = 0; i < warmupCount; i++) {
    if (!accepted(await operation(i))) warmupFailures++;
  }

  const latencies = [];
  let failed = 0;
  for (let i = 0; i < count; i++) {
    const t0 = performance.now();
    const result = await operation(i + warmupCount);
    const elapsed = performance.now() - t0;
    if (accepted(result)) latencies.push(elapsed);
    else failed++;
  }

  return {
    warmup: { attempted: warmupCount, failed: warmupFailures },
    samples: { attempted: latencies.length + failed, succeeded: latencies.length, failed },
    latencyMs: latencies.length ? latencySummary(latencies) : null,
  };
}

export async function runWorkload(engine, { runId, actor, submitCount = 100, telemetryCount = 200 }) {
  const observation = await measure(observationWrite(engine, actor, runId), submitCount);
  const telemetry = await measure(telemetryWrite(engine, actor, runId), telemetryCount);
  return {
    hardware: hardware(),
    observationWriteMs: observation.latencyMs ?? latencySummary([]),
    telemetryWriteMs: telemetry.latencyMs ?? latencySummary([]),
  };
}

export function saveBaseline(metrics) {
  fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_PATH, JSON.stringify(metrics, null, 2) + '\n', 'utf8');
  return BASELINE_PATH;
}

async function main() {
  if (process.argv.length > 2) throw new Error('Usage: npm run --silent bench:baseline');
  const { DefaultGuard, TransactionalKernelEngine } = await import('@learning-kernel/runtime');
  const { BUILTIN_PRESETS } = await import('@ownclass/plugins');
  const preset = BUILTIN_PRESETS.find(({ presetId }) => presetId === 'timed_exam');
  const actor = {
    namespaceId: 'benchmark', principalId: 'bench_learner', principalKind: 'human',
    learnerId: 'bench_learner', auditPurpose: 'synthetic kernel benchmark',
  };
  const capabilities = new Set(['run:start', 'spec:author_ad_hoc', 'observation:write', 'read:run_status']);
  let monotonicMs = 0;
  const engine = new TransactionalKernelEngine({
    clock: { nowIso: () => BENCHMARK_TIME, monotonicMs: () => ++monotonicMs },
    guard: new DefaultGuard({ resolveGrant: async () => ({ capabilities }) }),
  });

  try {
    const started = await engine.startRun({
      actor,
      operationId: 'bench_start',
      spec: {
        kind: 'ad_hoc',
        document: {
          schemaVersion: 1, namespaceId: actor.namespaceId, specId: 'bench_spec', version: '1.0.0', ephemeral: true,
          nodes: [{
            nodeId: 'n1', materialRefs: [], dependsOn: [], completionRole: 'required', submissionMode: 'atomic_all_slots',
            slots: [{ slotId: 's1', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['bench_objective'] }],
          }],
          defaultPolicies: preset.buildPolicies(),
          lockedPolicyKeys: preset.lockedPolicyKeys,
          startRunOverridableKeys: preset.startRunOverridableKeys,
          maxDisclosableAssetKeys: preset.maxDisclosableAssetKeys,
        },
      },
    });
    if (!started.ok) throw new Error(`Benchmark setup failed: ${started.error.code}: ${started.error.message}`);
    const { runId } = started.value.run;
    const warmupCount = 4;
    const sampleCount = 24;
    const observation = await measure(observationWrite(engine, actor, runId), sampleCount, warmupCount,
      (result) => result?.ok === true);
    const telemetry = await measure(telemetryWrite(engine, actor, runId), sampleCount, warmupCount,
      (result) => result?.ok === true && result.value.acceptedCount === 1);
    const ok = [observation, telemetry].every(({ samples, warmup }) => samples.succeeded > 0 && !samples.failed && !warmup.failed);
    process.stdout.write(JSON.stringify({
      ok,
      hardware: hardware(),
      node: process.version,
      workload: {
        storage: 'in-memory', concurrency: 1, runs: 1, nodesPerRun: 1,
        observation: 'One record_observation command (hint) per call',
        telemetry: 'One recordTelemetry event (cursor_move) per call',
        limits: 'Synthetic in-process kernel latency. Excludes setup, warmup, HTTP, network, and SQLite. Small samples limit tail precision.',
      },
      observation,
      telemetry,
    }, null, 2) + '\n');
    if (!ok) process.exitCode = 1;
  } finally {
    engine.close();
  }
}

if (import.meta.main ?? (process.argv[1] && import.meta.filename === path.resolve(process.argv[1]))) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`Benchmark failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
