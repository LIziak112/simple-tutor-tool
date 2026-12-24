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

// 只沿当前表达式和它的外层声明回溯。跳过完整的兄弟成员、函数参数和泛型实参。
function typeImport(tokens, i) {
  const word = (j) => tokens[j]?.text;
  if (word(i) === 'require') {
    return word(i - 1) === '=' && word(i - 3) === 'type' && word(i - 4) === 'import';
  }
  const opener = (j) => {
    const close = word(j);
    const open = ({ ')': '(', ']': '[', '}': '{', '>': '<' })[close];
    if (!open || (close === '>' && word(j - 1) === '=')) return j;
    let depth = 1;
    for (let k = j - 1; k >= 0; k--) {
      if (word(k) === close && !(close === '>' && word(k - 1) === '=')) depth++;
      if (word(k) === open && --depth === 0) return k;
    }
    return j;
  };
  // 只有后面配对的 > 才能把当前引用放进类型参数。值比较里的 < 不跨语句生效。
  const generic = (start) => {
    let depth = 1;
    let nested = 0;
    for (let k = start + 1; k < tokens.length; k++) {
      const token = word(k);
      if (/^[{[(]$/.test(token)) nested++;
      if (/^[}\])]$/.test(token) && --nested < 0) break;
      if (token === ';' && !nested) break;
      if (token === '<') depth++;
      if (token === '>' && word(k - 1) !== '=' && --depth === 0) return k > i;
    }
    return false;
  };
  const container = (j) => {
    for (let k = j - 1; k >= 0; k = opener(k) - 1) {
      if (/^[{[(]$/.test(word(k)) || (word(k) === '<' && generic(k))) return k;
    }
    return -1;
  };
  let annotation = false;
  let method = false;
  let branch = false;
  for (let j = i - 1; j >= 0; j--) {
    const token = word(j);
    if (token === '>' && word(j - 1) === '=') {
      if (word(j - 2) !== ')') return false;
      j--;
      continue;
    }
    if (token === '=') {
      const name = word(j - 1) === '>' ? opener(j - 1) - 1 : j - 1;
      return method || word(name - 1) === 'type' || word(container(j)) === '<';
    }
    if ((token === '|' || token === '&' || token === '?') && word(j - 1) === token) return false;
    if (token === ':') {
      annotation = true;
      method = word(j - 1) === ')';
    } else if (token === '?' && word(j + 1) !== ':' && !(method && word(j + 1) === '(')) {
      annotation = method = false;
      branch = true;
    } else if (token === ',' || token === ';') {
      j = container(j);
      if (j < 0) return annotation;
      j++;
    } else if (/^[{[(]$/.test(token)) {
      if (method || (token === '(' && annotation)) return true;
      if (token === '{' && (!annotation || word(j - 1) === ')')) return false;
      annotation = false;
    } else if ((token === '<' && generic(j)) || (token === 'extends' && branch)) {
      return true;
    } else if (((token === 'as' || token === 'satisfies') && !branch) || /^(?:keyof|implements|interface|class)$/.test(token)) {
      return true;
    } else if (/^(?:function|const|let|var|return|throw|await|yield|default)$/.test(token)) {
      return annotation;
    } else {
      j = opener(j);
    }
  }
  return annotation;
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
      isType = typeImport(tokens, i);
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
  if (!quoted.test(text)) {
    const value = constants.get(text);
    return Array.isArray(value) ? value : undefined;
  }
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

const sqlToken = /--[^\n\r]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|\x60(?:\x60\x60|[^\x60])*\x60|\[[^\]]*\]|\?\d*|[:@$][\p{L}\p{M}\p{N}\p{Pc}$]+|[\p{L}\p{M}\p{N}\p{Pc}$]+|==|\S/gu;
const tableName = /^host_\w*\??$/i;
const tablePragma = /^(?:table_info|table_xinfo|table_list|index_list|foreign_key_list|foreign_key_check|integrity_check|quick_check)$/;
const catalogName = /^(?:sqlite_(?:temp_)?(?:master|schema)|pragma_table_list)$/;
const endFrom = /^(?:where|group|having|window|order|limit|returning|set|values|union|except|intersect)$/;
const afterTable = /^(?:join|left|right|inner|outer|full|cross|natural|on|using|indexed|not|,|;|\()$/;

// 仅展开这次调用的实参。对象的键保留原始大小写，未知表达式仍占用参数位置。
function argumentRanges(tokens, open) {
  const ranges = [];
  let start = open + 1;
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const text = tokens[i].text;
    if (!depth && /^[,)\]}]$/.test(text)) {
      if (i > start || text === ',') ranges.push([start, i]);
      if (text !== ',') break;
      start = i + 1;
    } else if (/^[[({]$/.test(text)) depth++;
    else if (/^[)\]}]$/.test(text)) depth--;
  }
  return ranges;
}

function readBindings(tokens, open, constants) {
  const word = (i) => tokens[i]?.text;
  const ranges = argumentRanges(tokens, open);
  const bindings = [];
  const object = word(open) === '{';
  for (let [start, end] of ranges) {
    let key = '';
    if (object) {
      const first = word(start);
      if (!first) continue;
      key = quoted.test(first) ? first.slice(1, -1) : first;
      if (first === '[') {
        const field = stringExpression(tokens, start + 1, constants);
        if (word(field.next) !== ']') continue;
        key = field.parts.map((part) => part.text).join('');
        start = field.next;
      }
      if (word(start + 1) === ':') start += 2;
      else if (end !== start + 1) continue;
    } else if (start === open + 1) {
      const first = word(start);
      const group = end === start + 1 ? constants.get(first)?.group : undefined;
      if (first === '{' || (ranges.length === 1 && first === '[')) {
        bindings.push(...readBindings(tokens, start, constants));
        continue;
      }
      if (group) {
        bindings.push(...group);
        continue;
      }
    }
    const { parts, next } = stringExpression(tokens, start, constants);
    const value = next === end && parts.length ? { name: parts.map((part) => part.text).join(''), offset: parts[0].offset } : null;
    bindings.push({ key, value });
  }
  return bindings;
}

function boundNames(tokens, after, constants) {
  const word = (i) => tokens[i]?.text;
  while (word(after) === ')' && word(after + 1) === '.' && word(after + 3) === '(') {
    if (/^(?:get|all|iterate|bind|run)$/.test(word(after + 2))) return readBindings(tokens, after + 3, constants);
    if (!/^(?:raw|pluck)$/.test(word(after + 2))) break;
    after += word(after + 4) === ')' ? 4 : 5;
  }
  return [];
}

// SQLite 先给每个占位符编号。项目驱动先绑定对象，再用位置值覆盖匿名和 ?NNN 槽。
function sqlGroups(sql, bindings) {
  const root = [];
  const stack = [root];
  const slots = new Map();
  const names = new Map();
  const parameters = [];
  let largest = 0;
  for (const { 0: raw, index } of sql.matchAll(sqlToken)) {
    if (raw.startsWith('--') || raw.startsWith('/*')) continue;
    if (raw === ')') {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const quotedName = /^['"\x60\[]/.test(raw);
    const name = quotedName ? raw.slice(1, -1) : raw;
    const token = { key: raw[0] === "'" ? "'" : quotedName ? '' : raw.toLowerCase(), name, offset: index + Number(quotedName) };
    stack.at(-1).push(token);
    if (raw === '(') {
      token.items = [];
      stack.push(token.items);
    } else if (raw[0] === '?' || /^[:@$]./.test(raw)) {
      const slot = raw[0] === '?' ? Number(raw.slice(1)) || largest + 1 : names.get(raw) ?? largest + 1;
      largest = Math.max(largest, slot);
      if (raw !== '?' && !slots.has(slot)) {
        slots.set(slot, raw);
        names.set(raw, slot);
        names.set(raw.slice(1), slot);
      }
      token.slot = slot;
      parameters.push(token);
    }
  }
  const values = new Map();
  let position = 0;
  for (const { key, value } of bindings) {
    if (key) values.set(names.get(key), value);
    else {
      do { position++; } while (/^[:@$]/.test(slots.get(position)));
      values.set(position, value);
    }
  }
  for (const token of parameters) token.value = values.get(token.slot);
  return root;
}

// 仅剥去包住整个操作数的括号和排序规则。保留列的限定名，不把普通列当成字符串值。
function operand(items) {
  let end = items.length;
  while (items[end - 2]?.key === 'collate') end -= 2;
  if (end === 1 && items[0].items) return operand(items[0].items);
  if (end === 1) return items[0];
  if ((end === 3 || end === 5) && items[end - 2].key === '.') {
    return { ...items[end - 1], qualifier: items[end - 3].name.toLowerCase() };
  }
}

function columnInCatalog(token, scope) {
  if (!token || token.key === "'" || !/^(?:name|tbl_name)$/i.test(token.name)) return false;
  const matches = (source) => catalogName.test(source) && (source !== 'pragma_table_list' || token.name.toLowerCase() === 'name');
  for (let current = scope; current; current = current.parent) {
    const { sources } = current;
    if (token.qualifier) {
      if (sources.has(token.qualifier)) return matches(sources.get(token.qualifier));
    } else if (sources.size) return [...sources.values()].some(matches);
  }
  return false;
}

function checkComparisons(words, scope, found) {
  const key = (i) => words[i]?.key;
  const literal = (token) => {
    if (token?.key === "'" || token?.slot) found(token);
  };
  for (let i = 0; i < words.length; i++) {
    const op = key(i);
    if (!/^(?:=|==|is|in|like|glob)$/.test(op)) continue;
    let left = i - 1;
    if (key(left) === 'not') left--;
    while (key(left - 1) === 'collate') left -= 2;
    const start = key(left - 1) === '.' ? left - 2 : left;
    if (start < 0 || key(start - 1) === '|') continue;
    const a = operand(words.slice(start, left + 1));
    if (op === 'in') {
      if (!words[i + 1]?.items || !columnInCatalog(a, scope)) continue;
      const list = words[i + 1].items;
      let first = 0;
      for (let j = 0; j <= list.length; j++) {
        if (j === list.length || list[j].key === ',') {
          literal(operand(list.slice(first, j)));
          first = j + 1;
        }
      }
      continue;
    }
    let right = i + 1;
    if (op === 'is' && key(right) === 'not') right++;
    if (op === 'is' && key(right) === 'distinct' && key(right + 1) === 'from') right += 2;
    let end = right + 1;
    while (key(end) === '.') end += 2;
    if (key(end) === '|') continue;
    const b = operand(words.slice(right, end));
    if (columnInCatalog(a, scope)) literal(b);
    if (columnInCatalog(b, scope)) literal(a);
  }
}

function checkSql(parts, call, bindings, report) {
  const sql = parts.map((part) => part.text).join('');
  if (!/host_/i.test(sql) && (!bindings.length || !/(?:pragma|sqlite)_/i.test(sql))) return;
  const found = (token) => {
    if (token?.slot) {
      const { value } = token;
      if (value && tableName.test(value.name)) report(value.offset, value.name);
      return;
    }
    if (!tableName.test(token?.name)) return;
    let { name, offset } = token;
    for (const part of parts) {
      if (offset < part.text.length) return report(part.offset + offset, name);
      offset -= part.text.length;
    }
  };
  const words = sqlGroups(sql, bindings);
  if (call && words.length === 1 && !words[0].slot) found(words[0]);

  // 递归处理括号，但只让当前查询的 FROM、JOIN 和同名 CTE 影响本层。先收全来源再判断投影和条件。
  function query(items, parent, hidden, groupFrom = false) {
    const key = (i) => items[i]?.key;
    const name = (i) => items[i]?.name.toLowerCase() ?? '';
    if (items.some((w) => w.key === ';')) {
      let first = 0;
      for (let j = 0; j <= items.length; j++) {
        if (j === items.length || key(j) === ';') {
          if (j > first) query(items.slice(first, j), parent, hidden);
          first = j + 1;
        }
      }
      return;
    }
    if (key(0) === 'with') {
      const bodies = [];
      hidden = new Set(hidden);
      let i = key(1) === 'recursive' ? 2 : 1;
      while (i < items.length) {
        const cte = name(i++);
        if (key(i) === '(') i++;
        if (key(i++) !== 'as') break;
        if (key(i) === 'not') i++;
        if (key(i) === 'materialized') i++;
        if (key(i) !== '(') break;
        hidden.add(cte);
        bodies.push(items[i++].items);
        if (key(i) !== ',') break;
        i++;
      }
      if (bodies.length) {
        for (const body of bodies) query(body, parent, hidden);
        query(items.slice(i), parent, hidden);
        return;
      }
    }
    if (key(0) === 'pragma' || (!parent && call === 'pragma')) {
      let i = key(0) === 'pragma' ? 1 : 0;
      if (key(i + 1) === '.') i += 2;
      if (tablePragma.test(name(i))) {
        if (key(i + 1) === '=') found(items[i + 2]);
        else if (key(i + 1) === '(') found(operand(items[i + 1].items));
      }
    }
    const scope = { sources: new Map(), parent };
    const joined = new Set();
    let from = groupFrom;
    let ddl = false;
    for (let i = groupFrom ? -1 : 0; i < items.length; i++) {
      const word = key(i);
      if (/^(?:union|except|intersect)$/.test(word)) {
        query(items.slice(0, i), parent, hidden);
        query(items.slice(i + 1), parent, hidden);
        return;
      }
      if (endFrom.test(word)) from = false;
      if (word === 'from') {
        if (key(i - 1) === 'distinct' && (key(i - 2) === 'is' || (key(i - 2) === 'not' && key(i - 3) === 'is'))) continue;
        from = true;
      }
      if (word === 'index' || word === 'trigger') ddl = true;
      const source = i < 0 || word === 'from' || word === 'join' || (from && word === ',');
      if (!source && !/^(?:in|into|update|references|table)$/.test(word) && !(ddl && word === 'on')) continue;
      let j = i + 1;
      if (key(j) === 'if') j += key(j + 1) === 'not' ? 3 : 2;
      if (key(j) === 'or') j += 2;
      const qualified = key(j + 1) === '.';
      if (qualified) j += 2;
      const table = items[j];
      if (!table) continue;
      let origin = name(j);
      let local = !qualified && (source || word === 'in') && hidden.has(origin);
      if (table.items) {
        if (!source) continue;
        if (!/^(?:select|with|values)$/.test(table.items[0]?.key)) joined.add(j);
        const inner = operand(table.items);
        origin = inner?.name.toLowerCase() ?? '';
        local = !inner?.qualifier && hidden.has(origin);
      } else if (!local) {
        found(table);
        if (name(j).startsWith('pragma_') && tablePragma.test(name(j).slice(7)) && key(j + 1) === '(') {
          const args = items[j + 1].items;
          const comma = args.findIndex((arg) => arg.key === ',');
          const arg = operand(comma < 0 ? args : args.slice(0, comma));
          if (arg?.key === "'" || arg?.slot) found(arg);
        }
      }
      if (!source) continue;
      let alias = j + (key(j + 1) === '(' ? 2 : 1);
      if (key(alias) === 'as') alias++;
      const named = items[alias] && !endFrom.test(key(alias)) && !afterTable.test(key(alias));
      scope.sources.set(named ? name(alias) : origin, local ? '' : origin);
    }
    checkComparisons(items, scope, found);
    for (let i = 0; i < items.length; i++) {
      if (items[i].items) query(items[i].items, scope, hidden, joined.has(i));
    }
  }
  query(words, null, new Set());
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
    if (word(i) === '}' && scopes.length > 1) scopes.pop();
    const constants = scopes.at(-1);
    let declaration;
    if (word(i - 1) === '=') {
      const name = word(i - 3) === ':' ? i - 4 : i - 2;
      if (word(name - 1) === 'const' || name === nextDeclaration) {
        declaration = word(name);
        constants.delete(declaration);
        if (word(i) === '{' || word(i) === '[') {
          constants.set(declaration, { group: readBindings(tokens, i, constants) });
        }
      }
    }
    if (word(i) === '{') scopes.push(new Map(constants));
    const call = word(i - 1) === '(' && /^(?:table|query|prepare|exec|pragma)$/.test(word(i - 2)) ? word(i - 2) : '';
    if (!declaration && !call && !quoted.test(word(i)) && word(i + 1) !== '+') continue;
    const { parts, next } = stringExpression(tokens, i, constants);
    if (next === i) continue;
    i = next - 1;
    if (declaration) {
      constants.set(declaration, parts);
      if (word(i + 1) === ',') nextDeclaration = i + 2;
    }
    const bindings = call ? boundNames(tokens, i + 1, constants) : [];
    checkSql(parts, call, bindings, report);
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
