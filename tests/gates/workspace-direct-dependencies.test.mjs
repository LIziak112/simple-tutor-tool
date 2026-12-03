import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const readJson = path => JSON.parse(read(path));
const { packages } = readJson('package-lock.json');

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
      const line = read(path).split('\n').findIndex(line =>
        /^import\s+(?!type\s)/.test(line) &&
        (line.includes(" from '" + name + "'") || line.includes(' from "' + name + '"'))
      );
      assert.ok(line >= 0, path + ' must contain the runtime import');
      t.diagnostic(path + ':' + (line + 1) + ' imports ' + name);
    }

    const expected = localFile ? 'file:' + posix.relative(workspace, provider) : version;
    assert.equal(readJson(workspace + '/package.json').dependencies?.[name], expected);
    assert.equal(packages[workspace].dependencies?.[name], expected);
    assert.equal(packages[provider].version, version);
    assert.deepEqual(packages['node_modules/' + name], { resolved: provider, link: true });
  });
}
