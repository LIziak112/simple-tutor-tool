import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BROWSER_OWNED_E2E_FILES, discoverNonBrowserE2eFiles } from '../../scripts/run-e2e-nobuild.mjs';
import { discoverUnitFiles } from '../../scripts/run-unit-nobuild.mjs';
import { buildChangedDagNodes, buildFullDagNodes, planChangedVerification } from '../../scripts/run-verify-pipeline.mjs';
import { buildSuites, classifyPackageTestFiles } from '../../scripts/run-vitest-all.mjs';
import { diskTests, gateTests, testPoolIssues } from './fixtures/p02-test-inventory.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const layerRoots = [0, 1, 2, 3, 4].map((n) => 'packages/ownclass-l' + n);
const packageRoots = [...layerRoots, 'packages/authority-store/v22'];

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'oc-p02-routing-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function write(file, text = 'export const sample = true;\n') {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  }
  write('package.json', readFileSync(join(repo, 'package.json')));
  return { cwd, write };
}

test('Q02 真实测试清单与所有运行池逐个相等，浏览器用例独占', async () => {
  const files = diskTests(repo);
  const unit = discoverUnitFiles(repo);
  const gates = gateTests(repo);
  const e2e = discoverNonBrowserE2eFiles(repo);
  const browser = BROWSER_OWNED_E2E_FILES;
  const { sharedFiles, isolatedFiles } = classifyPackageTestFiles(repo);
  const { default: web } = await import('../../apps/web/vitest.config.ts');
  const webPools = Object.fromEntries(web.test.projects.map(({ test: { name, include } }) =>
    [name, include.map((f) => 'apps/web/' + f.replaceAll('\\', '/'))]));
  const pools = { unit, gates, e2e, browser, sharedFiles, isolatedFiles, ...webPools };
  assert.deepEqual(testPoolIssues(files, pools), []);
  const v22 = files.filter((file) => file.startsWith('tests/ownclass-v22/'));
  assert.ok(v22.length > 0);
  assert.deepEqual(unit.filter((file) => file.startsWith('tests/ownclass-v22/')), v22);
  assert.deepEqual(gates, files.filter((file) => file.startsWith('tests/gates/')));
  const { nodes } = await buildFullDagNodes({ cwd: repo, withBrowser: true, concurrency: 2 });
  const gateNode = nodes.find((n) => n.id === 'test:gates');
  assert.deepEqual(gateNode.deps, ['fast-build']);
  assert.deepEqual(gateNode.args, ['--test', ...gates]);
  for (const id of ['test:unit:nobuild', 'test:vitest', 'test:e2e:nobuild', 'test:browser']) {
    assert.ok(nodes.some((n) => n.id === id), id);
  }
  const workflow = readFileSync(join(repo, '.github/workflows/kernel-phase0-gates.yml'), 'utf8');
  for (const command of ['npm run test:gates', 'npm run test:unit:nobuild']) {
    assert.ok(workflow.split(/\r?\n/).some((line) => line.trim().replace(/^- /, '') === 'run: ' + command), command);
  }
});

test('Q02 新增门禁和 v2.2 套件直接纳入根目录与嵌套路径，增量和全量计划一致', async (t) => {
  const { cwd, write } = fixture(t);
  const gates = ['tests/gates/probe.test.mjs', 'tests/gates/scoped/extra.test.mjs', 'tests/gates/workspace-direct-dependencies.test.mjs'];
  const unit = ['tests/ownclass-v22/g1/probe.test.mjs', 'tests/ownclass-v22/p04-probe.test.mjs'];
  for (const file of [...gates, ...unit]) write(file);
  write('tests/gates/fixtures/probe.mjs');
  write('tests/ownclass-v22/fixtures/source.mjs');
  assert.deepEqual(gateTests(cwd), gates);
  assert.deepEqual(discoverUnitFiles(cwd), unit);
  assert.deepEqual(diskTests(cwd), [...gates, ...unit].sort());
  const opts = { cwd, concurrency: 2 };
  const full = await buildFullDagNodes(opts);
  for (const file of [...gates, ...unit]) {
    const id = gates.includes(file) ? 'test:gates' : 'test:unit:nobuild';
    const plan = planChangedVerification([file], { cwd });
    const changed = await buildChangedDagNodes(plan, opts);
    const fullNode = full.nodes.find((n) => n.id === id);
    const changedNode = changed.nodes.find((n) => n.id === id);
    assert.ok(fullNode && changedNode, file);
    assert.deepEqual(changedNode.args, fullNode.args, file);
    if (id === 'test:gates') assert.deepEqual(changedNode.args, ['--test', ...gates]);
  }
});

test('Q02 测试数量不变时也能逐项定位漏分、重分和不存在的文件', (t) => {
  const { cwd, write } = fixture(t);
  const selector = 'node --test "tests/gates/**/*.test.mjs"';
  const register = (script) => write('package.json', JSON.stringify({ scripts: { 'test:gates': script } }));
  register(selector);
  const gate = 'tests/gates/check.test.mjs';
  const unit = 'tests/ownclass-v22/example.test.mjs';
  const orphan = 'tests/unmanaged/new.test.mjs';
  write(gate);
  write(unit);
  const pools = { unit: discoverUnitFiles(cwd), gates: gateTests(cwd) };
  assert.deepEqual(testPoolIssues(diskTests(cwd), pools), []);
  write(orphan);
  assert.deepEqual(testPoolIssues(diskTests(cwd), pools), [{ code: 'ORPHAN_TEST_FILE', file: orphan, pools: [] }]);
  assert.equal(planChangedVerification([orphan], { cwd }).runTestGates, true);
  unlinkSync(join(cwd, orphan));
  assert.deepEqual(testPoolIssues(diskTests(cwd), pools), []);
  const repeated = { ...pools, unit: [...pools.unit, gate] };
  const duplicate = { code: 'DUPLICATE_TEST_FILE', file: gate, pools: ['unit', 'gates'] };
  assert.deepEqual(testPoolIssues(diskTests(cwd), repeated), [duplicate]);
  assert.deepEqual(testPoolIssues(diskTests(cwd), pools), []);
  register(selector + ' ' + gate);
  assert.deepEqual(testPoolIssues(diskTests(cwd), { ...pools, gates: gateTests(cwd) }), [
    { code: 'DUPLICATE_TEST_FILE', file: gate, pools: ['gates', 'gates'] },
  ]);
  register(selector);
  assert.deepEqual(testPoolIssues(diskTests(cwd), { ...pools, gates: gateTests(cwd) }), []);
  const flatCountUnchanged = { ...pools, unit: [gate] };
  assert.deepEqual(testPoolIssues(diskTests(cwd), flatCountUnchanged), [
    duplicate, { code: 'ORPHAN_TEST_FILE', file: unit, pools: [] },
  ]);
  assert.deepEqual(testPoolIssues(diskTests(cwd), pools), []);
  unlinkSync(join(cwd, unit));
  assert.deepEqual(testPoolIssues(diskTests(cwd), pools), [{ code: 'MISSING_TEST_FILE', file: unit, pools: ['unit'] }]);
  write(unit);
  assert.deepEqual(testPoolIssues(diskTests(cwd), pools), []);
});

test('Q02 新核心包的 TS 用例进入 Vitest 共享或隔离池，也能按文件选择', (t) => {
  const { cwd, write } = fixture(t);
  const shared = packageRoots.map((dir) => dir + '/example.test.ts').sort();
  const isolated = packageRoots.map((dir) => dir + '/nested/mock.spec.ts').sort();
  for (const file of shared) write(file);
  for (const file of isolated) write(file, '// @vitest-isolate\nexport const isolated = true;\n');
  const { sharedFiles, isolatedFiles } = classifyPackageTestFiles(cwd);
  assert.deepEqual(sharedFiles, shared);
  assert.deepEqual(isolatedFiles, isolated);
  assert.deepEqual(testPoolIssues(diskTests(cwd), { sharedFiles, isolatedFiles }), []);
  // 只构造参数，若误执行临时入口则明确失败。
  write('node_modules/vitest/vitest.mjs', "throw new Error('只允许读取运行计划');\n");
  for (const file of [...shared, ...isolated]) {
    const plan = planChangedVerification([file], { cwd });
    assert.ok(plan.runVitest && ['packages', 'all'].includes(plan.vitestScope), file);
    const suites = buildSuites({ cwd, scope: plan.vitestScope, files: [file] });
    assert.deepEqual(suites.map((s) => s.name), ['packages'], file);
    assert.ok(suites[0].args.includes(file), file);
  }
});

test('Q02 源码改动实际触发新服务、前端和门禁各自的增量验证', () => {
  for (const file of [
    'packages/ownclass-l0/registry.js', 'packages/ownclass-l1/assets.mjs', 'packages/ownclass-l2/kernel.mjs',
    'packages/ownclass-l3/flow.mjs', 'packages/ownclass-l4/projections.mjs',
    'packages/authority-store/v22/storage.mjs', 'apps/server/v22/server.mjs',
    'scripts/v22-migrator-paths.mjs', 'scripts/v22-migrator-reconcile.mjs',
  ]) {
    assert.equal(planChangedVerification([file]).runUnit, true, file);
  }
  for (const file of [
    'apps/web/src/portals/PortalHost.tsx', 'apps/web/src/portals/clients/v22-client-services.ts',
    'apps/web/src/kernel/KernelAttemptWorkspace.tsx', 'apps/web/src/features/ink/PaperEditor.tsx',
    'apps/web/src/v22/v22-portal-client.ts', 'packages/kits/ink-kit/src/index.ts',
  ]) {
    const plan = planChangedVerification([file]);
    assert.ok(plan.runVitest && ['web', 'all'].includes(plan.vitestScope), file);
  }
  for (const file of [
    'scripts/v22-guard.mjs', 'tools/oc-guard/v22.go', 'scripts/audit-v22-erasure.mjs',
    'scripts/v22-erasure-policy.json', 'scripts/v22-erasure-rules.mjs', 'tools/oc-guard/v22_erasure.go',
    'scripts/mutant-audit.mjs', 'scripts/mutant-reporter.mjs',
    'scripts/mutant-targets.mjs', 'scripts/mutant-runner.mjs', 'scripts/run-mutant-audit.mjs',
  ]) {
    assert.equal(planChangedVerification([file]).runTestGates, true, file);
  }
  assert.equal(planChangedVerification(['specs/verify-models.mjs']).runModels, true);
});
