#!/usr/bin/env node
/**
 * 统一生产静态服务与浏览器手写套件运行器 (`scripts/run-browser-suite.mjs`)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (Number(process.versions.node.split('.')[0]) < 22 || typeof fs.globSync !== 'function') {
  throw new Error(`[browser-suite] Requires Node.js >= 22 (repo engine: 24.x), running ${process.version} at ${process.execPath}`);
}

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
  const pwCacheDir = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(pwCacheDir)) {
    const cachedFullChromiums = fs
      .globSync('chromium-*/chrome-linux64/chrome', { cwd: pwCacheDir })
      .map((rel) => path.join(pwCacheDir, rel))
      .filter(isExecutableFile)
      .sort()
      .reverse();
    if (cachedFullChromiums.length > 0) {
      return cachedFullChromiums[0];
    }
  }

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
    'tests/e2e/browser-responsive-visual-regression.test.mjs',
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
