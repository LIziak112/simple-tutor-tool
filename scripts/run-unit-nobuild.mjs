#!/usr/bin/env node
/**
 * Multi-Channel Zero-Dependency Unit, TCK & Server Contract Runner (`scripts/run-unit-nobuild.mjs`)
 *
 * - Adopts all 46 pure unit/TCK/benchmark/release/server-contract `.test.mjs` & `.tck.mjs` files
 *   (including all 10 `apps/server/test/*.test.mjs` suites).
 * - Channel A runs `negative-types.test.mjs` (batched `tsc` fixture), Channel B runs the 35 fast
 *   unit/TCK files in a single shared process (`--test-isolation=none`), and Channel C runs
 *   `apps/server/test/*.test.mjs` with per-file process isolation so `https.request` mocks and
 *   SQLite test servers never bleed across suites.
 * - Enables `NODE_COMPILE_CACHE` and verifies exact passed-file and assertion counts (`PASSED: N/N files`).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ISOLATED_TSC_TEST = 'packages/workspace-shell/tests/negative-types.test.mjs';
const SERVER_TEST_PREFIX = 'apps/server/test/';
const SUMMARY_PREFIX = '__UNIT_CHANNEL_SUMMARY__:';

const REPORTER_SRC = `
export default async function* unitCounter(source) {
  const passedFiles = new Set();
  const failedFiles = new Set();
  let pass = 0, fail = 0, tests = 0;
  for await (const ev of source) {
    if (ev.type === 'test:pass' && ev.data.details?.type !== 'suite') {
      tests += 1;
      pass += 1;
      if (ev.data.file) passedFiles.add(ev.data.file);
    } else if (ev.type === 'test:fail') {
      if (ev.data.details?.type !== 'suite') {
        tests += 1;
        fail += 1;
      }
      if (ev.data.file) failedFiles.add(ev.data.file);
    }
  }
  yield '\\n${SUMMARY_PREFIX}' + JSON.stringify({
    passedFiles: [...passedFiles],
    failedFiles: [...failedFiles],
    tests,
    pass,
    fail,
  }) + '\\n';
}
`;
const REPORTER_URL = `data:text/javascript,${encodeURIComponent(REPORTER_SRC)}`;

function defaultUnitConcurrency() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
  if (cpus <= 2 || totalMemMb < 12_000) return 1;
  return Math.min(4, Math.max(2, Math.floor(cpus / 2)));
}

export function parseUnitArgs(argv) {
  const opts = { cwd: process.cwd(), includeAll: false, order: 'forward', concurrency: defaultUnitConcurrency() };
  for (const arg of argv) {
    if (arg.startsWith('--cwd=')) opts.cwd = path.resolve(arg.slice(6));
    else if (arg === '--include-all') opts.includeAll = true;
    else if (arg.startsWith('--order=')) opts.order = arg.slice(8);
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Math.max(1, Number(arg.slice(14)) || 1);
    else throw new Error(`[test:unit:nobuild] Unknown argument "${arg}"`);
  }
  if (opts.order !== 'forward' && opts.order !== 'reverse') {
    throw new Error(`[test:unit:nobuild] Invalid --order="${opts.order}". Expected "forward" or "reverse".`);
  }
  return opts;
}

export function discoverUnitFiles(cwd, includeAll = false) {
  const patterns = [
    'apps/server/test/*.test.mjs',
    'packages/**/tests/*.test.mjs',
    'specs/tests/*.test.mjs',
    'tests/auth/*.test.mjs',
    'tests/dst/*.test.mjs',
    'tests/recovery/*.test.mjs',
    'tests/redteam/*.test.mjs',
    'tests/shadow/*.test.mjs',
    'tests/tck/*.test.mjs',
    'tests/tck/block-host-surface.tck.mjs',
    'tests/gates/workspace-direct-dependencies.test.mjs',
    'tests/benchmark-baseline.test.mjs',
    'tests/release/*.test.mjs',
    'tests/ownclass-v22/*.test.mjs',
    'examples/**/*.test.mjs',
  ];
  if (includeAll) {
    patterns.push('tests/tck/*.tck.mjs', 'tests/gates/*.test.mjs');
  }
  return [
    ...new Set(
      patterns.flatMap((pat) =>
        fs.globSync(pat, {
          cwd,
          exclude: (name) => name === 'node_modules' || name === 'dist' || name === '.git',
        }),
      ),
    ),
  ]
    .map((f) => f.replaceAll('\\', '/'))
    .sort();
}

function defaultServerChannelConcurrency() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
  if (cpus <= 2 || totalMemMb < 12_000) return 1;
  return Math.min(4, Math.max(1, Math.floor(cpus / 2)));
}

function runChannel(label, files, cwd, env, isolateNone, concurrency = 0) {
  if (files.length === 0) {
    return Promise.resolve({ label, code: 0, ms: 0, passedFiles: [], failedFiles: [], tests: 0, pass: 0, fail: 0, output: '' });
  }
  return new Promise((resolve) => {
    const t0 = performance.now();
    const args = [
      '--test',
      ...(isolateNone ? ['--test-isolation=none'] : []),
      ...(!isolateNone && concurrency > 0 ? [`--test-concurrency=${concurrency}`] : []),
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      `--test-reporter=${REPORTER_URL}`,
      '--test-reporter-destination=stdout',
      ...files,
    ];
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    child.on('error', (err) => {
      resolve({ label, code: 1, ms: Math.round(performance.now() - t0), passedFiles: [], failedFiles: files, tests: 0, pass: 0, fail: 1, output: err.message });
    });
    child.on('close', (code) => {
      const ms = Math.round(performance.now() - t0);
      let summary = { passedFiles: [], failedFiles: [], tests: 0, pass: 0, fail: 0 };
      const cleanLines = [];
      for (const line of stdout.split('\n')) {
        if (line.startsWith(SUMMARY_PREFIX)) {
          try { summary = JSON.parse(line.slice(SUMMARY_PREFIX.length)); } catch { /* ignore */ }
        } else {
          cleanLines.push(line);
        }
      }
      const displayOut = `${cleanLines.join('\n').trim()}\n${stderr.trim()}`.trim();
      resolve({ label, code: code ?? 1, ms, ...summary, output: displayOut });
    });
  });
}

export async function runUnitNobuild(customOpts = {}) {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 22 || typeof fs.globSync !== 'function') {
    throw new Error(
      `[test:unit:nobuild] Requires Node.js >= 22 (repo engine: 24.x), running ${process.version} at ${process.execPath}.`,
    );
  }
  const opts = { ...parseUnitArgs([]), ...customOpts };
  const allFiles = discoverUnitFiles(opts.cwd, opts.includeAll);
  if (allFiles.length === 0) {
    throw new Error(`[test:unit:nobuild] Matched 0 test files in ${opts.cwd}`);
  }

  const ordered = opts.order === 'reverse' ? [...allFiles].reverse() : allFiles;
  const channelA = ordered.filter((f) => f === ISOLATED_TSC_TEST);
  const isIsolatedServerOrV22 = (f) => f.startsWith(SERVER_TEST_PREFIX) || f.startsWith('tests/ownclass-v22/');
  const channelC = ordered.filter((f) => f !== ISOLATED_TSC_TEST && isIsolatedServerOrV22(f));
  const channelB = ordered.filter((f) => f !== ISOLATED_TSC_TEST && !isIsolatedServerOrV22(f));
  const activeChannelCount = [channelA, channelB, channelC].filter((c) => c.length > 0).length;

  const compileCacheDir =
    process.env.NODE_COMPILE_CACHE || path.join(opts.cwd, 'node_modules', '.cache', 'ownclass-test', 'v8-compile-cache');
  fs.mkdirSync(compileCacheDir, { recursive: true });
  const childEnv = { ...process.env, NODE_COMPILE_CACHE: compileCacheDir };
  delete childEnv.OWNCLASS_SECRET_KEY;

  const t0 = performance.now();
  process.stdout.write(`[test:unit:nobuild] Running ${allFiles.length} test files (order=${opts.order}, channels=${activeChannelCount})...\n`);

  const serverConcurrency = Math.min(opts.concurrency, defaultServerChannelConcurrency());
  let resA, resB, resC;
  if (opts.concurrency <= 1) {
    resB = await runChannel('shared-unit', channelB, opts.cwd, childEnv, true);
    resC = await runChannel('server-contract', channelC, opts.cwd, childEnv, false, 1);
    resA = await runChannel('tsc-negative', channelA, opts.cwd, childEnv, false);
  } else {
    [resA, resB, resC] = await Promise.all([
      runChannel('tsc-negative', channelA, opts.cwd, childEnv, false),
      runChannel('shared-unit', channelB, opts.cwd, childEnv, true),
      runChannel('server-contract', channelC, opts.cwd, childEnv, false, serverConcurrency),
    ]);
  }

  for (const r of [resB, resC, resA]) {
    if (r.output) process.stdout.write(`${r.output}\n`);
  }

  const wallMs = Math.round(performance.now() - t0);
  const passedFileSet = new Set([...resA.passedFiles, ...resB.passedFiles, ...resC.passedFiles]);
  const failedFileSet = new Set([...resA.failedFiles, ...resB.failedFiles, ...resC.failedFiles]);
  const totalPass = resA.pass + resB.pass + resC.pass;
  const totalFail = resA.fail + resB.fail + resC.fail;
  const totalTests = resA.tests + resB.tests + resC.tests;
  const ok =
    resA.code === 0 &&
    resB.code === 0 &&
    resC.code === 0 &&
    totalFail === 0 &&
    failedFileSet.size === 0 &&
    passedFileSet.size === allFiles.length;

  const statusWord = ok ? 'PASSED' : 'FAILED';
  process.stdout.write(
    `[test:unit:nobuild] ${statusWord}: ${passedFileSet.size}/${allFiles.length} files, ${totalPass}/${totalTests} tests in ${wallMs}ms (shared=${resB.ms}ms, server=${resC.ms}ms, tsc=${resA.ms}ms)\n`,
  );

  return { ok, wallMs, totalFiles: allFiles.length, passedFiles: passedFileSet.size, totalTests, totalPass, totalFail };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const res = await runUnitNobuild(parseUnitArgs(process.argv.slice(2)));
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
