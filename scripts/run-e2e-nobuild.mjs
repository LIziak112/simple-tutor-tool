#!/usr/bin/env node
/**
 * Unified Non-Browser E2E Scheduler (`scripts/run-e2e-nobuild.mjs`)
 *
 * - Discovers all 59 non-browser `tests/e2e/*.test.mjs` suites while excluding `BROWSER_OWNED_E2E_FILES`.
 * - Enables `NODE_COMPILE_CACHE` and strips ambient `OWNCLASS_SECRET_KEY`.
 * - Uses hybrid LPT + persistent `--test-isolation=none` batch pools (>8 files) to amortize V8/module/template boot
 *   while isolating heavy migration / global-hook suites in dedicated LPT workers.
 * - Supports `--cwd=<dir>`, `--concurrency=<n>`, `--bail`, and `--files=<f1,f2>`.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BROWSER_OWNED_E2E_FILES = [
  'tests/e2e/production-web-serving.test.mjs',
  'tests/e2e/browser-ink-canvas.test.mjs',
];

const BROWSER_OWNED_SET = new Set(BROWSER_OWNED_E2E_FILES);
const META_PREFIX = '__OC_BATCH_META__';

// Suites with process-global hooks or largest standalone CPU footprints run in dedicated LPT workers
const ISOLATED_HEAVY_FILES = new Set([
  'tests/e2e/wave3-migration.test.mjs',
  'tests/e2e/wave2-migration.test.mjs',
  'tests/e2e/wave1-migration.test.mjs',
  'tests/e2e/backend-surface-pr229-ai.test.mjs',
]);

function schedulePriorityTier(relFile) {
  if (relFile.endsWith('/wave3-migration.test.mjs')) return 0;
  if (relFile.endsWith('/wave2-migration.test.mjs')) return 1;
  if (/(?:wave1-migration|backend-surface-pr229-ai|backend-surface-pr229-b|teacher-analytics-pr228|student-memo-routes)\.test\.mjs$/.test(relFile)) {
    return 2;
  }
  if (/(?:backend-surface-pr229|stage-218|mcp-report|mcp-memo|memo-media|teacher-backup|formal-assignment|formal-ai-task-lifecycle|content-import-contract|portal-contract-regression)/.test(relFile)) {
    return 3;
  }
  return 4;
}

function defaultConcurrency() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, cpus);
}

export function discoverNonBrowserE2eFiles(cwd = process.cwd()) {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 22 || typeof fs.globSync !== 'function') {
    throw new Error(`[e2e:nobuild] Requires Node.js >= 22 (repo engine: 24.x), running ${process.version}`);
  }
  return fs
    .globSync('tests/e2e/*.test.mjs', {
      cwd,
      exclude: (name) => name === 'node_modules' || name === 'dist' || name === '.git',
    })
    .map((rel) => rel.replace(/\\/g, '/'))
    .filter((rel) => !BROWSER_OWNED_SET.has(rel))
    .sort();
}

export function parseArgs(argv) {
  const opts = { cwd: process.cwd(), concurrency: defaultConcurrency(), bail: false, files: null, timeoutMs: 600_000, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--cwd=')) opts.cwd = path.resolve(arg.slice(6));
    else if (arg === '--cwd' && argv[i + 1]) opts.cwd = path.resolve(argv[++i]);
    else if (arg.startsWith('--concurrency=')) {
      const n = Number(arg.slice(14));
      if (!Number.isInteger(n) || n < 1) throw new Error(`[e2e:nobuild] Invalid --concurrency: "${arg.slice(14)}"`);
      opts.concurrency = n;
    } else if (arg === '--concurrency' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1) throw new Error(`[e2e:nobuild] Invalid --concurrency: "${argv[i]}"`);
      opts.concurrency = n;
    } else if (arg === '--bail') opts.bail = true;
    else if (arg.startsWith('--files=')) opts.files = arg.slice(8).split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--files' && argv[i + 1] !== undefined) opts.files = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg.startsWith('--timeout-ms=')) opts.timeoutMs = Math.max(1000, Number(arg.slice(13)) || 600_000);
    else if (arg === '--quiet') opts.quiet = true;
    else throw new Error(`[e2e:nobuild] Unknown argument "${arg}". Supported: --cwd=<dir> --concurrency=<n> --bail --files=<f1,f2>`);
  }
  return opts;
}

function resolveTargetFiles(cwd, explicitFiles) {
  if (explicitFiles === null || explicitFiles === undefined) return discoverNonBrowserE2eFiles(cwd);
  if (!Array.isArray(explicitFiles) || explicitFiles.length === 0) return [];
  const resolved = [];
  const seen = new Set();
  for (const raw of explicitFiles) {
    const trimmed = String(raw).trim();
    if (!trimmed) continue;
    const abs = path.resolve(cwd, trimmed);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`[e2e:nobuild] Specified test file does not exist: ${trimmed} (resolved: ${abs})`);
    }
    const rel = path.relative(cwd, abs).replace(/\\/g, '/');
    if (!seen.has(rel)) {
      seen.add(rel);
      resolved.push(rel);
    }
  }
  return resolved;
}

function makeBatchReporterUrl(bail) {
  const src = `
export default async function* (source) {
  const byFile = new Map();
  const emit = () => {
    const usage = process.cpuUsage();
    return '\\n${META_PREFIX}' + JSON.stringify({
      files: Object.fromEntries(byFile),
      cpuMs: Math.round((usage.user + usage.system) / 1000),
    }) + '\\n';
  };
  for await (const ev of source) {
    if ((ev.type === 'test:pass' || ev.type === 'test:fail') && ev.data?.file) {
      let rec = byFile.get(ev.data.file);
      if (!rec) { rec = { tests: 0, pass: 0, fail: 0, ms: 0 }; byFile.set(ev.data.file, rec); }
      if (ev.data.details?.type !== 'suite') {
        rec.tests += 1;
        if (ev.type === 'test:pass') rec.pass += 1;
        else rec.fail += 1;
        rec.ms += Number(ev.data.details?.duration_ms || 0);
      } else if (ev.type === 'test:fail' && rec.fail === 0) {
        rec.tests += 1;
        rec.fail += 1;
      }
      if (${bail ? 'true' : 'false'} && ev.type === 'test:fail') {
        process.stderr.write(emit());
        process.exit(1);
      }
    }
  }
  yield emit();
}
`;
  return `data:text/javascript,${encodeURIComponent(src)}`;
}

function buildExecutionEnv(cwd) {
  const env = { ...process.env };
  delete env.OWNCLASS_SECRET_KEY;
  if (!env.NODE_DISABLE_COMPILE_CACHE && !env.NODE_COMPILE_CACHE) {
    const cacheDir = path.join(cwd, 'node_modules', '.cache', 'ownclass-test', 'v8-compile-cache');
    try { fs.mkdirSync(cacheDir, { recursive: true }); env.NODE_COMPILE_CACHE = cacheDir; } catch { /* ignore */ }
  }
  return env;
}

function buildExecutionUnits(files, explicitFiles) {
  if (explicitFiles || files.length <= 8) {
    if (files.length <= 1) return files.map((f) => ({ isolateNone: false, files: [f] }));
    const isolated = files.filter((f) => ISOLATED_HEAVY_FILES.has(f));
    const batchable = files.filter((f) => !ISOLATED_HEAVY_FILES.has(f));
    return [
      ...isolated.map((f) => ({ isolateNone: false, files: [f] })),
      ...(batchable.length > 0 ? [{ isolateNone: true, files: batchable }] : []),
    ];
  }
  const sorted = [...files].sort((a, b) => schedulePriorityTier(a) - schedulePriorityTier(b) || a.localeCompare(b));
  const isolated = sorted.filter((f) => ISOLATED_HEAVY_FILES.has(f)).map((f) => ({ isolateNone: false, files: [f] }));
  const batchable = sorted.filter((f) => !ISOLATED_HEAVY_FILES.has(f));
  const batchSize = 8;
  const batches = [];
  for (let i = 0; i < batchable.length; i += batchSize) {
    batches.push({ isolateNone: true, files: batchable.slice(i, i + batchSize) });
  }
  return [...isolated, ...batches];
}

function runUnit(unit, opts, childEnv, activeChildren) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const reporterUrl = makeBatchReporterUrl(opts.bail);
    const args = [
      '--test',
      ...(unit.isolateNone ? ['--test-isolation=none', '--test-concurrency=1'] : []),
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      `--test-reporter=${reporterUrl}`,
      '--test-reporter-destination=stdout',
      ...unit.files,
    ];
    const child = spawn(process.execPath, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);

    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    const finalize = (code, signal, spawnErr = '') => {
      clearTimeout(timer);
      activeChildren.delete(child);
      const wallMs = Math.round(performance.now() - t0);
      let meta = null;
      const cleanLines = [];
      for (const line of `${stdout}\n${stderr}`.split('\n')) {
        const idx = line.indexOf(META_PREFIX);
        if (idx >= 0) {
          try { meta = JSON.parse(line.slice(idx + META_PREFIX.length)); } catch { /* ignore */ }
          if (idx > 0) cleanLines.push(line.slice(0, idx));
        } else {
          cleanLines.push(line);
        }
      }
      const combinedOut = `${cleanLines.join('\n').trim()}\n${spawnErr}`.trim();
      const byRel = new Map();
      if (meta?.files) {
        for (const [absOrRel, rec] of Object.entries(meta.files)) {
          const rel = path.relative(opts.cwd, path.resolve(opts.cwd, absOrRel)).replace(/\\/g, '/');
          byRel.set(rel, rec);
        }
      }
      const exitOk = !timedOut && code === 0;
      const anyRecordedFailure = [...byRel.values()].some((r) => (r?.fail ?? 0) > 0);
      const uncaughtCrash = !exitOk && !anyRecordedFailure;
      const perFile = unit.files.map((relFile) => {
        const rec = byRel.get(relFile);
        const pass = rec?.pass ?? 0;
        const fail = rec ? rec.fail + (uncaughtCrash ? 1 : 0) : exitOk ? 0 : 1;
        const tests = rec ? rec.tests + (uncaughtCrash ? 1 : 0) : pass + fail;
        const ok = !timedOut && !uncaughtCrash && fail === 0 && pass > 0;
        return {
          file: relFile,
          ok,
          code: ok ? 0 : timedOut ? 124 : (code || 1),
          signal: signal || null,
          ms: rec ? Math.max(1, Math.round(rec.ms)) : Math.round(wallMs / unit.files.length),
          tests,
          pass,
          fail,
          output: ok ? '' : timedOut ? `TIMEOUT after ${opts.timeoutMs}ms\n${combinedOut}`.trim() : combinedOut,
        };
      });
      resolve(perFile);
    };
    child.on('error', (err) => finalize(-1, null, err.message));
    child.on('close', (code, signal) => finalize(code, signal));
  });
}

export async function runE2eNobuild(customOpts = {}) {
  const opts = { ...parseArgs([]), ...customOpts };
  opts.cwd = path.resolve(opts.cwd);
  opts.concurrency = Math.max(1, Number(opts.concurrency) || defaultConcurrency());

  const discovered = resolveTargetFiles(opts.cwd, opts.files);
  if (discovered.length === 0) {
    if (!opts.quiet) process.stderr.write(`[e2e:nobuild] Matched 0 test files in ${opts.cwd} (zero-file false green is forbidden).\n`);
    return {
      ok: false, bailed: false, wallMs: 0, workerLimit: 0, maxActiveWorkers: 0,
      totalFiles: 0, completedFiles: 0, passedFiles: 0, failedFiles: 0,
      totalTests: 0, passedTests: 0, failedTests: 0, results: [], failures: [],
    };
  }

  const units = buildExecutionUnits(discovered, Boolean(opts.files));
  const totalFiles = discovered.length;
  const workerLimit = Math.min(opts.concurrency, units.length);
  const childEnv = buildExecutionEnv(opts.cwd);
  if (!opts.quiet) {
    process.stdout.write(`[e2e:nobuild] Running ${totalFiles} non-browser E2E files across ${units.length} unit(s) (concurrency=${workerLimit})...\n`);
  }

  const wallStart = performance.now();
  const queue = [...units];
  const results = [];
  const activeChildren = new Set();
  let inFlight = 0;
  let bailed = false;
  let maxActiveWorkers = 0;

  await new Promise((resolveAll) => {
    function abortActive() {
      for (const child of activeChildren) {
        try { child.kill('SIGKILL'); } catch { /* exited */ }
      }
    }
    function pump() {
      if (inFlight === 0 && (bailed || queue.length === 0)) {
        resolveAll();
        return;
      }
      while (!bailed && inFlight < workerLimit && queue.length > 0) {
        const unit = queue.shift();
        inFlight += 1;
        if (inFlight > maxActiveWorkers) maxActiveWorkers = inFlight;
        runUnit(unit, opts, childEnv, activeChildren).then((fileRecords) => {
          inFlight -= 1;
          for (const res of fileRecords) {
            if (bailed && !res.ok && results.some((r) => !r.ok)) continue;
            results.push(res);
            if (!opts.quiet) {
              const idx = `${results.length}/${totalFiles}`;
              if (res.ok) process.stdout.write(`  ✔ [${idx}] ${res.file} (${res.pass} pass, ${res.ms}ms)\n`);
              else process.stderr.write(`\n  ✖ [${idx}] ${res.file} failed (exit=${res.code}, ${res.ms}ms):\n${res.output}\n\n`);
            }
            if (!res.ok && opts.bail && !bailed) {
              bailed = true;
              abortActive();
            }
          }
          pump();
        });
      }
    }
    pump();
  });

  const wallMs = Math.round(performance.now() - wallStart);
  results.sort((a, b) => a.file.localeCompare(b.file));
  const failures = results.filter((r) => !r.ok);
  const passedFiles = results.length - failures.length;
  const totalTests = results.reduce((acc, r) => acc + r.tests, 0);
  const passedTests = results.reduce((acc, r) => acc + r.pass, 0);
  const failedTests = results.reduce((acc, r) => acc + r.fail, 0);
  const ok = !bailed && failures.length === 0 && results.length === totalFiles;

  if (!opts.quiet) {
    const mark = ok ? '✔' : '✖';
    const bailTag = bailed ? ' [BAILED]' : '';
    process.stdout.write(
      `${mark} [e2e:nobuild]${bailTag} ${passedFiles}/${totalFiles} files passed (${passedTests}/${totalTests} tests, maxWorkers=${maxActiveWorkers}/${workerLimit}) in ${wallMs}ms\n`,
    );
  }

  return {
    ok, bailed, wallMs, workerLimit, maxActiveWorkers,
    totalFiles, completedFiles: results.length, passedFiles, failedFiles: failures.length,
    totalTests, passedTests, failedTests, results, failures,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const summary = await runE2eNobuild(parseArgs(process.argv.slice(2)));
    process.exit(summary.ok ? 0 : 1);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
