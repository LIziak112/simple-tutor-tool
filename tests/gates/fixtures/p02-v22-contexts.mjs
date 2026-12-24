import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import ts from 'typescript';

const keys = 'host_memo_client_keys';
const sequences = 'host_memo_owner_sequences';
const catalog = 'SELECT name FROM sqlite_schema WHERE';
const pair = 'SELECT label FROM fresh WHERE (owner,seq)';
const local = `WITH ${sequences}(owner,seq) AS (SELECT owner,seq FROM fresh WHERE seq=40)`;

// 每行给出应访问的旧表、SQL 和实际参数。null 表示同样的文本只作普通值或局部名称。
const comparisons = [
  [keys, `${catalog} '${keys}' = name`],
  [keys, (db) => db.prepare("SELECT name='host_memo_client_keys' AS matched FROM sqlite_master")
    .all().filter(({ matched }) => matched)],
  ...['=', '==', 'IS', 'IS NOT DISTINCT FROM'].flatMap((op) => [
    [keys, `SELECT s.name FROM main.sqlite_schema AS s WHERE (s.name COLLATE NOCASE) ${op} ('${keys}')`],
    [keys, `SELECT s.name FROM main.sqlite_master s WHERE ('${keys}' COLLATE BINARY) ${op} (s.name)`],
  ]),
  [keys, `${catalog} (name) IN (('nothing'), ('${keys}' COLLATE BINARY))`],
  [keys, `${catalog} name GLOB '${keys}'`],
  [sequences, `${catalog} name LIKE '${sequences}'`],
  [keys, `SELECT s.name FROM fresh f JOIN sqlite_schema s ON '${keys}' = s.name WHERE f.seq=39`],
  [sequences, `SELECT name FROM pragma_table_list WHERE name='${sequences}'`],
];

const bindings = [
  [keys, (db) => db.prepare('SELECT name FROM main.sqlite_schema AS s WHERE s.tbl_name=:target')
    .all({ target: 'host_memo_client_keys' })],
  ...[':', '@', '$'].flatMap((prefix) => [
    [keys, `${catalog} type=${prefix}kind AND name=${prefix}target`, { target: keys, kind: 'table' }],
    [sequences, `${catalog} (${prefix}target)=name AND type=${prefix}kind`,
      { [prefix + 'kind']: 'table', [prefix + 'target']: sequences }],
  ]),
  [keys, `${catalog} name=:q AND tbl_name=:q`, { q: keys }],
  [keys, `${catalog} name IN (:other,:target)`, { target: keys, other: 'nothing' }],
  [sequences, `${catalog} name=?2 AND type=?1`, ['table', sequences]],
  [keys, `${catalog} ?2=name AND type=?1`, { '?1': 'table', '?2': keys }],
  [keys, `${catalog} ?2=name AND type=?1`, { 1: 'table', 2: keys }],
  [keys, `${catalog} ?1=name AND tbl_name=?1`, keys],
  [keys, `${catalog} type=:kind AND name=?`, { kind: 'table' }, keys],
  [keys, `${catalog} type=? AND @target=name`, { target: keys }, 'table'],
  [sequences, `${catalog} type=? AND name=?`, 'table', sequences],
  [sequences, (db) => db.prepare('SELECT name FROM sqlite_schema WHERE type=? AND name=?')
    .get(['table', 'host_memo_owner_sequences'])],
  [keys, (db) => {
    const target = 'host_memo_client_keys';
    return db.prepare('SELECT name FROM sqlite_schema WHERE name=:target').get({ target });
  }],
  [keys, (db) => {
    const target = 'host_' + 'memo_client_keys';
    return db.prepare('SELECT name FROM sqlite_schema WHERE name=?').get(target);
  }],
];

const directReads = [
  [sequences, `${pair} IN ${sequences}`],
  [sequences, `${pair} NOT IN ${sequences}`],
  [sequences, `${pair} IN main.${sequences}`],
  [sequences, `${pair} NOT IN main.[${sequences}]`],
  [sequences, `${local} ${pair} IN main.${sequences}`],
  [sequences, `SELECT name FROM pragma_table_list('${sequences}')`],
  [sequences, `SELECT name FROM pragma_index_list('${sequences}')`],
  [sequences, 'SELECT name FROM pragma_table_info(?)', sequences],
  [sequences, 'SELECT name FROM pragma_table_xinfo(:table)', { table: sequences }],
  [sequences, `PRAGMA main.table_list = '${sequences}'`],
  [sequences, `PRAGMA index_list('${sequences}')`],
  [sequences, (db) => db.pragma("main.index_list('host_memo_owner_sequences')")],
];

const controls = [
  [null, `SELECT label FROM fresh WHERE label IN ('${sequences}','excluded')`],
  [null, `${local} ${pair} IN ${sequences}`],
  [null, `WITH ${keys}(id) AS (SELECT 'local') SELECT id FROM ${keys}`],
  [null, `WITH sqlite_schema(name) AS (SELECT '${keys}') SELECT name FROM sqlite_schema WHERE name='${keys}'`],
  [null, `SELECT host_status FROM fresh WHERE name='${keys}'`],
  [null, 'SELECT s.name FROM sqlite_schema s JOIN fresh f ON s.name=host_status'],
  [null, `SELECT s.name FROM sqlite_schema s JOIN fresh f ON s.name='fresh' WHERE f.name='${keys}'`],
  [null, `SELECT s.name FROM sqlite_schema s WHERE s.name='fresh'
    AND EXISTS (SELECT 1 FROM fresh s WHERE '${keys}'=s.name)`],
  [null, `${catalog} name='fresh' AND '${keys}'='${keys}'`],
  [null, `${catalog} name=:table AND :value IS NOT NULL`, { value: keys, table: 'fresh' }],
  [null, `${catalog} ?2=name AND ?1 IS NOT NULL`, [keys, 'fresh']],
  [null, `${catalog} ? IS NOT NULL AND name=?`, keys, 'fresh'],
  [null, `SELECT '${keys}' FROM sqlite_schema WHERE name='fresh'`],
  [null, `SELECT name FROM pragma_table_list('fresh')`],
  [null, `SELECT name FROM pragma_table_info('fresh') WHERE name='host_status'`],
];

function sqlSample(db, [target, query, ...args], i) {
  const sql = typeof query === 'string';
  const call = sql
    ? `(db) => db.prepare(${JSON.stringify(query)}).all(${args.map((v) => JSON.stringify(v)).join(', ')})`
    : query.toString();
  const input = `export const query${i} = ${call};`;
  const read = () => {
    const result = sql ? db.prepare(query).all(...args) : query(db);
    return Array.isArray(result) ? result : result ? [result] : [];
  };
  const rows = read();
  assert.ok(rows.length, input);
  // 撤掉旧表后，目录查询应为空，直接读表应明确缺表，普通值查询应不变。
  db.exec('SAVEPOINT probe');
  for (const table of target ? [target] : [keys, sequences]) db.exec(`DROP TABLE ${table}`);
  try {
    let missing;
    try {
      missing = read();
    } catch (error) {
      assert.ok(target, input);
      assert.equal(error.code, 'SQLITE_ERROR', input);
      assert.ok([`no such table: ${target}`, `no such table: main.${target}`].includes(error.message), error.message);
      missing = [];
    }
    assert.deepEqual(missing, target ? [] : rows, input);
  } finally {
    db.exec('ROLLBACK TO probe; RELEASE probe');
  }
  assert.deepEqual(read(), rows, input);
  if (!target) return { input, marks: [] };
  const offset = input.lastIndexOf(input.includes(target) ? target : 'host_');
  return { input, marks: [{ offset, target, kind: 'sql' }] };
}

const sdk = '@ownclass/web-sdk';
const load = `import('${sdk}')`;
const spec = `${load}.PublicRunSpec`;
const signatures = [
  `export interface Portal { id: string; get: () => ${spec} };`,
  `export function load(cb: () => ${spec}) { return cb(); }`,
  `export type T = readonly ${spec}[];`,
  `declare function make(id: string): () => ${spec};`,
  `export type Limit<T extends () => ${spec}> = T;`,
  `export interface Default<T = () => ${spec}> { callback: T };`,
  `export class Reader { id!: string; get!: () => ${spec}; };`,
  `export type Result<T> = T extends { id: string } ? () => ${spec} : never;`,
  `export interface Nested {
    id: string;
    find(opts: { ready: boolean; next: () => ${spec} }): void;
  }`,
  `declare const read: (id: string) => Promise<Readonly<${spec}>>;`,
  `type WithGetter<Y extends { a: number; get: () => ${load}.T; }> = Y;`,
  `const y = x as T extends Z ? ${load}.T : never;`,
];
const expressions = [
  `export type Portal = { id: string; get: () => ${spec} };`,
  `export const load = {id:'abc', get: () => ${load}};`,
  `export const result: Promise<unknown> = ${load};`,
  `export const read: () => Promise<unknown> = () => ${load};`,
  `export const status = { ready: true, get: () => ${load}.then(m => m.default) };`,
  `export const lazy = { get: ${load}.catch(() => null) };`,
  `export function render(cb: () => ${spec}) { return ${load}.then(() => cb()); }`,
  `export const moduleRef: Promise<typeof ${load}> = ${load};`,
  `export const first = Math.random() > 0.5 ? ${load} : null;`,
  `export const kind = typeof ${load};`,
  `export const text: () => string = () => (${load}.toString());`,
  `export const factory = status.ready ? null : ${load}.constructor;`,
  `export const config = { id: 'abc', get() { throw Error(); } } satisfies { id: string; get: () => ${spec} };`,
  `declare function use<A, B>(): B; export const values = use<number, readonly ${spec}[]>();`,
  `items.map((a: number): unknown => ${load});`,
  `function f(): void { ${load}; }`,
];

function moduleMarks(file, input) {
  const tree = ts.createSourceFile(file, input, ts.ScriptTarget.ES2022);
  assert.deepEqual(tree.parseDiagnostics, [], input);
  const marks = [];
  function visit(node) {
    const type = ts.isImportTypeNode(node);
    const runtime = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
    if (type || runtime) {
      const arg = type ? node.argument.literal : node.arguments[0];
      assert.equal(arg.text, sdk, input);
      marks.push({ offset: arg.getStart(tree) + 1, target: arg.text, kind: type ? 'type' : 'runtime' });
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return marks;
}

function typeScriptSample(input) {
  const marks = moduleMarks('portal.tsx', input);
  assert.ok(marks.length, input);
  const result = ts.transpileModule(input, {
    fileName: 'portal.tsx', reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  assert.deepEqual(result.diagnostics, [], input);
  const kinds = moduleMarks('portal.js', result.outputText).map((mark) => mark.kind);
  assert.deepEqual(kinds, marks.map((mark) => mark.kind).filter((kind) => kind === 'runtime'), input);
  return { input, marks };
}

function sourceFile(file, samples) {
  let source = '';
  let line = 1;
  const cases = samples.map(({ input, marks }) => {
    const start = line;
    source += input + '\n';
    line += input.split('\n').length;
    const expected = marks.map(({ offset, target, kind }) => {
      assert.ok(offset >= 0, input);
      const prefix = input.slice(0, offset).split('\n');
      return {
        file, line: start + prefix.length - 1, column: [...prefix.at(-1)].length + 1,
        reason: kind === 'sql' ? 'HOST_TABLE' : 'LEGACY',
        exitPackage: kind === 'sql' ? 'P13' : 'P23', target, kind,
      };
    });
    return { input, start, end: line, expected };
  });
  return { file, source, cases };
}

export function contextBatches() {
  const db = new Database(':memory:');
  try {
    const owner = 'a'.repeat(64);
    db.exec(`
      CREATE TABLE ${keys}(id TEXT PRIMARY KEY);
      INSERT INTO ${keys} VALUES ('legacy');
      CREATE TABLE ${sequences}(owner_key_hash TEXT PRIMARY KEY, last_seq INTEGER NOT NULL CHECK(last_seq>=0));
      INSERT INTO ${sequences} VALUES ('${owner}',39);
      CREATE TABLE fresh(owner TEXT, seq INTEGER, label TEXT, name TEXT, host_status TEXT);
      INSERT INTO fresh VALUES ('${owner}',39,'included','${keys}','fresh'), ('${owner}',40,'excluded','${sequences}','ready');
    `);
    const sqlFile = (rows) => sourceFile('apps/server/v22/server.mjs', rows.map((row, i) => sqlSample(db, row, i)));
    return [
      ['SQLite 普通值和局部同名遮蔽', sqlFile(controls)],
      ['SQLite 目录与限定列的等值和模式比较', sqlFile(comparisons)],
      ['SQLite 参数调序、复用与命名对象', sqlFile(bindings)],
      ['SQLite 直接表读取和表元数据', sqlFile(directReads)],
      ['TypeScript 类型擦除与运行时表达式',
        sourceFile('apps/web/src/portals/PortalHost.tsx', signatures.map(typeScriptSample)),
        sourceFile('apps/web/src/portals/clients/v22-client-services.ts', expressions.map(typeScriptSample))],
    ];
  } finally {
    db.close();
  }
}
