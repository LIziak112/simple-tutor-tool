import fs from 'node:fs';
import path from 'node:path';

const CODE_FILE_RE = /\.(ts|tsx|mts|cts)$/;
const DECLARATION_RE = /\.d\.[cm]?ts$/;
const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const TEST_SEG_RE = /(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__|__mocks__|__snapshots__)(?:\/|$)/;
const GENERATED_HEADER_RE = /@generated|AUTO-GENERATED|自动生成/;

const DOC_FILES_TO_CHECK = ['AGENTS.md', 'README.md', 'dsl-kit/README.md'];
const DOC_REL_PATH_RE = /^(?:apps|packages|extensions|scripts|specs|tests|docs|ops|tools|samples|dsl-kit)\/[A-Za-z0-9._/-]+$/;
const DOC_TOKEN_SPLIT_RE = /[\s→;()"'<>|&+=\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/;

const DSL_MIRROR_PAIRS = [
  ['docs/dsl/规范.md', 'dsl-kit/规范.md'],
  ['docs/dsl/完整样例.md', 'dsl-kit/完整样例.md'],
  ['docs/dsl/提示词模板.md', 'dsl-kit/提示词模板.md'],
  ['docs/dsl/schema/content.json', 'dsl-kit/schema/content.json'],
  ['docs/dsl/schema/capabilities.json', 'dsl-kit/capabilities.json'],
];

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

const CDN_HOST_RE =
  /https?:\/\/(?:fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com|esm\.sh|skypack\.dev|cdn\.[^\s"'`<>)]+)[^\s"'`<>)]*/gi;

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

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'void',
  'delete',
  'throw',
  'new',
  'case',
  'yield',
  'await',
]);
const REGEX_PRECEDING_PUNCT = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '^', '~']);

function canStartRegexLiteral(prevTok) {
  if (!prevTok) return true;
  if (prevTok.kind === 'punct') return REGEX_PRECEDING_PUNCT.has(prevTok.val);
  return prevTok.kind === 'ident' && REGEX_PRECEDING_KEYWORDS.has(prevTok.val);
}

function tokenizeTypeScriptCode(src) {
  const lineStarts = buildLineStarts(src);
  const tokens = [];
  const tplBraceStack = [];
  const n = src.length;
  let i = 0;

  function skipQuoted(quoteChar) {
    i += 1;
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 92 && i + 1 < n) {
        i += 2;
        continue;
      }
      i += 1;
      if (c === quoteChar) break;
    }
  }

  function skipTemplateSpan() {
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 92 && i + 1 < n) {
        i += 2;
        continue;
      }
      if (c === 96) {
        i += 1;
        return;
      }
      if (c === 36 && i + 1 < n && src.charCodeAt(i + 1) === 123) {
        tplBraceStack.push(0);
        i += 2;
        return;
      }
      i += 1;
    }
  }

  while (i < n) {
    const ch = src.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11) {
      i += 1;
      continue;
    }
    if (ch === 47 && i + 1 < n && src.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < n && src.charCodeAt(i) !== 10) i += 1;
      continue;
    }
    if (ch === 47 && i + 1 < n && src.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i < n) {
        if (src.charCodeAt(i) === 42 && i + 1 < n && src.charCodeAt(i + 1) === 47) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === 39 || ch === 34) {
      skipQuoted(ch);
      tokens.push({ kind: 'str', val: '""', offset: i - 1 });
      continue;
    }
    if (ch === 96) {
      const startOff = i;
      i += 1;
      skipTemplateSpan();
      tokens.push({ kind: 'str', val: '``', offset: startOff });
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
    if (ch === 47 && canStartRegexLiteral(tokens[tokens.length - 1])) {
      let k = i + 1;
      let inClass = false;
      let closed = false;
      while (k < n) {
        const rc = src.charCodeAt(k);
        if (rc === 10 || rc === 13) break;
        if (rc === 92 && k + 1 < n) {
          k += 2;
          continue;
        }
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
    tokens.push({ kind: 'punct', val: src[i], offset: i });
    i += 1;
  }

  return { tokens, lineStarts };
}

export function isAuthorizedPackageEntryIndex(relFile) {
  const parts = relFile.split('/');
  const base = parts[parts.length - 1];
  if (base !== 'index.ts' && base !== 'index.tsx') return true;
  if (parts[0] === 'packages' && parts[1] !== 'kits' && parts.length === 4 && parts[2] === 'src') return true;
  if (parts[0] === 'packages' && parts[1] === 'kits' && parts.length === 5 && parts[3] === 'src') return true;
  if (parts[0] === 'extensions' && parts.length === 4 && parts[2] === 'src') return true;
  if (relFile === 'apps/authoring-studio/src/index.ts') return true;
  if (relFile === 'packages/workspace-shell/src/core/index.ts') return true;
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
  return /^apps\/web\/src\/kernel\/Kernel[A-Za-z0-9]*Ink[A-Za-z0-9]*\.tsx$/.test(relFile);
}

function scanProdTypeScriptHygiene(relFile, rawText, violations) {
  const checkPointer =
    relFile.startsWith('apps/web/src/') &&
    rawText.includes('setPointerCapture') &&
    !isAuthorizedPointerCaptureFile(relFile);
  const checkAny = /\bany\b/.test(rawText);
  const checkDoubleCast = /\bas\s+unknown\s+as\b/.test(rawText);
  const checkConsole = /\bconsole\s*\.\s*log\b/.test(rawText);

  if (!checkAny && !checkDoubleCast && !checkConsole && !checkPointer) return;

  const { tokens, lineStarts } = tokenizeTypeScriptCode(rawText);
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];

    if (checkAny && tok.kind === 'ident' && tok.val === 'any') {
      const prev = tokens[idx - 1];
      const prev2 = tokens[idx - 2];
      const next = tokens[idx + 1];
      const isDotProp = prev?.kind === 'punct' && prev.val === '.';
      const isZodAny = isDotProp && prev2?.kind === 'ident' && prev2.val === 'z' && next?.kind === 'punct' && next.val === '(';
      const isObjKey =
        next?.kind === 'punct' &&
        next.val === ':' &&
        prev?.kind === 'punct' &&
        (prev.val === '{' || prev.val === ',');
      if ((!isDotProp && !isObjKey) || isZodAny) {
        const { line, col } = offsetToLineCol(rawText, lineStarts, tok.offset);
        violations.push(
          `${relFile}:${line}:${col} [NO_EXPLICIT_ANY] Explicit 'any' (${isZodAny ? 'z.any()' : 'any'}) is forbidden in production code. Fix: Use 'unknown' with Zod schema validation at external boundaries, or derive concrete types from '@tutor/contract'.`,
        );
      }
    }

    if (
      checkDoubleCast &&
      tok.kind === 'ident' &&
      tok.val === 'as' &&
      tokens[idx + 1]?.kind === 'ident' &&
      tokens[idx + 1].val === 'unknown' &&
      tokens[idx + 2]?.kind === 'ident' &&
      tokens[idx + 2].val === 'as'
    ) {
      const { line, col } = offsetToLineCol(rawText, lineStarts, tok.offset);
      violations.push(
        `${relFile}:${line}:${col} [NO_DOUBLE_CAST] Blind double-cast 'as unknown as' bypasses compiler guarantees. Fix: Parse external data with a Zod schema, narrow via a verifying 'isX(v): v is X' type guard, or align the upstream type contract.`,
      );
    }

    if (
      checkConsole &&
      tok.kind === 'ident' &&
      tok.val === 'console' &&
      !(tokens[idx - 1]?.kind === 'punct' && tokens[idx - 1].val === '.') &&
      tokens[idx + 1]?.kind === 'punct' &&
      tokens[idx + 1].val === '.' &&
      tokens[idx + 2]?.kind === 'ident' &&
      tokens[idx + 2].val === 'log' &&
      tokens[idx + 3]?.kind === 'punct' &&
      tokens[idx + 3].val === '('
    ) {
      const { line, col } = offsetToLineCol(rawText, lineStarts, tok.offset);
      violations.push(
        `${relFile}:${line}:${col} [NO_PROD_CONSOLE_LOG] Production 'console.log(...)' is forbidden. Fix: Remove debug logging, use structured telemetry, or write CLI output via 'process.stdout.write(...)'.`,
      );
    }

    if (
      checkPointer &&
      tok.kind === 'punct' &&
      tok.val === '.' &&
      tokens[idx + 1]?.kind === 'ident' &&
      tokens[idx + 1].val === 'setPointerCapture' &&
      tokens[idx + 2]?.kind === 'punct' &&
      tokens[idx + 2].val === '('
    ) {
      const { line, col } = offsetToLineCol(rawText, lineStarts, tokens[idx + 1].offset);
      violations.push(
        `${relFile}:${line}:${col} [POINTER_CAPTURE_BYPASS] Direct '.setPointerCapture(' outside ink session modules is forbidden. Fix: Coordinate competing pointer tools via 'ToolActivationController' (exclusiveGroup: 'pointer-capture') or delegate to 'apps/web/src/features/ink/engine/canvas-pointer-session.ts'.`,
      );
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

function maskDetailsBlocksPreserveLines(src) {
  let out = src;
  const detailsRe = /<details\b[^>]*>(?:(?!<details\b)[\s\S])*?<\/details>/gi;
  while (detailsRe.test(out)) {
    out = out.replace(detailsRe, (m) => m.replace(/[^\n]/g, ' '));
    detailsRe.lastIndex = 0;
  }
  return out;
}

function scanFrontendExternalCdn(relFile, rawText, violations) {
  if (!relFile.startsWith('apps/web/')) return;
  if (TEST_FILE_RE.test(relFile) || TEST_SEG_RE.test(relFile)) return;

  const lineStarts = buildLineStarts(rawText);
  if (relFile.endsWith('.html')) {
    const clean = maskHtmlCommentsPreserveLines(rawText);
    const attrRe = /\b(?:src|href)\s*=\s*["']((?:https?:)?\/\/[^"']+)["']|@import\s+(?:url\()?["']?((?:https?:)?\/\/[^"')\s;]+)|url\(\s*["']?((?:https?:)?\/\/[^"')\s]+)/gi;
    for (const m of clean.matchAll(attrRe)) {
      const url = m[1] ?? m[2] ?? m[3] ?? '';
      if (/^https?:\/\/(?:localhost|127\.0\.0\.1)\b/i.test(url)) continue;
      const { line, col } = offsetToLineCol(rawText, lineStarts, m.index ?? 0);
      violations.push(
        `${relFile}:${line}:${col} [NO_EXTERNAL_CDN] External CDN/remote asset URL "${url}" is forbidden in apps/web. Fix: Bundle static assets, stylesheets, and fonts locally under 'apps/web/public/' or workspace npm packages.`,
      );
    }
    return;
  }

  if (relFile.endsWith('.css')) {
    const clean = rawText.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
    const cssRe = /@import\s+(?:url\(\s*)?["']?((?:https?:)?\/\/[^"')\s;]+)|url\(\s*["']?((?:https?:)?\/\/[^"')\s]+)/gi;
    for (const m of clean.matchAll(cssRe)) {
      const url = m[1] ?? m[2] ?? '';
      const { line, col } = offsetToLineCol(rawText, lineStarts, m.index ?? 0);
      violations.push(
        `${relFile}:${line}:${col} [NO_EXTERNAL_CDN] External remote stylesheet/font URL "${url}" is forbidden in CSS. Fix: Self-host fonts and assets locally inside 'apps/web/public/' or 'node_modules' imports.`,
      );
    }
    return;
  }

  if (CODE_FILE_RE.test(relFile)) {
    if (!rawText.includes('http://') && !rawText.includes('https://')) return;
    const clean = stripJsCommentsPreserveLines(rawText);
    for (const m of clean.matchAll(CDN_HOST_RE)) {
      const url = m[0];
      const { line, col } = offsetToLineCol(rawText, lineStarts, m.index ?? 0);
      violations.push(
        `${relFile}:${line}:${col} [NO_EXTERNAL_CDN] External CDN URL "${url}" is forbidden in apps/web source. Fix: Bundle fonts, icons, and scripts locally via npm workspace dependencies or 'apps/web/public/'.`,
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

  const clean = maskDetailsBlocksPreserveLines(stripJsCommentsPreserveLines(rawText));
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

function collectAllWorkspaceScripts(root) {
  const rootScripts = new Set();
  const wsScripts = new Map();
  const rootPkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(rootPkgPath)) return { hasRootPkg: false, rootScripts, wsScripts };

  try {
    const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));
    for (const k of Object.keys(rootPkg?.scripts ?? {})) rootScripts.add(k);
  } catch {
    return { hasRootPkg: false, rootScripts, wsScripts };
  }

  for (const wsBase of ['packages', 'packages/kits', 'apps', 'extensions']) {
    const absBase = path.join(root, wsBase);
    if (!fs.existsSync(absBase)) continue;
    for (const entry of fs.readdirSync(absBase, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const pkgFile = path.join(absBase, entry.name, 'package.json');
      if (!fs.existsSync(pkgFile)) continue;
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
        const names = new Set(Object.keys(pkg?.scripts ?? {}));
        if (typeof pkg?.name === 'string') wsScripts.set(pkg.name, names);
        wsScripts.set(entry.name, names);
      } catch {
        // ignore malformed fixture package.json
      }
    }
  }
  return { hasRootPkg: true, rootScripts, wsScripts };
}

function checkDocsDrift(root, violations) {
  const { hasRootPkg, rootScripts, wsScripts } = collectAllWorkspaceScripts(root);
  const codeSegRe = /```[^\n]*\n([\s\S]*?)```|`([^`\n]+)`/g;
  const npmRunRe = /\bnpm (?:run ([A-Za-z0-9:_-]+)|(test))(?:[^\n`]*?(?:--workspace|-w)[=\s]+([@A-Za-z0-9._/-]+))?/g;

  for (const docRel of DOC_FILES_TO_CHECK) {
    const absDoc = path.join(root, docRel);
    if (!fs.existsSync(absDoc)) continue;
    const md = fs.readFileSync(absDoc, 'utf8');
    const lineStarts = buildLineStarts(md);

    const seenPaths = new Set();
    for (const match of md.matchAll(codeSegRe)) {
      const isBlock = match[1] !== undefined;
      const seg = match[1] ?? match[2] ?? '';
      let segOffset = match.index ?? 0;
      if (isBlock) {
        const firstNl = md.indexOf('\n', segOffset);
        segOffset = firstNl >= 0 ? firstNl + 1 : segOffset;
      } else {
        segOffset += 1;
      }
      let cursor = 0;
      for (const part of seg.split(/([\s→;()"'<>|&+=\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+)/)) {
        const tokOffset = segOffset + cursor;
        cursor += part.length;
        if (!part || DOC_TOKEN_SPLIT_RE.test(part)) continue;
        const token = part.replace(/\/+$/, '');
        if ((token === 'LOCKED_MANIFEST.sha256' || DOC_REL_PATH_RE.test(token)) && !seenPaths.has(token)) {
          seenPaths.add(token);
          if (!fs.existsSync(path.join(root, token))) {
            const { line, col } = offsetToLineCol(md, lineStarts, tokOffset);
            violations.push(
              `${docRel}:${line}:${col} [DOC_DRIFT] ${docRel} -> "${token}": referenced path does not exist in repository (doc drift). Fix: Update or remove stale path "${token}" in ${docRel} to match the current workspace tree.`,
            );
          }
        }
      }
    }

    if (!hasRootPkg) continue;
    const seenScripts = new Set();
    for (const m of md.matchAll(npmRunRe)) {
      const scriptName = m[1] ?? m[2];
      const wsName = m[3] ?? '';
      if (m[2] === 'test' && !wsName) continue;
      const key = `${wsName}::${scriptName}`;
      if (seenScripts.has(key)) continue;
      seenScripts.add(key);

      const exists = wsName
        ? Boolean(wsScripts.get(wsName)?.has(scriptName))
        : rootScripts.has(scriptName);
      if (!exists) {
        const { line, col } = offsetToLineCol(md, lineStarts, m.index ?? 0);
        const targetDesc = wsName ? `workspace "${wsName}" package.json` : 'package.json';
        violations.push(
          `${docRel}:${line}:${col} [DOC_DRIFT] ${docRel} -> "npm run ${scriptName}": referenced npm script does not exist in ${targetDesc} (doc drift). Fix: Reference an existing script in ${targetDesc} or remove the stale command.`,
        );
      }
    }
  }
}

function firstDifferingLine(aText, bText) {
  const aLines = aText.split('\n');
  const bLines = bText.split('\n');
  const limit = Math.min(aLines.length, bLines.length);
  for (let i = 0; i < limit; i += 1) {
    if (aLines[i] !== bLines[i]) return i + 1;
  }
  return limit + 1;
}

function checkDslMirrorsAndHandoffLogs(root, allRels, violations) {
  for (const rel of allRels) {
    const base = path.posix.basename(rel);
    if (
      ((rel.startsWith('docs/') || !rel.includes('/')) && /^handoff/i.test(base) && base.toLowerCase().endsWith('.md')) ||
      rel === 'docs/OwnClass-v9-Merge-Architecture-Plan.md'
    ) {
      violations.push(
        `${rel}:1:1 [NO_HANDOFF_LOG] Session handoff/changelog prose file "${rel}" is forbidden in repository. Fix: Delete the handoff file; rely on Git commit history and archive cross-session retrospectives in the lab notebook repository.`,
      );
    }
    if (rel.startsWith('packages/ownclass-plugins/tests/fixtures/ownclass-samples/')) {
      violations.push(
        `${rel}:1:1 [NO_DUPLICATE_SAMPLES] Duplicate sample fixture "${rel}" is forbidden. Fix: Read canonical corpus files directly from root 'samples/{qm,v2}/' so test fixtures never drift.`,
      );
    }
  }

  for (const [srcRel, mirrorRel] of DSL_MIRROR_PAIRS) {
    const srcAbs = path.join(root, srcRel);
    const mirrorAbs = path.join(root, mirrorRel);
    if (!fs.existsSync(srcAbs) || !fs.existsSync(mirrorAbs)) continue;
    const srcBuf = fs.readFileSync(srcAbs);
    const mirrorBuf = fs.readFileSync(mirrorAbs);
    if (!srcBuf.equals(mirrorBuf)) {
      const diffLine = firstDifferingLine(srcBuf.toString('utf8'), mirrorBuf.toString('utf8'));
      violations.push(
        `${mirrorRel}:${diffLine}:1 [DSL_MIRROR_DRIFT] Published DSL mirror "${mirrorRel}" drifted from canonical "${srcRel}" at line ${diffLine}. Fix: Do not hand-edit generated mirrors; run 'npm run gen-spec --workspace @tutor/md-dsl' to regenerate.`,
      );
    }
  }
}

export function checkHygieneGates(root) {
  const violations = [];
  const allRels = walkAllFiles(root, root).sort();

  checkDslMirrorsAndHandoffLogs(root, allRels, violations);
  checkDocsDrift(root, violations);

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
