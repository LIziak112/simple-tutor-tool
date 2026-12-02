#!/usr/bin/env node
/**
 * Target-Machine Performance Baseline Calibrator (Phase 4)
 *
 * Measures actual P50 / P95 / P99 & throughput on the target hardware instead of copying
 * hardcoded thresholds from documentation. Writes `baselines/perf-baseline.json` on `--record`,
 * or checks for regression against the recorded baseline on `--compare`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const BASELINE_PATH = path.join(process.cwd(), 'baselines', 'perf-baseline.json');

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(3));
}

export async function runWorkload(engine, { runId, actor, submitCount = 100, telemetryCount = 200 }) {
  const submitLatencies = [];
  const teleLatencies = [];

  for (let i = 0; i < submitCount; i++) {
    const t0 = performance.now();
    await engine.executeCommand(actor, {
      kind: 'record_observation',
      operationId: `bench_obs_${i}`,
      runId,
      nodeId: 'n1',
      observationType: 'hint',
      meta: { seq: i },
    });
    submitLatencies.push(performance.now() - t0);
  }

  for (let i = 0; i < telemetryCount; i++) {
    const t0 = performance.now();
    await engine.recordTelemetry(actor, [
      { runId, nodeId: 'n1', eventType: 'cursor_move', clientAt: '2026-11-24T00:00:00Z', payload: { i } },
    ]);
    teleLatencies.push(performance.now() - t0);
  }

  submitLatencies.sort((a, b) => a - b);
  teleLatencies.sort((a, b) => a - b);

  return {
    hardware: { platform: os.platform(), arch: os.arch(), cpus: os.cpus().length },
    observationWriteMs: {
      p50: percentile(submitLatencies, 50),
      p95: percentile(submitLatencies, 95),
      p99: percentile(submitLatencies, 99),
    },
    telemetryWriteMs: {
      p50: percentile(teleLatencies, 50),
      p95: percentile(teleLatencies, 95),
      p99: percentile(teleLatencies, 99),
    },
  };
}

export function saveBaseline(metrics) {
  fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_PATH, JSON.stringify(metrics, null, 2) + '\n', 'utf8');
  return BASELINE_PATH;
}
