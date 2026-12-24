#!/usr/bin/env node
/**
 * 非浏览器服务端 E2E 统一批次调度器 (`scripts/run-e2e-nobuild.mjs`)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';

export const BROWSER_OWNED_E2E_FILES = [
  'tests/e2e/production-web-serving.test.mjs',
  'tests/e2e/browser-ink-canvas.test.mjs',
  'tests/e2e/browser-responsive-visual-regression.test.mjs',
];

const BROWSER_OWNED_SET = new Set(BROWSER_OWNED_E2E_FILES);
const META_PREFIX = '__OC_BATCH_META__';

// 长耗时迁移套件及因篡改全局 https.request/dns.lookup 而需独立进程隔离的套件
const ISOLATED_HEAVY_FILES = new Set([
  'tests/e2e/wave3-migration.test.mjs',
  'tests/e2e/wave2-migration.test.mjs',
  'tests/e2e/ai-policy-and-connection-diagnostics.test.mjs',
]);

function schedulePriorityTier(relFile) {
  if (relFile.endsWith('/wave3-migration.test.mjs')) return 0;
  if (relFile.endsWith('/wave2-migration.test.mjs')) return 1;
  if (/(?:ai-policy-and-connection-diagnostics|library-authoring-and-personal-workspace|learning-pack-export|teacher-analytics-contract|student-memo-routes)\.test\.mjs$/.test(relFile)) {
    return 2;
  }
  if (/(?:course-catalog-and-question-review|admin-roster-and-preference-revisions|ordering-grading-and-self-review|mcp-report|mcp-memo|memo-media|teacher-backup|formal-assignment|formal-ai-task-lifecycle|content-import-contract|portal-contract-regression)/.test(relFile)) {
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

function emptyRecord() {
  return { tests: 0, pass: 0, fail: 0, skipped: 0, cancelled: 0, todo: 0, suiteIssues: [], runnerError: '' };
}

function hasReportedFailure(rec) {
  return rec.fail > 0 || rec.cancelled > 0 || rec.runnerError !== ''
    || rec.suiteIssues.some((s) => s.status === 'failed' || s.status === 'cancelled');
}

function testOutcome(data) {
  if (data.skip !== undefined) return 'skipped';
  if (data.todo !== undefined) return 'todo';
  if (data.details.passed) return 'pass';
  const reason = data.details.error?.failureType;
  return ['testAborted', 'cancelledByParent', 'testTimeoutFailure'].includes(reason) ? 'cancelled' : 'fail';
}

// 同步接收每个完成事件，避免测试清理阻塞事件循环后，已完成的用例还留在读取队列里。
export default class FileReporter extends Transform {
  #record = { ...emptyRecord(), complete: false };
  #parents = new Set();

  constructor() {
    super({ writableObjectMode: true });
    process.once('message', (message) => {
      if (message === 'stop') process.send({ [META_PREFIX]: this.#record }, () => process.exit(1));
    });
    process.channel.unref();
  }

  _transform({ type, data }, encoding, done) {
    const rec = this.#record;
    let failure;
    if (type === 'test:summary') {
      const { tests, passed: pass, failed: fail, skipped, cancelled, todo } = data.counts;
      Object.assign(rec, { tests, pass, fail, skipped, cancelled, todo, complete: true, ms: data.duration_ms });
      if (data.success === false && !hasReportedFailure(rec)) rec.runnerError = 'Node 报告测试文件执行失败';
    } else if (type === 'test:fail' && !data.details.type) {
      rec.runnerError = data.details.error?.message || '测试钩子异常';
    } else if (type === 'test:complete') {
      // pass/fail 按声明顺序输出，前面的慢项会挡住已完成的并发子项。
      this.#parents.add(data.parentId);
      const status = testOutcome(data);
      if (data.details.type === 'suite') {
        if (status === 'pass' && this.#parents.has(data.testId)) return done();
        const issue = status === 'pass' ? 'empty' : status === 'fail' ? 'failed' : status;
        rec.suiteIssues.push({ name: data.name, status: issue });
      } else {
        rec.tests++;
        rec[status]++;
        if (status === 'fail') failure = `${data.name}: ${data.details.error?.message}`;
      }
    } else {
      return done();
    }
    process.send({ [META_PREFIX]: rec, failure });
    done();
  }
}

function buildExecutionEnv(cwd) {
  const env = { ...process.env };
  delete env.OWNCLASS_SECRET_KEY;
  // 继承父测试的上下文会让 Node 用内置报告器替换此处的文件报告器。
  delete env.NODE_TEST_CONTEXT;
  if (!env.NODE_DISABLE_COMPILE_CACHE && !env.NODE_COMPILE_CACHE) {
    const cacheDir = path.join(cwd, 'node_modules', '.cache', 'ownclass-test', 'v8-compile-cache');
    try { fs.mkdirSync(cacheDir, { recursive: true }); env.NODE_COMPILE_CACHE = cacheDir; } catch { /* 忽略 */ }
  }
  return env;
}

function buildExecutionUnits(files, explicitFiles) {
  const singleBatch = explicitFiles || files.length <= 8;
  const sorted = singleBatch ? files : [...files].sort((a, b) => schedulePriorityTier(a) - schedulePriorityTier(b) || a.localeCompare(b));
  const isolated = sorted.filter((f) => ISOLATED_HEAVY_FILES.has(f)).map((f) => [f]);
  const batchable = sorted.filter((f) => !ISOLATED_HEAVY_FILES.has(f));
  const batchSize = singleBatch ? files.length : 8;
  const batches = [];
  for (let i = 0; i < batchable.length; i += batchSize) {
    batches.push(batchable.slice(i, i + batchSize));
  }
  return [...isolated, ...batches];
}

function runFile(file, deadline, opts, childEnv, activeChildren, bail) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    // 一个进程只运行一个入口。Node 直接加载文件，导入异常不会被吞掉。
    const args = [
      '--test-concurrency=1',
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      `--test-reporter=${import.meta.url}`, '--test-reporter-destination=stderr',
      file,
    ];
    const child = spawn(process.execPath, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: childEnv });
    let rec = { ...emptyRecord(), complete: false };
    const failures = [];
    let stdout = '';
    let stderr = '';
    let runnerError = '';
    let timedOut = false;
    let stopped = false;
    let stopTimer;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      if (child.connected) child.send('stop', () => {});
      stopTimer = setTimeout(() => child.kill('SIGKILL'), 1000);
    };
    activeChildren.add(stop);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, Math.max(1, deadline - t0));
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
    child.on('message', (message) => {
      const next = message?.[META_PREFIX];
      if (next === undefined) return;
      const counts = [next?.pass, next?.fail, next?.skipped, next?.cancelled, next?.todo];
      if (!counts.every((n) => Number.isSafeInteger(n) && n >= 0)
        || next.tests !== counts.reduce((sum, n) => sum + n, 0)
        || typeof next.complete !== 'boolean' || typeof next.runnerError !== 'string'
        || (next.ms !== undefined && !Number.isFinite(next.ms))
        || (message.failure !== undefined && typeof message.failure !== 'string')
        || !Array.isArray(next.suiteIssues) || !next.suiteIssues.every((s) =>
          typeof s?.name === 'string' && typeof s.status === 'string')) {
        runnerError = '测试报告损坏，用例计数或套件记录无效';
        return;
      }
      rec = next;
      if (message.failure) failures.push(message.failure);
      if (rec.fail && !rec.complete) bail();
    });
    child.once('error', (err) => { runnerError = err.message; });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(stopTimer);
      activeChildren.delete(stop);
      const { complete, ...result } = rec;
      if (timedOut) runnerError = `TIMEOUT after ${opts.timeoutMs}ms`;
      else if (!stopped && code !== 0 && !(code === 1 && hasReportedFailure(rec))) {
        runnerError ||= `测试进程异常退出 (exit=${code}, signal=${signal})`;
      } else if (!complete && !rec.runnerError) {
        if (!stopped) runnerError ||= '未收到测试文件汇总，入口为空或提前退出';
        else if (!rec.tests && !rec.suiteIssues.length) return resolve(null);
        else if (!rec.fail) runnerError ||= '因其他用例失败中止';
      }
      result.runnerError = runnerError || rec.runnerError;
      const ok = !result.runnerError && !rec.suiteIssues.length && rec.tests > 0 && rec.tests === rec.pass;
      const suites = rec.suiteIssues.map((s) => `suite ${s.status}: ${s.name}`);
      const detail = stopped || !complete ? failures : [];
      resolve({
        ...result, file, ok,
        code: ok ? 0 : timedOut ? 124 : (code || 1),
        signal: signal || null,
        ms: Math.max(1, Math.round(rec.ms ?? (performance.now() - t0))),
        output: ok ? '' : [result.runnerError, ...suites, ...detail, stdout, stderr].filter(Boolean).join('\n').trim(),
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
    if (!opts.quiet) process.stderr.write(`[e2e:nobuild] Matched 0 test files in ${opts.cwd} (zero-file false green is forbidden).\n`);
    return {
      ok: false, bailed: false, wallMs: 0, workerLimit: 0, maxActiveWorkers: 0,
      totalFiles: 0, completedFiles: 0, passedFiles: 0, failedFiles: 0,
      totalTests: 0, passedTests: 0, failedTests: 0, skippedTests: 0, cancelledTests: 0, todoTests: 0,
      results: [], failures: [],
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
  const queue = units.map((files) => ({ files }));
  const results = [];
  const activeChildren = new Set();
  let inFlight = 0;
  let bailed = false;
  let maxActiveWorkers = 0;

  await new Promise((resolveAll) => {
    function bail() {
      if (!opts.bail || bailed) return;
      bailed = true;
      for (const stop of activeChildren) stop();
    }
    function pump() {
      if (inFlight === 0 && (bailed || queue.length === 0)) {
        resolveAll();
        return;
      }
      while (!bailed && inFlight < workerLimit && queue.length > 0) {
        const unit = queue.shift();
        unit.deadline ??= performance.now() + opts.timeoutMs;
        const file = unit.files.shift();
        inFlight += 1;
        if (inFlight > maxActiveWorkers) maxActiveWorkers = inFlight;
        runFile(file, unit.deadline, opts, childEnv, activeChildren, bail).then((res) => {
          inFlight -= 1;
          if (res) {
            results.push(res);
            if (!opts.quiet) {
              const idx = `${results.length}/${totalFiles}`;
              if (res.ok) process.stdout.write(`  ✔ [${idx}] ${res.file} (${res.pass} pass, ${res.ms}ms)\n`);
              else process.stderr.write(
                `\n  ✖ [${idx}] ${res.file} failed (exit=${res.code}, ${res.ms}ms):\n` +
                `[e2e:nobuild] file=${res.file} passed=${res.pass} failed=${res.fail} skipped=${res.skipped} cancelled=${res.cancelled} todo=${res.todo}\n` +
                `${res.output}\n\n`,
              );
            }
            if (!res.ok) bail();
          }
          if (!bailed && unit.files.length && performance.now() < unit.deadline) queue.unshift(unit);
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
  const skippedTests = results.reduce((acc, r) => acc + r.skipped, 0);
  const cancelledTests = results.reduce((acc, r) => acc + r.cancelled, 0);
  const todoTests = results.reduce((acc, r) => acc + r.todo, 0);
  const ok = !bailed && failures.length === 0 && results.length === totalFiles;

  if (!opts.quiet) {
    const mark = ok ? '✔' : '✖';
    const bailTag = bailed ? ' [BAILED]' : '';
    process.stdout.write(`[e2e:nobuild] failed=${failedTests} skipped=${skippedTests} cancelled=${cancelledTests} todo=${todoTests}\n`);
    process.stdout.write(
      `${mark} [e2e:nobuild]${bailTag} ${passedFiles}/${totalFiles} files passed (${passedTests}/${totalTests} tests, maxWorkers=${maxActiveWorkers}/${workerLimit}) in ${wallMs}ms\n`,
    );
  }

  return {
    ok, bailed, wallMs, workerLimit, maxActiveWorkers,
    totalFiles, completedFiles: results.length, passedFiles, failedFiles: failures.length,
    totalTests, passedTests, failedTests, skippedTests, cancelledTests, todoTests, results, failures,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const summary = await runE2eNobuild(parseArgs(process.argv.slice(2)));
    process.exitCode = summary.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
