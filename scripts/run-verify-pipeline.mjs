#!/usr/bin/env node
/**
 * OwnClass v3 Barrier-Free Streaming DAG Verification Orchestrator (`scripts/run-verify-pipeline.mjs`)
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BUILD_TARGETS } from './fast-build.mjs';

export const DEFAULT_BROWSER_OWNED_E2E_FILES = [
  'tests/e2e/production-web-serving.test.mjs',
  'tests/e2e/browser-ink-canvas.test.mjs',
];

const FALLBACK_ROOT_EXTERNAL_GLOBS = ['samples/**', 'packages/kernel-runtime/src/schema.sql', 'apps/server/src/db/**'];
const FALLBACK_WEB_EXTERNAL_GLOBS = ['samples/**', 'apps/web/index.html', 'apps/web/src/styles/**'];
const PURE_DOC_FILES = new Set(['AGENTS.md', 'README.md', '运维控制台使用说明.md']);
const ROOT_INFRA_FILES = new Set(['package.json', 'package-lock.json', 'tsconfig.base.json']);
const BROWSER_IMPACT_GLOBS = [
  'apps/web/src/features/ink/**', 'packages/kits/ink-kit/**', 'extensions/**',
  'tests/e2e/browser-ink-canvas.test.mjs', 'tests/e2e/production-web-serving.test.mjs',
  'scripts/ink-browser-daemon.py', 'scripts/run-browser-suite.mjs',
];
const UNIT_IMPACT_GLOBS = [
  'packages/**/tests/*.test.mjs', 'specs/tests/*.test.mjs', 'tests/{auth,dst,recovery,redteam,shadow,tck,release}/**',
  'tests/benchmark-baseline.test.mjs', 'examples/**/*.test.mjs', 'scripts/run-unit-nobuild.mjs',
  'skills/verify-ownclass-statecharts/**',
];
export const STATECHART_IMPACT_GLOBS = [
  'apps/server/src/formal-ai-task-*.ts', 'apps/server/src/ai-policy-service.ts', 'apps/server/src/student-ai-*.ts',
  'packages/contract/src/student-ai.ts', 'packages/authority-store/**', 'apps/web/src/lib/event-queue-core.ts',
  'apps/web/src/portals/subject-scope.ts', 'apps/web/src/portals/clients/scoped-event-outbox-client.ts',
  'specs/statechart/**', 'skills/verify-ownclass-statecharts/**',
];
export const WEB_ALLOWED_PACKAGE_PREFIXES = [
  'packages/kernel-core', 'packages/contract', 'packages/grading', 'packages/md-dsl',
  'packages/ownclass-web-sdk', 'packages/workspace-shell', 'packages/kits', 'extensions',
];

const toPosix = (p) => p.replace(/\\/g, '/').replace(/^\.\//, '');
const makeNode = (id, tier, priority, slots, deps, cmd, args) => ({ id, tier, priority, slots, deps, cmd, args });
const zeroRec = (n, status) => ({ id: n.id, tier: n.tier ?? 0, status, code: null, ms: 0, startMs: 0, endMs: 0, output: '' });

export function deriveServerRuntimePrefixes(targets = BUILD_TARGETS) {
  const byId = new Map(targets.map((t) => [t.id, t]));
  const seen = new Set();
  const stack = ['server'];
  while (stack.length > 0) {
    const id = stack.pop();
    const node = byId.get(id);
    if (!node || seen.has(id)) continue;
    seen.add(id);
    for (const dep of node.deps ?? []) if (!seen.has(dep)) stack.push(dep);
  }
  return [...new Set(['packages/better-sqlite3', ...[...seen].map((id) => path.posix.dirname(toPosix(byId.get(id).tsconfig)))])].sort();
}

export const SERVER_RUNTIME_PREFIXES = deriveServerRuntimePrefixes();

function expandBraces(pattern) {
  const m = pattern.match(/\{([^{}]+)\}/);
  if (!m) return [pattern];
  const [pre, suf] = [pattern.slice(0, m.index), pattern.slice((m.index ?? 0) + m[0].length)];
  return m[1].split(',').flatMap((alt) => expandBraces(`${pre}${alt}${suf}`));
}

export function matchesAnyGlob(relPath, globs) {
  const norm = toPosix(relPath);
  return globs.some((g) => expandBraces(toPosix(g)).some((exp) => path.posix.matchesGlob(norm, exp)));
}

export function computeCpuBudget(explicitConcurrency = 0) {
  const detected = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const totalCpus = Math.max(1, explicitConcurrency > 0 ? explicitConcurrency : detected);
  const slotBudget = explicitConcurrency === 1 ? 1 : Math.max(2, totalCpus);
  const halfSlots = Math.max(1, Math.ceil(slotBudget * 0.5));
  return {
    totalCpus, slotBudget, halfSlots,
    heavyChildWorkers: totalCpus <= 2 ? 1 : Math.max(1, Math.min(totalCpus, halfSlots)),
    buildChildWorkers: Math.max(1, Math.min(totalCpus, Math.max(2, halfSlots))),
  };
}

export function parsePipelineArgs(argv) {
  const opts = { cwd: process.cwd(), mode: 'full', base: '', onlyWorktree: false, files: null, withBrowser: false, bail: true, cleanBuild: false, concurrency: 0, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--mode=')) opts.mode = arg.slice(7);
    else if (arg === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (arg.startsWith('--base=')) opts.base = arg.slice(7).trim();
    else if (arg === '--base' && argv[i + 1]) opts.base = argv[++i];
    else if (arg === '--only-worktree') opts.onlyWorktree = true;
    else if (arg.startsWith('--files=')) opts.files = arg.slice(8).split(',').map((s) => toPosix(s.trim())).filter(Boolean);
    else if (arg === '--with-browser') opts.withBrowser = true;
    else if (arg === '--bail') opts.bail = true;
    else if (arg === '--no-bail') opts.bail = false;
    else if (arg === '--clean-build') opts.cleanBuild = true;
    else if (arg.startsWith('--cwd=')) opts.cwd = path.resolve(arg.slice(6));
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Math.max(1, Number(arg.slice(14)) || 1);
    else if (arg === '--quiet') opts.quiet = true;
    else throw new Error(`[verify-pipeline] Unknown argument "${arg}"`);
  }
  if (opts.mode !== 'full' && opts.mode !== 'changed') throw new Error(`[verify-pipeline] Invalid --mode="${opts.mode}". Expected "full" or "changed".`);
  return opts;
}

function tryGitNullLines(cwd, args) {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').map((s) => toPosix(s.trim())).filter(Boolean); }
  catch { return null; }
}

function hasGitCommit(cwd, rev) {
  try { execFileSync('git', ['rev-parse', '--verify', `${rev}^{commit}`], { cwd, stdio: 'ignore' }); return true; }
  catch { return false; }
}

export function collectChangedFiles(cwd, opts = {}) {
  if (Array.isArray(opts.files)) return { files: [...new Set(opts.files.map(toPosix).filter(Boolean))].sort(), source: 'explicit', baseRef: opts.base || null };
  const hasHead = hasGitCommit(cwd, 'HEAD');
  const tracked = hasHead
    ? (tryGitNullLines(cwd, ['diff', '--name-only', '-z', 'HEAD', '--']) ?? [])
    : [...(tryGitNullLines(cwd, ['diff', '--name-only', '-z']) ?? []), ...(tryGitNullLines(cwd, ['diff', '--cached', '--name-only', '-z']) ?? [])];
  const worktreeSet = new Set([...tracked, ...(tryGitNullLines(cwd, ['ls-files', '-z', '--others', '--exclude-standard']) ?? [])]);
  if (opts.base && hasHead && hasGitCommit(cwd, opts.base)) {
    for (const f of tryGitNullLines(cwd, ['diff', '--name-only', '-z', `${opts.base}..HEAD`, '--']) ?? []) worktreeSet.add(f);
  }
  if (worktreeSet.size > 0) return { files: [...worktreeSet].sort(), source: 'worktree', baseRef: opts.base || null };
  if (opts.onlyWorktree && !opts.base) return { files: [], source: 'worktree-clean', baseRef: null };
  const fallbackRef = opts.base || 'HEAD~1';
  if (hasHead && hasGitCommit(cwd, fallbackRef)) {
    const committed = tryGitNullLines(cwd, ['diff', '--name-only', '-z', `${fallbackRef}..HEAD`, '--']) ?? [];
    return { files: [...new Set(committed)].sort(), source: opts.base ? `base:${opts.base}` : 'HEAD~1..HEAD', baseRef: fallbackRef };
  }
  return { files: [], source: 'clean', baseRef: null };
}

export async function loadExternalTestInputGlobs(cwd) {
  const modPath = path.join(cwd, 'tests', 'harness', 'external-test-inputs.mjs');
  if (!fs.existsSync(modPath)) return { rootGlobs: FALLBACK_ROOT_EXTERNAL_GLOBS, webGlobs: FALLBACK_WEB_EXTERNAL_GLOBS };
  const mod = await import(pathToFileURL(modPath).href);
  const rawWeb = Array.isArray(mod.WEB_EXTERNAL_RERUN_GLOBS) ? mod.WEB_EXTERNAL_RERUN_GLOBS : null;
  const webGlobs = rawWeb
    ? [...new Set(rawWeb.map((g) => path.posix.normalize(path.posix.join('apps/web', toPosix(g)))))]
    : FALLBACK_WEB_EXTERNAL_GLOBS;
  return {
    rootGlobs: Array.isArray(mod.ROOT_EXTERNAL_RERUN_GLOBS) ? mod.ROOT_EXTERNAL_RERUN_GLOBS : FALLBACK_ROOT_EXTERNAL_GLOBS,
    webGlobs,
  };
}

export async function resolveE2eContract(cwd) {
  const runnerPath = path.join(cwd, 'scripts', 'run-e2e-nobuild.mjs');
  const fallbackList = (browserOwned) => fs.globSync('tests/e2e/*.test.mjs', { cwd }).map(toPosix).filter((f) => !browserOwned.includes(f)).sort();
  if (fs.existsSync(runnerPath)) {
    const mod = await import(pathToFileURL(runnerPath).href);
    const browserOwned = Array.isArray(mod.BROWSER_OWNED_E2E_FILES) ? mod.BROWSER_OWNED_E2E_FILES.map(toPosix) : DEFAULT_BROWSER_OWNED_E2E_FILES;
    const nonBrowser = typeof mod.discoverNonBrowserE2eFiles === 'function' ? mod.discoverNonBrowserE2eFiles(cwd).map(toPosix) : fallbackList(browserOwned);
    return { hasRunner: true, runnerPath, browserOwned, nonBrowser };
  }
  return { hasRunner: false, runnerPath, browserOwned: [...DEFAULT_BROWSER_OWNED_E2E_FILES], nonBrowser: fallbackList(DEFAULT_BROWSER_OWNED_E2E_FILES) };
}

export function planChangedVerification(changedFiles, opts = {}) {
  const files = changedFiles.map(toPosix);
  const browserSet = new Set((opts.browserOwnedE2eFiles ?? DEFAULT_BROWSER_OWNED_E2E_FILES).map(toPosix));
  const rootExtGlobs = opts.rootExternalGlobs ?? FALLBACK_ROOT_EXTERNAL_GLOBS;
  const webExtGlobs = opts.webExternalGlobs ?? FALLBACK_WEB_EXTERNAL_GLOBS;
  const isE2eTestPath = (f) => /^tests\/e2e\/[^/]+\.test\.(?:mjs|ts)$/i.test(f);
  const isMjsTestPath = (f) => /\.(?:test|tck)\.mjs$/i.test(f);
  const isPkgOrSpecTestFile = (f) => /\.(?:test|spec|tck)\.[cm]?[jt]sx?$/i.test(f) || /^packages\/(?:kits\/[^/]+|[^/]+)\/tests\//.test(f);
  const isVitestCandidate = (f) => !PURE_DOC_FILES.has(f) && !isE2eTestPath(f) && !isMjsTestPath(f) && /\.(?:[cm]?[jt]sx?|sql|md|json|css|html)$/i.test(f);

  const rootExternalHit = files.some((f) => matchesAnyGlob(f, rootExtGlobs));
  const webExternalHit = files.some((f) => matchesAnyGlob(f, webExtGlobs));
  const externalHit = rootExternalHit || webExternalHit;
  const runTypecheck = files.some((f) =>
    !PURE_DOC_FILES.has(f) && !isE2eTestPath(f) &&
    (/\.[cm]?tsx?$/i.test(f) || /(?:^|\/)tsconfig[^/]*\.json$/i.test(f) || /(?:^|\/)package\.json$/i.test(f) || f === 'scripts/fast-typecheck.mjs'),
  );
  const sharedVitestInfraHit = files.some((f) => ROOT_INFRA_FILES.has(f) || f === 'scripts/run-vitest-all.mjs');
  const pkgVitestHit = rootExternalHit || sharedVitestInfraHit || files.some((f) => isVitestCandidate(f) && /^packages\/(?:contract|grading|md-dsl)\//.test(f));
  const webVitestHit = webExternalHit || sharedVitestInfraHit || files.some((f) =>
    isVitestCandidate(f) && (f.startsWith('apps/web/') || (!isPkgOrSpecTestFile(f) && WEB_ALLOWED_PACKAGE_PREFIXES.some((p) => f === p || f.startsWith(`${p}/`)))),
  );
  const vitestScope = pkgVitestHit && webVitestHit ? 'all' : pkgVitestHit ? 'packages' : webVitestHit ? 'web' : 'none';
  const runVitest = vitestScope !== 'none';

  const broadE2eHit = files.some((f) =>
    (!isPkgOrSpecTestFile(f) && SERVER_RUNTIME_PREFIXES.some((p) => f.startsWith(`${p}/`))) ||
    f.startsWith('samples/') || f.startsWith('tests/harness/') || /^scripts\/migrate-[^/]+\.mjs$/.test(f) ||
    f === 'scripts/run-e2e-nobuild.mjs' || ROOT_INFRA_FILES.has(f),
  );
  const targetedE2eFiles = files.filter((f) => /^tests\/e2e\/[^/]+\.test\.mjs$/.test(f) && !browserSet.has(f));
  const e2eMode = broadE2eHit ? 'all' : targetedE2eFiles.length > 0 ? 'targeted' : 'none';
  const kernelOrSpecsHit = files.some((f) => (!isPkgOrSpecTestFile(f) && (f.startsWith('packages/kernel-core/') || f.startsWith('packages/kernel-runtime/'))) || f.startsWith('specs/'));
  const statechartHit = files.some((f) => matchesAnyGlob(f, STATECHART_IMPACT_GLOBS));
  const unitPkgSourceHit = files.some((f) =>
    !isPkgOrSpecTestFile(f) &&
    (/^packages\/(?:better-sqlite3|kernel-core|kernel-runtime|ownclass-plugins|ownclass-web-sdk|workspace-shell|authority-store|annotation-store|cognitive-core|kits\/[^/]+)\//.test(f) || f.startsWith('examples/')),
  );
  const unitTestHit = kernelOrSpecsHit || unitPkgSourceHit || files.some((f) => matchesAnyGlob(f, UNIT_IMPACT_GLOBS));
  const gatesHit = files.some((f) => matchesAnyGlob(f, [
    'tests/gates/**', 'scripts/check-*.mjs', 'scripts/file-size-*.mjs', 'scripts/run-fast-guard.mjs',
    'scripts/run-verify-pipeline.mjs', 'scripts/prepare-worktree.mjs', 'tools/oc-guard/**', '.gitignore', 'LOCKED_MANIFEST.sha256',
  ]));
  const browserMatchedFiles = files.filter((f) => matchesAnyGlob(f, BROWSER_IMPACT_GLOBS));
  const browserAffected = browserMatchedFiles.length > 0;
  return {
    files, runFastGuard: true, runFastBuild: true, runTypecheck, runTestGates: gatesHit, runModels: kernelOrSpecsHit,
    runStatechart: statechartHit, runUnit: unitTestHit, runVitest, vitestScope, externalHit,
    vitestChangedArg: opts.baseRef ? `--changed=${opts.baseRef}` : '--changed',
    e2eMode, e2eFiles: e2eMode === 'targeted' ? targetedE2eFiles : [],
    browserAffected, browserMatchedFiles, runBrowser: Boolean(opts.withBrowser && browserAffected),
    browserHintCommand: browserAffected && !opts.withBrowser ? 'npm run test:browser' : null,
  };
}

function inferFallbackVitestScope(files) {
  const hitsPkg = files.some((f) => /^packages\/(?:contract|md-dsl|grading)\//.test(f));
  const hitsWeb = files.some((f) => f.startsWith('apps/web/') || WEB_ALLOWED_PACKAGE_PREFIXES.some((p) => !/^packages\/(?:contract|md-dsl|grading)$/.test(p) && f.startsWith(`${p}/`)));
  const scopes = [hitsPkg && 'packages', hitsWeb && 'web'].filter(Boolean);
  return scopes.length === 1 ? scopes[0] : 'all';
}

function buildVitestNode(cwd, budget, opts, changedArg = '', files = [], vitestScope = 'all') {
  const runnerPath = path.join(cwd, 'scripts', 'run-vitest-all.mjs');
  const src = fs.existsSync(runnerPath) ? fs.readFileSync(runnerPath, 'utf8') : '';
  const [supportsChanged, supportsBail] = [src.includes('--changed'), src.includes('--bail')];
  const args = [runnerPath, `--cwd=${cwd}`, `--max-workers=${budget.heavyChildWorkers}`];
  if (changedArg) {
    const resolvedScope = vitestScope && vitestScope !== 'none' ? vitestScope : inferFallbackVitestScope(files);
    if (resolvedScope === 'packages' || resolvedScope === 'web') args.push(`--scope=${resolvedScope}`);
    if (supportsChanged) args.push(changedArg);
    else if (resolvedScope === 'all') args.push('--scope=all');
  }
  if (supportsBail && opts.bail) args.push('--bail=1');
  return makeNode('test:vitest', 1, 10, budget.halfSlots, ['fast-build'], process.execPath, args);
}

function buildE2eNode(cwd, budget, opts, e2eContract, targetedFiles = null) {
  const files = targetedFiles ? targetedFiles.filter((f) => fs.existsSync(path.join(cwd, f))) : e2eContract.nonBrowser;
  if (targetedFiles && files.length === 0) return null;
  if (e2eContract.hasRunner) {
    const args = [e2eContract.runnerPath, `--cwd=${cwd}`, `--concurrency=${budget.heavyChildWorkers}`, ...(opts.bail ? ['--bail'] : []), ...(targetedFiles ? [`--files=${files.join(',')}`] : [])];
    return makeNode('test:e2e:nobuild', 2, 11, budget.halfSlots, ['fast-build'], process.execPath, args);
  }
  return makeNode('test:e2e:nobuild', 2, 11, budget.halfSlots, ['fast-build'], process.execPath, ['--test', `--test-concurrency=${budget.heavyChildWorkers}`, ...files]);
}

async function assembleDagNodes(spec, opts) {
  const budget = computeCpuBudget(opts.concurrency);
  const e2eContract = await resolveE2eContract(opts.cwd);
  const buildArgs = [path.join(opts.cwd, 'scripts', 'fast-build.mjs'), `--cwd=${opts.cwd}`, `--concurrency=${budget.buildChildWorkers}`, ...(opts.cleanBuild ? ['--clean'] : [])];
  const nodes = [
    makeNode('gate:fast', 0, 0, 1, [], process.execPath, [path.join(opts.cwd, 'scripts', 'run-fast-guard.mjs'), '--root', opts.cwd]),
    makeNode('fast-build', 0, 1, budget.halfSlots, [], process.execPath, buildArgs),
  ];
  if (spec.runTestGates) {
    const gateFiles = fs.globSync('tests/gates/*.test.mjs', { cwd: opts.cwd }).map(toPosix).sort();
    if (gateFiles.length > 0) nodes.push(makeNode('test:gates', 0, 2, 1, [], process.execPath, ['--test', ...gateFiles]));
  }
  if (spec.runModels) nodes.push(makeNode('gate:models', 0, 3, 1, [], process.execPath, [path.join(opts.cwd, 'specs', 'verify-models.mjs')]));
  if (spec.runStatechart) {
    nodes.push(makeNode('gate:statechart', 0, 4, 1, [], process.execPath, [
      '--disable-warning=ExperimentalWarning', '--experimental-transform-types', path.join(opts.cwd, 'specs', 'statechart', 'cli.mjs'), '--regression',
    ]));
  }
  if (spec.runTypecheck) nodes.push(makeNode('fast-typecheck', 1, 5, budget.halfSlots, ['fast-build'], process.execPath, [path.join(opts.cwd, 'scripts', 'fast-typecheck.mjs'), `--cwd=${opts.cwd}`, `--concurrency=${budget.buildChildWorkers}`]));
  if (spec.runVitest) nodes.push(buildVitestNode(opts.cwd, budget, opts, spec.vitestChangedArg || '', spec.files ?? [], spec.vitestScope || 'all'));
  if (spec.e2eMode !== 'none') {
    const e2eNode = buildE2eNode(opts.cwd, budget, opts, e2eContract, spec.e2eMode === 'targeted' ? spec.e2eFiles : null);
    if (e2eNode) nodes.push(e2eNode);
  }
  if (spec.runUnit) nodes.push(makeNode('test:unit:nobuild', 1, 12, budget.halfSlots, ['fast-build'], process.execPath, [path.join(opts.cwd, 'scripts', 'run-unit-nobuild.mjs'), `--cwd=${opts.cwd}`]));
  if (spec.runBrowser) {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    nodes.push(
      makeNode('web-build', 3, 20, budget.halfSlots, ['fast-build'], npmCmd, ['run', 'build', '--workspace', 'web']),
      makeNode('test:browser', 3, 21, budget.halfSlots, ['fast-build', 'web-build'], process.execPath, [path.join(opts.cwd, 'scripts', 'run-browser-suite.mjs')]),
    );
  }
  return { nodes, budget };
}

export const buildFullDagNodes = (opts) => assembleDagNodes({ runTestGates: true, runModels: true, runStatechart: true, runTypecheck: true, runUnit: true, runVitest: true, vitestScope: 'all', vitestChangedArg: '', e2eMode: 'all', runBrowser: Boolean(opts.withBrowser) }, opts);
export const buildChangedDagNodes = (plan, opts) => assembleDagNodes(plan, opts);

export function validateDag(nodes) {
  const [byId, dependents, inDegree] = [new Map(), new Map(), new Map()];
  for (const n of nodes) {
    if (byId.has(n.id)) throw new Error(`Duplicate DAG node id: ${n.id}`);
    byId.set(n.id, n); dependents.set(n.id, []); inDegree.set(n.id, (n.deps ?? []).length);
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
    try { process.kill(-pgid, sig); } catch { /* group already gone */ }
  }
}

function terminateChildTree(child) {
  if (!child) return;
  child.__abortedByBail = true;
  const pgid = child.pid ?? 0;
  sweepProcessGroup(pgid, 'SIGTERM');
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGTERM'); } catch { /* exited */ }
    const killTimer = setTimeout(() => { sweepProcessGroup(pgid, 'SIGKILL'); try { child.kill('SIGKILL'); } catch { /* exited */ } }, 250);
    killTimer.unref?.();
    child.once('close', () => { clearTimeout(killTimer); sweepProcessGroup(pgid, 'SIGKILL'); });
  } else {
    sweepProcessGroup(pgid, 'SIGKILL');
  }
}

export async function executeDag(nodes, opts = {}) {
  const { dependents } = validateDag(nodes);
  const budget = computeCpuBudget(opts.concurrency);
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
      statusMap.set(cur.id, finalState); records.set(cur.id, zeroRec(cur, finalState));
      stack.push(...dependents.get(cur.id));
    }
  };

  const runNode = (node) => new Promise((resolve) => {
    const [startMs, t0] = [Math.round(performance.now() - wallStart), performance.now()];
    if (!opts.quiet) process.stdout.write(`▶ [T${node.tier ?? 0}:${node.id}] started (+${startMs}ms)\n`);
    const child = spawn(node.cmd, node.args, {
      cwd: node.cwd || cwd, env: { ...childEnv, ...(node.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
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
      resolve({ id: node.id, tier: node.tier ?? 0, status, code: code ?? 1, signal: signal || null, ms: Math.round(performance.now() - t0), startMs, endMs: Math.round(performance.now() - wallStart), output: `${out}${errText}`.trim() });
    };
    child.on('error', (err) => finish(1, null, err.message));
    child.on('close', (code, signal) => finish(code, signal));
  });

  try {
    await new Promise((resolveAll) => {
      if (nodes.length === 0) { resolveAll(); return; }
      const pump = () => {
        if (bailed) {
          for (const d of readyQueue.splice(0)) if (statusMap.get(d.id) === 'pending') { statusMap.set(d.id, 'cancelled'); records.set(d.id, zeroRec(d, 'cancelled')); }
          for (const [, p] of activeChildren) terminateChildTree(p);
          if (activeChildren.size === 0) {
            for (const n of nodes) if (statusMap.get(n.id) === 'pending') { statusMap.set(n.id, 'cancelled'); records.set(n.id, zeroRec(n, 'cancelled')); }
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
            usedSlots -= cost; statusMap.set(cand.id, rec.status); records.set(cand.id, rec);
            if (!opts.quiet) process.stdout.write(`${rec.status === 'passed' ? '✔' : rec.status === 'cancelled' ? '⊘' : '✖'} [T${rec.tier}:${rec.id}] ${rec.status} in ${rec.ms}ms\n`);
            if (rec.status === 'passed') {
              for (const child of dependents.get(cand.id)) {
                if (statusMap.get(child.id) !== 'pending') continue;
                const rem = remDeps.get(child.id) - 1;
                remDeps.set(child.id, rem);
                if (rem === 0) readyQueue.push(child);
              }
              readyQueue.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
            } else if (rec.status === 'failed') {
              if (bail) bailed = true; else markDescendants(cand.id, 'skipped');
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
    for (const r of ordered) process.stdout.write(`  T${r.tier}  ${r.id.padEnd(20)} ${r.status.padEnd(10)} ${String(r.ms).padStart(6)}ms\n`);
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
    baseRef: changeInfo.baseRef, withBrowser: opts.withBrowser,
    rootExternalGlobs: extGlobs.rootGlobs, webExternalGlobs: extGlobs.webGlobs, browserOwnedE2eFiles: e2eContract.browserOwned,
  });
  if (!opts.quiet) {
    const label = changeInfo.source === 'worktree-clean' ? '0 changed files in worktree' : `${changeInfo.files.length} file(s)`;
    process.stdout.write(`[verify-pipeline] mode=changed (${changeInfo.source}): ${label}\n`);
  }
  const { nodes } = await buildChangedDagNodes(plan, opts);
  const res = await executeDag(nodes, opts);
  if (!opts.quiet && res.ok && changeInfo.source === 'worktree-clean') {
    process.stdout.write('✔ [verify-pipeline] 0 changed files in worktree (gate:fast + fast-build warm digest verified)\n');
  }
  if (!opts.quiet && plan.browserHintCommand) {
    process.stdout.write(`\n⚠ [browser-suite] Changes touch ink/canvas/web-serving (${plan.browserMatchedFiles.join(', ')}).\n  Run browser verification via: ${plan.browserHintCommand} (or pass --with-browser)\n`);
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
