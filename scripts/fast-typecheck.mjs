#!/usr/bin/env node
/**
 * OwnClass v3 增量闭包摘要并发类型检查调度器 (`scripts/fast-typecheck.mjs`)
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashL0TypeInputs } from './fast-build.mjs';

if (Number(process.versions.node.split('.')[0]) < 22 || typeof fs.globSync !== 'function') {
  throw new Error(`[fast-typecheck] Requires Node.js >= 22 (repo engine: 24.x), running ${process.version} at ${process.execPath}`);
}

const SERVER_DEPS = [
  'kernel-core', 'kernel-runtime', 'contract', 'grading', 'md-dsl',
  'ownclass-plugins', 'authority-store', 'annotation-store', 'cognitive-core',
];
const WEB_APP_DEPS = [
  'kernel-core', 'ink-kit', 'ownclass-web-sdk', 'workspace-shell',
  'contract', 'grading', 'md-dsl', 'server',
];
const WEB_KERNEL_DEPS = ['kernel-core', 'ink-kit', 'ownclass-web-sdk', 'workspace-shell', 'contract'];

// `fast-build` 未覆盖或仅做类型检查的目标（其余 12 个目标与 `fast-build` 共用完全相同的 tsconfig 并产出 dist/）
export const UNBUILT_TYPECHECK_TARGET_IDS = new Set(['web:app', 'web:feature-tests', 'web:kernel', 'kernel-core']);

export const TYPECHECK_TARGETS = [
  // 按重目标优先排序，减少多核末尾长尾等待
  { id: 'web:app', tsconfig: 'apps/web/tsconfig.app.json', outDir: null, maxOldSpaceMb: 4096, scope: 'web-app', deps: WEB_APP_DEPS },
  { id: 'web:feature-tests', tsconfig: 'apps/web/tsconfig.feature-tests.json', outDir: null, maxOldSpaceMb: 4096, scope: 'web-feature-tests', deps: WEB_APP_DEPS },
  { id: 'server', tsconfig: 'apps/server/tsconfig.json', outDir: 'apps/server/dist', deps: SERVER_DEPS },
  { id: 'contract', tsconfig: 'packages/contract/tsconfig.json', outDir: 'packages/contract/dist', excludeTests: true, deps: [] },
  { id: 'web:kernel', tsconfig: 'apps/web/tsconfig.kernel.json', outDir: null, scope: 'web-kernel', deps: WEB_KERNEL_DEPS },
  { id: 'md-dsl', tsconfig: 'packages/md-dsl/tsconfig.json', outDir: 'packages/md-dsl/dist', excludeTests: true, deps: ['contract'] },
  { id: 'ownclass-plugins', tsconfig: 'packages/ownclass-plugins/tsconfig.json', outDir: 'packages/ownclass-plugins/dist', deps: ['kernel-core', 'kernel-runtime', 'contract', 'grading', 'md-dsl'] },
  { id: 'workspace-shell', tsconfig: 'packages/workspace-shell/tsconfig.json', outDir: 'packages/workspace-shell/dist', deps: ['kernel-core'] },
  { id: 'ownclass-web-sdk', tsconfig: 'packages/ownclass-web-sdk/tsconfig.json', outDir: 'packages/ownclass-web-sdk/dist', deps: ['kernel-core', 'contract'] },
  { id: 'grading', tsconfig: 'packages/grading/tsconfig.json', outDir: 'packages/grading/dist', excludeTests: true, deps: ['contract'] },
  { id: 'cognitive-core', tsconfig: 'packages/cognitive-core/tsconfig.json', outDir: 'packages/cognitive-core/dist', deps: ['kernel-core', 'authority-store', 'workspace-shell'] },
  { id: 'annotation-store', tsconfig: 'packages/annotation-store/tsconfig.json', outDir: 'packages/annotation-store/dist', deps: ['kernel-core', 'authority-store'] },
  { id: 'kernel-runtime', tsconfig: 'packages/kernel-runtime/tsconfig.json', outDir: 'packages/kernel-runtime/dist', deps: ['kernel-core'] },
  { id: 'authority-store', tsconfig: 'packages/authority-store/tsconfig.json', outDir: 'packages/authority-store/dist', deps: ['kernel-core'] },
  { id: 'kernel-core', tsconfig: 'packages/kernel-core/tsconfig.typecheck.json', outDir: 'packages/kernel-core/dist', scope: 'kernel-core', deps: [] },
  { id: 'ink-kit', tsconfig: 'packages/kits/ink-kit/tsconfig.json', outDir: 'packages/kits/ink-kit/dist', deps: [] },
];

const DEFAULT_BY_ID = new Map(TYPECHECK_TARGETS.map((t) => [t.id, t]));

const isExistingFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

function searchCommandOnPath(cmdName, pathEnv = process.env.PATH) {
  if (!pathEnv) return null;
  const candidates =
    process.platform === 'win32' && !/\.[A-Za-z0-9]+$/.test(cmdName)
      ? [`${cmdName}.exe`, `${cmdName}.cmd`, `${cmdName}.bat`, cmdName]
      : [cmdName];
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    for (const name of candidates) {
      const full = path.join(dir, name);
      if (isExistingFile(full)) return full;
    }
  }
  return null;
}

export function tryResolveTsgoBinary(cwd, explicitBin = '', pathEnv = process.env.PATH, envBin = process.env.TSGO_BIN || '') {
  const configured = (explicitBin || envBin || '').trim();
  if (configured) {
    if (configured.includes('/') || configured.includes('\\') || path.isAbsolute(configured)) {
      const resolved = path.resolve(cwd, configured);
      return isExistingFile(resolved) ? resolved : null;
    }
    return searchCommandOnPath(configured, pathEnv);
  }

  const exeName = process.platform === 'win32' ? 'tsgo.exe' : 'tsgo';
  const exactPkgBin = path.join(cwd, 'node_modules', '@typescript', `native-preview-${process.platform}-${process.arch}`, 'lib', exeName);
  if (isExistingFile(exactPkgBin)) return exactPkgBin;

  const tsScopeDir = path.join(cwd, 'node_modules', '@typescript');
  if (fs.existsSync(tsScopeDir)) {
    for (const entry of fs.readdirSync(tsScopeDir)) {
      if (!entry.startsWith('native-preview-')) continue;
      const candidate = path.join(tsScopeDir, entry, 'lib', exeName);
      if (isExistingFile(candidate)) return candidate;
    }
  }

  const dotBin = path.join(cwd, 'node_modules', '.bin', process.platform === 'win32' ? 'tsgo.cmd' : 'tsgo');
  if (isExistingFile(dotBin)) return dotBin;

  return searchCommandOnPath('tsgo', pathEnv);
}

export function resolveTsgoBinary(cwd, explicitBin = '', pathEnv = process.env.PATH) {
  return tryResolveTsgoBinary(cwd, explicitBin, pathEnv);
}

export function hasBuiltDeclarations(cwd, target) {
  if (!target.outDir) return false;
  const absOutDir = path.join(cwd, target.outDir);
  if (!fs.existsSync(absOutDir)) return false;
  return listFilesSorted(absOutDir, (_r, name) => name.endsWith('.d.ts') || name.endsWith('.js')).length > 0;
}

export function selectActiveTypecheckTargets(cwd, targets = TYPECHECK_TARGETS, skipBuilt = false) {
  if (!skipBuilt) return [...targets];
  return targets.filter((t) => UNBUILT_TYPECHECK_TARGET_IDS.has(t.id) || !hasBuiltDeclarations(cwd, t));
}

export function parseArgs(argv) {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
  const opts = {
    cwd: process.cwd(),
    cacheDir: '',
    compiler: 'tsc',
    tsgoBin: process.env.TSGO_BIN || '',
    concurrency: cpus,
    heavyCap: cpus <= 2 || totalMemMb < 12_000 ? 1 : Math.max(1, Math.floor(cpus / 2)),
    clean: false,
    skipBuilt: false,
    incremental: true,
    timeoutMs: 240_000,
    quiet: false,
  };
  for (const arg of argv) {
    if (arg.startsWith('--cwd=')) opts.cwd = path.resolve(arg.slice(6));
    else if (arg.startsWith('--cache-dir=')) opts.cacheDir = path.resolve(arg.slice(12));
    else if (arg.startsWith('--compiler=')) opts.compiler = arg.slice(11);
    else if (arg.startsWith('--tsgo-bin=')) opts.tsgoBin = arg.slice(11);
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Math.max(1, Number(arg.slice(14)) || 1);
    else if (arg.startsWith('--heavy-cap=')) opts.heavyCap = Math.max(1, Number(arg.slice(12)) || 1);
    else if (arg.startsWith('--timeout-ms=')) opts.timeoutMs = Math.max(5000, Number(arg.slice(13)) || 240_000);
    else if (arg === '--clean') opts.clean = true;
    else if (arg === '--skip-built') opts.skipBuilt = true;
    else if (arg === '--no-incremental') opts.incremental = false;
    else if (arg === '--quiet') opts.quiet = true;
  }
  if (!opts.cacheDir) opts.cacheDir = path.join(opts.cwd, 'dist', '.tsbuildinfo', 'typecheck');
  return opts;
}

function listFilesSorted(dir, relFilter = null) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  const stack = [''];
  while (stack.length > 0) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(dir, relDir) : dir;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) stack.push(childRel);
      else if (!relFilter || relFilter(childRel, entry.name)) results.push(childRel);
    }
  }
  return results.sort();
}

function hashFileIfPresent(hash, label, absPath) {
  if (fs.existsSync(absPath)) {
    hash.update(`file:${label}\0`);
    hash.update(fs.readFileSync(absPath));
    hash.update('\0');
  } else {
    hash.update(`missing:${label}\0`);
  }
}

function collectAncestors(target, lookupTarget) {
  const seen = new Set();
  const stack = [...(target.deps ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    const node = lookupTarget(cur);
    for (const parent of node?.deps ?? []) {
      if (!seen.has(parent)) stack.push(parent);
    }
  }
  return [...seen].sort();
}

function computeDirectoryDigest(absDir, relFilter = null) {
  const files = listFilesSorted(absDir, relFilter);
  const h = crypto.createHash('sha256');
  for (const rel of files) {
    h.update(`${rel}\0`);
    h.update(fs.readFileSync(path.join(absDir, rel)));
    h.update('\0');
  }
  return h.digest('hex');
}

function computeRootEnvDigest(cwd, compiler) {
  const h = crypto.createHash('sha256');
  h.update(`compiler:${compiler}\0`);
  hashFileIfPresent(h, 'tsconfig.base.json', path.join(cwd, 'tsconfig.base.json'));
  hashFileIfPresent(h, 'package.json', path.join(cwd, 'package.json'));
  hashFileIfPresent(h, 'typescript/package.json', path.join(cwd, 'node_modules/typescript/package.json'));
  return h.digest('hex');
}

function hashTargetSources(cwd, target, h, ctx) {
  const pkgDir = path.dirname(target.tsconfig);
  const absPkgDir = path.join(cwd, pkgDir);
  if (target.scope === 'web-app' || target.scope === 'web-feature-tests') {
    hashFileIfPresent(h, 'apps/web/tsconfig.json', path.join(absPkgDir, 'tsconfig.json'));
    if (target.scope === 'web-app') {
      hashFileIfPresent(h, 'apps/web/vite.config.ts', path.join(absPkgDir, 'vite.config.ts'));
      hashFileIfPresent(h, 'apps/web/vitest.config.ts', path.join(absPkgDir, 'vitest.config.ts'));
      hashFileIfPresent(h, 'tests/harness/workspace-vitest-aliases.d.mts', path.join(cwd, 'tests/harness/workspace-vitest-aliases.d.mts'));
    }
    if (!ctx.samplesDigest) ctx.samplesDigest = computeDirectoryDigest(path.join(cwd, 'samples'));
    h.update(`samples:${ctx.samplesDigest}\0`);
    const srcDir = path.join(absPkgDir, 'src');
    const filter = target.scope === 'web-app'
      ? (rel) => !(rel.startsWith('features/') && /\.test\.[^/]+$/.test(rel))
      : (rel) => (rel.startsWith('features/') && /\.test\.[^/]+$/.test(rel)) || !/\.(?:test|spec)\.[^/]+$/.test(rel);
    for (const rel of listFilesSorted(srcDir, filter)) {
      h.update(`src:${rel}\0`);
      h.update(fs.readFileSync(path.join(srcDir, rel)));
      h.update('\0');
    }
    return;
  }
  if (target.scope === 'web-kernel') {
    const kernelDir = path.join(absPkgDir, 'src', 'kernel');
    for (const rel of listFilesSorted(kernelDir, (_r, name) => !/\.(?:test|spec)\.[^/]+$/.test(name))) {
      h.update(`kernel:${rel}\0`);
      h.update(fs.readFileSync(path.join(kernelDir, rel)));
      h.update('\0');
    }
    return;
  }
  if (target.scope === 'kernel-core') {
    hashFileIfPresent(h, 'packages/kernel-core/tsconfig.json', path.join(absPkgDir, 'tsconfig.json'));
    for (const sub of ['src', 'tests']) {
      const subDir = path.join(absPkgDir, sub);
      for (const rel of listFilesSorted(subDir, (_r, name) => /\.[cm]?tsx?$/.test(name))) {
        h.update(`${sub}:${rel}\0`);
        h.update(fs.readFileSync(path.join(subDir, rel)));
        h.update('\0');
      }
    }
    return;
  }
  const srcDir = path.join(absPkgDir, 'src');
  const filter = target.excludeTests ? (_r, name) => !/\.(?:test|spec)\.ts$/.test(name) : null;
  for (const rel of listFilesSorted(srcDir, filter)) {
    h.update(`src:${rel}\0`);
    h.update(fs.readFileSync(path.join(srcDir, rel)));
    h.update('\0');
  }
}

function computeTargetInputDigest(cwd, target, ctx) {
  const pkgDir = path.dirname(target.tsconfig);
  const h = crypto.createHash('sha256');
  h.update(`root:${ctx.rootDigest}\0target:${target.id}\0tsconfig:${target.tsconfig}\0`);
  hashFileIfPresent(h, target.tsconfig, path.join(cwd, target.tsconfig));
  hashFileIfPresent(h, `${pkgDir}/package.json`, path.join(cwd, pkgDir, 'package.json'));
  hashTargetSources(cwd, target, h, ctx);

  const ancestors = collectAncestors(target, ctx.lookupTarget);
  hashL0TypeInputs(h, cwd, [target.id, ...ancestors], ctx.dtsDigestCache);
  for (const ancId of ancestors) {
    const anc = ctx.lookupTarget(ancId);
    if (!anc) continue;
    const ancPkgDir = path.dirname(anc.tsconfig);
    hashFileIfPresent(h, `dep:${ancId}:pkg`, path.join(cwd, ancPkgDir, 'package.json'));
    if (anc.outDir) {
      let dtsDigest = ctx.dtsDigestCache.get(ancId);
      if (dtsDigest === undefined) {
        dtsDigest = computeDirectoryDigest(path.join(cwd, anc.outDir), (_r, name) => name.endsWith('.d.ts'));
        ctx.dtsDigestCache.set(ancId, dtsDigest);
      }
      h.update(`dep:${ancId}:dts:${dtsDigest}\0`);
    }
  }
  return h.digest('hex');
}

function runSingleTarget(target, opts, compilerCmd, ctx) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const safeId = target.id.replace(/[^A-Za-z0-9._-]/g, '-');
    const tsBuildInfoFile = path.join(opts.cacheDir, `${safeId}.tsbuildinfo`);
    const digestFile = path.join(opts.cacheDir, `${safeId}.digest.json`);
    const useTscIncremental = opts.incremental && opts.compiler === 'tsc';

    let inputHash = null;
    if (useTscIncremental) {
      inputHash = computeTargetInputDigest(opts.cwd, target, ctx);
      if (!opts.clean && fs.existsSync(tsBuildInfoFile) && fs.existsSync(digestFile)) {
        try {
          const saved = JSON.parse(fs.readFileSync(digestFile, 'utf8'));
          if (saved.inputHash === inputHash && fs.statSync(tsBuildInfoFile).size > 0) {
            resolve({ ...target, ok: true, skipped: true, code: 0, signal: null, ms: Math.round(performance.now() - t0), output: '' });
            return;
          }
        } catch {
          // 摘要不可读时自动重跑 tsc
        }
      }
      fs.rmSync(digestFile, { force: true });
    }

    let cmd;
    let args;
    if (opts.compiler === 'tsgo') {
      cmd = compilerCmd;
      args = ['--noEmit', '--pretty', 'false', '-p', target.tsconfig];
      if (!opts.incremental) args.push('--incremental', 'false');
    } else {
      cmd = process.execPath;
      args = [];
      if (target.maxOldSpaceMb) args.push(`--max-old-space-size=${target.maxOldSpaceMb}`);
      args.push(compilerCmd, '--noEmit', '--pretty', 'false');
      if (useTscIncremental) {
        args.push('--incremental', '--tsBuildInfoFile', tsBuildInfoFile);
      } else {
        args.push('--incremental', 'false');
      }
      args.push('-p', target.tsconfig);
    }

    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
      shell: process.platform === 'win32' && cmd.endsWith('.cmd'),
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);

    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (useTscIncremental) {
        fs.rmSync(digestFile, { force: true });
        fs.rmSync(tsBuildInfoFile, { force: true });
      }
      resolve({ ...target, ok: false, skipped: false, code: -1, ms: Math.round(performance.now() - t0), output: err.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const ok = !timedOut && code === 0;
      if (useTscIncremental) {
        if (ok && inputHash && fs.existsSync(tsBuildInfoFile)) {
          fs.writeFileSync(digestFile, JSON.stringify({ inputHash }));
        } else {
          fs.rmSync(digestFile, { force: true });
          fs.rmSync(tsBuildInfoFile, { force: true });
        }
      }
      const text = `${stdout}${stderr}`.trim();
      resolve({
        ...target,
        ok,
        skipped: false,
        code: timedOut ? 124 : (code ?? 1),
        signal: signal || null,
        ms: Math.round(performance.now() - t0),
        output: timedOut ? `TIMEOUT after ${opts.timeoutMs}ms\n${text}`.trim() : text,
      });
    });
  });
}

export async function runFastTypecheck(customOpts = {}) {
  const opts = { ...parseArgs([]), ...customOpts };
  if (!customOpts.cacheDir && customOpts.cwd) {
    opts.cacheDir = path.join(opts.cwd, 'dist', '.tsbuildinfo', 'typecheck');
  }
  const pathEnv = customOpts.pathEnv ?? process.env.PATH ?? '';
  const envTsgoBin = customOpts.envTsgoBin ?? (process.env.TSGO_BIN || '');
  const explicitTsgoRequested = Boolean((customOpts.tsgoBin || envTsgoBin || '').trim());

  let compilerCmd;
  let fallbackFromTsgo = false;
  if (opts.compiler === 'tsgo') {
    const resolvedTsgo = tryResolveTsgoBinary(opts.cwd, customOpts.tsgoBin || '', pathEnv, envTsgoBin);
    if (resolvedTsgo) {
      compilerCmd = resolvedTsgo;
    } else if (explicitTsgoRequested) {
      throw new Error(`[fast-typecheck] Configured tsgo binary not found: "${customOpts.tsgoBin || envTsgoBin}"`);
    } else {
      fallbackFromTsgo = true;
      opts.compiler = 'tsc';
      if (!opts.quiet) {
        console.warn('[fast-typecheck] tsgo not found in node_modules or PATH; falling back to tsc --incremental');
      }
    }
  }
  if (opts.compiler !== 'tsgo') {
    compilerCmd = path.join(opts.cwd, 'node_modules/typescript/bin/tsc');
    if (!fs.existsSync(compilerCmd)) {
      throw new Error(`Cannot find TypeScript compiler at ${compilerCmd}`);
    }
  }

  const allTargets = opts.targets ?? TYPECHECK_TARGETS;
  const targets = selectActiveTypecheckTargets(opts.cwd, allTargets, Boolean(opts.skipBuilt));
  const skippedBuiltCount = allTargets.length - targets.length;
  const customById = new Map(allTargets.map((t) => [t.id, t]));
  const wallStart = performance.now();

  if (opts.clean && opts.cacheDir) {
    fs.rmSync(opts.cacheDir, { recursive: true, force: true });
  }
  if (opts.incremental && opts.compiler === 'tsc') {
    fs.mkdirSync(opts.cacheDir, { recursive: true });
  }

  const ctx = {
    rootDigest: opts.incremental && opts.compiler === 'tsc' ? computeRootEnvDigest(opts.cwd, opts.compiler) : '',
    dtsDigestCache: new Map(),
    samplesDigest: '',
    lookupTarget: (id) => customById.get(id) ?? DEFAULT_BY_ID.get(id),
  };

  const pending = [...targets];
  const results = [];
  const workerCount = Math.min(opts.concurrency, Math.max(1, targets.length));
  const heavyCap = Math.max(1, Math.min(opts.heavyCap, workerCount));
  let inFlight = 0;
  let heavyInFlight = 0;

  await new Promise((resolveAll) => {
    if (targets.length === 0) { resolveAll(); return; }
    function pump() {
      if (results.length === targets.length) { resolveAll(); return; }
      while (inFlight < workerCount && pending.length > 0) {
        const idx = pending.findIndex((t) => !t.maxOldSpaceMb || heavyInFlight < heavyCap);
        if (idx === -1) break;
        const [next] = pending.splice(idx, 1);
        const isHeavy = Boolean(next.maxOldSpaceMb);
        inFlight += 1;
        if (isHeavy) heavyInFlight += 1;
        runSingleTarget(next, opts, compilerCmd, ctx).then((res) => {
          inFlight -= 1;
          if (isHeavy) heavyInFlight -= 1;
          results.push(res);
          pump();
        });
      }
      if (inFlight === 0 && pending.length === 0) resolveAll();
    }
    pump();
  });

  const wallMs = Math.round(performance.now() - wallStart);
  const failures = results.filter((r) => !r.ok);
  const skippedCount = results.filter((r) => r.skipped).length;
  const checkedCount = results.filter((r) => r.ok && !r.skipped).length;

  if (!opts.quiet) {
    for (const f of failures) {
      console.error(`\n✖ [${f.id}] (${f.tsconfig}) failed in ${f.ms}ms (exit ${f.code}):\n${f.output}`);
    }
    if (failures.length === 0) {
      const builtNote = skippedBuiltCount > 0 ? `, ${skippedBuiltCount} pre-built skipped` : '';
      console.log(
        `✔ Typechecked ${results.length} tsconfigs via ${opts.compiler} (${checkedCount} checked, ${skippedCount} cached${builtNote}, concurrency=${workerCount}) in ${wallMs}ms`,
      );
    } else {
      console.error(`\n✖ Typecheck failed: ${failures.length}/${results.length} target(s) had errors (${wallMs}ms)`);
    }
  }

  return { ok: failures.length === 0, compiler: opts.compiler, fallbackFromTsgo, wallMs, workerCount, checkedCount, skippedCount, skippedBuiltCount, results, failures };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const summary = await runFastTypecheck(opts);
  process.exit(summary.ok ? 0 : 1);
}
