import path from 'node:path';

/**
 * 为 Vitest 提供带精确 `^...$` 锚点的工作区源码别名：
 * 直接映射到各工作区包的 TypeScript 源码入口，确保跨包源码改动可被 `vitest --changed` 与
 * `vitest related` 追踪，同时排除 `better-sqlite3` 及全部服务端与第二平面持久化包。
 */
export const SHARED_AND_PKG_ENTRIES = Object.freeze([
  ['^@tutor/contract$', 'packages/contract/src/index.ts'],
  ['^@tutor/grading$', 'packages/grading/src/index.ts'],
  ['^@tutor/md-dsl$', 'packages/md-dsl/src/index.ts'],
]);

// 子路径 `/core` 置于 `@ownclass/workspace-shell` 之前，配合 `^...$` 锚点做双重防前缀误匹配保护
export const WEB_EXTRA_ENTRIES = Object.freeze([
  ['^@learning-kernel/core$', 'packages/kernel-core/src/index.ts'],
  ['^@ownclass/web-sdk$', 'packages/ownclass-web-sdk/src/index.ts'],
  ['^@ownclass/workspace-shell/core$', 'packages/workspace-shell/src/core/index.ts'],
  ['^@ownclass/workspace-shell$', 'packages/workspace-shell/src/index.ts'],
  ['^@ownclass/ink-kit$', 'packages/kits/ink-kit/src/index.ts'],
  ['^@ownclass/ext-handwriting$', 'extensions/handwriting/src/index.ts'],
  ['^@ownclass/ext-annotation$', 'extensions/annotation/src/index.ts'],
  ['^@ownclass/ext-scratchpad$', 'extensions/scratchpad/src/index.ts'],
]);

/**
 * @param {string} repoRoot
 * @param {{ includeWebPackages?: boolean }} [options]
 * @returns {Array<{ find: RegExp; replacement: string }>}
 */
export function resolveWorkspaceVitestAliases(repoRoot, { includeWebPackages = false } = {}) {
  const entries = includeWebPackages
    ? [...SHARED_AND_PKG_ENTRIES, ...WEB_EXTRA_ENTRIES]
    : [...SHARED_AND_PKG_ENTRIES];
  return entries.map(([pattern, relTarget]) => ({
    find: new RegExp(pattern),
    replacement: path.resolve(repoRoot, relTarget).replaceAll('\\', '/'),
  }));
}
