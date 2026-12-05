#!/usr/bin/env node
/**
 * Architecture Dependency Boundary, Hygiene & Ink Redlines Gate (`npm run gate:deps`)
 *
 * Every violation reports `relPath:line:col [RULE_CODE] <problem> Fix: <concrete replacement>`
 * so contributors and coding agents can locate and repair issues without prose bloat in AGENTS.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  BARREL_INDEX_RE,
  checkHygieneGates,
  isAuthorizedPackageEntryIndex,
  offsetToLineCol,
} from './check-hygiene-gates.mjs';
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
const BARREL_EXCLUDED_RE =
  /(\.d\.[cm]?ts$|\.(test|spec)\.[cm]?[jt]sx?$|\/(?:test|tests|__tests__|fixtures|__fixtures__|__mocks__|__snapshots__)\/)/;
const CODE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const JS_SPEC_EXT_MAP = new Map([
  ['.js', ['.ts', '.tsx', '.mts', '.cts']],
  ['.mjs', ['.mts', '.ts']],
  ['.cjs', ['.cts', '.ts']],
  ['.jsx', ['.tsx', '.ts']],
]);

const RETIRED_WEB_GLUE_SEGMENTS = ['features/attempt', 'features/answering', 'features/teacher-attempts'];
const FORBIDDEN_WEB_SERVER_PACKAGES = [
  '@learning-kernel/runtime',
  '@ownclass/plugins',
  '@ownclass/authority-store',
  '@ownclass/annotation-store',
  '@ownclass/cognitive-core',
];
const FORBIDDEN_WEB_RESOLVED_PREFIXES = [
  'apps/server',
  'packages/kernel-runtime',
  'packages/ownclass-plugins',
  'packages/authority-store',
  'packages/annotation-store',
  'packages/cognitive-core',
];
const SHARED_CONTRACT_PKGS = new Set(['contract', 'grading', 'md-dsl']);

function stripCommentsPreserveLines(code) {
  return code.replace(COMMENT_OR_STR_RE, (m, str) => (str !== undefined ? str : m.replace(/[^\n]/g, ' ')));
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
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

function hasPrefixSegment(target, prefix) {
  return target === prefix || target.startsWith(`${prefix}/`);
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

function extractSpecifiersWithLoc(code, { runtimeOnly = false } = {}) {
  const clean = stripCommentsPreserveLines(code);
  const lineStarts = buildLineStarts(code);
  const items = [];

  for (const m of clean.matchAll(SIDE_EFFECT_IMPORT_RE)) {
    const specOffset = (m.index ?? 0) + m[0].lastIndexOf(m[1]);
    items.push({ spec: m[1], ...offsetToLineCol(code, lineStarts, specOffset) });
  }
  for (const m of clean.matchAll(STATIC_IMPORT_RE)) {
    if (!runtimeOnly || !isPureTypeClause(m[1])) {
      const specOffset = (m.index ?? 0) + m[0].lastIndexOf(m[2]);
      items.push({ spec: m[2], ...offsetToLineCol(code, lineStarts, specOffset) });
    }
  }
  for (const m of clean.matchAll(REEXPORT_FROM_RE)) {
    if (!runtimeOnly || !isPureTypeClause(m[1])) {
      const specOffset = (m.index ?? 0) + m[0].lastIndexOf(m[2]);
      items.push({ spec: m[2], ...offsetToLineCol(code, lineStarts, specOffset) });
    }
  }
  for (const m of clean.matchAll(DYNAMIC_IMPORT_RE)) {
    if (!runtimeOnly || !isTypeOnlyDynamicMatch(clean, m)) {
      const specOffset = (m.index ?? 0) + m[0].lastIndexOf(m[1]);
      items.push({ spec: m[1], ...offsetToLineCol(code, lineStarts, specOffset) });
    }
  }
  return items;
}

const violations = [];

function checkDir(relDir, ruleFn, fixHint) {
  for (const file of walkFiles(path.join(ROOT, relDir))) {
    const relFile = path.relative(ROOT, file).replace(/\\/g, '/');
    const code = fs.readFileSync(file, 'utf8');
    for (const { spec, line, col } of extractSpecifiersWithLoc(code)) {
      const err = ruleFn(relFile, spec, file);
      if (err) {
        violations.push(`${relFile}:${line}:${col} [DEPS_BOUNDARY] ${relFile} -> "${spec}": ${err}. Fix: ${fixHint}`);
      }
    }
  }
}

// Rule 1: kernel-core purity
checkDir(
  'packages/kernel-core/src',
  (_file, spec) =>
    /^(@learning-kernel\/runtime|@ownclass\/|@tutor\/)/.test(spec) || spec.includes('apps/')
      ? 'kernel-core must not depend on runtime, plugins, web-sdk, @tutor/*, or apps/*'
      : null,
  'Keep pure contracts/policies in @learning-kernel/core and inject host behavior through SPI interfaces.',
);

// Rule 2: kernel-runtime neutrality
checkDir(
  'packages/kernel-runtime/src',
  (_file, spec) =>
    /^(@ownclass\/|@tutor\/)/.test(spec) || spec.includes('apps/')
      ? 'kernel-runtime must stay domain-neutral (no @ownclass/*, @tutor/*, or apps/*)'
      : null,
  'Move OwnClass domain logic into packages/ownclass-plugins and register via Kernel SPI.',
);

// Rule 3: web-sdk isolation
checkDir(
  'packages/ownclass-web-sdk/src',
  (_file, spec) =>
    /^(@learning-kernel\/runtime|@ownclass\/plugins)/.test(spec) || spec.includes('apps/')
      ? 'ownclass-web-sdk must not import server runtime, server plugins, or apps/*'
      : null,
  'Depend only on @learning-kernel/core or @tutor/contract shared types in ownclass-web-sdk.',
);

// Rule 3b: shared domain contract layer (packages/{contract,grading,md-dsl}/src) purity
function isForbiddenSharedContractImport(spec, absFile) {
  if (
    spec.startsWith('@learning-kernel/') ||
    spec.startsWith('@ownclass/') ||
    spec.startsWith('apps/') ||
    spec.includes('/apps/')
  ) {
    return true;
  }
  if (!spec.startsWith('.')) return false;
  const resolved = path.relative(ROOT, path.resolve(path.dirname(absFile), spec)).replace(/\\/g, '/');
  if (hasPrefixSegment(resolved, 'apps') || hasPrefixSegment(resolved, 'extensions')) return true;
  if (resolved.startsWith('packages/')) {
    const targetPkg = resolved.split('/')[1] ?? '';
    return Boolean(targetPkg && !SHARED_CONTRACT_PKGS.has(targetPkg));
  }
  return false;
}

for (const sharedPkg of ['contract', 'grading', 'md-dsl']) {
  checkDir(
    `packages/${sharedPkg}/src`,
    (_relFile, spec, absFile) =>
      isForbiddenSharedContractImport(spec, absFile)
        ? 'shared domain contract layer (contract/grading/md-dsl) must not depend on @learning-kernel/*, @ownclass/*, or apps/*'
        : null,
    'Keep shared schemas, grading, and DSL pure in @tutor/{contract,grading,md-dsl} and consume them upward.',
  );
}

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
  checkDir(
    `packages/ownclass-plugins/src/${bucket}`,
    (relFile, spec) => checkPluginSibling(bucket, relFile, spec),
    'Communicate across plugins via @learning-kernel/core contracts or wire them in registry.ts.',
  );
}

// Rule 5: entire frontend apps/web/src must not import retired legacy glue, server runtime, plugins, or Plane 2 packages
function isRetiredWebGlueImport(spec, absFile) {
  if (
    RETIRED_WEB_GLUE_SEGMENTS.some(
      (seg) => spec === `@/${seg}` || spec.startsWith(`@/${seg}/`) || spec.includes(`/${seg}/`) || spec.endsWith(`/${seg}`),
    )
  ) {
    return true;
  }
  if (!spec.startsWith('.')) return false;
  const resolved = path.relative(ROOT, path.resolve(path.dirname(absFile), spec)).replace(/\\/g, '/');
  return /^apps\/web\/src\/features\/(attempt|answering|teacher-attempts)(\/|$)/.test(resolved);
}

function isForbiddenWebCrossPlaneImport(spec, absFile) {
  if (FORBIDDEN_WEB_SERVER_PACKAGES.some((pkg) => hasPrefixSegment(spec, pkg))) {
    return true;
  }
  if (FORBIDDEN_WEB_RESOLVED_PREFIXES.some((prefix) => spec.includes(prefix))) {
    return true;
  }
  if (!spec.startsWith('.')) return false;
  const resolved = path.relative(ROOT, path.resolve(path.dirname(absFile), spec)).replace(/\\/g, '/');
  return FORBIDDEN_WEB_RESOLVED_PREFIXES.some((prefix) => hasPrefixSegment(resolved, prefix));
}

checkDir(
  'apps/web/src',
  (_file, spec, absFile) => {
    if (isRetiredWebGlueImport(spec, absFile)) {
      return 'apps/web/src must not depend on retired legacy attempt/answering/teacher-attempts glue';
    }
    if (isForbiddenWebCrossPlaneImport(spec, absFile)) {
      return 'frontend apps/web/src must not import server runtime, plugins, or Plane 2 packages';
    }
    return null;
  },
  'Use @/kernel/* ProjectedView workspaces, @ownclass/web-sdk, @ownclass/workspace-shell, and @tutor/contract DTOs instead.',
);

// Rule 6: packages/kits/* pure UI primitive isolation
checkDir(
  'packages/kits',
  (_file, spec) =>
    /^(@learning-kernel\/|@ownclass\/cognitive-core|@ownclass\/plugins)/.test(spec) ||
    ['kernel-core', 'kernel-runtime', 'cognitive-core', 'apps/'].some((p) => spec.includes(p))
      ? 'packages/kits/* must stay pure UI primitives (forbidden dependency on kernel/cognitive/plugins/apps)'
      : null,
  'Pass domain data into kits via plain props/callbacks from workspace-shell or apps/web.',
);

// Rule 7: packages/workspace-shell/src/core Layer 0 isolation
checkDir(
  'packages/workspace-shell/src/core',
  (_file, spec) =>
    /^react($|\/|-dom)/.test(spec) ||
    /^(@learning-kernel\/runtime|@ownclass\/plugins|@ownclass\/cognitive-core)/.test(spec) ||
    spec.includes('apps/')
      ? 'packages/workspace-shell/src/core must not depend on React, kernel-runtime, cognitive-core, plugins, or apps/*'
      : null,
  'Place React/DOM bindings under packages/workspace-shell/src/shell or apps/web/src/kernel.',
);

// Rule 8: extensions/* zero horizontal cross-imports
function resolveSiblingExtension(ownExt, spec, absFile) {
  if (spec.startsWith('.')) {
    const resolved = path.relative(ROOT, path.resolve(path.dirname(absFile), spec)).replace(/\\/g, '/');
    const [top, peer] = resolved.split('/');
    return top === 'extensions' && peer && peer !== ownExt ? peer : null;
  }
  const match = spec.match(/extensions\/([^/]+)/);
  return match && match[1] !== ownExt ? match[1] : null;
}

checkDir(
  'extensions',
  (relFile, spec, absFile) => {
    const ownExt = relFile.split('/')[1];
    const peer = ownExt ? resolveSiblingExtension(ownExt, spec, absFile) : null;
    return peer ? `extension "${ownExt}" must not cross-import sibling extension "${peer}"` : null;
  },
  'Coordinate sibling extensions through @ownclass/workspace-shell host surfaces instead of direct peer imports.',
);

// Rule 9: packages/cognitive-core/src cannot bypass Guard via kernel-runtime internals
checkDir(
  'packages/cognitive-core/src',
  (_file, spec) =>
    spec.startsWith('@learning-kernel/runtime') || spec.includes('kernel-runtime') || spec.includes('apps/')
      ? 'packages/cognitive-core must interact with Plane 1 through Guard/AgentKernelBridge, never kernel-runtime internals'
      : null,
  'Route Plane 2 <-> Plane 1 calls strictly through Guard / AgentKernelBridge contracts.',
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
  checkDir(
    uiLayer,
    (_relFile, spec, absFile) => checkUiLayerPurity(uiLayer, spec, absFile),
    'Accept upper-layer content via ReactNode slots/props or move feature-specific views under apps/web/src/features/.',
  );
}

// Rule 11: Full-monorepo zero unauthorized barrel file ratchet
for (const topDir of ['apps', 'packages', 'extensions']) {
  for (const file of walkFiles(path.join(ROOT, topDir))) {
    const base = path.basename(file);
    if (!BARREL_INDEX_RE.test(base)) continue;
    const relFile = path.relative(ROOT, file).replace(/\\/g, '/');
    if (BARREL_EXCLUDED_RE.test(relFile)) continue;
    if (!isAuthorizedPackageEntryIndex(relFile)) {
      const scopeMsg = relFile.startsWith('apps/web/src/')
        ? 'unauthorized barrel file in apps/web/src (zero index.* barrel files are allowed in apps/web/src)'
        : 'unauthorized barrel file outside declared package.json entrypoints';
      violations.push(
        `${relFile}:1:1 [NO_BARREL_FILE] ${relFile}: ${scopeMsg}. Fix: Import concrete leaf modules directly instead of creating directory index.* re-export barrels.`,
      );
    }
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
  return [
    ...(fs.existsSync(serverSrc) ? [serverSrc] : []),
    ...(fs.existsSync(webSrc) ? [webSrc] : []),
    ...listChildSrcDirs(pkgsDir, 'kits'),
    ...listChildSrcDirs(path.join(pkgsDir, 'kits')),
  ].sort();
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
  const adj = new Map();
  for (const file of files) {
    const code = fs.readFileSync(file, 'utf8');
    const targets = extractSpecifiersWithLoc(code, { runtimeOnly: true })
      .map(({ spec }) => resolveLocalRuntimeTarget(file, spec, srcRoot, fileSet, allowWebAlias))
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
    const firstRel = path.relative(ROOT, [...scc].sort()[0]).replace(/\\/g, '/');
    violations.push(
      `${firstRel}:1:1 [NO_RUNTIME_CYCLE] runtime value circular dependency in ${relSrcRoot} (${scc.length} module(s)): ${formatSccCycle(scc, adj)}. Fix: Extract shared pure helpers/types into a lower leaf module or switch type-only imports to 'import type'.`,
    );
  }
}

// Rules 13 & 16-21: Doc drift, handoff ban, TS hygiene, CDN ban, UI jargon, pointer exclusivity, DSL mirrors
violations.push(...checkHygieneGates(ROOT));

// Rule 15: [INK-REDLINES] PaperPresentation ancestor chain & dark --paper-surface guard
violations.push(...checkInkRedlines(ROOT));

if (violations.length > 0) {
  console.error(`DEPS GATE FAILED (${violations.length} violation(s)):`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log(
  'DEPS GATE PASSED (3-kernel layering, full-repo barrel ratchet, zero runtime cycles, TS/UI/CDN hygiene, DSL mirror parity, doc-drift, and ink redlines verified).',
);
