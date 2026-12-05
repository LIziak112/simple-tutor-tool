#!/usr/bin/env node
/**
 * OwnClass v3 全仓统一 Vitest 运行脚本 (`scripts/run-vitest-all.mjs`)
 *
 * 支持 `--scope=packages|server-e2e|web|all`（默认 `all`）：
 * - `packages`：`packages/contract`、`packages/md-dsl`、`packages/grading` 全部契约、DSL 与判分单测
 * - `server-e2e`：`tests/e2e/*.test.ts` 全部服务端真实 SQLite/MCP/附件与备忘录集成测试
 * - `web`：`apps/web` 全量组件与前端状态 Vitest 测试（自动注入 `--max-old-space-size=4096`）
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VALID_SCOPES = new Set(['packages', 'server-e2e', 'web', 'all']);
const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function parseArgs(argv) {
  const opts = {
    cwd: process.cwd(),
    scope: 'all',
    maxWorkers: 0,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--cwd=')) {
      opts.cwd = path.resolve(arg.slice(6));
    } else if (arg.startsWith('--scope=')) {
      opts.scope = arg.slice(8);
    } else if (arg === '--scope' && argv[i + 1]) {
      opts.scope = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--max-workers=')) {
      opts.maxWorkers = Math.max(1, Number(arg.slice(14)) || 1);
    } else {
      throw new Error(`[test:vitest] Unknown argument "${arg}". Supported: --scope=packages|server-e2e|web|all`);
    }
  }
  if (!VALID_SCOPES.has(opts.scope)) {
    throw new Error(
      `[test:vitest] Invalid --scope="${opts.scope}". Expected one of: packages, server-e2e, web, all`,
    );
  }
  return opts;
}

function parseVitestCounts(rawOutput) {
  const clean = rawOutput.replace(ANSI_RE, '');
  const filesMatch = clean.match(/Test Files\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed\s*\((\d+)\)/);
  const testsMatch = clean.match(/Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed\s*\((\d+)\)/);
  return {
    passedFiles: filesMatch ? Number(filesMatch[2]) : 0,
    totalFiles: filesMatch ? Number(filesMatch[3]) : 0,
    passedTests: testsMatch ? Number(testsMatch[2]) : 0,
    totalTests: testsMatch ? Number(testsMatch[3]) : 0,
  };
}

function buildSuites(cwd, scope, explicitMaxWorkers) {
  const vitestBin = path.join(cwd, 'node_modules', 'vitest', 'vitest.mjs');
  if (!fs.existsSync(vitestBin)) {
    throw new Error(`[test:vitest] Cannot find Vitest entry at ${vitestBin}`);
  }

  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const workerArgs = explicitMaxWorkers > 0
    ? [`--maxWorkers=${explicitMaxWorkers}`]
    : !process.env.CI
      ? [`--maxWorkers=${Math.max(1, cpus)}`]
      : [];

  const allSuites = [];
  if (scope === 'all' || scope === 'packages') {
    const pkgFiles = fs.globSync('packages/{contract,md-dsl,grading}/src/**/*.{test,spec}.ts', {
      cwd,
      exclude: (name) => name === 'node_modules' || name === 'dist',
    }).sort();
    if (pkgFiles.length === 0) {
      throw new Error(`[test:vitest] Matched 0 package test files in ${cwd}`);
    }
    allSuites.push({
      name: 'packages',
      cwd,
      args: [vitestBin, 'run', '--pool=vmThreads', ...workerArgs, 'packages/contract/src', 'packages/md-dsl/src', 'packages/grading/src'],
    });
  }

  if (scope === 'all' || scope === 'server-e2e') {
    const e2eFiles = fs.globSync('tests/e2e/*.test.ts', {
      cwd,
      exclude: (name) => name === 'node_modules' || name === 'dist',
    }).sort();
    if (e2eFiles.length === 0) {
      throw new Error(`[test:vitest] Matched 0 tests/e2e/*.test.ts files in ${cwd}`);
    }
    allSuites.push({
      name: 'server-e2e',
      cwd,
      args: [vitestBin, 'run', ...workerArgs, ...e2eFiles],
    });
  }

  if (scope === 'all' || scope === 'web') {
    const webDir = path.join(cwd, 'apps', 'web');
    const webFiles = fs.globSync('src/**/*.{test,spec}.{ts,tsx}', {
      cwd: webDir,
      exclude: (name) => name === 'node_modules' || name === 'dist',
    });
    if (webFiles.length === 0) {
      throw new Error(`[test:vitest] Matched 0 apps/web test files in ${webDir}`);
    }
    allSuites.push({
      name: 'web',
      cwd: webDir,
      args: ['--max-old-space-size=4096', vitestBin, 'run', ...workerArgs],
    });
  }

  return allSuites;
}

function runSuite(suite) {
  return new Promise((resolve) => {
    process.stdout.write(`\n▶ [vitest:${suite.name}] Starting in ${suite.cwd} ...\n`);
    const t0 = performance.now();
    const child = spawn(process.execPath, suite.args, {
      cwd: suite.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    let combined = '';
    child.stdout.on('data', (chunk) => {
      process.stdout.write(chunk);
      combined += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      process.stderr.write(chunk);
      combined += chunk.toString();
    });
    child.on('error', (err) => {
      process.stderr.write(`[vitest:${suite.name}] Spawn error: ${err.message}\n`);
      resolve({ name: suite.name, ok: false, code: 1, ms: Math.round(performance.now() - t0), passedFiles: 0, passedTests: 0 });
    });
    child.on('close', (code) => {
      const ms = Math.round(performance.now() - t0);
      const counts = parseVitestCounts(combined);
      const ok = code === 0 && counts.passedFiles > 0;
      resolve({ name: suite.name, ok, code: code ?? 1, ms, ...counts });
    });
  });
}

export async function runVitestAll(customOpts = {}) {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 22 || typeof fs.globSync !== 'function') {
    throw new Error(
      `[test:vitest] Requires Node.js >= 22 (repo engine: 24.x), running ${process.version} at ${process.execPath}`,
    );
  }
  const opts = { ...parseArgs([]), ...customOpts };
  const suites = buildSuites(opts.cwd, opts.scope, opts.maxWorkers);
  const wallStart = performance.now();
  const summaries = [];

  for (const suite of suites) {
    const res = await runSuite(suite);
    summaries.push(res);
    if (!res.ok) break;
  }

  const wallMs = Math.round(performance.now() - wallStart);
  const totalFiles = summaries.reduce((acc, s) => acc + s.passedFiles, 0);
  const totalTests = summaries.reduce((acc, s) => acc + s.passedTests, 0);
  const allOk = summaries.length === suites.length && summaries.every((s) => s.ok);

  process.stdout.write('\n=== Vitest Summary ===\n');
  for (const s of summaries) {
    const mark = s.ok ? '✔' : '✖';
    process.stdout.write(`  ${mark} [${s.name}] files=${s.passedFiles} tests=${s.passedTests} (${s.ms}ms)\n`);
  }
  process.stdout.write(
    `${allOk ? '✔' : '✖'} Total (scope=${opts.scope}): ${totalFiles} test files, ${totalTests} tests in ${wallMs}ms\n`,
  );

  return { ok: allOk, wallMs, totalFiles, totalTests, summaries };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const res = await runVitestAll(opts);
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
