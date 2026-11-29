#!/usr/bin/env node
/**
 * Architecture Dependency Boundary Gate (`npm run gate:deps`)
 *
 * Enforces strict unidirectional layering and plugin isolation across all 3 kernels:
 *
 * 1. `packages/kernel-core/src` -> zero imports from runtime, plugins, web-sdk, @tutor/*, or apps/*.
 * 2. `packages/kernel-runtime/src` -> zero imports from plugins, web-sdk, @tutor/*, or apps/*.
 * 3. `packages/ownclass-web-sdk/src` -> zero imports from kernel-runtime, ownclass-plugins, or apps/*.
 * 4. `packages/ownclass-plugins/src/{drivers,evaluators,compilers,presets}` ->
 *    sibling plugin modules cannot cross-import each other's files (except shared `registry.ts`).
 * 5. `apps/web/src/kernel` -> zero imports from retired legacy glue or `apps/server`.
 * 6. `packages/kits/*` -> pure UI primitives; ZERO imports from `@learning-kernel/*`, `cognitive-core`, `ownclass-plugins`, or `apps/*`.
 * 7. `packages/workspace-shell/src/core` -> Plane 3 Layer 0; ZERO imports from `react`, `react-dom`, `kernel-runtime`, `cognitive-core`, `ownclass-plugins`, or `apps/*`.
 * 8. `extensions/*` -> ZERO horizontal cross-imports between sibling extension directories.
 * 9. `packages/cognitive-core/src` -> ZERO imports from `@learning-kernel/runtime` internals or `apps/*` (must traverse Guard via bridge).
 */
import fs from 'node:fs';
import path from 'node:path';

function resolveRoot() {
  const idx = process.argv.indexOf('--root');
  if (idx >= 0 && process.argv[idx + 1]) {
    return path.resolve(process.argv[idx + 1]);
  }
  return process.cwd();
}

const ROOT = resolveRoot();
const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function extractSpecifiers(code) {
  const specs = [];
  for (const m of code.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2];
    if (spec) specs.push(spec);
  }
  return specs;
}

const violations = [];

function checkDir(relDir, ruleFn) {
  const absDir = path.join(ROOT, relDir);
  for (const file of walkFiles(absDir)) {
    const relFile = path.relative(ROOT, file).replace(/\\/g, '/');
    const code = fs.readFileSync(file, 'utf8');
    for (const spec of extractSpecifiers(code)) {
      const err = ruleFn(relFile, spec, file);
      if (err) violations.push(`${relFile} -> "${spec}": ${err}`);
    }
  }
}

// Rule 1: kernel-core purity
checkDir('packages/kernel-core/src', (_file, spec) => {
  if (/^(@learning-kernel\/runtime|@ownclass\/|@tutor\/)/.test(spec) || spec.includes('apps/')) {
    return 'kernel-core must not depend on runtime, plugins, web-sdk, @tutor/*, or apps/*';
  }
  return null;
});

// Rule 2: kernel-runtime neutrality
checkDir('packages/kernel-runtime/src', (_file, spec) => {
  if (/^(@ownclass\/|@tutor\/)/.test(spec) || spec.includes('apps/')) {
    return 'kernel-runtime must stay domain-neutral (no @ownclass/*, @tutor/*, or apps/*)';
  }
  return null;
});

// Rule 3: web-sdk isolation
checkDir('packages/ownclass-web-sdk/src', (_file, spec) => {
  if (/^(@learning-kernel\/runtime|@ownclass\/plugins)/.test(spec) || spec.includes('apps/')) {
    return 'ownclass-web-sdk must not import server runtime, server plugins, or apps/*';
  }
  return null;
});

// Rule 4: plugin sibling isolation inside ownclass-plugins
for (const bucket of ['drivers', 'evaluators', 'compilers', 'presets']) {
  checkDir(`packages/ownclass-plugins/src/${bucket}`, (relFile, spec) => {
    const base = path.basename(relFile);
    if (
      base !== 'registry.ts' &&
      (spec.includes('../drivers/') ||
        spec.includes('../evaluators/') ||
        spec.includes('../compilers/') ||
        spec.includes('../presets/'))
    ) {
      return 'concrete plugins must not cross-import sibling plugin buckets directly';
    }
    if (spec.startsWith('./') && !spec.endsWith('registry.js') && !spec.endsWith('registry.ts')) {
      if (base !== 'index.ts' && base !== 'registry.ts') {
        return `sibling plugins in ${bucket}/ should not import each other directly (use kernel/registry SPI)`;
      }
    }
    return null;
  });
}

// Rule 5: v3 frontend kernel layer must not import retired legacy glue or server code
checkDir('apps/web/src/kernel', (_file, spec) => {
  if (
    spec.includes('features/attempt') ||
    spec.includes('features/answering') ||
    spec.includes('features/teacher-attempts')
  ) {
    return 'apps/web/src/kernel must not depend on retired legacy attempt/answering/teacher-attempts glue';
  }
  if (spec.includes('apps/server') || spec.startsWith('@learning-kernel/runtime')) {
    return 'frontend kernel layer must not import server runtime code';
  }
  return null;
});

// Rule 6: packages/kits/* pure UI primitive isolation (W-15 / VG-8)
checkDir('packages/kits', (_file, spec) => {
  if (
    /^(@learning-kernel\/|@ownclass\/cognitive-core|@ownclass\/plugins)/.test(spec) ||
    spec.includes('kernel-core') ||
    spec.includes('kernel-runtime') ||
    spec.includes('cognitive-core') ||
    spec.includes('apps/')
  ) {
    return 'packages/kits/* must stay pure UI primitives (forbidden dependency on kernel/cognitive/plugins/apps)';
  }
  return null;
});

// Rule 7: packages/workspace-shell/src/core Layer 0 isolation (W-1 / W-VG-6)
checkDir('packages/workspace-shell/src/core', (_file, spec) => {
  if (
    /^react($|\/|-dom)/.test(spec) ||
    /^(@learning-kernel\/runtime|@ownclass\/plugins|@ownclass\/cognitive-core)/.test(spec) ||
    spec.includes('apps/')
  ) {
    return 'packages/workspace-shell/src/core must not depend on React, kernel-runtime, cognitive-core, plugins, or apps/*';
  }
  return null;
});

// Rule 8: extensions/* zero horizontal cross-imports (W-15 / V-18 / VG-8)
checkDir('extensions', (relFile, spec, absFile) => {
  const parts = relFile.split('/');
  const ownExt = parts[1];
  if (!ownExt) return null;
  if (spec.startsWith('.')) {
    const resolved = path.relative(ROOT, path.resolve(path.dirname(absFile), spec)).replace(/\\/g, '/');
    const targetParts = resolved.split('/');
    if (targetParts[0] === 'extensions' && targetParts[1] && targetParts[1] !== ownExt) {
      return `extension "${ownExt}" must not cross-import sibling extension "${targetParts[1]}"`;
    }
  }
  if (spec.includes('extensions/')) {
    const match = spec.match(/extensions\/([^/]+)/);
    if (match && match[1] && match[1] !== ownExt) {
      return `extension "${ownExt}" must not cross-import sibling extension "${match[1]}"`;
    }
  }
  return null;
});

// Rule 9: packages/cognitive-core/src cannot bypass Guard via kernel-runtime internals (VG-8)
checkDir('packages/cognitive-core/src', (_file, spec) => {
  if (spec.startsWith('@learning-kernel/runtime') || spec.includes('kernel-runtime') || spec.includes('apps/')) {
    return 'packages/cognitive-core must interact with Plane 1 through Guard/AgentKernelBridge, never kernel-runtime internals';
  }
  return null;
});

if (violations.length > 0) {
  console.error(`DEPS GATE FAILED (${violations.length} violation(s)):`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log('DEPS GATE PASSED (3-kernel unidirectional layering, kits purity, and zero extension cross-imports verified).');
