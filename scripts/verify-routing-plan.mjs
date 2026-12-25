/**
 * 增量验证拓扑分流与四象限 Git 变更集发现 (`scripts/verify-routing-plan.mjs`)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUILD_TARGETS, L0_TYPE_INPUT_GLOBS } from './fast-build.mjs';

export const DEFAULT_BROWSER_OWNED_E2E_FILES = [
  'tests/e2e/production-web-serving.test.mjs',
  'tests/e2e/browser-ink-canvas.test.mjs',
  'tests/e2e/browser-responsive-visual-regression.test.mjs',
];

const FALLBACK_ROOT_EXTERNAL_GLOBS = [
  'samples/**',
  'dsl-kit/**',
  'docs/dsl/**',
  'packages/*/src/**/*.sql',
  'scripts/migrate-*.mjs',
  'tests/harness/**',
  'apps/server/src/db/**',
];
const FALLBACK_WEB_EXTERNAL_GLOBS = [
  'samples/**',
  'apps/web/index.html',
  'apps/web/public/**',
  'apps/web/src/styles/**',
];
const PURE_DOC_FILES = new Set(['AGENTS.md', 'README.md', '运维控制台使用说明.md']);
const ROOT_INFRA_FILES = new Set(['package.json', 'package-lock.json', 'tsconfig.base.json']);
const KERNEL_INK_E2E_INPUTS = [
  'apps/web/src/App.tsx',
  'packages/{kits/ink-kit,ownclass-plugins,kernel-core}/{package.json,tsconfig.json,src/index.ts}',
  'packages/ownclass-plugins/src/{drivers/ink-artifact-driver,ink-png}.ts',
  'packages/kernel-core/src/jcs.ts',
];

export const BROWSER_IMPACT_GLOBS = [
  'apps/web/src/features/ink/**',
  'packages/kits/ink-kit/**',
  'apps/server/src/{start,production-web}.ts',
  'tests/e2e/browser-ink-canvas.test.mjs',
  'tests/e2e/browser-responsive-visual-regression.test.mjs',
  'tests/e2e/production-web-serving.test.mjs',
  'scripts/ink-browser-daemon.py',
  'scripts/run-browser-suite.mjs',
];

export const GATE_TEST_GLOB = 'tests/gates/**/*.test.mjs';
export const UNIT_TEST_GLOBS = [
  'apps/server/test/*.test.mjs',
  'packages/**/tests/*.test.mjs',
  'specs/tests/*.test.mjs',
  'tests/{auth,dst,recovery,redteam,shadow,tck,release}/*.test.mjs',
  'tests/tck/*.tck.mjs',
  'tests/ownclass-v22/**/*.test.mjs',
  'tests/benchmark-baseline.test.mjs',
  'examples/**/*.test.mjs',
];
const MANAGED_MJS_TEST_GLOBS = [...UNIT_TEST_GLOBS, GATE_TEST_GLOB, 'tests/e2e/*.test.mjs'];
const V22_PACKAGE_GLOBS = ['packages/ownclass-l[0-4]/**', 'packages/authority-store/v22/**'];
const V22_MIGRATOR_GLOBS = ['scripts/migrate-v3-to-v2_2.mjs', 'scripts/v22-migrator-*.mjs'];
const V22_ERASURE_AUDIT = 'scripts/audit-v22-erasure.mjs';
const V22_SHARED_GLOBS = [
  'packages/{contract,grading}/src/**/*.ts',
  'packages/md-dsl/src/index.ts',
  'packages/md-dsl/src/{v2,lint,spec}/**/*.ts',
  'packages/{contract,grading,md-dsl}/{package,tsconfig}.json',
];
const FAST_BUILD = 'scripts/fast-build.mjs';
const FAST_TYPECHECK = 'scripts/fast-typecheck.mjs';
const TYPECHECK_SCRIPTS = [FAST_BUILD, FAST_TYPECHECK];
const TEST_ROUTING_INPUTS = ['apps/web/vitest.config.ts', FAST_BUILD];
const NODE_TEST_REPORTER = 'scripts/node-test-reporter.mjs';
const SQLITE_RUNTIME_GLOB = 'packages/better-sqlite3/{lib/index.js,package.json}';
const V22_STORAGE_GATE = 'tests/gates/p02-v22-storage.test.mjs';
const TARGETED_GATE_ROUTES = [
  {
    inputs: ['apps/server/v22/**', ...V22_PACKAGE_GLOBS, 'packages/better-sqlite3/**', ...V22_SHARED_GLOBS],
    gates: [
      'tests/gates/erasure-ledger-parity.test.mjs',
      V22_STORAGE_GATE,
      'tests/gates/sqlite-workspace-smoke.test.mjs',
    ],
  },
  {
    inputs: [
      ...V22_SHARED_GLOBS, SQLITE_RUNTIME_GLOB,
      'packages/ownclass-l0/{package.json,registry.js,contracts-ledger.ts,contracts-components.ts}',
      'packages/ownclass-l1/{assets,zip}.mjs', 'packages/ownclass-l2/{kernel,event-contracts}.mjs',
      'packages/ownclass-l3/{flow,rollup,run}.mjs', 'packages/ownclass-l4/{classifier,projections}.mjs',
      'specs/verify-models.mjs',
    ],
    gates: ['tests/gates/p03-mutant-behavior.test.mjs'],
  },
  {
    inputs: [
      SQLITE_RUNTIME_GLOB, 'packages/kernel-core/src/*.ts', 'packages/{kernel-core,kernel-runtime}/{package,tsconfig}.json',
      'packages/kernel-runtime/src/{guard,kernel-engine,kernel-lifecycle-ops,kernel-state-tables,v2a-subsystems,write-lock}.ts',
    ],
    gates: ['tests/gates/p03-mutant-legacy.test.mjs'],
  },
  { inputs: [SQLITE_RUNTIME_GLOB], gates: ['tests/gates/p02-v22-guard.test.mjs'] },
  { inputs: TEST_ROUTING_INPUTS, gates: ['tests/gates/p02-test-routing.test.mjs'] },
  { inputs: [FAST_BUILD, 'specs/statechart/live-ts-loader.mjs'], gates: ['tests/gates/p02-consumer-routing.test.mjs'] },
  { inputs: [...TYPECHECK_SCRIPTS, ...L0_TYPE_INPUT_GLOBS], gates: ['tests/gates/p02-l0-build-inputs.test.mjs'] },
  {
    inputs: [...TEST_ROUTING_INPUTS, FAST_TYPECHECK, ...V22_MIGRATOR_GLOBS],
    gates: ['tests/gates/test-harness-hygiene.test.mjs'],
  },
];
export const PACKAGE_VITEST_GLOBS = ['packages/{contract,md-dsl,grading}/src/**', ...V22_PACKAGE_GLOBS]
  .map((dir) => dir + '/*.{test,spec}.ts');
export const isPackageVitestFile = (file) => matchesAnyGlob(file, PACKAGE_VITEST_GLOBS);

const UNIT_IMPACT_GLOBS = [
  ...UNIT_TEST_GLOBS,
  'tests/{auth,dst,recovery,redteam,shadow,tck,release,ownclass-v22}/**',
  'tests/harness/**',
  'tests/gates/fixtures/p02-v22-project.mjs',
  'samples/qm/{valid-04-七选五,valid-05-固定项排序}.md',
  'samples/v2/{练习样例,讲义样例}.md',
  ...V22_MIGRATOR_GLOBS,
  V22_ERASURE_AUDIT,
  'scripts/v22-erasure-{policy.json,rules.mjs}',
  'scripts/check-purity.mjs',
  FAST_BUILD,
  'scripts/v22-guard.mjs',
  'scripts/v22-source-lexer.mjs',
  'tools/oc-guard/**',
  'ops/v22-*.mjs',
  'ops/cutover-8787.sh',
  'ops/{cli,healthcheck,hot-backup,zip-and-patch}.mjs',
  'scripts/run-unit-nobuild.mjs',
  NODE_TEST_REPORTER,
  'skills/verify-ownclass-statecharts/**',
];

export const STATECHART_IMPACT_GLOBS = [
  'apps/server/src/formal-ai-task-*.ts',
  'apps/server/src/ai-policy-service.ts',
  'apps/server/src/student-ai-*.ts',
  'packages/contract/src/student-ai.ts',
  'apps/server/v22/**',
  'packages/authority-store/**',
  'packages/ownclass-l2/**',
  'packages/ownclass-l3/**',
  'packages/ownclass-l4/**',
  'apps/web/src/lib/event-queue-core.ts',
  'apps/web/src/portals/subject-scope.ts',
  'apps/web/src/portals/clients/scoped-event-outbox-client.ts',
  'specs/statechart/**',
  'skills/verify-ownclass-statecharts/**',
];

const GATE_IMPACT_GLOBS = [
  'tests/gates/**',
  'tests/harness/**',
  '.github/workflows/**',
  'scripts/check-*.mjs',
  'scripts/v22-guard.mjs',
  'scripts/v22-source-lexer.mjs',
  V22_ERASURE_AUDIT,
  'scripts/v22-erasure-*',
  'scripts/mutant-*.mjs',
  'scripts/run-mutant-audit.mjs',
  'scripts/file-size-*.mjs',
  'scripts/run-fast-guard.mjs',
  'scripts/run-unit-nobuild.mjs',
  NODE_TEST_REPORTER,
  'scripts/run-vitest-all.mjs',
  'scripts/run-e2e-nobuild.mjs',
  'scripts/run-browser-suite.mjs',
  'scripts/run-verify-pipeline.mjs',
  'scripts/verify-routing-plan.mjs',
  'scripts/prepare-worktree.mjs',
  'tools/oc-guard/**',
  '.gitignore',
];

export const WEB_ALLOWED_PACKAGE_PREFIXES = [
  'packages/kernel-core',
  'packages/contract',
  'packages/grading',
  'packages/md-dsl',
  'packages/ownclass-web-sdk',
  'packages/workspace-shell',
  'packages/kits',
];

export const toPosix = (p) => p.replace(/\\/g, '/').replace(/^\.\//, '');
export const isWipTestPath = (f) => /(?:^|\/)(?:[^/]+\.)?wip\.(?:test|spec|tck)\.[cm]?[jt]sx?$/i.test(toPosix(f));

export function normalizeRepoRelPath(cwd, rawPath) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return '';
  const absCwd = path.resolve(cwd);
  const absTarget = path.resolve(absCwd, trimmed);
  const rel = toPosix(path.relative(absCwd, absTarget));
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
    throw new Error(`[verify-routing] 显式文件路径 "${rawPath}" 超出仓库根目录 "${absCwd}"`);
  }
  return rel;
}

export function deriveServerRuntimePrefixes(targets = BUILD_TARGETS) {
  const byId = new Map(targets.map((t) => [t.id, t]));
  const seen = new Set();
  const stack = ['server'];
  while (stack.length > 0) {
    const id = stack.pop();
    const node = byId.get(id);
    if (!node || seen.has(id)) continue;
    seen.add(id);
    for (const dep of node.deps ?? []) {
      if (!seen.has(dep)) stack.push(dep);
    }
  }
  return [
    ...new Set([
      'packages/better-sqlite3',
      ...[...seen].map((id) => path.posix.dirname(toPosix(byId.get(id).tsconfig))),
    ]),
  ].sort();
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

function tryGitText(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

function tryGitNullLines(cwd, args) {
  const raw = tryGitText(cwd, args);
  return raw === null ? null : raw.split('\0').map((s) => toPosix(s.trim())).filter(Boolean);
}

function tryRevParseCommit(cwd, rev) {
  return tryGitText(cwd, ['rev-parse', '--verify', `${rev}^{commit}`])?.trim() || null;
}

function trySymbolicBranch(cwd) {
  return tryGitText(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])?.trim() || '';
}

function tryMergeBase(cwd, a, b) {
  return tryGitText(cwd, ['merge-base', a, b])?.trim() || null;
}

function findMissingFiles(cwd, relFiles) {
  return relFiles.filter((f) => !fs.existsSync(path.join(cwd, f)));
}

/**
 * 四象限 Git 变更集发现：
 * 1. 分叉特性分支或多步提交工作树 (`mergeBase !== headSha`)：合并 `diff(mergeBase..HEAD)` 与脏工作区，`baseRef = mergeBase`。
 * 2. 主分支或零提交工作树存在未提交改动 (`worktreeSet.size > 0`)：仅取脏工作区，`baseRef = headSha`。
 * 3. 工作区干净且显式 `--base` 异于当前分支且 `mergeBase === headSha`：返回空变更集。
 * 4. 工作区干净且处于主分支或无参 `test:changed`：回退校验最近一次提交 `HEAD~1..HEAD`。
 */
export function collectChangedFiles(cwd, opts = {}) {
  if (Array.isArray(opts.files)) {
    const files = [...new Set(opts.files.map((f) => normalizeRepoRelPath(cwd, f)).filter(Boolean))].sort();
    return { files, deletedFiles: findMissingFiles(cwd, files), source: 'explicit', baseRef: opts.base || null };
  }

  // 把改名拆成删除和新增，旧路径的使用者也需要复验。
  const diffNames = (...args) => tryGitNullLines(cwd, ['diff', '--no-renames', '--name-only', '-z', ...args, '--']) ?? [];
  const headSha = tryRevParseCommit(cwd, 'HEAD');
  const tracked = headSha ? diffNames('HEAD') : [...diffNames(), ...diffNames('--cached')];
  const untracked = tryGitNullLines(cwd, ['ls-files', '-z', '--others', '--exclude-standard']) ?? [];
  const worktreeSet = new Set([...tracked, ...untracked]);

  const explicitBase = (opts.base || '').trim();
  if (opts.onlyWorktree && !explicitBase) {
    if (worktreeSet.size === 0) return { files: [], deletedFiles: [], source: 'worktree-clean', baseRef: null };
    const files = [...worktreeSet].sort();
    return { files, deletedFiles: findMissingFiles(cwd, files), source: 'worktree', baseRef: headSha };
  }

  const targetBase = explicitBase || 'v3';
  const currentBranch = trySymbolicBranch(cwd);
  const baseCommit = headSha ? tryRevParseCommit(cwd, targetBase) : null;
  const mergeBase = headSha && baseCommit ? tryMergeBase(cwd, headSha, targetBase) : null;

  if (mergeBase && headSha && mergeBase !== headSha) {
    const committed = diffNames(`${mergeBase}..HEAD`);
    const files = [...new Set([...committed, ...worktreeSet])].sort();
    const source = worktreeSet.size > 0 ? `merge-base:${targetBase}+worktree` : `merge-base:${targetBase}`;
    return { files, deletedFiles: findMissingFiles(cwd, files), source, baseRef: mergeBase };
  }

  if (worktreeSet.size > 0) {
    const files = [...worktreeSet].sort();
    return { files, deletedFiles: findMissingFiles(cwd, files), source: 'worktree', baseRef: headSha };
  }

  if (explicitBase && explicitBase !== currentBranch && mergeBase && mergeBase === headSha) {
    return { files: [], deletedFiles: [], source: 'worktree-clean', baseRef: mergeBase };
  }

  const parentSha = headSha ? tryRevParseCommit(cwd, 'HEAD~1') : null;
  if (headSha && parentSha) {
    const committed = diffNames(`${parentSha}..HEAD`);
    const files = [...new Set(committed)].sort();
    return { files, deletedFiles: findMissingFiles(cwd, files), source: 'HEAD~1..HEAD', baseRef: parentSha };
  }

  return { files: [], deletedFiles: [], source: 'clean', baseRef: null };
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
  const fallbackList = (browserOwned) =>
    fs.globSync('tests/e2e/*.test.mjs', { cwd }).map(toPosix).filter((f) => !browserOwned.includes(f)).sort();
  if (fs.existsSync(runnerPath)) {
    const mod = await import(pathToFileURL(runnerPath).href);
    const browserOwned = Array.isArray(mod.BROWSER_OWNED_E2E_FILES)
      ? mod.BROWSER_OWNED_E2E_FILES.map(toPosix)
      : DEFAULT_BROWSER_OWNED_E2E_FILES;
    const nonBrowser =
      typeof mod.discoverNonBrowserE2eFiles === 'function'
        ? mod.discoverNonBrowserE2eFiles(cwd).map(toPosix)
        : fallbackList(browserOwned);
    return { hasRunner: true, runnerPath, browserOwned, nonBrowser };
  }
  return {
    hasRunner: false,
    runnerPath,
    browserOwned: [...DEFAULT_BROWSER_OWNED_E2E_FILES],
    nonBrowser: fallbackList(DEFAULT_BROWSER_OWNED_E2E_FILES),
  };
}

export function planChangedVerification(changedFiles, opts = {}) {
  const normalized = changedFiles.map((f) => (opts.cwd ? normalizeRepoRelPath(opts.cwd, f) : toPosix(f)));
  const files = [...new Set(normalized.filter(Boolean))];
  const browserSet = new Set((opts.browserOwnedE2eFiles ?? DEFAULT_BROWSER_OWNED_E2E_FILES).map(toPosix));
  const rootExtGlobs = opts.rootExternalGlobs ?? FALLBACK_ROOT_EXTERNAL_GLOBS;
  const webExtGlobs = opts.webExternalGlobs ?? FALLBACK_WEB_EXTERNAL_GLOBS;
  const sliceMode = Boolean(opts.slice);
  const isE2eTestPath = (f) => /^tests\/e2e\/[^/]+\.test\.(?:mjs|ts)$/i.test(f);
  const isMjsTestPath = (f) => /\.(?:test|spec|tck)\.(?:mjs|cjs|js)$/i.test(f);
  const isAnyTestFile = (f) => /\.(?:test|spec|tck)\.[cm]?[jt]sx?$/i.test(f);
  const isManagedTsVitestFile = (f) =>
    /^apps\/web\/src\/.*\.(?:test|spec)\.(?:ts|tsx)$/.test(f) ||
    isPackageVitestFile(f);
  const isManagedMjsTestFile = (f) => matchesAnyGlob(f, MANAGED_MJS_TEST_GLOBS);
  const isPkgOrSpecTestFile = (f) => isAnyTestFile(f) || /^packages\/(?:kits\/[^/]+|[^/]+)\/tests\//.test(f);
  const isVitestCandidate = (f) =>
    !PURE_DOC_FILES.has(f) && !isE2eTestPath(f) && !isMjsTestPath(f) && /\.(?:[cm]?[jt]sx?|sql|md|json|css|html)$/i.test(f);

  const rootExternalHit = files.some((f) => matchesAnyGlob(f, rootExtGlobs));
  const webExternalHit = files.some((f) => matchesAnyGlob(f, webExtGlobs));
  const externalHit = rootExternalHit || webExternalHit;
  const runTypecheck = files.some(
    (f) =>
      !PURE_DOC_FILES.has(f) &&
      !isE2eTestPath(f) &&
      (/\.[cm]?tsx?$/i.test(f) ||
        /(?:^|\/)tsconfig[^/]*\.json$/i.test(f) ||
        /(?:^|\/)package\.json$/i.test(f) ||
        TYPECHECK_SCRIPTS.includes(f)),
  );
  const sharedVitestInfraHit = files.some(
    (f) => ROOT_INFRA_FILES.has(f) || f === 'scripts/run-vitest-all.mjs' || f.startsWith('tests/harness/workspace-vitest-aliases.'),
  );
  const dslDocOrKitHit = files.some((f) => f.startsWith('dsl-kit/') || f.startsWith('docs/dsl/'));
  const pkgVitestHit =
    rootExternalHit ||
    sharedVitestInfraHit ||
    dslDocOrKitHit ||
    files.some((f) => isVitestCandidate(f) && (/^packages\/(?:contract|grading|md-dsl)\//.test(f) || matchesAnyGlob(f, V22_PACKAGE_GLOBS)));
  const webVitestHit =
    webExternalHit ||
    sharedVitestInfraHit ||
    files.some(
      (f) =>
        isVitestCandidate(f) &&
        (f.startsWith('apps/web/') ||
          (!isPkgOrSpecTestFile(f) && WEB_ALLOWED_PACKAGE_PREFIXES.some((p) => f === p || f.startsWith(`${p}/`)))),
    );
  const vitestScope = pkgVitestHit && webVitestHit ? 'all' : pkgVitestHit ? 'packages' : webVitestHit ? 'web' : 'none';
  const runVitest = vitestScope !== 'none';

  const broadE2eHit = files.some(
    (f) =>
      (!isPkgOrSpecTestFile(f) && SERVER_RUNTIME_PREFIXES.some((p) => f.startsWith(`${p}/`))) ||
      f.startsWith('samples/') ||
      f.startsWith('tests/harness/') ||
      /^scripts\/migrate-[^/]+\.mjs$/.test(f) ||
      f === 'scripts/run-e2e-nobuild.mjs' ||
      f === NODE_TEST_REPORTER ||
      ROOT_INFRA_FILES.has(f),
  );
  const rawTargetedE2e = files.filter((f) => /^tests\/e2e\/[^/]+\.test\.mjs$/.test(f) && !browserSet.has(f));
  if (files.some((f) => f.startsWith('ops/'))) {
    rawTargetedE2e.push('tests/e2e/teacher-backup.test.mjs', 'tests/e2e/ops-hot-backup.test.mjs');
  }
  // 这项检查递归读取内核和门户路由源码，也会读到路径匹配的测试文件。
  if (files.some((f) =>
    /^apps\/web\/src\/(?:kernel\/.*|portals\/.*routes.*)\.tsx?$/.test(f) || matchesAnyGlob(f, KERNEL_INK_E2E_INPUTS))) {
    rawTargetedE2e.push('tests/e2e/kernel-ink-pad-and-frontend-decoupling.test.mjs');
  }
  const targetedE2eFiles = [...new Set(rawTargetedE2e)];
  const e2eMode = !sliceMode && broadE2eHit ? 'all' : targetedE2eFiles.length > 0 ? 'targeted' : 'none';
  const broadE2eDeferred = Boolean(sliceMode && broadE2eHit && e2eMode !== 'all');

  const kernelOrSpecsHit = files.some(
    (f) => f.startsWith('specs/') || (!isPkgOrSpecTestFile(f) &&
      (f.startsWith('packages/kernel-core/') || f.startsWith('packages/kernel-runtime/') ||
        f.startsWith('apps/server/v22/') || matchesAnyGlob(f, V22_PACKAGE_GLOBS))),
  );
  const statechartHit = files.some((f) => matchesAnyGlob(f, STATECHART_IMPACT_GLOBS));
  const unitPkgSourceHit = files.some(
    (f) =>
      !isPkgOrSpecTestFile(f) &&
      (SERVER_RUNTIME_PREFIXES.some((p) => f.startsWith(`${p}/`)) ||
        /^packages\/(?:ownclass-web-sdk|workspace-shell|kits\/[^/]+)\//.test(f) ||
        f.startsWith('examples/')),
  );
  const unitTestHit = kernelOrSpecsHit || unitPkgSourceHit || files.some((f) => matchesAnyGlob(f, UNIT_IMPACT_GLOBS));

  const deletedSet = new Set((opts.deletedFiles ?? []).map((f) => (opts.cwd ? normalizeRepoRelPath(opts.cwd, f) : toPosix(f))));
  const testDeleted = files.some(
    (f) => isAnyTestFile(f) && (deletedSet.has(f) || (opts.cwd ? !fs.existsSync(path.join(opts.cwd, f)) : false)),
  );
  const wipTestPresent = files.some(
    (f) => isWipTestPath(f) && !deletedSet.has(f) && (opts.cwd ? fs.existsSync(path.join(opts.cwd, f)) : true),
  );
  const unmanagedTestHit = files.some((f) => isAnyTestFile(f) && !isManagedTsVitestFile(f) && !isManagedMjsTestFile(f));
  const gatesHit =
    testDeleted ||
    wipTestPresent ||
    unmanagedTestHit ||
    files.some((f) => ROOT_INFRA_FILES.has(f) || matchesAnyGlob(f, GATE_IMPACT_GLOBS));
  const targetedGates = new Set();
  if (!gatesHit) {
    if (files.includes('tests/ownclass-v22/fixtures/p05-contracts.mjs')) targetedGates.add(V22_STORAGE_GATE);
    const sources = files.filter((f) =>
      !isPkgOrSpecTestFile(f) && /\.(?:[cm]?[jt]sx?|sql|json)$/i.test(f) &&
      !/\/(?:__tests__|tests?|fixtures?|dist)\//.test(f));
    for (const { inputs, gates } of TARGETED_GATE_ROUTES) {
      if (sources.some((file) => matchesAnyGlob(file, inputs))) {
        for (const gate of gates) targetedGates.add(gate);
      }
    }
  }

  const browserMatchedFiles = files.filter((f) => matchesAnyGlob(f, BROWSER_IMPACT_GLOBS));
  const browserAffected = browserMatchedFiles.length > 0;
  const isExplicit = opts.source === 'explicit';

  return {
    files,
    slice: sliceMode,
    broadE2eDeferred,
    runFastGuard: true,
    runFastBuild: true,
    runTypecheck,
    runTestGates: gatesHit || targetedGates.size > 0,
    gateFiles: targetedGates.size ? [...targetedGates].sort() : undefined,
    runModels: kernelOrSpecsHit,
    runStatechart: statechartHit,
    runUnit: unitTestHit,
    runVitest,
    vitestScope,
    externalHit,
    vitestFilesArg: isExplicit && files.length > 0 ? `--files=${files.join(',')}` : '',
    vitestChangedArg: isExplicit ? '' : opts.baseRef ? `--changed=${opts.baseRef}` : '--changed',
    e2eMode,
    e2eFiles: e2eMode === 'targeted' ? targetedE2eFiles : [],
    browserAffected,
    browserMatchedFiles,
    runBrowser: Boolean(opts.withBrowser && browserAffected),
    browserHintCommand: browserAffected && !opts.withBrowser ? 'npm run test:browser' : null,
  };
}
