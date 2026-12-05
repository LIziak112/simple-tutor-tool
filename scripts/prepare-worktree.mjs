#!/usr/bin/env node
/**
 * Warm-Seeded Isolated Git Worktree Lever (`scripts/prepare-worktree.mjs`)
 *
 * Eliminates the 1-3 minute cold-start tax on parallel subagent worktrees while preserving
 * 100% workspace package isolation:
 * 1. Creates (or seeds) a Git worktree without copying gigabytes of 3rd-party `node_modules`.
 * 2. Rewrites workspace symlinks (`@learning-kernel/*`, `@ownclass/*`, `@tutor/*`, `better-sqlite3`, `web`)
 *    inside `<worktree>/<ws>/node_modules` to point to `<worktree>/packages/...` (never leaking back to main repo).
 * 3. Gives `<worktree>/node_modules/.cache` an isolated directory so concurrent worktrees never race.
 * 4. Seeds `<worktree>` with warm `BUILD_TARGETS` `dist/` outputs and `dist/.tsbuildinfo/` digests.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_TARGETS } from './fast-build.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SOURCE_ROOT = path.resolve(SCRIPT_DIR, '..');

export function parseWorktreeArgs(argv) {
  const opts = {
    sourceRoot: DEFAULT_SOURCE_ROOT,
    targetPath: '',
    branch: '',
    baseRef: 'HEAD',
    seedOnly: false,
    cleanup: false,
    includeWebDist: false,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--path=')) opts.targetPath = path.resolve(arg.slice(7));
    else if (arg === '--path' && argv[i + 1]) opts.targetPath = path.resolve(argv[++i]);
    else if (arg.startsWith('--source=')) opts.sourceRoot = path.resolve(arg.slice(9));
    else if (arg === '--source' && argv[i + 1]) opts.sourceRoot = path.resolve(argv[++i]);
    else if (arg.startsWith('--branch=')) opts.branch = arg.slice(9).trim();
    else if (arg === '--branch' && argv[i + 1]) opts.branch = argv[++i].trim();
    else if (arg.startsWith('--base=')) opts.baseRef = arg.slice(7).trim() || 'HEAD';
    else if (arg === '--base' && argv[i + 1]) opts.baseRef = argv[++i].trim() || 'HEAD';
    else if (arg === '--seed-only') opts.seedOnly = true;
    else if (arg === '--cleanup') opts.cleanup = true;
    else if (arg === '--include-web-dist') opts.includeWebDist = true;
    else if (arg === '--quiet') opts.quiet = true;
    else throw new Error(`[worktree:prepare] Unknown argument "${arg}"`);
  }
  if (!opts.targetPath) {
    throw new Error('[worktree:prepare] Missing required --path <worktreeDir>');
  }
  return opts;
}

function discoverWorkspaceNodeModuleDirs(sourceRoot) {
  const relDirs = ['.'];
  for (const pat of ['packages/*', 'packages/kits/*', 'apps/*', 'extensions/*']) {
    for (const hit of fs.globSync(pat, { cwd: sourceRoot, exclude: (n) => n === 'node_modules' || n === 'dist' })) {
      const norm = hit.replace(/\\/g, '/');
      if (fs.existsSync(path.join(sourceRoot, norm, 'package.json'))) relDirs.push(norm);
    }
  }
  return [...new Set(relDirs)].filter((rel) => fs.existsSync(path.join(sourceRoot, rel, 'node_modules')));
}

function resolveWorkspaceRelativeTarget(absEntryPath, sourceReal) {
  let real;
  try {
    real = fs.realpathSync(absEntryPath);
  } catch {
    return null;
  }
  const rel = path.relative(sourceReal, real).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  if (rel === 'node_modules' || rel.startsWith('node_modules/') || rel.includes('/node_modules/')) return null;
  return rel;
}

function forceSymlink(targetAbs, linkAbs) {
  try {
    const stat = fs.lstatSync(linkAbs);
    if (stat.isSymbolicLink() || stat.isFile() || stat.isDirectory()) {
      fs.rmSync(linkAbs, { recursive: true, force: true });
    }
  } catch {
    // linkAbs does not exist yet
  }
  const type = process.platform === 'win32' ? 'junction' : undefined;
  fs.symlinkSync(targetAbs, linkAbs, type);
}

function ensureRealDirectory(dirAbs) {
  try {
    const stat = fs.lstatSync(dirAbs);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      fs.rmSync(dirAbs, { recursive: true, force: true });
    }
  } catch {
    // does not exist
  }
  fs.mkdirSync(dirAbs, { recursive: true });
}

export function linkIsolatedNodeModules(sourceRoot, targetRoot) {
  const sourceReal = fs.realpathSync(sourceRoot);
  const wsDirs = discoverWorkspaceNodeModuleDirs(sourceRoot);
  let rewrittenWorkspaceLinks = 0;
  let externalSymlinks = 0;

  for (const relWs of wsDirs) {
    const srcNm = path.join(sourceRoot, relWs, 'node_modules');
    const dstNm = path.join(targetRoot, relWs, 'node_modules');
    ensureRealDirectory(dstNm);

    for (const entry of fs.readdirSync(srcNm, { withFileTypes: true })) {
      if (entry.name === '.cache') continue;
      const srcEntry = path.join(srcNm, entry.name);
      const dstEntry = path.join(dstNm, entry.name);

      if (entry.name.startsWith('@') && entry.isDirectory()) {
        const scopeChildren = fs.readdirSync(srcEntry);
        const mappedChildren = scopeChildren.map((child) => ({
          child,
          srcChild: path.join(srcEntry, child),
          wsRel: resolveWorkspaceRelativeTarget(path.join(srcEntry, child), sourceReal),
        }));
        if (mappedChildren.some((c) => c.wsRel !== null)) {
          ensureRealDirectory(dstEntry);
          for (const item of mappedChildren) {
            const dstChild = path.join(dstEntry, item.child);
            if (item.wsRel !== null) {
              forceSymlink(path.join(targetRoot, item.wsRel), dstChild);
              rewrittenWorkspaceLinks += 1;
            } else {
              forceSymlink(item.srcChild, dstChild);
              externalSymlinks += 1;
            }
          }
          continue;
        }
      }

      const wsRel = resolveWorkspaceRelativeTarget(srcEntry, sourceReal);
      if (wsRel !== null) {
        forceSymlink(path.join(targetRoot, wsRel), dstEntry);
        rewrittenWorkspaceLinks += 1;
      } else {
        forceSymlink(srcEntry, dstEntry);
        externalSymlinks += 1;
      }
    }
  }

  ensureRealDirectory(path.join(targetRoot, 'node_modules', '.cache', 'ownclass-test'));
  return { workspaceNodeModulesDirs: wsDirs.length, rewrittenWorkspaceLinks, externalSymlinks };
}

export function seedWarmBuildArtifacts(sourceRoot, targetRoot, { includeWebDist = false } = {}) {
  let seededTargets = 0;
  for (const target of BUILD_TARGETS) {
    const srcOut = path.join(sourceRoot, target.outDir);
    if (!fs.existsSync(srcOut)) continue;
    const dstOut = path.join(targetRoot, target.outDir);
    fs.mkdirSync(path.dirname(dstOut), { recursive: true });
    fs.cpSync(srcOut, dstOut, { recursive: true, force: true });
    seededTargets += 1;
  }

  const srcCache = path.join(sourceRoot, 'dist', '.tsbuildinfo');
  let seededTsBuildInfo = false;
  if (fs.existsSync(srcCache)) {
    const dstCache = path.join(targetRoot, 'dist', '.tsbuildinfo');
    fs.mkdirSync(path.dirname(dstCache), { recursive: true });
    fs.cpSync(srcCache, dstCache, { recursive: true, force: true });
    seededTsBuildInfo = true;
  }

  let seededWebDist = false;
  if (includeWebDist) {
    const srcWebDist = path.join(sourceRoot, 'apps', 'web', 'dist');
    if (fs.existsSync(srcWebDist)) {
      const dstWebDist = path.join(targetRoot, 'apps', 'web', 'dist');
      fs.mkdirSync(path.dirname(dstWebDist), { recursive: true });
      fs.cpSync(srcWebDist, dstWebDist, { recursive: true, force: true });
      seededWebDist = true;
    }
  }

  return { seededTargets, seededTsBuildInfo, seededWebDist };
}

export function cleanupWorktree({ sourceRoot = DEFAULT_SOURCE_ROOT, targetPath, quiet = false } = {}) {
  const absTarget = path.resolve(targetPath);
  const absSource = path.resolve(sourceRoot);
  if (absTarget === absSource) {
    throw new Error(`[worktree:prepare] Refusing to remove primary repository root: ${absSource}`);
  }
  try {
    execFileSync('git', ['worktree', 'remove', '--force', absTarget], {
      cwd: absSource,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    // Fallback when targetPath was a standalone clone or partially removed worktree
  }
  if (fs.existsSync(absTarget)) {
    fs.rmSync(absTarget, { recursive: true, force: true });
  }
  try {
    execFileSync('git', ['worktree', 'prune'], { cwd: absSource, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    // ignore prune errors outside git repos
  }
  if (!quiet) {
    process.stdout.write(`✔ [worktree:prepare] Cleaned up worktree at ${absTarget}\n`);
  }
  return { cleaned: true, targetPath: absTarget };
}

export function prepareWarmWorktree(customOpts = {}) {
  const opts = { ...parseWorktreeArgs(['--path', customOpts.targetPath || '.']), ...customOpts };
  const sourceRoot = path.resolve(opts.sourceRoot);
  const targetRoot = path.resolve(opts.targetPath);
  if (sourceRoot === targetRoot) {
    throw new Error('[worktree:prepare] --path must differ from --source repository root');
  }
  const t0 = performance.now();

  if (opts.cleanup) {
    return cleanupWorktree({ sourceRoot, targetPath: targetRoot, quiet: opts.quiet });
  }

  if (!opts.seedOnly && !fs.existsSync(path.join(targetRoot, '.git'))) {
    fs.mkdirSync(path.dirname(targetRoot), { recursive: true });
    const gitArgs = opts.branch
      ? ['worktree', 'add', '-B', opts.branch, targetRoot, opts.baseRef]
      : ['worktree', 'add', '--detach', targetRoot, opts.baseRef];
    execFileSync('git', gitArgs, { cwd: sourceRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } else if (!fs.existsSync(path.join(targetRoot, 'package.json'))) {
    throw new Error(`[worktree:prepare] Target directory "${targetRoot}" does not contain a repository checkout`);
  }

  const linkStats = linkIsolatedNodeModules(sourceRoot, targetRoot);
  const seedStats = seedWarmBuildArtifacts(sourceRoot, targetRoot, { includeWebDist: opts.includeWebDist });
  const wallMs = Math.round(performance.now() - t0);

  if (!opts.quiet) {
    process.stdout.write(
      `✔ [worktree:prepare] Ready at ${targetRoot} in ${wallMs}ms ` +
        `(workspaceLinks=${linkStats.rewrittenWorkspaceLinks}, seededTargets=${seedStats.seededTargets}, tsbuildinfo=${seedStats.seededTsBuildInfo})\n`,
    );
  }
  return { ok: true, targetPath: targetRoot, wallMs, ...linkStats, ...seedStats };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    prepareWarmWorktree(parseWorktreeArgs(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
