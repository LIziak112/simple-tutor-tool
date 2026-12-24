import fs from 'node:fs';
import path from 'node:path';
import { walkAllFiles } from './check-hygiene-gates.mjs';

const COMMENT_OR_STR_RE =
  /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g;

export const INK_ANCESTOR_FILES = [
  'apps/web/src/features/ink/PaperPresentation.tsx',
  'apps/web/src/components/shell/UnifiedAppShell.tsx',
  'apps/web/src/components/patterns/PageShellContainer.tsx',
  'apps/web/src/components/shell/SplitWorkbench.tsx',
  'apps/web/src/components/patterns/SectionCard.tsx',
  'apps/web/src/components/patterns/FocusCabinHeader.tsx',
  'apps/web/src/components/patterns/AttemptStickyActionBar.tsx',
  'apps/web/src/components/patterns/QuestionPillStrip.tsx',
  'apps/web/src/kernel/KernelAttemptHost.tsx',
  'apps/web/src/kernel/KernelRunPage.tsx',
  'apps/web/src/kernel/KernelAssignmentPage.tsx',
  'apps/web/src/kernel/KernelMigratedPages.tsx',
  'apps/web/src/kernel/KernelStudentAttemptPage.tsx',
  'apps/web/src/kernel/KernelAttemptWorkspace.tsx',
  'apps/web/src/kernel/KernelMaterialSplitSection.tsx',
  'apps/web/src/kernel/KernelQuestionNodeCard.tsx',
  'apps/web/src/kernel/BlockHost.tsx',
  'apps/web/src/kernel/ToolMountHost.tsx',
  'apps/web/src/kernel/KernelTeacherGradingWorkspace.tsx',
  'apps/web/src/portals/personal/PersonalLearningWorkspace.tsx',
  'apps/web/src/kernel/KernelLessonOutlineFrame.tsx',
];

function stripCommentsPreserveLines(src) {
  if (!src.includes('/')) return src;
  return src.replace(COMMENT_OR_STR_RE, (m, str) => {
    if (str !== undefined) return str;
    if (!m.includes('\n')) return ' ';
    let nl = 0;
    for (let i = 0; i < m.length; i += 1) {
      if (m.charCodeAt(i) === 10) nl += 1;
    }
    return ` ${'\n'.repeat(nl)}`;
  });
}

function isIdentCharCode(ch) {
  return (ch >= 97 && ch <= 122) || (ch >= 65 && ch <= 90) || (ch >= 48 && ch <= 57) || ch === 95 || ch === 36;
}

function isIdentStartCode(ch) {
  return (ch >= 97 && ch <= 122) || (ch >= 65 && ch <= 90) || ch === 95 || ch === 36;
}

function skipQuotedSpan(src, startQuoteIdx) {
  const quote = src.charCodeAt(startQuoteIdx);
  let idx = startQuoteIdx + 1;
  while (idx < src.length) {
    if (src.charCodeAt(idx) === 92 && idx + 1 < src.length) {
      idx += 2;
      continue;
    }
    if (src.charCodeAt(idx) === quote) return idx + 1;
    idx += 1;
  }
  return src.length;
}

function scanOpeningJsxTag(clean, openPos, afterNamePos) {
  let braceDepth = 0;
  let k = afterNamePos;
  while (k < clean.length) {
    const ch = clean.charCodeAt(k);
    if (ch === 34 || ch === 39 || ch === 96) {
      k = skipQuotedSpan(clean, k);
      continue;
    }
    if (ch === 123) {
      braceDepth += 1;
      k += 1;
      continue;
    }
    if (ch === 125) {
      if (braceDepth === 0) return null;
      braceDepth -= 1;
      k += 1;
      continue;
    }
    if (braceDepth === 0 && ch === 59) return null;
    if (braceDepth === 0 && ch === 62) {
      let p = k - 1;
      while (p > openPos && /\s/.test(clean[p])) p -= 1;
      return { closePos: k + 1, selfClosing: clean[p] === '/' };
    }
    k += 1;
  }
  return null;
}

const inkHost = /<(?:KernelRunPage|KernelAttemptHost|KernelAttemptWorkspace|KernelStudentAttemptPage|KernelAssignmentPage|KernelLessonOutlineFrame|KernelTeacherGradingWorkspace|KernelCorrectionWorkspace|KernelFormalInkWorkspace|KernelScratchpadSurface|PaperPresentation|PaperEditor|PersonalLearningWorkspace|PortalHost)\b/;

export function maskNonAncestorJsxSubtrees(clean) {
  const childrenLocs = [...clean.matchAll(/\{\s*children\s*\}/g)].map((m) => [m.index, m.index + m[0].length]);
  if (childrenLocs.length === 0) return clean;
  const hostAnchorLocs = [...clean.matchAll(new RegExp(inkHost, 'g'))].map((m) => [
    m.index,
    m.index + m[0].length,
  ]);
  const anchorLocs = hostAnchorLocs.length > 0 ? [...childrenLocs, ...hostAnchorLocs] : childrenLocs;
  const containsAnchor = (start, end) => anchorLocs.some(([s, e]) => s >= start && e <= end);

  const stack = [];
  const nonAncestorSpans = [];
  let i = 0;

  while (i < clean.length) {
    const c = clean.charCodeAt(i);
    if (c === 34 || c === 39 || c === 96) {
      i = skipQuotedSpan(clean, i);
      continue;
    }

    if (c === 60 && i + 2 < clean.length && clean.charCodeAt(i + 1) === 47 && isIdentStartCode(clean.charCodeAt(i + 2))) {
      let j = i + 2;
      while (j < clean.length && (isIdentCharCode(clean.charCodeAt(j)) || clean[j] === '.' || clean[j] === '-')) j += 1;
      const tagName = clean.slice(i + 2, j);
      while (j < clean.length && /\s/.test(clean[j])) j += 1;
      if (j < clean.length && clean.charCodeAt(j) === 62) {
        const closeEnd = j + 1;
        let matchIdx = -1;
        for (let k = stack.length - 1; k >= 0; k -= 1) {
          if (stack[k].tagName === tagName) {
            matchIdx = k;
            break;
          }
        }
        if (matchIdx >= 0) {
          const entry = stack[matchIdx];
          stack.length = matchIdx;
          if (!containsAnchor(entry.openStart, closeEnd)) {
            nonAncestorSpans.push([entry.openStart, closeEnd]);
          }
        }
        i = closeEnd;
        continue;
      }
    }

    if (
      c === 60 &&
      i + 1 < clean.length &&
      isIdentStartCode(clean.charCodeAt(i + 1)) &&
      (i === 0 || !isIdentCharCode(clean.charCodeAt(i - 1)))
    ) {
      let j = i + 1;
      while (j < clean.length && (isIdentCharCode(clean.charCodeAt(j)) || clean[j] === '.' || clean[j] === '-')) j += 1;
      const tagName = clean.slice(i + 1, j);
      const tagRes = scanOpeningJsxTag(clean, i, j);
      if (tagRes) {
        if (tagRes.selfClosing) {
          if (!inkHost.test('<' + tagName)) {
            nonAncestorSpans.push([i, tagRes.closePos]);
          }
        }
        else stack.push({ tagName, openStart: i });
        i = tagRes.closePos;
        continue;
      }
    }
    i += 1;
  }

  if (nonAncestorSpans.length === 0) return clean;
  const chars = clean.split('');
  for (const [start, end] of nonAncestorSpans) {
    for (let idx = start; idx < end && idx < chars.length; idx += 1) {
      if (chars[idx] !== '\n') chars[idx] = ' ';
    }
  }
  return chars.join('');
}

function stripTailwindVariants(rawToken) {
  let tok = rawToken;
  while (true) {
    let bracketDepth = 0;
    let colonIdx = -1;
    for (let i = 0; i < tok.length; i += 1) {
      if (tok[i] === '[') bracketDepth += 1;
      else if (tok[i] === ']' && bracketDepth > 0) bracketDepth -= 1;
      else if (tok[i] === ':' && bracketDepth === 0) {
        colonIdx = i;
        break;
      }
    }
    if (colonIdx < 0) break;
    tok = tok.slice(colonIdx + 1);
  }
  if (tok.startsWith('!')) tok = tok.slice(1);
  return tok.startsWith('-') ? tok.slice(1) : tok;
}

export function classifyForbiddenTailwindToken(rawToken) {
  if (!rawToken) return null;
  const core = stripTailwindVariants(rawToken);
  if (!core || core.startsWith('overscroll-')) return null;

  if (core.startsWith('[') && core.endsWith(']')) {
    const inner = core.slice(1, -1).toLowerCase();
    const colon = inner.indexOf(':');
    if (colon <= 0) return null;
    const prop = inner.slice(0, colon).trim();
    const val = inner.slice(colon + 1).trim();
    if (val === 'none') return null;
    if (
      ['transform', 'translate', 'scale', 'rotate', 'filter', 'backdrop-filter', '-webkit-backdrop-filter', 'contain', 'perspective'].includes(prop)
    ) {
      return prop;
    }
    return prop === 'will-change' &&
      /(transform|translate|scale|rotate|perspective|filter|backdrop-filter|contain)/.test(val)
      ? 'will-change'
      : null;
  }

  if (
    core === 'transform' ||
    core === 'transform-gpu' ||
    core === 'transform-cpu' ||
    (core.startsWith('translate-') && core !== 'translate-none') ||
    (core.startsWith('scale-') && core !== 'scale-none') ||
    (core.startsWith('rotate-') && core !== 'rotate-none') ||
    (core.startsWith('perspective-') && core !== 'perspective-none') ||
    core.startsWith('skew-') ||
    core === 'will-change-transform'
  ) {
    return 'transform';
  }

  if (
    core === 'backdrop-filter' ||
    core === 'backdrop-blur' ||
    (core.startsWith('backdrop-blur-') && core !== 'backdrop-blur-none') ||
    core.startsWith('backdrop-brightness-') ||
    core.startsWith('backdrop-contrast-') ||
    core.startsWith('backdrop-grayscale') ||
    core.startsWith('backdrop-hue-rotate-') ||
    core.startsWith('backdrop-invert') ||
    core.startsWith('backdrop-opacity-') ||
    core.startsWith('backdrop-saturate-') ||
    core.startsWith('backdrop-sepia')
  ) {
    return core === 'backdrop-filter-none' ? null : 'backdrop-filter';
  }

  if (
    core === 'filter' ||
    core === 'blur' ||
    (core.startsWith('blur-') && core !== 'blur-none') ||
    core.startsWith('brightness-') ||
    core.startsWith('contrast-') ||
    core === 'drop-shadow' ||
    (core.startsWith('drop-shadow-') && core !== 'drop-shadow-none') ||
    core === 'grayscale' ||
    core.startsWith('grayscale-') ||
    core.startsWith('hue-rotate-') ||
    core === 'invert' ||
    core.startsWith('invert-') ||
    core.startsWith('saturate-') ||
    core === 'sepia' ||
    core.startsWith('sepia-')
  ) {
    return core === 'filter-none' ? null : 'filter';
  }

  if (
    core === 'contain' ||
    core === 'contain-layout' ||
    core === 'contain-paint' ||
    core === 'contain-strict' ||
    core === 'contain-content' ||
    core === 'contain-size' ||
    core === 'contain-inline-size' ||
    core.startsWith('contain-[')
  ) {
    return 'contain';
  }

  return null;
}

function readStyleValueSlice(line, startIdx) {
  let k = startIdx;
  let parenDepth = 0;
  while (k < line.length) {
    const ch = line[k];
    if (ch === '"' || ch === "'" || ch === '`') {
      k = skipQuotedSpan(line, k);
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (parenDepth === 0 && (ch === ',' || ch === '}')) break;
    k += 1;
  }
  return line.slice(startIdx, k);
}

function isForbiddenStylePropValue(prop, rawVal) {
  const trimmed = rawVal.trim();
  const isQuoted =
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('`') && trimmed.endsWith('`')));
  const unquoted = (isQuoted ? trimmed.slice(1, -1) : trimmed).trim().toLowerCase();
  if (prop === 'willChange' || prop === 'will-change') {
    if (isQuoted) {
      return /(transform|translate|scale|rotate|perspective|filter|backdrop-filter|contain)/.test(unquoted);
    }
    return unquoted !== '' && unquoted !== 'auto' && unquoted !== 'none';
  }
  return unquoted !== 'none';
}

const INLINE_STYLE_KEY_RE =
  /\b(transform|translate|scale|rotate|perspective|filter|backdropFilter|WebkitBackdropFilter|contain|willChange)\s*:/g;
const QUOTED_STYLE_KEY_RE =
  /['"](transform|translate|scale|rotate|perspective|filter|backdrop-filter|-webkit-backdrop-filter|contain|will-change)['"]\s*:/g;
const DOM_STYLE_ASSIGN_RE =
  /\.style\s*\.\s*(transform|translate|scale|rotate|perspective|filter|backdropFilter|WebkitBackdropFilter|contain|willChange)\s*=/g;

function scanAncestorTsx(relPath, rawSource) {
  const clean = stripCommentsPreserveLines(rawSource);
  const masked = maskNonAncestorJsxSubtrees(clean);
  const lines = masked.split('\n');
  const violations = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = idx + 1;
    let nonStr = '';
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        const endQuote = skipQuotedSpan(line, i);
        const lit = line.slice(i + 1, endQuote > i + 1 && line[endQuote - 1] === ch ? endQuote - 1 : endQuote);
        nonStr += ' '.repeat(endQuote - i);
        i = endQuote;
        for (const tok of lit.trim().split(/\s+/).filter(Boolean)) {
          const kind = classifyForbiddenTailwindToken(tok);
          if (kind) {
            violations.push(
              `${relPath}:${lineNo} [INK_ANCESTOR_COORDINATE_TRAP] Forbidden ${kind} class "${tok}" on PaperPresentation ancestor chain.`,
            );
          }
        }
        continue;
      }
      nonStr += ch;
      i += 1;
    }

    if (nonStr.includes(':')) {
      for (const m of nonStr.matchAll(INLINE_STYLE_KEY_RE)) {
        const rawVal = readStyleValueSlice(line, m.index + m[0].length);
        if (isForbiddenStylePropValue(m[1], rawVal)) {
          violations.push(
            `${relPath}:${lineNo} [INK_ANCESTOR_COORDINATE_TRAP] Forbidden inline style property "${m[1]}" on PaperPresentation ancestor chain.`,
          );
        }
      }
    }
    if (line.includes(':')) {
      for (const m of line.matchAll(QUOTED_STYLE_KEY_RE)) {
        const rawVal = readStyleValueSlice(line, m.index + m[0].length);
        if (isForbiddenStylePropValue(m[1], rawVal)) {
          violations.push(
            `${relPath}:${lineNo} [INK_ANCESTOR_COORDINATE_TRAP] Forbidden style property "${m[1]}" on PaperPresentation ancestor chain.`,
          );
        }
      }
    }
    if (nonStr.includes('.style')) {
      for (const domAssign of nonStr.matchAll(DOM_STYLE_ASSIGN_RE)) {
        violations.push(
          `${relPath}:${lineNo} [INK_ANCESTOR_COORDINATE_TRAP] Forbidden imperative .style.${domAssign[1]} mutation on PaperPresentation ancestor chain.`,
        );
      }
    }
  }
  return violations;
}

function isHighLuminancePaperHex(val) {
  const v = val.trim().toLowerCase();
  if (!v.startsWith('#')) return false;
  let hex = v.slice(1);
  if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  if (!/^[0-9a-f]{6}$/.test(hex)) return false;
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return r >= 0xe0 && g >= 0xe0 && b >= 0xe0;
}

export function checkInkRedlines(root, files = walkAllFiles(root, root)) {
  const violations = [];
  const hasWebPkg = fs.existsSync(path.join(root, 'apps/web/package.json'));

  for (const rel of INK_ANCESTOR_FILES) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) {
      if (hasWebPkg) {
        violations.push(`${rel}:1 [INK_MISSING_CONTAINER] Required handwriting ancestor container is missing.`);
      }
      continue;
    }
    violations.push(...scanAncestorTsx(rel, fs.readFileSync(abs, 'utf8')));
  }

  // 同时检查在真实页面中直接挂载手写、订正或阅读工作区的新容器。
  for (const rel of files.toSorted()) {
    if (!/^apps\/web\/src\/.*\.[jt]sx$/.test(rel) || INK_ANCESTOR_FILES.includes(rel) ||
        /\.(?:test|spec)\.|\/(?:tests?|__tests__|fixtures|__fixtures__|__mocks__|__snapshots__)\//.test(rel)) continue;
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    if (inkHost.test(stripCommentsPreserveLines(src)) || /\/(?:PortalHost|PaperEditor|App|KernelStandalonePages)\.tsx$/.test(rel)) {
      violations.push(...scanAncestorTsx(rel, src));
    }
  }

  const stylesDir = path.join(root, 'apps/web/src/styles');
  const styleFiles = fs.existsSync(stylesDir)
    ? fs
        .readdirSync(stylesDir)
        .filter((n) => n.endsWith('.css'))
        .sort()
        .map((n) => ({ rel: `apps/web/src/styles/${n}`, abs: path.join(stylesDir, n) }))
    : [];

  if (styleFiles.length === 0) {
    if (hasWebPkg) {
      violations.push(
        'apps/web/src/styles/themes.css:1 [INK_PAPER_SURFACE] Missing styles directory or themes.css defining --paper-surface: #F1EFE9.',
      );
    }
    return violations;
  }

  let foundDarkPaperSurface = false;
  for (const sf of styleFiles) {
    const cleanCss = fs.readFileSync(sf.abs, 'utf8').replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''));
    for (const m of cleanCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const sel = m[1].trim();
      const body = m[2];
      const isDarkSel = sel.includes('.dark') || sel.includes('data-theme="dark"') || sel.includes("data-theme='dark'");
      for (const dm of body.matchAll(/--paper-surface\s*:\s*([^;}\n]+)/g)) {
        const val = dm[1].trim();
        if (isDarkSel) {
          foundDarkPaperSurface = true;
          if (val.toLowerCase() !== '#f1efe9') {
            violations.push(
              `${sf.rel} [INK_PAPER_SURFACE] Dark theme --paper-surface must remain #F1EFE9, got "${val}".`,
            );
          }
        } else if (!isHighLuminancePaperHex(val)) {
          violations.push(
            `${sf.rel} [INK_PAPER_SURFACE] Light/paper theme --paper-surface must remain a light paper hex color, got "${val}".`,
          );
        }
      }
    }
  }

  if (!foundDarkPaperSurface) {
    violations.push(
      'apps/web/src/styles/themes.css [INK_PAPER_SURFACE] Dark theme (.dark / [data-theme="dark"]) must explicitly lock --paper-surface: #F1EFE9.',
    );
  }

  return violations;
}
