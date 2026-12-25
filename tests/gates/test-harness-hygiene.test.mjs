import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BUILD_TARGETS, runFastBuild } from '../../scripts/fast-build.mjs';
import {
  cleanupWorktree,
  parseWorktreeArgs,
  prepareWarmWorktree,
  resolveWorktreeLockPath,
  seedWarmBuildArtifacts,
  withWorktreeOpLock,
} from '../../scripts/prepare-worktree.mjs';
import {
  TYPECHECK_TARGETS,
  UNBUILT_TYPECHECK_TARGET_IDS,
  runFastTypecheck,
  selectActiveTypecheckTargets,
  tryResolveTsgoBinary,
} from '../../scripts/fast-typecheck.mjs';
import { BROWSER_OWNED_E2E_FILES, discoverNonBrowserE2eFiles } from '../../scripts/run-e2e-nobuild.mjs';
import { discoverUnitFiles } from '../../scripts/run-unit-nobuild.mjs';
import {
  BROWSER_IMPACT_GLOBS,
  DEFAULT_BROWSER_OWNED_E2E_FILES,
  SERVER_RUNTIME_PREFIXES,
  STATECHART_IMPACT_GLOBS,
  buildChangedDagNodes,
  buildFullDagNodes,
  collectChangedFiles,
  computeCpuBudget,
  deriveServerRuntimePrefixes,
  executeDag,
  loadExternalTestInputGlobs,
  parsePipelineArgs,
  planChangedVerification,
} from '../../scripts/run-verify-pipeline.mjs';
import { isWipTestPath } from '../../scripts/verify-routing-plan.mjs';
import { buildSuites, classifyPackageTestFiles, resolveExplicitFiles, runVitestAll } from '../../scripts/run-vitest-all.mjs';
import {
  HARNESS_CACHE_ROOT,
  SERVER_RUNTIME_DEP_DIRS,
  ensureBlankV3Template,
  pruneHarnessCacheEntries,
  resolveBlankV3TemplateCacheKey,
} from '../harness/in-process-v3-server.mjs';
import {
  MIGRATION_CACHE_DEP_DIRS,
  V22_MIGRATION_DEP_DIRS,
  prepareMigratedWorkspaceInProcess,
  resolveGoldenMigrationCacheDir,
  seedWave2LegacySource,
} from '../harness/legacy-migration-fixture.mjs';
import { resolveWorkspaceVitestAliases } from '../harness/workspace-vitest-aliases.mjs';
import { diskTests, gateTests, testPoolIssues } from './fixtures/p02-test-inventory.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const SCRYPT_ALLOWLIST = new Set([
  'tests/e2e/v2-password-compat.test.mjs',
  'tests/e2e/teacher-backup.test.mjs',
  'tests/e2e/wave2-migration.test.mjs',
  'tests/e2e/wave3-migration.test.mjs',
]);
const MIGRATE_CLI_ALLOWLIST = new Set([
  'tests/e2e/wave2-migration.test.mjs',
  'tests/e2e/wave3-migration.test.mjs',
]);

const toPosix = (p) => p.replace(/\\/g, '/').replace(/^\.\//, '');

function stripCommentsPreserveOffsets(src) {
  return src.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g,
    (m, str) => (str !== undefined ? str : m.replace(/[^\n]/g, ' ')),
  );
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(text, lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, hi);
  return { line: lineIdx + 1, col: Array.from(text.slice(lineStarts[lineIdx], offset)).length + 1 };
}

export function scanResidualWipTestFiles(rootDir) {
  const found = fs
    .globSync('**/*.wip.{test,spec,tck}.{ts,tsx,js,jsx,mjs,cjs,mts,cts}', {
      cwd: rootDir,
      exclude: (name) => name === '.git' || name === 'node_modules' || name === 'dist' || name === '.vitest',
    })
    .map(toPosix)
    .sort();
  return found.map(
    (relPath) =>
      `${relPath}:1:1 [RESIDUAL_WIP_TEST] 检测到残留探路测试脚手架 ${relPath}。 Fix: 将有效外部契约并入正式测试套件后删除 *.wip.test.* 文件。`,
  );
}

export function scanE2eHarnessViolations(rootDir) {
  const e2eDir = path.join(rootDir, 'tests', 'e2e');
  if (!fs.existsSync(e2eDir)) return [];
  const files = fs.globSync('tests/e2e/*.test.mjs', { cwd: rootDir }).map(toPosix).sort();
  const violations = [];

  for (const relPath of files) {
    const raw = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
    const clean = stripCommentsPreserveOffsets(raw);
    const lineStarts = buildLineStarts(raw);

    if (!SCRYPT_ALLOWLIST.has(relPath)) {
      for (const m of clean.matchAll(/\bscryptSync\s*\(/g)) {
        const { line, col } = offsetToLineCol(raw, lineStarts, m.index ?? 0);
        violations.push(`${relPath}:${line}:${col} [HARNESS_REUSE] Direct scryptSync() in ${relPath} duplicates heavy KDF work in business E2E. Fix: Reuse tests/harness/legacy-migration-fixture.mjs`);
      }
    }
    if (!MIGRATE_CLI_ALLOWLIST.has(relPath)) {
      for (const m of clean.matchAll(/(?:['"`])(?:[^'"`\n]*\/)?scripts\/migrate-v2-to-v3\.mjs(?:['"`])/g)) {
        const { line, col } = offsetToLineCol(raw, lineStarts, (m.index ?? 0) + 1);
        violations.push(`${relPath}:${line}:${col} [HARNESS_REUSE] Bare scripts/migrate-v2-to-v3.mjs subprocess in ${relPath} outside migration CLI allowlist. Fix: Reuse tests/harness/legacy-migration-fixture.mjs`);
      }
    }
  }
  return violations;
}

test('Check 1: Retired LOCKED_MANIFEST.sha256 byte-lock stays absent while behavioral gates remain wired in gate:all', () => {
  for (const retiredRel of [
    'LOCKED_MANIFEST.sha256',
    'scripts/check-locked-manifest.mjs',
    'docs/ccr/CCR-001-denominator-and-grace-period.md',
    'docs/ccr/CCR-002-blind-rollup-and-sqlite.md',
  ]) {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, retiredRel)),
      false,
      `Retired byte-lock artifact must stay removed: ${retiredRel}`,
    );
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal('gate:lock' in (pkg.scripts ?? {}), false);
  assert.equal('gate:lock:update' in (pkg.scripts ?? {}), false);
  for (const requiredGate of ['npm run gate:purity', 'npm run gate:deps', 'npm run lint:file-size', 'npm run typecheck']) {
    assert.ok(String(pkg.scripts?.['gate:all'] ?? '').includes(requiredGate), `gate:all must include ${requiredGate}`);
  }
  const sizeBaseline = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts/file-size-baseline.json'), 'utf8'));
  assert.deepEqual(sizeBaseline, {}, 'scripts/file-size-baseline.json must hold zero >1000-line exemptions');
});

test('Check 2: .gitignore excludes node_modules/, dist/, .vitest/, and __pycache__/ caches from Git status', () => {
  const entries = new Set(
    fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')),
  );
  for (const req of ['node_modules/', 'dist/', '.vitest/', '__pycache__/']) {
    assert.ok(entries.has(req), `.gitignore must include "${req}"`);
  }
});

test('Check 3 网页、包、门禁及 Node 测试覆盖磁盘全集，每个文件仅分入一个池', async (t) => {
  const webDir = path.join(REPO_ROOT, 'apps', 'web');
  const allWebTests = fs
    .globSync('src/**/*.{test,spec}.{ts,tsx}', {
      cwd: webDir,
      exclude: (name) => name === 'node_modules' || name === 'dist' || name === '.vitest',
    })
    .map(toPosix)
    .sort();
  assert.ok(allWebTests.length > 0, '网页测试目录为空');

  const vitestMod = await import(pathToFileURL(path.join(webDir, 'vitest.config.ts')).href);
  const { classifyWebTestFiles, default: loaded } = vitestMod;
  const classified = classifyWebTestFiles(webDir);
  const projects = loaded?.test?.projects ?? loaded?.projects;
  assert.ok(Array.isArray(projects) && projects.length === 3, 'apps/web/vitest.config.ts must expose 3 projects');
  assert.deepEqual(
    projects.map((p) => (p.test ?? p).name),
    ['web-node', 'web-jsdom-shared', 'web-jsdom-isolated'],
  );

  const projectSets = projects.map((proj) => new Set(((proj.test ?? proj).include ?? []).map(toPosix)));
  assert.deepEqual([...projectSets[0]].sort(), [...classified.nodeTestFiles].sort());
  assert.deepEqual([...projectSets[1]].sort(), [...classified.jsdomSharedFiles].sort());
  assert.deepEqual([...projectSets[2]].sort(), [...classified.jsdomIsolatedFiles].sort());
  const webUnion = new Set(projectSets.flatMap((s) => [...s]));
  assert.equal(projectSets[0].size + projectSets[1].size + projectSets[2].size, webUnion.size, 'apps/web pools must be pairwise disjoint');
  assert.deepEqual([...webUnion].sort(), allWebTests, '网页测试分池未覆盖全部文件');

  const allPkgTests = fs
    .globSync('packages/**/*.{test,spec}.{ts,tsx}', {
      cwd: REPO_ROOT,
      exclude: (name) => name === 'node_modules' || name === 'dist',
    })
    .map(toPosix)
    .sort();
  assert.ok(allPkgTests.length > 0, '包测试目录为空');
  const pkgClassified = classifyPackageTestFiles(REPO_ROOT);
  const pkgShared = new Set(pkgClassified.sharedFiles.map(toPosix));
  const pkgIsolated = new Set(pkgClassified.isolatedFiles.map(toPosix));
  const pkgUnion = new Set([...pkgShared, ...pkgIsolated]);
  assert.equal(pkgShared.size + pkgIsolated.size, pkgUnion.size, 'packages pools must be disjoint');
  assert.deepEqual([...pkgUnion].sort(), allPkgTests, 'packages pools must cover 100% of package test files');

  // 显式阻断全仓任何残留 *.wip.{test,spec,tck}.*（含定额守恒等量替换与 .wip.test.mjs）
  assert.deepEqual(scanResidualWipTestFiles(REPO_ROOT), []);

  // 先保留每个执行入口的完整列表，再判定漏分和重分。
  const allFiles = diskTests(REPO_ROOT);
  const gates = gateTests(REPO_ROOT);
  assert.ok(gates.length > 0, '门禁测试目录为空');
  assert.deepEqual(gates, allFiles.filter((file) => file.startsWith('tests/gates/')));
  const unitMjsFiles = discoverUnitFiles(REPO_ROOT, false).map(toPosix);
  const serverContractMjs = unitMjsFiles.filter((rel) => rel.startsWith('apps/server/test/'));
  assert.ok(serverContractMjs.length > 0, '服务端契约测试目录为空');
  assert.deepEqual(serverContractMjs, allFiles.filter((file) => file.startsWith('apps/server/test/')));
  assert.deepEqual(testPoolIssues(allFiles, {
    unit: unitMjsFiles,
    gates,
    browser: BROWSER_OWNED_E2E_FILES,
    e2e: discoverNonBrowserE2eFiles(REPO_ROOT),
    ...Object.fromEntries(projects.map(({ test: { name, include } }) => [name, include.map((f) => 'apps/web/' + toPosix(f))])),
    packageShared: pkgClassified.sharedFiles,
    packageIsolated: pkgClassified.isolatedFiles,
  }), []);

  const tmpWeb = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-web-3pool-'));
  t.after(() => fs.rmSync(tmpWeb, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpWeb, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpWeb, 'src/pure.test.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(tmpWeb, 'src/dom.test.ts'), '// @vitest-environment jsdom\nexport const b = 2;\n');
  fs.writeFileSync(path.join(tmpWeb, 'src/view.test.tsx'), 'export const c = 3;\n');
  fs.writeFileSync(path.join(tmpWeb, 'src/mocked.test.tsx'), "import { vi } from 'vitest';\nvi.mock('./x');\n");
  const sample = classifyWebTestFiles(tmpWeb);
  assert.deepEqual(sample.nodeTestFiles, ['src/pure.test.ts']);
  assert.deepEqual(sample.jsdomSharedFiles, ['src/dom.test.ts', 'src/view.test.tsx']);
  assert.deepEqual(sample.jsdomIsolatedFiles, ['src/mocked.test.tsx']);

  const tmpWipRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-wip-gate-'));
  t.after(() => fs.rmSync(tmpWipRepo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpWipRepo, 'apps/web/src'), { recursive: true });
  fs.mkdirSync(path.join(tmpWipRepo, 'tests/unit'), { recursive: true });
  fs.writeFileSync(path.join(tmpWipRepo, 'apps/web/src/swap.wip.test.ts'), 'export const s = 1;\n');
  fs.writeFileSync(path.join(tmpWipRepo, 'tests/unit/probe.wip.test.mjs'), 'export const p = 2;\n');
  const wipViolations = scanResidualWipTestFiles(tmpWipRepo);
  assert.equal(wipViolations.length, 2);
  assert.match(wipViolations[0], /^apps\/web\/src\/swap\.wip\.test\.ts:1:1 \[RESIDUAL_WIP_TEST\]/);
  assert.match(wipViolations[1], /^tests\/unit\/probe\.wip\.test\.mjs:1:1 \[RESIDUAL_WIP_TEST\]/);
});

test('Check 4 禁止混入 TS 端到端测试，浏览器和服务端的清单互斥且覆盖全集', () => {
  const rogueTsE2e = fs.globSync('tests/e2e/*.test.ts', { cwd: REPO_ROOT }).map(toPosix).sort();
  assert.equal(
    rogueTsE2e.length,
    0,
    `Found ${rogueTsE2e.length} forbidden .test.ts file(s) in tests/e2e (${rogueTsE2e.join(', ')}). Fix: Use .test.mjs with node:test and tests/harness/in-process-v3-server.mjs`,
  );

  const allE2e = fs.globSync('tests/e2e/*.test.mjs', { cwd: REPO_ROOT }).map(toPosix).sort();
  assert.ok(allE2e.length > 0, '端到端测试目录为空');
  const browserSet = new Set(BROWSER_OWNED_E2E_FILES.map(toPosix));
  const nonBrowserSet = new Set(discoverNonBrowserE2eFiles(REPO_ROOT).map(toPosix));
  assert.ok(browserSet.size > 0, '浏览器测试目录为空');
  assert.deepEqual([...browserSet].sort(), DEFAULT_BROWSER_OWNED_E2E_FILES.toSorted());
  assert.equal(nonBrowserSet.size, allE2e.length - browserSet.size);
  assert.deepEqual([...browserSet].filter((f) => nonBrowserSet.has(f)), []);
  assert.equal(browserSet.size + nonBrowserSet.size, allE2e.length);
  assert.deepEqual([...browserSet, ...nonBrowserSet].sort(), allE2e);
});

test('Check 5 检查全部端到端测试，阻止裸用 scryptSync 和直接拉起迁移子进程', (t) => {
  assert.deepEqual(scanE2eHarnessViolations(REPO_ROOT), []);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-harness-hygiene-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpRoot, 'tests/harness'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'tests/e2e'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'tests/harness/legacy-migration-fixture.mjs'), 'export const ok = true;\n');
  fs.writeFileSync(path.join(tmpRoot, 'tests/e2e/wave3-migration.test.mjs'), "scryptSync('pw', 'salt', 64); spawnSync(process.execPath, ['scripts/migrate-v2-to-v3.mjs']);\n");
  fs.writeFileSync(
    path.join(tmpRoot, 'tests/e2e/rogue-business-flow.test.mjs'),
    [
      "// Comment scryptSync('x') and 'scripts/migrate-v2-to-v3.mjs' must be ignored",
      "const derived = scryptSync('secret', 'salt', 64);",
      "const mig = spawnSync(process.execPath, ['scripts/migrate-v2-to-v3.mjs', '--source', 'a', '--target', 'b']);",
    ].join('\n'),
  );
  const violations = scanE2eHarnessViolations(tmpRoot);
  assert.equal(violations.length, 2);
  assert.match(violations[0], /^tests\/e2e\/rogue-business-flow\.test\.mjs:2:17 \[HARNESS_REUSE\].*Fix: Reuse tests\/harness\/legacy-migration-fixture\.mjs$/);
  assert.match(violations[1], /^tests\/e2e\/rogue-business-flow\.test\.mjs:3:43 \[HARNESS_REUSE\].*Fix: Reuse tests\/harness\/legacy-migration-fixture\.mjs$/);
});

test('Check 6: workspace RegExp aliases run real cross-package vitest related (1 of 2 probe files), and 4-quadrant + statechart topology routing covers all edges', async (t) => {
  const webAliases = resolveWorkspaceVitestAliases(REPO_ROOT, { includeWebPackages: true });
  assert.ok(webAliases.every((a) => a.find instanceof RegExp && a.find.source.startsWith('^') && a.find.source.endsWith('$')));
  const coreMatch = webAliases.find((a) => a.find.test('@ownclass/workspace-shell/core'));
  const shellMatch = webAliases.find((a) => a.find.test('@ownclass/workspace-shell'));
  assert.ok(coreMatch?.replacement.endsWith('packages/workspace-shell/src/core/index.ts'));
  assert.ok(shellMatch?.replacement.endsWith('packages/workspace-shell/src/index.ts'));
  for (const forbidden of ['better-sqlite3', '@learning-kernel/runtime', '@ownclass/plugins', '@ownclass/authority-store', '@ownclass/annotation-store', '@ownclass/cognitive-core']) {
    assert.equal(webAliases.some((a) => a.find.test(forbidden)), false, `${forbidden} must never be aliased into Vitest`);
  }

  // 在独立临时缓存目录中实跑无副作用 `vitest related`：验证跨包源码别名命中关联用例并过滤无关用例
  const probeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-vitest-related-'));
  t.after(() => fs.rmSync(probeTmp, { recursive: true, force: true }));
  const probeCfgPath = path.join(probeTmp, 'vitest.probe.config.mjs');
  const aliasModHref = pathToFileURL(path.join(REPO_ROOT, 'tests/harness/workspace-vitest-aliases.mjs')).href;
  const reactPluginHref = pathToFileURL(path.join(REPO_ROOT, 'node_modules/@vitejs/plugin-react/dist/index.js')).href;
  const webRootPosix = path.join(REPO_ROOT, 'apps/web').replaceAll('\\', '/');
  const repoRootPosix = REPO_ROOT.replaceAll('\\', '/');
  const probeCachePosix = path.join(probeTmp, 'cache').replaceAll('\\', '/');
  fs.writeFileSync(
    probeCfgPath,
    [
      `import react from ${JSON.stringify(reactPluginHref)};`,
      `import { resolveWorkspaceVitestAliases } from ${JSON.stringify(aliasModHref)};`,
      'export default {',
      `  root: ${JSON.stringify(webRootPosix)},`,
      `  cacheDir: ${JSON.stringify(probeCachePosix)},`,
      '  plugins: [react()],',
      '  resolve: {',
      '    alias: [',
      `      { find: '@', replacement: ${JSON.stringify(`${webRootPosix}/src`)} },`,
      `      { find: '@samples', replacement: ${JSON.stringify(`${repoRootPosix}/samples`)} },`,
      `      ...resolveWorkspaceVitestAliases(${JSON.stringify(repoRootPosix)}, { includeWebPackages: true }),`,
      '    ],',
      '  },',
      '  test: {',
      "    environment: 'jsdom',",
      "    pool: 'threads',",
      '    isolate: false,',
      "    setupFiles: ['./src/test/setup.ts'],",
      "    include: ['src/kernel/KernelGroupMaterial.test.tsx', 'src/lib/time.test.ts'],",
      '  },',
      '};',
    ].join('\n') + '\n',
  );
  const vitestCli = path.join(REPO_ROOT, 'node_modules/vitest/vitest.mjs');
  const crossPkgAbs = path.join(REPO_ROOT, 'packages/workspace-shell/src/core/activation-controller.ts');
  const probeOut = execFileSync(
    process.execPath,
    [vitestCli, 'related', '--run', '--maxWorkers=1', `--config=${probeCfgPath}`, crossPkgAbs],
    {
      cwd: path.join(REPO_ROOT, 'apps/web'),
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  assert.match(probeOut, /Test Files\s+1 passed\s*\(1\)/, `Expected exactly 1 related test file to run, got:\n${probeOut}`);
  const testCountMatch = probeOut.match(/Tests\s+(\d+)\s+passed/);
  assert.ok(testCountMatch && Number(testCountMatch[1]) > 0, `Expected >0 related tests to pass, got:\n${probeOut}`);

  // 显式绝对路径归一化（防误判为 deletedFiles 而漏跑 test:vitest）与已删除文件跳过核验
  const delInfo = resolveExplicitFiles(REPO_ROOT, ['apps/web/src/nonexistent-deleted.test.ts']);
  assert.equal(delInfo?.allDeleted, true);
  const absWebTest = path.join(REPO_ROOT, 'apps/web/src/lib/time.test.ts');
  const absExplicit = collectChangedFiles(REPO_ROOT, { files: [absWebTest] });
  assert.deepEqual(absExplicit.files, ['apps/web/src/lib/time.test.ts']);
  assert.deepEqual(absExplicit.deletedFiles, []);
  const pAbsExplicit = planChangedVerification(absExplicit.files, {
    cwd: REPO_ROOT,
    source: absExplicit.source,
    deletedFiles: absExplicit.deletedFiles,
  });
  assert.equal(pAbsExplicit.runVitest && pAbsExplicit.vitestScope === 'web', true);
  assert.equal(pAbsExplicit.vitestFilesArg, '--files=apps/web/src/lib/time.test.ts');

  // buildSuites 正反例：纯测试文件显式直跑走 vitest run 且跳过无关池；含业务源码保持 vitest related；孤儿测试文件触发防假绿拦截
  const directWebSuites = buildSuites({
    cwd: REPO_ROOT,
    scope: 'all',
    maxWorkers: 1,
    changed: false,
    bail: 0,
    files: ['apps/web/src/lib/time.test.ts'],
  });
  assert.deepEqual(directWebSuites.map((s) => s.name), ['web']);
  assert.equal(directWebSuites[0].cwd, path.join(REPO_ROOT, 'apps', 'web'));
  assert.ok(directWebSuites[0].args.includes('run') && !directWebSuites[0].args.includes('related'));
  assert.equal(directWebSuites[0].args.includes('--passWithNoTests'), false);
  assert.equal(directWebSuites[0].args.at(-1), 'src/lib/time.test.ts');

  const directPkgSuites = buildSuites({
    cwd: REPO_ROOT,
    scope: 'all',
    maxWorkers: 1,
    changed: false,
    bail: 0,
    files: ['packages/grading/src/normalize.test.ts'],
  });
  assert.deepEqual(directPkgSuites.map((s) => s.name), ['packages']);
  assert.equal(directPkgSuites[0].cwd, REPO_ROOT);
  assert.ok(directPkgSuites[0].args.includes('run') && !directPkgSuites[0].args.includes('related'));
  assert.equal(directPkgSuites[0].args.at(-1), 'packages/grading/src/normalize.test.ts');

  const relatedSrcSuites = buildSuites({
    cwd: REPO_ROOT,
    scope: 'all',
    maxWorkers: 1,
    changed: false,
    bail: 0,
    files: ['apps/web/src/kernel/KernelRunPage.tsx'],
  });
  assert.deepEqual(relatedSrcSuites.map((s) => s.name), ['web']);
  assert.ok(relatedSrcSuites[0].args.includes('related') && !relatedSrcSuites[0].args.includes('run'));
  assert.ok(relatedSrcSuites[0].args.includes('--passWithNoTests'));
  assert.equal(relatedSrcSuites[0].args.at(-1), path.join(REPO_ROOT, 'apps/web/src/kernel/KernelRunPage.tsx'));

  const mixedSuites = buildSuites({
    cwd: REPO_ROOT,
    scope: 'all',
    maxWorkers: 1,
    changed: false,
    bail: 0,
    files: ['apps/web/src/lib/time.test.ts', 'apps/web/src/kernel/KernelRunPage.tsx'],
  });
  assert.deepEqual(mixedSuites.map((s) => s.name), ['web']);
  assert.ok(mixedSuites[0].args.includes('related') && !mixedSuites[0].args.includes('run'));

  const orphanAbs = path.join(REPO_ROOT, 'packages/ownclass-web-sdk/src/rogue-unmanaged.test.ts');
  const orphanExplicit = {
    allDeleted: false,
    existing: [{ rel: 'packages/ownclass-web-sdk/src/rogue-unmanaged.test.ts', abs: orphanAbs }],
    absFiles: [orphanAbs],
    hasExistingVitestTestFile: true,
  };
  assert.deepEqual(
    buildSuites({ cwd: REPO_ROOT, scope: 'all', maxWorkers: 1, changed: false, bail: 0, files: [orphanAbs] }, orphanExplicit),
    [],
  );
  const orphanFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-orphan-vitest-'));
  t.after(() => fs.rmSync(orphanFixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(orphanFixture, 'node_modules/vitest'), { recursive: true });
  fs.writeFileSync(path.join(orphanFixture, 'node_modules/vitest/vitest.mjs'), '// stub\n');
  fs.mkdirSync(path.join(orphanFixture, 'packages/ownclass-web-sdk/src'), { recursive: true });
  fs.writeFileSync(path.join(orphanFixture, 'packages/ownclass-web-sdk/src/rogue.test.ts'), 'export const r = 1;\n');
  const orphanRes = await runVitestAll({
    cwd: orphanFixture,
    scope: 'all',
    maxWorkers: 1,
    files: ['packages/ownclass-web-sdk/src/rogue.test.ts'],
  });
  assert.equal(orphanRes.ok, false, 'Unmanaged orphan .test.ts with 0 matched suites must fail false-green check');
  assert.equal(orphanRes.totalFiles, 0);

  // 四象限 collectChangedFiles 验证（临时独立 Git 仓）
  const gitTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-4quad-'));
  t.after(() => fs.rmSync(gitTmp, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: gitTmp, encoding: 'utf8' }).trim();
  git('init', '-b', 'v3');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@ownclass.local');
  fs.writeFileSync(path.join(gitTmp, 'a.ts'), 'export const a = 1;\n');
  git('add', 'a.ts');
  git('commit', '-m', 'c1');
  const c1 = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(gitTmp, 'b.ts'), 'export const b = 2;\n');
  git('add', 'b.ts');
  git('commit', '-m', 'c2');
  const c2 = git('rev-parse', 'HEAD');

  const q4 = collectChangedFiles(gitTmp, {});
  assert.deepEqual(q4.files, ['b.ts']);
  assert.equal(q4.baseRef, c1);

  fs.writeFileSync(path.join(gitTmp, 'dirty.ts'), 'export const d = 3;\n');
  const q2 = collectChangedFiles(gitTmp, {});
  assert.deepEqual(q2.files, ['dirty.ts']);
  assert.equal(q2.baseRef, c2);
  fs.rmSync(path.join(gitTmp, 'dirty.ts'));

  git('checkout', '-b', 'feat/branch');
  const q3 = collectChangedFiles(gitTmp, { base: 'v3' });
  assert.deepEqual(q3.files, []);
  assert.equal(q3.baseRef, c2);

  fs.writeFileSync(path.join(gitTmp, 'step1.ts'), 'export const s1 = 1;\n');
  git('add', 'step1.ts');
  git('commit', '-m', 'step1');
  fs.writeFileSync(path.join(gitTmp, 'step2-dirty.ts'), 'export const s2 = 2;\n');
  const q1 = collectChangedFiles(gitTmp, {});
  assert.deepEqual(q1.files, ['step1.ts', 'step2-dirty.ts']);
  assert.equal(q1.baseRef, c2);

  assert.deepEqual(SERVER_RUNTIME_PREFIXES, deriveServerRuntimePrefixes(BUILD_TARGETS));
  for (const excluded of ['packages/ownclass-web-sdk', 'packages/kits/ink-kit', 'apps/web']) {
    assert.ok(!SERVER_RUNTIME_PREFIXES.includes(excluded), `${excluded} must not escalate server E2E`);
  }

  const extGlobs = await loadExternalTestInputGlobs(REPO_ROOT);
  const pClean = planChangedVerification([], { rootExternalGlobs: extGlobs.rootGlobs, webExternalGlobs: extGlobs.webGlobs });
  assert.equal(pClean.runFastGuard && pClean.runFastBuild, true);
  assert.equal(
    pClean.runTypecheck || pClean.runTestGates || pClean.runModels || pClean.runStatechart || pClean.runUnit || pClean.runVitest || pClean.runBrowser,
    false,
  );
  assert.equal(pClean.e2eMode, 'none');

  const pOps = planChangedVerification(['ops/hot-backup.mjs', 'tests/e2e/teacher-backup.test.mjs']);
  assert.equal(pOps.e2eMode, 'targeted');
  assert.deepEqual(pOps.e2eFiles, ['tests/e2e/teacher-backup.test.mjs', 'tests/e2e/ops-hot-backup.test.mjs']);

  const pDsl = planChangedVerification(['dsl-kit/规范.md']);
  assert.equal(pDsl.runVitest && pDsl.vitestScope === 'packages', true);
  const pDocsDsl = planChangedVerification(['docs/dsl/规范.md']);
  assert.equal(pDocsDsl.runVitest && pDocsDsl.vitestScope === 'packages', true);

  const pPublicIconLoaded = planChangedVerification(['apps/web/public/icons/apple-touch-icon.png'], {
    rootExternalGlobs: extGlobs.rootGlobs,
    webExternalGlobs: extGlobs.webGlobs,
  });
  assert.equal(
    pPublicIconLoaded.runVitest && pPublicIconLoaded.vitestScope === 'web' && pPublicIconLoaded.externalHit,
    true,
  );
  const pPublicIconFallback = planChangedVerification(['apps/web/public/icons/apple-touch-icon.png']);
  assert.equal(
    pPublicIconFallback.runVitest && pPublicIconFallback.vitestScope === 'web' && pPublicIconFallback.externalHit,
    true,
  );

  const pProdWeb = planChangedVerification(['apps/server/src/production-web.ts']);
  assert.equal(pProdWeb.browserAffected, true);

  const pWorkflow = planChangedVerification(['.github/workflows/kernel-phase0-gates.yml']);
  assert.equal(pWorkflow.runTestGates, true);
  const pHarness = planChangedVerification(['tests/harness/in-process-v3-server.mjs']);
  assert.equal(pHarness.runTestGates, true);
  const pDeletedTest = planChangedVerification(['apps/web/src/deleted-suite.test.ts'], { cwd: REPO_ROOT });
  assert.equal(pDeletedTest.runTestGates, true);
  assert.equal(planChangedVerification(['tests/e2e/rogue-ts-suite.test.ts']).runTestGates, true);
  assert.equal(planChangedVerification(['packages/ownclass-web-sdk/src/rogue-orphan.test.ts']).runTestGates, true);
  assert.equal(isWipTestPath('apps/web/src/lib/probe.wip.test.ts'), true);
  assert.equal(isWipTestPath('tests/unit/probe.wip.test.mjs'), true);
  assert.equal(isWipTestPath('apps/web/src/lib/time.test.ts'), false);
  assert.equal(planChangedVerification(['apps/web/src/lib/probe.wip.test.ts']).runTestGates, true);
  assert.equal(planChangedVerification(['tests/unit/probe.wip.test.mjs']).runTestGates, true);

  const pExplicit = planChangedVerification(['apps/web/src/pages/teacher/AdminTeacherDialogs.tsx'], { source: 'explicit' });
  assert.equal(pExplicit.vitestFilesArg, '--files=apps/web/src/pages/teacher/AdminTeacherDialogs.tsx');
  assert.equal(pExplicit.vitestChangedArg, '');
  assert.equal(pExplicit.runStatechart, false);
  const { nodes: explicitNodes } = await buildChangedDagNodes(pExplicit, { cwd: REPO_ROOT, bail: true, concurrency: 2 });
  const explicitVtArgs = explicitNodes.find((n) => n.id === 'test:vitest')?.args ?? [];
  assert.ok(explicitVtArgs.includes('--scope=web') && explicitVtArgs.includes('--files=apps/web/src/pages/teacher/AdminTeacherDialogs.tsx'));
  assert.equal(explicitVtArgs.some((a) => a.startsWith('--changed')), false);

  const pKernel = planChangedVerification(['packages/kernel-core/src/jcs.ts'], { baseRef: 'HEAD~1' });
  assert.equal(pKernel.e2eMode, 'all');
  assert.equal(
    pKernel.runTypecheck && pKernel.runModels && pKernel.runUnit && pKernel.runVitest && pKernel.vitestScope === 'web' && !pKernel.runStatechart,
    true,
  );
  assert.equal(pKernel.vitestChangedArg, '--changed=HEAD~1');

  assert.ok(STATECHART_IMPACT_GLOBS.length > 0);
  for (const guardedPath of [
    'apps/server/v22/server.mjs',
    'packages/authority-store/v22/storage.mjs',
    'packages/ownclass-l2/kernel.mjs',
    'packages/ownclass-l3/flow.mjs',
    'packages/ownclass-l4/projections.mjs',
    'apps/server/src/formal-ai-task-service.ts',
    'apps/server/src/ai-policy-service.ts',
    'packages/contract/src/student-ai.ts',
    'packages/authority-store/src/recovery-coordinator.ts',
    'apps/web/src/lib/event-queue-core.ts',
    'apps/web/src/portals/subject-scope.ts',
    'apps/web/src/portals/clients/scoped-event-outbox-client.ts',
    'specs/statechart/cli.mjs',
  ]) {
    assert.equal(planChangedVerification([guardedPath]).runStatechart, true, `Expected runStatechart=true for ${guardedPath}`);
  }
  const pSkillOnly = planChangedVerification(['skills/verify-ownclass-statecharts/SKILL.md']);
  assert.equal(pSkillOnly.runStatechart && pSkillOnly.runUnit && !pSkillOnly.runTypecheck && !pSkillOnly.runVitest && pSkillOnly.e2eMode === 'none', true);
  const { nodes: skillNodes } = await buildChangedDagNodes(pSkillOnly, { cwd: REPO_ROOT, bail: true, concurrency: 2 });
  const scChangedNode = skillNodes.find((n) => n.id === 'gate:statechart');
  assert.ok(scChangedNode && skillNodes.some((n) => n.id === 'test:unit:nobuild'));
  assert.equal(scChangedNode.tier, 1);
  assert.equal(scChangedNode.slots, 1);
  assert.deepEqual(scChangedNode.deps, ['fast-build']);

  // 验证收编后的 apps/server/** -> unitTestHit、非纳管 .test.mjs -> gatesHit、第三条响应式浏览器 E2E、DSL 外部触发器与 --slice 模式
  assert.deepEqual(DEFAULT_BROWSER_OWNED_E2E_FILES, BROWSER_OWNED_E2E_FILES);
  assert.ok(BROWSER_IMPACT_GLOBS.includes('tests/e2e/browser-responsive-visual-regression.test.mjs'));
  assert.equal(planChangedVerification(['tests/e2e/browser-responsive-visual-regression.test.mjs']).browserAffected, true);
  assert.ok(extGlobs.rootGlobs.includes('dsl-kit/**') && extGlobs.rootGlobs.includes('docs/dsl/**'));
  const pDslLoaded = planChangedVerification(['dsl-kit/规范.md'], {
    rootExternalGlobs: extGlobs.rootGlobs,
    webExternalGlobs: extGlobs.webGlobs,
  });
  assert.equal(pDslLoaded.runVitest && pDslLoaded.vitestScope === 'packages' && pDslLoaded.externalHit, true);
  assert.equal(planChangedVerification(['apps/server/src/v3-app.ts']).runUnit, true);
  assert.equal(planChangedVerification(['apps/server/test/dsl-cache.test.mjs']).runUnit, true);
  assert.equal(planChangedVerification(['apps/server/test/dsl-cache.test.mjs']).e2eMode, 'none');
  assert.equal(planChangedVerification(['scripts/rogue-orphan.test.mjs']).runTestGates, true);
  assert.equal(parsePipelineArgs(['--mode=changed', '--slice']).slice, true);
  const pSliceServer = planChangedVerification(['apps/server/src/v3-app.ts'], { slice: true });
  assert.equal(pSliceServer.e2eMode, 'none');
  assert.equal(pSliceServer.broadE2eDeferred, true);
  assert.equal(pSliceServer.runUnit, true);
  const pSliceTargeted = planChangedVerification(['apps/server/src/v3-app.ts', 'ops/hot-backup.mjs'], { slice: true });
  assert.equal(pSliceTargeted.e2eMode, 'targeted');
  assert.deepEqual(pSliceTargeted.e2eFiles, ['tests/e2e/teacher-backup.test.mjs', 'tests/e2e/ops-hot-backup.test.mjs']);

  // 验证 <12GB 内存重型节点独占槽位防 OOM 与 fast-typecheck --skip-built / tsgo 平滑回退
  const lowMemBudget = computeCpuBudget(0, 7947);
  assert.equal(lowMemBudget.lowMemory, true);
  assert.equal(lowMemBudget.heavySlots, lowMemBudget.slotBudget);
  assert.equal(lowMemBudget.heavyChildWorkers, 1);
  const highMemBudget = computeCpuBudget(4, 16_384);
  assert.equal(highMemBudget.lowMemory, false);
  assert.equal(highMemBudget.heavySlots, highMemBudget.halfSlots);
  assert.deepEqual(
    selectActiveTypecheckTargets(REPO_ROOT, TYPECHECK_TARGETS, true).map((x) => x.id),
    [...TYPECHECK_TARGETS].filter((x) => UNBUILT_TYPECHECK_TARGET_IDS.has(x.id)).map((x) => x.id),
  );
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-tsgo-path-'));
  t.after(() => fs.rmSync(fakeBinDir, { recursive: true, force: true }));
  const fakeTsgo = path.join(fakeBinDir, process.platform === 'win32' ? 'tsgo.exe' : 'tsgo');
  fs.writeFileSync(fakeTsgo, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.equal(tryResolveTsgoBinary(fakeBinDir, '', fakeBinDir, ''), fakeTsgo);
  assert.equal(tryResolveTsgoBinary(fakeBinDir, '', '', ''), null);
  const tsgoFallbackRes = await runFastTypecheck({
    cwd: REPO_ROOT,
    compiler: 'tsgo',
    pathEnv: '',
    envTsgoBin: '',
    targets: [],
    quiet: true,
  });
  assert.equal(tsgoFallbackRes.ok && tsgoFallbackRes.fallbackFromTsgo && tsgoFallbackRes.compiler === 'tsc', true);

  const repoHasWebDist = fs.existsSync(path.join(REPO_ROOT, 'apps', 'web', 'dist', 'index.html'));
  const { nodes: lowMemFullNodes, budget: lowMemDagBudget } = await buildFullDagNodes({
    cwd: REPO_ROOT,
    withBrowser: true,
    bail: true,
    cleanBuild: false,
    concurrency: 2,
    totalMemMb: 7947,
  });
  assert.equal(lowMemFullNodes.find((n) => n.id === 'fast-typecheck')?.slots, lowMemDagBudget.slotBudget);
  assert.ok(lowMemFullNodes.find((n) => n.id === 'fast-typecheck')?.args.includes('--skip-built'));
  assert.equal(lowMemFullNodes.find((n) => n.id === 'test:vitest')?.slots, lowMemDagBudget.slotBudget);
  assert.equal(lowMemFullNodes.find((n) => n.id === 'web-build')?.slots, lowMemDagBudget.slotBudget);

  const { nodes: fullNodes } = await buildFullDagNodes({ cwd: REPO_ROOT, withBrowser: false, bail: true, cleanBuild: false, concurrency: 2 });
  assert.deepEqual(fullNodes.find((n) => n.id === 'fast-typecheck')?.deps, ['fast-build']);
  assert.deepEqual(fullNodes.find((n) => n.id === 'test:gates')?.deps, ['fast-build']);
  assert.equal(fullNodes.some((n) => n.id === 'web-build'), !repoHasWebDist);
  assert.deepEqual(fullNodes.find((n) => n.id === 'test:e2e:nobuild')?.deps, repoHasWebDist ? ['fast-build'] : ['fast-build', 'web-build']);
  const scFullNode = fullNodes.find((n) => n.id === 'gate:statechart');
  assert.ok(scFullNode, 'buildFullDagNodes must mount gate:statechart');
  assert.equal(scFullNode.tier, 1);
  assert.equal(scFullNode.slots, 1);
  assert.deepEqual(scFullNode.deps, ['fast-build']);

  const coldDagRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-cold-dag-'));
  t.after(() => fs.rmSync(coldDagRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(coldDagRoot, 'tests', 'gates'), { recursive: true });
  fs.mkdirSync(path.join(coldDagRoot, 'tests', 'e2e'), { recursive: true });
  fs.mkdirSync(path.join(coldDagRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(coldDagRoot, 'tests', 'gates', 'stub.test.mjs'), 'export const stub = true;\n');
  fs.writeFileSync(path.join(coldDagRoot, 'tests', 'e2e', 'backend-surface-pr236.test.mjs'), 'export const stub = true;\n');
  fs.writeFileSync(path.join(coldDagRoot, 'scripts', 'run-e2e-nobuild.mjs'), 'export const stub = true;\n');
  const pr236Plan = planChangedVerification(['tests/e2e/backend-surface-pr236.test.mjs']);
  const fullDagOpts = { cwd: coldDagRoot, withBrowser: false, bail: true, cleanBuild: false, concurrency: 2 };
  const changedDagOpts = { cwd: coldDagRoot, bail: true, concurrency: 2 };

  const { nodes: coldFullNodes } = await buildFullDagNodes(fullDagOpts);
  assert.equal(coldFullNodes.some((n) => n.id === 'web-build'), true);
  assert.equal(coldFullNodes.some((n) => n.id === 'test:browser'), false);
  assert.deepEqual(coldFullNodes.find((n) => n.id === 'test:e2e:nobuild')?.deps, ['fast-build', 'web-build']);
  const { nodes: coldNodes } = await buildChangedDagNodes(pr236Plan, changedDagOpts);
  assert.equal(coldNodes.some((n) => n.id === 'web-build'), true);
  assert.equal(coldNodes.some((n) => n.id === 'test:browser'), false);
  assert.deepEqual(coldNodes.find((n) => n.id === 'test:e2e:nobuild')?.deps, ['fast-build', 'web-build']);

  fs.mkdirSync(path.join(coldDagRoot, 'apps', 'web', 'dist'), { recursive: true });
  const { nodes: emptyDistFullNodes } = await buildFullDagNodes(fullDagOpts);
  assert.equal(emptyDistFullNodes.some((n) => n.id === 'web-build'), true);
  assert.equal(emptyDistFullNodes.some((n) => n.id === 'test:browser'), false);
  assert.deepEqual(emptyDistFullNodes.find((n) => n.id === 'test:e2e:nobuild')?.deps, ['fast-build', 'web-build']);

  fs.writeFileSync(path.join(coldDagRoot, 'apps', 'web', 'dist', 'index.html'), '<!doctype html>\n');
  const { nodes: warmFullNodes } = await buildFullDagNodes(fullDagOpts);
  assert.deepEqual(warmFullNodes.find((n) => n.id === 'test:gates')?.deps, ['fast-build']);
  assert.equal(warmFullNodes.some((n) => n.id === 'web-build'), false);
  assert.equal(warmFullNodes.some((n) => n.id === 'test:browser'), false);
  assert.deepEqual(warmFullNodes.find((n) => n.id === 'test:e2e:nobuild')?.deps, ['fast-build']);
  const { nodes: warmChangedNodes } = await buildChangedDagNodes(pr236Plan, changedDagOpts);
  assert.equal(warmChangedNodes.some((n) => n.id === 'web-build'), false);
  assert.equal(warmChangedNodes.some((n) => n.id === 'test:browser'), false);
  assert.deepEqual(warmChangedNodes.find((n) => n.id === 'test:e2e:nobuild')?.deps, ['fast-build']);

  const { nodes: browserFullNodes } = await buildFullDagNodes({ ...fullDagOpts, withBrowser: true });
  assert.equal(browserFullNodes.some((n) => n.id === 'web-build'), true);
  assert.equal(browserFullNodes.some((n) => n.id === 'test:browser'), true);
  assert.deepEqual(browserFullNodes.find((n) => n.id === 'test:browser')?.deps, ['fast-build', 'web-build']);

  const streamRes = await executeDag([
    { id: 'fast-build', tier: 0, priority: 0, slots: 1, deps: [], cmd: process.execPath, args: ['-e', 'setTimeout(()=>process.exit(0), 40)'] },
    { id: 'fast-typecheck', tier: 1, priority: 1, slots: 1, deps: ['fast-build'], cmd: process.execPath, args: ['-e', 'setTimeout(()=>process.exit(0), 350)'] },
    { id: 'test:unit:nobuild', tier: 1, priority: 2, slots: 1, deps: ['fast-build'], cmd: process.execPath, args: ['-e', 'setTimeout(()=>process.exit(0), 30)'] },
  ], { concurrency: 2, bail: true, quiet: true });
  assert.equal(streamRes.ok, true);
  const byId = Object.fromEntries(streamRes.results.map((r) => [r.id, r]));
  assert.ok(byId['test:unit:nobuild'].endMs < byId['fast-typecheck'].endMs);

  const bailRes = await executeDag([
    { id: 'slow-peer', tier: 0, priority: 0, slots: 1, deps: [], cmd: process.execPath, args: ['-e', 'setInterval(()=>{}, 1000)'] },
    { id: 'bad-node', tier: 0, priority: 1, slots: 1, deps: [], cmd: process.execPath, args: ['-e', 'setTimeout(()=>process.exit(2), 40)'] },
    { id: 'blocked-next', tier: 1, priority: 2, slots: 1, deps: ['slow-peer'], cmd: process.execPath, args: ['-e', 'process.exit(0)'] },
  ], { concurrency: 2, bail: true, quiet: true });
  assert.equal(bailRes.ok, false);
  assert.equal(bailRes.bailed, true);
  assert.deepEqual(bailRes.results.map((r) => r.status), ['cancelled', 'failed', 'cancelled']);
});

test('Check 7: MINI_TARGETS temp Git fixture validates prepare-worktree symlinks, .bin isolation, atomic stale lock recovery & corrupt cache self-healing without touching REPO_ROOT/.git', async (t) => {
  const blankDir = ensureBlankV3Template();
  assert.ok(blankDir.includes('ownclass-harness-cache-v1'));
  assert.ok(fs.existsSync(path.join(blankDir, '.ready')));
  assert.equal(fs.readdirSync(blankDir).some((f) => f.endsWith('-wal') || f.endsWith('-shm')), false, 'Blank template must have zero -wal/-shm files');
  assert.match(resolveBlankV3TemplateCacheKey(REPO_ROOT), /^blank-v3-[a-f0-9]{20}$/);

  const corruptMigCacheDir = resolveGoldenMigrationCacheDir('inproc', 'corrupt-self-heal-probe', seedWave2LegacySource, REPO_ROOT);
  fs.mkdirSync(path.join(corruptMigCacheDir, 'target'), { recursive: true });
  fs.writeFileSync(path.join(corruptMigCacheDir, 'target', 'stale-partial.txt'), 'corrupt\n');
  fs.rmSync(path.join(corruptMigCacheDir, '.ready.json'), { force: true });
  t.after(() => fs.rmSync(corruptMigCacheDir, { recursive: true, force: true }));
  const healedWs = await prepareMigratedWorkspaceInProcess({
    templateKey: 'corrupt-self-heal-probe',
    seedSource: seedWave2LegacySource,
  });
  try {
    assert.ok(fs.existsSync(path.join(corruptMigCacheDir, '.ready.json')), 'Corrupt cache dir must self-heal with fresh .ready.json');
    assert.equal(fs.existsSync(path.join(corruptMigCacheDir, 'target', 'stale-partial.txt')), false);
  } finally {
    healedWs.cleanup();
  }

  const warmProbeDir = path.join(HARNESS_CACHE_ROOT, 'mig-testprobe-warm');
  const coldProbeDir = path.join(HARNESS_CACHE_ROOT, 'mig-testprobe-cold');
  fs.mkdirSync(warmProbeDir, { recursive: true });
  fs.mkdirSync(coldProbeDir, { recursive: true });
  t.after(() => {
    fs.rmSync(warmProbeDir, { recursive: true, force: true });
    fs.rmSync(coldProbeDir, { recursive: true, force: true });
  });
  const oldDate = new Date(Date.now() - 45 * 60 * 1000);
  fs.utimesSync(coldProbeDir, oldDate, oldDate);
  pruneHarnessCacheEntries('mig-testprobe-', 0);
  assert.equal(fs.existsSync(warmProbeDir), true, 'Warm entry (<30m idle) must not be evicted even past keepCount');
  assert.equal(fs.existsSync(coldProbeDir), false, 'Cold entry (>30m idle) beyond keepCount must be evicted');

  const MINI_TARGETS = [
    { id: 'contract', tsconfig: 'packages/contract/tsconfig.json', outDir: 'packages/contract/dist', deps: [] },
    { id: 'consumer', tsconfig: 'packages/consumer/tsconfig.json', outDir: 'packages/consumer/dist', deps: ['contract'] },
  ];
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-wt-mini-'));
  const srcRepo = path.join(fixtureRoot, 'src-repo');
  const wtDir = path.join(fixtureRoot, 'wt-1');
  const wtDir2 = path.join(fixtureRoot, 'wt-2');
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));

  const writeJson = (rel, obj) => {
    const abs = path.join(srcRepo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, JSON.stringify(obj, null, 2) + '\n');
  };
  writeJson('package.json', { name: 'mini-fixture', private: true, type: 'module', workspaces: ['packages/*'] });
  writeJson('tsconfig.base.json', {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      declaration: true,
      strict: true,
      skipLibCheck: true,
    },
  });
  writeJson('packages/contract/package.json', {
    name: '@tutor/contract',
    version: '1.0.0',
    type: 'module',
    main: './dist/index.js',
    types: './dist/index.d.ts',
  });
  writeJson('packages/contract/tsconfig.json', {
    extends: '../../tsconfig.base.json',
    compilerOptions: { rootDir: 'src', outDir: 'dist' },
    include: ['src'],
  });
  fs.mkdirSync(path.join(srcRepo, 'packages/contract/src'), { recursive: true });
  fs.writeFileSync(path.join(srcRepo, 'packages/contract/src/index.ts'), 'export const CONTRACT_VER = 1;\n');

  writeJson('packages/consumer/package.json', {
    name: '@ownclass/consumer',
    version: '1.0.0',
    type: 'module',
    main: './dist/index.js',
    types: './dist/index.d.ts',
    dependencies: { '@tutor/contract': '1.0.0' },
  });
  writeJson('packages/consumer/tsconfig.json', {
    extends: '../../tsconfig.base.json',
    compilerOptions: { rootDir: 'src', outDir: 'dist' },
    include: ['src'],
  });
  fs.mkdirSync(path.join(srcRepo, 'packages/consumer/src'), { recursive: true });
  fs.writeFileSync(
    path.join(srcRepo, 'packages/consumer/src/index.ts'),
    "import { CONTRACT_VER } from '@tutor/contract';\nexport const CONSUMER_VER = CONTRACT_VER + 1;\n",
  );
  fs.writeFileSync(path.join(srcRepo, '.gitignore'), 'node_modules/\ndist/\npackages/*/dist/\n');

  fs.mkdirSync(path.join(srcRepo, 'node_modules/@tutor'), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, 'node_modules/@ownclass'), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, 'node_modules/.bin'), { recursive: true });
  fs.symlinkSync(path.join(srcRepo, 'packages/contract'), path.join(srcRepo, 'node_modules/@tutor/contract'));
  fs.symlinkSync(path.join(srcRepo, 'packages/consumer'), path.join(srcRepo, 'node_modules/@ownclass/consumer'));
  fs.symlinkSync(fs.realpathSync(path.join(REPO_ROOT, 'node_modules/typescript')), path.join(srcRepo, 'node_modules/typescript'));
  fs.symlinkSync(fs.realpathSync(path.join(REPO_ROOT, 'node_modules/typescript/bin/tsc')), path.join(srcRepo, 'node_modules/.bin/tsc'));
  fs.symlinkSync(path.join(srcRepo, 'packages/contract/src/index.ts'), path.join(srcRepo, 'node_modules/.bin/contract-cli'));

  execFileSync('git', ['init', '-b', 'v3'], { cwd: srcRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: srcRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'fixture@ownclass.local'], { cwd: srcRepo, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: srcRepo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: srcRepo, stdio: 'ignore' });

  const lockPath = resolveWorktreeLockPath(srcRepo);
  assert.ok(lockPath && lockPath.endsWith('oc-worktree-op.lock'));
  fs.mkdirSync(lockPath);
  fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({ pid: 999_999_999, createdAtMs: 1 }));
  const lockRecovered = withWorktreeOpLock(srcRepo, () => 'reclaimed');
  assert.equal(lockRecovered, 'reclaimed');
  assert.equal(fs.existsSync(lockPath), false);

  assert.equal(parseWorktreeArgs(['--path', '/tmp/wt']).includeWebDist, true);
  assert.equal(parseWorktreeArgs(['--path', '/tmp/wt', '--include-web-dist']).includeWebDist, true);
  assert.equal(parseWorktreeArgs(['--path', '/tmp/wt', '--no-web-dist']).includeWebDist, false);

  const seedBuild = await runFastBuild({ cwd: srcRepo, targets: MINI_TARGETS, quiet: true });
  assert.equal(seedBuild.ok, true);
  assert.equal(seedBuild.compiledCount, 2);

  fs.mkdirSync(path.join(srcRepo, 'apps/web/dist'), { recursive: true });
  const emptySeed = seedWarmBuildArtifacts(srcRepo, path.join(fixtureRoot, 'wt-empty-probe'), { targets: [] });
  assert.equal(emptySeed.seededWebDist, false);
  fs.writeFileSync(path.join(srcRepo, 'apps/web/dist/index.html'), '<!doctype html><title>fixture</title>\n');

  const prep = prepareWarmWorktree({
    sourceRoot: srcRepo,
    targetPath: wtDir,
    branch: 'feat/mini-1',
    baseRef: 'HEAD',
    targets: MINI_TARGETS,
    quiet: true,
  });
  assert.equal(prep.ok, true);
  assert.equal(prep.seededWebDist, true);
  assert.equal(fs.existsSync(path.join(wtDir, 'apps/web/dist/index.html')), true);
  assert.equal(
    fs.realpathSync(path.join(wtDir, 'node_modules/@tutor/contract')),
    fs.realpathSync(path.join(wtDir, 'packages/contract')),
  );
  assert.equal(
    fs.lstatSync(path.join(wtDir, 'node_modules/.bin')).isSymbolicLink(),
    false,
    'node_modules/.bin must be a real directory, not a wholesale symlink',
  );
  assert.equal(
    fs.realpathSync(path.join(wtDir, 'node_modules/.bin/contract-cli')),
    fs.realpathSync(path.join(wtDir, 'packages/contract/src/index.ts')),
    'Workspace bin shims inside .bin must resolve inside worktree',
  );

  const warmBuild = await runFastBuild({ cwd: wtDir, targets: MINI_TARGETS, quiet: true });
  assert.equal(warmBuild.ok, true);
  assert.equal(warmBuild.skippedCount, 2, 'Expected both MINI_TARGETS cached in warm worktree');

  fs.appendFileSync(path.join(srcRepo, 'packages/contract/src/index.ts'), 'export const DIRTY_EDIT = true;\n');
  const warmAfterSrcDirty = await runFastBuild({ cwd: wtDir, targets: MINI_TARGETS, quiet: true });
  assert.equal(warmAfterSrcDirty.ok, true);
  assert.equal(warmAfterSrcDirty.skippedCount, 2);

  prepareWarmWorktree({
    sourceRoot: wtDir,
    targetPath: wtDir2,
    branch: 'feat/mini-2',
    baseRef: 'HEAD',
    targets: MINI_TARGETS,
    includeWebDist: false,
    quiet: true,
  });
  assert.equal(fs.existsSync(path.join(wtDir2, 'apps/web/dist/index.html')), false);
  const clean1 = cleanupWorktree({ sourceRoot: srcRepo, targetPath: wtDir, quiet: true });
  assert.equal(clean1.prunedFallback, false, 'Successful git worktree remove must not invoke fallback prune');
  assert.equal(fs.existsSync(path.join(wtDir2, 'node_modules/typescript/bin/tsc')), true, '2-hop external symlink must survive intermediate worktree cleanup');
  cleanupWorktree({ sourceRoot: srcRepo, targetPath: wtDir2, quiet: true });
});

// 这些入口在下方的隔离副本中逐项改写，必须同时改变加载结果和迁移缓存键。
const migrationL0Inputs = ['package.json', 'registry.js', 'contracts-ledger.ts', 'contracts-components.ts']
  .map(file => 'packages/ownclass-l0/' + file);

test('Check 8: migration golden cache digest covers every relative import of scripts/migrate-*.mjs and invalidates on sub-module or server dist edits', (t) => {
  assert.deepEqual(MIGRATION_CACHE_DEP_DIRS, SERVER_RUNTIME_DEP_DIRS);
  assert.ok(MIGRATION_CACHE_DEP_DIRS.includes('apps/server/dist'), 'MIGRATION_CACHE_DEP_DIRS must cover apps/server/dist');
  const migrateScripts = [
    ...fs.globSync('scripts/migrate-*.mjs', { cwd: REPO_ROOT }),
    ...fs.globSync('scripts/v22-migrator-*.mjs', { cwd: REPO_ROOT }),
  ].map(toPosix).sort();
  const migrateSet = new Set(migrateScripts);
  for (const expected of ['scripts/migrate-v2-staging.mjs', 'scripts/migrate-v2-catalog.mjs', 'scripts/migrate-v2-attempts.mjs']) {
    assert.ok(migrateSet.has(expected), `Expected decomposed module ${expected} in scripts/migrate-*.mjs`);
  }

  const relImportRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]|\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  for (const scriptRel of migrateScripts) {
    const clean = stripCommentsPreserveOffsets(fs.readFileSync(path.join(REPO_ROOT, scriptRel), 'utf8'));
    const scriptDir = path.posix.dirname(scriptRel);
    for (const m of clean.matchAll(relImportRe)) {
      const spec = m[1] ?? m[2];
      const targetRel = path.posix.normalize(path.posix.join(scriptDir, spec));
      assert.ok(fs.existsSync(path.join(REPO_ROOT, targetRel)), `${scriptRel} imports missing relative path ${targetRel}`);
      const covered =
        migrateSet.has(targetRel) || migrationL0Inputs.includes(targetRel) ||
        MIGRATION_CACHE_DEP_DIRS.some((dir) => targetRel.startsWith(`${dir}/`) && targetRel.endsWith('.js')) ||
        V22_MIGRATION_DEP_DIRS.some((dir) => targetRel.startsWith(`${dir}/`) && targetRel.endsWith('.mjs'));
      assert.ok(covered, `${scriptRel} relative import ${targetRel} is not covered by computeMigrationCodeDigest`);
    }
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-mig-digest-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  for (const rel of [
    'tests/harness/legacy-migration-fixture.mjs',
    'packages/kernel-runtime/src/schema.sql',
    'scripts/migrate-v2-to-v3.mjs',
    'scripts/migrate-v2-catalog.mjs',
    'apps/server/dist/v3-app.js',
  ]) {
    const abs = path.join(tmpRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `// seed ${rel}\n`);
  }
  const baseDir = resolveGoldenMigrationCacheDir('inproc', 'digest-probe', seedWave2LegacySource, tmpRoot);
  fs.appendFileSync(path.join(tmpRoot, 'scripts/migrate-v2-catalog.mjs'), '// catalog edit\n');
  const afterSubmoduleDir = resolveGoldenMigrationCacheDir('inproc', 'digest-probe', seedWave2LegacySource, tmpRoot);
  assert.notEqual(afterSubmoduleDir, baseDir, 'Editing decomposed scripts/migrate-v2-catalog.mjs must invalidate golden cache');

  fs.appendFileSync(path.join(tmpRoot, 'apps/server/dist/v3-app.js'), '// server dist edit\n');
  const afterServerDistDir = resolveGoldenMigrationCacheDir('inproc', 'digest-probe', seedWave2LegacySource, tmpRoot);
  assert.notEqual(afterServerDistDir, afterSubmoduleDir, 'Editing apps/server/dist/*.js must invalidate golden cache');
});

test('P05 迁移副本的缓存键随实际加载的运行契约变化，恢复后复用，纯声明不影响', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-p05-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [manifest, registry, ledger, components] = migrationL0Inputs;
  const kernel = 'packages/ownclass-l2/kernel.mjs';
  const events = 'packages/ownclass-l2/event-contracts.mjs';
  const assets = 'packages/ownclass-l1/assets.mjs';
  const script = 'scripts/v22-migrator-runs-cognitive.mjs';
  const entry = file => JSON.stringify({ name: '@ownclass/l0', type: 'module', exports: { '.': './' + file } });
  const sources = {
    [script]: "import { value } from '../packages/ownclass-l2/kernel.mjs'; process.stdout.write(value);",
    [kernel]: [
      "import { event } from './event-contracts.mjs';",
      "import { slot } from '../ownclass-l1/assets.mjs';",
      'export const value = event + slot;',
    ].join('\n'),
    [events]: "export { event } from '@ownclass/l0';",
    [assets]: "export { slot } from '@ownclass/l0';",
    [manifest]: entry('registry.js'),
    [registry]: "export { event } from './contracts-ledger.ts'; export { slot } from './contracts-components.ts';",
    [ledger]: "export const event: string = 'E';",
    [components]: "export const slot: string = 'S';",
    'packages/ownclass-l0/alternate.js': "export const event = 'A', slot = 'S';",
    'packages/ownclass-l0/index.d.ts': 'export type Slot = string;',
    'packages/ownclass-l0/contracts-primitives.ts': 'export type Identifier = string;',
  };
  for (const [file, text] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  fs.mkdirSync(path.join(root, 'node_modules/@ownclass'), { recursive: true });
  fs.symlinkSync(path.join(root, 'packages/ownclass-l0'), path.join(root, 'node_modules/@ownclass/l0'),
    process.platform === 'win32' ? 'junction' : 'dir');
  const run = () => execFileSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
  const key = () => resolveGoldenMigrationCacheDir('inproc', 'p05-probe', seedWave2LegacySource, root);
  assert.equal(run(), 'ES');
  const initial = key();
  assert.equal(key(), initial);
  const cases = [
    [manifest, entry('alternate.js'), 'AS'],
    [registry, "export const event = 'B', slot = 'S';", 'BS'],
    [ledger, "export const event: string = 'X';", 'XS'],
    [components, "export const slot: string = 'Y';", 'EY'],
    [events, "export const event = 'Z';", 'ZS'],
    [assets, "export const slot = 'Q';", 'EQ'],
    ['packages/ownclass-l0/index.d.ts', 'export type Slot = number;', 'ES'],
    ['packages/ownclass-l0/contracts-primitives.ts', 'export type Identifier = number;', 'ES'],
  ];
  for (const [file, text, output] of cases) {
    await t.test(file, () => {
      const absolute = path.join(root, file);
      let changed;
      fs.writeFileSync(absolute, text);
      try {
        assert.equal(run(), output);
        changed = key();
        assert.equal(key(), changed);
      } finally {
        fs.writeFileSync(absolute, sources[file]);
      }
      assert.equal(run(), 'ES');
      assert.equal(key(), initial);
      if (output === 'ES') assert.equal(changed, initial);
      else assert.notEqual(changed, initial);
    });
  }
});
