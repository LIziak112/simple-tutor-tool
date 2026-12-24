import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// 每个目录只给一个业务文件。门户本身和 clients 要能分别移空。
export const requiredSources = {
  'packages/ownclass-l0': 'registry.js',
  'packages/ownclass-l1': 'assets.mjs',
  'packages/ownclass-l2': 'kernel.mjs',
  'packages/ownclass-l3': 'flow.mjs',
  'packages/ownclass-l4': 'projections.mjs',
  'packages/authority-store/v22': 'storage.mjs',
  'packages/workspace-shell/src': 'core/index.ts',
  'packages/kits/ink-kit/src': 'index.ts',
  'apps/server/v22': 'server.mjs',
  'apps/web/src/portals': 'PortalHost.tsx',
  'apps/web/src/portals/clients': 'v22-client-services.ts',
  'apps/web/src/kernel': 'KernelAttemptWorkspace.tsx',
  'apps/web/src/features/ink': 'PaperEditor.tsx',
  'apps/web/src/v22': 'v22-portal-client.ts',
};

export const entryFiles = ['apps/web/src/App.tsx', 'apps/web/src/main.tsx'];
export const sourceFiles = [
  ...entryFiles,
  ...Object.entries(requiredSources).map(([dir, name]) => `${dir}/${name}`),
].sort();

export function writeSource(root, file, text = 'export const version = 22;\n') {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export function createV22Project(root) {
  for (const file of sourceFiles) writeSource(root, file);
}
