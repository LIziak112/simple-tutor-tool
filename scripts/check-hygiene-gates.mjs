import fs from 'node:fs';
import path from 'node:path';
import { checkDocAndMirrorHygiene } from './check-doc-hygiene.mjs';

export const BARREL_INDEX_RE = /^index\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const CODE_FILE_RE = /\.(ts|tsx|mts|cts)$/;
const DECLARATION_RE = /\.d\.[cm]?ts$/;
const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const TEST_SEG_RE = /(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__|__mocks__|__snapshots__)(?:\/|$)/;
const GENERATED_HEADER_RE = /@generated|AUTO-GENERATED|自动生成/;

const UI_JARGON_RULES = [
  { label: 'Plane 1/2/3', re: /Plane\s+[123]|Plane[123]\b/i },
  { label: '平面 1/2/3', re: /平面\s*[123]/ },
  { label: 'cognitive.db', re: /cognitive\.db/i },
  { label: 'authority.db', re: /authority\.db/i },
  { label: 'annotation.db', re: /annotation\.db/i },
  { label: '旁路追问', re: /旁路追问/ },
  { label: '/btw', re: /\/btw\b/i },
  { label: '墓碑', re: /删除墓碑|橡皮擦墓碑|墓碑/ },
  { label: '幂等', re: /幂等/ },
  { label: 'CAS', re: /\bCAS\b/ },
  { label: 'Authoring Studio', re: /Authoring Studio/i },
  { label: '删除账本', re: /删除账本/ },
];

const HTML_CDN_RES = [
  /\b(?:src|href)\s*=\s*(?:"((?:https?:)?\/\/[^"]+)"|'((?:https?:)?\/\/[^']+)'|((?:https?:)?\/\/[^\s"'<>`]+))/gi,
  /@import\s+(?:url\(\s*)?["']?((?:https?:)?\/\/[^"')\s;]+)/gi,
  /\burl\(\s*["']?((?:https?:)?\/\/[^"')\s]+)/gi,
  /\b(?:import|export)\b[^;<>]*?\bfrom\s*["']((?:https?:)?\/\/[^"']+)["']|\bimport\s*["']((?:https?:)?\/\/[^"']+)["']|\bimport\s*\(\s*["'`]((?:https?:)?\/\/[^"'`]+)["'`]/gi,
];

const CSS_CDN_RE = /@import\s+(?:url\(\s*)?["']?((?:https?:)?\/\/[^"')\s;]+)|\burl\(\s*["']?((?:https?:)?\/\/[^"')\s]+)/gi;

const TS_CDN_TAG_RE =
  /<(?:script|link|img|iframe)\b(?:[^=>]|=>|=[^>])*?\b(?:src|href)\s*=\s*(?:\{\s*)?(?:"((?:https?:)?\/\/[^"\s}>]+)"|'((?:https?:)?\/\/[^'\s}>]+)'|`((?:https?:)?\/\/[^`\s}>]+)`|((?:https?:)?\/\/[^\s"'`<>}]+))/gi;
const TS_CDN_CSS_RE =
  /@import\s+(?:url\(\s*)?["'`]?((?:https?:)?\/\/[^"'`)\s;]+)|\burl\(\s*["'`]?((?:https?:)?\/\/[^"'`)\s]+)/gi;
const TS_CDN_FONT_RE = /\bnew\s+FontFace\s*\([^)]*?((?:https?:)?\/\/[^"'`)\s,]+)/gi;
const TS_CDN_HOST_RE =
  /(?:(?:https?:)?\/\/)?(?:[a-z0-9-]+\.)*(?:jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com|unpkg\.com|cdnjs\.cloudflare\.com|esm\.sh|skypack\.dev)(?:\/[^\s"'`<>)]*)?|(?:https?:)?\/\/cdn\.[a-z0-9.-]+(?:\/[^\s"'`<>)]*)?/gi;

function walkAllFiles(dir, root, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = entry.name;
    if (
      name === '.git' ||
      name === 'node_modules' ||
      name === 'dist' ||
      name === 'coverage' ||
      name === 'data' ||
      name === 'data-v3' ||
      name === 'ops-data' ||
      name.startsWith('.')
    ) {
      continue;
    }
    const full = path.join(dir, name);
    if (entry.isDirectory()) {
      walkAllFiles(full, root, out);
    } else if (entry.isFile()) {
      out.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

export function offsetToLineCol(text, lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, hi);
  const lineStart = lineStarts[lineIdx];
  const col = Array.from(text.slice(lineStart, offset)).length + 1;
  return { line: lineIdx + 1, col };
}

function isIdentStart(ch) {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36;
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= 48 && ch <= 57);
}

function containsStandaloneIdent(s, word) {
  const wLen = word.length;
  let start = 0;
  while (start + wLen <= s.length) {
    const idx = s.indexOf(word, start);
    if (idx < 0) return false;
    const end = idx + wLen;
    const leftOk = idx === 0 || !isIdentPart(s.charCodeAt(idx - 1));
    const rightOk = end === s.length || !isIdentPart(s.charCodeAt(end));
    if (leftOk && rightOk) return true;
    start = idx + 1;
  }
  return false;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'void', 'delete', 'throw', 'new', 'case', 'yield', 'await', 'else', 'do',
]);
const COND_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const REGEX_PRECEDING_PUNCT = new Set(['(', ',', '=', ':', '[', '&', '|', '?', '{', '}', ';', '*', '%', '/', '^', '~', '=>']);
const BANG_PRECEDING_PUNCT = new Set([
  '(', ',', '=', ':', '[', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '/', '<', '>', '^', '~', '=>',
]);
const GLOBAL_CONSOLE_RECEIVERS = new Set(['globalThis', 'window', 'self', 'global']);

function isDotOrOptChain(tok) {
  return Boolean(tok && tok.kind === 'punct' && (tok.val === '.' || tok.val === '?.'));
}

function canPrefixBang(tokens) {
  if (tokens.length === 0) return true;
  const prev = tokens[tokens.length - 1];
  const prev2 = tokens[tokens.length - 2];
  if (prev.kind === 'ident') return !isDotOrOptChain(prev2) && REGEX_PRECEDING_KEYWORDS.has(prev.val);
  if (prev.kind === 'punct') {
    if (prev.val === ')') return Boolean(prev.afterCond);
    if (prev.val === '!') return Boolean(prev.unary);
    return BANG_PRECEDING_PUNCT.has(prev.val);
  }
  return false;
}

function canStartRegexLiteral(tokens) {
  if (tokens.length === 0) return true;
  const prev = tokens[tokens.length - 1];
  const prev2 = tokens[tokens.length - 2];
  if (prev.kind === 'punct') {
    if (prev.val === ')') return Boolean(prev.afterCond);
    if (prev.val === '!') return Boolean(prev.unary);
    if (prev.val === '+' || prev.val === '-') {
      return !(prev2?.kind === 'punct' && (prev2.val === '++' || prev2.val === '--'));
    }
    return REGEX_PRECEDING_PUNCT.has(prev.val);
  }
  if (prev.kind === 'ident') return !isDotOrOptChain(prev2) && REGEX_PRECEDING_KEYWORDS.has(prev.val);
  return false;
}

function tokenizeTypeScriptCode(src) {
  const lineStarts = buildLineStarts(src);
  const tokens = [];
  const tplBraceStack = [];
  const parenStack = [];
  const n = src.length;
  let i = 0;

  function skipQuoted(quoteChar) {
    i += 1;
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 92 && i + 1 < n) { i += 2; continue; }
      i += 1;
      if (c === quoteChar) break;
    }
  }

  function skipTemplateSpan() {
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 92 && i + 1 < n) { i += 2; continue; }
      if (c === 96) { i += 1; return false; }
      if (c === 36 && i + 1 < n && src.charCodeAt(i + 1) === 123) {
        tplBraceStack.push(0);
        i += 2;
        return true;
      }
      i += 1;
    }
    return false;
  }

  while (i < n) {
    const ch = src.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11) { i += 1; continue; }
    if (ch === 47 && i + 1 < n && src.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < n && src.charCodeAt(i) !== 10) i += 1;
      continue;
    }
    if (ch === 47 && i + 1 < n && src.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i < n) {
        if (src.charCodeAt(i) === 42 && i + 1 < n && src.charCodeAt(i + 1) === 47) { i += 2; break; }
        i += 1;
      }
      continue;
    }
    if (ch === 39 || ch === 34) {
      const startOff = i;
      skipQuoted(ch);
      tokens.push({ kind: 'str', val: src.slice(startOff, i), offset: startOff });
      continue;
    }
    if (ch === 96) {
      const startOff = i;
      i += 1;
      const hasExpr = skipTemplateSpan();
      tokens.push({ kind: 'str', val: hasExpr ? '``' : src.slice(startOff, i), offset: startOff });
      continue;
    }
    if (ch === 123 && tplBraceStack.length > 0) {
      tplBraceStack[tplBraceStack.length - 1] += 1;
      tokens.push({ kind: 'punct', val: '{', offset: i });
      i += 1;
      continue;
    }
    if (ch === 125 && tplBraceStack.length > 0) {
      if (tplBraceStack[tplBraceStack.length - 1] === 0) {
        tplBraceStack.pop();
        i += 1;
        skipTemplateSpan();
        continue;
      }
      tplBraceStack[tplBraceStack.length - 1] -= 1;
      tokens.push({ kind: 'punct', val: '}', offset: i });
      i += 1;
      continue;
    }
    if (ch === 47 && canStartRegexLiteral(tokens)) {
      let k = i + 1;
      let inClass = false;
      let closed = false;
      while (k < n) {
        const rc = src.charCodeAt(k);
        if (rc === 10 || rc === 13) break;
        if (rc === 92 && k + 1 < n) { k += 2; continue; }
        if (rc === 91) inClass = true;
        else if (rc === 93) inClass = false;
        else if (rc === 47 && !inClass) {
          k += 1;
          while (k < n && isIdentPart(src.charCodeAt(k))) k += 1;
          closed = true;
          break;
        }
        k += 1;
      }
      if (closed) {
        tokens.push({ kind: 'regex', val: '//', offset: i });
        i = k;
        continue;
      }
    }
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < n && isIdentPart(src.charCodeAt(i))) i += 1;
      tokens.push({ kind: 'ident', val: src.slice(start, i), offset: start });
      continue;
    }
    if (ch >= 48 && ch <= 57) {
      const start = i;
      i += 1;
      while (i < n && (isIdentPart(src.charCodeAt(i)) || src.charCodeAt(i) === 46)) i += 1;
      tokens.push({ kind: 'num', val: src.slice(start, i), offset: start });
      continue;
    }
    if (ch === 43 && i + 1 < n && src.charCodeAt(i + 1) === 43) {
      tokens.push({ kind: 'punct', val: '++', offset: i }); i += 2; continue;
    }
    if (ch === 45 && i + 1 < n && src.charCodeAt(i + 1) === 45) {
      tokens.push({ kind: 'punct', val: '--', offset: i }); i += 2; continue;
    }
    if (
      ch === 63 &&
      i + 1 < n &&
      src.charCodeAt(i + 1) === 46 &&
      !(i + 2 < n && src.charCodeAt(i + 2) >= 48 && src.charCodeAt(i + 2) <= 57)
    ) {
      tokens.push({ kind: 'punct', val: '?.', offset: i }); i += 2; continue;
    }
    if (ch === 61 && i + 1 < n && src.charCodeAt(i + 1) === 62) {
      tokens.push({ kind: 'punct', val: '=>', offset: i }); i += 2; continue;
    }
    if (ch === 40) {
      const prev = tokens[tokens.length - 1];
      const prev2 = tokens[tokens.length - 2];
      const prev3 = tokens[tokens.length - 3];
      const directCond = prev?.kind === 'ident' && !isDotOrOptChain(prev2) && COND_PAREN_KEYWORDS.has(prev.val);
      const forAwait =
        prev?.kind === 'ident' && prev.val === 'await' &&
        prev2?.kind === 'ident' && prev2.val === 'for' && !isDotOrOptChain(prev3);
      parenStack.push(Boolean(directCond || forAwait));
      tokens.push({ kind: 'punct', val: '(', offset: i });
      i += 1;
      continue;
    }
    if (ch === 41) {
      const afterCond = parenStack.length > 0 ? parenStack.pop() : false;
      tokens.push({ kind: 'punct', val: ')', offset: i, afterCond });
      i += 1;
      continue;
    }
    if (ch === 33) {
      const unary = canPrefixBang(tokens);
      tokens.push({ kind: 'punct', val: '!', offset: i, unary });
      i += 1;
      continue;
    }
    tokens.push({ kind: 'punct', val: src[i], offset: i });
    i += 1;
  }

  return { tokens, lineStarts };
}

export function isAuthorizedPackageEntryIndex(relFile) {
  const parts = relFile.split('/');
  const base = parts[parts.length - 1];
  if (!BARREL_INDEX_RE.test(base)) return true;
  if (parts[0] === 'packages' && parts[1] !== 'kits' && parts.length === 4 && parts[2] === 'src') return true;
  if (parts[0] === 'packages' && parts[1] === 'kits' && parts.length === 5 && parts[3] === 'src') return true;
  if (parts[0] === 'extensions' && parts.length === 4 && parts[2] === 'src') return true;
  if (relFile === 'apps/authoring-studio/src/index.ts') return true;
  if (relFile === 'packages/workspace-shell/src/core/index.ts') return true;
  if (relFile === 'packages/better-sqlite3/lib/index.js') return true;
  return false;
}

function isProductionTsSource(relFile, rawText) {
  if (!CODE_FILE_RE.test(relFile) || DECLARATION_RE.test(relFile)) return false;
  if (!/^(?:apps|packages|extensions)\//.test(relFile)) return false;
  if (TEST_FILE_RE.test(relFile) || TEST_SEG_RE.test(relFile)) return false;
  const head = rawText.split('\n', 5).join('\n');
  return !GENERATED_HEADER_RE.test(head);
}

function isAuthorizedPointerCaptureFile(relFile) {
  if (relFile.startsWith('apps/web/src/features/ink/')) return true;
  if (relFile.startsWith('packages/kits/ink-kit/')) return true;
  return /^apps\/web\/src\/kernel\/Kernel[A-Za-z0-9]*Ink[A-Za-z0-9]*\.tsx$/.test(relFile);
}

function isCallFollowing(tokens, afterPropIdx) {
  const t0 = tokens[afterPropIdx];
  if (t0?.kind === 'punct' && t0.val === '(') return true;
  return (
    t0?.kind === 'punct' &&
    t0.val === '?.' &&
    tokens[afterPropIdx + 1]?.kind === 'punct' &&
    tokens[afterPropIdx + 1].val === '('
  );
}

function scanProdTypeScriptHygiene(relFile, rawText, violations) {
  const checkPointer = rawText.includes('setPointerCapture') && !isAuthorizedPointerCaptureFile(relFile);
  const checkAny = containsStandaloneIdent(rawText, 'any');
  const checkDoubleCast =
    containsStandaloneIdent(rawText, 'as') &&
    (containsStandaloneIdent(rawText, 'unknown') || containsStandaloneIdent(rawText, 'never'));
  const checkConsole = containsStandaloneIdent(rawText, 'console') && containsStandaloneIdent(rawText, 'log');

  if (!checkAny && !checkDoubleCast && !checkConsole && !checkPointer) return;

  const { tokens, lineStarts } = tokenizeTypeScriptCode(rawText);
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];

    if (checkAny && tok.kind === 'ident' && tok.val === 'any') {
      const prev = tokens[idx - 1];
      const prev2 = tokens[idx - 2];
      const next = tokens[idx + 1];
      const isDotProp = isDotOrOptChain(prev);
      const isZodAny =
        isDotProp &&
        prev2?.kind === 'ident' &&
        (prev2.val === 'z' || prev2.val === 'zod') &&
        isCallFollowing(tokens, idx + 1);
      const isObjKey =
        next?.kind === 'punct' &&
        next.val === ':' &&
        prev?.kind === 'punct' &&
        (prev.val === '{' || prev.val === ',');
      if ((!isDotProp && !isObjKey) || isZodAny) {
        const { line, col } = offsetToLineCol(rawText, lineStarts, tok.offset);
        const label = isZodAny ? `${prev2.val}.any()` : 'any';
        violations.push(
          `${relFile}:${line}:${col} [NO_EXPLICIT_ANY] Explicit 'any' (${label}) is forbidden in production code. Fix: Use 'unknown' with Zod schema validation at external boundaries, or derive concrete types from '@tutor/contract'.`,
        );
      }
    }

    if (
      checkDoubleCast &&
      tok.kind === 'ident' &&
      tok.val === 'as' &&
      tokens[idx + 1]?.kind === 'ident' &&
      (tokens[idx + 1].val === 'unknown' || tokens[idx + 1].val === 'never')
    ) {
      let k = idx + 2;
      while (k < tokens.length && tokens[k].kind === 'punct' && tokens[k].val === ')') k += 1;
      if (tokens[k]?.kind === 'ident' && tokens[k].val === 'as') {
        const midType = tokens[idx + 1].val;
        const { line, col } = offsetToLineCol(rawText, lineStarts, tok.offset);
        violations.push(
          `${relFile}:${line}:${col} [NO_DOUBLE_CAST] Blind double-cast 'as ${midType} as' bypasses compiler guarantees. Fix: Parse external data with a Zod schema, narrow via a verifying 'isX(v): v is X' type guard, or align the upstream type contract.`,
        );
      }
    }

    if (checkConsole && tok.kind === 'ident' && tok.val === 'console') {
      const prev = tokens[idx - 1];
      const prev2 = tokens[idx - 2];
      const hasDotBefore = isDotOrOptChain(prev);
      const isGlobalObj =
        hasDotBefore && prev2?.kind === 'ident' && GLOBAL_CONSOLE_RECEIVERS.has(prev2.val);
      if (
        (!hasDotBefore || isGlobalObj) &&
        isDotOrOptChain(tokens[idx + 1]) &&
        tokens[idx + 2]?.kind === 'ident' &&
        tokens[idx + 2].val === 'log' &&
        isCallFollowing(tokens, idx + 3)
      ) {
        const { line, col } = offsetToLineCol(rawText, lineStarts, tok.offset);
        violations.push(
          `${relFile}:${line}:${col} [NO_PROD_CONSOLE_LOG] Production 'console.log(...)' is forbidden. Fix: Remove debug logging, use structured telemetry, or write CLI output via 'process.stdout.write(...)'.`,
        );
      }
    }

    if (checkPointer) {
      if (
        isDotOrOptChain(tok) &&
        tokens[idx + 1]?.kind === 'ident' &&
        tokens[idx + 1].val === 'setPointerCapture' &&
        isCallFollowing(tokens, idx + 2)
      ) {
        const { line, col } = offsetToLineCol(rawText, lineStarts, tokens[idx + 1].offset);
        violations.push(
          `${relFile}:${line}:${col} [POINTER_CAPTURE_BYPASS] Direct '.setPointerCapture(' outside ink session modules is forbidden. Fix: Coordinate competing pointer tools via 'ToolActivationController' (exclusiveGroup: 'pointer-capture') or delegate to 'apps/web/src/features/ink/engine/canvas-pointer-session.ts'.`,
        );
      } else if (
        tok.kind === 'punct' &&
        tok.val === '[' &&
        tokens[idx + 1]?.kind === 'str' &&
        (tokens[idx + 1].val === "'setPointerCapture'" ||
          tokens[idx + 1].val === '"setPointerCapture"' ||
          tokens[idx + 1].val === '`setPointerCapture`') &&
        tokens[idx + 2]?.kind === 'punct' &&
        tokens[idx + 2].val === ']'
      ) {
        const { line, col } = offsetToLineCol(rawText, lineStarts, tokens[idx + 1].offset);
        violations.push(
          `${relFile}:${line}:${col} [POINTER_CAPTURE_BYPASS] Bracket access ['setPointerCapture'] outside ink session modules is forbidden. Fix: Coordinate competing pointer tools via 'ToolActivationController' (exclusiveGroup: 'pointer-capture') or delegate to 'apps/web/src/features/ink/engine/canvas-pointer-session.ts'.`,
        );
      }
    }
  }
}

function stripJsCommentsPreserveLines(src) {
  return src.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g,
    (m, str) => (str !== undefined ? str : m.replace(/[^\n]/g, ' ')),
  );
}

function maskHtmlCommentsPreserveLines(src) {
  return src.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
}

function maskDetailsBlocksOutsideStrings(src) {
  const lower = src.toLowerCase();
  if (!lower.includes('<details')) return src;
  const buf = src.split('');
  const n = src.length;
  const tplStack = [];
  const detailsStack = [];
  let i = 0;

  function skipTplText() {
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 92 && i + 1 < n) { i += 2; continue; }
      if (c === 96) { i += 1; return; }
      if (c === 36 && i + 1 < n && src.charCodeAt(i + 1) === 123) {
        tplStack.push(0);
        i += 2;
        return;
      }
      i += 1;
    }
  }

  function findOpeningTagEnd(startIdx) {
    let k = startIdx + 8;
    let braceDepth = 0;
    while (k < n) {
      const c = src.charCodeAt(k);
      if (c === 34 || c === 39) {
        const q = c;
        k += 1;
        while (k < n) {
          if (src.charCodeAt(k) === 92 && k + 1 < n) { k += 2; continue; }
          if (src.charCodeAt(k) === q) { k += 1; break; }
          k += 1;
        }
        continue;
      }
      if (c === 123) braceDepth += 1;
      else if (c === 125 && braceDepth > 0) braceDepth -= 1;
      else if (c === 62 && braceDepth === 0) {
        let p = k - 1;
        while (p > startIdx && (src.charCodeAt(p) === 32 || src.charCodeAt(p) === 9 || src.charCodeAt(p) === 10 || src.charCodeAt(p) === 13)) {
          p -= 1;
        }
        return { end: k + 1, selfClosing: src.charCodeAt(p) === 47 };
      }
      k += 1;
    }
    return null;
  }

  while (i < n) {
    const ch = src.charCodeAt(i);
    if (ch === 34 || ch === 39) {
      const q = ch;
      i += 1;
      while (i < n) {
        const c = src.charCodeAt(i);
        if (c === 92 && i + 1 < n) { i += 2; continue; }
        i += 1;
        if (c === q || c === 10) break;
      }
      continue;
    }
    if (ch === 96) { i += 1; skipTplText(); continue; }
    if (ch === 123 && tplStack.length > 0) { tplStack[tplStack.length - 1] += 1; i += 1; continue; }
    if (ch === 125 && tplStack.length > 0) {
      if (tplStack[tplStack.length - 1] === 0) { tplStack.pop(); i += 1; skipTplText(); continue; }
      tplStack[tplStack.length - 1] -= 1;
      i += 1;
      continue;
    }
    if (
      i + 8 <= n &&
      lower.slice(i, i + 8) === '<details' &&
      (i + 8 === n || !isIdentPart(lower.charCodeAt(i + 8)))
    ) {
      const tagInfo = findOpeningTagEnd(i);
      if (tagInfo) {
        if (!tagInfo.selfClosing) detailsStack.push(i);
        i = tagInfo.end;
        continue;
      }
    }
    if (i + 9 <= n && lower.slice(i, i + 9) === '</details') {
      let k = i + 9;
      while (k < n && (src.charCodeAt(k) === 32 || src.charCodeAt(k) === 9 || src.charCodeAt(k) === 10 || src.charCodeAt(k) === 13)) {
        k += 1;
      }
      if (k < n && src.charCodeAt(k) === 62) {
        const stop = k + 1;
        if (detailsStack.length > 0) {
          const start = detailsStack.pop();
          if (detailsStack.length === 0) {
            for (let pos = start; pos < stop; pos += 1) {
              if (buf[pos] !== '\n') buf[pos] = ' ';
            }
          }
        }
        i = stop;
        continue;
      }
    }
    i += 1;
  }

  return buf.join('');
}

function isAllowedLocalOrXmlUrl(url) {
  const lower = url.trim().toLowerCase();
  for (const prefix of [
    'http://localhost',
    'https://localhost',
    '//localhost',
    'http://127.0.0.1',
    'https://127.0.0.1',
    '//127.0.0.1',
  ]) {
    if (
      lower === prefix ||
      lower.startsWith(`${prefix}:`) ||
      lower.startsWith(`${prefix}/`) ||
      lower.startsWith(`${prefix}?`) ||
      lower.startsWith(`${prefix}#`)
    ) {
      return true;
    }
  }
  return (
    lower.startsWith('http://www.w3.org/') ||
    lower.startsWith('https://www.w3.org/') ||
    lower.startsWith('//www.w3.org/')
  );
}

function collectRegexHits(clean, regexList, checkLeftBoundary = false) {
  const hits = [];
  for (const baseRe of regexList) {
    const re = new RegExp(baseRe.source, baseRe.flags.includes('g') ? baseRe.flags : `${baseRe.flags}g`);
    for (const m of clean.matchAll(re)) {
      const start = m.index ?? 0;
      if (checkLeftBoundary && start > 0) {
        const prevCode = clean.charCodeAt(start - 1);
        if (isIdentPart(prevCode) || prevCode === 45 || prevCode === 46) continue;
      }
      let url = '';
      for (let g = 1; g < m.length; g += 1) {
        if (m[g] !== undefined) { url = m[g]; break; }
      }
      if (!url) url = m[0];
      if (isAllowedLocalOrXmlUrl(url)) continue;
      hits.push({ start, end: start + m[0].length, url });
    }
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const deduped = [];
  let lastEnd = -1;
  for (const h of hits) {
    if (h.start < lastEnd) continue;
    deduped.push(h);
    lastEnd = h.end;
  }
  return deduped;
}

function scanFrontendExternalCdn(relFile, rawText, violations) {
  if (!relFile.startsWith('apps/web/')) return;
  if (TEST_FILE_RE.test(relFile) || TEST_SEG_RE.test(relFile) || DECLARATION_RE.test(relFile)) return;

  const lineStarts = buildLineStarts(rawText);
  if (relFile.endsWith('.html')) {
    if (!rawText.includes('//')) return;
    const clean = maskHtmlCommentsPreserveLines(rawText);
    for (const hit of collectRegexHits(clean, HTML_CDN_RES)) {
      const { line, col } = offsetToLineCol(rawText, lineStarts, hit.start);
      violations.push(
        `${relFile}:${line}:${col} [NO_EXTERNAL_CDN] External CDN/remote asset URL "${hit.url}" is forbidden in apps/web. Fix: Bundle static assets, stylesheets, and fonts locally under 'apps/web/public/' or workspace npm packages.`,
      );
    }
    return;
  }

  if (relFile.endsWith('.css')) {
    if (!rawText.includes('//')) return;
    const clean = rawText.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
    for (const hit of collectRegexHits(clean, [CSS_CDN_RE])) {
      const { line, col } = offsetToLineCol(rawText, lineStarts, hit.start);
      violations.push(
        `${relFile}:${line}:${col} [NO_EXTERNAL_CDN] External remote stylesheet/font URL "${hit.url}" is forbidden in CSS. Fix: Self-host fonts and assets locally inside 'apps/web/public/' or 'node_modules' imports.`,
      );
    }
    return;
  }

  if (CODE_FILE_RE.test(relFile)) {
    const lower = rawText.toLowerCase();
    const maybeCdn =
      rawText.includes('//') ||
      lower.includes('jsdelivr.net') ||
      lower.includes('googleapis.com') ||
      lower.includes('gstatic.com') ||
      lower.includes('unpkg.com') ||
      lower.includes('cloudflare.com') ||
      lower.includes('esm.sh') ||
      lower.includes('skypack.dev');
    if (!maybeCdn) return;

    const clean = stripJsCommentsPreserveLines(rawText);
    const structuralHits = collectRegexHits(clean, [TS_CDN_TAG_RE, TS_CDN_CSS_RE, TS_CDN_FONT_RE], false);
    const hostHits = collectRegexHits(clean, [TS_CDN_HOST_RE], true);
    const combined = [...structuralHits, ...hostHits].sort((a, b) => a.start - b.start || b.end - a.end);
    let lastEnd = -1;
    for (const hit of combined) {
      if (hit.start < lastEnd) continue;
      lastEnd = hit.end;
      const { line, col } = offsetToLineCol(rawText, lineStarts, hit.start);
      violations.push(
        `${relFile}:${line}:${col} [NO_EXTERNAL_CDN] External CDN URL "${hit.url}" is forbidden in apps/web source. Fix: Bundle fonts, icons, and scripts locally via npm workspace dependencies or 'apps/web/public/'.`,
      );
    }
  }
}

function scanUiEngineeringJargon(relFile, rawText, violations) {
  if (!relFile.startsWith('apps/web/src/') || !relFile.endsWith('.tsx')) return;
  if (relFile === 'apps/web/src/lib/copy.ts' || TEST_FILE_RE.test(relFile) || TEST_SEG_RE.test(relFile)) return;

  const lower = rawText.toLowerCase();
  const maybeHasJargon =
    lower.includes('plane') ||
    rawText.includes('平面') ||
    lower.includes('.db') ||
    rawText.includes('旁路追问') ||
    lower.includes('/btw') ||
    rawText.includes('墓碑') ||
    rawText.includes('幂等') ||
    rawText.includes('CAS') ||
    lower.includes('authoring studio') ||
    rawText.includes('删除账本');
  if (!maybeHasJargon) return;

  const clean = maskDetailsBlocksOutsideStrings(stripJsCommentsPreserveLines(rawText));
  const lineStarts = buildLineStarts(rawText);

  for (const rule of UI_JARGON_RULES) {
    const flags = rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`;
    const globalRe = new RegExp(rule.re.source, flags);
    for (const m of clean.matchAll(globalRe)) {
      const { line, col } = offsetToLineCol(rawText, lineStarts, m.index ?? 0);
      violations.push(
        `${relFile}:${line}:${col} [UI_RAW_JARGON] Raw engineering jargon "${m[0]}" exposed in UI component outside <details>. Fix: Replace with plain-Chinese teaching copy centralized in 'apps/web/src/lib/copy.ts' (protocol details belong only inside collapsible <details> blocks).`,
      );
    }
  }
}

export function checkHygieneGates(root) {
  const violations = [];
  const allRels = walkAllFiles(root, root).sort();

  checkDocAndMirrorHygiene(root, allRels, violations);

  for (const relFile of allRels) {
    if (
      !relFile.startsWith('apps/') &&
      !relFile.startsWith('packages/') &&
      !relFile.startsWith('extensions/')
    ) {
      continue;
    }
    const ext = path.posix.extname(relFile).toLowerCase();
    if (!['.ts', '.tsx', '.mts', '.cts', '.html', '.css'].includes(ext)) continue;

    const absFile = path.join(root, relFile);
    let rawText = '';
    try {
      rawText = fs.readFileSync(absFile, 'utf8');
    } catch {
      continue;
    }

    if (isProductionTsSource(relFile, rawText)) {
      scanProdTypeScriptHygiene(relFile, rawText, violations);
    }
    scanFrontendExternalCdn(relFile, rawText, violations);
    scanUiEngineeringJargon(relFile, rawText, violations);
  }

  return violations;
}
