import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { globSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createV22Project, entryFiles, requiredSources, sourceFiles, writeSource,
} from './fixtures/p02-v22-project.mjs';

const repo = new URL('../../', import.meta.url);

function scanBoth(bin, root) {
  const reports = [];
  for (const [tool, args] of [
    [process.execPath, ['scripts/v22-guard.mjs', root]],
    [bin, ['--v22', root]],
  ]) {
    const result = spawnSync(tool, args, { cwd: repo, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.ok([0, 1].includes(result.status), `${tool} ${root}\n${result.stderr}\n${result.stdout}`);
    const report = JSON.parse(result.stdout);
    reports.push({ tool, report, status: result.status });
  }
  for (const { tool, report, status } of reports) {
    assert.ok(Array.isArray(report.files) && Array.isArray(report.violations), tool);
    assert.equal(status, report.violations.length ? 1 : 0, tool);
    assert.equal(report.scanned, report.files.length, tool);
    assert.equal(report.files.length, new Set(report.files).size, tool);
    for (const issue of report.violations) {
      assert.ok(Number.isSafeInteger(issue.line) && issue.line > 0, tool);
      assert.ok(Number.isSafeInteger(issue.column) && issue.column > 0, tool);
      assert.ok(issue.fix?.trim(), tool);
    }
  }
  assert.deepEqual(reports[0].report, reports[1].report);
  return reports[0].report;
}

function checkBoth(bin, root, expected) {
  const report = scanBoth(bin, root);
  assert.equal(report.reason, expected?.reason ?? '');
  assert.deepEqual(report.files.toSorted(), sourceFiles.filter((file) => file !== expected?.removed));
  assert.deepEqual(report.violations.map(({ reason, file }) => [reason, file]),
    expected ? [[expected.reason, expected.file]] : []);
  return report.violations[0];
}

test('Q01 两套门禁在同一最小工程上独立检查真实入口、旧包、旧表和分层', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'oc-p02-guard-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, process.platform === 'win32' ? 'oc-guard.exe' : 'oc-guard');
  execFileSync('go', ['build', '-buildvcs=false', '-o', bin, '.'], { cwd: new URL('tools/oc-guard/', repo) });

  await t.test('真实项目中的两套扫描清单一致，含所有生产入口，存量违规逐项保留', () => {
    const cwd = fileURLToPath(repo);
    const dirs = Object.keys(requiredSources).filter((d) => !d.startsWith('apps/web/')).concat('apps/web/src');
    const production = dirs.flatMap((dir) => globSync(dir + '/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}', { cwd }))
      .map((f) => f.replaceAll('\\', '/'))
      .filter((f) => !/\/(?:node_modules|dist|tests?|__tests__|fixtures|__fixtures__|__mocks__|__snapshots__)\/|\.(?:test|spec|d)\./.test(f));
    const report = scanBoth(bin, cwd);
    const selected = new Set(report.files);
    assert.deepEqual(production.filter((file) => !selected.has(file)), []);
    assert.deepEqual(report.files.filter((file) => /\.(?:test|spec)\.|\/(?:dist|tests?|__tests__)\//.test(file)), []);
    assert.deepEqual(report.violations.filter((v) => v.reason === 'EMPTY'), []);
    t.diagnostic(`独立列出 ${production.length} 个生产源文件，双栈报告 ${report.violations.length} 处违规`);
  });

  const root = join(tmp, 'project');
  createV22Project(root);
  for (const dir of Object.keys(requiredSources)) {
    for (const ignored of ['probe.test.ts', 'probe.spec.tsx', '__tests__/helper.js', 'dist/bundle.js']) {
      writeSource(root, `${dir}/${ignored}`, "import '@ownclass/web-sdk';\n");
    }
  }
  writeSource(root, 'scripts/migrate-v3-to-v2_2.mjs', "source.prepare('SELECT * FROM host_students');\n");
  writeSource(root, 'packages/ownclass-l1/assets.mjs', "// import '@ownclass/web-sdk';\nexport const version = 22;\n");
  writeSource(root, 'packages/ownclass-l2/kernel.mjs', "import '@ownclass/l1';\n");
  writeSource(root, 'apps/server/v22/server.mjs', "db.prepare('SELECT * FROM memberships');\n");
  checkBoth(bin, root);

  await t.test('出现多处错误时保留完整清单，也要检查门户和内核之外的前端调用', () => {
    const cases = [
      ['apps/web/src/lib/extra-adapter.ts', 'LEGACY', "import '@ownclass/web-sdk';"],
      ['apps/server/v22/routes.mjs', 'HOST_TABLE', "db.prepare('SELECT * FROM host_students');"],
      ['packages/ownclass-l0/backwards.ts', 'REVERSE', "import '@ownclass/l4';"],
    ];
    for (const [file, , code] of cases) writeSource(root, file, code);
    try {
      const result = scanBoth(bin, root);
      assert.deepEqual(result.files.toSorted(), [...sourceFiles, ...cases.map(([file]) => file)].sort());
      assert.deepEqual(result.violations.map(({ file, reason }) => [file, reason]).sort(),
        cases.map(([file, reason]) => [file, reason]).sort());
    } finally {
      for (const [file] of cases) unlinkSync(join(root, file));
    }
    checkBoth(bin, root);
  });

  const requiredPaths = [
    ...Object.entries(requiredSources).map(([dir, name]) => [dir, `${dir}/${name}`]),
    ...entryFiles.map((file) => [file, file]),
  ];
  for (const [target, source] of requiredPaths) {
    await t.test(`必扫位置缺少业务源码 ${target}`, () => {
      const original = readFileSync(join(root, source));
      unlinkSync(join(root, source));
      try {
        checkBoth(bin, root, { reason: 'EMPTY', file: target, removed: source });
      } finally {
        writeSource(root, source, original);
      }
      checkBoth(bin, root);
    });
  }

  const l0 = 'packages/ownclass-l0/registry.js';
  const l2 = 'packages/ownclass-l2/kernel.mjs';
  const portal = 'apps/web/src/portals/PortalHost.tsx';
  const server = 'apps/server/v22/server.mjs';
  const mutations = [
    ['HOST_TABLE', server, "db.prepare('SELECT id FROM /* see index */ host_students');", 'sql', 'host_students'],
    ['HOST_TABLE', server, "db.prepare('SELECT p.id FROM people p, host_students h WHERE h.id = p.id');", 'sql', 'host_students'],
    ['HOST_TABLE', server, "const table = 'host_students'; db.prepare(`SELECT id FROM ${table}`);", 'sql', 'host_students'],
    ['HOST_TABLE', server, `db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_students'");`,
      'sql', 'host_students'],
    [null, server, `db.prepare("SELECT id FROM people WHERE name = 'host_status'");`],
    [null, server, "db.prepare('SELECT id FROM people ORDER BY name, host_status');"],
    [null, server, "db.prepare('SELECT id FROM people /* JOIN host_students ON 1 */');"],
    [null, server, "const label = 'host_status'; db.prepare(`SELECT id FROM people WHERE name = '${label}'`);"],
    [null, l2, "import\u00a0* as 资源 from '../ownclass-l1/assets.mjs';"],
    ['LEGACY', portal, "import * as 旧端 from '@ownclass/web-sdk';", 'runtime'],
    ['LEGACY', portal, "import type * as 旧端 from '@ownclass/web-sdk';", 'type'],
    ['LEGACY', portal, "import\u00a0* as legacy from '@ownclass/web-sdk';", 'runtime'],
    ['REVERSE', l2, "import * as 流程 from '../ownclass-l3/flow.mjs';", 'runtime'],
    ['LEGACY', portal, "const core = require('@ownclass/web-sdk').createClient();", 'runtime'],
    ['LEGACY', portal, "type Client = import('@ownclass/web-sdk').Client;", 'type'],
    ['LEGACY', portal, "type Module = typeof import('@ownclass/web-sdk');", 'type'],
    ['LEGACY', 'apps/server/v22/server.mjs', "export * from '../../../scripts/v22-migrator-protocols.mjs';", 'runtime'],
    ['LEGACY', 'packages/ownclass-l1/assets.mjs', "import '../../scripts/migrate-v2-assets.mjs';", 'runtime'],
    ['REVERSE', l0, "export type * from '@ownclass/authority-store/v22';", 'type'],
    ['REVERSE', l0, "import '../authority-store/v22/storage.mjs';", 'runtime'],
    ['REVERSE', l0, "require('better-sqlite3');", 'runtime'],
    ['REVERSE', l0, "import '@ownclass/server';", 'runtime'],
    ['REVERSE', l0, "export * from '@ownclass/server/v22';", 'runtime'],
    ['LEGACY', 'apps/web/src/portals/PortalHost.tsx', "import { client } from '@ownclass/web-sdk';"],
    ['LEGACY', 'apps/web/src/portals/clients/v22-client-services.ts', "import type { RunId } from '@learning-kernel/core';"],
    ['LEGACY', 'apps/web/src/kernel/KernelAttemptWorkspace.tsx', "export * from '@learning-kernel/runtime';"],
    ['LEGACY', 'apps/web/src/features/ink/PaperEditor.tsx', "import '@ownclass/annotation-store';"],
    ['LEGACY', 'apps/web/src/v22/v22-portal-client.ts', "const load = () => import('@ownclass/cognitive-core');"],
    ['LEGACY', 'apps/web/src/App.tsx', "import '@ownclass/plugins';"],
    ['LEGACY', 'apps/web/src/main.tsx', "import '../../../packages/ownclass-web-sdk/src/index.js';"],
    ['LEGACY', 'packages/workspace-shell/src/core/index.ts', "import type { RunId } from '@learning-kernel/core';"],
    ['LEGACY', 'packages/kits/ink-kit/src/index.ts', "import '@ownclass/web-sdk';"],
    ['LEGACY', 'apps/server/v22/server.mjs', "import '../src/portal-compat-routes.js';"],
    ['HOST_TABLE', 'apps/server/v22/server.mjs', "db.prepare('SELECT id FROM host_students').all();"],
    ['HOST_TABLE', 'apps/server/v22/server.mjs', 'db.exec(`UPDATE "host_kv_prefs" SET value = NULL`);'],
    ['HOST_TABLE', 'packages/authority-store/v22/storage.mjs', "db.prepare('SELECT * FROM host_memo_client_keys');"],
    ['HOST_TABLE', 'packages/ownclass-l2/kernel.mjs', "db.exec('DELETE FROM host_course_items');"],
    ['REVERSE', 'packages/ownclass-l2/kernel.mjs', "import '@ownclass/workspace-shell';"],
    ['REVERSE', 'packages/ownclass-l4/projections.mjs', "import '../../apps/server/v22/server.mjs';"],
    ['REVERSE', 'apps/web/src/kernel/KernelAttemptWorkspace.tsx', "import '../../../../packages/authority-store/v22/storage.mjs';"],
  ];
  for (let from = 0; from < 4; from++) {
    const dir = `packages/ownclass-l${from}`;
    for (let to = from + 1; to <= 4; to++) {
      mutations.push(['REVERSE', `${dir}/${requiredSources[dir]}`, `import '@ownclass/l${to}';`]);
    }
  }
  for (const [reason, file, input, kind, expectedTarget] of mutations) {
    await t.test(`${file} ${input}`, () => {
      const original = readFileSync(join(root, file));
      writeSource(root, file, input + '\n');
      try {
        const issue = checkBoth(bin, root, reason && { reason, file });
        if (kind) {
          const target = expectedTarget ?? input.split("'")[1];
          assert.deepEqual([issue.target, issue.kind, issue.line, issue.column], [target, kind, 1, input.indexOf(target) + 1]);
          if (kind === 'sql') assert.equal(issue.exitPackage, 'P13');
        }
      } finally {
        writeSource(root, file, original);
      }
      checkBoth(bin, root);
    });
  }
});
