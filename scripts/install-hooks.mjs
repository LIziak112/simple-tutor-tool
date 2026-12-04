#!/usr/bin/env node
/**
 * Configure local Git hooks path (`.githooks`) and prewarm the native `oc-guard` binary cache.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const HOOK_FILE = path.join(REPO_ROOT, '.githooks', 'pre-commit');

if (fs.existsSync(HOOK_FILE)) {
  fs.chmodSync(HOOK_FILE, 0o755);
}

execFileSync('git', ['config', 'core.hooksPath', '.githooks'], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
});
console.log('[hooks:install] Configured git core.hooksPath = .githooks');

execFileSync(process.execPath, [path.join(SCRIPT_DIR, 'run-fast-guard.mjs'), '--prewarm-only'], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
});
