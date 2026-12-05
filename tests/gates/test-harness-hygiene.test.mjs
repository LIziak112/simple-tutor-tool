import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { executeDag, loadExternalTestInputGlobs, planChangedVerification } from '../../scripts/run-verify-pipeline.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const JSDOM_HEADER_RE = /@vitest-environment\s+jsdom\b/;
const NODE_HEADER_RE = /@vitest-environment\s+node\b/;

const DEFAULT_BROWSER_OWNED_E2E_FILES = [
  'tests/e2e/production-web-serving.test.mjs',
  'tests/e2e/browser-ink-canvas.test.mjs',
];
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

function readFirst512Utf8(absPath) {
  const fd = fs.openSync(absPath, 'r');
  try {
    const buf = Buffer.alloc(512);
    const bytesRead = fs.readSync(fd, buf, 0, 512, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function partitionWebTestFiles(webDir) {
  const allWebTests = fs
    .globSync('src/**/*.{test,spec}.{ts,tsx}', {
      cwd: webDir,
      exclude: (name) => name === 'node_modules' || name === 'dist' || name === '.vitest',
    })
    .map(toPosix)
    .sort();
  const nodeSet = new Set();
  const jsdomSet = new Set();
  for (const rel of allWebTests) {
    const head = readFirst512Utf8(path.join(webDir, rel));
    if (rel.endsWith('.tsx')) {
      if (NODE_HEADER_RE.test(head)) nodeSet.add(rel);
      else jsdomSet.add(rel);
    } else if (JSDOM_HEADER_RE.test(head)) jsdomSet.add(rel);
    else nodeSet.add(rel);
  }
  return { allWebTests, nodeSet, jsdomSet };
}

export function scanE2eHarnessViolations(rootDir) {
  const e2eDir = path.join(rootDir, 'tests', 'e2e');
  if (!fs.existsSync(e2eDir)) return [];
  const hasSharedHarness = fs.existsSync(path.join(rootDir, 'tests', 'harness', 'legacy-migration-fixture.mjs'));
  const files = fs.globSync('tests/e2e/*.test.mjs', { cwd: rootDir }).map(toPosix).sort();
  const violations = [];

  for (const relPath of files) {
    const preSlice1Transitional = !hasSharedHarness && relPath === 'tests/e2e/browser-ink-canvas.test.mjs';
    const raw = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
    const clean = stripCommentsPreserveOffsets(raw);
    const lineStarts = buildLineStarts(raw);

    if (!SCRYPT_ALLOWLIST.has(relPath) && !preSlice1Transitional) {
      for (const m of clean.matchAll(/\bscryptSync\s*\(/g)) {
        const { line, col } = offsetToLineCol(raw, lineStarts, m.index ?? 0);
        violations.push(`${relPath}:${line}:${col} [HARNESS_REUSE] Direct scryptSync() in ${relPath} duplicates heavy KDF work in business E2E. Fix: Reuse tests/harness/legacy-migration-fixture.mjs`);
      }
    }
    if (!MIGRATE_CLI_ALLOWLIST.has(relPath) && !preSlice1Transitional) {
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

test('Check 3: apps/web test files partition cleanly into disjoint node and jsdom sets with 100% coverage', async (t) => {
  const webDir = path.join(REPO_ROOT, 'apps', 'web');
  const { allWebTests, nodeSet, jsdomSet } = partitionWebTestFiles(webDir);
  assert.ok(allWebTests.length > 0);
  assert.deepEqual([...nodeSet].filter((f) => jsdomSet.has(f)), []);
  assert.equal(nodeSet.size + jsdomSet.size, allWebTests.length);

  const vitestCfgPath = path.join(webDir, 'vitest.config.ts');
  if (fs.existsSync(vitestCfgPath) && fs.readFileSync(vitestCfgPath, 'utf8').includes('web-node')) {
    const loaded = (await import(pathToFileURL(vitestCfgPath).href)).default;
    const projects = loaded?.test?.projects ?? loaded?.projects;
    assert.ok(Array.isArray(projects) && projects.length === 2, 'apps/web/vitest.config.ts must expose web-node and web-jsdom projects');
    const sets = projects.map((proj) => {
      const cfg = proj.test ?? proj;
      const inc = (cfg.include ?? []).flatMap((pat) =>
        fs.existsSync(path.join(webDir, pat)) ? [toPosix(pat)] : fs.globSync(pat, { cwd: webDir }).map(toPosix),
      );
      const exc = new Set(
        (cfg.exclude ?? []).flatMap((pat) =>
          fs.existsSync(path.join(webDir, pat)) ? [toPosix(pat)] : fs.globSync(pat, { cwd: webDir }).map(toPosix),
        ),
      );
      return new Set(inc.filter((f) => !exc.has(f) && allWebTests.includes(f)));
    });
    const union = new Set(sets.flatMap((s) => [...s]));
    assert.equal(sets.reduce((acc, s) => acc + s.size, 0), union.size);
    assert.deepEqual([...union].sort(), allWebTests);
  }

  const tmpWeb = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-web-partition-'));
  t.after(() => fs.rmSync(tmpWeb, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpWeb, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpWeb, 'src/pure.test.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(tmpWeb, 'src/dom.test.ts'), '// @vitest-environment jsdom\nexport const b = 2;\n');
  fs.writeFileSync(path.join(tmpWeb, 'src/view.test.tsx'), 'export const c = 3;\n');
  const sample = partitionWebTestFiles(tmpWeb);
  assert.deepEqual([...sample.nodeSet], ['src/pure.test.ts']);
  assert.deepEqual([...sample.jsdomSet].sort(), ['src/dom.test.ts', 'src/view.test.tsx']);
});

test('Check 4: browser-owned E2E and non-browser E2E sets are disjoint and cover 100% of tests/e2e/*.test.mjs', async () => {
  const allE2e = fs.globSync('tests/e2e/*.test.mjs', { cwd: REPO_ROOT }).map(toPosix).sort();
  assert.ok(allE2e.length >= 50);
  let browserOwned = DEFAULT_BROWSER_OWNED_E2E_FILES;
  let nonBrowser;
  const e2eRunnerPath = path.join(REPO_ROOT, 'scripts', 'run-e2e-nobuild.mjs');
  if (fs.existsSync(e2eRunnerPath)) {
    const mod = await import(pathToFileURL(e2eRunnerPath).href);
    browserOwned = mod.BROWSER_OWNED_E2E_FILES.map(toPosix);
    nonBrowser = mod.discoverNonBrowserE2eFiles(REPO_ROOT).map(toPosix);
  } else {
    const browserSuiteSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'run-browser-suite.mjs'), 'utf8');
    for (const bf of browserOwned) assert.ok(browserSuiteSrc.includes(bf));
    nonBrowser = allE2e.filter((f) => !browserOwned.includes(f));
  }
  const browserSet = new Set(browserOwned);
  const nonBrowserSet = new Set(nonBrowser);
  assert.deepEqual([...browserSet].filter((f) => nonBrowserSet.has(f)), []);
  assert.equal(browserSet.size + nonBrowserSet.size, allE2e.length);
  assert.deepEqual([...browserSet, ...nonBrowserSet].sort(), allE2e);
});

test('Check 5: scanE2eHarnessViolations passes on repository and catches rogue scryptSync / migrate-v2-to-v3 subprocesses with Fix guidance', (t) => {
  assert.deepEqual(scanE2eHarnessViolations(REPO_ROOT), []);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-harness-hygiene-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpRoot, 'tests/harness'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'tests/e2e'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'tests/harness/legacy-migration-fixture.mjs'), 'export const ok = true;\n');
  fs.writeFileSync(path.join(tmpRoot, 'tests/e2e/wave1-migration.test.mjs'), "scryptSync('pw', 'salt', 64); spawnSync(process.execPath, ['scripts/migrate-v2-to-v3.mjs']);\n");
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

test('Check 6: run-verify-pipeline routes changed impacts conservatively, streams Tier 1 past slow typecheck, and bails immediately on failure', async () => {
  const extGlobs = await loadExternalTestInputGlobs(REPO_ROOT);
  const pClean = planChangedVerification([], { rootExternalGlobs: extGlobs.rootGlobs, webExternalGlobs: extGlobs.webGlobs });
  assert.equal(pClean.runFastGuard && pClean.runFastBuild, true);
  assert.equal(pClean.runTestGates || pClean.runModels || pClean.runUnit || pClean.runVitest || pClean.runBrowser, false);
  assert.equal(pClean.e2eMode, 'none');

  const pHtml = planChangedVerification(['apps/web/index.html'], { rootExternalGlobs: extGlobs.rootGlobs, webExternalGlobs: extGlobs.webGlobs });
  assert.equal(pHtml.externalHit && pHtml.runVitest, true);

  const pTargeted = planChangedVerification(['tests/e2e/shared-content.test.mjs']);
  assert.equal(pTargeted.e2eMode, 'targeted');
  assert.deepEqual(pTargeted.e2eFiles, ['tests/e2e/shared-content.test.mjs']);
  const pKernel = planChangedVerification(['packages/kernel-core/src/jcs.ts'], { baseRef: 'HEAD~1' });
  assert.equal(pKernel.e2eMode, 'all');
  assert.equal(pKernel.runModels && pKernel.runUnit && pKernel.runVitest, true);
  assert.equal(pKernel.vitestChangedArg, '--changed=HEAD~1');
  const pInk = planChangedVerification(['apps/web/src/features/ink/Canvas.tsx'], { withBrowser: false });
  assert.equal(pInk.browserHintCommand, 'npm run test:browser');

  const streamRes = await executeDag([
    { id: 'fast-build', tier: 0, priority: 0, slots: 1, deps: [], cmd: process.execPath, args: ['-e', 'setTimeout(()=>process.exit(0), 40)'] },
    { id: 'fast-typecheck', tier: 0, priority: 1, slots: 1, deps: [], cmd: process.execPath, args: ['-e', 'setTimeout(()=>process.exit(0), 350)'] },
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
