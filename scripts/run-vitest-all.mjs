#!/usr/bin/env node
/**
 * OwnClass v3 全仓统一 Vitest 运行脚本 (`scripts/run-vitest-all.mjs`)
 *
 * 支持：
 * - `--scope=packages|server-e2e|web|all`（默认 `all`）
 * - `--changed` / `--changed=<ref>`（基于 Vitest 5.1 `recordDependencies` 与 `forceRerunTriggers` 的精确增量重跑）
 * - `--bail` / `--bail=<n>`（遇到指定失败用例数立即熔断退出）
 * - 自动启用 Node V8 字节码编译缓存（`NODE_COMPILE_CACHE`）与各套件独立 Vitest 缓存目录
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROOT_EXTERNAL_RERUN_GLOBS,
  resolveForceRerunTriggers,
} from '../tests/harness/external-test-inputs.mjs';

const VALID_SCOPES = new Set(['packages', 'server-e2e', 'web', 'all']);
const ANSI_RE = /\x1b\[[0-9;]*m/g;

function parseBailValue(raw, flagLabel) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`[test:vitest] Invalid ${flagLabel}="${raw}". Expected a non-negative integer.`);
  }
  return num;
}

export function parseArgs(argv) {
  const opts = {
    cwd: process.cwd(),
    scope: 'all',
    maxWorkers: 0,
    changed: false,
    bail: 0,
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
    } else if (arg === '--changed') {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        opts.changed = next;
        i += 1;
      } else {
        opts.changed = true;
      }
    } else if (arg.startsWith('--changed=')) {
      const ref = arg.slice(10).trim();
      opts.changed = ref ? ref : true;
    } else if (arg === '--bail') {
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        opts.bail = parseBailValue(next, '--bail');
        i += 1;
      } else {
        opts.bail = 1;
      }
    } else if (arg.startsWith('--bail=')) {
      opts.bail = parseBailValue(arg.slice(7), '--bail');
    } else {
      throw new Error(
        `[test:vitest] Unknown argument "${arg}". Supported: --scope=packages|server-e2e|web|all, --changed[=<ref>], --bail[=<n>], --max-workers=<n>`,
      );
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
  const filesLine = clean.match(/^\s*Test Files\s+(.+)$/m)?.[1] ?? '';
  const testsLine = clean.match(/^\s*Tests\s+(.+)$/m)?.[1] ?? '';
  const extractNum = (line, re) => {
    const m = line.match(re);
    return m ? Number(m[1]) : 0;
  };
  return {
    failedFiles: extractNum(filesLine, /(\d+)\s+failed/),
    passedFiles: extractNum(filesLine, /(\d+)\s+passed/),
    totalFiles: extractNum(filesLine, /\((\d+)\)/),
    failedTests: extractNum(testsLine, /(\d+)\s+failed/),
    passedTests: extractNum(testsLine, /(\d+)\s+passed/),
    totalTests: extractNum(testsLine, /\((\d+)\)/),
  };
}

function writeFileIfChanged(filePath, content) {
  if (fs.existsSync(filePath)) {
    try {
      if (fs.readFileSync(filePath, 'utf8') === content) return;
    } catch {
      // rewrite on read failure
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function ensureRootSuiteConfig(cwd, suiteName, extraTestProps = {}) {
  const cacheBaseDir = path.join(cwd, 'node_modules', '.cache', 'ownclass-test');
  const suiteCacheDir = path.join(cacheBaseDir, `vitest-${suiteName}`);
  const fsModuleCachePath = path.join(suiteCacheDir, 'fs-module-cache');
  const configPath = path.join(cacheBaseDir, `vitest-${suiteName}.config.mjs`);
  const rerunTriggers = resolveForceRerunTriggers(cwd, ROOT_EXTERNAL_RERUN_GLOBS);

  const configObj = {
    root: cwd,
    cacheDir: suiteCacheDir,
    test: {
      name: suiteName,
      ...extraTestProps,
      fsModuleCachePath,
      experimental: {
        recordDependencies: true,
      },
      forceRerunTriggers: rerunTriggers,
    },
  };
  const content = `export default ${JSON.stringify(configObj, null, 2)};\n`;
  writeFileIfChanged(configPath, content);
  return configPath;
}

function buildExecutionEnv(cwd) {
  if (process.env.NODE_DISABLE_COMPILE_CACHE) {
    return { ...process.env };
  }
  const defaultV8CacheDir = path.join(cwd, 'node_modules', '.cache', 'ownclass-test', 'v8-compile-cache');
  const compileCacheDir = process.env.NODE_COMPILE_CACHE || defaultV8CacheDir;
  fs.mkdirSync(compileCacheDir, { recursive: true });
  return {
    ...process.env,
    NODE_COMPILE_CACHE: compileCacheDir,
  };
}

function buildSuites(opts) {
  const { cwd, scope, maxWorkers: explicitMaxWorkers, changed, bail } = opts;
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

  const incrementalArgs = changed
    ? [typeof changed === 'string' ? `--changed=${changed}` : '--changed', '--passWithNoTests']
    : [];
  const bailArgs = bail > 0 ? [`--bail=${bail}`] : [];
  const sharedRunFlags = [...workerArgs, ...incrementalArgs, ...bailArgs];

  const allSuites = [];
  if (scope === 'all' || scope === 'packages') {
    const pkgFiles = fs.globSync('packages/{contract,md-dsl,grading}/src/**/*.{test,spec}.ts', {
      cwd,
      exclude: (name) => name === 'node_modules' || name === 'dist',
    }).sort();
    if (pkgFiles.length === 0) {
      throw new Error(`[test:vitest] Matched 0 package test files in ${cwd}`);
    }
    const pkgConfig = ensureRootSuiteConfig(cwd, 'packages', { pool: 'vmThreads' });
    allSuites.push({
      name: 'packages',
      cwd,
      args: [
        vitestBin,
        'run',
        `--config=${pkgConfig}`,
        '--pool=vmThreads',
        '--experimental.recordDependencies',
        ...sharedRunFlags,
        'packages/contract/src',
        'packages/md-dsl/src',
        'packages/grading/src',
      ],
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
    const e2eConfig = ensureRootSuiteConfig(cwd, 'server-e2e');
    allSuites.push({
      name: 'server-e2e',
      cwd,
      args: [
        vitestBin,
        'run',
        `--config=${e2eConfig}`,
        '--experimental.recordDependencies',
        ...sharedRunFlags,
        ...e2eFiles,
      ],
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
      args: ['--max-old-space-size=4096', vitestBin, 'run', ...sharedRunFlags],
    });
  }

  return allSuites;
}

function runSuite(suite, childEnv, isChangedMode) {
  return new Promise((resolve) => {
    process.stdout.write(`\n▶ [vitest:${suite.name}] Starting in ${suite.cwd} ...\n`);
    const t0 = performance.now();
    const child = spawn(process.execPath, suite.args, {
      cwd: suite.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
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
      resolve({
        name: suite.name,
        ok: false,
        skipped: false,
        code: 1,
        ms: Math.round(performance.now() - t0),
        failedFiles: 0,
        passedFiles: 0,
        totalFiles: 0,
        failedTests: 0,
        passedTests: 0,
        totalTests: 0,
      });
    });
    child.on('close', (code) => {
      const ms = Math.round(performance.now() - t0);
      const counts = parseVitestCounts(combined);
      const exitZero = code === 0 && counts.failedFiles === 0 && counts.failedTests === 0;
      const skipped = Boolean(isChangedMode) && exitZero && counts.passedFiles === 0;
      const ok = Boolean(isChangedMode) ? exitZero : exitZero && counts.passedFiles > 0;
      resolve({ name: suite.name, ok, skipped, code: code ?? 1, ms, ...counts });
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
  const childEnv = buildExecutionEnv(opts.cwd);
  const suites = buildSuites(opts);
  const isChangedMode = Boolean(opts.changed);
  const wallStart = performance.now();
  const summaries = [];

  for (const suite of suites) {
    const res = await runSuite(suite, childEnv, isChangedMode);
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
    if (s.skipped) {
      process.stdout.write(`  ${mark} [${s.name}] skipped (0 affected) (${s.ms}ms)\n`);
    } else {
      process.stdout.write(`  ${mark} [${s.name}] files=${s.passedFiles} tests=${s.passedTests} (${s.ms}ms)\n`);
    }
  }
  const modeSuffix = isChangedMode
    ? `, mode=${typeof opts.changed === 'string' ? `changed:${opts.changed}` : 'changed'}`
    : '';
  process.stdout.write(
    `${allOk ? '✔' : '✖'} Total (scope=${opts.scope}${modeSuffix}): ${totalFiles} test files, ${totalTests} tests in ${wallMs}ms\n`,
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
