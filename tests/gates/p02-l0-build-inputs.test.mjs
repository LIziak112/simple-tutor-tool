import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { BUILD_TARGETS, runFastBuild } from '../../scripts/fast-build.mjs';
import { TYPECHECK_TARGETS, runFastTypecheck } from '../../scripts/fast-typecheck.mjs';
import { buildChangedDagNodes, buildFullDagNodes, planChangedVerification } from '../../scripts/run-verify-pipeline.mjs';

const layer = 'packages/ownclass-l0/';
const consumers = ['authority-store', 'workspace-shell', 'annotation-store'];
const packages = ['kernel-core', 'contract', ...consumers];
const web = 'web:kernel';
const manifest = (types) => JSON.stringify({
  name: '@ownclass/l0', version: '1.0.0', type: 'module', types,
  exports: { '.': { types, default: './registry.js' } },
});
const inputs = {
  'package.json': manifest('./index.d.ts'),
  'index.d.ts': "export type { ActorOpaqueId } from './contracts.js';",
  'contracts.ts': "export type { ActorOpaqueId } from './contracts-primitives.js';",
  'contracts-primitives.ts': "export type ActorOpaqueId = import('./ids/actor.js').Id;",
  'ids/actor.d.ts': 'export type Id = string;',
  'alternate.d.ts': 'export type ActorOpaqueId = number;',
  'registry.js': 'export const registry = {};',
};

// 只替换编译器。记录实际启动的项目，产物保留原有的类型引用，避免靠改写下游声明使缓存失效。
const compiler = String.raw`
  const fs = require('node:fs');
  const path = require('node:path');
  const args = process.argv.slice(2);
  const config = args[args.findIndex(a => a === '-p' || a === '--project') + 1];
  const noEmit = args.includes('--noEmit');
  const project = path.relative('.', config).split(path.sep).join('/');
  fs.appendFileSync('calls', (noEmit ? 'check ' : 'build ') + project + '\n');
  if (args.includes('--tsBuildInfoFile')) fs.writeFileSync(args[args.indexOf('--tsBuildInfoFile') + 1], '{}');
  if (!noEmit) {
    const dir = path.dirname(config);
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist/index.d.ts'), fs.readFileSync(path.join(dir, 'src/index.ts')));
  }
`;

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'oc-p02-l0-inputs-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function write(file, text) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  }
  write('package.json', JSON.stringify({ private: true, workspaces: ['packages/*', 'apps/web'] }));
  write('tsconfig.base.json', '{}');
  write('node_modules/typescript/package.json', '{"name":"typescript","type":"commonjs"}');
  write('node_modules/typescript/bin/tsc', compiler);
  for (const [file, text] of Object.entries(inputs)) write(layer + file, text);
  for (const id of packages) {
    const dir = 'packages/' + id;
    const dep = id === 'annotation-store' ? '@ownclass/authority-store' : consumers.includes(id) ? '@ownclass/l0' : null;
    write(dir + '/package.json', JSON.stringify({
      name: '@ownclass/' + id, types: './dist/index.d.ts', dependencies: dep ? { [dep]: '1.0.0' } : {},
    }));
    write(dir + '/tsconfig.json', '{"compilerOptions":{"outDir":"dist"},"include":["src"]}');
    write(dir + '/src/index.ts', dep ? "export type { ActorOpaqueId } from '" + dep + "';" : 'export type Label = string;');
  }
  write('packages/kernel-core/tsconfig.typecheck.json', '{"extends":"./tsconfig.json"}');
  write('apps/web/package.json', '{"name":"web","dependencies":{"@ownclass/workspace-shell":"1.0.0"}}');
  write('apps/web/tsconfig.kernel.json', '{"include":["src/kernel"]}');
  write('apps/web/src/kernel/id.ts', "export type { ActorOpaqueId } from '@ownclass/workspace-shell';");
  return { cwd, write };
}

test('Q02 L0 类型变动只重查直接和间接使用它的项目，恢复后仍可复用缓存', async (t) => {
  const { cwd, write } = fixture(t);
  const buildTargets = BUILD_TARGETS.filter(({ id }) => packages.includes(id));
  const checkTargets = TYPECHECK_TARGETS.filter(({ id }) => packages.includes(id) || id === web);
  assert.deepEqual(buildTargets.map(t => t.id).sort(), packages.toSorted());
  assert.deepEqual(checkTargets.map(t => t.id).sort(), [...packages, web].sort());

  async function verify(name, mode, active, started, skipBuilt = false) {
    await t.test(name + ' ' + mode, async () => {
      const build = mode === 'build';
      const targets = build ? buildTargets : checkTargets;
      const run = build ? runFastBuild : runFastTypecheck;
      write('calls', '');
      const result = await run({ cwd, targets, skipBuilt, concurrency: 1, quiet: true });
      const calls = readFileSync(join(cwd, 'calls'), 'utf8').split('\n').filter(Boolean).sort();
      const expected = targets.filter(target => started.includes(target.id));
      assert.deepEqual({
        failures: result.failures, ok: result.ok, calls,
        results: result.results.map(r => [r.id, r.code, r.skipped]).sort(),
      }, {
        failures: [], ok: true, calls: expected.map(target => mode + ' ' + target.tsconfig).sort(),
        results: active.map(id => [id, 0, !started.includes(id)]).sort(),
      });
    });
  }

  async function both(name, changed) {
    await verify(name, 'build', packages, changed.filter(id => id !== web));
    await verify(name, 'check', [...packages, web], changed);
  }

  await both('首次执行', [...packages, web]);
  await both('未改动', []);
  const changes = [
    ['index.d.ts', 'export type ActorOpaqueId = number;'],
    ['contracts-primitives.ts', 'export type ActorOpaqueId = number;'],
    // 同名 .ts 的解析优先于 .d.ts，移除后重新使用原声明。
    ['ids/actor.ts', 'export type Id = number;'],
    ['package.json', manifest('./alternate.d.ts')],
  ];
  for (const [file, text] of changes) {
    write(layer + file, text);
    await both('变动 ' + file, [...consumers, web]);
    if (Object.hasOwn(inputs, file)) write(layer + file, inputs[file]);
    else unlinkSync(join(cwd, layer, file));
    await both('恢复 ' + file, [...consumers, web]);
  }
  await both('恢复后再次执行', []);
  write(layer + 'index.d.ts', 'export type ActorOpaqueId = boolean;');
  await verify('先构建', 'build', packages, consumers);
  await verify('跳过已构建的包，仍核前端间接引用', 'check', ['kernel-core', web], [web], true);
});

test('Q02 全量、普通和切片都在快建后才能跳过已构建的类型目标', async (t) => {
  const { cwd, write } = fixture(t);
  write('tests/gates/probe.test.mjs', "throw new Error('只允许组装计划');");
  for (const mode of ['全量', '普通', '切片']) {
    const opts = { cwd, concurrency: 1, slice: mode === '切片' };
    const { nodes } = mode === '全量'
      ? await buildFullDagNodes(opts)
      : await buildChangedDagNodes(planChangedVerification([layer + 'index.d.ts'], opts), opts);
    const check = nodes.find(node => node.id === 'fast-typecheck');
    assert.ok(nodes.some(node => node.id === 'fast-build'), mode);
    assert.ok(check?.deps.includes('fast-build') && check.args.includes('--skip-built'), mode);
  }
});
