import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';

const layers = Array.from({ length: 5 }, (_, i) => 'packages/ownclass-l' + i);
const required = [
  ...layers,
  'packages/authority-store/v22',
  'packages/workspace-shell/src',
  'packages/kits/ink-kit/src',
  'apps/server/v22',
  'apps/web/src/portals',
  'apps/web/src/portals/clients',
  'apps/web/src/kernel',
  'apps/web/src/features/ink',
  'apps/web/src/v22',
  'apps/web/src/App.tsx',
  'apps/web/src/main.tsx',
];

// 门户与客户端分别验收。共享包和前端其他页面也要检查，防止把旧调用移到相邻目录。
const roots = [
  ...layers,
  'packages/authority-store', 'packages/workspace-shell', 'packages/kits/ink-kit',
  'packages/contract/src', 'packages/grading/src', 'packages/md-dsl/src',
  'apps/server/v22', 'apps/web/src',
];
const ignored = /^(?:node_modules|dist|build|coverage|tests?|__tests__|fixtures|__fixtures__|__mocks__|__snapshots__)$/;
const source = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const testFile = /\.(?:test|spec)\./;
// 保留原文偏移，注释、正则和普通字符串中的 import 不构成依赖。
const jsToken = /\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60|[\p{L}\p{M}\p{N}\p{Pc}$\u200c\u200d]+|\S/gu;
const quoted = /^['"\x60]/;
const interpolation = /\\[\s\S]|\$\{([^{}]*)\}/g;
const regexPrefix = /^(?:[=(!,:\[|&?{};*%^~+-]|return|typeof|instanceof|in|of|void|delete|throw|new|case|yield|await|else|do)$/;
const regexLiteral = /\/(?:\\.|[^\r\n/\\\[]|\[(?:\\.|[^\r\n\\\]])*\])+\/[\w$]*/y;

function tokenize(src) {
  const tokens = [];
  const lexer = new RegExp(jsToken);
  for (let m; (m = lexer.exec(src)); ) {
    let text = m[0];
    if (text.startsWith('//') || text.startsWith('/*')) continue;
    if (text === '/' && (!tokens.length || regexPrefix.test(tokens.at(-1).text))) {
      regexLiteral.lastIndex = m.index;
      if (regexLiteral.test(src)) {
        text = '//';
        lexer.lastIndex = regexLiteral.lastIndex;
      }
    }
    tokens.push({ text, offset: m.index });
  }
  return tokens;
}

const legacy = /(?:^|\/)(?:@learning-kernel\/|(?:v22-migrator-|migrate-v[23]-)[\w.-]+|(?:@ownclass\/(?:plugins|web-sdk|authority-store-legacy)|kernel-core|kernel-runtime|ownclass-plugins|ownclass-web-sdk|annotation-store|cognitive-core|portal-compat-routes)(?:[./]|$))/;
const layerRef = /(?:^|\/)(?:@ownclass\/l|ownclass-l)([0-4])(?:[./]|$)/;
const frontend = /^(?:apps\/web\/|packages\/(?:workspace-shell|kits\/))/;
const persistence = /(?:^|\/)(?:apps\/server|@ownclass\/server|authority-store|better-sqlite3|node:sqlite)(?:[./]|$)/;
const ui = /(?:^|\/)(?:workspace-shell|ink-kit|apps\/web)(?:[./]|$)/;

const fixes = {
  EMPTY: '补齐该位置的生产源码，测试、声明和构建产物不能替代。',
  LEGACY: '改用 v2.2 契约与适配器，移除旧包、旧路由或迁移器引用。',
  REVERSE: '按 L4 到 L0 单向依赖，前端经服务端访问存储，动态导入使用固定路径。',
  HOST_TABLE: '只在独立迁移器读取旧表，运行时改读双库中的原生数据。',
};

function exitPackage(file, reason) {
  if (reason === 'HOST_TABLE') return 'P13';
  if (reason !== 'LEGACY') return '';
  if (/teacher|grading/i.test(file)) return 'P10';
  if (/mcp/i.test(file)) return 'P30';
  if (/ai[-_]|AiCompanion/.test(file)) return 'P31';
  if (/ink|annotation|scratchpad|toolmount/i.test(file)) return 'P27';
  if (/\/portals\/|\/(?:App|main)\.tsx$/.test(file)) return 'P23';
  if (/\/kernel\//.test(file)) return 'P26';
  return 'UNASSIGNED';
}

function dependency(file, spec) {
  const clean = spec.split(/[?#]/, 1)[0].replaceAll('\\', '/');
  const target = clean.startsWith('.') ? posix.join(posix.dirname(file), clean) : posix.normalize(clean);
  if (legacy.test(target) || legacy.test(clean) || /^apps\/server\/(?:src|dist)\//.test(target)) return 'LEGACY';
  const layer = layerRef.exec(file)?.[1];
  const to = layerRef.exec(target)?.[1];
  if (layer && (to > layer || /(?:^|\/)apps\//.test(target) || ui.test(target) || persistence.test(target))) return 'REVERSE';
  if (frontend.test(file) && (persistence.test(target) || to > '0')) return 'REVERSE';
  if (file.startsWith('apps/server/v22/') && ui.test(target)) return 'REVERSE';
  return '';
}

// 只读当前声明的默认绑定、命名空间或具名列表，不越过无分号的下一条语句。
function fromIndex(tokens, start) {
  const word = (i) => tokens[i]?.text;
  let i = start;
  if (word(i) === 'type' && word(i + 1) !== 'from' && word(i + 1) !== ',') i++;
  if (word(i) !== '*' && word(i) !== '{') {
    i++;
    if (word(i) === ',') i++;
  }
  if (word(i) === '*') {
    i += word(i + 1) === 'as' ? 3 : 1;
  } else if (word(i) === '{') {
    while (i < tokens.length && word(i) !== '}') i++;
    i++;
  }
  return word(i) === 'from' && quoted.test(word(i + 1)) ? i : -1;
}

function typeClause(tokens, start, end) {
  if (tokens[start].text === 'type') return end > start + 1 && tokens[start + 1].text !== ',';
  if (tokens[start].text !== '{' || end <= start + 2) return false;
  for (let i = start + 1; i < end - 1; i++) {
    if (tokens[i - 1].text !== '{' && tokens[i - 1].text !== ',') continue;
    if (tokens[i].text !== 'type' || /^(?:as|,|})$/.test(tokens[i + 1].text)) return false;
  }
  return true;
}

function typeImport(tokens, i, end) {
  const word = (j) => tokens[j]?.text;
  if (word(i) === 'require') {
    return word(i - 1) === '=' && word(i - 3) === 'type' && word(i - 4) === 'import';
  }
  const before = word(i - 1) === 'typeof' ? i - 2 : i - 1;
  const prev = word(before);
  if (prev === 'keyof') return true;
  // 类型别名和运行时表达式都可以有箭头和条件分支。跳过箭头，回到赋值左侧。
  if (prev === '=' || prev === '?' || (prev === '>' && word(before - 1) === '=')) {
    let nested = 0;
    for (let j = before; j >= 0; j--) {
      if (word(j) === '}' || word(j) === ')') nested++;
      if (nested) {
        if (word(j) === '{' || word(j) === '(') nested--;
        continue;
      }
      if (word(j) === 'interface') return true;
      if (/^(?:const|let|var)$/.test(word(j))) return word(j + 2) === ':';
      if (/^(?:return|throw|;)$/.test(word(j))) return false;
      if (word(j) !== '=' || word(j + 1) === '>') continue;
      let name = j - 1;
      if (word(name) === '>') {
        let depth = 1;
        while (depth && --name >= 0) {
          if (word(name) === '>') depth++;
          if (word(name) === '<') depth--;
        }
        name--;
      }
      return word(name - 1) === 'type';
    }
    return false;
  }
  if (word(i - 1) !== 'typeof' && (word(end + 1) !== '.' || /^(then|catch|finally)$/.test(word(end + 2)))) return false;
  return /^(?:[:<,|&\[(]|as|extends|satisfies)$/.test(prev);
}

function checkModules(file, src, tokens, add) {
  for (let i = 0; i < tokens.length; i++) {
    const { text, offset } = tokens[i];
    if (text !== 'import' && text !== 'export' && text !== 'require') continue;
    let j = i + 1;
    let isType = false;
    if (tokens[j]?.text === '(') {
      if (text === 'export') continue;
      j++;
      let depth = 1;
      let end = j;
      while (end < tokens.length) {
        if (tokens[end].text === '(') depth++;
        if (tokens[end].text === ')' && --depth === 0) break;
        end++;
      }
      const arg = tokens[j]?.text;
      if (!quoted.test(arg) || (arg.startsWith('\x60') && arg.includes('${')) ||
          (end !== j + 1 && tokens[j + 1]?.text !== ',')) {
        add('REVERSE', offset, src.slice(tokens[i + 1].offset + 1, tokens[end]?.offset).trim(), 'runtime');
        continue;
      }
      isType = typeImport(tokens, i, end);
    } else {
      if (text === 'require') continue;
      if (!quoted.test(tokens[j]?.text)) {
        j = fromIndex(tokens, j);
        if (j < 0) continue;
        isType = typeClause(tokens, i + 1, j);
        j++;
      }
    }
    const spec = tokens[j].text.slice(1, -1);
    const reason = dependency(file, spec);
    if (reason) add(reason, tokens[j].offset + 1, spec, isType ? 'type' : 'runtime');
  }
}

// 每段字符串带着源码位置。拼接、插值后，诊断仍指向写下表名的地方。
function stringParts(token, constants) {
  const { text, offset } = token;
  if (!quoted.test(text)) return constants.get(text);
  if (!/\\|\$\{/.test(text)) return text.length > 2 ? [{ text: text.slice(1, -1), offset: offset + 1 }] : [];
  const parts = [];
  let start = 1;
  for (const match of text.matchAll(interpolation)) {
    const [raw, binding] = match;
    if (binding !== undefined && text[0] !== '\x60') continue;
    if (match.index > start) parts.push({ text: text.slice(start, match.index), offset: offset + start });
    const at = offset + match.index;
    if (binding === undefined) {
      parts.push({ text: ({ n: '\n', t: '\t', r: '\r' })[raw[1]] ?? raw[1], offset: at });
    } else {
      const expr = tokenize(binding);
      for (const token of expr) token.offset += at + 2;
      const value = stringExpression(expr, 0, constants);
      if (value.next === expr.length && value.next) parts.push(...value.parts);
      else parts.push({ text: '?', offset: at });
    }
    start = match.index + raw.length;
  }
  if (start < text.length - 1) parts.push({ text: text.slice(start, -1), offset: offset + start });
  return parts;
}

// 常量声明、模板表达式和调用参数共用同一套拼接规则。遇到未知值即停止。
function stringExpression(tokens, start, constants) {
  const parts = [];
  let next = start;
  for (let i = start; i < tokens.length; i = next + 1) {
    if (tokens[i].text === '(') {
      const group = stringExpression(tokens, i + 1, constants);
      if (group.next === i + 1 || tokens[group.next]?.text !== ')') break;
      parts.push(...group.parts);
      i = group.next;
    } else {
      const value = stringParts(tokens[i], constants);
      if (!value) break;
      parts.push(...value);
    }
    next = i + 1;
    if (tokens[next]?.text !== '+') break;
  }
  return { parts, next };
}

const sqlToken = /--[^\n\r]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|\x60(?:\x60\x60|[^\x60])*\x60|\[[^\]]*\]|[\p{L}\p{M}\p{N}\p{Pc}$]+|\S/gu;
const tableName = /^host_\w*\??$/i;
const endFrom = /^(?:where|group|having|window|order|limit|returning|set|values|union|except|intersect)$/;

// 只把同一条 prepare(...).get(...) 等调用里的位置参数与问号配对。
function boundNames(tokens, after, constants) {
  const word = (i) => tokens[i]?.text;
  if (word(after) !== ')' || word(after + 1) !== '.' || word(after + 3) !== '(' ||
      !/^(?:get|all|iterate|bind|run)$/.test(word(after + 2))) return [];
  const names = [];
  for (let j = after + 4; j < tokens.length && word(j) !== ')'; j++) {
    const { parts, next } = stringExpression(tokens, j, constants);
    j = next === j ? j + 1 : next;
    if (word(j) !== ',' && word(j) !== ')') return [];
    names.push(parts.length ? { name: parts.map((part) => part.text).join(''), offset: parts[0].offset } : null);
    if (word(j) === ')') break;
  }
  return names;
}

function checkSql(parts, tableArgument, bindings, report) {
  const sql = parts.map((part) => part.text).join('');
  if (!bindings.length && !/host_/i.test(sql)) return;
  const words = [];
  for (const { 0: raw, index } of sql.matchAll(sqlToken)) {
    if (raw.startsWith('--') || raw.startsWith('/*')) continue;
    const quotedName = /^['"\x60\[]/.test(raw);
    const name = quotedName ? raw.slice(1, -1) : raw;
    words.push({ key: raw[0] === "'" ? "'" : quotedName ? '' : raw.toLowerCase(), name, offset: index + Number(quotedName) });
  }
  const key = (i) => words[i]?.key;
  let parameter = 0;
  const found = (i) => {
    while (key(i) === '(') i++;
    if (key(i) === '?') {
      const value = bindings[parameter];
      if (value && tableName.test(value.name)) report(value.offset, value.name);
      return;
    }
    if (!tableName.test(words[i]?.name)) return;
    let { name, offset } = words[i];
    for (const part of parts) {
      if (offset < part.text.length) return report(part.offset + offset, name);
      offset -= part.text.length;
    }
  };
  if (tableArgument && words.length === 1 && key(0) !== '?') found(0);

  // 每层括号有自己的 FROM 列表。函数参数、子查询和 ORDER BY 的逗号不会开始下一张表。
  const parents = [];
  let scope = {};
  const catalogColumn = (i) => {
    if (!scope.catalog) return false;
    while (key(i) === ')' || key(i - 1) === 'collate') i -= key(i) === ')' ? 1 : 2;
    if (key(i) === "'" || !/^(?:name|tbl_name)$/i.test(words[i]?.name)) return false;
    return key(i - 1) !== '.' || scope.catalog.has(words[i - 2]?.name.toLowerCase());
  };
  for (let i = 0; i < words.length; i++) {
    const word = key(i);
    if (scope.list && (key(i - 1) === '(' || key(i - 1) === ',')) found(i);
    if (word === '?') parameter++;
    if (word === '(') {
      parents.push(scope);
      scope = {
        catalog: scope.catalog,
        list: key(i - 1) === 'in' && catalogColumn(i - 2),
        from: scope.from && /^(?:from|join|,)$/.test(key(i - 1)),
      };
      continue;
    }
    if (word === ')') {
      scope = parents.pop() ?? {};
      continue;
    }
    if (word === ';' || word === 'select') scope = {};
    if (endFrom.test(word)) scope.from = false;
    if (word === 'from') {
      if (key(i - 1) === 'distinct' && (key(i - 2) === 'is' || (key(i - 2) === 'not' && key(i - 3) === 'is'))) continue;
      scope.from = true;
    }
    if (word === 'index' || word === 'trigger') scope.ddl = true;
    if ((word === '=' || word === 'is') && catalogColumn(i - 1)) {
      let j = i + 1;
      if (key(j) === '=' || key(j) === 'not') j++;
      if (key(j) === 'distinct' && key(j + 1) === 'from') j += 2;
      found(j);
    }
    if (/^(?:pragma_)?table_x?info$/.test(word) && key(i + 1) === '(') found(i + 2);
    if (!/^(?:from|join|into|update|references|table)$/.test(word) &&
        !(scope.from && word === ',') && !(scope.ddl && word === 'on')) continue;

    let j = i + 1;
    if (key(j) === 'if') j += key(j + 1) === 'not' ? 3 : 2;
    if (key(j) === 'or') j += 2;
    while (key(j) === '(') j++;
    if (key(j + 1) === '.') j += 2;
    if (/^sqlite_(?:temp_)?(?:master|schema)$/i.test(words[j]?.name)) {
      scope.catalog ??= new Set();
      scope.catalog.add(words[j].name.toLowerCase());
      const alias = key(j + 1) === 'as' ? j + 2 : j + 1;
      if (words[alias]) scope.catalog.add(words[alias].name.toLowerCase());
    }
    found(j);
  }
}

function checkTables(tokens, add) {
  const scopes = [new Map()];
  let nextDeclaration = -1;
  const reported = new Set();
  const report = (offset, name) => {
    const key = offset + '/' + name;
    if (reported.has(key)) return;
    reported.add(key);
    add('HOST_TABLE', offset, name, 'sql');
  };
  const word = (i) => tokens[i]?.text;
  for (let i = 0; i < tokens.length; i++) {
    if (word(i) === '{') scopes.push(new Map(scopes.at(-1)));
    if (word(i) === '}' && scopes.length > 1) scopes.pop();
    const constants = scopes.at(-1);
    let declaration;
    if (word(i - 1) === '=') {
      const name = word(i - 3) === ':' ? i - 4 : i - 2;
      if (word(name - 1) === 'const' || name === nextDeclaration) {
        declaration = word(name);
        constants.delete(declaration);
      }
    }
    const tableArgument = word(i - 1) === '(' && /^(?:table|query|prepare|exec)$/.test(word(i - 2));
    if (!declaration && !tableArgument && !quoted.test(word(i)) && word(i + 1) !== '+') continue;
    const { parts, next } = stringExpression(tokens, i, constants);
    if (next === i) continue;
    i = next - 1;
    if (declaration) {
      constants.set(declaration, parts);
      if (word(i + 1) === ',') nextDeclaration = i + 2;
    }
    const bindings = tableArgument ? boundNames(tokens, i + 1, constants) : [];
    checkSql(parts, tableArgument, bindings, report);
  }
}

function checkSource(file, src, add) {
  if (file.endsWith('.json')) {
    for (const m of src.matchAll(/"([^"\r\n]+)"\s*:/g)) {
      const reason = dependency(file, m[1]);
      if (reason) add(reason, m.index + 1, m[1], 'manifest');
    }
    return false;
  }
  const tokens = tokenize(src);
  checkModules(file, src, tokens, add);
  if (/host_|\+|\$\{/i.test(src)) checkTables(tokens, add);
  // 模板的文本和表达式分开检查，表达式中仍可能调用 require 或执行查询。
  for (const token of tokens) {
    if (token.text[0] !== '\x60' || !/import|require|host_/i.test(token.text)) continue;
    for (const match of token.text.matchAll(interpolation)) {
      if (!match[1]) continue;
      const base = token.offset + match.index + 2;
      checkSource(file, match[1], (reason, offset, target, kind) => add(reason, base + offset, target, kind));
    }
  }
  return tokens.length > 0;
}

export function isV22Path(file) {
  return roots.some((dir) => file.startsWith(dir + '/'));
}

export function isV22Project(root) {
  return ['.git', 'scripts/v22-guard.mjs', 'apps/server/v22', 'apps/web/src/v22', 'packages/authority-store/v22', ...layers]
    .some((rel) => existsSync(join(root, rel)));
}

function discover(root) {
  const files = [];
  const manifests = [];
  function walk(dir) {
    for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (item.name.startsWith('.')) continue;
      const file = dir + '/' + item.name;
      if (item.isDirectory() && !ignored.test(item.name)) walk(file);
      if (!item.isFile()) continue;
      if (source.test(item.name) && !testFile.test(item.name)) files.push(file);
      if (item.name === 'package.json') manifests.push(file);
    }
  }
  for (const dir of roots) if (existsSync(join(root, dir))) walk(dir);
  return { files: files.sort(), manifests: manifests.sort() };
}

export function scan(root, { requireNonEmpty = true } = {}) {
  const { files, manifests } = discover(root);
  const covered = new Set();
  const violations = [];
  for (const file of [...files, ...manifests]) {
    const raw = readFileSync(join(root, file), 'utf8');
    const hasCode = checkSource(file, raw, (reason, offset, target, kind) => {
      const prefix = raw.slice(0, offset);
      const line = prefix.split('\n').length;
      const column = [...prefix.slice(prefix.lastIndexOf('\n') + 1)].length + 1;
      violations.push({ reason, file, line, column, target, kind, exitPackage: exitPackage(file, reason), fix: fixes[reason] });
    });
    if (hasCode && !/\.d\.[cm]?ts$/.test(file)) {
      for (const dir of required) {
        if (dir === 'apps/web/src/portals' && file.startsWith(dir + '/clients/')) continue;
        if (file === dir || file.startsWith(dir + '/')) covered.add(dir);
      }
    }
  }
  if (requireNonEmpty) {
    for (const file of required) {
      if (!covered.has(file)) {
        violations.push({ reason: 'EMPTY', file, line: 1, column: 1, target: file, kind: 'source', exitPackage: '', fix: fixes.EMPTY });
      }
    }
  }
  violations.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.column - b.column));
  return { reason: violations[0]?.reason ?? '', scanned: files.length, files, manifests, violations };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = scan(process.argv[2] ?? process.cwd());
  process.stdout.write(JSON.stringify(report) + '\n');
  if (report.reason) process.exitCode = 1;
}
