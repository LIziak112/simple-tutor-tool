#!/usr/bin/env node
/**
 * Cross-shell / cross-platform zero-dependency unit test runner (`scripts/run-unit-nobuild.mjs`)
 *
 * 1. Fails fast with an explicit diagnostic if `PATH` accidentally resolved Node < 22,
 *    instead of Node 18's cryptic literal-glob `Could not find '.../packages/**\/tests/*.test.mjs'`.
 * 2. Expands globs deterministically in-process via `fs.globSync` (avoiding `/bin/sh` dash vs bash/zsh
 *    brace/glob differences) and invokes `process.execPath --test`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const major = Number(process.versions.node.split('.')[0]);
if (major < 22 || typeof fs.globSync !== 'function') {
  console.error(
    `[test:unit:nobuild] Requires Node.js >= 22 (repo engine: 24.x), but running ${process.version} at ${process.execPath}.\n` +
      `Ensure Node 24's bin directory is prepended to PATH before running npm scripts.`,
  );
  process.exit(1);
}

const args = process.argv.slice(2);
const cwdArg = args.find((a) => a.startsWith('--cwd='));
const cwd = cwdArg ? path.resolve(cwdArg.slice(6)) : process.cwd();
const includeAll = args.includes('--include-all');

const patterns = [
  'packages/**/tests/*.test.mjs',
  'specs/tests/*.test.mjs',
  'tests/auth/*.test.mjs',
  'tests/dst/*.test.mjs',
  'tests/recovery/*.test.mjs',
  'tests/redteam/*.test.mjs',
  'tests/shadow/*.test.mjs',
  'tests/tck/*.test.mjs',
  'tests/tck/block-host-surface.tck.mjs',
  'tests/gates/workspace-direct-dependencies.test.mjs',
  'examples/**/*.test.mjs',
];

if (includeAll) {
  patterns.push('tests/tck/*.tck.mjs', 'tests/gates/*.test.mjs');
}

const files = [
  ...new Set(
    patterns.flatMap((pat) =>
      fs.globSync(pat, {
        cwd,
        exclude: (name) => name === 'node_modules' || name === 'dist' || name === '.git',
      }),
    ),
  ),
].sort();

if (files.length === 0) {
  console.error(`[test:unit:nobuild] Matched 0 test files in ${cwd}`);
  process.exit(1);
}

process.stdout.write(`[test:unit:nobuild] Running ${files.length} test files...\n`);

const res = spawnSync(process.execPath, ['--test', ...files], {
  cwd,
  stdio: 'inherit',
  env: process.env,
});
process.exit(res.status ?? 1);
