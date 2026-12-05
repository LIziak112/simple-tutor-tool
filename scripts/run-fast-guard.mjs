#!/usr/bin/env node
/**
 * Smart Fast Architecture Guard Runner (`npm run gate:fast` / `.githooks/pre-commit`)
 *
 * 1. Hashes `tools/oc-guard/go.mod` + `tools/oc-guard/*.go`.
 * 2. When `go` is installed (and `OC_GUARD_NO_GO !== '1'`), compiles & caches `oc-guard-<hash>`
 *    inside an executable cache directory (avoiding `noexec` mounts like `/tmp`) in ~130ms once,
 *    then runs the native Go binary directly via `execFileSync` (~80ms full repo check).
 * 3. When `go` is absent (e.g. pure Node CI), seamlessly falls back in the same Node process
 *    to sequentially invoke the authoritative Node gate modules — never failing due to missing Go.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const GO_SRC_DIR = path.join(REPO_ROOT, 'tools', 'oc-guard');

function parseArgs(argv) {
  let root = process.cwd();
  let prewarmOnly = false;
  const forwardArgs = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--prewarm-only') {
      prewarmOnly = true;
    } else if (arg === '--root' && argv[i + 1]) {
      root = path.resolve(argv[i + 1]);
      forwardArgs.push('--root', root);
      i += 1;
    } else if (arg.startsWith('--root=')) {
      root = path.resolve(arg.slice(7));
      forwardArgs.push(`--root=${root}`);
    } else {
      forwardArgs.push(arg);
    }
  }
  return { root, prewarmOnly, forwardArgs };
}

function readNoexecMounts() {
  if (process.platform !== 'linux' || !fs.existsSync('/proc/mounts')) return [];
  const mounts = [];
  for (const line of fs.readFileSync('/proc/mounts', 'utf8').split('\n')) {
    const parts = line.split(' ');
    if (parts.length >= 4) {
      const mountPoint = parts[1];
      const opts = parts[3].split(',');
      if (opts.includes('noexec')) mounts.push(mountPoint);
    }
  }
  return mounts.sort((a, b) => b.length - a.length);
}

function isOnNoexecMount(targetDir, noexecMounts) {
  if (noexecMounts.length === 0) return false;
  const abs = path.resolve(targetDir);
  for (const mp of noexecMounts) {
    if (mp === '/') continue;
    if (abs === mp || abs.startsWith(`${mp}/`)) return true;
  }
  return false;
}

function selectExecutableCacheDir() {
  const noexecMounts = readNoexecMounts();
  const candidates = [
    process.env.OC_GUARD_CACHE_DIR,
    path.join(os.homedir(), '.cache', 'ownclass-oc-guard'),
    fs.existsSync(path.join(REPO_ROOT, 'node_modules'))
      ? path.join(REPO_ROOT, 'node_modules', '.cache', 'ownclass-oc-guard')
      : null,
    '/var/tmp/ownclass-oc-guard',
  ].filter(Boolean);

  for (const dir of candidates) {
    if (isOnNoexecMount(dir, noexecMounts)) continue;
    try {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function computeGoSourceHash() {
  if (!fs.existsSync(GO_SRC_DIR)) return null;
  const entries = fs
    .readdirSync(GO_SRC_DIR)
    .filter((f) => f === 'go.mod' || f.endsWith('.go'))
    .sort();
  if (entries.length === 0) return null;
  const h = crypto.createHash('sha256');
  h.update(`platform:${process.platform}:${process.arch}\n`);
  for (const name of entries) {
    h.update(`file:${name}\n`);
    h.update(fs.readFileSync(path.join(GO_SRC_DIR, name)));
    h.update('\n');
  }
  return h.digest('hex').slice(0, 16);
}

function hasGoToolchain() {
  if (process.env.OC_GUARD_NO_GO === '1') return false;
  try {
    execFileSync('go', ['version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function ensureCompiledGoBinary() {
  if (!hasGoToolchain()) return null;
  const hash = computeGoSourceHash();
  if (!hash) return null;
  const cacheDir = selectExecutableCacheDir();
  if (!cacheDir) return null;

  const ext = process.platform === 'win32' ? '.exe' : '';
  const binName = `oc-guard-${hash}${ext}`;
  const binPath = path.join(cacheDir, binName);
  if (fs.existsSync(binPath)) return binPath;

  const tmpPath = path.join(cacheDir, `${binName}.tmp.${process.pid}`);
  try {
    execFileSync('go', ['build', '-ldflags=-s -w', '-o', tmpPath, '.'], {
      cwd: GO_SRC_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    fs.chmodSync(tmpPath, 0o755);
    fs.renameSync(tmpPath, binPath);
    for (const old of fs.readdirSync(cacheDir)) {
      if (old.startsWith('oc-guard-') && old !== binName && !old.includes('.tmp.')) {
        try {
          fs.unlinkSync(path.join(cacheDir, old));
        } catch {
          // ignore concurrent cleanup
        }
      }
    }
    return binPath;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    const stderr = err && typeof err === 'object' && 'stderr' in err && err.stderr ? String(err.stderr).trim() : '';
    if (stderr.includes('tools/oc-guard') || stderr.includes('ownclass.local/oc-guard') || stderr.includes('syntax error')) {
      console.error(`[oc-guard] Go build failed for tools/oc-guard:\n${stderr}`);
      process.exit(1);
    }
    return null;
  }
}

async function runNodeGatesInProcess(targetRoot) {
  const origCwd = process.cwd();
  const origArgv = process.argv;
  const isFullRepo =
    fs.existsSync(path.join(targetRoot, 'package.json')) &&
    fs.existsSync(path.join(targetRoot, 'scripts', 'file-size-baseline.json'));
  const hasLockManifest = fs.existsSync(path.join(targetRoot, 'LOCKED_MANIFEST.sha256'));
  const hasGit = fs.existsSync(path.join(targetRoot, '.git'));
  try {
    process.chdir(targetRoot);
    const gates = [
      ...(hasLockManifest || isFullRepo ? [path.join(REPO_ROOT, 'scripts', 'check-locked-manifest.mjs')] : []),
      path.join(REPO_ROOT, 'scripts', 'check-purity.mjs'),
      path.join(REPO_ROOT, 'scripts', 'check-deps.mjs'),
      ...(isFullRepo && hasGit ? [path.join(REPO_ROOT, 'scripts', 'file-size-guard.mjs')] : []),
    ];
    for (const gatePath of gates) {
      if (!fs.existsSync(gatePath)) continue;
      process.argv = [process.execPath, gatePath, '--root', targetRoot];
      await import(pathToFileURL(gatePath).href);
      if (process.exitCode && process.exitCode !== 0) break;
    }
  } finally {
    process.chdir(origCwd);
    process.argv = origArgv;
  }
}

const { root, prewarmOnly, forwardArgs } = parseArgs(process.argv.slice(2));
const goBin = ensureCompiledGoBinary();

if (prewarmOnly) {
  if (goBin) {
    console.log(`[oc-guard] Native Go guard cached at ${goBin}`);
  } else {
    console.log('[oc-guard] Go toolchain not detected; pre-commit will use in-process Node gate fallback.');
  }
  process.exit(0);
}

if (goBin) {
  try {
    execFileSync(goBin, forwardArgs, { cwd: root, stdio: 'inherit', env: process.env });
    process.exit(0);
  } catch (err) {
    if (err && typeof err.status === 'number') {
      process.exit(err.status || 1);
    }
    // EACCES / ENOEXEC on exotic mounts -> fall back seamlessly to Node gates
  }
}

await runNodeGatesInProcess(root);
