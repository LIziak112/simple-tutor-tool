import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BUILD_TARGETS, runFastBuild } from '../../scripts/fast-build.mjs';
import { cleanupWorktree, prepareWarmWorktree } from '../../scripts/prepare-worktree.mjs';
import { BROWSER_OWNED_E2E_FILES, discoverNonBrowserE2eFiles } from '../../scripts/run-e2e-nobuild.mjs';
import {
  SERVER_RUNTIME_PREFIXES,
  STATECHART_IMPACT_GLOBS,
  buildChangedDagNodes,
  buildFullDagNodes,
  deriveServerRuntimePrefixes,
  executeDag,
  loadExternalTestInputGlobs,
  planChangedVerification,
} from '../../scripts/run-verify-pipeline.mjs';
import { classifyPackageTestFiles } from '../../scripts/run-vitest-all.mjs';
import { ensureBlankV3Template, resolveBlankV3TemplateCacheKey } from '../harness/in-process-v3-server.mjs';
import { MIGRATION_CACHE_DEP_DIRS, resolveGoldenMigrationCacheDir, seedWave2LegacySource } from '../harness/legacy-migration-fixture.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const SCRYPT_ALLOWLIST = new Set([
  'tests/e2e/v2-password-compat.test.mjs',
  'tests/e2e/teacher-backup.test.mjs',
  'tests/e2e/wave1-migration.test.mjs',
  'tests/e2e/wave2-migration.test.mjs',
  'tests/e2e/wave3-migration.test.mjs',
]);
const MIGRATE_CLI_ALLOWLIST = new Set([
  'tests/e2e/wave1-migration.test.mjs',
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

test('Check 1: LOCKED_MANIFEST.sha256 retains all 32 protected entries with exact SHA-256 digests', () => {
  const manifestPath = path.join(REPO_ROOT, 'LOCKED_MANIFEST.sha256');
  const lines = fs.readFileSync(manifestPath, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  assert.equal(lines.length, 32);
  const seen = new Set();
  for (const line of lines) {
    const match = line.match(/^([a-f0-9]{64})\s+(.+)$/);
    assert.ok(match, `Malformed entry: ${line}`);
    const [, expectedHash, relPath] = match;
    assert.ok(!seen.has(relPath) && fs.existsSync(path.join(REPO_ROOT, relPath)), `Invalid locked path: ${relPath}`);
    seen.add(relPath);
    const actualHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, relPath))).digest('hex');
    assert.equal(actualHash, expectedHash, `SHA-256 mismatch for ${relPath}`);
  }
});

test('Check 2: .gitignore excludes node_modules/, dist/, .vitest/, and __pycache__/ caches from Git status', () => {
  const entries = new Set(
    fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')),
  );
  for (const req of ['node_modules/', 'dist/', '.vitest/', '__pycache__/']) {
    assert.ok(entries.has(req), `.gitignore must include "${req}"`);
  }
});

test('Check 3: Vitest zero-whitelist 3-pool web partition (230 files) and 2-pool packages partition (103 files) cover 100% disjointly', async (t) => {
  const webDir = path.join(REPO_ROOT, 'apps', 'web');
  const allWebTests = fs
    .globSync('src/**/*.{test,spec}.{ts,tsx}', {
      cwd: webDir,
      exclude: (name) => name === 'node_modules' || name === 'dist' || name === '.vitest',
    })
    .map(toPosix)
    .sort();
  assert.equal(allWebTests.length, 230, `Expected 230 apps/web test files, got ${allWebTests.length}`);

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
  assert.deepEqual([...webUnion].sort(), allWebTests, 'apps/web pools must cover 100% of 230 files');

  const allPkgTests = fs
    .globSync('packages/{contract,md-dsl,grading}/src/**/*.{test,spec}.ts', {
      cwd: REPO_ROOT,
      exclude: (name) => name === 'node_modules' || name === 'dist',
    })
    .map(toPosix)
    .sort();
  assert.equal(allPkgTests.length, 103, `Expected 103 package test files, got ${allPkgTests.length}`);
  const pkgClassified = classifyPackageTestFiles(REPO_ROOT);
  const pkgShared = new Set(pkgClassified.sharedFiles.map(toPosix));
  const pkgIsolated = new Set(pkgClassified.isolatedFiles.map(toPosix));
  const pkgUnion = new Set([...pkgShared, ...pkgIsolated]);
  assert.equal(pkgShared.size + pkgIsolated.size, pkgUnion.size, 'packages pools must be disjoint');
  assert.deepEqual([...pkgUnion].sort(), allPkgTests, 'packages pools must cover 100% of 103 files');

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
});

test('Check 4: zero tests/e2e/*.test.ts files exist, and browser (2) + non-browser (61) sets cover all 63 tests/e2e/*.test.mjs', () => {
  const rogueTsE2e = fs.globSync('tests/e2e/*.test.ts', { cwd: REPO_ROOT }).map(toPosix).sort();
  assert.equal(
    rogueTsE2e.length,
    0,
    `Found ${rogueTsE2e.length} forbidden .test.ts file(s) in tests/e2e (${rogueTsE2e.join(', ')}). Fix: Use .test.mjs with node:test and tests/harness/in-process-v3-server.mjs`,
  );

  const allE2e = fs.globSync('tests/e2e/*.test.mjs', { cwd: REPO_ROOT }).map(toPosix).sort();
  assert.equal(allE2e.length, 63, `Expected 63 tests/e2e/*.test.mjs files, got ${allE2e.length}`);
  const browserSet = new Set(BROWSER_OWNED_E2E_FILES.map(toPosix));
  const nonBrowserSet = new Set(discoverNonBrowserE2eFiles(REPO_ROOT).map(toPosix));
  assert.equal(browserSet.size, 2);
  assert.equal(nonBrowserSet.size, 61);
  assert.deepEqual([...browserSet].filter((f) => nonBrowserSet.has(f)), []);
  assert.equal(browserSet.size + nonBrowserSet.size, allE2e.length);
  assert.deepEqual([...browserSet, ...nonBrowserSet].sort(), allE2e);
});

test('Check 5: scanE2eHarnessViolations passes on all 63 .test.mjs files and catches rogue scryptSync / migrate-v2-to-v3 subprocesses', (t) => {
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

test('Check 6: run-verify-pipeline scopes E2E & Vitest strictly by dependency topology, streams DAG nodes, and bails cleanly via PGID', async () => {
  assert.deepEqual(SERVER_RUNTIME_PREFIXES, deriveServerRuntimePrefixes(BUILD_TARGETS));
  for (const excluded of ['packages/ownclass-web-sdk', 'packages/kits/ink-kit', 'extensions/handwriting', 'apps/authoring-studio', 'apps/web']) {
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

  const pHtml = planChangedVerification(['apps/web/index.html'], { rootExternalGlobs: extGlobs.rootGlobs, webExternalGlobs: extGlobs.webGlobs });
  assert.equal(pHtml.externalHit && pHtml.runVitest && pHtml.vitestScope === 'web' && !pHtml.runTypecheck, true);

  const pWebTsx = planChangedVerification(['apps/web/src/pages/teacher/AdminTeacherDialogs.tsx']);
  assert.equal(pWebTsx.runTypecheck && pWebTsx.runVitest && pWebTsx.vitestScope === 'web' && pWebTsx.e2eMode === 'none' && !pWebTsx.runStatechart, true);
  const { nodes: webNodes } = await buildChangedDagNodes(pWebTsx, { cwd: REPO_ROOT, bail: true, concurrency: 2 });
  assert.ok(webNodes.find((n) => n.id === 'test:vitest')?.args.includes('--scope=web'));

  const pWebSdk = planChangedVerification(['packages/ownclass-web-sdk/src/index.ts']);
  assert.equal(pWebSdk.e2eMode, 'none');
  assert.equal(pWebSdk.runTypecheck && pWebSdk.runUnit && pWebSdk.runVitest && pWebSdk.vitestScope === 'web', true);

  const pInkKit = planChangedVerification(['packages/kits/ink-kit/src/index.ts']);
  assert.equal(pInkKit.e2eMode, 'none');
  assert.equal(pInkKit.vitestScope, 'web');
  assert.equal(pInkKit.browserHintCommand, 'npm run test:browser');

  const pPkgTestOnly = planChangedVerification(['packages/contract/src/paper.test.ts']);
  assert.equal(pPkgTestOnly.e2eMode, 'none');
  assert.equal(pPkgTestOnly.runVitest && pPkgTestOnly.vitestScope === 'packages', true);
  const { nodes: pkgNodes } = await buildChangedDagNodes(pPkgTestOnly, { cwd: REPO_ROOT, bail: true, concurrency: 2 });
  assert.ok(pkgNodes.find((n) => n.id === 'test:vitest')?.args.includes('--scope=packages'));

  const pServerOnly = planChangedVerification(['apps/server/src/v3-app.ts']);
  assert.equal(pServerOnly.e2eMode, 'all');
  assert.equal(pServerOnly.runVitest || pServerOnly.runStatechart, false);
  assert.equal(pServerOnly.vitestScope, 'none');

  const pTargeted = planChangedVerification(['tests/e2e/shared-content.test.mjs']);
  assert.equal(pTargeted.e2eMode, 'targeted');
  assert.equal(pTargeted.runTypecheck || pTargeted.runVitest || pTargeted.runStatechart, false);
  assert.deepEqual(pTargeted.e2eFiles, ['tests/e2e/shared-content.test.mjs']);

  const pOrphan = planChangedVerification(['tests/release/portal-readiness.test.mjs']);
  assert.equal(pOrphan.runUnit && !pOrphan.runTypecheck && !pOrphan.runVitest && !pOrphan.runStatechart, true);

  const pKernel = planChangedVerification(['packages/kernel-core/src/jcs.ts'], { baseRef: 'HEAD~1' });
  assert.equal(pKernel.e2eMode, 'all');
  assert.equal(pKernel.runTypecheck && pKernel.runModels && pKernel.runUnit && pKernel.runVitest && pKernel.vitestScope === 'web' && !pKernel.runStatechart, true);
  assert.equal(pKernel.vitestChangedArg, '--changed=HEAD~1');

  assert.ok(STATECHART_IMPACT_GLOBS.length >= 10);
  for (const guardedPath of [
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
  assert.equal(scChangedNode.tier, 0);
  assert.equal(scChangedNode.slots, 1);
  assert.deepEqual(scChangedNode.deps, []);

  const pInk = planChangedVerification(['apps/web/src/features/ink/Canvas.tsx'], { withBrowser: false });
  assert.equal(pInk.browserHintCommand, 'npm run test:browser');

  const { nodes: fullNodes } = await buildFullDagNodes({ cwd: REPO_ROOT, withBrowser: false, bail: true, cleanBuild: false, concurrency: 2 });
  assert.deepEqual(fullNodes.find((n) => n.id === 'fast-typecheck')?.deps, ['fast-build']);
  const scFullNode = fullNodes.find((n) => n.id === 'gate:statechart');
  assert.ok(scFullNode, 'buildFullDagNodes must mount gate:statechart');
  assert.equal(scFullNode.tier, 0);
  assert.equal(scFullNode.slots, 1);
  assert.deepEqual(scFullNode.deps, []);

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

test('Check 7: prepare-worktree isolates workspace symlinks & seeds warm caches, and harness cache keys persist deterministically', async (t) => {
  const blankDir = ensureBlankV3Template();
  assert.ok(blankDir.includes('ownclass-harness-cache-v1'));
  assert.ok(fs.existsSync(path.join(blankDir, '.ready')));
  assert.match(resolveBlankV3TemplateCacheKey(REPO_ROOT), /^blank-v3-[a-f0-9]{20}$/);
  assert.ok(resolveGoldenMigrationCacheDir('inproc', 'wave2-default', seedWave2LegacySource, REPO_ROOT).includes('ownclass-harness-cache-v1'));

  const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-wt-gate-'));
  const wtDir = path.join(wtParent, 'wt');
  t.after(() => {
    cleanupWorktree({ sourceRoot: REPO_ROOT, targetPath: wtDir, quiet: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  });

  const prep = prepareWarmWorktree({ sourceRoot: REPO_ROOT, targetPath: wtDir, baseRef: 'HEAD', quiet: true });
  // Align root config files when running pre-commit against uncommitted working-tree edits in REPO_ROOT
  for (const rootCfg of ['package.json', 'tsconfig.base.json']) {
    fs.copyFileSync(path.join(REPO_ROOT, rootCfg), path.join(wtDir, rootCfg));
  }
  assert.equal(prep.ok, true);
  assert.ok(prep.rewrittenWorkspaceLinks >= 10, `Expected >=10 rewritten workspace symlinks, got ${prep.rewrittenWorkspaceLinks}`);
  assert.equal(
    fs.realpathSync(path.join(wtDir, 'node_modules/@tutor/contract')),
    fs.realpathSync(path.join(wtDir, 'packages/contract')),
    'Worktree @tutor/contract must resolve inside worktree, never leaking back to primary repo',
  );
  assert.equal(
    fs.realpathSync(path.join(wtDir, 'node_modules/better-sqlite3')),
    fs.realpathSync(path.join(wtDir, 'packages/better-sqlite3')),
    'Worktree better-sqlite3 must resolve inside worktree',
  );

  const warmBuild = await runFastBuild({ cwd: wtDir, quiet: true });
  assert.equal(warmBuild.ok, true);
  assert.equal(warmBuild.skippedCount, BUILD_TARGETS.length, `Expected all ${BUILD_TARGETS.length} targets cached in warm worktree`);
});

test('Check 8: migration golden cache digest covers every relative import of scripts/migrate-*.mjs and invalidates on sub-module or server dist edits', (t) => {
  assert.ok(MIGRATION_CACHE_DEP_DIRS.includes('apps/server/dist'), 'MIGRATION_CACHE_DEP_DIRS must cover apps/server/dist');
  const migrateScripts = fs.globSync('scripts/migrate-*.mjs', { cwd: REPO_ROOT }).map(toPosix).sort();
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
        migrateSet.has(targetRel) ||
        MIGRATION_CACHE_DEP_DIRS.some((dir) => targetRel.startsWith(`${dir}/`) && targetRel.endsWith('.js'));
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
