#!/usr/bin/env node
/**
 * 隔离热工作树准备与安全卸载工具 (`scripts/prepare-worktree.mjs`)
 *
 * 1. 基于 `<gitCommonDir>/oc-worktree-op.lock` 串行化 `git worktree` 增删，死 PID 或超时锁通过同目录原子重命名回收。
 * 2. 重写工作区包与 `node_modules/.bin` 内部软链至目标工作树，第三方依赖取 `fs.realpathSync` 防止二跳断链。
 * 3. 预拷热编译 `dist/`、`dist/.tsbuildinfo/` 与前端 `apps/web/dist/`，当 `--base` 与源仓 `HEAD` 分叉时清理源码有差异包的残留 `dist/`。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_TARGETS } from './fast-build.mjs';

if (Number(process.versions.node.split('.')[0]) < 22 || typeof fs.globSync !== 'function') {
  throw new Error(`[worktree:prepare] Requires Node.js >= 22 (repo engine: 24.x), running ${process.version} at ${process.execPath}`);
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SOURCE_ROOT = path.resolve(SCRIPT_DIR, '..');
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const DEFAULT_LOCK_STALE_MS = 60_000;

function sleepMs(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'EPERM');
  }
}

export function resolveWorktreeLockPath(sourceRoot) {
  try {
    const rawCommonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: sourceRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!rawCommonDir) return null;
    const commonGitDir = fs.realpathSync(path.resolve(sourceRoot, rawCommonDir));
    return path.join(commonGitDir, 'oc-worktree-op.lock');
  } catch {
    return null;
  }
}

function isLockStale(lockDir, staleMs) {
  let stat;
  try {
    stat = fs.statSync(lockDir);
  } catch {
    return false;
  }
  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs > staleMs) return true;
  const ownerFile = path.join(lockDir, 'owner.json');
  try {
    const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
    if (Number.isInteger(owner?.pid) && !isPidAlive(owner.pid)) return true;
  } catch {
    // 锁目录刚创建瞬间 owner.json 可能尚未写完，留出短暂窗口
    if (ageMs > 2_000) return true;
  }
  return false;
}

export function withWorktreeOpLock(sourceRoot, fn, { timeoutMs = DEFAULT_LOCK_TIMEOUT_MS, staleMs = DEFAULT_LOCK_STALE_MS } = {}) {
  const lockDir = resolveWorktreeLockPath(sourceRoot);
  if (!lockDir) return fn();

  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  let acquired = false;

  while (Date.now() <= deadline) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
      const tmpOwner = path.join(lockDir, `owner.tmp.${process.pid}`);
      fs.writeFileSync(tmpOwner, JSON.stringify({ pid: process.pid, createdAtMs: Date.now() }), 'utf8');
      fs.renameSync(tmpOwner, path.join(lockDir, 'owner.json'));
      break;
    } catch (err) {
      if (!err || typeof err !== 'object' || !('code' in err) || err.code !== 'EEXIST') throw err;
      if (isLockStale(lockDir, staleMs)) {
        const trashDir = `${lockDir}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        try {
          fs.renameSync(lockDir, trashDir);
          fs.rmSync(trashDir, { recursive: true, force: true });
          continue;
        } catch {
          // 其他并发进程已完成回收或释放
        }
      }
      attempt += 1;
      sleepMs(Math.min(50, 5 + attempt * 5));
    }
  }

  if (!acquired) {
    throw new Error(`[worktree:prepare] Timed out after ${timeoutMs}ms waiting for ${lockDir}`);
  }

  try {
    return fn();
  } finally {
    const releaseDir = `${lockDir}.rel-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.renameSync(lockDir, releaseDir);
      fs.rmSync(releaseDir, { recursive: true, force: true });
    } catch {
      // 超时被外部接管时忽略
    }
  }
}

export function parseWorktreeArgs(argv) {
  const opts = {
    sourceRoot: DEFAULT_SOURCE_ROOT,
    targetPath: '',
    branch: '',
    baseRef: 'HEAD',
    seedOnly: false,
    cleanup: false,
    includeWebDist: true,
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
    else if (arg === '--no-web-dist') opts.includeWebDist = false;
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
  for (const pat of ['packages/*', 'packages/kits/*', 'apps/*']) {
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

function resolveExternalRealTarget(absEntryPath) {
  try {
    return fs.realpathSync(absEntryPath);
  } catch {
    return absEntryPath;
  }
}

function forceSymlink(targetAbs, linkAbs, isDirHint = false) {
  try {
    const stat = fs.lstatSync(linkAbs);
    if (stat.isSymbolicLink() || stat.isFile() || stat.isDirectory()) {
      fs.rmSync(linkAbs, { recursive: true, force: true });
    }
  } catch {
    // 目标软链尚不存在
  }
  const type = process.platform === 'win32' && isDirHint ? 'junction' : undefined;
  fs.symlinkSync(targetAbs, linkAbs, type);
}

function ensureRealDirectory(dirAbs) {
  try {
    const stat = fs.lstatSync(dirAbs);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      fs.rmSync(dirAbs, { recursive: true, force: true });
    }
  } catch {
    // 目录尚不存在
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

      if (entry.name === '.bin') {
        ensureRealDirectory(dstEntry);
        for (const binName of fs.readdirSync(srcEntry)) {
          const srcBin = path.join(srcEntry, binName);
          const dstBin = path.join(dstEntry, binName);
          const wsRel = resolveWorkspaceRelativeTarget(srcBin, sourceReal);
          if (wsRel !== null) {
            forceSymlink(path.join(targetRoot, wsRel), dstBin, false);
            rewrittenWorkspaceLinks += 1;
          } else {
            forceSymlink(resolveExternalRealTarget(srcBin), dstBin, false);
            externalSymlinks += 1;
          }
        }
        continue;
      }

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
              forceSymlink(path.join(targetRoot, item.wsRel), dstChild, true);
              rewrittenWorkspaceLinks += 1;
            } else {
              forceSymlink(resolveExternalRealTarget(item.srcChild), dstChild, true);
              externalSymlinks += 1;
            }
          }
          continue;
        }
      }

      const wsRel = resolveWorkspaceRelativeTarget(srcEntry, sourceReal);
      if (wsRel !== null) {
        forceSymlink(path.join(targetRoot, wsRel), dstEntry, true);
        rewrittenWorkspaceLinks += 1;
      } else {
        forceSymlink(resolveExternalRealTarget(srcEntry), dstEntry, entry.isDirectory());
        externalSymlinks += 1;
      }
    }
  }

  const rootDstNm = path.join(targetRoot, 'node_modules');
  ensureRealDirectory(rootDstNm);
  for (const pat of ['packages/*', 'packages/kits/*', 'apps/*']) {
    for (const hit of fs.globSync(pat, { cwd: targetRoot, exclude: (n) => n === 'node_modules' || n === 'dist' })) {
      const pkgJsonPath = path.join(targetRoot, hit, 'package.json');
      if (!fs.existsSync(pkgJsonPath)) continue;
      try {
        const pkgName = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')).name;
        if (typeof pkgName !== 'string' || !pkgName.trim()) continue;
        const linkPath = path.join(rootDstNm, ...pkgName.split('/'));
        if (!fs.existsSync(linkPath)) {
          ensureRealDirectory(path.dirname(linkPath));
          forceSymlink(path.join(targetRoot, hit), linkPath, true);
          rewrittenWorkspaceLinks += 1;
        }
      } catch {
        // ignore malformed package.json in temp fixtures
      }
    }
  }

  ensureRealDirectory(path.join(targetRoot, 'node_modules', '.cache', 'ownclass-test'));
  return { workspaceNodeModulesDirs: wsDirs.length, rewrittenWorkspaceLinks, externalSymlinks };
}

function tryRevParseCommit(cwd, rev) {
  try {
    return execFileSync('git', ['rev-parse', '--verify', `${rev}^{commit}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function purgeDivergedTargetCaches(sourceRoot, targetRoot, targets) {
  const sourceHead = tryRevParseCommit(sourceRoot, 'HEAD');
  const targetHead = tryRevParseCommit(targetRoot, 'HEAD');
  if (!sourceHead || !targetHead || sourceHead === targetHead) return 0;

  let diffFiles = [];
  try {
    diffFiles = execFileSync('git', ['diff', '--name-only', '-z', sourceHead, targetHead, '--'], {
      cwd: sourceRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\0')
      .map((s) => s.replace(/\\/g, '/').trim())
      .filter(Boolean);
  } catch {
    return 0;
  }
  if (diffFiles.length === 0) return 0;

  const rootConfigChanged = diffFiles.some((f) => f === 'package.json' || f === 'tsconfig.base.json');
  let purgedCount = 0;
  for (const target of targets) {
    const pkgDir = path.dirname(target.tsconfig).replace(/\\/g, '/');
    const touched = rootConfigChanged || diffFiles.some((f) => f === target.tsconfig || f.startsWith(`${pkgDir}/`));
    if (!touched) continue;
    fs.rmSync(path.join(targetRoot, target.outDir), { recursive: true, force: true });
    const safeId = target.id.replace(/[^A-Za-z0-9._-]/g, '-');
    for (const sub of [
      path.join(targetRoot, 'dist', '.tsbuildinfo', `${safeId}.tsbuildinfo`),
      path.join(targetRoot, 'dist', '.tsbuildinfo', `${safeId}.digest.json`),
      path.join(targetRoot, 'dist', '.tsbuildinfo', 'typecheck', `${safeId}.tsbuildinfo`),
      path.join(targetRoot, 'dist', '.tsbuildinfo', 'typecheck', `${safeId}.digest.json`),
    ]) {
      fs.rmSync(sub, { force: true });
    }
    purgedCount += 1;
  }
  return purgedCount;
}

export function seedWarmBuildArtifacts(sourceRoot, targetRoot, { includeWebDist = true, targets = BUILD_TARGETS } = {}) {
  let seededTargets = 0;
  for (const target of targets) {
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
    if (fs.existsSync(path.join(srcWebDist, 'index.html'))) {
      const dstWebDist = path.join(targetRoot, 'apps', 'web', 'dist');
      fs.mkdirSync(path.dirname(dstWebDist), { recursive: true });
      fs.cpSync(srcWebDist, dstWebDist, { recursive: true, force: true });
      seededWebDist = true;
    }
  }

  const purgedDivergedTargets = purgeDivergedTargetCaches(sourceRoot, targetRoot, targets);
  return { seededTargets, seededTsBuildInfo, seededWebDist, purgedDivergedTargets };
}

export function cleanupWorktree({ sourceRoot = DEFAULT_SOURCE_ROOT, targetPath, quiet = false } = {}) {
  const absTarget = path.resolve(targetPath);
  const absSource = path.resolve(sourceRoot);
  if (absTarget === absSource) {
    throw new Error(`[worktree:prepare] Refusing to remove primary repository root: ${absSource}`);
  }

  let prunedFallback = false;
  withWorktreeOpLock(absSource, () => {
    let removedCleanly = false;
    try {
      execFileSync('git', ['worktree', 'remove', '--force', absTarget], {
        cwd: absSource,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      removedCleanly = true;
    } catch {
      // 目标目录已被外部删除或非注册工作树时降级清理
    }
    if (fs.existsSync(absTarget)) {
      fs.rmSync(absTarget, { recursive: true, force: true });
    }
    if (!removedCleanly) {
      prunedFallback = true;
      try {
        execFileSync('git', ['worktree', 'prune'], { cwd: absSource, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        // 非 Git 仓库场景忽略
      }
    }
  });

  if (!quiet) {
    process.stdout.write(`✔ [worktree:prepare] Cleaned up worktree at ${absTarget}\n`);
  }
  return { cleaned: true, prunedFallback, targetPath: absTarget };
}

export function prepareWarmWorktree(customOpts = {}) {
  const opts = { ...parseWorktreeArgs(['--path', customOpts.targetPath || '.']), ...customOpts };
  const sourceRoot = path.resolve(opts.sourceRoot);
  const targetRoot = path.resolve(opts.targetPath);
  const targets = opts.targets ?? BUILD_TARGETS;
  if (sourceRoot === targetRoot) {
    throw new Error('[worktree:prepare] --path must differ from --source repository root');
  }
  const t0 = performance.now();

  if (opts.cleanup) {
    return cleanupWorktree({ sourceRoot, targetPath: targetRoot, quiet: opts.quiet });
  }

  if (!opts.seedOnly && !fs.existsSync(path.join(targetRoot, '.git'))) {
    withWorktreeOpLock(sourceRoot, () => {
      fs.mkdirSync(path.dirname(targetRoot), { recursive: true });
      const gitArgs = opts.branch
        ? ['worktree', 'add', '-B', opts.branch, targetRoot, opts.baseRef]
        : ['worktree', 'add', '--detach', targetRoot, opts.baseRef];
      try {
        execFileSync('git', gitArgs, { cwd: sourceRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        // 仅当先前 `/tmp` 临时工作树目录已蒸发导致登记残留时执行一次 prune 后重试
        execFileSync('git', ['worktree', 'prune'], { cwd: sourceRoot, stdio: ['ignore', 'pipe', 'pipe'] });
        execFileSync('git', gitArgs, { cwd: sourceRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      }
    });
  } else if (!fs.existsSync(path.join(targetRoot, 'package.json'))) {
    throw new Error(`[worktree:prepare] Target directory "${targetRoot}" does not contain a repository checkout`);
  }

  const linkStats = linkIsolatedNodeModules(sourceRoot, targetRoot);
  const seedStats = seedWarmBuildArtifacts(sourceRoot, targetRoot, {
    includeWebDist: opts.includeWebDist,
    targets,
  });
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
