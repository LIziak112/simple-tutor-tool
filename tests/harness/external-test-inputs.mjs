import path from 'node:path';

/**
 * External non-module test inputs (Markdown corpus, DSL spec docs, SQL schemas, migration scripts,
 * shared harness, and static web shell assets) loaded via `fs` or child processes rather than JS module imports.
 *
 * Kept strictly aligned across root Vitest suites (`packages`, `server-e2e`), `apps/web`, and `run-verify-pipeline.mjs`.
 */
export const ROOT_EXTERNAL_RERUN_GLOBS = [
  'samples/**',
  'dsl-kit/**',
  'docs/dsl/**',
  'packages/*/src/**/*.sql',
  'scripts/migrate-*.mjs',
  'tests/harness/**',
];

export const WEB_EXTERNAL_RERUN_GLOBS = [
  '../../samples/**',
  '../../packages/*/src/**/*.sql',
  '../../scripts/migrate-*.mjs',
  '../../tests/harness/**',
  'index.html',
  'public/**',
  'src/styles/**',
];

const DEFAULT_VITEST_RERUN_TRIGGERS = ['**/package.json', '**/{vitest,vite}.config.*'];

/**
 * Builds `forceRerunTriggers` preserving Vitest defaults, raw relative globs (for Chokidar watch),
 * and resolved POSIX absolute globs (for `picomatch` against `GitVCSProvider` absolute paths in `--changed`).
 *
 * @param {string} baseDir
 * @param {readonly string[]} globs
 * @param {readonly string[]} [defaultTriggers]
 * @returns {string[]}
 */
export function resolveForceRerunTriggers(
  baseDir,
  globs,
  defaultTriggers = DEFAULT_VITEST_RERUN_TRIGGERS,
) {
  const resolvedAbsGlobs = globs.map((pattern) => path.resolve(baseDir, pattern).replaceAll('\\', '/'));
  return [...new Set([...defaultTriggers, ...globs, ...resolvedAbsGlobs])];
}
