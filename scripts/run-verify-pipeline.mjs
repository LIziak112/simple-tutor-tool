#!/usr/bin/env node
/**
 * OwnClass v3 无屏障流式 DAG 验证调度器 (`scripts/run-verify-pipeline.mjs`)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BROWSER_IMPACT_GLOBS,
  DEFAULT_BROWSER_OWNED_E2E_FILES,
  GATE_TEST_GLOB,
  SERVER_RUNTIME_PREFIXES,
  STATECHART_IMPACT_GLOBS,
  WEB_ALLOWED_PACKAGE_PREFIXES,
  collectChangedFiles,
  deriveServerRuntimePrefixes,
  loadExternalTestInputGlobs,
  matchesAnyGlob,
  normalizeRepoRelPath,
  planChangedVerification,
  resolveE2eContract,
  toPosix,
} from './verify-routing-plan.mjs';

export {
  BROWSER_IMPACT_GLOBS,
  DEFAULT_BROWSER_OWNED_E2E_FILES,
  SERVER_RUNTIME_PREFIXES,
  STATECHART_IMPACT_GLOBS,
  WEB_ALLOWED_PACKAGE_PREFIXES,
  collectChangedFiles,
  deriveServerRuntimePrefixes,
  loadExternalTestInputGlobs,
  matchesAnyGlob,
  normalizeRepoRelPath,
  planChangedVerification,
  resolveE2eContract,
};

const LOW_MEMORY_THRESHOLD_MB = 12_000;
const makeNode = (id, tier, priority, slots, deps, cmd, args) => ({ id, tier, priority, slots, deps, cmd, args });
const zeroRec = (n, status) => ({ id: n.id, tier: n.tier ?? 0, status, code: null, ms: 0, startMs: 0, endMs: 0, output: '' });

export function computeCpuBudget(explicitConcurrency = 0, totalMemMb = Math.round(os.totalmem() / (1024 * 1024))) {
  const detected = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const totalCpus = Math.max(1, explicitConcurrency > 0 ? explicitConcurrency : detected);
  const slotBudget = explicitConcurrency === 1 ? 1 : Math.max(2, totalCpus);
  const halfSlots = Math.max(1, Math.ceil(slotBudget * 0.5));
  const lowMemory = totalMemMb > 0 && totalMemMb < LOW_MEMORY_THRESHOLD_MB;
  // < 12GB 内存（如 2 vCPU / 8GB / 0 Swap 容器）禁止多个 3~4GB V8 重型任务（fast-typecheck / web vitest / web-build）并发引发 OOM
  const heavySlots = lowMemory ? slotBudget : halfSlots;
  return {
    totalCpus,
    totalMemMb,
    lowMemory,
    slotBudget,
    halfSlots,
    heavySlots,
    heavyChildWorkers: lowMemory || totalCpus <= 2 ? 1 : Math.max(1, Math.min(totalCpus, halfSlots)),
    buildChildWorkers: Math.max(1, Math.min(totalCpus, Math.max(2, halfSlots))),
  };
}

export function parsePipelineArgs(argv) {
  const opts = {
    cwd: process.cwd(),
    mode: 'full',
    base: '',
    onlyWorktree: false,
    slice: false,
    files: null,
    withBrowser: false,
    bail: true,
    cleanBuild: false,
    concurrency: 0,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--mode=')) opts.mode = arg.slice(7);
    else if (arg === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (arg.startsWith('--base=')) opts.base = arg.slice(7).trim();
    else if (arg === '--base' && argv[i + 1]) opts.base = argv[++i];
    else if (arg === '--only-worktree') opts.onlyWorktree = true;
    else if (arg === '--slice') opts.slice = true;
    else if (arg.startsWith('--files=')) opts.files = arg.slice(8).split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--with-browser') opts.withBrowser = true;
    else if (arg === '--bail') opts.bail = true;
    else if (arg === '--no-bail') opts.bail = false;
    else if (arg === '--clean-build') opts.cleanBuild = true;
    else if (arg.startsWith('--cwd=')) opts.cwd = path.resolve(arg.slice(6));
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Math.max(1, Number(arg.slice(14)) || 1);
    else if (arg === '--quiet') opts.quiet = true;
    else throw new Error(`[verify-pipeline] Unknown argument "${arg}"`);
  }
  if (opts.mode !== 'full' && opts.mode !== 'changed') {
    throw new Error(`[verify-pipeline] Invalid --mode="${opts.mode}". Expected "full" or "changed".`);
  }
  return opts;
}

function buildVitestNode(cwd, budget, opts, spec) {
  const runnerPath = path.join(cwd, 'scripts', 'run-vitest-all.mjs');
  const args = [runnerPath, `--cwd=${cwd}`, `--max-workers=${budget.heavyChildWorkers}`];
  const vitestScope = spec.vitestScope || 'all';
  const changedArg = spec.vitestChangedArg || '';
  const filesArg = spec.vitestFilesArg || '';

  if (vitestScope === 'packages' || vitestScope === 'web') {
    args.push(`--scope=${vitestScope}`);
  }
  if (filesArg) {
    args.push(filesArg);
  } else if (changedArg) {
    args.push(changedArg);
  }
  if (opts.bail) args.push('--bail=1');
  const vitestSlots = vitestScope === 'packages' ? budget.halfSlots : budget.heavySlots;
  return makeNode('test:vitest', 1, 10, vitestSlots, ['fast-build'], process.execPath, args);
}

function buildE2eNode(cwd, budget, opts, e2eContract, targetedFiles = null) {
  const files = targetedFiles ? targetedFiles.filter((f) => fs.existsSync(path.join(cwd, f))) : e2eContract.nonBrowser;
  if (targetedFiles && files.length === 0) return null;
  if (e2eContract.hasRunner) {
    const args = [
      e2eContract.runnerPath,
      `--cwd=${cwd}`,
      `--concurrency=${budget.heavyChildWorkers}`,
      ...(opts.bail ? ['--bail'] : []),
      ...(targetedFiles ? [`--files=${files.join(',')}`] : []),
    ];
    return makeNode('test:e2e:nobuild', 2, 11, budget.halfSlots, ['fast-build'], process.execPath, args);
  }
  return makeNode('test:e2e:nobuild', 2, 11, budget.halfSlots, ['fast-build'], process.execPath, [
    '--test',
    `--test-concurrency=${budget.heavyChildWorkers}`,
    ...files,
  ]);
}

async function assembleDagNodes(spec, opts) {
  const budget = computeCpuBudget(opts.concurrency, opts.totalMemMb);
  const e2eContract = await resolveE2eContract(opts.cwd);
  const buildArgs = [
    path.join(opts.cwd, 'scripts', 'fast-build.mjs'),
    `--cwd=${opts.cwd}`,
    `--concurrency=${budget.buildChildWorkers}`,
    ...(opts.cleanBuild ? ['--clean'] : []),
  ];
  const nodes = [
    makeNode('gate:fast', 0, 0, 1, [], process.execPath, [path.join(opts.cwd, 'scripts', 'run-fast-guard.mjs'), '--root', opts.cwd]),
    makeNode('fast-build', 0, 1, budget.halfSlots, [], process.execPath, buildArgs),
  ];
  if (spec.runTestGates) {
    const gateFiles = spec.gateFiles ?? fs.globSync(GATE_TEST_GLOB, { cwd: opts.cwd }).map(toPosix).sort();
    if (gateFiles.length === 0) throw new Error('[test:gates] 未找到门禁测试文件');
    nodes.push(makeNode('test:gates', 1, 2, 1, ['fast-build'], process.execPath, ['--test', ...gateFiles]));
  }
  if (spec.runModels) nodes.push(makeNode('gate:models', 1, 3, 1, ['fast-build'], process.execPath, [path.join(opts.cwd, 'specs', 'verify-models.mjs')]));
  if (spec.runStatechart) {
    nodes.push(
      makeNode('gate:statechart', 1, 4, 1, ['fast-build'], process.execPath, [
        '--disable-warning=ExperimentalWarning',
        '--experimental-transform-types',
        path.join(opts.cwd, 'specs', 'statechart', 'cli.mjs'),
        '--regression',
      ]),
    );
  }
  if (spec.runTypecheck) {
    nodes.push(
      makeNode('fast-typecheck', 1, 5, budget.heavySlots, ['fast-build'], process.execPath, [
        path.join(opts.cwd, 'scripts', 'fast-typecheck.mjs'),
        `--cwd=${opts.cwd}`,
        '--skip-built',
        `--concurrency=${budget.buildChildWorkers}`,
      ]),
    );
  }
  if (spec.runVitest) nodes.push(buildVitestNode(opts.cwd, budget, opts, spec));
  let e2eNode = null;
  if (spec.e2eMode !== 'none') {
    e2eNode = buildE2eNode(opts.cwd, budget, opts, e2eContract, spec.e2eMode === 'targeted' ? spec.e2eFiles : null);
    if (e2eNode) nodes.push(e2eNode);
  }
  const e2eNeedsWebDist =
    Boolean(e2eNode) &&
    !fs.existsSync(path.join(opts.cwd, 'apps', 'web', 'dist', 'index.html')) &&
    (spec.e2eMode === 'all' || (spec.e2eFiles ?? []).includes('tests/e2e/backend-surface-pr236.test.mjs'));
  if (e2eNeedsWebDist) {
    e2eNode.deps = [...new Set([...e2eNode.deps, 'web-build'])];
  }
  if (spec.runUnit) {
    nodes.push(
      makeNode('test:unit:nobuild', 1, 12, budget.halfSlots, ['fast-build'], process.execPath, [
        path.join(opts.cwd, 'scripts', 'run-unit-nobuild.mjs'),
        `--cwd=${opts.cwd}`,
        `--concurrency=${budget.heavyChildWorkers}`,
      ]),
    );
  }
  if (spec.runBrowser || e2eNeedsWebDist) {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    nodes.push(makeNode('web-build', 3, 20, budget.heavySlots, ['fast-build'], npmCmd, ['run', 'build', '--workspace', 'web']));
    if (spec.runBrowser) {
      nodes.push(
        makeNode('test:browser', 3, 21, budget.halfSlots, ['fast-build', 'web-build'], process.execPath, [
          path.join(opts.cwd, 'scripts', 'run-browser-suite.mjs'),
        ]),
      );
    }
  }
  return { nodes, budget };
}

export const buildFullDagNodes = (opts) =>
  assembleDagNodes(
    {
      runTestGates: true,
      runModels: true,
      runStatechart: true,
      runTypecheck: true,
      runUnit: true,
      runVitest: true,
      vitestScope: 'all',
      vitestChangedArg: '',
      vitestFilesArg: '',
      e2eMode: 'all',
      runBrowser: Boolean(opts.withBrowser),
    },
    opts,
  );
export const buildChangedDagNodes = (plan, opts) => assembleDagNodes(plan, opts);

export function validateDag(nodes) {
  const [byId, dependents, inDegree] = [new Map(), new Map(), new Map()];
  for (const n of nodes) {
    if (byId.has(n.id)) throw new Error(`Duplicate DAG node id: ${n.id}`);
    byId.set(n.id, n);
    dependents.set(n.id, []);
    inDegree.set(n.id, (n.deps ?? []).length);
  }
  for (const n of nodes) {
    for (const d of n.deps ?? []) {
      if (!byId.has(d)) throw new Error(`DAG node "${n.id}" depends on missing node "${d}"`);
      dependents.get(d).push(n);
    }
  }
  const q = nodes.filter((n) => inDegree.get(n.id) === 0).map((n) => n.id);
  let seen = 0;
  while (q.length > 0) {
    seen += 1;
    for (const child of dependents.get(q.shift())) {
      const rem = inDegree.get(child.id) - 1;
      inDegree.set(child.id, rem);
      if (rem === 0) q.push(child.id);
    }
  }
  if (seen !== nodes.length) throw new Error(`Cycle detected in pipeline DAG (${seen}/${nodes.length})`);
  return { byId, dependents };
}

function sweepProcessGroup(pgid, sig = 'SIGKILL') {
  if (process.platform !== 'win32' && pgid > 0) {
    try { process.kill(-pgid, sig); } catch { /* 进程组已退出 */ }
  }
}

function terminateChildTree(child) {
  if (!child) return;
  child.__abortedByBail = true;
  const pgid = child.pid ?? 0;
  sweepProcessGroup(pgid, 'SIGTERM');
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
    const killTimer = setTimeout(() => {
      sweepProcessGroup(pgid, 'SIGKILL');
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    }, 250);
    killTimer.unref?.();
    child.once('close', () => { clearTimeout(killTimer); sweepProcessGroup(pgid, 'SIGKILL'); });
  } else {
    sweepProcessGroup(pgid, 'SIGKILL');
  }
}

function formatNodeMetricSuffix(rec) {
  if (rec.id !== 'test:vitest' || !rec.output) return '';
  const m = rec.output.match(/Total \([^)]*\):\s+(\d+)\s+test files,\s+(\d+)\s+tests/);
  return m ? `  (passedFiles=${m[1]}, passedTests=${m[2]})` : '';
}

export async function executeDag(nodes, opts = {}) {
  const { dependents } = validateDag(nodes);
  const budget = computeCpuBudget(opts.concurrency, opts.totalMemMb);
  const cwd = opts.cwd || process.cwd();
  const bail = opts.bail !== false;
  const defaultCache = path.join(cwd, 'node_modules', '.cache', 'ownclass-test', 'v8-compile-cache');
  const childEnv = {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ''}`,
    ...(process.env.NODE_COMPILE_CACHE ? {} : { NODE_COMPILE_CACHE: defaultCache }),
  };

  const wallStart = performance.now();
  const remDeps = new Map(nodes.map((n) => [n.id, (n.deps ?? []).length]));
  const statusMap = new Map(nodes.map((n) => [n.id, 'pending']));
  const [records, activeChildren, spawnedPgids] = [new Map(), new Map(), new Set()];
  const readyQueue = nodes.filter((n) => (n.deps ?? []).length === 0).sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
  let [usedSlots, bailed] = [0, false];

  const markDescendants = (failedId, finalState) => {
    const stack = [...dependents.get(failedId)];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (statusMap.get(cur.id) !== 'pending') continue;
      statusMap.set(cur.id, finalState);
      records.set(cur.id, zeroRec(cur, finalState));
      stack.push(...dependents.get(cur.id));
    }
  };

  const runNode = (node) =>
    new Promise((resolve) => {
      const [startMs, t0] = [Math.round(performance.now() - wallStart), performance.now()];
      if (!opts.quiet) process.stdout.write(`▶ [T${node.tier ?? 0}:${node.id}] started (+${startMs}ms)\n`);
      const child = spawn(node.cmd, node.args, {
        cwd: node.cwd || cwd,
        env: { ...childEnv, ...(node.env || {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        shell: process.platform === 'win32' && String(node.cmd).endsWith('.cmd'),
      });
      if (child.pid) spawnedPgids.add(child.pid);
      activeChildren.set(node.id, child);
      let out = '';
      child.stdout.on('data', (c) => { out += c.toString(); });
      child.stderr.on('data', (c) => { out += c.toString(); });
      const finish = (code, signal, errText = '') => {
        activeChildren.delete(node.id);
        const status = child.__abortedByBail ? 'cancelled' : code === 0 ? 'passed' : bailed ? 'cancelled' : 'failed';
        resolve({
          id: node.id,
          tier: node.tier ?? 0,
          status,
          code: code ?? 1,
          signal: signal || null,
          ms: Math.round(performance.now() - t0),
          startMs,
          endMs: Math.round(performance.now() - wallStart),
          output: `${out}${errText}`.trim(),
        });
      };
      child.on('error', (err) => finish(1, null, err.message));
      child.on('close', (code, signal) => finish(code, signal));
    });

  try {
    await new Promise((resolveAll) => {
      if (nodes.length === 0) { resolveAll(); return; }
      const pump = () => {
        if (bailed) {
          for (const d of readyQueue.splice(0)) {
            if (statusMap.get(d.id) === 'pending') { statusMap.set(d.id, 'cancelled'); records.set(d.id, zeroRec(d, 'cancelled')); }
          }
          for (const [, p] of activeChildren) terminateChildTree(p);
          if (activeChildren.size === 0) {
            for (const n of nodes) {
              if (statusMap.get(n.id) === 'pending') { statusMap.set(n.id, 'cancelled'); records.set(n.id, zeroRec(n, 'cancelled')); }
            }
            resolveAll();
          }
          return;
        }
        if (records.size === nodes.length) { resolveAll(); return; }
        for (let idx = 0; idx < readyQueue.length; ) {
          const cand = readyQueue[idx];
          const cost = Math.max(1, cand.slots ?? 1);
          if (usedSlots > 0 && usedSlots + cost > budget.slotBudget) { idx += 1; continue; }
          readyQueue.splice(idx, 1);
          statusMap.set(cand.id, 'running');
          usedSlots += cost;
          runNode(cand).then((rec) => {
            usedSlots -= cost;
            statusMap.set(cand.id, rec.status);
            records.set(cand.id, rec);
            if (!opts.quiet) {
              process.stdout.write(`${rec.status === 'passed' ? '✔' : rec.status === 'cancelled' ? '⊘' : '✖'} [T${rec.tier}:${rec.id}] ${rec.status} in ${rec.ms}ms\n`);
            }
            if (rec.status === 'passed') {
              for (const child of dependents.get(cand.id)) {
                if (statusMap.get(child.id) !== 'pending') continue;
                const rem = remDeps.get(child.id) - 1;
                remDeps.set(child.id, rem);
                if (rem === 0) readyQueue.push(child);
              }
              readyQueue.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
            } else if (rec.status === 'failed') {
              if (bail) bailed = true;
              else markDescendants(cand.id, 'skipped');
            }
            pump();
          });
        }
        if (activeChildren.size === 0 && readyQueue.length === 0 && records.size < nodes.length) resolveAll();
      };
      pump();
    });
  } finally {
    for (const [, child] of activeChildren) terminateChildTree(child);
    if (bailed) for (const pgid of spawnedPgids) sweepProcessGroup(pgid, 'SIGKILL');
  }

  const wallMs = Math.round(performance.now() - wallStart);
  const ordered = nodes.map((n) => records.get(n.id) ?? zeroRec(n, 'cancelled'));
  const failures = ordered.filter((r) => r.status === 'failed');
  const ok = failures.length === 0 && ordered.every((r) => r.status === 'passed');
  if (!opts.quiet) {
    for (const f of failures) process.stderr.write(`\n--- [FAILED] ${f.id} (exit=${f.code}, ${f.ms}ms) ---\n${f.output}\n`);
    process.stdout.write('\n=== Verification Pipeline Summary ===\n');
    for (const r of ordered) {
      process.stdout.write(`  T${r.tier}  ${r.id.padEnd(20)} ${r.status.padEnd(10)} ${String(r.ms).padStart(6)}ms${formatNodeMetricSuffix(r)}\n`);
    }
    process.stdout.write(`${ok ? '✔' : '✖'} Pipeline ${ok ? 'PASSED' : 'FAILED'} in ${wallMs}ms (budget=${budget.slotBudget} slots)\n`);
  }
  return { ok, wallMs, bailed, budget, results: ordered, failures };
}

export async function runVerifyPipeline(customOpts = {}) {
  if (Number(process.versions.node.split('.')[0]) < 22 || typeof fs.globSync !== 'function') {
    throw new Error(`[verify-pipeline] Requires Node.js >= 22 (running ${process.version} at ${process.execPath})`);
  }
  const opts = { ...parsePipelineArgs([]), ...customOpts };
  if (opts.mode === 'full') {
    const { nodes } = await buildFullDagNodes(opts);
    return executeDag(nodes, opts);
  }
  const [changeInfo, extGlobs, e2eContract] = await Promise.all([
    Promise.resolve(collectChangedFiles(opts.cwd, opts)),
    loadExternalTestInputGlobs(opts.cwd),
    resolveE2eContract(opts.cwd),
  ]);
  const plan = planChangedVerification(changeInfo.files, {
    cwd: opts.cwd,
    source: changeInfo.source,
    deletedFiles: changeInfo.deletedFiles,
    baseRef: changeInfo.baseRef,
    slice: opts.slice,
    withBrowser: opts.withBrowser,
    rootExternalGlobs: extGlobs.rootGlobs,
    webExternalGlobs: extGlobs.webGlobs,
    browserOwnedE2eFiles: e2eContract.browserOwned,
  });
  if (!opts.quiet) {
    const label = changeInfo.source === 'worktree-clean' ? '0 changed files in worktree' : `${changeInfo.files.length} file(s)`;
    const sliceSuffix = opts.slice ? ', slice=true' : '';
    process.stdout.write(`[verify-pipeline] mode=changed (${changeInfo.source}${sliceSuffix}): ${label}\n`);
    if (plan.broadE2eDeferred) {
      process.stdout.write('[verify-pipeline] --slice 已将全量服务端 E2E 延后至合入前执行 npm run verify\n');
    }
  }
  const { nodes } = await buildChangedDagNodes(plan, opts);
  const res = await executeDag(nodes, opts);
  if (!opts.quiet && res.ok && changeInfo.source === 'worktree-clean') {
    process.stdout.write('✔ [verify-pipeline] 0 changed files in worktree (gate:fast + fast-build warm digest verified)\n');
  }
  if (!opts.quiet && plan.browserHintCommand) {
    process.stdout.write(
      `\n⚠ [browser-suite] Changes touch ink/canvas/web-serving (${plan.browserMatchedFiles.join(', ')}).\n  Run browser verification via: ${plan.browserHintCommand} (or pass --with-browser)\n`,
    );
  }
  return { ...res, changeInfo, plan };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const res = await runVerifyPipeline(parsePipelineArgs(process.argv.slice(2)));
    if (process.env.OWNCLASS_PIPELINE_JSON) {
      fs.writeFileSync(process.env.OWNCLASS_PIPELINE_JSON, JSON.stringify({ ok: res.ok, wallMs: res.wallMs, results: res.results }, null, 2));
    }
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
