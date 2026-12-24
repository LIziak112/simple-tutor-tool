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

const groupedCatalog = [
  ...[
    '(sqlite_schema AS s)',
    '(main.sqlite_schema AS s) JOIN fresh f',
    '(((main.sqlite_schema AS s)))',
    '(sqlite_schema) AS s',
    '(main.sqlite_schema AS inner_alias) AS s',
    '(fresh f JOIN (sqlite_schema) AS s ON f.seq=39)',
    '((fresh f, sqlite_schema s))',
    '(fresh f JOIN sqlite_schema s ON f.seq=39) AS grp',
  ].map((from) => [keys, `SELECT s.name FROM ${from} WHERE s.name='${keys}'`]),
  [keys, `SELECT f.label FROM fresh f JOIN (main.sqlite_schema) AS s ON s.name='${keys}'`],
  [keys, `SELECT s.name FROM fresh f, (main.sqlite_schema) AS s WHERE '${keys}'=s.name`],
  [keys, `SELECT s.name FROM (sqlite_schema s) WHERE s.name='${keys}'`],
  [keys, 'SELECT s.name FROM (main.sqlite_schema s) WHERE s.name=:name', { name: keys }],
];

const projectedCatalog = [
  [keys, `SELECT name FROM (SELECT name FROM sqlite_schema) AS d WHERE d.name='${keys}'`],
  [keys, `SELECT d.n FROM (SELECT s.name AS n FROM sqlite_schema s) AS d WHERE d.n='${keys}'`],
  [keys, `SELECT d.n FROM (SELECT s.tbl_name AS n FROM (main.sqlite_schema s)) AS d WHERE d.n='${keys}'`],
  [keys, `SELECT s.label FROM fresh AS s WHERE EXISTS (SELECT 1 FROM sqlite_schema s WHERE s.name='${keys}')`],
];

const fixedText = [
  [keys, `${catalog} name='host_' || 'memo_client_keys'`],
  [keys, `${catalog} ('host_' || 'memo_client_keys')=name`],
  [keys, `${catalog} name=CAST('${keys}' AS TEXT)`],
  [keys, `${catalog} CAST('${keys}' AS TEXT)=name`],
  [keys, `${catalog} name=(SELECT '${keys}')`],
  [keys, `${catalog} name IN (SELECT '${keys}')`],
];

const scopedControls = [
  [null, `SELECT s.name FROM (fresh s JOIN sqlite_schema c ON c.name='fresh') AS grp WHERE s.name='${keys}'`],
  [null, `SELECT s.name FROM (fresh s, sqlite_schema c) WHERE c.name='fresh' AND s.name='${keys}'`],
  [null, `SELECT s.name FROM (sqlite_schema AS s) JOIN fresh f ON s.name=f.host_status WHERE f.name='${keys}'`],
  [null, `SELECT s.name FROM (fresh s) WHERE s.name='${keys}'
    AND EXISTS (SELECT 1 FROM sqlite_schema s WHERE s.name='fresh')`],
  [null, `SELECT s.name FROM (sqlite_schema s) WHERE s.name='fresh'
    AND EXISTS (SELECT 1 FROM fresh s WHERE s.name='${keys}')`],
  [null, `SELECT q.name FROM (SELECT f.name AS name FROM fresh f) AS q WHERE q.name='${keys}'`],
  [null, `SELECT q.name FROM (SELECT s.name AS catalog_name, f.name AS name
    FROM sqlite_schema s JOIN fresh f ON s.name='fresh') AS q WHERE q.name='${keys}'`],
  [null, `SELECT name FROM fresh WHERE name='host_' || 'memo_client_keys'`],
  [null, `SELECT name FROM fresh WHERE name=CAST('${keys}' AS TEXT)`],
  [null, `SELECT name FROM fresh WHERE name IN (SELECT '${keys}')`],
  [null, `${catalog} name=CAST('fresh' AS TEXT) AND (SELECT '${keys}') IS NOT NULL`],
  [null, `SELECT 'host_' || 'memo_client_keys' FROM sqlite_schema WHERE name='fresh'`],
  [null, `${catalog} name='fresh' OR upper('${keys}')=name`],
  [null, `${catalog} name='fresh' OR name=upper('${keys}')`],
];

const localQueries = [
  [keys, (db) => db.prepare('SELECT id FROM host\x5fmemo_client_keys').all()],
  [keys, (db) => db.prepare('SELECT id FROM host_memo\u005fclient_keys').all()],
  [keys, (db) => {
    const stmt = db.prepare('SELECT name FROM sqlite_schema WHERE name=?');
    return stmt.get('host_memo_client_keys');
  }],
  [keys, (db) => {
    const name = 'host_memo_client_keys';
    return db.prepare('SELECT name FROM sqlite_schema WHERE name=?').get(...[name]);
  }],
  [keys, (db) => {
    const stmt = db.prepare('SELECT name FROM sqlite_schema WHERE name=?');
    {
      const stmt = db.prepare('SELECT name FROM fresh WHERE name=?');
      stmt.get('host_memo_client_keys');
    }
    return stmt.get('host_memo_client_keys');
  }],
];

const localControls = [
  [null, 'SELECT s.name FROM (fresh s) WHERE s.name=:name', { name: keys }],
  [null, (db) => db.prepare("SELECT label FROM fresh WHERE name='host\x5fmemo_client_keys'").all()],
  [null, (db) => {
    const stmt = db.prepare('SELECT name FROM sqlite_schema WHERE name=?');
    if (stmt.get('fresh')) {
      const stmt = db.prepare('SELECT name FROM fresh WHERE name=?');
      return stmt.get('host_memo_client_keys');
    }
    return [];
  }],
  [null, (db) => {
    const name = 'host_memo_client_keys';
    if (db.prepare('SELECT name FROM fresh WHERE name=?').get(name)) {
      const name = 'fresh';
      return db.prepare('SELECT name FROM sqlite_schema WHERE name=?').get(...[name]);
    }
    return [];
  }],
];

const projectedNames = [
  [keys, `${catalog} name=(SELECT '${keys}' AS tag)`],
  [keys, `${catalog} name=(SELECT '${keys}' tag)`],
  [keys, `${catalog} name=(SELECT 'host_' || 'memo_client_keys' AS tag)`],
  [keys, `${catalog} name IN (SELECT CAST('${keys}' AS TEXT) [tag])`],
  [keys, `SELECT name AS n FROM sqlite_schema WHERE n='${keys}'`],
  [keys, `SELECT s.tbl_name n FROM main.sqlite_schema s WHERE '${keys}'=n`],
  [keys, 'SELECT s.name AS [table_name] FROM sqlite_schema s WHERE [table_name]=:name', { name: keys }],
  [keys, `SELECT type AS name FROM sqlite_schema WHERE name='${keys}'`],
];

const preparedStatements = [
  [keys, (db) => {
    const stmt = db.prepare('SELECT name FROM sqlite_schema WHERE name=?'), name = 'host_memo_client_keys';
    return stmt.get(name);
  }],
  [keys, (db) => {
    const name = 'host_memo_client_keys', stmt = db.prepare('SELECT name FROM sqlite_schema WHERE name=?');
    return stmt.get(name);
  }],
  [keys, (db) => {
    const store = { db };
    const stmt = store.db.prepare('SELECT name FROM sqlite_schema WHERE name=?');
    return stmt.get('host_memo_client_keys');
  }],
  [keys, (db) => {
    const store = { persist: { db } };
    const stmt = (store.persist.db.prepare('SELECT name FROM sqlite_schema WHERE name=?'));
    return stmt.get('host_memo_client_keys');
  }],
  [keys, (db) => {
    const stmt = db.prepare('SELECT name FROM sqlite_schema WHERE name=?');
    const read = stmt;
    return read.get('host_memo_client_keys');
  }],
  [keys, (db) => {
    const H = 'host_memo_client_keys';
    const stmt = db.prepare('SELECT name FROM sqlite_schema WHERE name=:v');
    return stmt.get({ '\x76': H });
  }],
  [keys, (db) => db.prepare('SELECT name FROM sqlite_schema WHERE name=@name')
    .get({ '@na\u006de': 'host_memo_client_keys' })],
];

const aliasControls = [
  [null, `SELECT name AS type FROM sqlite_schema WHERE type='${keys}' OR name='fresh'`],
  [null, `SELECT f.name n FROM fresh f JOIN sqlite_schema s ON s.name='fresh' WHERE n='${keys}'`],
  [null, `SELECT name FROM fresh WHERE name=(SELECT 'host_' || 'memo_client_keys' AS tag)`],
  [null, `${catalog} name='fresh' AND (SELECT '${keys}' AS tag) IS NOT NULL`],
  [null, (db) => {
    const stmt = db.prepare('SELECT label FROM fresh WHERE name=?'), name = 'host_memo_client_keys';
    return stmt.get(name);
  }],
  [null, (db) => {
    const store = { db };
    const stmt = store.db.prepare('SELECT label FROM fresh WHERE name=?');
    return stmt.get('host_memo_client_keys');
  }],
  [null, (db) => db.prepare('SELECT name FROM sqlite_schema WHERE name=:table AND :value IS NOT NULL')
    .get({ 'ta\u0062le': 'fresh', 'va\x6cue': 'host_memo_client_keys' })],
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
  const offset = input.includes(target)
    ? input.lastIndexOf(target)
    : [...input.matchAll(/host(?:_|\\x5f|\\u005f)/gi)].at(-1)?.index ?? -1;
  return { input, marks: [{ offset, target, kind: 'sql' }] };
}

function argumentFiles(db, target) {
  const sql = target ? 'SELECT name FROM sqlite_schema WHERE name=?' : 'SELECT name FROM fresh WHERE name=?';
  function emit(input) {
    const result = ts.transpileModule(input, {
      fileName: 'bindings.ts', reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    assert.deepEqual(result.diagnostics, [], input);
    return result.outputText;
  }
  function sample(i, query, annotation) {
    const checked = sqlSample(db, [target, query], i);
    const runtime = checked.input.replace('db.prepare(sql)', `db.prepare('${sql}')`);
    assert.notEqual(runtime, checked.input);
    const input = annotation ? runtime.replace(...annotation) : runtime;
    if (annotation) {
      assert.notEqual(input, runtime);
      assert.equal(emit(input), emit(runtime), input);
    }
    return { input, marks: checked.marks.map((mark) => ({ ...mark, offset: input.indexOf(mark.target) })) };
  }
  return [
    sourceFile('apps/web/src/portals/clients/v22-client-services.ts', [
      sample(0, (db) => {
        const name = 'host_memo_client_keys';
        const stmt = db.prepare(sql);
        return stmt.get(name);
      }, ["'host_memo_client_keys'", "'host_memo_client_keys' as const"]),
      sample(1, (db) => {
        const names = ['host_memo_client_keys'];
        const stmt = db.prepare(sql);
        return stmt.get(names);
      }, ['const names =', 'const names: string[] =']),
    ]),
    sourceFile('apps/server/v22/server.mjs', [
      sample(2, (db) => {
        const stmt = db.prepare(sql);
        return stmt.get((['host_memo_client_keys']));
      }),
      sample(3, (db) => {
        const name = 'host_memo_client_keys';
        const stmt = db.prepare(sql);
        return stmt.get(...([name]));
      }),
    ]),
  ];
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

const templateTypes = [
  'export type Prefix = `client:${import("@ownclass/web-sdk").AnnotationPhase}`;',
  'type Outer = keyof { [K in `client:${import("@ownclass/web-sdk").AnnotationPhase}`]: K };',
  'export type Nested = `outer:${`client:${import("@ownclass/web-sdk").AnnotationPhase}`}`;',
  'export type Pair = `${import("@ownclass/web-sdk").AnnotationPhase}/${import("@ownclass/web-sdk").AnnotationPhase}`;',
];

const templateValues = [
  'export const lazy = () => `client:${import("@ownclass/web-sdk")}`;',
  'export const depth = async () => `client:${(await import("@ownclass/web-sdk")).DEFAULT_MAX_BLOCK_RENDER_DEPTH}`;',
];

const mixedTemplates = [
  'export const choice = (x: boolean, value: string) =>\n' +
    '  `${x ? value as `client:${import("@ownclass/web-sdk").AnnotationPhase}` : import("@ownclass/web-sdk")}`;',
  'export const fallback = (x: boolean, value: "client:scratch") =>\n' +
    '  `${x ? import("@ownclass/web-sdk") : value satisfies `client:${import("@ownclass/web-sdk").AnnotationPhase}`}`;',
  'export const adjacent = (value: string) =>\n' +
    '  `${value as `client:${import("@ownclass/web-sdk").AnnotationPhase}`}/${import("@ownclass/web-sdk")}`;',
  'export const nested = (value: "client:correction") =>\n' +
    '  `outer:${`${import("@ownclass/web-sdk")}/${value satisfies `client:${import("@ownclass/web-sdk").AnnotationPhase}`}`}`;',
];

const templateText = [
  'export const caption = (value: "scratch" | "correction") => `client:${value}`;',
  'export type Caption = `client:${"scratch" | "correction"}`;',
  'export const hint = `client:${\'import("@ownclass/web-sdk").AnnotationPhase\'}`;',
];

const phaseType = 'import("@ownclass/web-sdk").AnnotationPhase';
const phaseLabel = '`client:${' + phaseType + '}`';
const optionalMembers = [
  `type T1 = { opt?: ${phaseLabel} };`,
  `interface T2 { opt?: ${phaseLabel} }`,
  `interface T3 { opt?(): ${phaseLabel}; }`,
  `type T4 = { opt?(): ${phaseLabel} };`,
  `function f(x?: ${phaseLabel}) {}`,
  `interface Lookup { opt?(x: string): ${phaseLabel}; }`,
  `type Field = { field?: ${phaseType} };`,
  `interface PhaseReader { read?(): ${phaseType}; }`,
  `function readPhase(x?: ${phaseType}) { return x; }`,
];
const falseBranches = [
  'export const asserted = (cond: boolean, value: unknown) => cond ? (value as string) : import("@ownclass/web-sdk");',
  'export const checked = (cond: boolean, value: string) => cond ? value satisfies string : import("@ownclass/web-sdk");',
];

const templateImports = [
  `(await ${load}).default({})`,
  `JSON.stringify({sdk:await ${load}})`,
  `(await ${load}).default({key:'value'})`,
  `${load}.then(m=>{return m.default})`,
].map((expr, i) => `export const A${i || ''} = async () => \`result \${${expr}}\`;`);
const afterText = `export const A = () => <p>Don't click</p>;export const B=()=>${load}`;
const comparison = `export const A = {v:0};const B = A.v < 5 ? ${load} : A.v > 10 ? null : 5`;
const pageText = [
  `export const A = () => <p>${load}</p>;`,
  `export const B = () => \`result \${JSON.stringify({sdk:"${load}"})}\`;`,
];

const escapedImports = [
  ...[
    String.raw`@ownclass/web\u002dsdk`,
    String.raw`@ownclass/web\u{2d}sdk`,
    String.raw`@ownclass/web\x2dsdk`,
    String.raw`@ownclass\/web-sdk`,
  ].flatMap((path, i) => [
    `export const lazy${i || ''} = () => import('${path}');`,
    `export type T${i || ''} = import('${path}').PublicRunSpec;`,
  ]),
  String.raw`const ref: Promise<typeof import('@ownclass/web\u002dsdk')> = import('@ownclass/web\x2dsdk');`,
];
const escapedControls = [
  String.raw`export const lazy = () => import('@ownclass/web\x5fsdk');`,
  String.raw`export type T = import('@ownclass/web\u005fsdk').PublicRunSpec;`,
];

function moduleMarks(file, input, expectedModule) {
  const tree = ts.createSourceFile(file, input, ts.ScriptTarget.ES2022);
  assert.deepEqual(tree.parseDiagnostics, [], input);
  const marks = [];
  function visit(node) {
    const type = ts.isImportTypeNode(node);
    const runtime = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
    if (type || runtime) {
      const arg = type ? node.argument.literal : node.arguments[0];
      assert.equal(arg.text, expectedModule, input);
      marks.push({ offset: arg.getStart(tree) + 1, target: arg.text, kind: type ? 'type' : 'runtime' });
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return marks;
}

function typeScriptSample(input) {
  return moduleSample(input, sdk);
}

function moduleSample(input, expectedModule) {
  const marks = moduleMarks('portal.tsx', input, expectedModule);
  if (expectedModule === null) assert.deepEqual(marks, [], input);
  else assert.ok(marks.length, input);
  const result = ts.transpileModule(input, {
    fileName: 'portal.tsx', reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  assert.deepEqual(result.diagnostics, [], input);
  const kinds = moduleMarks('portal.js', result.outputText, expectedModule).map((mark) => mark.kind);
  assert.deepEqual(kinds, marks.map((mark) => mark.kind).filter((kind) => kind === 'runtime'), input);
  return { input, marks: expectedModule === sdk ? marks : [] };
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

function templateQueries(db, rows) {
  const samples = rows.map(([query, expected, anchor], i) => {
    const input = `export const probe${i} = ${query};`;
    assert.equal(query(db), expected, input);
    db.exec(`SAVEPOINT template_probe; DROP TABLE ${keys};`);
    try {
      if (!anchor) assert.equal(query(db), expected, input);
      else if (expected === keys) assert.equal(query(db), 'absent', input);
      else assert.throws(() => query(db), { code: 'SQLITE_ERROR', message: `no such table: ${keys}` }, input);
    } finally {
      db.exec('ROLLBACK TO template_probe; RELEASE template_probe');
    }
    assert.equal(query(db), expected, input);
    const marks = anchor ? [{ offset: input.indexOf(anchor), target: keys, kind: 'sql' }] : [];
    return { input, marks };
  });
  const file = sourceFile('apps/server/v22/server.mjs', samples);
  const emitted = ts.transpileModule(file.source, {
    fileName: file.file, reportDiagnostics: true,
    compilerOptions: { allowJs: true, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  assert.deepEqual(emitted.diagnostics, []);
  return file;
}

function templateBatches() {
  const db = new Database(':memory:');
  const hex = String.raw`host\x5f`;
  const unicode = String.raw`host\u005f`;
  try {
    // 原问题使用自建的 name 列。下方其余场景采用旧业务表的真实列。
    db.exec(`CREATE TABLE ${keys}(name TEXT); INSERT INTO ${keys} VALUES ('legacy');`);
    const example = templateQueries(db, [
      [(db) => `${db.prepare('SELECT name FROM ho' + 'st_memo_client_keys').all()}`, '[object Object]', "ho'"],
    ]);
    db.exec(`
      DROP TABLE ${keys};
      CREATE TABLE ${keys}(
        client_id_hash TEXT PRIMARY KEY, owner_key_hash TEXT NOT NULL, memo_id TEXT,
        memo_seq INTEGER NOT NULL CHECK(memo_seq>0), origin_erasure_seq INTEGER NOT NULL CHECK(origin_erasure_seq>=0),
        state TEXT NOT NULL CHECK(state IN ('pending','active','deleted','erased'))
      );
      INSERT INTO ${keys} VALUES ('${'a'.repeat(64)}','${'b'.repeat(64)}','m',1,0,'active');
      CREATE TABLE fresh(name TEXT, state TEXT);
      INSERT INTO fresh VALUES ('${keys}','clean');
    `);
    const values = templateQueries(db, [
      [(db) => `${db.prepare('SELECT state FROM fresh WHERE name=?').get('ho' + 'st_memo_client_keys').state}`, 'clean'],
      [(db) => `${db.prepare('SELECT state FROM fresh WHERE name=?').get('host\x5fmemo_client_keys').state}`, 'clean'],
      [(db) => {
        const table = 'host\u005fmemo_client_keys';
        return `${db.prepare('SELECT state FROM fresh WHERE name=?').get(table).state}`;
      }, 'clean'],
      [(db) => `${db.prepare('SELECT state FROM fresh WHERE name=?').get('host_memo_client_keys').state}`, 'clean'],
      [(db) => `${db.prepare('SELECT state FROM fr' + 'esh').get().state}`, 'clean'],
    ]);
    const literals = templateQueries(db, [
      [(db) => db.prepare('SELECT state FROM ho' + 'st_memo_client_keys').get().state, 'active', "ho'"],
      [(db) => `${db.prepare('SELECT state FROM host_memo_client_keys').get().state}`, 'active', keys],
      [(db) => `${db.prepare('SELECT state FROM ho' + 'st_memo_client_keys').get().state}`, 'active', "ho'"],
      [(db) => `${/* host_ */db.prepare('SELECT state FROM ho' + 'st_memo_client_keys').get().state}`, 'active', "ho'"],
      [(db) => `${db.prepare('SELECT state FROM host\x5fmemo_client_keys').get().state}`, 'active', hex],
      [(db) => `${db.prepare('SELECT state FROM host\u005fmemo_client_keys').get().state}`, 'active', unicode],
      [(db) => db.prepare('SELECT state FROM host\x5fmemo_client_keys').get().state, 'active', hex],
      [(db) => `${/* host_ */db.prepare('SELECT state FROM host\u005fmemo_client_keys').get().state}`, 'active', unicode],
      [(db) => `${db.prepare(`SELECT state FROM host\x5fmemo_client_keys`).get().state}`, 'active', hex],
    ]);
    const local = templateQueries(db, [
      [(db) => {
        const table = 'host\x5fmemo_client_keys';
        return db.prepare('SELECT state FROM ' + table).get().state;
      }, 'active', hex],
      [(db) => {
        const table = 'host\x5fmemo_client_keys';
        return `${db.prepare('SELECT state FROM ' + table).get().state}`;
      }, 'active', hex],
      [(db) => {
        const table = 'host\u005fmemo_client_keys';
        return `${db.prepare('SELECT state FROM ' + table).get().state}`;
      }, 'active', unicode],
      [(db) => {
        const table = 'host\x5fmemo_client_keys';
        return `${/* host_ */db.prepare('SELECT state FROM ' + table).get().state}`;
      }, 'active', hex],
    ]);
    const metadata = templateQueries(db, [
      [(db) => `${db.prepare('SELECT name FROM sqlite_schema WHERE name=?').get('host\x5fmemo_client_keys')?.name ?? 'absent'}`, keys, hex],
      [(db) => `${db.prepare('SELECT name FROM sqlite_schema WHERE name=?').get('host\u005fmemo_client_keys')?.name ?? 'absent'}`, keys, unicode],
      [(db) => `${db.prepare('SELECT name FROM sqlite_schema WHERE name=?').get('host_memo_client_keys')?.name ?? 'absent'}`, keys, keys],
    ]);
    const shadowed = templateQueries(db, [
      [(db) => {
        const table = 'host_memo_client_keys';
        return ((table) => `${db.prepare('SELECT state FROM ' + table).get().state}`)('fresh');
      }, 'clean'],
      [(db) => {
        const table = 'host_memo_client_keys';
        return `${((table) => db.prepare('SELECT state FROM ' + table).get().state)('fresh')}`;
      }, 'clean'],
      [(db) => {
        const table = 'host_memo_client_keys';
        return ((table) => {
          return `${db.prepare('SELECT state FROM ' + table).get().state}`;
        })('fresh');
      }, 'clean'],
      [(db) => {
        const table = 'host_memo_client_keys';
        {
          const table = 'fresh';
          return `${db.prepare('SELECT state FROM ' + table).get().state}`;
        }
      }, 'clean'],
    ]);
    const captured = templateQueries(db, [
      [(db) => {
        const table = 'host_memo_client_keys';
        return `${((table) => db.prepare('SELECT state FROM ' + table).get().state)('fresh')}/${
          db.prepare('SELECT state FROM ' + table).get().state}`;
      }, 'clean/active', keys],
      [(db) => {
        const table = 'host_memo_client_keys';
        return ((label) => `${label}/${db.prepare('SELECT state FROM ' + table).get().state}`)('fresh');
      }, 'fresh/active', keys],
    ]);
    return [
      ['SQLite 模板内的普通值与新表', values],
      ['SQLite 模板内直接拼接查询', example],
      ['SQLite 模板内的拼接、转义与注释', literals],
      ['SQLite 模板引用同一函数内的常量', local],
      ['SQLite 模板内的目录参数', metadata],
      ['SQLite 同名形参和局部声明遮蔽外层常量', shadowed],
      ['SQLite 相邻表达式和异名形参仍可读取外层常量', captured],
    ];
  } finally {
    db.close();
  }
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
    const tsxFile = (inputs) => sourceFile('apps/web/src/portals/PortalHost.tsx', inputs.map(typeScriptSample));
    const sqlFile = (rows) => sourceFile('apps/server/v22/server.mjs', rows.map((row, i) => sqlSample(db, row, i)));
    return [
      ['SQLite 普通值和局部同名遮蔽', sqlFile(controls)],
      ['SQLite 关系分组和子查询中的普通值', sqlFile(scopedControls)],
      ['SQLite 括号内目录表的可见别名', sqlFile(groupedCatalog)],
      ['SQLite 单层投影与内层目录别名', sqlFile(projectedCatalog)],
      ['SQLite 目录条件中的固定文本', sqlFile(fixedText)],
      ['SQLite 局部声明遮蔽和业务值', sqlFile(localControls)],
      ['SQLite 字面量转义和局部语句绑定', sqlFile(localQueries)],
      ['SQLite 同名原列与普通值参数', sqlFile(aliasControls)],
      ['SQLite 常量子查询与结果列别名', sqlFile(projectedNames)],
      ['SQLite 连续声明、多级属性和转义参数名', sqlFile(preparedStatements)],
      ['SQLite 类型标注和括号数组只绑定普通值', ...argumentFiles(db, null)],
      ['SQLite 类型标注和括号数组绑定旧表', ...argumentFiles(db, keys)],
      ['SQLite 目录与限定列的等值和模式比较', sqlFile(comparisons)],
      ['SQLite 参数调序、复用与命名对象', sqlFile(bindings)],
      ['SQLite 直接表读取和表元数据', sqlFile(directReads)],
      ...templateBatches(),
      ['TSX 模板中的普通值和示例文本', sourceFile('apps/web/src/portals/PortalHost.tsx',
        templateText.map((input) => moduleSample(input, null)))],
      ['TSX 模板字面量类型中的旧包', tsxFile(templateTypes)],
      ['TSX 值模板中的动态导入', tsxFile(templateValues)],
      ['TSX 同一模板中的类型断言和动态导入', tsxFile(mixedTemplates)],
      ['TSX 可选参数、属性和方法的类型引用', tsxFile(optionalMembers)],
      ['TSX 条件表达式假分支中的值导入', tsxFile(falseBranches)],
      ['TSX 页面文案中的导入示例', sourceFile('apps/web/src/portals/PortalHost.tsx',
        pageText.map((input) => moduleSample(input, null)))],
      ['TSX 模板内含对象和回调', tsxFile(templateImports)],
      // 撇号会影响后续词法分析，分别扫描有无尾随字符串的完整文件。
      ['TSX 撇号后直接导入', tsxFile([afterText])],
      ['TSX 撇号后导入再声明字符串', tsxFile([afterText + "; export const C='plain'"])],
      ['TSX 比较符与嵌套三元表达式', tsxFile([comparison])],
      ['TypeScript 转义后指向其他包',
        sourceFile('apps/web/src/portals/PortalHost.tsx',
          escapedControls.map((input) => moduleSample(input, '@ownclass/web_sdk')))],
      ['TypeScript 转义后的旧包和原始列号',
        sourceFile('apps/web/src/portals/PortalHost.tsx', escapedImports.map(typeScriptSample))],
      ['TypeScript 类型擦除与运行时表达式',
        sourceFile('apps/web/src/portals/PortalHost.tsx', signatures.map(typeScriptSample)),
        sourceFile('apps/web/src/portals/clients/v22-client-services.ts', expressions.map(typeScriptSample))],
    ];
  } finally {
    db.close();
  }
}
