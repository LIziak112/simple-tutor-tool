import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { escapePattern, quoted, tokenize } from './v22-source-lexer.mjs';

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
    let constraint = false;
    for (let k = start + 1; k < tokens.length; k++) {
      const token = word(k);
      if (/^[{[(]$/.test(token)) nested++;
      if (/^[}\])]$/.test(token) && --nested < 0) break;
      if (token === ';' && !nested) break;
      if (!nested && token === 'extends') constraint = true;
      if (!nested && token === '?' && !constraint && word(k + 1) !== ':') return false;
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
  const moduleRef = word(i) === 'import' || word(i)?.startsWith('\x60');
  // 从条件的假分支回溯时，跳过整个真分支，其中 as 和 satisfies 只约束该分支。
  const question = (colon) => {
    // 可选属性、形参和方法签名中的问号并不引入条件分支。
    if (word(colon - 1) === '?') return -1;
    if (word(colon - 1) === ')') {
      const open = opener(colon - 1);
      if (word(open - 1) === '?' && (word(open + 1) === ')' || word(open + 2) === ':' ||
          (word(open + 2) === '?' && word(open + 3) === ':'))) return -1;
    }
    let depth = 0;
    for (let k = colon - 1; k >= 0; k = opener(k) - 1) {
      const text = word(k);
      if (/^[,;{[(]$/.test(text)) break;
      if (text === ':') depth++;
      if (text === '?' && word(k - 1) !== '?' && word(k + 1) !== '?' && word(k + 1) !== '.') {
        if (!depth) return k;
        depth--;
      }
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
      const start = moduleRef ? question(j) : -1;
      if (start >= 0) {
        j = start;
        annotation = method = false;
        branch = true;
        continue;
      }
      annotation = true;
      method = word(j - 1) === ')';
    } else if (token === '?' && word(j + 1) !== ':' && !(method && word(j + 1) === '(')) {
      annotation = method = false;
      branch = true;
    } else if (moduleRef && token === 'in' && word(j - 2) === '[') {
      // 映射键和计算属性同形，继续看外层声明以区分类型和值。
      let open = j - 3;
      if (word(open) === 'readonly') open--;
      if (word(open) === '+' || word(open) === '-') open--;
      if (word(open) === '{') j = open;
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

function checkModules(file, src, tokens, add, templateType) {
  for (let i = 0; i < tokens.length; i++) {
    const { text, offset, expressions } = tokens[i];
    if (expressions) {
      // 插值可嵌在模板字面量类型里。只在遇到 import 时回溯，普通模板省去类型判断。
      const inType = () => typeImport(tokens, i) || templateType?.();
      for (const expr of expressions) checkModules(file, src, expr.tokens, add, inType);
    }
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
      isType = typeImport(tokens, i) || (text === 'import' && templateType?.());
    } else {
      if (text === 'require') continue;
      if (!quoted.test(tokens[j]?.text)) {
        j = fromIndex(tokens, j);
        if (j < 0) continue;
        isType = typeClause(tokens, i + 1, j);
        j++;
      }
    }
    const raw = tokens[j].text;
    const spec = raw.includes('\\') ? stringParts(tokens[j], new Map()).map((part) => part.text).join('') : raw.slice(1, -1);
    const reason = dependency(file, spec);
    if (reason) add(reason, tokens[j].offset + 1, spec, isType ? 'type' : 'runtime');
  }
}

// 静态模块路径和 SQL 文本共用字面量解码，调用方仍使用原文偏移。
function decodeEscape(raw) {
  const code = raw.slice(1);
  if (/^[\n\r\u2028\u2029]/.test(code)) return '';
  if (code.length === 11 && code[0] === 'u' && code[5] === '\\') {
    return String.fromCharCode(parseInt(code.slice(1, 5), 16), parseInt(code.slice(7), 16));
  }
  if (code.length > 1 && (code[0] === 'x' || code[0] === 'u')) {
    const point = parseInt(code[1] === '{' ? code.slice(2, -1) : code.slice(1), 16);
    if (point <= 0x10ffff) return String.fromCodePoint(point);
  }
  return ({ 0: '\0', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' })[code] ?? code;
}

// 每段字符串带着源码位置。拼接、插值后，诊断仍指向写下表名的地方。
function stringParts(token, constants) {
  const { text, offset } = token;
  if (!quoted.test(text)) {
    const value = constants.get(text);
    return Array.isArray(value) ? value : undefined;
  }
  if (!token.expressions && !text.includes('\\')) {
    return text.length > 2 ? [{ text: text.slice(1, -1), offset: offset + 1 }] : [];
  }
  const parts = [];
  let start = 1;
  function literal(end) {
    const base = start;
    for (const match of text.slice(base, end).matchAll(escapePattern)) {
      const at = base + match.index;
      if (at > start) parts.push({ text: text.slice(start, at), offset: offset + start });
      const decoded = decodeEscape(match[0]);
      if (decoded) parts.push({ text: decoded, offset: offset + at });
      start = at + match[0].length;
    }
    if (start < end) parts.push({ text: text.slice(start, end), offset: offset + start });
  }
  for (const expr of token.expressions ?? []) {
    literal(expr.start - offset);
    const value = stringExpression(expr.tokens, 0, constants);
    if (value.next === expr.tokens.length && value.next) parts.push(...value.parts);
    else parts.push({ text: '?', offset: expr.start });
    start = expr.end - offset;
  }
  literal(text.length - 1);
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

const sqlToken = /--[^\n\r]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|\x60(?:\x60\x60|[^\x60])*\x60|\[[^\]]*\]|\?\d*|[:@$][\p{L}\p{M}\p{N}\p{Pc}$]+|[\p{L}\p{M}\p{N}\p{Pc}$]+|\|\||==|\S/gu;
const tableName = /^host_\w*\??$/i;
const tablePragma = /^(?:table_info|table_xinfo|table_list|index_list|foreign_key_list|foreign_key_check|integrity_check|quick_check)$/;
const catalogName = /^(?:sqlite_(?:temp_)?(?:master|schema)|pragma_table_list)$/;
const endFrom = /^(?:where|group|having|window|order|limit|returning|set|values|union|except|intersect)$/;
const afterTable = /^(?:join|left|right|inner|outer|full|cross|natural|on|using|indexed|not|,|;|\()$/;
const expressionStart = /^(?:select|distinct|all|where|having|on|and|or|not|when|then|else|case|by|returning)$/;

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

// 括号和简单的 TS 断言不会改变绑定值，无论它来自声明、整个参数还是展开项。
function valueRange(tokens, pairs, start, end) {
  while (end - start >= 2) {
    if (tokens[end - 2].text === 'as') end -= 2;
    else if (tokens[start].text === '(' && pairs[start] === end - 1) { start++; end--; }
    else break;
  }
  return [start, end];
}

function readBindings(tokens, open, constants, pairs) {
  const word = (i) => tokens[i]?.text;
  const ranges = argumentRanges(tokens, open);
  const bindings = [];
  const object = word(open) === '{';
  for (let [start, end] of ranges) {
    let key = '';
    const firstArg = start === open + 1;
    if (object) {
      const first = word(start);
      if (!first) continue;
      key = quoted.test(first) ? stringParts(tokens[start], constants).map((part) => part.text).join('') : first;
      if (first === '[') {
        const field = stringExpression(tokens, start + 1, constants);
        if (word(field.next) !== ']') continue;
        key = field.parts.map((part) => part.text).join('');
        start = field.next;
      }
      if (word(start + 1) === ':') start += 2;
      else if (end !== start + 1) continue;
    }
    const spread = !object && word(start) === '.' && word(start + 1) === '.' && word(start + 2) === '.';
    [start, end] = valueRange(tokens, pairs, spread ? start + 3 : start, end);
    if (!object && (spread || firstArg)) {
      const first = word(start);
      const group = end === start + 1 ? constants.get(first)?.group : undefined;
      if (pairs[start] === end - 1 && (first === '{' || ((spread || ranges.length === 1) && first === '['))) {
        bindings.push(...readBindings(tokens, start, constants, pairs));
        continue;
      }
      if (group) {
        bindings.push(...group);
        continue;
      }
      if (spread) break;
    }
    const { parts, next } = stringExpression(tokens, start, constants);
    const value = next === end && parts.length ? { name: parts.map((part) => part.text).join(''), offset: parts[0].offset } : null;
    bindings.push({ key, value });
  }
  return bindings;
}

function boundNames(tokens, after, constants, pairs) {
  const word = (i) => tokens[i]?.text;
  while (word(after + 1) === ')') {
    const before = pairs[after + 1] - 1;
    if (before >= 0 && !/^(?:return|await|[=(,:[!>])$/.test(word(before))) break;
    after++;
  }
  while (word(after + 1) === '.' && word(after + 3) === '(') {
    if (/^(?:get|all|iterate|bind|run)$/.test(word(after + 2))) return readBindings(tokens, after + 3, constants, pairs);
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

// 选择列表与纯常量子查询共用一个投影解析器。表达式整体有效时，末尾名称才是隐式别名。
function projection(items) {
  const last = items.at(-1);
  if (items.at(-2)?.key === 'as') {
    return { field: operand(items.slice(0, -2)), alias: last.name.toLowerCase() };
  }
  const field = operand(items);
  if (field || items.length < 2 || last.items || last.slot) return { field };
  return { field: operand(items.slice(0, -1)), alias: last.name.toLowerCase() };
}

// 只合并可确定的文本。比较仍指向第一段非空字面量或绑定值。
function operand(items) {
  let end = items.length;
  while (items[end - 2]?.key === 'collate') end -= 2;
  if (end === 1 && items[0].items) return operand(items[0].items);
  if (end === 1) return items[0];
  if (!end) return;
  items = items.slice(0, end);
  if (items[0].key === 'select') {
    const start = /^(?:distinct|all)$/.test(items[1]?.key) ? 2 : 1;
    const { field: value } = projection(items.slice(start));
    if (value?.key === "'" || value?.slot) return value;
    return;
  }
  if (items.some((word) => word.key === '||')) {
    let first;
    let name = '';
    let start = 0;
    for (let i = 0; i <= end; i++) {
      if (i < end && items[i].key !== '||') continue;
      const part = operand(items.slice(start, i));
      const text = part?.key === "'" ? part.name : part?.value?.name;
      if (text === undefined) return;
      if (text && !first) first = part;
      name += text;
      start = i + 1;
    }
    if (first?.slot) return { ...first, value: { ...first.value, name } };
    if (first) return { ...first, name };
    return;
  }
  if (end === 2 && items[0].key === 'cast') {
    const args = items[1].items;
    if (args?.at(-2)?.key === 'as' && args.at(-1).key === 'text') return operand(args.slice(0, -2));
  }
  if ((end === 3 || end === 5) && items[end - 2].key === '.') {
    return { ...items[end - 1], qualifier: items[end - 3].name.toLowerCase() };
  }
}

function columnInCatalog(token, scope) {
  if (!token || token.key === "'" || token.slot) return false;
  const name = token.name.toLowerCase();
  for (let current = scope; current; current = current.parent) {
    let matched = false;
    for (const source of current.sources) {
      if (token.qualifier && source.alias !== token.qualifier) continue;
      matched = true;
      const column = source.columns.find((c) => c.name === name);
      if (column) return column.catalog;
    }
    // SQLite 在 WHERE 和 ON 中先查原列，找不到时才查本层结果别名。
    if (!token.qualifier) {
      const projected = current.projection?.find((c) => c.name === name);
      if (projected) return projected.catalog;
    }
    if (matched) return false;
  }
  return false;
}

// 括号表组保留原表的可见名称，SELECT 子查询只暴露明确投影的列。
function projectedColumns(items, scope) {
  const columns = [];
  if (items[0]?.key !== 'select') return columns;
  let first = /^(?:distinct|all)$/.test(items[1]?.key) ? 2 : 1;
  for (let i = first; i <= items.length; i++) {
    const key = items[i]?.key;
    if (i !== items.length && key !== ',' && key !== 'from') continue;
    const expr = items.slice(first, i);
    first = i + 1;
    const { field, alias: label } = projection(expr);
    if (field?.key === '*') {
      for (const { alias, columns: fields } of scope.sources) {
        if (!field.qualifier || field.qualifier === alias) columns.push(...fields);
      }
    } else {
      columns.push({ name: (label ?? field?.name ?? '').toLowerCase(), catalog: columnInCatalog(field, scope) });
    }
    if (key === 'from') break;
  }
  return columns;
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
    let start = left;
    while (start >= 0) {
      while (key(start - 1) === 'collate' || key(start - 1) === '.') start -= 2;
      // 函数调用的参数括号不能独立作比较值。由 operand 决定整个调用能否静态求值。
      if (key(start) === '(' && start > 0 && !expressionStart.test(key(start - 1)) &&
          (!key(start - 1) || /^[\p{L}_]/u.test(key(start - 1)))) start--;
      if (key(start - 1) !== '||') break;
      start -= 2;
    }
    if (start < 0) continue;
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
    let end = right;
    do {
      if (key(end) === 'cast' && key(end + 1) === '(') end++;
      end++;
      while (key(end) === '.' || key(end) === 'collate') end += 2;
      if (key(end) !== '||') break;
      end++;
    } while (end < words.length);
    const b = operand(words.slice(right, end));
    if (columnInCatalog(a, scope)) literal(b);
    if (columnInCatalog(b, scope)) literal(a);
  }
}

function checkSql(parts, call, bindings, report) {
  const sql = parts.map((part) => part.text).join('');
  if (!/host_/i.test(sql) && ((!bindings.length && !sql.includes('||')) || !/(?:pragma|sqlite)_/i.test(sql))) return;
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
      return [];
    }
    if (key(0) === 'with') {
      const bodies = [];
      hidden = new Map(hidden);
      let i = key(1) === 'recursive' ? 2 : 1;
      while (i < items.length) {
        const cte = name(i++);
        const fields = key(i) === '(' ? items[i++].items.filter((w) => w.key !== ',') : [];
        if (key(i++) !== 'as') break;
        if (key(i) === 'not') i++;
        if (key(i) === 'materialized') i++;
        if (key(i) !== '(') break;
        hidden.set(cte, []);
        bodies.push({ cte, fields, body: items[i++].items });
        if (key(i) !== ',') break;
        i++;
      }
      if (bodies.length) {
        for (const { cte, fields, body } of bodies) {
          const columns = query(body, parent, hidden)[0]?.columns ?? [];
          hidden.set(cte, columns.map((column, j) => fields[j] ? { ...column, name: fields[j].name.toLowerCase() } : column));
        }
        return query(items.slice(i), parent, hidden);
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
    const scope = { sources: [], parent };
    const consumed = new Set();
    let from = groupFrom;
    let ddl = false;
    for (let i = groupFrom ? -1 : 0; i < items.length; i++) {
      const word = key(i);
      if (/^(?:union|except|intersect)$/.test(word)) {
        query(items.slice(0, i), parent, hidden);
        query(items.slice(i + 1), parent, hidden);
        return [];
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
      let alias = j + (key(j + 1) === '(' ? 2 : 1);
      if (key(alias) === 'as') alias++;
      const named = items[alias] && !endFrom.test(key(alias)) && !afterTable.test(key(alias));
      if (table.items) {
        if (!source) continue;
        consumed.add(j);
        const group = !/^(?:select|with|values)$/.test(table.items[0]?.key);
        const nested = query(table.items, group ? scope : parent, hidden, group);
        // 单表外层命名会替换内层别名，连接组外层命名仍保留各个成员。
        if (!named || nested.length > 1) scope.sources.push(...nested);
        if (named) scope.sources.push({ alias: name(alias), columns: nested.flatMap((rel) => rel.columns) });
        continue;
      }
      const origin = name(j);
      let columns = !qualified && (source || word === 'in') ? hidden.get(origin) : undefined;
      if (!columns) {
        found(table);
        columns = [];
        if (catalogName.test(origin)) {
          const fields = origin === 'pragma_table_list'
            ? ['schema', 'name', 'type', 'ncol', 'wr', 'strict']
            : ['type', 'name', 'tbl_name', 'rootpage', 'sql'];
          columns = fields.map((name) => ({ name, catalog: name === 'name' || name === 'tbl_name' }));
        }
        if (origin.startsWith('pragma_') && tablePragma.test(origin.slice(7)) && key(j + 1) === '(') {
          const args = items[j + 1].items;
          const comma = args.findIndex((arg) => arg.key === ',');
          const arg = operand(comma < 0 ? args : args.slice(0, comma));
          if (arg?.key === "'" || arg?.slot) found(arg);
        }
      }
      if (source) scope.sources.push({ alias: named ? name(alias) : origin, columns });
    }
    scope.projection = projectedColumns(items, scope);
    checkComparisons(items, scope, found);
    for (let i = 0; i < items.length; i++) {
      if (items[i].items && !consumed.has(i)) query(items[i].items, scope, hidden);
    }
    return groupFrom ? scope.sources : [{ alias: '', columns: scope.projection }];
  }
  query(words, null, new Map());
}

// 先配对定界符，声明列表中的逗号才不会和调用参数、数组元素、对象属性混淆。
function groupPairs(tokens) {
  const pairs = new Int32Array(tokens.length);
  const stack = [];
  for (let i = 0; i < tokens.length; i++) {
    const text = tokens[i].text;
    if (text.length !== 1) continue;
    if (text === '(' || text === '[' || text === '{') stack.push(i);
    else if (stack.length && (text === ')' || text === ']' || text === '}')) {
      const start = stack.pop();
      pairs[start] = i;
      pairs[i] = start;
    }
  }
  return pairs;
}

// 声明和简写箭头函数都只占当前表达式。跳过成对的括号，外层条件分支另算。
function expressionEnd(tokens, pairs, start) {
  const word = (i) => tokens[i]?.text;
  let branches = 0;
  let i = start;
  while (i < tokens.length) {
    const text = word(i);
    const prev = word(i - 1);
    if (/^(?:[,;)\]}]|let|var|return|export)$/.test(text) || (text === 'const' && prev !== 'as')) break;
    if (i > start && /^[\p{L}_$]/u.test(text) && text !== 'as' && prev !== 'as' &&
        (/^[)\]}]/.test(prev) || quoted.test(prev))) break;
    if (text === '?' && prev !== '?' && word(i + 1) !== '?' && word(i + 1) !== '.') branches++;
    if (text === ':') {
      if (!branches) break;
      branches--;
    }
    i = pairs[i] > i ? pairs[i] + 1 : i + 1;
  }
  return i;
}

function declarationsAt(tokens, pairs, i, declarations) {
  const word = (j) => tokens[j]?.text;
  const stable = word(i) === 'const';
  let j = i + 1;
  while (j < tokens.length) {
    const name = word(j++);
    if (word(j) === ':') {
      let angles = 0;
      for (j++; j < tokens.length; j++) {
        if (word(j) === '<') angles++;
        if (word(j) === '>' && word(j - 1) !== '=') angles--;
        if ((!angles && word(j) === ',') || word(j) === ';' || (word(j) === '=' && word(j + 1) !== '>')) break;
        if (pairs[j] > j) j = pairs[j];
      }
    }
    if (word(j) !== '=') break;
    const start = ++j;
    j = expressionEnd(tokens, pairs, start);
    declarations.set(start, { name, end: j, stable });
    if (word(j) !== ',') break;
    j++;
  }
}

function localValue(tokens, pairs, start, end, constants) {
  const word = (i) => tokens[i]?.text;
  [start, end] = valueRange(tokens, pairs, start, end);
  if (end === start + 1 && constants.has(word(start))) return constants.get(word(start));
  if ((word(start) === '[' || word(start) === '{') && pairs[start] === end - 1) {
    return { group: readBindings(tokens, start, constants, pairs) };
  }
  if (word(end - 1) === ')') {
    let open = pairs[end - 1];
    while (open > start && /^(?:raw|pluck)$/.test(word(open - 1)) && word(open - 2) === '.' && word(open - 3) === ')') {
      end = open - 2;
      open = pairs[end - 1];
    }
    if (open >= start + 3 && word(open - 1) === 'prepare' && word(open - 2) === '.') {
      for (let i = start; i < open - 2; i++) {
        if (!/^(?:[\p{L}\p{M}\p{N}\p{Pc}$]+|[().])$/u.test(word(i))) return;
      }
      const sql = stringExpression(tokens, open + 1, constants);
      if (sql.next === end - 1) return { statement: sql.parts };
    }
  }
  const value = stringExpression(tokens, start, constants);
  if (value.next === end && end > start) return value.parts;
}

// 新函数的同名形参会遮蔽外层常量。函数体内的运行时参数不作静态推断。
function childScope(tokens, pairs, i, constants) {
  const scope = new Map(constants);
  const word = (j) => tokens[j]?.text;
  const arrow = word(i - 1) === '>' && word(i - 2) === '=';
  const last = i - (arrow ? 3 : 1);
  if (word(last) === ')') {
    const open = pairs[last];
    if (arrow || word(open - 1) === 'function' || word(open - 2) === 'function') {
      for (const [arg] of argumentRanges(tokens, open)) scope.delete(word(arg));
    }
  } else if (arrow) scope.delete(word(last));
  return scope;
}

function checkTables(tokens, add, initial = new Map(), reported = new Set()) {
  const scopes = [initial];
  const declared = new Map();
  const pairs = groupPairs(tokens);
  const report = (offset, name) => {
    const key = offset + '/' + name;
    if (reported.has(key)) return;
    reported.add(key);
    add('HOST_TABLE', offset, name, 'sql');
  };
  const word = (i) => tokens[i]?.text;
  for (let i = 0; i < tokens.length; i++) {
    const text = tokens[i].text;
    const before = word(i - 1);
    const after = word(i + 1);
    if (text === '}' && scopes.length > 1) scopes.pop();
    const constants = scopes[scopes.length - 1];
    if (text === 'const' || text === 'let' || text === 'var') declarationsAt(tokens, pairs, i, declared);
    const declaration = before === '=' ? declared.get(i) : undefined;
    if (declaration) {
      constants.delete(declaration.name);
      const value = declaration.stable && localValue(tokens, pairs, i, declaration.end, constants);
      if (value) constants.set(declaration.name, value);
    }
    if (text === '{') scopes.push(childScope(tokens, pairs, i, constants));
    if (text === '>' && before === '=' && after !== '{' && constants.size) {
      const scope = childScope(tokens, pairs, i + 1, constants);
      if (scope.size < constants.size && !typeImport(tokens, i - 1)) {
        const end = expressionEnd(tokens, pairs, i + 1);
        checkTables(tokens.slice(i + 1, end), add, scope, reported);
        i = end - 1;
        continue;
      }
    }
    if ((after === '.' || after === ')') && before !== '.') {
      const statement = constants.get(text)?.statement;
      if (statement) checkSql(statement, 'prepare', boundNames(tokens, i, constants, pairs), report);
    }
    const call = before === '(' && /^(?:table|query|prepare|exec|pragma)$/.test(word(i - 2)) ? word(i - 2) : '';
    if (!declaration && !call && !quoted.test(text) && after !== '+') continue;
    const { parts, next } = stringExpression(tokens, i, constants);
    if (next === i) continue;
    // 拼接可能一次跨过多个模板。各插值共享当前位置的可见常量，局部声明不能带入相邻表达式。
    for (let j = i; j < next; j++) {
      if (!tokens[j].expressions) continue;
      for (const expr of tokens[j].expressions) checkTables(expr.tokens, add, new Map(constants), reported);
    }
    i = next - 1;
    const bindings = call && word(i + 1) === ')' ? boundNames(tokens, i + 1, constants, pairs) : [];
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
  const jsx = /\.[jt]sx$/.test(file);
  const tokens = tokenize(src, jsx);
  checkModules(file, src, tokens, add);
  // 表名含下划线，转义也可能产生下划线。只在整个文件都不可能提供时略过 SQL 检查。
  if (tokens.some(({ text }) => quoted.test(text) && (text.includes('_') || text.includes('\\')))) {
    checkTables(tokens, add);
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
