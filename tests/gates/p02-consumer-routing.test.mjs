import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverNonBrowserE2eFiles, parseArgs as parseE2eArgs } from '../../scripts/run-e2e-nobuild.mjs';
import { discoverUnitFiles, parseUnitArgs } from '../../scripts/run-unit-nobuild.mjs';
import {
  buildChangedDagNodes, buildFullDagNodes, collectChangedFiles, executeDag,
  loadExternalTestInputGlobs, planChangedVerification, resolveE2eContract,
} from '../../scripts/run-verify-pipeline.mjs';
import { gateTests } from './fixtures/p02-test-inventory.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const ink = 'tests/e2e/kernel-ink-pad-and-frontend-decoupling.test.mjs';
const app = 'apps/web/src/App.tsx';
const driver = 'packages/ownclass-plugins/src/drivers/ink-artifact-driver.ts';
const kit = 'packages/kits/ink-kit/src/index.ts';
const cli = 'specs/statechart/cli.mjs';
const kernel = 'packages/ownclass-l2/kernel.mjs';
const loader = 'specs/statechart/live-ts-loader.mjs';
const command = ['--disable-warning=ExperimentalWarning', '--experimental-transform-types', cli, '--regression'];

async function changed(files, slice) {
  const opts = { cwd: repo, files, slice, concurrency: 4, bail: false };
  const inputs = collectChangedFiles(repo, opts);
  assert.deepEqual(inputs.deletedFiles, []);
  const { rootGlobs, webGlobs } = await loadExternalTestInputGlobs(repo);
  const { browserOwned } = await resolveE2eContract(repo);
  const plan = planChangedVerification(inputs.files, {
    cwd: repo, slice, source: inputs.source, deletedFiles: inputs.deletedFiles, baseRef: inputs.baseRef,
    rootExternalGlobs: rootGlobs, webExternalGlobs: webGlobs, browserOwnedE2eFiles: browserOwned,
  });
  const { nodes } = await buildChangedDagNodes(plan, opts);
  return { plan, nodes };
}

test('Q02 普通和切片增量都保留直接读取入口、内核及笔迹实现的定向 E2E', async (t) => {
  const all = discoverNonBrowserE2eFiles(repo);
  assert.ok(all.includes(ink));
  // 该 E2E 遍历 kernel 的 TS 文件及 portals 路径中含小写 routes 的 TS 文件，含命中的测试文件。
  const direct = [
    app, 'apps/web/src/portals/routes.ts', 'apps/web/src/portals/student-routes.tsx',
    'apps/web/src/portals/personal/routes.tsx', 'apps/web/src/portals/portal-root-routes.test.tsx',
    'apps/web/src/kernel/kernel-attempt-formatters.ts', 'apps/web/src/kernel/KernelAttemptWorkspace.tsx',
    'apps/web/src/kernel/__tests__/wave4-r5-concurrency.test.tsx', kit,
    'packages/kits/ink-kit/package.json', 'packages/kits/ink-kit/tsconfig.json',
  ];
  const serverInputs = [
    driver, 'packages/ownclass-plugins/src/index.ts', 'packages/ownclass-plugins/src/ink-png.ts',
    'packages/ownclass-plugins/package.json', 'packages/ownclass-plugins/tsconfig.json',
    'packages/kernel-core/src/index.ts', 'packages/kernel-core/src/jcs.ts',
    'packages/kernel-core/package.json', 'packages/kernel-core/tsconfig.json',
  ];
  const unrelated = [
    'apps/web/src/portals/PortalHost.tsx', 'apps/web/src/portals/PortalHost.test.tsx',
    'apps/web/src/portals/personal/PersonalRoutesMigration.test.tsx', 'packages/contract/src/capability.test.ts',
    'README.md',
  ];
  for (const slice of [false, true]) {
    const broad = slice ? 'targeted' : 'all';
    const cases = [
      ...direct.map((file) => [[file], 'targeted']),
      ...unrelated.map((file) => [[file], 'none']),
      ...serverInputs.map((file) => [[file], broad, slice]),
      [['packages/ownclass-plugins/src/drivers/annotation-artifact-driver.ts'], slice ? 'none' : 'all', slice],
      [['packages/kernel-core/src/rollup-policy.ts'], slice ? 'none' : 'all', slice],
      [[app, 'apps/server/v22/server.mjs'], broad, slice],
      [[app, kit, ink, './' + app], 'targeted'],
      [[app, 'tests/e2e/teacher-backup.test.mjs'], 'targeted', false, [ink, 'tests/e2e/teacher-backup.test.mjs']],
    ];
    for (const [files, mode, deferred = false, targets = [ink]] of cases) {
      await t.test((slice ? '--slice ' : '普通 ') + files.join(' + '), async () => {
        const { plan, nodes } = await changed(files, slice);
        const selected = mode === 'targeted' ? targets.toSorted() : [];
        assert.equal(plan.e2eMode, mode);
        assert.equal(plan.broadE2eDeferred, deferred);
        assert.deepEqual(plan.e2eFiles.toSorted(), selected);
        const runs = nodes.filter((node) => node.id === 'test:e2e:nobuild');
        assert.equal(runs.length, mode === 'none' ? 0 : 1);
        if (direct.includes(files[0])) {
          assert.ok(nodes.some((node) => node.id === 'test:vitest'));
          assert.equal(plan.browserAffected, files.some((file) => file.startsWith('packages/kits/ink-kit/')));
        }
        if (!runs.length) return;
        const [run] = runs;
        assert.equal(run.cmd, process.execPath);
        assert.equal(run.args[0], join(repo, 'scripts/run-e2e-nobuild.mjs'));
        const args = parseE2eArgs(run.args.slice(1));
        assert.equal(args.bail, false);
        if (mode === 'all') {
          assert.equal(args.files, null);
          assert.ok(run.deps.includes('fast-build'));
        } else {
          assert.deepEqual(run.deps, ['fast-build']);
          assert.deepEqual(args.files.toSorted(), selected);
          assert.equal(run.args.filter((arg) => arg.startsWith('--files=')).length, 1);
        }
      });
    }
  }
});

test('Q02 单改 L1 或共享包时，构建后的单元池仍执行状态图回归与严格检查', async () => {
  for (const slice of [false, true]) {
    for (const file of [
      'packages/ownclass-l1/assets.mjs', 'packages/ownclass-l1/zip.mjs', kernel,
      'packages/grading/src/grade.ts', 'packages/md-dsl/src/v2/parse.ts', 'packages/contract/src/capability.ts',
      'packages/grading/tsconfig.json', 'packages/md-dsl/tsconfig.json', 'packages/better-sqlite3/lib/index.js',
    ]) {
      const { plan, nodes } = await changed([file], slice);
      assert.equal(plan.runUnit, true, file);
      const unit = nodes.filter((node) => node.id === 'test:unit:nobuild');
      assert.equal(unit.length, 1, file);
      assert.deepEqual(unit[0].deps, ['fast-build'], file);
      assert.equal(unit[0].args[0], join(repo, 'scripts/run-unit-nobuild.mjs'));
      const args = parseUnitArgs(unit[0].args.slice(1));
      assert.ok(discoverUnitFiles(args.cwd, args.includeAll).includes('specs/tests/formal-statecharts.test.mjs'), file);
    }
  }
});

test('Q02 改动状态图加载器时，增量门禁只补一次读取它的调度测试', async (t) => {
  const consumer = 'tests/gates/p02-consumer-routing.test.mjs';
  const model = 'specs/verify-models.mjs';
  const all = gateTests(repo);
  const cases = [
    [['specs/statechart/engine.mjs'], []],
    [[loader], [consumer]],
    [[loader, model], [consumer, 'tests/gates/p03-mutant-behavior.test.mjs']],
    [[loader, 'scripts/run-verify-pipeline.mjs'], all],
  ];
  for (const slice of [false, true]) {
    for (const [files, expected] of cases) {
      await t.test((slice ? '--slice ' : '普通 ') + files.join(' + '), async () => {
        const { plan, nodes } = await changed(files, slice);
        const runs = (id) => nodes.filter((node) => node.id === id);
        assert.ok(plan.runStatechart && plan.runModels && plan.runUnit);
        assert.deepEqual(runs('gate:statechart').map((node) => node.args),
          [command.map((arg) => arg === cli ? join(repo, cli) : arg)]);
        assert.deepEqual(runs('gate:models').map((node) => node.args), [[join(repo, model)]]);
        assert.deepEqual(runs('test:unit:nobuild').map((node) => node.args[0]), [join(repo, 'scripts/run-unit-nobuild.mjs')]);
        for (const id of ['gate:statechart', 'gate:models', 'test:unit:nobuild', 'test:gates']) {
          for (const node of runs(id)) {
            assert.equal(node.cmd, process.execPath);
            assert.deepEqual(node.deps, ['fast-build']);
          }
        }
        assert.equal(plan.runTestGates, expected.length > 0);
        if (plan.runTestGates) assert.deepEqual((plan.gateFiles ?? all).toSorted(), expected);
        assert.deepEqual(runs('test:gates').map((node) => node.args), expected.length ? [['--test', ...expected]] : []);
      });
    }
  }
});

test('Q02 状态图在冷构建完成后运行，失败时跳过旧产物，重试时读取新产物', async (t) => {
  const { scripts } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  assert.equal(scripts['gate:statechart'], ['node', ...command].join(' '));
  for (const mode of ['全量', '普通', '--slice']) {
    await t.test(mode, async (subtest) => {
      const cwd = mkdtempSync(join(tmpdir(), 'oc-statechart-order-'));
      subtest.after(() => rmSync(cwd, { recursive: true, force: true }));
      const write = (name, source) => {
        mkdirSync(dirname(join(cwd, name)), { recursive: true });
        writeFileSync(join(cwd, name), source);
      };
      write('package.json', '{"type":"module"}');
      write('tests/gates/probe.test.mjs', '');
      // 只用正式加载器和调度器，临时 CLI 从共享包读出实际命中的构建代号。
      write(loader, readFileSync(join(repo, loader)));
      write(cli, [
        "import { appendFileSync } from 'node:fs';",
        "import { installLiveTsHooks } from './live-ts-loader.mjs';",
        'installLiveTsHooks();',
        "const dsl = await import('@tutor/md-dsl');",
        "const grading = await import('@tutor/grading');",
        "appendFileSync('selected', dsl.default + grading.default);",
      ].join('\n'));
      for (const pkg of ['md-dsl', 'grading']) write('packages/' + pkg + '/src/index.ts', 'export default "source";');
      write('scripts/fast-build.mjs', [
        "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
        "const generation = readFileSync('generation', 'utf8');",
        "if (generation === 'fail') process.exit(23);",
        "for (const pkg of ['md-dsl', 'grading']) {",
        "  const dir = 'packages/' + pkg + '/dist';",
        '  mkdirSync(dir, { recursive: true });',
        "  writeFileSync(dir + '/index.js', 'export default ' + JSON.stringify(generation));",
        '}',
      ].join('\n'));
      const opts = { cwd, concurrency: 4, bail: false, quiet: true, slice: mode === '--slice' };
      const { nodes } = mode === '全量' ? await buildFullDagNodes(opts)
        : await buildChangedDagNodes(planChangedVerification([kernel, 'packages/grading/src/grade.ts'], opts), opts);
      const chain = nodes.filter((node) => node.id === 'fast-build' || node.id === 'gate:statechart');
      assert.deepEqual(chain.map((node) => node.id).sort(), ['fast-build', 'gate:statechart']);
      const check = chain.find((node) => node.id === 'gate:statechart');
      assert.equal(check.cmd, process.execPath);
      assert.deepEqual(check.args, command.map((arg) => arg === cli ? join(cwd, cli) : arg));
      write('generation', 'A');
      const cold = await executeDag(chain, opts);
      write('generation', 'fail');
      const failed = await executeDag(chain, opts);
      write('generation', 'B');
      const retried = await executeDag(chain, opts);
      assert.equal(cold.ok, true, JSON.stringify(cold.failures));
      assert.deepEqual(failed.failures.map((item) => [item.id, item.code]), [['fast-build', 23]]);
      assert.equal(failed.results.find((item) => item.id === 'gate:statechart').status, 'skipped');
      assert.equal(retried.ok, true, JSON.stringify(retried.failures));
      assert.equal(readFileSync(join(cwd, 'selected'), 'utf8'), 'AABB');
      assert.deepEqual(check.deps, ['fast-build']);
    });
  }
});
