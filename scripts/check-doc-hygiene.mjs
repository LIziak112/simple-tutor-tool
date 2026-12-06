import fs from 'node:fs';
import path from 'node:path';

const DOC_FILES_TO_CHECK = ['AGENTS.md', 'README.md', 'dsl-kit/README.md', '运维控制台使用说明.md'];
const DOC_REL_PATH_RE = /^(?:apps|packages|extensions|scripts|specs|tests|docs|ops|tools|samples|dsl-kit)\/[A-Za-z0-9._/-]+$/;
const DOC_TOKEN_SPLIT_RE = /[\s→;()"'<>|&+=\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/;

const DSL_MIRROR_PAIRS = [
  ['docs/dsl/规范.md', 'dsl-kit/规范.md'],
  ['docs/dsl/完整样例.md', 'dsl-kit/完整样例.md'],
  ['docs/dsl/提示词模板.md', 'dsl-kit/提示词模板.md'],
  ['docs/dsl/schema/content.json', 'dsl-kit/schema/content.json'],
  ['docs/dsl/schema/capabilities.json', 'dsl-kit/capabilities.json'],
];

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(text, lineStarts, offset) {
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

function maskMarkdownCodeSpansPreserveLines(md) {
  return md.replace(/```[^\n]*\n[\s\S]*?```|`[^`\n]+`/g, (m) => m.replace(/[^\n]/g, ' '));
}

function resolveDocMarkdownLink(docRel, rawTarget) {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
  const withoutTitle = trimmed.split(/\s+/)[0] ?? '';
  const cleanTarget = (withoutTitle.split(/[?#]/)[0] ?? '').replace(/\/+$/, '');
  if (!cleanTarget) return null;
  const docDir = path.posix.dirname(docRel);
  const joined = docDir === '.' ? cleanTarget : path.posix.join(docDir, cleanTarget);
  const resolvedRel = path.posix.normalize(joined);
  return { cleanTarget, resolvedRel };
}

function checkDocsDrift(root, violations) {
  const { hasRootPkg, rootScripts, wsScripts } = collectAllWorkspaceScripts(root);
  const codeSegRe = /```[^\n]*\n([\s\S]*?)```|`([^`\n]+)`/g;
  const mdLinkRe = /!?\[[^\]]*\]\(([^)\n]+)\)/g;
  const npmRunRe =
    /\bnpm (?:(?:--workspace|-w)[=\s]+([@A-Za-z0-9._/-]+)\s+(?:run\s+([A-Za-z0-9:_-]+)|(test))\b|(?:run\s+([A-Za-z0-9:_-]+)|(test))(?:[^;&|\n`()<>]*?(?:--workspace|-w)[=\s]+([@A-Za-z0-9._/-]+))?)/g;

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

    const maskedMd = maskMarkdownCodeSpansPreserveLines(md);
    for (const lm of maskedMd.matchAll(mdLinkRe)) {
      const parsed = resolveDocMarkdownLink(docRel, lm[1] ?? '');
      if (!parsed) continue;
      const { cleanTarget, resolvedRel } = parsed;
      if (seenPaths.has(resolvedRel) || seenPaths.has(cleanTarget)) continue;
      seenPaths.add(resolvedRel);
      const escapesRoot = resolvedRel === '..' || resolvedRel.startsWith('../');
      if (escapesRoot || !fs.existsSync(path.join(root, resolvedRel))) {
        const targetOffset = (lm.index ?? 0) + lm[0].lastIndexOf(lm[1]);
        const { line, col } = offsetToLineCol(md, lineStarts, targetOffset);
        violations.push(
          `${docRel}:${line}:${col} [DOC_DRIFT] ${docRel} -> "${cleanTarget}": referenced path does not exist in repository (doc drift). Fix: Update or remove stale path "${cleanTarget}" in ${docRel} to match the current workspace tree.`,
        );
      }
    }

    if (!hasRootPkg) continue;
    const seenScripts = new Set();
    for (const m of md.matchAll(npmRunRe)) {
      const wsName = m[1] ?? m[6] ?? '';
      const scriptName = m[2] ?? m[3] ?? m[4] ?? m[5];
      if ((m[3] === 'test' || m[5] === 'test') && !wsName) continue;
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
    const lowerBase = path.posix.basename(rel).toLowerCase();
    if (
      (lowerBase.endsWith('.md') && lowerBase.includes('handoff')) ||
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

export function checkDocAndMirrorHygiene(root, allRels, violations) {
  checkDslMirrorsAndHandoffLogs(root, allRels, violations);
  checkDocsDrift(root, violations);
}
