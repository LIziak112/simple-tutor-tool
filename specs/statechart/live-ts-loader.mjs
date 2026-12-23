import crypto from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const REPO_ROOT_ABS = path.resolve(REPO_ROOT);
const WEB_SRC_ABS = path.join(REPO_ROOT_ABS, 'apps', 'web', 'src');
const HAS_NATIVE_TS = process.execArgv.includes('--experimental-transform-types');

const LIVE_TS_PACKAGES = new Map([
  ['@tutor/contract', 'packages/contract/src/index.ts'],
  ['@ownclass/authority-store', 'packages/authority-store/src/index.ts'],
  ['@ownclass/cognitive-core', 'packages/cognitive-core/src/index.ts'],
]);

const FALLBACK_DIST_PACKAGES = new Map([
  ['@tutor/grading', ['packages/grading', 'packages/grading/dist/index.js', 'packages/grading/src/index.ts']],
  ['@tutor/md-dsl', ['packages/md-dsl', 'packages/md-dsl/dist/index.js', 'packages/md-dsl/src/index.ts']],
  ['@learning-kernel/core', ['packages/kernel-core', 'packages/kernel-core/dist/index.js', 'packages/kernel-core/src/index.ts']],
  ['@learning-kernel/runtime', ['packages/kernel-runtime', 'packages/kernel-runtime/dist/index.js', 'packages/kernel-runtime/src/index.ts']],
  ['@ownclass/annotation-store', ['packages/annotation-store', 'packages/annotation-store/dist/index.js', 'packages/annotation-store/src/index.ts']],
  ['@ownclass/plugins', ['packages/ownclass-plugins', 'packages/ownclass-plugins/dist/index.js', 'packages/ownclass-plugins/src/index.ts']],
]);

let installed = false;
let cachedEsbuild = null;
let lastEnvOverlayRaw;
let lastCustomOverlays = null;
const activeOverlays = new Map();
let activeOverlayDigest = '';

function normalizeRelPosix(relPath) {
  return String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
}

function rebuildOverlays() {
  activeOverlays.clear();
  const rawEnv = process.env.STATECHART_OVERLAY_JSON;
  lastEnvOverlayRaw = rawEnv;
  if (rawEnv && rawEnv.trim().length > 0) {
    const parsed = JSON.parse(rawEnv);
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') activeOverlays.set(normalizeRelPosix(k), v);
    }
  }
  if (lastCustomOverlays && typeof lastCustomOverlays === 'object') {
    for (const [k, v] of Object.entries(lastCustomOverlays)) {
      if (typeof v === 'string') activeOverlays.set(normalizeRelPosix(k), v);
    }
  }
  if (activeOverlays.size === 0) {
    activeOverlayDigest = '';
    return;
  }
  const hash = crypto.createHash('sha256');
  for (const k of [...activeOverlays.keys()].sort()) {
    hash.update(`${k}\0${activeOverlays.get(k)}\0`);
  }
  activeOverlayDigest = `ov_${hash.digest('hex').slice(0, 12)}`;
}

function syncEnvOverlaysIfChanged() {
  if (process.env.STATECHART_OVERLAY_JSON !== lastEnvOverlayRaw) rebuildOverlays();
}

function getEsbuild() {
  if (!cachedEsbuild) {
    const req = module.createRequire(path.join(REPO_ROOT_ABS, 'package.json'));
    cachedEsbuild = req('esbuild');
  }
  return cachedEsbuild;
}

function resolveCandidateFile(basePath) {
  for (const suffix of ['', '.ts', '.tsx', '.mts', '/index.ts', '/index.tsx']) {
    const cand = basePath + suffix;
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
  }
  return null;
}

function toRepoRelPosix(filePath) {
  const direct = path.relative(REPO_ROOT_ABS, filePath).split(path.sep).join('/');
  if (!direct.startsWith('..') && !path.isAbsolute(direct)) return direct;
  try {
    const viaReal = path.relative(REPO_ROOT_ABS, fs.realpathSync(filePath)).split(path.sep).join('/');
    if (!viaReal.startsWith('..') && !path.isAbsolute(viaReal)) return viaReal;
  } catch {
    // keep direct relative fallback
  }
  return direct;
}

function wrapProviderDiagnosticsSource(raw) {
  const target = 'export async function completeProviderPrompt(';
  if (!raw.includes(target)) return raw;
  const replacement = [
    'export async function completeProviderPrompt(baseUrl: string, apiKey: string, model: string, prompt: AiProviderPromptInput, signal: AbortSignal, images?: readonly AiProviderPromptImage[]): Promise<string> {',
    '  const hook = (globalThis as Record<string, unknown>).__FORMAL_AI_PROVIDER_HOOK__;',
    '  if (typeof hook === "function") {',
    '    const messages = typeof prompt === "string" ? [{ role: "user" as const, content: prompt }] : prompt;',
    '    const promptText = typeof prompt === "string" ? prompt : JSON.stringify(prompt);',
    '    return hook.length >= 2',
    '      ? (hook as (b: string, k: string, m: string, p: AiProviderPromptInput, s: AbortSignal, i?: readonly AiProviderPromptImage[]) => Promise<string>)(baseUrl, apiKey, model, prompt, signal, images)',
    '      : (hook as (ctx: { baseUrl: string; apiKey: string; model: string; prompt: string; messages: readonly AiProviderChatMessage[]; signal: AbortSignal; images?: readonly AiProviderPromptImage[] }) => Promise<string>)({ baseUrl, apiKey, model, prompt: promptText, messages, signal, images });',
    '  }',
    '  throw new Error("Blocked external provider call");',
    '}',
    'async function _origCompleteProviderPrompt(',
  ].join('\n');
  return raw.replace(target, replacement);
}

export function resolveRepoPath(relPosixPath) {
  return path.join(REPO_ROOT, ...normalizeRelPosix(relPosixPath).split('/').filter(Boolean));
}

export function importRepoModule(relPosixPath, bustKey = '') {
  syncEnvOverlaysIfChanged();
  const parts = [bustKey, activeOverlayDigest].filter(Boolean);
  const suffix = parts.length > 0 ? `?v=${encodeURIComponent(parts.join('_'))}` : '';
  return import(pathToFileURL(resolveRepoPath(relPosixPath)).href + suffix);
}

export function installLiveTsHooks(opts = {}) {
  if (opts && opts.overlays !== undefined) {
    lastCustomOverlays = opts.overlays;
    rebuildOverlays();
  } else if (!installed || process.env.STATECHART_OVERLAY_JSON !== lastEnvOverlayRaw) {
    rebuildOverlays();
  }
  if (installed) return;
  installed = true;

  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      syncEnvOverlaysIfChanged();
      const parentQuery = context.parentURL?.includes('?')
        ? context.parentURL.slice(context.parentURL.indexOf('?'))
        : activeOverlayDigest
          ? `?v=${encodeURIComponent(activeOverlayDigest)}`
          : '';

      if (LIVE_TS_PACKAGES.has(specifier)) {
        return nextResolve(pathToFileURL(resolveRepoPath(LIVE_TS_PACKAGES.get(specifier))).href + parentQuery, context);
      }
      if (FALLBACK_DIST_PACKAGES.has(specifier)) {
        const [pkgDir, distRel, srcRel] = FALLBACK_DIST_PACKAGES.get(specifier);
        const pkgOverlaid = [...activeOverlays.keys()].some((k) => k.startsWith(`${pkgDir}/`));
        const distAbs = resolveRepoPath(distRel);
        if (!pkgOverlaid && fs.existsSync(distAbs)) return nextResolve(pathToFileURL(distAbs).href, context);
        return nextResolve(pathToFileURL(resolveRepoPath(srcRel)).href + parentQuery, context);
      }
      if (specifier.startsWith('@/')) {
        const hit = resolveCandidateFile(path.join(WEB_SRC_ABS, specifier.slice(2).split('?')[0]));
        if (hit) return nextResolve(pathToFileURL(hit).href + parentQuery, context);
      }
      if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
        const parentFile = fileURLToPath(context.parentURL.split('?')[0]);
        if (!parentFile.includes(`${path.sep}dist${path.sep}`)) {
          const parentDir = path.dirname(parentFile);
          const cleanSpec = specifier.split('?')[0];
          const specQuery = specifier.includes('?') ? specifier.slice(specifier.indexOf('?')) : parentQuery;
          if (cleanSpec.endsWith('.js') || cleanSpec.endsWith('.mjs')) {
            const stem = cleanSpec.slice(0, -path.extname(cleanSpec).length);
            for (const ext of ['.ts', '.tsx', '.mts']) {
              const cand = path.resolve(parentDir, stem + ext);
              if (fs.existsSync(cand)) return nextResolve(pathToFileURL(cand).href + specQuery, context);
            }
            if (cleanSpec.endsWith('.mjs') && specQuery) {
              const mjsCand = path.resolve(parentDir, cleanSpec);
              if (fs.existsSync(mjsCand)) return nextResolve(pathToFileURL(mjsCand).href + specQuery, context);
            }
          } else if (/\.(?:ts|tsx|mts)$/.test(cleanSpec)) {
            const cand = path.resolve(parentDir, cleanSpec);
            if (fs.existsSync(cand)) return nextResolve(pathToFileURL(cand).href + specQuery, context);
          } else if (!path.extname(cleanSpec)) {
            const hit = resolveCandidateFile(path.resolve(parentDir, cleanSpec));
            if (hit) return nextResolve(pathToFileURL(hit).href + specQuery, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const cleanUrl = url.split('?')[0];
      if (cleanUrl.startsWith('file:') && cleanUrl.endsWith('.mjs')) {
        const filePath = fileURLToPath(cleanUrl);
        const relPosix = toRepoRelPosix(filePath);
        if (activeOverlays.has(relPosix)) {
          return { format: 'module', shortCircuit: true, source: activeOverlays.get(relPosix) };
        }
      }
      if (cleanUrl.startsWith('file:') && /\.(?:ts|tsx|mts)$/.test(cleanUrl) && !cleanUrl.endsWith('.d.ts')) {
        const filePath = fileURLToPath(cleanUrl);
        const relPosix = toRepoRelPosix(filePath);
        let source = activeOverlays.has(relPosix) ? activeOverlays.get(relPosix) : fs.readFileSync(filePath, 'utf8');
        if (relPosix === 'apps/server/src/ai-provider-diagnostics.ts') source = wrapProviderDiagnosticsSource(source);
        if (HAS_NATIVE_TS && !cleanUrl.endsWith('.tsx')) return { format: 'module-typescript', shortCircuit: true, source };
        const transformed = getEsbuild().transformSync(source, {
          loader: cleanUrl.endsWith('.tsx') ? 'tsx' : 'ts',
          format: 'esm',
          target: 'es2023',
          sourcefile: filePath,
        });
        return { format: 'module', shortCircuit: true, source: transformed.code };
      }
      return nextLoad(url, context);
    },
  });
}
