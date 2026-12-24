#!/usr/bin/env node
/**
 * 非浏览器服务端 E2E 统一批次调度器 (`scripts/run-e2e-nobuild.mjs`)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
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

function testOutcome(data) {
  if (data.skip !== undefined) return 'skipped';
  if (data.todo !== undefined) return 'todo';
  if (data.details.passed) return 'pass';
  const error = data.details.error;
  if (['testAborted', 'cancelledByParent', 'testTimeoutFailure'].includes(error?.failureType)) return 'cancelled';
  // AbortSignal.abort() 的默认异常跨进程传递后只剩空的 Error。
  if (error?.name === 'Error' && !error.message && !error.code && !error.failureType) return 'cancelled';
  return 'fail';
}

// 批内逐文件隔离。中断时保留已完成的用例，正常结束时以文件自身的汇总为准。
// 外层汇总会计入空文件占位项，且把部分取消记成失败。
export default async function* batchReporter(source) {
  const pending = new Set(process.argv.slice(1).map((file) => path.resolve(file)));
  const parents = new Set();
  const registered = new Map();
  let rec;
  // 先读完本轮已到达的事件，再让 Node 中止还在等待的测试。
  process.once('message', () => setImmediate(() => process.emit('SIGTERM')));
  process.channel?.unref();
  for await (const { type, data } of source) {
    const { file, details } = data;
    if (!file) continue;
    if (type === 'test:enqueue') {
      if (rec && !(pending.has(file) && data.name === path.relative(process.cwd(), file))) {
        registered.set(data.testId, data);
      }
      continue;
    }
    if (type === 'test:dequeue') {
      // 用例也可能注册在入口导入的辅助模块里，统一归入当前文件。
      if (data.name !== path.relative(process.cwd(), file) || !pending.delete(file)) continue;
      rec = { file, ...emptyRecord(), complete: false };
      registered.clear();
      parents.clear();
    } else if (!rec) {
      continue;
    } else if (type === 'test:summary') {
      const { tests, passed: pass, failed: fail, skipped, cancelled, todo } = data.counts;
      Object.assign(rec, { tests, pass, fail, skipped, cancelled, todo, complete: true, ms: data.duration_ms });
    } else if (type === 'test:complete' && details.error?.exitCode !== undefined) {
      const { exitCode, signal, failureType } = details.error;
      if (exitCode === 1 && failureType === 'subtestsFailed') continue;
      rec.runnerError = `测试文件异常退出 (exit=${exitCode}, signal=${signal})`;
    } else if (type === 'test:fail' && !details.type) {
      rec.runnerError = details.error?.message || '测试钩子异常';
    } else if (type === 'test:complete' && !rec.complete) {
      // pass/fail 按声明顺序输出，前面的慢项会挡住已完成的并发子项。
      // 文件占位与子项的 ID 可能相同，只认本入口内实际注册的用例。
      const item = registered.get(data.testId);
      if (!item || item.file !== file || item.line !== data.line || item.column !== data.column) continue;
      registered.delete(data.testId);
      parents.add(data.parentId);
      const status = testOutcome(data);
      if (details.type === 'suite') {
        if (status === 'pass' && parents.has(data.testId)) continue;
        const issue = status === 'pass' ? 'empty' : status === 'fail' ? 'failed' : status;
        rec.suiteIssues.push({ name: data.name, status: issue });
      } else {
        rec.tests++;
        rec[status]++;
        if (status === 'fail') rec.failure = [rec.failure, `${data.name}: ${details.error?.message}`].filter(Boolean).join('\n');
      }
    } else {
      continue;
    }
    yield META_PREFIX + JSON.stringify(rec) + '\n';
  }
}

function buildExecutionEnv(cwd) {
  const env = { ...process.env };
  delete env.OWNCLASS_SECRET_KEY;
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

function runUnit(files, opts, childEnv, activeChildren, bail) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const args = [
      '--test', '--test-concurrency=1',
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      `--test-reporter=${import.meta.url}`, '--test-reporter-destination=stderr',
      ...files,
    ];
    const child = spawn(process.execPath, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: childEnv });
    const byRel = new Map();
    const diagnostics = [];
    let activeFile;
    let stdout = '';
    let runnerError = '';
    let timedOut = false;
    let stopped = false;
    let stopTimer;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      if (child.connected) child.send('stop', () => {});
      stopTimer = setTimeout(() => child.kill('SIGTERM'), 1000);
    };
    activeChildren.add(stop);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
    createInterface({ input: child.stderr }).on('line', (line) => {
      if (!line.startsWith(META_PREFIX)) {
        diagnostics.push(line);
        return;
      }
      try {
        const rec = JSON.parse(line.slice(META_PREFIX.length));
        const rel = path.relative(opts.cwd, rec.file).replace(/\\/g, '/');
        if (!files.includes(rel)) throw new Error('报告文件不属于本批测试');
        const counts = [rec.pass, rec.fail, rec.skipped, rec.cancelled, rec.todo];
        if (!counts.every((n) => Number.isSafeInteger(n) && n >= 0)
          || rec.tests !== counts.reduce((sum, n) => sum + n, 0)
          || typeof rec.complete !== 'boolean' || typeof rec.runnerError !== 'string'
          || (rec.ms !== undefined && !Number.isFinite(rec.ms))
          || (rec.failure !== undefined && typeof rec.failure !== 'string')
          || !Array.isArray(rec.suiteIssues) || !rec.suiteIssues.every((s) =>
            typeof s?.name === 'string' && typeof s.status === 'string')) {
          throw new Error('用例计数或套件记录无效');
        }
        activeFile = rel;
        byRel.set(rel, rec);
        if (rec.fail && !rec.complete) bail();
      } catch (err) {
        runnerError = `测试报告损坏: ${err.message}`;
      }
    });
    child.once('error', (err) => { runnerError = err.message; });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(stopTimer);
      activeChildren.delete(stop);
      const wallMs = Math.round(performance.now() - t0);
      const combinedOut = [stdout, ...diagnostics].join('\n').trim();
      const knownFailure = [...byRel.values()].some((r) =>
        r.fail || r.cancelled || r.runnerError || r.suiteIssues.some((s) => s.status === 'failed'));
      if (!stopped && code !== 0 && !(code === 1 && knownFailure)) {
        runnerError ||= `测试进程异常退出 (exit=${code}, signal=${signal})`;
      }
      const perFile = [];
      for (const file of files) {
        const data = byRel.get(file);
        if (stopped && !data && !(timedOut && !activeFile && file === files[0])) continue;
        const { complete, failure, ...rec } = data ?? emptyRecord();
        const timeout = timedOut && file === (activeFile ?? files[0]);
        if (timeout) rec.runnerError = `TIMEOUT after ${opts.timeoutMs}ms`;
        else if (runnerError) rec.runnerError = runnerError;
        else if (!complete && !rec.runnerError) {
          if (!stopped) rec.runnerError = '未收到测试文件汇总，入口为空或提前退出';
          else if (!rec.tests && !rec.suiteIssues.length) continue;
          else if (!rec.fail) rec.runnerError = '因其他用例失败中止';
        }
        const ok = !rec.runnerError && !rec.suiteIssues.length && rec.tests > 0 && rec.tests === rec.pass;
        const suites = rec.suiteIssues.map((s) => `suite ${s.status}: ${s.name}`);
        perFile.push({
          ...rec, file, ok,
          code: ok ? 0 : timeout ? 124 : (code || 1),
          signal: signal || null,
          ms: Math.max(1, Math.round(rec.ms ?? wallMs / files.length)),
          output: ok ? '' : [rec.runnerError, ...suites, (stopped || !complete) && failure, combinedOut].filter(Boolean).join('\n'),
        });
      }
      resolve(perFile);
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
  const queue = [...units];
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
        const files = opts.bail ? unit.splice(0, 1) : unit;
        inFlight += 1;
        if (inFlight > maxActiveWorkers) maxActiveWorkers = inFlight;
        runUnit(files, opts, childEnv, activeChildren, bail).then((fileRecords) => {
          inFlight -= 1;
          for (const res of fileRecords) {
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
          if (opts.bail && !bailed && unit.length) queue.unshift(unit);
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
    process.exit(summary.ok ? 0 : 1);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
