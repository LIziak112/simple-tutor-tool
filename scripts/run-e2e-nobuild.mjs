#!/usr/bin/env node
/**
 * Concurrent Non-Browser Node E2E Scheduler (`scripts/run-e2e-nobuild.mjs`)
 *
 * - Discovers `tests/e2e/*.test.mjs` while excluding `BROWSER_OWNED_E2E_FILES`.
 * - Schedules independent E2E files concurrently across `os.availableParallelism()` workers
 *   using Longest-Processing-Time-First (LPT) priority tiers to eliminate tail stragglers.
 * - Supports `--cwd=<dir>`, `--concurrency=<n>`, `--bail`, and `--files=<f1,f2>`.
 * - Fails closed on 0 matched files or missing `--files` entries (zero false-green).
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

function schedulePriorityTier(relFile) {
  if (relFile.endsWith('/wave3-migration.test.mjs')) return 0;
  if (/(?:wave2-migration|teacher-analytics-pr228)\.test\.mjs$/.test(relFile)) return 1;
  if (/(?:backend-surface-pr229|stage-218|mcp-report|teacher-backup|formal-assignment|formal-ai-task-lifecycle|content-import-contract|portal-contract-regression)/.test(relFile)) {
    return 2;
  }
  return 3;
}

function defaultConcurrency() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, cpus);
}

export function discoverNonBrowserE2eFiles(cwd = process.cwd()) {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 22 || typeof fs.globSync !== 'function') {
    throw new Error(
      `[e2e:nobuild] Requires Node.js >= 22 (repo engine: 24.x), running ${process.version} at ${process.execPath}`,
    );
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
  const opts = {
    cwd: process.cwd(),
    concurrency: defaultConcurrency(),
    bail: false,
    files: null,
    timeoutMs: 600_000,
    quiet: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--cwd=')) {
      opts.cwd = path.resolve(arg.slice(6));
    } else if (arg === '--cwd' && argv[i + 1]) {
      opts.cwd = path.resolve(argv[++i]);
    } else if (arg.startsWith('--concurrency=')) {
      const n = Number(arg.slice(14));
      if (!Number.isInteger(n) || n < 1) throw new Error(`[e2e:nobuild] Invalid --concurrency: "${arg.slice(14)}"`);
      opts.concurrency = n;
    } else if (arg === '--concurrency' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1) throw new Error(`[e2e:nobuild] Invalid --concurrency: "${argv[i]}"`);
      opts.concurrency = n;
    } else if (arg === '--bail') {
      opts.bail = true;
    } else if (arg.startsWith('--files=')) {
      opts.files = arg.slice(8).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--files' && argv[i + 1] !== undefined) {
      opts.files = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--timeout-ms=')) {
      opts.timeoutMs = Math.max(1000, Number(arg.slice(13)) || 600_000);
    } else if (arg === '--quiet') {
      opts.quiet = true;
    } else {
      throw new Error(
        `[e2e:nobuild] Unknown argument "${arg}". Supported: --cwd=<dir> --concurrency=<n> --bail --files=<f1,f2>`,
      );
    }
  }
  return opts;
}

function resolveTargetFiles(cwd, explicitFiles) {
  if (explicitFiles === null || explicitFiles === undefined) {
    return discoverNonBrowserE2eFiles(cwd);
  }
  if (!Array.isArray(explicitFiles) || explicitFiles.length === 0) {
    return [];
  }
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

function parseNodeTestCounts(output) {
  const clean = output.replace(/\x1b\[[0-9;]*m/g, '');
  const pickLast = (re) => {
    const matches = [...clean.matchAll(re)];
    return matches.length > 0 ? Number(matches[matches.length - 1][1]) : null;
  };
  const tests = pickLast(/^(?:ℹ|#)\s+tests\s+(\d+)/gm) ?? 0;
  const pass = pickLast(/^(?:ℹ|#)\s+pass\s+(\d+)/gm) ?? 0;
  const fail = pickLast(/^(?:ℹ|#)\s+fail\s+(\d+)/gm) ?? 0;
  return { tests, pass, fail };
}

function runSingleFile(relFile, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const env = { ...process.env };
    delete env.OWNCLASS_SECRET_KEY;
    const child = spawn(process.execPath, ['--test', '--test-reporter=spec', relFile], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        file: relFile, ok: false, code: -1, signal: null,
        ms: Math.round(performance.now() - t0), tests: 0, pass: 0, fail: 1, output: err.message,
      });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const ms = Math.round(performance.now() - t0);
      const combined = `${stdout}${stderr}`.trim();
      const counts = parseNodeTestCounts(combined);
      const ok = !timedOut && code === 0 && counts.fail === 0 && counts.pass > 0;
      resolve({
        file: relFile,
        ok,
        code: timedOut ? 124 : (code ?? 1),
        signal: signal || null,
        ms,
        ...counts,
        output: timedOut ? `TIMEOUT after ${timeoutMs}ms\n${combined}`.trim() : combined,
      });
    });
  });
}

export async function runE2eNobuild(customOpts = {}) {
  const opts = { ...parseArgs([]), ...customOpts };
  opts.cwd = path.resolve(opts.cwd);
  opts.concurrency = Math.max(1, Number(opts.concurrency) || defaultConcurrency());

  const discovered = resolveTargetFiles(opts.cwd, opts.files);
  if (discovered.length === 0) {
    if (!opts.quiet) {
      process.stderr.write(`[e2e:nobuild] Matched 0 test files in ${opts.cwd} (zero-file false green is forbidden).\n`);
    }
    return {
      ok: false, bailed: false, wallMs: 0, workerLimit: 0, maxActiveWorkers: 0,
      totalFiles: 0, completedFiles: 0, passedFiles: 0, failedFiles: 0,
      totalTests: 0, passedTests: 0, failedTests: 0, results: [], failures: [],
    };
  }

  // Schedule longest suites first (only when running default discovery; preserve explicit --files order)
  const queue = opts.files
    ? [...discovered]
    : [...discovered].sort((a, b) => schedulePriorityTier(a) - schedulePriorityTier(b) || a.localeCompare(b));

  const totalFiles = discovered.length;
  const workerLimit = Math.min(opts.concurrency, totalFiles);
  if (!opts.quiet) {
    process.stdout.write(`[e2e:nobuild] Running ${totalFiles} non-browser E2E files (concurrency=${workerLimit})...\n`);
  }

  const wallStart = performance.now();
  const results = [];
  let inFlight = 0;
  let bailed = false;
  let maxActiveWorkers = 0;

  await new Promise((resolveAll) => {
    function pump() {
      if (inFlight === 0 && (bailed || queue.length === 0)) {
        resolveAll();
        return;
      }
      while (!bailed && inFlight < workerLimit && queue.length > 0) {
        const file = queue.shift();
        inFlight += 1;
        if (inFlight > maxActiveWorkers) maxActiveWorkers = inFlight;
        runSingleFile(file, opts.cwd, opts.timeoutMs).then((res) => {
          inFlight -= 1;
          results.push(res);
          if (!opts.quiet) {
            const idx = `${results.length}/${totalFiles}`;
            if (res.ok) {
              process.stdout.write(`  ✔ [${idx}] ${res.file} (${res.pass} pass, ${res.ms}ms)\n`);
            } else {
              process.stderr.write(`\n  ✖ [${idx}] ${res.file} failed (exit=${res.code}, ${res.ms}ms):\n${res.output}\n\n`);
            }
          }
          if (!res.ok && opts.bail) bailed = true;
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
  const ok = failures.length === 0 && results.length === totalFiles;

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
    const opts = parseArgs(process.argv.slice(2));
    const summary = await runE2eNobuild(opts);
    process.exit(summary.ok ? 0 : 1);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
