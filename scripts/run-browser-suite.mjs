#!/usr/bin/env node
/**
 * Unified Browser & Production Web Serving Runner (`scripts/run-browser-suite.mjs`)
 *
 * 1. Auto-detects Chromium (`OWNCLASS_CHROMIUM` -> Python Playwright `executable_path` -> system Chromium/Chrome).
 * 2. Ensures `apps/server/dist/v3-app.js` and `apps/web/dist/index.html` are built if missing.
 * 3. Runs `production-web-serving.test.mjs` + `browser-ink-canvas.test.mjs` with a single Chromium launch.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

function isExecutableFile(candidate) {
  if (!candidate) return false;
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function probePlaywrightChromium() {
  const python = process.platform === 'win32' ? 'py.exe' : 'python3';
  const res = spawnSync(
    python,
    [
      '-c',
      'from playwright.sync_api import sync_playwright\n' +
        'with sync_playwright() as p:\n' +
        '    print(p.chromium.executable_path)\n',
    ],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
  );
  if (res.status !== 0 || !res.stdout) return null;
  const detected = res.stdout.trim().split(/\r?\n/).pop()?.trim() ?? '';
  return isExecutableFile(detected) ? detected : null;
}

function detectChromiumExecutable() {
  if (isExecutableFile(process.env.OWNCLASS_CHROMIUM)) {
    return process.env.OWNCLASS_CHROMIUM;
  }
  const pwChromium = probePlaywrightChromium();
  if (pwChromium) return pwChromium;

  for (const fallback of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (isExecutableFile(fallback)) return fallback;
  }
  throw new Error(
    'Unable to locate a Chromium executable. Set OWNCLASS_CHROMIUM or install Playwright Chromium.',
  );
}

function ensureBuildArtifacts() {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const serverEntry = path.join(REPO_ROOT, 'apps/server/dist/v3-app.js');
  const webEntry = path.join(REPO_ROOT, 'apps/web/dist/index.html');

  if (!fs.existsSync(serverEntry)) {
    console.log('[browser-suite] Missing apps/server/dist/v3-app.js; running npm run build...');
    const buildServer = spawnSync(npmCmd, ['run', 'build'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (buildServer.status !== 0) process.exit(buildServer.status ?? 1);
  }

  if (!fs.existsSync(webEntry)) {
    console.log('[browser-suite] Missing apps/web/dist/index.html; running npm run build --workspace web...');
    const buildWeb = spawnSync(npmCmd, ['run', 'build', '--workspace', 'web'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (buildWeb.status !== 0) process.exit(buildWeb.status ?? 1);
  }
}

const startedAt = performance.now();
const chromiumPath = detectChromiumExecutable();
console.log(`[browser-suite] Using Chromium: ${chromiumPath}`);
ensureBuildArtifacts();

const testRun = spawnSync(
  process.execPath,
  [
    '--test',
    'tests/e2e/production-web-serving.test.mjs',
    'tests/e2e/browser-ink-canvas.test.mjs',
  ],
  {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      OWNCLASS_CHROMIUM: chromiumPath,
    },
  },
);

const elapsedSec = ((performance.now() - startedAt) / 1000).toFixed(2);
console.log(`[browser-suite] Finished in ${elapsedSec}s (exit=${testRun.status ?? 1}).`);
process.exit(testRun.status ?? 1);
