#!/usr/bin/env node
/**
 * OwnClass v3 Zero-Dependency Concurrent Typecheck Runner (`scripts/fast-typecheck.mjs`)
 *
 * - Skips all 16 `npm run` wrapper processes and invokes `tsc` (or `tsgo`) directly.
 * - Uses Longest-Processing-Time-First (LPT) scheduling so `apps/web` starts immediately at T=0.
 * - Preserves `--max-old-space-size=4096` for `apps/web` targets under `tsc`.
 * - Auto-discovers `@typescript/native-preview-*` native binary, `node_modules/.bin/tsgo`, or `TSGO_BIN`.
 * - Reports exact `[target-id] (tsconfig)` diagnostics and exits non-zero on any error.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TYPECHECK_TARGETS = [
  // LPT order: heaviest targets first to eliminate tail stragglers on multi-core workers
  { id: 'web:app', tsconfig: 'apps/web/tsconfig.app.json', maxOldSpaceMb: 4096 },
  { id: 'web:feature-tests', tsconfig: 'apps/web/tsconfig.feature-tests.json', maxOldSpaceMb: 4096 },
  { id: 'server', tsconfig: 'apps/server/tsconfig.json' },
  { id: 'contract', tsconfig: 'packages/contract/tsconfig.json' },
  { id: 'web:kernel', tsconfig: 'apps/web/tsconfig.kernel.json' },
  { id: 'md-dsl', tsconfig: 'packages/md-dsl/tsconfig.json' },
  { id: 'ownclass-plugins', tsconfig: 'packages/ownclass-plugins/tsconfig.json' },
  { id: 'workspace-shell', tsconfig: 'packages/workspace-shell/tsconfig.json' },
  { id: 'ownclass-web-sdk', tsconfig: 'packages/ownclass-web-sdk/tsconfig.json' },
  { id: 'grading', tsconfig: 'packages/grading/tsconfig.json' },
  { id: 'cognitive-core', tsconfig: 'packages/cognitive-core/tsconfig.json' },
  { id: 'annotation-store', tsconfig: 'packages/annotation-store/tsconfig.json' },
  { id: 'kernel-runtime', tsconfig: 'packages/kernel-runtime/tsconfig.json' },
  { id: 'authority-store', tsconfig: 'packages/authority-store/tsconfig.json' },
  { id: 'ext:scratchpad', tsconfig: 'extensions/scratchpad/tsconfig.json' },
  { id: 'ext:handwriting', tsconfig: 'extensions/handwriting/tsconfig.json' },
  { id: 'ext:annotation', tsconfig: 'extensions/annotation/tsconfig.json' },
  { id: 'kernel-core', tsconfig: 'packages/kernel-core/tsconfig.typecheck.json' },
  { id: 'ink-kit', tsconfig: 'packages/kits/ink-kit/tsconfig.json' },
  { id: 'authoring-studio', tsconfig: 'apps/authoring-studio/tsconfig.json' },
];

export function resolveTsgoBinary(cwd, explicitBin = '') {
  if (explicitBin) return explicitBin;
  if (process.env.TSGO_BIN) return process.env.TSGO_BIN;

  const exeName = process.platform === 'win32' ? 'tsgo.exe' : 'tsgo';
  const exactPkgBin = path.join(
    cwd,
    'node_modules',
    '@typescript',
    `native-preview-${process.platform}-${process.arch}`,
    'lib',
    exeName,
  );
  if (fs.existsSync(exactPkgBin)) return exactPkgBin;

  const tsScopeDir = path.join(cwd, 'node_modules', '@typescript');
  if (fs.existsSync(tsScopeDir)) {
    for (const entry of fs.readdirSync(tsScopeDir)) {
      if (!entry.startsWith('native-preview-')) continue;
      const candidate = path.join(tsScopeDir, entry, 'lib', exeName);
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  const dotBin = path.join(cwd, 'node_modules', '.bin', process.platform === 'win32' ? 'tsgo.cmd' : 'tsgo');
  if (fs.existsSync(dotBin)) return dotBin;

  return 'tsgo';
}

export function parseArgs(argv) {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const opts = {
    cwd: process.cwd(),
    compiler: 'tsc',
    tsgoBin: process.env.TSGO_BIN || '',
    concurrency: cpus,
    incremental: true,
    timeoutMs: 240_000,
    quiet: false,
  };
  for (const arg of argv) {
    if (arg.startsWith('--cwd=')) opts.cwd = path.resolve(arg.slice(6));
    else if (arg.startsWith('--compiler=')) opts.compiler = arg.slice(11);
    else if (arg.startsWith('--tsgo-bin=')) opts.tsgoBin = arg.slice(11);
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Math.max(1, Number(arg.slice(14)) || 1);
    else if (arg.startsWith('--timeout-ms=')) opts.timeoutMs = Math.max(5000, Number(arg.slice(13)) || 240_000);
    else if (arg === '--no-incremental') opts.incremental = false;
    else if (arg === '--quiet') opts.quiet = true;
  }
  return opts;
}

function runSingleTarget(target, opts, compilerCmd) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let cmd;
    let args;
    if (opts.compiler === 'tsgo') {
      cmd = compilerCmd;
      args = ['--noEmit', '--pretty', 'false', '-p', target.tsconfig];
      if (!opts.incremental) args.push('--incremental', 'false');
    } else {
      cmd = process.execPath;
      args = [];
      if (target.maxOldSpaceMb) {
        args.push(`--max-old-space-size=${target.maxOldSpaceMb}`);
      }
      args.push(compilerCmd, '--noEmit', '--pretty', 'false', '-p', target.tsconfig);
      if (!opts.incremental) args.push('--incremental', 'false');
    }

    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
      shell: process.platform === 'win32' && cmd.endsWith('.cmd'),
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        ...target,
        ok: false,
        code: -1,
        ms: Math.round(performance.now() - t0),
        output: err.message,
      });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const text = `${stdout}${stderr}`.trim();
      resolve({
        ...target,
        ok: !timedOut && code === 0,
        code: timedOut ? 124 : (code ?? 1),
        signal: signal || null,
        ms: Math.round(performance.now() - t0),
        output: timedOut ? `TIMEOUT after ${opts.timeoutMs}ms\n${text}`.trim() : text,
      });
    });
  });
}

export async function runFastTypecheck(customOpts = {}) {
  const opts = { ...parseArgs([]), ...customOpts };
  let compilerCmd;
  if (opts.compiler === 'tsgo') {
    compilerCmd = resolveTsgoBinary(opts.cwd, opts.tsgoBin);
  } else {
    compilerCmd = path.join(opts.cwd, 'node_modules/typescript/bin/tsc');
    if (!fs.existsSync(compilerCmd)) {
      throw new Error(`Cannot find TypeScript compiler at ${compilerCmd}`);
    }
  }

  const wallStart = performance.now();
  const queue = [...TYPECHECK_TARGETS];
  const results = [];

  async function worker() {
    while (queue.length > 0) {
      const next = queue.shift();
      if (!next) break;
      results.push(await runSingleTarget(next, opts, compilerCmd));
    }
  }

  const workerCount = Math.min(opts.concurrency, TYPECHECK_TARGETS.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const wallMs = Math.round(performance.now() - wallStart);
  const failures = results.filter((r) => !r.ok);

  if (!opts.quiet) {
    for (const f of failures) {
      console.error(`\n✖ [${f.id}] (${f.tsconfig}) failed in ${f.ms}ms (exit ${f.code}):\n${f.output}`);
    }
    if (failures.length === 0) {
      console.log(
        `✔ Typechecked ${results.length} tsconfigs via ${opts.compiler} (concurrency=${workerCount}) in ${wallMs}ms`,
      );
    } else {
      console.error(
        `\n✖ Typecheck failed: ${failures.length}/${results.length} target(s) had errors (${wallMs}ms)`,
      );
    }
  }

  return { ok: failures.length === 0, wallMs, workerCount, results, failures };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const summary = await runFastTypecheck(opts);
  process.exit(summary.ok ? 0 : 1);
}
