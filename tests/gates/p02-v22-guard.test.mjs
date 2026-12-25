import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { globSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { checkStructuralRedlines } from '../../scripts/check-structural-redlines.mjs';
import { contextBatches } from './fixtures/p02-v22-contexts.mjs';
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

function prepareGuard(t) {
  const tmp = mkdtempSync(join(tmpdir(), 'oc-p02-guard-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, process.platform === 'win32' ? 'oc-guard.exe' : 'oc-guard');
  execFileSync('go', ['build', '-buildvcs=false', '-o', bin, '.'], { cwd: new URL('tools/oc-guard/', repo) });
  const root = join(tmp, 'project');
  createV22Project(root);
  return { bin, root };
}

test('Q01 两套门禁在同一最小工程上独立检查真实入口、旧包、旧表和分层', async (t) => {
  const { bin, root } = prepareGuard(t);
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
  function checkMutation(reason, file, input, kind, target = input.split("'")[1], anchor = target) {
    const original = readFileSync(join(root, file));
    writeSource(root, file, input + '\n');
    try {
      const issue = checkBoth(bin, root, reason && { reason, file });
      if (kind) {
        assert.ok(input.includes(anchor), input);
        const lines = input.slice(0, input.indexOf(anchor)).split('\n');
        assert.deepEqual([issue.target, issue.kind, issue.line, issue.column],
          [target, kind, lines.length, lines.at(-1).length + 1]);
        if (kind === 'sql') assert.equal(issue.exitPackage, 'P13');
        if (reason === 'LEGACY' && file === portal) assert.equal(issue.exitPackage, 'P23');
      }
    } finally {
      writeSource(root, file, original);
      checkBoth(bin, root);
    }
  }
  for (const mutation of mutations) {
    const [, file, input] = mutation;
    await t.test(`${file} ${input}`, () => checkMutation(...mutation));
  }

  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE host_students(id TEXT PRIMARY KEY);
    INSERT INTO host_students VALUES ('legacy');
    CREATE TABLE fresh(id TEXT, host_status TEXT);
    INSERT INTO fresh VALUES ('new', 'ok');
    CREATE TABLE people(id TEXT);
    INSERT INTO people VALUES ('person');
  `);
  // 同一段函数交给 SQLite 执行和两套门禁扫描。拼接表名定位到首段字面量。
  const queries = [
    ['模板中拼接本地常量', (db) => {
      const prefix = 'host_';
      return db.prepare(`SELECT id FROM ${prefix + 'students'}`).all();
    }, ['legacy'], 'host_'],
    ['模板中拼接字面量', (db) => db.prepare(`SELECT id FROM ${'host_' + 'students'}`).all(),
      ['legacy'], 'host_'],
    ['目录按表名列表筛选', (db) => db.prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('host_students','nothing')"
    ).all(), ['host_students'], 'host_students'],
    ['目录按排序规则比较表名', (db) => db.prepare(
      "SELECT name FROM sqlite_schema WHERE name COLLATE NOCASE = 'host_students'"
    ).all(), ['host_students'], 'host_students'],
    ['目录第二个绑定值是旧表', (db) => db.prepare(
      'SELECT name FROM sqlite_schema WHERE name IN (?,?)'
    ).all('nothing', 'host_students'), ['host_students'], 'host_students'],
    ['目录用括号包住表名列', (db) => db.prepare(
      "SELECT s.name FROM sqlite_schema s WHERE (s.name) IN ('host_students')"
    ).all(), ['host_students'], 'host_students'],
    ['目录用括号包住表名常量', (db) => db.prepare(
      "SELECT s.name FROM sqlite_schema s WHERE s.name = ('host_students')"
    ).all(), ['host_students'], 'host_students'],
    ['目录用括号包住两个绑定参数', (db) => db.prepare(
      'SELECT s.name FROM sqlite_schema s WHERE s.name IN ((?), (?))'
    ).all('fresh', 'host_students'), ['fresh', 'host_students'], 'host_students'],
    ['目录只筛选新表', (db) => db.prepare(
      'SELECT name FROM sqlite_schema WHERE name IN (?,?)'
    ).all('nothing', 'fresh'), ['fresh']],
    ['普通列按列表筛选', (db) => db.prepare("SELECT id FROM people WHERE id IN ('host_students','person')").all(),
      ['person']],
    ['普通列绑定旧表同名的值', (db) => db.prepare('SELECT id FROM people WHERE id IN (?,?)').all('person', 'host_students'),
      ['person']],
    ['普通列比较不同值', (db) => db.prepare("SELECT id FROM fresh WHERE host_status IS DISTINCT FROM 'host_status'").all(),
      ['new']],
    ['普通列判断相等', (db) => db.prepare("SELECT host_status IS NOT DISTINCT FROM 'host_status' FROM fresh").all(),
      [0]],
    ['拼接结果只作查询值', (db) => db.prepare(`SELECT id FROM fresh WHERE id <> '${'host_' + 'students'}'`).all(),
      ['new']],
    ['旧表只在注释和示例文案中出现', (db) => db.prepare(
      "SELECT '示例 SELECT * FROM host_students' FROM fresh /* JOIN host_students */"
    ).all(), ['示例 SELECT * FROM host_students']],
  ];
  for (const [title, query, rows, anchor] of queries) {
    await t.test(`SQLite ${title}`, () => {
      assert.deepEqual(query(db).map((row) => Object.values(row)[0]).sort(), rows);
      const input = `export const query = ${query};`;
      if (anchor) checkMutation('HOST_TABLE', server, input, 'sql', 'host_students', anchor);
      else checkMutation(null, server, input);
    });
  }

  const sdk = '@ownclass/web-sdk';
  for (const [kind, input] of [
    ['type', "export type 拉取 = () => import('@ownclass/web-sdk').PublicRunSpec;"],
    ['type', "export type 键 = keyof import('@ownclass/web-sdk').PublicRunSpec;"],
    ['type', "export type 条件<T> = T extends string ? import('@ownclass/web-sdk').PublicRunSpec : never;"],
    ['type', "import type 旧端 = require('@ownclass/web-sdk'); export type 试卷 = 旧端.PublicRunSpec;"],
    ['type', "type T<X> = X extends { name: string } ? import('@ownclass/web-sdk').Foo : never;"],
    ['type', "type T = { cb: () => import('@ownclass/web-sdk').Foo };"],
    ['type', "interface T { cb: () => import('@ownclass/web-sdk').Foo }"],
    ['type', "declare const cb: (n: number) => import('@ownclass/web-sdk').Foo;"],
    ['runtime', "export const 拉取 = () => import('@ownclass/web-sdk').then(旧端 => 旧端.createClient());"],
    ['runtime', "export const 创建 = () => require('@ownclass/web-sdk').createClient();"],
    ['runtime', "const x = { cb: () => import('@ownclass/web-sdk').then(m => m.default) };"],
    ['runtime', "const y = { cb: () => import('@ownclass/web-sdk') };"],
  ]) {
    await t.test(`TypeScript ${input}`, () => {
      const emitted = ts.transpileModule(input, {
        fileName: portal, reportDiagnostics: true,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      assert.deepEqual(emitted.diagnostics, []);
      assert.equal(emitted.outputText.includes(sdk), kind === 'runtime', emitted.outputText);
      checkMutation('LEGACY', portal, input, kind, sdk);
    });
  }

  for (const [title, ...batch] of contextBatches()) {
    await t.test(title, async (t) => {
      const originals = batch.map(({ file }) => [file, readFileSync(join(root, file))]);
      try {
        for (const { file, source } of batch) writeSource(root, file, source);
        const report = scanBoth(bin, root);
        assert.deepEqual(report.files.toSorted(), sourceFiles);
        const issues = report.violations.map(({ fix, ...issue }) => issue);
        let checked = 0;
        for (const { file, cases } of batch) {
          for (const { input, start, end, expected } of cases) {
            const actual = issues.filter((v) => v.file === file && v.line >= start && v.line < end);
            checked += actual.length;
            await t.test(`${file}:${start} ${input.replace(/\s+/g, ' ')}`, () => assert.deepEqual(actual, expected));
          }
        }
        assert.equal(checked, issues.length, '不得在样本以外产生额外诊断');
        assert.equal(report.reason, issues[0]?.reason ?? '');
      } finally {
        for (const [file, original] of originals) writeSource(root, file, original);
        checkBoth(bin, root);
      }
    });
  }
});

test('Q02 两套静态门禁按库和外键列核对擦除登记', async (t) => {
  const { bin, root } = prepareGuard(t);
  writeSource(root, 'apps/server/v22/server.mjs',
    'function resolveRequestActor(req) { transport(req, {}) } createServer(req => transport(req, {}));');
  writeSource(root, 'apps/server/v22/portal-routes.mjs', 'function handleRestRoute(req) { resolveRequestActor(req) }');
  writeSource(root, 'packages/ownclass-l4/session.mjs',
    'export function transport(req) { if (req.headers.origin !== req.headers.host) throw Error() }');
  const schema = `
    CREATE TABLE principals(id TEXT PRIMARY KEY, badge TEXT UNIQUE);
    CREATE TABLE admin_principals(principal_id TEXT PRIMARY KEY REFERENCES principals(id));
    INSERT INTO principals VALUES ('p1', 'blue');
    INSERT INTO admin_principals VALUES ('p1');
  `;
  const locations = [
    ['workspace', 'apps/server/v22', 'PURGE_ROWS'],
    ['authority', 'packages/authority-store/v22', 'RETAIN_AUTHORITY'],
  ];
  const policyFile = 'scripts/v22-erasure-policy.json';
  const { events, pools } = JSON.parse(readFileSync(new URL(policyFile, repo), 'utf8'));
  const columns = {};
  for (const [store, dir, action] of locations) {
    // 被引用的表放在排序靠后的文件中，避免扫描顺序掩盖跨文件漏检。
    writeSource(root, `${dir}/z-schema.mjs`, 'db.exec(`' + schema + '`);');
    columns[`${store}.principals.id`] = { action, reason: '合成主体表' };
    columns[`${store}.admin_principals.principal_id`] = { action, reason: '合成管理成员表' };
  }
  writeSource(root, policyFile, JSON.stringify({ columns, events, pools }));
  function checkColumns(expected) {
    const nodeIssues = checkStructuralRedlines(root);
    const go = spawnSync(bin, ['--fast-hook', '--root', root], { encoding: 'utf8' });
    assert.ifError(go.error);
    assert.equal(go.signal, null);
    assert.equal(go.status, expected.length ? 1 : 0, go.stderr);
    const goIssues = [...go.stderr.matchAll(/^\s*-\s+(.+)$/gm)].map(([, issue]) => issue);
    for (const issues of [nodeIssues, goIssues]) {
      assert.deepEqual(issues.map((issue) => {
        const hit = issue.match(/\[UNREGISTERED_ERASURE_COLUMN\] (\S+)\. Fix:/);
        assert.ok(hit, issue);
        return hit[1];
      }).sort(), expected);
    }
  }
  checkColumns([]);
  const probes = [
    ['直接引用主体', `
      CREATE TABLE inbox(recipient TEXT REFERENCES principals(id));
      INSERT INTO inbox VALUES ('p1');
    `, ['inbox.recipient']],
    ['通过管理成员引用主体', `
      CREATE TABLE inbox(recipient TEXT REFERENCES admin_principals(principal_id));
      INSERT INTO inbox VALUES ('p1');
    `, ['inbox.recipient']],
    ['多级外键、隐式主键和列名大小写', `
      CREATE TABLE z_relay(ticket TEXT PRIMARY KEY REFERENCES ADMIN_PRINCIPALS);
      CREATE TABLE inbox(Recipient TEXT, FOREIGN KEY(recipient) REFERENCES z_relay(TICKET));
      INSERT INTO z_relay VALUES ('p1');
      INSERT INTO inbox VALUES ('p1');
    `, ['inbox.Recipient', 'z_relay.ticket']],
    ['按复合主键顺序匹配主体列', `
      CREATE TABLE pairs(principal_id TEXT REFERENCES principals(id), tag TEXT, PRIMARY KEY(tag, principal_id));
      CREATE TABLE inbox(category TEXT, recipient TEXT, FOREIGN KEY(category, recipient) REFERENCES pairs);
      INSERT INTO pairs VALUES ('p1', 'red');
      INSERT INTO inbox VALUES ('red', 'p1');
    `, ['inbox.recipient', 'pairs.principal_id']],
    ['普通唯一列和角色说明不代表主体', `
      CREATE TABLE inbox(recipient TEXT REFERENCES principals(badge), grader_id TEXT, actor_role TEXT, member_count INTEGER);
      INSERT INTO inbox(recipient) VALUES ('blue');
    `, []],
    ['主体列别名保留原拼写', `
      CREATE TABLE samples(member_id TEXT, authorId TEXT, REVIEWER_ID TEXT, AcToR_OpAqUe_iD TEXT);
      INSERT INTO samples VALUES ('p1', 'p1', 'p1', 'p1');
    `, ['samples.AcToR_OpAqUe_iD', 'samples.REVIEWER_ID', 'samples.authorId', 'samples.member_id']],
    ['循环外键引用主体', `
      CREATE TABLE relay(code TEXT PRIMARY KEY REFERENCES circle(code));
      CREATE TABLE circle(code TEXT PRIMARY KEY REFERENCES relay(code) REFERENCES principals(id));
      INSERT INTO relay VALUES ('p1');
      INSERT INTO circle VALUES ('p1');
    `, ['circle.code', 'relay.code']],
    ['循环外键引用普通列', `
      CREATE TABLE relay(code TEXT PRIMARY KEY REFERENCES circle(code));
      CREATE TABLE circle(code TEXT PRIMARY KEY REFERENCES relay(code) REFERENCES principals(badge));
      INSERT INTO relay VALUES ('blue');
      INSERT INTO circle VALUES ('blue');
    `, []],
    ['表改名后使用新表名', `
      CREATE TABLE orig(dest TEXT REFERENCES admin_principals);
      ALTER TABLE orig RENAME TO decisions;
      INSERT INTO decisions VALUES ('p1');
    `, ['decisions.dest']],
    ['追加的外键列', `
      CREATE TABLE flags(rank TEXT PRIMARY KEY);
      ALTER TABLE flags ADD COLUMN who TEXT REFERENCES admin_principals;
      INSERT INTO flags VALUES ('red', 'p1');
    `, ['flags.who']],
  ];
  for (const [store, dir] of locations) {
    for (const [title, sql, refs] of probes) {
      await t.test(`${store} ${title}`, () => {
        using db = new DatabaseSync(':memory:');
        db.exec(`PRAGMA foreign_keys=ON; ${schema} BEGIN; PRAGMA defer_foreign_keys=ON; ${sql} COMMIT;`);
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
        const file = `${dir}/a-probe.mjs`;
        writeSource(root, file, 'db.exec(`' + sql + '`);');
        try {
          checkColumns(refs.map((ref) => `${store}.${ref}`));
        } finally {
          unlinkSync(join(root, file));
          checkColumns([]);
        }
      });
    }
  }

  for (const kind of ['Govern.Errata', 'Govern.VerdictRevoked']) {
    await t.test('Go 和 Node 都逐项拒绝漏登 ' + kind + '，恢复后通过', () => {
      const original = readFileSync(join(root, policyFile));
      const incomplete = JSON.parse(original.toString('utf8'));
      assert.ok(Object.hasOwn(incomplete.events, kind));
      delete incomplete.events[kind];
      try {
        writeSource(root, policyFile, JSON.stringify(incomplete));
        const go = spawnSync(bin, ['--fast-hook', '--root', root], { encoding: 'utf8' });
        assert.ifError(go.error);
        assert.equal(go.signal, null);
        assert.equal(go.status, 1, go.stderr);
        const goIssues = [...go.stderr.matchAll(/^\s*-\s+(.+)$/gm)].map(([, issue]) => issue);
        const expected = policyFile + ':1:1 [UNREGISTERED_ERASURE_EVENT] ' + kind + '. Fix: 登记对应处置动作和非空依据。';
        assert.deepEqual(goIssues, [expected]);
        assert.deepEqual(checkStructuralRedlines(root), [expected]);
      } finally {
        writeSource(root, policyFile, original);
        checkColumns([]);
      }
    });
  }
});
