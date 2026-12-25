import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BROWSER_OWNED_E2E_FILES, discoverNonBrowserE2eFiles } from '../../scripts/run-e2e-nobuild.mjs';
import { discoverUnitFiles, parseUnitArgs } from '../../scripts/run-unit-nobuild.mjs';
import { buildChangedDagNodes, buildFullDagNodes, collectChangedFiles, executeDag, planChangedVerification } from '../../scripts/run-verify-pipeline.mjs';
import { buildSuites, classifyPackageTestFiles } from '../../scripts/run-vitest-all.mjs';
import { diskTests, gateTests, testPoolIssues } from './fixtures/p02-test-inventory.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const layerRoots = [0, 1, 2, 3, 4].map((n) => 'packages/ownclass-l' + n);
const packageRoots = [...layerRoots, 'packages/authority-store/v22'];
const storage = [
  'tests/gates/erasure-ledger-parity.test.mjs',
  'tests/gates/p02-v22-storage.test.mjs',
  'tests/gates/sqlite-workspace-smoke.test.mjs',
];
const behavior = 'tests/gates/p03-mutant-behavior.test.mjs';
const legacy = 'tests/gates/p03-mutant-legacy.test.mjs';
const storageAndBehavior = [...storage, behavior].sort();
const driver = 'packages/better-sqlite3/lib/index.js';
const driverManifest = 'packages/better-sqlite3/package.json';
const driverGates = [...storageAndBehavior, legacy, 'tests/gates/p02-v22-guard.test.mjs'].sort();
const model = 'specs/verify-models.mjs';
const oldRollup = 'packages/kernel-core/src/rollup-policy.ts';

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

test('Q02 全量、普通和切片的模型检查等冷构建完成，构建失败时不读旧产物', async (t) => {
  for (const mode of ['全量', '普通', '--slice']) {
    await t.test(mode, async (subtest) => {
      const { cwd, write } = fixture(subtest);
      write(behavior);
      write('scripts/fast-build.mjs', `
        import { mkdirSync, writeFileSync } from 'node:fs';
        for (const name of ['md-dsl', 'grading']) {
          const dir = 'packages/' + name + '/dist';
          mkdirSync(dir, { recursive: true });
          writeFileSync(dir + '/index.js', 'export default ' + JSON.stringify(name));
        }
      `);
      write(model, `
        import { appendFileSync } from 'node:fs';
        import dsl from '../packages/md-dsl/dist/index.js';
        import grading from '../packages/grading/dist/index.js';
        appendFileSync('models.ran', dsl + '+' + grading);
      `);
      const opts = { cwd, concurrency: 4, bail: false, quiet: true, slice: mode === '--slice' };
      const { nodes } = mode === '全量'
        ? await buildFullDagNodes(opts)
        : await buildChangedDagNodes(planChangedVerification([model], opts), opts);
      const chain = nodes.filter((n) => n.id === 'fast-build' || n.id === 'gate:models');
      const build = chain.find((n) => n.id === 'fast-build');
      const check = chain.find((n) => n.id === 'gate:models');
      assert.deepEqual(chain.map((n) => n.id).sort(), ['fast-build', 'gate:models']);
      assert.equal(build.cmd, process.execPath);
      assert.equal(build.args[0], join(cwd, 'scripts/fast-build.mjs'));
      assert.equal(check.cmd, process.execPath);
      assert.deepEqual(check.args, [join(cwd, model)]);

      const cold = await executeDag(chain, opts);
      // 保留上次的 dist，构建失败时即使旧产物可读也不能运行模型。
      write('scripts/fast-build.mjs', 'process.exitCode = 23;\n');
      const failed = await executeDag(chain, opts);
      assert.equal(failed.ok, false);
      assert.deepEqual(failed.failures.map((r) => [r.id, r.code]), [['fast-build', 23]]);
      assert.equal(failed.results.find((r) => r.id === 'gate:models').status, 'skipped');
      assert.deepEqual(check.deps, ['fast-build']);
      assert.equal(cold.ok, true, JSON.stringify(cold.failures));
      assert.equal(readFileSync(join(cwd, 'models.ran'), 'utf8'), 'md-dsl+grading');
    });
  }
});

test('Q02 增量命令在构建后执行双库检查，普通改动不扩大测试范围', async (t) => {
  const all = [...driverGates, 'tests/gates/step0-gates-negative.test.mjs'].sort();
  const unit = 'tests/ownclass-v22/g1/service.test.mjs';
  const server = 'apps/server/v22/server.mjs';
  const sources = [
    'packages/ownclass-l2/kernel.mjs', 'packages/ownclass-l3/flow.mjs', 'packages/ownclass-l4/projections.mjs',
  ];
  const cases = [
    [[server], storage],
    [['apps/server/v22/portal-schema.mjs'], storage],
    [['packages/authority-store/v22/storage.mjs'], storage],
    [[driver], driverGates],
    [[driverManifest], driverGates],
    ...sources.map((file) => [[file], storageAndBehavior]),
    [[model, oldRollup], [behavior, legacy]],
    [[server, 'scripts/audit-v22-erasure.mjs'], all],
    [['README.md'], []],
    [['apps/web/src/styles/theme.css'], []],
    [['packages/ownclass-l2/probe.test.ts'], []],
  ];
  for (const [files, expected] of cases) {
    await t.test(files.join(' + '), async (subtest) => {
      const { cwd, write } = fixture(subtest);
      for (const file of files) write(file, file === driverManifest ? readFileSync(join(repo, file)) : undefined);
      for (const file of [...all, unit]) {
        write(file, `
          import test from 'node:test';
          import { writeFileSync } from 'node:fs';
          test('${file}', () => writeFileSync('${file}.ran', 'ok', { flag: 'wx' }));
        `);
      }
      const plan = planChangedVerification(files, { cwd });
      const { nodes } = await buildChangedDagNodes(plan, { cwd, concurrency: 2 });
      const gates = nodes.filter((node) => node.id === 'test:gates');
      assert.equal(gates.length, expected.length ? 1 : 0);
      if (!expected.length) return;
      const unitNode = nodes.find((node) => node.id === 'test:unit:nobuild');
      assert.ok(unitNode);
      const [gate] = gates;
      assert.deepEqual(gate.deps, ['fast-build']);
      assert.equal(gate.cmd, process.execPath);
      assert.equal(gate.args[0], '--test');
      assert.deepEqual(gate.args.slice(1).sort(), expected);
      // 子进程只跑临时工程的同名测试，每项实际执行后才写标记。
      const env = { ...process.env, NODE_COMPILE_CACHE: join(cwd, '.cache') };
      delete env.NODE_TEST_CONTEXT;
      execFileSync(gate.cmd, gate.args, { cwd, env });
      for (const file of expected) assert.equal(readFileSync(join(cwd, file + '.ran'), 'utf8'), 'ok');
      if (files.length === 1 && files[0] === server) {
        for (const script of ['run-unit-nobuild.mjs', 'node-test-reporter.mjs', 'verify-routing-plan.mjs', 'fast-build.mjs']) {
          write('scripts/' + script, readFileSync(join(repo, 'scripts', script)));
        }
        assert.equal(unitNode.cmd, process.execPath);
        assert.equal(unitNode.args[0], join(cwd, 'scripts/run-unit-nobuild.mjs'));
        assert.ok(unitNode.args.includes('--cwd=' + cwd));
        assert.deepEqual(discoverUnitFiles(cwd), [unit]);
        execFileSync(unitNode.cmd, unitNode.args, { cwd, env });
        assert.equal(readFileSync(join(cwd, unit + '.ran'), 'utf8'), 'ok');
      }
    });
  }
});

test('Q02 只改共享报告器时选全门和单元，切片只延后完整服务端 E2E', async (t) => {
  const { cwd, write } = fixture(t);
  const reporter = 'scripts/node-test-reporter.mjs';
  const gates = ['tests/gates/one.test.mjs', 'tests/gates/sub/two.test.mjs'];
  const unit = 'scripts/run-unit-nobuild.mjs';
  const e2e = 'scripts/run-e2e-nobuild.mjs';
  for (const file of [reporter, ...gates, unit, 'tests/auth/unit.test.mjs', e2e, 'tests/e2e/example.test.mjs']) write(file);
  for (const slice of [false, true]) {
    await t.test(slice ? '切片' : '普通', async () => {
      const plan = planChangedVerification([reporter], { cwd, slice });
      const { nodes } = await buildChangedDagNodes(plan, { cwd, concurrency: 2 });
      const commands = (id) => nodes.filter((node) => node.id === id).map((node) => node.args);
      const runs = commands('test:e2e:nobuild');
      assert.deepEqual({
        gates: commands('test:gates'),
        unit: commands('test:unit:nobuild').map((args) => args[0]),
        e2e: runs.map((args) => args[0]),
        mode: plan.e2eMode,
        deferred: plan.broadE2eDeferred,
      }, {
        gates: [['--test', ...gates]],
        unit: [join(cwd, unit)],
        e2e: slice ? [] : [join(cwd, e2e)],
        mode: slice ? 'none' : 'all',
        deferred: slice,
      });
      if (!slice) assert.ok(!runs[0].some((arg) => arg.startsWith('--files=')));
    });
  }
});

test('Q02 普通和切片增量按实际消费方选门禁与单元池，混合变更只执行一次', async (t) => {
  const all = gateTests(repo);
  const routing = 'tests/gates/p02-test-routing.test.mjs';
  const hygiene = 'tests/gates/test-harness-hygiene.test.mjs';
  const consumerRouting = 'tests/gates/p02-consumer-routing.test.mjs';
  const l0Build = 'tests/gates/p02-l0-build-inputs.test.mjs';
  const fastBuild = 'scripts/fast-build.mjs';
  const fastTypecheck = 'scripts/fast-typecheck.mjs';
  const l0Types = [
    'packages/ownclass-l0/index.d.ts', 'packages/ownclass-l0/contracts.ts',
    'packages/ownclass-l0/contracts-primitives.ts', 'packages/ownclass-l0/ids/actor.ts',
    'packages/ownclass-l0/ids/actor.d.ts',
  ];
  const runtimeTypes = [
    'packages/ownclass-l0/package.json', 'packages/ownclass-l0/contracts-ledger.ts',
    'packages/ownclass-l0/contracts-components.ts',
  ];
  const registry = 'packages/ownclass-l0/registry.js';
  const events = 'packages/ownclass-l2/event-contracts.mjs';
  const flow = 'packages/ownclass-l3/flow.mjs';
  const config = 'apps/web/vitest.config.ts';
  const project = 'tests/gates/fixtures/p02-v22-project.mjs';
  const unit = discoverUnitFiles(repo);
  for (const name of [
    'p01-v3-golden-source', 'p0-interrogate-regressions', 'p02-regression-integrity', 'v22-regression',
    'p1-g7-ops-cutover', 'p1-g8-realmachine-acceptance', 'p04-migration-paths', 'p04-reconcile-import',
  ]) assert.ok(unit.includes('tests/ownclass-v22/' + name + '.test.mjs'), name);

  const single = (inputs, gates, runUnit = true) => inputs.map((input) => [[input], gates, runUnit]);
  const cases = [
    ...single([
      'packages/ownclass-l1/assets.mjs', 'packages/ownclass-l1/zip.mjs', 'packages/ownclass-l2/kernel.mjs',
      flow, 'packages/ownclass-l3/rollup.mjs', 'packages/ownclass-l3/run.mjs',
      'packages/ownclass-l4/classifier.mjs', 'packages/ownclass-l4/projections.mjs',
      'packages/contract/src/capability.ts',
      'packages/grading/src/grade.ts', 'packages/md-dsl/src/v2/parse.ts',
    ], storageAndBehavior),
    ...single([driver, driverManifest], driverGates),
    ...single(['packages/better-sqlite3/index.d.ts', 'packages/better-sqlite3/lib/other.js'], storage),
    ...single(['packages/better-sqlite3/fixtures/lib/index.js'], []),
    [[driverManifest, flow, driver, oldRollup, './' + driver], driverGates, true],
    [[driver, project, driverManifest], all, true],
    ...single(['apps/server/v22/server.mjs', 'packages/authority-store/v22/storage.mjs'], storage),
    ...single([model], [behavior]),
    ...single([
      oldRollup, 'packages/kernel-core/src/projection-policy.ts', 'packages/kernel-runtime/src/guard.ts',
      'packages/kernel-runtime/src/kernel-engine.ts', 'packages/kernel-runtime/src/v2a-subsystems.ts',
      'packages/kernel-runtime/src/kernel-lifecycle-ops.ts', 'packages/kernel-runtime/src/kernel-state-tables.ts',
      'packages/kernel-runtime/src/write-lock.ts',
    ], [legacy]),
    ...single([config], [routing, hygiene], false),
    ...single([fastBuild], [consumerRouting, l0Build, routing, hygiene]),
    ...single([fastTypecheck], [l0Build, hygiene], false),
    ...single(l0Types, [...storage, l0Build].sort()),
    ...single(runtimeTypes, [...storageAndBehavior, l0Build].sort()),
    ...single([registry, events], storageAndBehavior),
    ...single(['packages/ownclass-l0/other.js', 'packages/ownclass-l2/other.mjs'], storage),
    [[registry, events, ...runtimeTypes, './' + registry], [...storageAndBehavior, l0Build].sort(), true],
    [[fastBuild, fastTypecheck, l0Types[0], fastBuild], [...storage, consumerRouting, l0Build, routing, hygiene].sort(), true],
    ...single([
      'scripts/migrate-v3-to-v2_2.mjs', 'scripts/v22-migrator-paths.mjs', 'scripts/v22-migrator-protocols.mjs',
      'scripts/v22-migrator-reconcile.mjs', 'scripts/v22-migrator-reconcile-import.mjs', 'scripts/v22-migrator-runs-cognitive.mjs',
    ], [hygiene]),
    ...single([project, 'scripts/check-purity.mjs'], all),
    ...single([
      'scripts/mutant-assertion.mjs', 'scripts/mutant-targets.mjs', 'scripts/mutant-reporter.mjs',
      'scripts/mutant-audit.mjs', 'scripts/run-mutant-audit.mjs', behavior, legacy,
    ], all, false),
    ...single([
      'samples/qm/valid-04-七选五.md', 'samples/qm/valid-05-固定项排序.md',
      'samples/v2/练习样例.md', 'samples/v2/讲义样例.md', 'tests/ownclass-v22/fixtures/v3-golden-bundle.json',
      'ops/healthcheck.mjs', 'ops/hot-backup.mjs', 'ops/zip-and-patch.mjs', 'ops/cli.mjs', 'ops/cutover-8787.sh',
      'packages/kernel-runtime/src/sqlite-store.ts', 'packages/kernel-runtime/src/schema.sql',
    ], []),
    [[flow, model, oldRollup, config, flow], [...storageAndBehavior, legacy, routing, hygiene].sort(), true],
    [[oldRollup, project, flow, config], all, true],
    ...single([
      'samples/v2/练习推荐样例.md', 'packages/contract/src/capability.test.ts',
      'apps/web/src/styles/theme.css', 'README.md',
    ], [], false),
  ];
  for (const slice of [false, true]) {
    for (const [files, expected, runUnit] of cases) {
      await t.test((slice ? '--slice ' : '普通 ') + files.join(' + '), async () => {
        const plan = planChangedVerification(files, { cwd: repo, slice });
        const { nodes } = await buildChangedDagNodes(plan, { cwd: repo, concurrency: 2 });
        assert.equal(plan.runTestGates, expected.length > 0);
        const gates = nodes.filter((node) => node.id === 'test:gates');
        assert.equal(gates.length, expected.length ? 1 : 0);
        if (gates.length) {
          const [gate] = gates;
          assert.deepEqual(gate.deps, ['fast-build']);
          assert.equal(gate.cmd, process.execPath);
          assert.equal(gate.args[0], '--test');
        }
        assert.equal(plan.runUnit, runUnit);
        const units = nodes.filter((node) => node.id === 'test:unit:nobuild');
        assert.equal(units.length, runUnit ? 1 : 0);
        if (runUnit) {
          assert.deepEqual(units[0].deps, ['fast-build']);
          assert.equal(units[0].args[0], join(repo, 'scripts/run-unit-nobuild.mjs'));
        }
        const runtime = files.some(file => file === registry || file === events || runtimeTypes.includes(file));
        if (runtime) {
          const args = parseUnitArgs(units[0].args.slice(1));
          assert.deepEqual(discoverUnitFiles(args.cwd, args.includeAll), unit);
          const vitest = nodes.filter(node => node.id === 'test:vitest');
          assert.equal(vitest.length, 1);
          assert.deepEqual(vitest[0].deps, ['fast-build']);
          assert.ok(vitest[0].args.includes('--scope=packages') && vitest[0].args.includes('--changed'));
          assert.equal(plan.runTypecheck, files.some(file => runtimeTypes.includes(file)));
          assert.equal(plan.e2eMode, 'none');
        }
        if (files.includes(model) || files.includes(flow) || runtime) {
          const models = nodes.filter((node) => node.id === 'gate:models');
          assert.equal(models.length, 1);
          assert.deepEqual(models[0].deps, ['fast-build']);
        }
        if (files.includes(config)) assert.ok(nodes.some((node) => node.id === 'test:vitest'));
        if (files.some(file => file === fastBuild || file === fastTypecheck || l0Types.includes(file) || runtimeTypes.includes(file))) {
          assert.equal(plan.runTypecheck, true);
          const checks = nodes.filter(node => node.id === 'fast-typecheck');
          assert.equal(checks.length, 1);
          assert.ok(checks[0].deps.includes('fast-build') && checks[0].args.includes('--skip-built'));
        }
        if (files[0].startsWith('samples/')) assert.equal(plan.e2eMode, slice ? 'none' : 'all');
        if (files[0].startsWith('ops/')) {
          assert.deepEqual(plan.e2eFiles, ['tests/e2e/teacher-backup.test.mjs', 'tests/e2e/ops-hot-backup.test.mjs']);
        }
        if (plan.runTestGates) {
          assert.deepEqual(gates[0].args.slice(1).sort(), expected);
          assert.deepEqual((plan.gateFiles ?? all).toSorted(), expected);
        }
      });
    }
  }
});

test('P05 单改夹具、改名或混合修改时按直接使用者选门禁，保留完整单元池', async (t) => {
  const { cwd, write } = fixture(t);
  const prefix = 'tests/ownclass-v22/';
  const shared = prefix + 'fixtures/p05-contracts.mjs';
  const service = prefix + 'fixtures/p05-service-bench.mjs';
  const unrelated = prefix + 'fixtures/other/p05-contracts.mjs';
  const storageTest = 'tests/gates/p02-v22-storage.test.mjs';
  const events = 'packages/ownclass-l2/event-contracts.mjs';
  const registry = 'packages/ownclass-l0/registry.js';
  const modelTest = 'specs/tests/formal-statecharts.test.mjs';
  const auditInputs = ['scripts/audit-v22-erasure.mjs', 'scripts/v22-erasure-rules.mjs', 'scripts/v22-erasure-policy.json'];
  const unrelatedRule = 'scripts/v22-erasure-unused.mjs';
  const unit = ['contracts', 'ledger-storage', 'service', 'linked-boundaries', 'import-contracts']
    .map(name => prefix + 'p05-' + name + '.test.mjs');
  for (const file of [...unit, modelTest, shared, service, unrelated, events, registry, ...storageAndBehavior, legacy]) write(file);
  write(storageTest, "import '../ownclass-v22/fixtures/p05-contracts.mjs';");
  write(unit[0], "import './fixtures/p05-contracts.mjs';");
  write(unit[1], "import './fixtures/p05-contracts.mjs';");
  write(unit[2], "import './fixtures/p05-service-bench.mjs';");
  write(unit[3], "import '../../scripts/audit-v22-erasure.mjs';");
  for (const file of auditInputs) write(file, readFileSync(join(repo, file)));
  write(unrelatedRule);
  const all = gateTests(cwd);
  const pool = [modelTest, ...unit].sort();

  async function verify(files, gates, expectedPool = pool, deleted = []) {
    for (const slice of [false, true]) {
      await t.test((slice ? '--slice ' : '普通 ') + files.join(' + '), async () => {
        const inputs = collectChangedFiles(cwd, { files });
        assert.deepEqual(inputs.deletedFiles, deleted);
        const opts = { cwd, ...inputs, slice, concurrency: 2 };
        const plan = planChangedVerification(inputs.files, opts);
        const { nodes } = await buildChangedDagNodes(plan, opts);
        const runs = id => nodes.filter(node => node.id === id);
        assert.deepEqual(runs('fast-build').map(node => node.args[0]), [join(cwd, 'scripts/fast-build.mjs')]);
        assert.equal(plan.e2eMode, 'none');
        const runtime = files.includes(events) || files.includes(registry);
        const vitest = runs('test:vitest');
        assert.equal(vitest.length, runtime ? 1 : 0);
        if (runtime) {
          assert.deepEqual(vitest[0].deps, ['fast-build']);
          assert.ok(vitest[0].args.includes('--scope=packages'));
          assert.deepEqual(vitest[0].args.filter(arg => arg.startsWith('--files=')), ['--files=' + inputs.files.join(',')]);
        }
        for (const node of [...runs('test:unit:nobuild'), ...runs('test:gates')]) {
          assert.equal(node.cmd, process.execPath);
          assert.deepEqual(node.deps, ['fast-build']);
        }
        const units = runs('test:unit:nobuild');
        assert.equal(units.length, expectedPool.length ? 1 : 0);
        if (units.length) {
          assert.equal(units[0].args[0], join(cwd, 'scripts/run-unit-nobuild.mjs'));
          const args = parseUnitArgs(units[0].args.slice(1));
          assert.equal(args.cwd, cwd);
          assert.deepEqual(discoverUnitFiles(args.cwd, args.includeAll), expectedPool);
        }
        assert.deepEqual(runs('test:gates').map(node => node.args), gates.length ? [['--test', ...gates]] : []);
      });
    }
  }

  for (const file of [...unit, service, unrelated]) await verify([file], []);
  await verify([shared], [storageTest]);
  await verify([service, shared, './' + shared, unit[1]], [storageTest]);
  await verify([events, shared], storageAndBehavior);
  await verify([storageTest], all, []);
  for (const file of auditInputs) await verify([file], all);
  await verify([unrelatedRule], all, []);
  const moved = prefix + 'fixtures/revised.mjs';
  renameSync(join(cwd, shared), join(cwd, moved));
  await verify([shared, moved], [storageTest], pool, [shared]);
  renameSync(join(cwd, moved), join(cwd, shared));
  const movedRegistry = 'packages/ownclass-l0/renamed.js';
  renameSync(join(cwd, registry), join(cwd, movedRegistry));
  await verify([registry, movedRegistry], storageAndBehavior, pool, [registry]);
  renameSync(join(cwd, movedRegistry), join(cwd, registry));
  const renamed = prefix + 'p05-renamed.test.mjs';
  renameSync(join(cwd, unit[0]), join(cwd, renamed));
  await verify([unit[0], renamed], all, [modelTest, ...unit.slice(1), renamed].sort(), [unit[0]]);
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
    'scripts/v22-source-lexer.mjs', 'tools/oc-guard/v22_lexer.go', 'tools/oc-guard/v22_bindings.go',
    'scripts/v22-erasure-policy.json', 'scripts/v22-erasure-rules.mjs', 'tools/oc-guard/v22_erasure.go',
    'scripts/mutant-audit.mjs', 'scripts/mutant-reporter.mjs',
    'scripts/mutant-targets.mjs', 'scripts/mutant-runner.mjs', 'scripts/run-mutant-audit.mjs',
  ]) {
    assert.equal(planChangedVerification([file]).runTestGates, true, file);
  }
  assert.equal(planChangedVerification(['specs/verify-models.mjs']).runModels, true);
});

test('Q02 显式改动路径归一后按首次出现顺序传给 Vitest，每个文件只传一次', async () => {
  const flow = 'packages/ownclass-l3/flow.mjs';
  const grade = 'packages/grading/src/grade.ts';
  const gradeTest = 'packages/grading/src/grade.test.ts';
  const capabilityTest = 'packages/contract/src/capability.test.ts';
  const { pkgFiles } = classifyPackageTestFiles(repo);
  assert.ok(pkgFiles.includes(gradeTest) && pkgFiles.includes(capabilityTest));
  const cases = [
    [['./' + flow, grade, flow, gradeTest], [flow, grade, gradeTest]],
    [[gradeTest, capabilityTest, gradeTest, capabilityTest], [gradeTest, capabilityTest]],
  ];
  for (const slice of [false, true]) {
    for (const [files, expected] of cases) {
      const plan = planChangedVerification(files, { cwd: repo, source: 'explicit', slice });
      const expectedArg = '--files=' + expected.join(',');
      assert.deepEqual(plan.files, expected);
      assert.equal(plan.vitestFilesArg, expectedArg);
      const { nodes } = await buildChangedDagNodes(plan, { cwd: repo, concurrency: 2 });
      const vitest = nodes.filter((node) => node.id === 'test:vitest');
      assert.equal(vitest.length, 1);
      assert.equal(vitest[0].args[0], join(repo, 'scripts/run-vitest-all.mjs'));
      assert.deepEqual(vitest[0].args.filter((arg) => arg.startsWith('--files=')), [expectedArg]);
    }
  }
});
