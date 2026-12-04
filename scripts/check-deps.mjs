#!/usr/bin/env node
/**
 * Architecture Dependency Boundary & Ink Redlines Gate (`npm run gate:deps`)
 *
 * 1. `packages/kernel-core/src` -> zero imports from runtime, plugins, web-sdk, @tutor/<pkg>, or apps/<app>.
 * 2. `packages/kernel-runtime/src` -> zero imports from plugins, web-sdk, @tutor/<pkg>, or apps/<app>.
 * 3. `packages/ownclass-web-sdk/src` -> zero imports from kernel-runtime, ownclass-plugins, or apps/<app>.
 * 4. `packages/ownclass-plugins/src/{drivers,evaluators,compilers,presets}` -> sibling isolation (except `registry.ts`).
 * 5. `apps/web/src` -> zero imports from retired legacy glue (`features/{attempt,answering,teacher-attempts}`) or `apps/server`.
 * 6. `packages/kits/<kit>` -> pure UI primitives; ZERO imports from `@learning-kernel/<pkg>`, `cognitive-core`, `ownclass-plugins`, or `apps/<app>`.
 * 7. `packages/workspace-shell/src/core` -> Plane 3 Layer 0; ZERO imports from `react`, `react-dom`, `kernel-runtime`, `cognitive-core`, `ownclass-plugins`, or `apps/<app>`.
 * 8. `extensions/<ext>` -> ZERO horizontal cross-imports between sibling extension directories.
 * 9. `packages/cognitive-core/src` -> ZERO imports from `@learning-kernel/runtime` internals or `apps/<app>` (must traverse Guard via bridge).
 * 10. `apps/web/src/components/{ui,patterns}` -> L1/L2 UI purity; ZERO static/dynamic/re-export imports into `features`, `pages`, or `kernel`.
 * 11. `apps/web/src` -> barrel file ratchet; ONLY the 3 grandfathered `index.ts(x)` files are permitted.
 * 12. `apps/server/src`, `packages/<pkg>/src`, `packages/kits/<kit>/src` -> ZERO runtime value circular dependencies (Tarjan SCC).
 * 13. `AGENTS.md` -> zero stale repository path or npm script references (doc-drift guard).
 * 14. `apps/web/src` -> ZERO runtime value circular dependencies across `@/` alias & relative imports (Tarjan SCC).
 * 15. `[INK-REDLINES]` -> `PaperPresentation` ancestor chain coordinate-trap guard & dark `--paper-surface: #F1EFE9` lock.
 */
import fs from 'node:fs';
import path from 'node:path';
import { checkInkRedlines } from './check-ink-redlines.mjs';

function resolveRoot() {
  const idx = process.argv.indexOf('--root');
  return idx >= 0 && process.argv[idx + 1] ? path.resolve(process.argv[idx + 1]) : process.cwd();
}

const ROOT = resolveRoot();
const COMMENT_OR_STR_RE =
  /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g;
const SIDE_EFFECT_IMPORT_RE = /(?:^|[;\s])import\s*['"]([^'"]+)['"]/g;
const STATIC_IMPORT_RE =
  /(?:^|[;\s])import\s+((?:type\s+)?(?:\*\s+as\s+[\w$]+|[\w$]+(?:\s*,\s*(?:\*\s+as\s+[\w$]+|\{[\s\S]*?\}))?|\{[\s\S]*?\}))\s+from\s*['"]([^'"]+)['"]/g;
const REEXPORT_FROM_RE =
  /(?:^|[;\s])export\s+((?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[\s\S]*?\}))\s+from\s*['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*(?:,\s*\{[\s\S]*?\}\s*)?\)/g;
const SOURCE_FILE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const RUNTIME_GRAPH_EXCLUDED_RE = /(\.d\.[cm]?ts$|\.(test|spec)\.[cm]?[jt]sx?$)/;
const CODE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const JS_SPEC_EXT_MAP = new Map([
  ['.js', ['.ts', '.tsx', '.mts', '.cts']],
  ['.mjs', ['.mts', '.ts']],
  ['.cjs', ['.cts', '.ts']],
  ['.jsx', ['.tsx', '.ts']],
]);

const RETIRED_WEB_GLUE_SEGMENTS = ['features/attempt', 'features/answering', 'features/teacher-attempts'];

const ALLOWED_WEB_BARRELS = new Set([
  'apps/web/src/kernel/index.ts',
  'apps/web/src/features/ink/engine/index.ts',
  'apps/web/src/features/markdown/directives/index.tsx',
]);

function stripComments(code) {
  return code.replace(COMMENT_OR_STR_RE, (_m, str) => (str !== undefined ? str : ' '));
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (SOURCE_FILE_RE.test(entry.name)) out.push(full);
  }
  return out;
}

function isAllBracedItemsTyped(clause) {
  if (!clause.startsWith('{') || !clause.endsWith('}')) return false;
  const parts = clause.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => /^type\s+(?!as(?:\s|$))\S+/.test(p));
}

function isPureTypeClause(rawClause) {
  const clause = rawClause.trim();
  if (/^type\s+[*{\w$]/.test(clause) && !/^type\s*,/.test(clause)) return true;
  return isAllBracedItemsTyped(clause);
}

function isTypeOnlyDynamicMatch(clean, match) {
  const prefix = clean.slice(Math.max(0, match.index - 24), match.index);
  if (/\btypeof\s+$/.test(prefix)) return true;
  const suffix = clean.slice(match.index + match[0].length, match.index + match[0].length + 40);
  const propMatch = suffix.match(/^\s*\.\s*([A-Za-z_$][\w$]*)/);
  return Boolean(propMatch && !['then', 'catch', 'finally'].includes(propMatch[1]));
}

function collectClauseSpecs(clean, regex, runtimeOnly, out) {
  for (const m of clean.matchAll(regex)) {
    if (!runtimeOnly || !isPureTypeClause(m[1])) out.push(m[2]);
  }
}

function extractSpecifiers(code, { runtimeOnly = false } = {}) {
  const clean = stripComments(code);
  const specs = Array.from(clean.matchAll(SIDE_EFFECT_IMPORT_RE), (m) => m[1]);
  collectClauseSpecs(clean, STATIC_IMPORT_RE, runtimeOnly, specs);
  collectClauseSpecs(clean, REEXPORT_FROM_RE, runtimeOnly, specs);
  for (const m of clean.matchAll(DYNAMIC_IMPORT_RE)) {
    if (!runtimeOnly || !isTypeOnlyDynamicMatch(clean, m)) specs.push(m[1]);
  }
  return specs;
}

const violations = [];

function checkDir(relDir, ruleFn) {
  for (const file of walkFiles(path.join(ROOT, relDir))) {
    const relFile = path.relative(ROOT, file).replace(/\\/g, '/');
    const code = fs.readFileSync(file, 'utf8');
    for (const spec of extractSpecifiers(code)) {
      const err = ruleFn(relFile, spec, file);
      if (err) violations.push(`${relFile} -> "${spec}": ${err}`);
    }
  }
}

// Rule 1: kernel-core purity
checkDir('packages/kernel-core/src', (_file, spec) =>
  /^(@learning-kernel\/runtime|@ownclass\/|@tutor\/)/.test(spec) || spec.includes('apps/')
    ? 'kernel-core must not depend on runtime, plugins, web-sdk, @tutor/*, or apps/*'
    : null,
);

// Rule 2: kernel-runtime neutrality
checkDir('packages/kernel-runtime/src', (_file, spec) =>
  /^(@ownclass\/|@tutor\/)/.test(spec) || spec.includes('apps/')
    ? 'kernel-runtime must stay domain-neutral (no @ownclass/*, @tutor/*, or apps/*)'
    : null,
);

// Rule 3: web-sdk isolation
checkDir('packages/ownclass-web-sdk/src', (_file, spec) =>
  /^(@learning-kernel\/runtime|@ownclass\/plugins)/.test(spec) || spec.includes('apps/')
    ? 'ownclass-web-sdk must not import server runtime, server plugins, or apps/*'
    : null,
);

// Rule 4: plugin sibling isolation inside ownclass-plugins
function checkPluginSibling(bucket, relFile, spec) {
  const base = path.basename(relFile);
  const crossBucket = ['../drivers/', '../evaluators/', '../compilers/', '../presets/'].some((p) => spec.includes(p));
  if (base !== 'registry.ts' && crossBucket) {
    return 'concrete plugins must not cross-import sibling plugin buckets directly';
  }
  const isLocalPeer = spec.startsWith('./') && !spec.endsWith('registry.js') && !spec.endsWith('registry.ts');
  if (isLocalPeer && base !== 'index.ts' && base !== 'registry.ts') {
    return `sibling plugins in ${bucket}/ should not import each other directly (use kernel/registry SPI)`;
  }
  return null;
}

for (const bucket of ['drivers', 'evaluators', 'compilers', 'presets']) {
  checkDir(`packages/ownclass-plugins/src/${bucket}`, (relFile, spec) => checkPluginSibling(bucket, relFile, spec));
}

// Rule 5: entire frontend apps/web/src must not import retired legacy glue or server runtime code
function isRetiredWebGlueImport(spec, absFile) {
  if (RETIRED_WEB_GLUE_SEGMENTS.some((seg) => spec === `@/${seg}` || spec.startsWith(`@/${seg}/`) || spec.includes(`/${seg}/`) || spec.endsWith(`/${seg}`))) {
    return true;
  }
  if (!spec.startsWith('.')) return false;
  const resolved = path.relative(ROOT, path.resolve(path.dirname(absFile), spec)).replace(/\\/g, '/');
  return /^apps\/web\/src\/features\/(attempt|answering|teacher-attempts)(\/|$)/.test(resolved);
}

checkDir('apps/web/src', (_file, spec, absFile) => {
  if (isRetiredWebGlueImport(spec, absFile)) {
    return 'apps/web/src must not depend on retired legacy attempt/answering/teacher-attempts glue';
  }
  if (spec.includes('apps/server') || spec.startsWith('@learning-kernel/runtime')) {
    return 'frontend apps/web/src must not import server runtime code';
  }
  return null;
});

// Rule 6: packages/kits/* pure UI primitive isolation (W-15 / VG-8)
checkDir('packages/kits', (_file, spec) =>
  /^(@learning-kernel\/|@ownclass\/cognitive-core|@ownclass\/plugins)/.test(spec) ||
  ['kernel-core', 'kernel-runtime', 'cognitive-core', 'apps/'].some((p) => spec.includes(p))
    ? 'packages/kits/* must stay pure UI primitives (forbidden dependency on kernel/cognitive/plugins/apps)'
    : null,
);

// Rule 7: packages/workspace-shell/src/core Layer 0 isolation (W-1 / W-VG-6)
checkDir('packages/workspace-shell/src/core', (_file, spec) =>
  /^react($|\/|\-dom)/.test(spec) ||
  /^(@learning-kernel\/runtime|@ownclass\/plugins|@ownclass\/cognitive-core)/.test(spec) ||
  spec.includes('apps/')
    ? 'packages/workspace-shell/src/core must not depend on React, kernel-runtime, cognitive-core, plugins, or apps/*'
    : null,
);

// Rule 8: extensions/* zero horizontal cross-imports (W-15 / V-18 / VG-8)
function resolveSiblingExtension(ownExt, spec, absFile) {
  if (spec.startsWith('.')) {
    const resolved = path.relative(ROOT, path.resolve(path.dirname(absFile), spec)).replace(/\\/g, '/');
    const [top, peer] = resolved.split('/');
    return top === 'extensions' && peer && peer !== ownExt ? peer : null;
  }
  const match = spec.match(/extensions\/([^/]+)/);
  return match && match[1] !== ownExt ? match[1] : null;
}

checkDir('extensions', (relFile, spec, absFile) => {
  const ownExt = relFile.split('/')[1];
  const peer = ownExt ? resolveSiblingExtension(ownExt, spec, absFile) : null;
  return peer ? `extension "${ownExt}" must not cross-import sibling extension "${peer}"` : null;
});

// Rule 9: packages/cognitive-core/src cannot bypass Guard via kernel-runtime internals (VG-8)
checkDir('packages/cognitive-core/src', (_file, spec) =>
  spec.startsWith('@learning-kernel/runtime') || spec.includes('kernel-runtime') || spec.includes('apps/')
    ? 'packages/cognitive-core must interact with Plane 1 through Guard/AgentKernelBridge, never kernel-runtime internals'
    : null,
);

// Rule 10: Frontend L1/L2 UI purity (apps/web/src/components/{ui,patterns})
function checkUiLayerPurity(uiLayer, spec, absFile) {
  if (/^@\/(features|pages|kernel)(\/|$)/.test(spec) || /^(?:apps\/web\/)?src\/(features|pages|kernel)(\/|$)/.test(spec)) {
    return `${uiLayer} (L1/L2 UI) must not reverse-import upper layers (@/features, @/pages, @/kernel)`;
  }
  if (!spec.startsWith('.')) return null;
  const resolved = path.relative(ROOT, path.resolve(path.dirname(absFile), spec)).replace(/\\/g, '/');
  return /^apps\/web\/src\/(features|pages|kernel)(\/|$)/.test(resolved)
    ? `${uiLayer} (L1/L2 UI) must not reverse-import upper layers via relative path (${resolved})`
    : null;
}

for (const uiLayer of ['apps/web/src/components/ui', 'apps/web/src/components/patterns']) {
  checkDir(uiLayer, (_relFile, spec, absFile) => checkUiLayerPurity(uiLayer, spec, absFile));
}

// Rule 11: Frontend apps/web/src barrel file ratchet
for (const file of walkFiles(path.join(ROOT, 'apps/web/src'))) {
  const base = path.basename(file);
  const relFile = path.relative(ROOT, file).replace(/\\/g, '/');
  if ((base === 'index.ts' || base === 'index.tsx') && !ALLOWED_WEB_BARRELS.has(relFile)) {
    violations.push(
      `${relFile}: unauthorized barrel file in apps/web/src (only the 3 grandfathered index.ts(x) files are allowed)`,
    );
  }
}

// Rule 12 & Rule 14: Zero runtime value circular dependencies across server, packages, kits, AND apps/web/src
function listChildSrcDirs(parentDir, excludeName = '') {
  if (!fs.existsSync(parentDir)) return [];
  return fs
    .readdirSync(parentDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== excludeName)
    .map((d) => path.join(parentDir, d.name, 'src'))
    .filter((srcDir) => fs.existsSync(srcDir));
}

function discoverRuntimeCycleRoots() {
  const serverSrc = path.join(ROOT, 'apps/server/src');
  const webSrc = path.join(ROOT, 'apps/web/src');
  const pkgsDir = path.join(ROOT, 'packages');
  const roots = [
    ...(fs.existsSync(serverSrc) ? [serverSrc] : []),
    ...(fs.existsSync(webSrc) ? [webSrc] : []),
    ...listChildSrcDirs(pkgsDir, 'kits'),
    ...listChildSrcDirs(path.join(pkgsDir, 'kits')),
  ];
  return roots.sort();
}

function buildTargetCandidates(raw) {
  const ext = path.extname(raw);
  if (!ext) {
    return [
      ...CODE_EXTENSIONS.map((e) => `${raw}${e}`),
      ...CODE_EXTENSIONS.map((e) => path.join(raw, `index${e}`)),
    ];
  }
  const mapped = JS_SPEC_EXT_MAP.get(ext);
  if (!mapped) return [raw];
  const stem = raw.slice(0, -ext.length);
  return [...mapped.map((e) => `${stem}${e}`), raw];
}

function resolveLocalRuntimeTarget(fromFile, spec, srcRoot, fileSet, allowWebAlias) {
  const cleanSpec = spec.split(/[?#]/, 1)[0];
  let raw;
  if (cleanSpec.startsWith('.')) {
    raw = path.resolve(path.dirname(fromFile), cleanSpec);
  } else if (allowWebAlias && cleanSpec.startsWith('@/')) {
    raw = path.resolve(srcRoot, cleanSpec.slice(2));
  } else {
    return null;
  }
  const relPrefix = srcRoot.endsWith(path.sep) ? srcRoot : `${srcRoot}${path.sep}`;
  return buildTargetCandidates(raw).find((c) => c.startsWith(relPrefix) && fileSet.has(c)) ?? null;
}

function buildRuntimeGraph(srcRoot, allowWebAlias) {
  const files = walkFiles(srcRoot).filter((f) => !RUNTIME_GRAPH_EXCLUDED_RE.test(f)).sort();
  const fileSet = new Set(files);
  const sources = new Map(files.map((f) => [f, fs.readFileSync(f, 'utf8')]));
  const adj = new Map();
  for (const [file, code] of sources) {
    const targets = extractSpecifiers(code, { runtimeOnly: true })
      .map((spec) => resolveLocalRuntimeTarget(file, spec, srcRoot, fileSet, allowWebAlias))
      .filter(Boolean);
    adj.set(file, [...new Set(targets)].sort());
  }
  return { files, adj };
}

function findPathInScc(start, goal, adj, allowed) {
  const queue = [[start]];
  const seen = new Set([start]);
  while (queue.length > 0) {
    const curPath = queue.shift();
    const tail = curPath[curPath.length - 1];
    const nexts = (adj.get(tail) ?? []).filter((n) => allowed.has(n));
    const directGoal = nexts.find((n) => n === goal);
    if (directGoal) return [...curPath, directGoal];
    for (const next of nexts.filter((n) => !seen.has(n))) {
      seen.add(next);
      queue.push([...curPath, next]);
    }
  }
  return [start, goal];
}

function formatSccCycle(scc, adj) {
  const sorted = [...scc].sort();
  const start = sorted[0];
  if (sorted.length === 1) {
    const rel = path.relative(ROOT, start).replace(/\\/g, '/');
    return `${rel} -> ${rel}`;
  }
  const allowed = new Set(sorted);
  const chain = [start, ...findPathInScc(start, sorted[1], adj, allowed).slice(1)];
  const loopBack = findPathInScc(chain[chain.length - 1], start, adj, allowed).slice(1);
  return [...chain, ...loopBack].map((f) => path.relative(ROOT, f).replace(/\\/g, '/')).join(' -> ');
}

function popSccComponent(v, stack, onStack) {
  const scc = [];
  while (stack.length > 0) {
    const w = stack.pop();
    onStack.delete(w);
    scc.push(w);
    if (w === v) break;
  }
  return scc;
}

function isCyclicScc(scc, adj) {
  return scc.length > 1 || (scc.length === 1 && (adj.get(scc[0]) ?? []).includes(scc[0]));
}

function findCyclicSccs(files, adj) {
  const state = { index: 0, indices: new Map(), lowlink: new Map(), stack: [], onStack: new Set(), sccs: [] };
  function visit(v) {
    state.indices.set(v, state.index);
    state.lowlink.set(v, state.index);
    state.index += 1;
    state.stack.push(v);
    state.onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      const nextLow = !state.indices.has(w) ? (visit(w), state.lowlink.get(w)) : state.onStack.has(w) ? state.indices.get(w) : Infinity;
      state.lowlink.set(v, Math.min(state.lowlink.get(v), nextLow));
    }
    if (state.lowlink.get(v) === state.indices.get(v)) {
      const scc = popSccComponent(v, state.stack, state.onStack);
      if (isCyclicScc(scc, adj)) state.sccs.push(scc);
    }
  }
  for (const file of files) {
    if (!state.indices.has(file)) visit(file);
  }
  return state.sccs;
}

for (const srcRoot of discoverRuntimeCycleRoots()) {
  const relSrcRoot = path.relative(ROOT, srcRoot).replace(/\\/g, '/');
  const { files, adj } = buildRuntimeGraph(srcRoot, relSrcRoot === 'apps/web/src');
  for (const scc of findCyclicSccs(files, adj)) {
    violations.push(
      `runtime value circular dependency in ${relSrcRoot} (${scc.length} module(s)): ${formatSccCycle(scc, adj)}`,
    );
  }
}

// Rule 13: AGENTS.md path & npm script doc-drift guard
const DOC_CODE_SEGMENT_RE = /```[^\n]*\n([\s\S]*?)```|`([^`\n]+)`/g;
const DOC_TOKEN_SPLIT_RE = /[\s→;()"'<>|&+=\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/;
const DOC_REL_PATH_RE = /^(?:apps|packages|extensions|scripts|specs|tests|docs|ops|tools)\/[A-Za-z0-9._/-]+$/;
const DOC_NPM_RUN_RE = /\bnpm run ([A-Za-z0-9:_-]+)/g;

function checkAgentsDocDrift() {
  const agentsPath = path.join(ROOT, 'AGENTS.md');
  if (!fs.existsSync(agentsPath)) return;
  const markdown = fs.readFileSync(agentsPath, 'utf8');
  const referencedPaths = new Set();
  for (const match of markdown.matchAll(DOC_CODE_SEGMENT_RE)) {
    const segment = match[1] ?? match[2] ?? '';
    for (const rawToken of segment.split(DOC_TOKEN_SPLIT_RE)) {
      const token = rawToken.replace(/\/+$/, '');
      if (token === 'LOCKED_MANIFEST.sha256' || DOC_REL_PATH_RE.test(token)) referencedPaths.add(token);
    }
  }
  for (const relPath of referencedPaths) {
    if (!fs.existsSync(path.join(ROOT, relPath))) {
      violations.push(`AGENTS.md -> "${relPath}": referenced path does not exist in repository (doc drift)`);
    }
  }
  const pkgJsonPath = path.join(ROOT, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) return;
  const pkgScripts = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))?.scripts ?? {};
  const referencedScripts = new Set(Array.from(markdown.matchAll(DOC_NPM_RUN_RE), (m) => m[1]));
  for (const scriptName of referencedScripts) {
    if (!Object.hasOwn(pkgScripts, scriptName)) {
      violations.push(
        `AGENTS.md -> "npm run ${scriptName}": referenced npm script does not exist in package.json (doc drift)`,
      );
    }
  }
}

checkAgentsDocDrift();

// Rule 15: [INK-REDLINES] PaperPresentation ancestor chain & dark --paper-surface guard
violations.push(...checkInkRedlines(ROOT));

if (violations.length > 0) {
  console.error(`DEPS GATE FAILED (${violations.length} violation(s)):`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log(
  'DEPS GATE PASSED (3-kernel unidirectional layering, legacy glue seal, L1/L2 UI purity, barrel ratchet, zero server/pkg/web runtime cycles, AGENTS.md doc-drift, and ink redlines verified).',
);
