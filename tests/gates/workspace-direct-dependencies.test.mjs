import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const readJson = path => JSON.parse(read(path));
const { packages } = readJson('package-lock.json');

const COMMENT_OR_STR_RE =
  /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g;
const SIDE_EFFECT_IMPORT_RE = /(?:^|[;\s])import\s*['"]([^'"]+)['"]/g;
const STATIC_IMPORT_RE =
  /(?:^|[;\s])import\s+((?:type\s+)?(?:\*\s+as\s+[\w$]+|[\w$]+(?:\s*,\s*(?:\*\s+as\s+[\w$]+|\{[\s\S]*?\}))?|\{[\s\S]*?\}))\s+from\s*['"]([^'"]+)['"]/g;

function stripCommentsPreserveLines(code) {
  return code.replace(COMMENT_OR_STR_RE, (m, str) =>
    str !== undefined ? str : m.replace(/[^\n]/g, ' '),
  );
}

function isAllBracedItemsTyped(clause) {
  if (!clause.startsWith('{') || !clause.endsWith('}')) return false;
  const parts = clause
    .slice(1, -1)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every(p => /^type\s+(?!as(?:\s|$))\S+/.test(p));
}

function isPureTypeClause(rawClause) {
  const clause = rawClause.trim();
  if (/^type\s+[*{\w$]/.test(clause) && !/^type\s*,/.test(clause)) return true;
  return isAllBracedItemsTyped(clause);
}

export function findRuntimeImportLine(code, pkgName) {
  const clean = stripCommentsPreserveLines(code);
  const lineAtOffset = offset => {
    let line = 1;
    for (let i = 0; i < offset && i < clean.length; i += 1) {
      if (clean.charCodeAt(i) === 10) line += 1;
    }
    return line;
  };

  for (const m of clean.matchAll(STATIC_IMPORT_RE)) {
    if (m[2] !== pkgName || isPureTypeClause(m[1])) continue;
    const kwIdx = m[0].indexOf('import');
    return lineAtOffset((m.index ?? 0) + Math.max(0, kwIdx));
  }
  for (const m of clean.matchAll(SIDE_EFFECT_IMPORT_RE)) {
    if (m[1] !== pkgName) continue;
    const kwIdx = m[0].indexOf('import');
    return lineAtOffset((m.index ?? 0) + Math.max(0, kwIdx));
  }
  return -1;
}

const imports = [
  {
    workspace: 'apps/server',
    sources: ['src/host-backup-service.ts', 'src/host-memo-store.ts'],
    provider: 'packages/better-sqlite3',
    localFile: true,
  },
  {
    workspace: 'packages/ownclass-plugins',
    sources: ['src/lifecycle/restartable-kernel.ts'],
    provider: 'packages/better-sqlite3',
    localFile: true,
  },
  {
    workspace: 'apps/web',
    sources: ['src/kernel/KernelRunPage.tsx', 'src/kernel/KernelAttemptWorkspace.tsx'],
    provider: 'packages/kernel-core',
    localFile: false,
  },
];

for (const { workspace, sources, provider, localFile } of imports) {
  const { name, version } = readJson(provider + '/package.json');
  test(workspace + ' declares and locks its direct runtime import of ' + name, t => {
    for (const source of sources) {
      const path = workspace + '/' + source;
      const lineNo = findRuntimeImportLine(read(path), name);
      assert.ok(lineNo >= 1, path + ' must contain the runtime import');
      t.diagnostic(path + ':' + lineNo + ' imports ' + name);
    }

    const expected = localFile ? 'file:' + posix.relative(workspace, provider) : version;
    assert.equal(readJson(workspace + '/package.json').dependencies?.[name], expected);
    assert.equal(packages[workspace].dependencies?.[name], expected);
    assert.equal(packages[provider].version, version);
    assert.deepEqual(packages['node_modules/' + name], { resolved: provider, link: true });
  });
}

test('findRuntimeImportLine accepts multi-line mixed value+type imports and rejects type-only imports', () => {
  assert.equal(
    findRuntimeImportLine(
      "/* comment */\nimport {\n  KERNEL_ID_PATTERN,\n  type NodeId,\n  type RunId,\n} from '@learning-kernel/core';\n",
      '@learning-kernel/core',
    ),
    2,
  );
  assert.equal(
    findRuntimeImportLine(
      "import type {\n  NodeId,\n  RunId,\n} from '@learning-kernel/core';\n",
      '@learning-kernel/core',
    ),
    -1,
  );
  assert.equal(
    findRuntimeImportLine(
      "import {\n  type NodeId,\n  type RunId as R,\n} from '@learning-kernel/core';\n",
      '@learning-kernel/core',
    ),
    -1,
  );
});
