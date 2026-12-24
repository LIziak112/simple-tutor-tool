#!/usr/bin/env node
// 普通单测和 TCK 串行执行，服务端契约和 v2.2 可并发，类型反例单列。三组都按文件隔离。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { META_PREFIX, breakdown, emptyRecord, passed, totals, validReport } from './node-test-reporter.mjs';
import { GATE_TEST_GLOB, UNIT_TEST_GLOBS, toPosix } from './verify-routing-plan.mjs';

const ISOLATED_TSC_TEST = 'packages/workspace-shell/tests/negative-types.test.mjs';
const SERVER_TEST_PREFIX = 'apps/server/test/';
const REPORTER_PATH = fileURLToPath(new URL('./node-test-reporter.mjs', import.meta.url));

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
  const patterns = includeAll ? [...UNIT_TEST_GLOBS, GATE_TEST_GLOB] : UNIT_TEST_GLOBS;
  return fs.globSync(patterns, {
    cwd,
    exclude: (name) => /(?:^|[\\/])(?:node_modules|dist|\.git|\.vitest)(?:[\\/]|$)/.test(name),
  }).map(toPosix).sort();
}

function defaultServerChannelConcurrency() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
  if (cpus <= 2 || totalMemMb < 12_000) return 1;
  return Math.min(4, Math.max(1, Math.floor(cpus / 2)));
}

function runChannel(files, cwd, env, concurrency = 1) {
  if (!files.length) return Promise.resolve({ ms: 0, entries: [], output: '' });

  return new Promise((resolve) => {
    const t0 = performance.now();
    const args = [REPORTER_PATH, String(concurrency), ...files];
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const reports = new Map();
    let stdout = '';
    let stderr = '';
    let runnerError = '';
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
    child.on('message', (message) => {
      const rec = message?.[META_PREFIX];
      if (rec === undefined) return;
      if (!validReport(rec, message.failure) || !files.includes(rec.file) || reports.has(rec.file)) {
        runnerError = '测试报告损坏，入口或计数无效';
        return;
      }
      reports.set(rec.file, rec);
    });
    child.once('error', (err) => { runnerError = err.message; });
    child.once('close', (code, signal) => {
      if (code !== 0) runnerError ||= `测试通道异常退出 (exit=${code}, signal=${signal})`;
      const entries = files.map((file) => {
        const { complete, ...rec } = reports.get(file) ?? emptyRecord();
        if (runnerError) rec.runnerError = runnerError;
        else if (!complete) rec.runnerError ||= '未收到测试文件汇总，入口为空或提前退出';
        return { ...rec, file, ok: passed(rec) };
      });
      resolve({ ms: Math.round(performance.now() - t0), entries, output: [stdout, stderr].join('\n').trim() });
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
  opts.cwd = path.resolve(opts.cwd);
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
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.NODE_TEST_WORKER_ID;

  const t0 = performance.now();
  process.stdout.write(`[test:unit:nobuild] Running ${allFiles.length} test files (order=${opts.order}, channels=${activeChannelCount})...\n`);

  const serverConcurrency = Math.min(opts.concurrency, defaultServerChannelConcurrency());
  const shared = () => runChannel(channelB, opts.cwd, childEnv);
  const server = () => runChannel(channelC, opts.cwd, childEnv, serverConcurrency);
  const types = () => runChannel(channelA, opts.cwd, childEnv);
  const channels = opts.concurrency <= 1
    ? [await shared(), await server(), await types()]
    : await Promise.all([shared(), server(), types()]);

  for (const result of channels) {
    if (result.output) process.stdout.write(`${result.output}\n`);
  }
  const [resB, resC, resA] = channels;
  const wallMs = Math.round(performance.now() - t0);
  const entries = channels.flatMap((r) => r.entries);
  const counts = totals(entries);
  const passedFiles = entries.filter((row) => row.ok).length;
  const ok = passedFiles === allFiles.length;
  for (const row of entries) {
    if (row.ok) continue;
    process.stdout.write(`[test:unit:nobuild] file=${row.file} passed=${row.pass} ${breakdown(row)}\n`);
    if (row.runnerError) process.stdout.write(`  ${row.file}: ${row.runnerError}\n`);
    for (const issue of row.suiteIssues) process.stdout.write(`  suite ${issue.status}: ${issue.name}\n`);
  }
  process.stdout.write(`[test:unit:nobuild] ${breakdown(counts)}\n`);
  const statusWord = ok ? 'PASSED' : 'FAILED';
  process.stdout.write(
    `[test:unit:nobuild] ${statusWord}: ${passedFiles}/${allFiles.length} files, ${counts.pass}/${counts.tests} tests in ${wallMs}ms (shared=${resB.ms}ms, server=${resC.ms}ms, tsc=${resA.ms}ms)\n`,
  );

  return {
    ok, wallMs, totalFiles: allFiles.length, passedFiles, entries,
    totalTests: counts.tests, totalPass: counts.pass, totalFail: counts.fail,
    totalSkipped: counts.skipped, totalTodo: counts.todo, totalCancelled: counts.cancelled,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const res = await runUnitNobuild(parseUnitArgs(process.argv.slice(2)));
    process.exitCode = res.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
