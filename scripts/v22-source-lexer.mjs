// 保留原文偏移，注释、正则和普通字符串中的 import 不构成依赖。
const jsToken = /\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[\p{L}\p{M}\p{N}\p{Pc}$\u200c\u200d]+|\S/gu;
export const quoted = /^['"\x60]/;
export const escapePattern = /\\(?:u[dD][89aAbB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\})|x[\da-fA-F]{2}|\r\n|[\s\S])/g;
const regexPrefix = /^(?:[=(!,:\[|&?{};*%^~+-]|return|typeof|instanceof|in|of|void|delete|throw|new|case|yield|await|else|do)$/;
const regexLiteral = /\/(?:\\.|[^\r\n/\\\[]|\[(?:\\.|[^\r\n\\\]])*\])+\/[\w$]*/y;

// 模板内花括号由同一词法器配对，字符串、注释、正则和内层模板不截断表达式。
function templateEnd(src, start, jsx, token) {
  for (let i = start + 1; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === '\x60') return i + 1;
    else if (src[i] === '$' && src[i + 1] === '{') {
      const tokens = [];
      const end = readCode(src, i + 2, jsx, tokens, true);
      if (src[end - 1] === '}') {
        token.expressions ??= [];
        token.expressions.push({ start: i, end, tokens });
      }
      i = end - 1;
    }
  }
  return src.length;
}

const jsxTag = /<(?:>|[\p{L}_$][\p{L}\p{N}_$:.-]*(?=[\s/>]))/uy;

// JSX 子节点文本和属性字面量只作显示。花括号内仍是代码，保留块边界和源码列。
function jsxEnd(src, start, tokens) {
  jsxTag.lastIndex = start;
  if (!jsxTag.test(src) || /^\s+extends\b/.test(src.slice(jsxTag.lastIndex))) return 0;
  const saved = tokens.length;
  tokens.push({ text: '#jsx', offset: start });
  let depth = 0;
  let tag = false;
  let close = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') {
      tokens.push({ text: ch, offset: i });
      i = readCode(src, i + 1, true, tokens, true) - 1;
      tokens.push({ text: '}', offset: i });
    } else if (!tag && ch === '<') {
      tag = true;
      close = src[i + 1] === '/';
    } else if (tag && (ch === '"' || ch === "'")) {
      const end = src.indexOf(ch, i + 1);
      if (end < 0) break;
      i = end;
    } else if (tag && ch === '>') {
      tag = false;
      if (close) depth--;
      else if (src[i - 1] !== '/') depth++;
      if (!depth) return i + 1;
    }
  }
  tokens.length = saved;
  return 0;
}

function readCode(src, start, jsx, tokens, embedded) {
  const lexer = new RegExp(jsToken);
  lexer.lastIndex = start;
  let depth = 0;
  let previous = '';
  for (let m; (m = lexer.exec(src)); ) {
    let text = m[0];
    if (text.startsWith('//') || text.startsWith('/*')) continue;
    if (text === '}' && embedded && !depth) return lexer.lastIndex;
    if (text === '{') depth++;
    if (text === '}') depth--;
    if (text === '\x60') {
      const token = { text, offset: m.index };
      lexer.lastIndex = templateEnd(src, m.index, jsx, token);
      previous = token.text = src.slice(m.index, lexer.lastIndex);
      tokens.push(token);
      continue;
    } else if (text === '<' && jsx && (!previous || previous === '>' || regexPrefix.test(previous))) {
      const end = jsxEnd(src, m.index, tokens);
      if (end) {
        previous = '#jsx';
        lexer.lastIndex = end;
        continue;
      }
    } else if (text === '/' && (!previous || regexPrefix.test(previous))) {
      regexLiteral.lastIndex = m.index;
      if (regexLiteral.test(src)) {
        text = '//';
        lexer.lastIndex = regexLiteral.lastIndex;
      }
    }
    previous = text;
    tokens.push({ text, offset: m.index });
  }
  return src.length;
}

export function tokenize(src, jsx = false) {
  const tokens = [];
  readCode(src, 0, jsx, tokens, false);
  return tokens;
}
