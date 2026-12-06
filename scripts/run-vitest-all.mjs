#!/usr/bin/env node
/**
 * OwnClass v3 全仓统一 Vitest 运行脚本 (`scripts/run-vitest-all.mjs`)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ROOT_EXTERNAL_RERUN_GLOBS, resolveForceRerunTriggers } from '../tests/harness/external-test-inputs.mjs';

const VALID_SCOPES = new Set(['packages', 'server-e2e', 'web', 'all']);
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const COMMENT_OR_STR_RE = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g;
const ISOLATE_PRAGMA_RE = /@vitest-isolate\b/;
const PKG_ISOLATE_CALL_RE = /\b(?:defineDirective|vi\.(?:mock|doMock|hoisted|resetModules))\s*\(/;
const WEB_ONLY_REL_RE = /^(?:apps\/web|packages\/(?:ownclass-web-sdk|workspace-shell|kits)|extensions)\//;
const PKG_ONLY_TEST_REL_RE = /^packages\/(?:contract|grading|md-dsl)\/.*\.(?:test|spec)\.ts$/i;
const SERVER_E2E_TEST_REL_RE = /^tests\/e2e\/.*\.(?:test|spec)\.ts$/i;
const WEB_TEST_REL_RE = /^apps\/web\/src\/.*\.(?:test|spec)\.(?:ts|tsx)$/i;

const stripComments = (src) => src.replace(COMMENT_OR_STR_RE, (m, str) => (str !== undefined ? str : ' '));
const isVitestTestFileRel = (rel) => /\.(?:test|spec)\.[cm]?tsx?$/i.test(rel) && !/\.test-d\.[cm]?ts$/i.test(rel);

function parseBailValue(raw, flagLabel) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`[test:vitest] Invalid ${flagLabel}="${raw}". Expected a non-negative integer.`);
  }
  return num;
}

function parseFilesCsv(raw) {
  return String(raw).split(',').map((s) => s.trim()).filter(Boolean);
}

export function parseArgs(argv) {
  const opts = { cwd: process.cwd(), scope: 'all', maxWorkers: 0, changed: false, bail: 0, files: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--cwd=')) opts.cwd = path.resolve(arg.slice(6));
    else if (arg.startsWith('--scope=')) opts.scope = arg.slice(8);
    else if (arg === '--scope' && argv[i + 1]) opts.scope = argv[++i];
    else if (arg.startsWith('--max-workers=')) opts.maxWorkers = Math.max(1, Number(arg.slice(14)) || 1);
    else if (arg === '--changed') opts.changed = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    else if (arg.startsWith('--changed=')) opts.changed = arg.slice(10).trim() || true;
    else if (arg === '--bail') opts.bail = argv[i + 1] && /^\d+$/.test(argv[i + 1]) ? parseBailValue(argv[++i], '--bail') : 1;
    else if (arg.startsWith('--bail=')) opts.bail = parseBailValue(arg.slice(7), '--bail');
    else if (arg.startsWith('--files=')) opts.files = parseFilesCsv(arg.slice(8));
    else if (arg === '--files' && argv[i + 1] !== undefined) opts.files = parseFilesCsv(argv[++i]);
    else {
      throw new Error(
        `[test:vitest] Unknown argument "${arg}". Supported: --scope=packages|server-e2e|web|all, --changed[=<ref>], --files=<csv>, --bail[=<n>], --max-workers=<n>`,
      );
    }
  }
  if (!VALID_SCOPES.has(opts.scope)) {
    throw new Error(`[test:vitest] Invalid --scope="${opts.scope}". Expected one of: packages, server-e2e, web, all`);
  }
  return opts;
}

export function resolveExplicitFiles(cwd, rawFiles) {
  if (!Array.isArray(rawFiles)) return null;
  const seen = new Set();
  const existing = [];
  for (const raw of rawFiles) {
    const trimmed = String(raw).trim();
    if (!trimmed) continue;
    const abs = path.resolve(cwd, trimmed);
    const rel = path.relative(cwd, abs).replaceAll('\\', '/');
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      existing.push({ rel, abs });
    }
  }
  return {
    allDeleted: existing.length === 0,
    existing,
    absFiles: existing.map((item) => item.abs),
    hasExistingVitestTestFile: existing.some((item) => isVitestTestFileRel(item.rel)),
  };
}

function parseVitestCounts(rawOutput) {
  const clean = rawOutput.replace(ANSI_RE, '');
  const filesLine = clean.match(/^\s*Test Files\s+(.+)$/m)?.[1] ?? '';
  const testsLine = clean.match(/^\s*Tests\s+(.+)$/m)?.[1] ?? '';
  const extractNum = (line, re) => Number(line.match(re)?.[1] ?? 0);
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
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === content) return;
  } catch { /* 写入失败时重写真文件 */ }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

export function classifyPackageTestFiles(cwd) {
  const pkgFiles = fs.globSync('packages/{contract,md-dsl,grading}/src/**/*.{test,spec}.ts', {
    cwd,
    exclude: (name) => name === 'node_modules' || name === 'dist',
  }).map((f) => f.replaceAll('\\', '/')).sort();

  const sharedFiles = [];
  const isolatedFiles = [];
  for (const relFile of pkgFiles) {
    const raw = fs.readFileSync(path.join(cwd, relFile), 'utf8');
    if (ISOLATE_PRAGMA_RE.test(raw.slice(0, 512)) || PKG_ISOLATE_CALL_RE.test(stripComments(raw))) {
      isolatedFiles.push(relFile);
    } else {
      sharedFiles.push(relFile);
    }
  }
  return { pkgFiles, sharedFiles, isolatedFiles };
}

function ensureRootSuiteConfig(cwd, suiteName, extraTestProps = {}) {
  const cacheBaseDir = path.join(cwd, 'node_modules', '.cache', 'ownclass-test');
  const suiteCacheDir = path.join(cacheBaseDir, `vitest-${suiteName}`);
  const configPath = path.join(cacheBaseDir, `vitest-${suiteName}.config.mjs`);
  const localAliasMod = path.join(cwd, 'tests', 'harness', 'workspace-vitest-aliases.mjs');
  const aliasModUrl = pathToFileURL(
    fs.existsSync(localAliasMod)
      ? localAliasMod
      : fileURLToPath(new URL('../tests/harness/workspace-vitest-aliases.mjs', import.meta.url)),
  ).href;

  const configObj = {
    root: cwd,
    cacheDir: suiteCacheDir,
    test: {
      ...(extraTestProps.projects ? {} : { name: suiteName }),
      ...extraTestProps,
      fsModuleCachePath: path.join(suiteCacheDir, 'fs-module-cache'),
      experimental: { recordDependencies: true },
      forceRerunTriggers: resolveForceRerunTriggers(cwd, ROOT_EXTERNAL_RERUN_GLOBS),
    },
  };
  const configSource = [
    `import { resolveWorkspaceVitestAliases } from ${JSON.stringify(aliasModUrl)};`,
    `const baseConfig = ${JSON.stringify(configObj, null, 2)};`,
    'export default {',
    '  ...baseConfig,',
    `  resolve: { alias: resolveWorkspaceVitestAliases(${JSON.stringify(cwd)}, { includeWebPackages: false }) },`,
    '};',
    '',
  ].join('\n');
  writeFileIfChanged(configPath, configSource);
  return configPath;
}

function buildExecutionEnv(cwd) {
  if (process.env.NODE_DISABLE_COMPILE_CACHE) return { ...process.env };
  const compileCacheDir = process.env.NODE_COMPILE_CACHE || path.join(cwd, 'node_modules', '.cache', 'ownclass-test', 'v8-compile-cache');
  fs.mkdirSync(compileCacheDir, { recursive: true });
  return { ...process.env, NODE_COMPILE_CACHE: compileCacheDir };
}

export function buildSuites(opts, explicitInfo = resolveExplicitFiles(opts.cwd, opts.files)) {
  const { cwd, scope, maxWorkers: explicitMaxWorkers, changed, bail } = opts;
  if (explicitInfo?.allDeleted) return [];

  const vitestBin = path.join(cwd, 'node_modules', 'vitest', 'vitest.mjs');
  if (!fs.existsSync(vitestBin)) throw new Error(`[test:vitest] Cannot find Vitest entry at ${vitestBin}`);

  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const workerArgs = explicitMaxWorkers > 0 ? [`--maxWorkers=${explicitMaxWorkers}`] : !process.env.CI ? [`--maxWorkers=${Math.max(1, cpus)}`] : [];
  const bailArgs = bail > 0 ? [`--bail=${bail}`] : [];
  const isDirectTestRun = Boolean(
    explicitInfo && explicitInfo.existing.length > 0 && explicitInfo.existing.every((it) => isVitestTestFileRel(it.rel)),
  );
  const isRelatedMode = Boolean(explicitInfo) && !isDirectTestRun;
  const incrementalArgs = !explicitInfo && changed ? [typeof changed === 'string' ? `--changed=${changed}` : '--changed', '--passWithNoTests'] : [];
  const sharedRunFlags = [...workerArgs, ...incrementalArgs, ...bailArgs];
  const relatedTailFlags = isRelatedMode ? ['--run', '--passWithNoTests', ...workerArgs, ...bailArgs, ...explicitInfo.absFiles] : [];

  const pkgDirectFiles = isDirectTestRun
    ? explicitInfo.existing.map((it) => it.rel).filter((rel) => PKG_ONLY_TEST_REL_RE.test(rel))
    : [];
  const e2eDirectFiles = isDirectTestRun
    ? explicitInfo.existing.map((it) => it.rel).filter((rel) => SERVER_E2E_TEST_REL_RE.test(rel))
    : [];
  const webDirectFiles = isDirectTestRun
    ? explicitInfo.existing.filter((it) => WEB_TEST_REL_RE.test(it.rel)).map((it) => it.rel.slice('apps/web/'.length))
    : [];

  const skipPackagesInAll = isRelatedMode && scope === 'all' && explicitInfo.existing.every((it) => WEB_ONLY_REL_RE.test(it.rel));
  const skipWebInAll = isRelatedMode && scope === 'all' && explicitInfo.existing.every((it) => PKG_ONLY_TEST_REL_RE.test(it.rel));

  const allSuites = [];
  if (((scope === 'all' && !skipPackagesInAll) || scope === 'packages') && (!isDirectTestRun || pkgDirectFiles.length > 0)) {
    const { pkgFiles, sharedFiles, isolatedFiles } = classifyPackageTestFiles(cwd);
    if (pkgFiles.length === 0) throw new Error(`[test:vitest] Matched 0 package test files in ${cwd}`);
    const projects = [
      ...(sharedFiles.length > 0 ? [{ extends: true, test: { name: 'packages-shared', environment: 'node', pool: 'threads', isolate: false, include: sharedFiles } }] : []),
      ...(isolatedFiles.length > 0 ? [{ extends: true, test: { name: 'packages-isolated', environment: 'node', pool: 'threads', isolate: true, include: isolatedFiles } }] : []),
    ];
    const pkgConfig = ensureRootSuiteConfig(cwd, 'packages', { projects });
    const args = isDirectTestRun
      ? [vitestBin, 'run', `--config=${pkgConfig}`, '--experimental.recordDependencies', ...sharedRunFlags, ...pkgDirectFiles]
      : isRelatedMode
        ? [vitestBin, 'related', `--config=${pkgConfig}`, '--experimental.recordDependencies', ...relatedTailFlags]
        : [vitestBin, 'run', `--config=${pkgConfig}`, '--experimental.recordDependencies', ...sharedRunFlags];
    allSuites.push({ name: 'packages', cwd, args });
  }

  if ((scope === 'all' || scope === 'server-e2e') && (!isDirectTestRun || e2eDirectFiles.length > 0)) {
    const discoveredE2e = fs.globSync('tests/e2e/*.test.ts', { cwd, exclude: (n) => n === 'node_modules' || n === 'dist' }).map((f) => f.replaceAll('\\', '/')).sort();
    const e2eFiles = isDirectTestRun ? [...new Set([...discoveredE2e, ...e2eDirectFiles])].sort() : discoveredE2e;
    if (e2eFiles.length === 0) {
      if (scope === 'server-e2e') throw new Error(`[test:vitest] Matched 0 tests/e2e/*.test.ts files in ${cwd}`);
    } else {
      const e2eConfig = ensureRootSuiteConfig(cwd, 'server-e2e', { include: e2eFiles });
      const args = isDirectTestRun
        ? [vitestBin, 'run', `--config=${e2eConfig}`, '--experimental.recordDependencies', ...sharedRunFlags, ...e2eDirectFiles]
        : isRelatedMode
          ? [vitestBin, 'related', `--config=${e2eConfig}`, '--experimental.recordDependencies', ...relatedTailFlags]
          : [vitestBin, 'run', `--config=${e2eConfig}`, '--experimental.recordDependencies', ...sharedRunFlags, ...e2eFiles];
      allSuites.push({ name: 'server-e2e', cwd, args });
    }
  }

  if (((scope === 'all' && !skipWebInAll) || scope === 'web') && (!isDirectTestRun || webDirectFiles.length > 0)) {
    const webDir = path.join(cwd, 'apps', 'web');
    const webFiles = fs.globSync('src/**/*.{test,spec}.{ts,tsx}', { cwd: webDir, exclude: (n) => n === 'node_modules' || n === 'dist' });
    if (webFiles.length === 0) throw new Error(`[test:vitest] Matched 0 apps/web test files in ${webDir}`);
    const args = isDirectTestRun
      ? ['--max-old-space-size=4096', vitestBin, 'run', ...sharedRunFlags, ...webDirectFiles]
      : isRelatedMode
        ? ['--max-old-space-size=4096', vitestBin, 'related', ...relatedTailFlags]
        : ['--max-old-space-size=4096', vitestBin, 'run', ...sharedRunFlags];
    allSuites.push({ name: 'web', cwd: webDir, args });
  }

  return allSuites;
}

function runSuite(suite, childEnv, allowZeroInSuite) {
  return new Promise((resolve) => {
    process.stdout.write(`\n▶ [vitest:${suite.name}] Starting in ${suite.cwd} ...\n`);
    const t0 = performance.now();
    const child = spawn(process.execPath, suite.args, { cwd: suite.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
    let combined = '';
    child.stdout.on('data', (chunk) => { process.stdout.write(chunk); combined += chunk.toString(); });
    child.stderr.on('data', (chunk) => { process.stderr.write(chunk); combined += chunk.toString(); });
    child.on('error', (err) => {
      process.stderr.write(`[vitest:${suite.name}] Spawn error: ${err.message}\n`);
      resolve({
        name: suite.name, ok: false, skipped: false, code: 1, ms: Math.round(performance.now() - t0),
        failedFiles: 0, passedFiles: 0, totalFiles: 0, failedTests: 0, passedTests: 0, totalTests: 0,
      });
    });
    child.on('close', (code) => {
      const ms = Math.round(performance.now() - t0);
      const counts = parseVitestCounts(combined);
      const exitZero = code === 0 && counts.failedFiles === 0 && counts.failedTests === 0;
      const skipped = Boolean(allowZeroInSuite) && exitZero && counts.passedFiles === 0;
      const ok = Boolean(allowZeroInSuite) ? exitZero : exitZero && counts.passedFiles > 0;
      resolve({ name: suite.name, ok, skipped, code: code ?? 1, ms, ...counts });
    });
  });
}

export async function runVitestAll(customOpts = {}) {
  if (Number(process.versions.node.split('.')[0]) < 22 || typeof fs.globSync !== 'function') {
    throw new Error(`[test:vitest] Requires Node.js >= 22 (repo engine: 24.x), running ${process.version} at ${process.execPath}`);
  }
  const opts = { ...parseArgs([]), ...customOpts };
  const explicitInfo = resolveExplicitFiles(opts.cwd, opts.files);
  if (explicitInfo?.allDeleted) {
    process.stdout.write(`\n✔ Total (scope=${opts.scope}, mode=files:deleted): 0 test files, 0 tests in 0ms\n`);
    return { ok: true, skipped: true, wallMs: 0, totalFiles: 0, totalTests: 0, summaries: [] };
  }

  const childEnv = buildExecutionEnv(opts.cwd);
  const suites = buildSuites(opts, explicitInfo);
  const isChangedMode = Boolean(opts.changed);
  const allowZeroInSuite = isChangedMode || Boolean(explicitInfo);
  const wallStart = performance.now();
  const summaries = [];

  for (const suite of suites) {
    const res = await runSuite(suite, childEnv, allowZeroInSuite);
    summaries.push(res);
    if (!res.ok) break;
  }

  const wallMs = Math.round(performance.now() - wallStart);
  const totalFiles = summaries.reduce((acc, s) => acc + s.passedFiles, 0);
  const totalTests = summaries.reduce((acc, s) => acc + s.passedTests, 0);
  let allOk = summaries.length === suites.length && summaries.every((s) => s.ok);
  if (allOk && explicitInfo?.hasExistingVitestTestFile && totalFiles === 0) {
    allOk = false;
    process.stderr.write(
      `✖ [test:vitest] Explicit Vitest test file(s) matched 0 executed files (false green forbidden): ${explicitInfo.existing.map((e) => e.rel).join(', ')}\n`,
    );
  }

  process.stdout.write('\n=== Vitest Summary ===\n');
  for (const s of summaries) {
    const detail = s.skipped ? 'skipped (0 affected)' : `files=${s.passedFiles} tests=${s.passedTests}`;
    process.stdout.write(`  ${s.ok ? '✔' : '✖'} [${s.name}] ${detail} (${s.ms}ms)\n`);
  }
  const modeSuffix = explicitInfo
    ? `, mode=files:${explicitInfo.existing.length}`
    : isChangedMode
      ? `, mode=${typeof opts.changed === 'string' ? `changed:${opts.changed}` : 'changed'}`
      : '';
  process.stdout.write(`${allOk ? '✔' : '✖'} Total (scope=${opts.scope}${modeSuffix}): ${totalFiles} test files, ${totalTests} tests in ${wallMs}ms\n`);
  return { ok: allOk, skipped: false, wallMs, totalFiles, totalTests, summaries };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const res = await runVitestAll(parseArgs(process.argv.slice(2)));
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
