#!/usr/bin/env node
/**
 * OwnClass v3 零依赖 DAG 就绪队列并发与增量构建引擎 (`scripts/fast-build.mjs`)
 *
 * - 零外部依赖，直接通过 `process.execPath` 调度 `node_modules/typescript/bin/tsc`。
 * - 无层间屏障的 DAG 就绪队列：任一目标前置依赖全部完成即刻入队分配空闲 Worker。
 * - 启用 `--incremental` 并将 `.tsbuildinfo` 与输入输出摘要统一存放于已 gitignore 的 `dist/.tsbuildinfo/`。
 * - 基于源码、配置、全量祖先包 `.d.ts` 与本包 `dist/` 产物的 SHA-256 双向摘要校验：
 *   无改动或上游 `.d.ts` 未变时毫秒级精准跳过 V8 冷启动；一旦任意输入或产物变动则走 `tsc --incremental` 真实重编。
 * - 支持 `--clean` 彻底清理全部 13 个包的 `dist/` 与增量缓存执行冷构建。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (Number(process.versions.node.split('.')[0]) < 22 || typeof fs.globSync !== 'function') {
  throw new Error(`[fast-build] Requires Node.js >= 22 (repo engine: 24.x), running ${process.version} at ${process.execPath}`);
}

const SERVER_DEPS = [
  'kernel-core', 'kernel-runtime', 'contract', 'grading', 'md-dsl',
  'ownclass-plugins', 'authority-store', 'annotation-store', 'cognitive-core',
];
const L0_TYPE_CONSUMERS = new Set(['authority-store', 'workspace-shell']);
export const L0_TYPE_INPUT_GLOBS = ['packages/ownclass-l0/package.json', 'packages/ownclass-l0/**/*.ts'];

// 按关键路径优先级排列的全部 13 个构建目标与真实跨包依赖拓扑
export const BUILD_TARGETS = [
  { id: 'contract', tsconfig: 'packages/contract/tsconfig.json', outDir: 'packages/contract/dist', deps: [] },
  { id: 'kernel-core', tsconfig: 'packages/kernel-core/tsconfig.json', outDir: 'packages/kernel-core/dist', deps: [] },
  { id: 'ink-kit', tsconfig: 'packages/kits/ink-kit/tsconfig.json', outDir: 'packages/kits/ink-kit/dist', deps: [] },
  { id: 'md-dsl', tsconfig: 'packages/md-dsl/tsconfig.json', outDir: 'packages/md-dsl/dist', deps: ['contract'] },
  { id: 'grading', tsconfig: 'packages/grading/tsconfig.json', outDir: 'packages/grading/dist', deps: ['contract'] },
  { id: 'kernel-runtime', tsconfig: 'packages/kernel-runtime/tsconfig.json', outDir: 'packages/kernel-runtime/dist', deps: ['kernel-core'] },
  { id: 'authority-store', tsconfig: 'packages/authority-store/tsconfig.json', outDir: 'packages/authority-store/dist', deps: ['kernel-core'] },
  { id: 'workspace-shell', tsconfig: 'packages/workspace-shell/tsconfig.json', outDir: 'packages/workspace-shell/dist', deps: ['kernel-core'] },
  { id: 'ownclass-plugins', tsconfig: 'packages/ownclass-plugins/tsconfig.json', outDir: 'packages/ownclass-plugins/dist', deps: ['kernel-core', 'kernel-runtime', 'contract', 'grading', 'md-dsl'] },
  { id: 'cognitive-core', tsconfig: 'packages/cognitive-core/tsconfig.json', outDir: 'packages/cognitive-core/dist', deps: ['kernel-core', 'authority-store', 'workspace-shell'] },
  { id: 'annotation-store', tsconfig: 'packages/annotation-store/tsconfig.json', outDir: 'packages/annotation-store/dist', deps: ['kernel-core', 'authority-store'] },
  { id: 'server', tsconfig: 'apps/server/tsconfig.json', outDir: 'apps/server/dist', deps: SERVER_DEPS },
  { id: 'ownclass-web-sdk', tsconfig: 'packages/ownclass-web-sdk/tsconfig.json', outDir: 'packages/ownclass-web-sdk/dist', deps: ['kernel-core', 'contract'] },
];

export function validateBuildGraph(targets) {
  const byId = new Map();
  const inDegree = new Map();
  const dependents = new Map();
  for (const t of targets) {
    if (byId.has(t.id)) throw new Error(`Duplicate build target id: ${t.id}`);
    byId.set(t.id, t);
    inDegree.set(t.id, t.deps.length);
    dependents.set(t.id, []);
  }
  for (const t of targets) {
    for (const dep of t.deps) {
      if (!byId.has(dep)) throw new Error(`Build target "${t.id}" references unknown dependency "${dep}"`);
      dependents.get(dep).push(t);
    }
  }
  const queue = targets.filter((t) => inDegree.get(t.id) === 0).map((t) => t.id);
  let visited = 0;
  while (queue.length > 0) {
    const id = queue.shift();
    visited += 1;
    for (const child of dependents.get(id)) {
      const next = inDegree.get(child.id) - 1;
      inDegree.set(child.id, next);
      if (next === 0) queue.push(child.id);
    }
  }
  if (visited !== targets.length) {
    throw new Error(`Cycle detected in BUILD_TARGETS (resolved ${visited}/${targets.length})`);
  }
  return { byId, dependents };
}

function collectAncestors(targetId, byId) {
  const seen = new Set();
  const stack = [...(byId.get(targetId)?.deps ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const parent of byId.get(cur)?.deps ?? []) {
      if (!seen.has(parent)) stack.push(parent);
    }
  }
  return [...seen].sort();
}

export function parseArgs(argv) {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const opts = { cwd: process.cwd(), cacheDir: '', clean: false, incremental: true, concurrency: cpus, timeoutMs: 240_000, quiet: false };
  for (const arg of argv) {
    if (arg.startsWith('--cwd=')) opts.cwd = path.resolve(arg.slice(6));
    else if (arg.startsWith('--cache-dir=')) opts.cacheDir = path.resolve(arg.slice(12));
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Math.max(1, Number(arg.slice(14)) || 1);
    else if (arg.startsWith('--timeout-ms=')) opts.timeoutMs = Math.max(5000, Number(arg.slice(13)) || 240_000);
    else if (arg === '--clean') opts.clean = true;
    else if (arg === '--no-incremental') opts.incremental = false;
    else if (arg === '--quiet') opts.quiet = true;
  }
  if (!opts.cacheDir) opts.cacheDir = path.join(opts.cwd, 'dist', '.tsbuildinfo');
  return opts;
}

function listFilesSorted(dir, predicate = null) {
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
      else if (!predicate || predicate(entry.name)) results.push(childRel);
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

// L0 直接发布声明并从源码再导出类型。下游声明内容不变时，类型解析结果也可能变化。
export function hashL0TypeInputs(hash, cwd, targetIds, dtsDigestCache) {
  if (!targetIds.some((id) => L0_TYPE_CONSUMERS.has(id))) return;
  const key = '@ownclass/l0';
  if (!dtsDigestCache.has(key)) {
    const inputs = fs.globSync(L0_TYPE_INPUT_GLOBS, { cwd, exclude: ['**/dist/**', '**/node_modules/**'] });
    const h = crypto.createHash('sha256');
    for (const rel of inputs.map((file) => file.split(path.sep).join('/')).sort()) {
      hashFileIfPresent(h, rel, path.join(cwd, rel));
    }
    dtsDigestCache.set(key, h.digest('hex'));
  }
  hash.update(`dep:${key}:types:${dtsDigestCache.get(key)}\0`);
}

function computeRootEnvDigest(cwd) {
  const h = crypto.createHash('sha256');
  hashFileIfPresent(h, 'tsconfig.base.json', path.join(cwd, 'tsconfig.base.json'));
  hashFileIfPresent(h, 'package.json', path.join(cwd, 'package.json'));
  hashFileIfPresent(h, 'typescript/package.json', path.join(cwd, 'node_modules/typescript/package.json'));
  return h.digest('hex');
}

function computeOutputDigest(absOutDir, onlyDts = false) {
  const files = listFilesSorted(absOutDir, (name) =>
    onlyDts ? name.endsWith('.d.ts') : name.endsWith('.js') || name.endsWith('.d.ts'),
  );
  if (!onlyDts && files.length === 0) return null;
  const h = crypto.createHash('sha256');
  for (const rel of files) {
    h.update(`${rel}\0`);
    h.update(fs.readFileSync(path.join(absOutDir, rel)));
    h.update('\0');
  }
  return h.digest('hex');
}

function computeTargetInputDigest(cwd, rootDigest, target, byId, dtsDigestCache) {
  const pkgDir = path.dirname(target.tsconfig);
  const absPkgDir = path.join(cwd, pkgDir);
  const h = crypto.createHash('sha256');
  h.update(`root:${rootDigest}\0target:${target.id}\0tsconfig:${target.tsconfig}\0outDir:${target.outDir}\0`);
  hashFileIfPresent(h, target.tsconfig, path.join(cwd, target.tsconfig));
  hashFileIfPresent(h, `${pkgDir}/package.json`, path.join(absPkgDir, 'package.json'));

  const srcDir = path.join(absPkgDir, 'src');
  for (const rel of listFilesSorted(srcDir)) {
    h.update(`src:${rel}\0`);
    h.update(fs.readFileSync(path.join(srcDir, rel)));
    h.update('\0');
  }

  const ancestors = collectAncestors(target.id, byId);
  hashL0TypeInputs(h, cwd, [target.id, ...ancestors], dtsDigestCache);
  for (const ancId of ancestors) {
    const anc = byId.get(ancId);
    hashFileIfPresent(h, `dep:${ancId}:pkg`, path.join(cwd, path.dirname(anc.tsconfig), 'package.json'));
    let dtsDigest = dtsDigestCache.get(ancId);
    if (dtsDigest === undefined) {
      dtsDigest = computeOutputDigest(path.join(cwd, anc.outDir), true) ?? 'empty';
      dtsDigestCache.set(ancId, dtsDigest);
    }
    h.update(`dep:${ancId}:dts:${dtsDigest}\0`);
  }
  return h.digest('hex');
}

export function cleanBuildArtifacts(cwd, cacheDir, targets = BUILD_TARGETS) {
  for (const target of targets) {
    fs.rmSync(path.join(cwd, target.outDir), { recursive: true, force: true });
  }
  if (cacheDir) fs.rmSync(cacheDir, { recursive: true, force: true });
  const rootDist = path.join(cwd, 'dist');
  if (fs.existsSync(rootDist) && fs.readdirSync(rootDist).length === 0) {
    fs.rmSync(rootDist, { recursive: true, force: true });
  }
}

function runSingleTarget(target, opts, tscBin, ctx) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const absOutDir = path.join(opts.cwd, target.outDir);
    const stem = path.join(opts.cacheDir, target.id.replace(/[^A-Za-z0-9._-]/g, '-'));
    const tsBuildInfoFile = `${stem}.tsbuildinfo`;
    const digestFile = `${stem}.digest.json`;

    let inputHash = null;
    if (opts.incremental) {
      inputHash = computeTargetInputDigest(opts.cwd, ctx.rootDigest, target, ctx.byId, ctx.dtsDigestCache);
      if (!opts.clean && fs.existsSync(tsBuildInfoFile) && fs.existsSync(digestFile)) {
        try {
          const saved = JSON.parse(fs.readFileSync(digestFile, 'utf8'));
          const curOutHash = computeOutputDigest(absOutDir, false);
          if (curOutHash && saved.inputHash === inputHash && saved.outputHash === curOutHash) {
            resolve({ ...target, ok: true, skipped: true, code: 0, signal: null, ms: Math.round(performance.now() - t0), output: '' });
            return;
          }
        } catch {
          // 摘要损坏时自动回退至 tsc 增量重编
        }
      }
      if (fs.existsSync(tsBuildInfoFile) && !computeOutputDigest(absOutDir, false)) {
        fs.rmSync(tsBuildInfoFile, { force: true });
      }
    }

    const args = [];
    if (target.maxOldSpaceMb) args.push(`--max-old-space-size=${target.maxOldSpaceMb}`);
    args.push(tscBin, '--pretty', 'false', '-p', target.tsconfig);
    if (opts.incremental) args.push('--incremental', '--tsBuildInfoFile', tsBuildInfoFile);

    const child = spawn(process.execPath, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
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
      resolve({ ...target, ok: false, skipped: false, code: -1, ms: Math.round(performance.now() - t0), output: err.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const ok = !timedOut && code === 0;
      if (ok && opts.incremental && inputHash) {
        ctx.dtsDigestCache.delete(target.id);
        const outputHash = computeOutputDigest(absOutDir, false);
        if (outputHash) fs.writeFileSync(digestFile, JSON.stringify({ inputHash, outputHash }));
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

export async function runFastBuild(customOpts = {}) {
  const opts = { ...parseArgs([]), ...customOpts };
  if (!customOpts.cacheDir && customOpts.cwd) opts.cacheDir = path.join(opts.cwd, 'dist', '.tsbuildinfo');

  const tscBin = path.join(opts.cwd, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!fs.existsSync(tscBin)) throw new Error(`Cannot find TypeScript compiler at ${tscBin}`);

  const targets = opts.targets ?? BUILD_TARGETS;
  const { byId, dependents } = validateBuildGraph(targets);
  const priorityOrder = new Map(targets.map((t, idx) => [t.id, idx]));

  const wallStart = performance.now();
  if (opts.clean) cleanBuildArtifacts(opts.cwd, opts.cacheDir, targets);
  if (opts.incremental) fs.mkdirSync(opts.cacheDir, { recursive: true });

  const ctx = {
    byId,
    rootDigest: opts.incremental ? computeRootEnvDigest(opts.cwd) : '',
    dtsDigestCache: new Map(),
  };

  const remainingDeps = new Map(targets.map((t) => [t.id, t.deps.length]));
  const readyQueue = targets.filter((t) => t.deps.length === 0);
  const results = [];
  const workerLimit = Math.min(opts.concurrency, Math.max(1, targets.length));
  let inFlight = 0;
  let aborted = false;
  let maxActiveWorkers = 0;

  await new Promise((resolveAll) => {
    if (targets.length === 0) {
      resolveAll();
      return;
    }
    function enqueueReady(target) {
      readyQueue.push(target);
      readyQueue.sort((a, b) => (priorityOrder.get(a.id) ?? 0) - (priorityOrder.get(b.id) ?? 0));
    }
    function pump() {
      if ((aborted && inFlight === 0) || results.length === targets.length) {
        resolveAll();
        return;
      }
      while (!aborted && inFlight < workerLimit && readyQueue.length > 0) {
        const next = readyQueue.shift();
        inFlight += 1;
        if (inFlight > maxActiveWorkers) maxActiveWorkers = inFlight;
        runSingleTarget(next, opts, tscBin, ctx).then((res) => {
          inFlight -= 1;
          results.push(res);
          if (!res.ok) {
            aborted = true;
          } else {
            for (const child of dependents.get(next.id)) {
              const rem = remainingDeps.get(child.id) - 1;
              remainingDeps.set(child.id, rem);
              if (rem === 0) enqueueReady(child);
            }
          }
          pump();
        });
      }
      if (!aborted && inFlight === 0 && readyQueue.length === 0 && results.length < targets.length) {
        aborted = true;
        resolveAll();
      }
    }
    pump();
  });

  const wallMs = Math.round(performance.now() - wallStart);
  const failures = results.filter((r) => !r.ok);
  const skippedCount = results.filter((r) => r.skipped).length;
  const compiledCount = results.filter((r) => r.ok && !r.skipped).length;
  const completedAll = failures.length === 0 && results.length === targets.length;

  if (!opts.quiet) {
    for (const f of failures) {
      process.stderr.write(`\n✖ [${f.id}] (${f.tsconfig}) failed in ${f.ms}ms (exit ${f.code}):\n${f.output}\n`);
    }
    if (completedAll) {
      const modeLabel = opts.clean
        ? 'clean cold'
        : opts.incremental
          ? `incremental: ${compiledCount} compiled, ${skippedCount} cached`
          : 'full';
      process.stdout.write(
        `✔ Built ${results.length}/${targets.length} tsconfigs (${modeLabel}, maxWorkers=${maxActiveWorkers}/${workerLimit}) in ${wallMs}ms\n`,
      );
    } else {
      process.stderr.write(`\n✖ Build failed: ${failures.length} failed, ${results.length}/${targets.length} completed (${wallMs}ms)\n`);
    }
  }
  return { ok: completedAll, wallMs, workerLimit, maxActiveWorkers, compiledCount, skippedCount, results, failures };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const summary = await runFastBuild(opts);
  process.exit(summary.ok ? 0 : 1);
}
