import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { INK_ANCESTOR_FILES } from '../../scripts/check-ink-redlines.mjs';

const REPO_ROOT = process.cwd();
const PURITY_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-purity.mjs');
const DEPS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-deps.mjs');
const FAST_GUARD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'run-fast-guard.mjs');

function makeTempRoot(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-step0-gate-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

test('W-1 negative proof: check-purity rejects React/window/fetch in packages/workspace-shell/src/core', () => {
  const tmp = makeTempRoot({
    'packages/workspace-shell/src/core/bad.ts': `
      import React from 'react';
      export function leak() {
        return window.location.href + String(fetch('/api'));
      }
    `,
  });
  try {
    const res = spawnSync(process.execPath, [PURITY_SCRIPT, '--root', tmp], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, 'check-purity must exit non-zero on Plane 3 Layer 0 DOM/React/fetch');
    assert.match(res.stderr, /PLANE3_L0_ZERO_DOM_IO/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('W-15 negative proof: check-deps rejects packages/kits/* importing @learning-kernel/core', () => {
  const tmp = makeTempRoot({
    'packages/kits/ink-kit/src/bad.ts': `
      import type { RunId } from '@learning-kernel/core';
      export type Bad = RunId;
    `,
  });
  try {
    const res = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', tmp], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, 'check-deps must exit non-zero when kits imports kernel');
    assert.match(res.stderr, /pure UI primitives/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('VG-8 negative proof: check-deps rejects packages/cognitive-core importing @learning-kernel/runtime', () => {
  const tmp = makeTempRoot({
    'packages/cognitive-core/src/bad.ts': `
      import { TransactionalKernelEngine } from '@learning-kernel/runtime';
      export const ref = TransactionalKernelEngine;
    `,
  });
  try {
    const res = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', tmp], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, 'check-deps must exit non-zero when cognitive-core bypasses Guard');
    assert.match(res.stderr, /never kernel-runtime internals/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Rule 5 negative proof: check-deps rejects retired attempt/answering/teacher-attempts glue across all of apps/web/src', () => {
  const badTmp = makeTempRoot({
    'apps/web/src/pages/student/bad-page.tsx': `
      import { x } from '@/features/attempt/legacy-session';
      export const page = x;
    `,
    'apps/web/src/features/notes/bad-note.tsx': `
      import { y } from '../answering/QuestionSurface';
      export const note = y;
    `,
    'apps/web/src/portals/personal/bad-route.tsx': `
      export const loadOld = () => import('@/features/teacher-attempts/AttemptReplay');
    `,
  });
  try {
    const res = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', badTmp], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, 'check-deps must reject retired legacy glue anywhere in apps/web/src');
    assert.match(res.stderr, /apps\/web\/src\/pages\/student\/bad-page\.tsx -> "@\/features\/attempt\/legacy-session"/);
    assert.match(res.stderr, /apps\/web\/src\/features\/notes\/bad-note\.tsx -> "\.\.\/answering\/QuestionSurface"/);
    assert.match(res.stderr, /apps\/web\/src\/portals\/personal\/bad-route\.tsx -> "@\/features\/teacher-attempts\/AttemptReplay"/);
  } finally {
    fs.rmSync(badTmp, { recursive: true, force: true });
  }
});

test('Rule 10 negative proof: check-deps rejects components/ui and components/patterns importing @/features, @/pages, or @/kernel', () => {
  const cleanTmp = makeTempRoot({
    'apps/web/src/components/ui/button.tsx': `export const Button = () => null;`,
    'apps/web/src/components/patterns/card.tsx': `
      import { Button } from '@/components/ui/button';
      import { copy } from '@/lib/copy';
      export const Card = () => [Button, copy];
    `,
  });
  try {
    const okRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', cleanTmp], { encoding: 'utf8' });
    assert.equal(okRes.status, 0, `clean L1/L2 UI imports must pass: ${okRes.stderr}`);
  } finally {
    fs.rmSync(cleanTmp, { recursive: true, force: true });
  }

  const badTmp = makeTempRoot({
    'apps/web/src/components/ui/bad-canvas.tsx': `
      import { drawCanvasStroke } from '@/features/ink/engine/canvas-stroke';
      export const loadPage = () => import('@/pages/student/HomePage');
      export const ref = drawCanvasStroke;
    `,
    'apps/web/src/components/patterns/bad-pattern.tsx': `
      export { something } from '../../kernel/workspace-controller';
    `,
  });
  try {
    const res = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', badTmp], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, 'check-deps must exit non-zero when L1/L2 UI reverse-imports upper layers');
    assert.match(res.stderr, /apps\/web\/src\/components\/ui\/bad-canvas\.tsx -> "@\/features\/ink\/engine\/canvas-stroke"/);
    assert.match(res.stderr, /apps\/web\/src\/components\/ui\/bad-canvas\.tsx -> "@\/pages\/student\/HomePage"/);
    assert.match(res.stderr, /apps\/web\/src\/components\/patterns\/bad-pattern\.tsx -> "\.\.\/\.\.\/kernel\/workspace-controller"/);
  } finally {
    fs.rmSync(badTmp, { recursive: true, force: true });
  }
});

test('Rule 11 negative proof: check-deps enforces zero index.ts/index.tsx barrel files across all of apps/web/src', () => {
  const blockedTmp = makeTempRoot({
    'apps/web/src/kernel/index.ts': `export const legacyKernel = 1;`,
    'apps/web/src/features/ink/engine/index.ts': `export const legacyInk = 2;`,
    'apps/web/src/features/markdown/directives/index.tsx': `export const legacyDir = 3;`,
    'apps/web/src/features/answering/index.tsx': `export const legacy = 1;`,
    'apps/web/src/components/ui/index.tsx': `export * from './button';`,
  });
  try {
    const badRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', blockedTmp], { encoding: 'utf8' });
    assert.notEqual(badRes.status, 0, 'check-deps must reject any index.ts(x) barrel file in apps/web/src');
    assert.match(badRes.stderr, /apps\/web\/src\/kernel\/index\.ts: unauthorized barrel file/);
    assert.match(badRes.stderr, /apps\/web\/src\/features\/ink\/engine\/index\.ts: unauthorized barrel file/);
    assert.match(badRes.stderr, /apps\/web\/src\/features\/markdown\/directives\/index\.tsx: unauthorized barrel file/);
    assert.match(badRes.stderr, /apps\/web\/src\/features\/answering\/index\.tsx: unauthorized barrel file/);
    assert.match(badRes.stderr, /apps\/web\/src\/components\/ui\/index\.tsx: unauthorized barrel file/);
  } finally {
    fs.rmSync(blockedTmp, { recursive: true, force: true });
  }
});

test('Rule 12 negative & positive proof: check-deps rejects runtime value cycles in apps/server/src and packages/*/src but allows pure import type cycles', () => {
  const typeOnlyTmp = makeTempRoot({
    'apps/server/src/a.ts': `
      import type { BType } from './b.js';
      import { type AnotherB, type ThirdB as AliasedB } from './b.js';
      export type AType = { b?: BType; other?: AnotherB; third?: AliasedB };
      export const aVal = 1;
    `,
    'apps/server/src/b.ts': `
      import type { AType } from './a.js';
      export type { AType as ReExportedA } from './a.js';
      export type BType = { a: AType };
      export type AnotherB = string;
      export type ThirdB = number;
      export const bVal = 2;
    `,
  });
  try {
    const okRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', typeOnlyTmp], { encoding: 'utf8' });
    assert.equal(okRes.status, 0, `pure type-only mutual imports must pass: ${okRes.stderr}`);
  } finally {
    fs.rmSync(typeOnlyTmp, { recursive: true, force: true });
  }

  const runtimeCycleTmp = makeTempRoot({
    'apps/server/src/alpha.ts': `
      import { betaFn, type BetaType } from './beta.js';
      export type AlphaType = BetaType;
      export function alphaFn() { return betaFn(); }
    `,
    'apps/server/src/beta.ts': `
      import { alphaFn } from './alpha.js';
      export type BetaType = string;
      export function betaFn() { return alphaFn; }
    `,
    'packages/sample-pkg/src/one.ts': `
      import './two';
      export const one = 1;
    `,
    'packages/sample-pkg/src/two/index.ts': `
      export const loadOne = () => import('../one.js');
    `,
  });
  try {
    const badRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', runtimeCycleTmp], { encoding: 'utf8' });
    assert.notEqual(badRes.status, 0, 'check-deps must reject mutual runtime value cycles');
    assert.match(
      badRes.stderr,
      /runtime value circular dependency in apps\/server\/src \(2 module\(s\)\): apps\/server\/src\/alpha\.ts -> apps\/server\/src\/beta\.ts -> apps\/server\/src\/alpha\.ts/,
    );
    assert.match(
      badRes.stderr,
      /runtime value circular dependency in packages\/sample-pkg\/src \(2 module\(s\)\): packages\/sample-pkg\/src\/one\.ts -> packages\/sample-pkg\/src\/two\/index\.ts -> packages\/sample-pkg\/src\/one\.ts/,
    );
  } finally {
    fs.rmSync(runtimeCycleTmp, { recursive: true, force: true });
  }
});

test('Rule 13 positive & negative proof: check-deps validates AGENTS.md repository paths and npm run scripts against doc drift', () => {
  const validTmp = makeTempRoot({
    'AGENTS.md': [
      '# Charter',
      '- Core dir: `packages/kernel-core/src`',
      '- Size baseline: `scripts/file-size-baseline.json`',
      '- Gate: `npm run gate:deps`',
    ].join('\n'),
    'packages/kernel-core/src/contracts.ts': 'export const ok = true;\n',
    'scripts/file-size-baseline.json': '{}\n',
    'package.json': JSON.stringify({
      name: 'doc-drift-valid-fixture',
      private: true,
      scripts: { 'gate:deps': 'node scripts/check-deps.mjs' },
    }),
  });
  try {
    const okRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', validTmp], { encoding: 'utf8' });
    assert.equal(okRes.status, 0, `valid AGENTS.md references must pass: ${okRes.stderr}`);
  } finally {
    fs.rmSync(validTmp, { recursive: true, force: true });
  }

  const driftTmp = makeTempRoot({
    'AGENTS.md': [
      '# Charter',
      '- Missing module: `apps/web/src/features/ghost-mod/Ghost.tsx`',
      '```bash',
      'npm run gate:nonexistent',
      '```',
    ].join('\n'),
    'package.json': JSON.stringify({
      name: 'doc-drift-invalid-fixture',
      private: true,
      scripts: { 'gate:deps': 'node scripts/check-deps.mjs' },
    }),
  });
  try {
    const badRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', driftTmp], { encoding: 'utf8' });
    assert.notEqual(badRes.status, 0, 'check-deps must exit non-zero on stale AGENTS.md path or npm script');
    assert.match(
      badRes.stderr,
      /AGENTS\.md -> "apps\/web\/src\/features\/ghost-mod\/Ghost\.tsx": referenced path does not exist in repository \(doc drift\)/,
    );
    assert.match(
      badRes.stderr,
      /AGENTS\.md -> "npm run gate:nonexistent": referenced npm script does not exist in package\.json \(doc drift\)/,
    );
  } finally {
    fs.rmSync(driftTmp, { recursive: true, force: true });
  }
});

test('Rule 14 positive & negative proof: check-deps rejects apps/web/src @/ alias & relative runtime cycles while allowing pure import type cycles', () => {
  const cleanWebTmp = makeTempRoot({
    'apps/web/src/features/a.tsx': `
      import type { BProps } from '@/features/b';
      export interface AProps { b?: BProps }
      export const AView = () => null;
    `,
    'apps/web/src/features/b.tsx': `
      import type { AProps } from './a';
      export interface BProps { a?: AProps }
      export const BView = () => null;
    `,
  });
  try {
    const okRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', cleanWebTmp], { encoding: 'utf8' });
    assert.equal(okRes.status, 0, `pure import type cycle in apps/web/src must pass: ${okRes.stderr}`);
  } finally {
    fs.rmSync(cleanWebTmp, { recursive: true, force: true });
  }

  const badWebCycleTmp = makeTempRoot({
    'apps/web/src/features/editor/pane-a.tsx': `
      import { renderPaneB } from '@/features/editor/pane-b';
      export function renderPaneA() { return renderPaneB(); }
    `,
    'apps/web/src/features/editor/pane-b.tsx': `
      import { renderPaneA } from './pane-a';
      export function renderPaneB() { return renderPaneA; }
    `,
  });
  try {
    const badRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', badWebCycleTmp], { encoding: 'utf8' });
    assert.notEqual(badRes.status, 0, 'check-deps must reject apps/web/src runtime value cycles');
    assert.match(
      badRes.stderr,
      /runtime value circular dependency in apps\/web\/src \(2 module\(s\)\): apps\/web\/src\/features\/editor\/pane-a\.tsx -> apps\/web\/src\/features\/editor\/pane-b\.tsx -> apps\/web\/src\/features\/editor\/pane-a\.tsx/,
    );
  } finally {
    fs.rmSync(badWebCycleTmp, { recursive: true, force: true });
  }
});

test('Rule 15 positive & negative proof: ink-redlines blocks ancestor transform/backdrop-blur & dark --paper-surface drift while allowing sibling <nav> and <svg>', () => {
  const cleanInkTmp = makeTempRoot({
    'apps/web/src/components/shell/UnifiedAppShell.tsx': `
      export function UnifiedAppShell({ children }: { children: unknown }) {
        return (
          <div className="flex min-h-dvh">
            <aside className="hidden md:flex">
              <button type="button"><svg className="rotate-90 scale-105" /></button>
            </aside>
            <main className="min-w-0 flex-1 overscroll-contain">{children}</main>
            <nav className="fixed inset-x-0 bottom-0 backdrop-blur-md md:hidden">Tabs</nav>
          </div>
        );
      }
    `,
    'apps/web/src/styles/themes.css': `
      :root { --paper-surface: #ffffff; }
      [data-theme="paper"] { --paper-surface: #fcf9f3; }
      .dark, [data-theme="dark"] { --paper-surface: #F1EFE9; }
    `,
  });
  try {
    const okRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', cleanInkTmp], { encoding: 'utf8' });
    assert.equal(okRes.status, 0, `sibling <nav> backdrop-blur and #F1EFE9 dark paper must pass: ${okRes.stderr}`);
  } finally {
    fs.rmSync(cleanInkTmp, { recursive: true, force: true });
  }

  const badInkTmp = makeTempRoot({
    'apps/web/src/components/shell/UnifiedAppShell.tsx': `
      export function UnifiedAppShell({ children }: { children: unknown }) {
        return (
          <div className="flex min-h-dvh backdrop-blur-md" style={{ transform: 'translateZ(0)' }}>
            <main className="min-w-0 flex-1">{children}</main>
          </div>
        );
      }
    `,
    'apps/web/src/styles/themes.css': `
      :root { --paper-surface: #ffffff; }
      .dark { --paper-surface: #1c1e22; }
    `,
  });
  try {
    const badRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', badInkTmp], { encoding: 'utf8' });
    assert.notEqual(badRes.status, 0, 'check-deps must reject ancestor coordinate trap and dark --paper-surface drift');
    assert.match(badRes.stderr, /\[INK_ANCESTOR_COORDINATE_TRAP\].*backdrop-blur-md/);
    assert.match(badRes.stderr, /\[INK_ANCESTOR_COORDINATE_TRAP\].*transform/);
    assert.match(badRes.stderr, /\[INK_PAPER_SURFACE\].*Dark theme --paper-surface must remain #F1EFE9/);
  } finally {
    fs.rmSync(badInkTmp, { recursive: true, force: true });
  }
});

test('run-fast-guard.mjs parity: succeeds on repo and rejects violations in both native Go and Node fallback modes', () => {
  const badTmp = makeTempRoot({
    'apps/web/src/components/shell/UnifiedAppShell.tsx': `
      export function UnifiedAppShell({ children }: { children: unknown }) {
        return <div className="contain-paint">{children}</div>;
      }
    `,
  });
  try {
    const goMode = spawnSync(process.execPath, [FAST_GUARD_SCRIPT, '--root', badTmp, '--fast-hook'], {
      encoding: 'utf8',
    });
    assert.notEqual(goMode.status, 0, 'native Go guard must reject contain-paint on ancestor');
    assert.match(goMode.stderr, /INK_ANCESTOR_COORDINATE_TRAP/);

    const nodeFallback = spawnSync(process.execPath, [FAST_GUARD_SCRIPT, '--root', badTmp, '--fast-hook'], {
      encoding: 'utf8',
      env: { ...process.env, OC_GUARD_NO_GO: '1' },
    });
    assert.notEqual(nodeFallback.status, 0, 'Node fallback must also reject contain-paint on ancestor');
    assert.match(nodeFallback.stderr, /INK_ANCESTOR_COORDINATE_TRAP/);
  } finally {
    fs.rmSync(badTmp, { recursive: true, force: true });
  }
});

// === Phase no-prose diagnostic hygiene gates (Node + Go oc-guard parity) ===

function assertBothStacksReject(tmpDir, expectedPatterns) {
  const nodeRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', tmpDir], { encoding: 'utf8' });
  assert.notEqual(nodeRes.status, 0, `Node check-deps must exit non-zero, got stdout: ${nodeRes.stdout}`);
  for (const rx of expectedPatterns) {
    assert.match(nodeRes.stderr, rx, `Node check-deps stderr missing ${rx}:\n${nodeRes.stderr}`);
  }

  const goEnv = { ...process.env };
  delete goEnv.OC_GUARD_NO_GO;
  const goRes = spawnSync(process.execPath, [FAST_GUARD_SCRIPT, '--root', tmpDir, '--fast-hook'], {
    encoding: 'utf8',
    env: goEnv,
  });
  assert.notEqual(goRes.status, 0, `Go oc-guard must exit non-zero, got stdout: ${goRes.stdout}`);
  for (const rx of expectedPatterns) {
    assert.match(goRes.stderr, rx, `Go oc-guard stderr missing ${rx}:\n${goRes.stderr}`);
  }
  return { nodeRes, goRes };
}

function assertBothStacksPass(tmpDir) {
  const nodeRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', tmpDir], { encoding: 'utf8' });
  assert.equal(nodeRes.status, 0, `Node check-deps must pass clean fixture:\n${nodeRes.stderr}`);

  const goEnv = { ...process.env };
  delete goEnv.OC_GUARD_NO_GO;
  const goRes = spawnSync(process.execPath, [FAST_GUARD_SCRIPT, '--root', tmpDir, '--fast-hook'], {
    encoding: 'utf8',
    env: goEnv,
  });
  assert.equal(goRes.status, 0, `Go oc-guard must pass clean fixture:\n${goRes.stderr}`);
}

test('Rule 16 positive & negative proof: TS hygiene catches explicit any, z.any(), as unknown as, console.log, and pointer-capture bypass with exact file:line:col and Fix guidance while allowing AbortSignal.any and comments', () => {
  const cleanTmp = makeTempRoot({
    'apps/server/src/clean.ts': [
      '// Mentioning any, as unknown as, and console.log(1) inside comments must be ignored',
      'export const literalMsg = "as unknown as and console.log(2) inside string";',
      'export const combinedSignal = (s: AbortSignal) => AbortSignal.any([s, AbortSignal.timeout(1000)]);',
      'export const regexOk = /\bany\b/;',
    ].join('\n'),
    'apps/web/src/features/ink/engine/pointer-ok.ts': [
      'export function capturePen(el: HTMLElement, id: number) {',
      '  el.setPointerCapture(id);',
      '}',
    ].join('\n'),
    'packages/workspace-shell/src/core/index.ts': 'export const okCoreSubpath = 1;\n',
    'packages/sample-pkg/src/index.ts': 'export const okPkgRoot = 2;\n',
  });
  try {
    assertBothStacksPass(cleanTmp);
  } finally {
    fs.rmSync(cleanTmp, { recursive: true, force: true });
  }

  const badTmp = makeTempRoot({
    'apps/server/src/bad-hygiene.ts': [
      'import { z } from "zod";',
      'export function parseInput(x: any) {',
      '  console.log("debug", x);',
      '  const schema = z.any();',
      '  return schema.parse(x) as unknown as { id: string };',
      '}',
    ].join('\n'),
    'apps/web/src/features/student/bad-pointer.tsx': [
      'export function hijack(el: HTMLElement) {',
      '  el.setPointerCapture(1);',
      '}',
    ].join('\n'),
    'apps/server/src/routes/index.ts': 'export const serverBarrel = 1;\n',
    'packages/ownclass-plugins/src/drivers/nested/index.ts': 'export const nestedBarrel = 2;\n',
  });
  try {
    assertBothStacksReject(badTmp, [
      /apps\/server\/src\/bad-hygiene\.ts:2:31 \[NO_EXPLICIT_ANY\].*Fix:/,
      /apps\/server\/src\/bad-hygiene\.ts:3:3 \[NO_PROD_CONSOLE_LOG\].*Fix:.*process\.stdout\.write/,
      /apps\/server\/src\/bad-hygiene\.ts:4:20 \[NO_EXPLICIT_ANY\] Explicit 'any' \(z\.any\(\)\).*Fix:/,
      /apps\/server\/src\/bad-hygiene\.ts:5:26 \[NO_DOUBLE_CAST\].*Fix:/,
      /apps\/web\/src\/features\/student\/bad-pointer\.tsx:2:6 \[POINTER_CAPTURE_BYPASS\].*Fix:.*ToolActivationController/,
      /apps\/server\/src\/routes\/index\.ts:1:1 \[NO_BARREL_FILE\].*Fix:/,
      /packages\/ownclass-plugins\/src\/drivers\/nested\/index\.ts:1:1 \[NO_BARREL_FILE\].*Fix:/,
    ]);
  } finally {
    fs.rmSync(badTmp, { recursive: true, force: true });
  }
});

test('Rule 17 & 18 positive & negative proof: NO_EXTERNAL_CDN and UI_RAW_JARGON report exact file:line:col and allow <details> troubleshooting blocks', () => {
  const cleanUiTmp = makeTempRoot({
    'apps/web/index.html': '<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"></head></html>\n',
    'apps/web/src/pages/CleanPage.tsx': [
      'export function CleanPage() {',
      '  // Plane 2 comment is ignored',
      '  return (',
      '    <div>',
      '      <p>AI 伴学与学习记忆已自动同步保存</p>',
      '      <details><summary>高级排障</summary><code>Plane 2 cognitive.db CAS</code></details>',
      '    </div>',
      '  );',
      '}',
    ].join('\n'),
  });
  try {
    assertBothStacksPass(cleanUiTmp);
  } finally {
    fs.rmSync(cleanUiTmp, { recursive: true, force: true });
  }

  const badUiTmp = makeTempRoot({
    'apps/web/index.html': [
      '<!doctype html>',
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter" />',
    ].join('\n'),
    'apps/web/src/styles/extra.css': '@import url("https://cdn.jsdelivr.net/npm/katex/dist/katex.min.css");\n',
    'apps/web/src/pages/JargonPage.tsx': [
      'export function JargonPage() {',
      '  return <p>任务已写入 Plane 2 cognitive.db 并生成橡皮擦墓碑</p>;',
      '}',
    ].join('\n'),
  });
  try {
    assertBothStacksReject(badUiTmp, [
      /apps\/web\/index\.html:2:.*\[NO_EXTERNAL_CDN\].*fonts\.googleapis\.com.*Fix:/,
      /apps\/web\/src\/styles\/extra\.css:1:1 \[NO_EXTERNAL_CDN\].*cdn\.jsdelivr\.net.*Fix:/,
      /apps\/web\/src\/pages\/JargonPage\.tsx:2:.*\[UI_RAW_JARGON\].*Plane 2.*Fix:.*apps\/web\/src\/lib\/copy\.ts/,
      /apps\/web\/src\/pages\/JargonPage\.tsx:2:.*\[UI_RAW_JARGON\].*cognitive\.db.*Fix:/,
      /apps\/web\/src\/pages\/JargonPage\.tsx:2:.*\[UI_RAW_JARGON\].*橡皮擦墓碑.*Fix:/,
    ]);
  } finally {
    fs.rmSync(badUiTmp, { recursive: true, force: true });
  }
});

test('Rule 19 positive & negative proof: NO_HANDOFF_LOG, NO_DUPLICATE_SAMPLES, DSL_MIRROR_DRIFT, and workspace-aware README DOC_DRIFT', () => {
  const cleanDocsTmp = makeTempRoot({
    'README.md':
      'Run `npm run gate:fast`, `npm run gen-spec --workspace @tutor/md-dsl`, `npm --workspace @tutor/md-dsl run gen-spec`, `npm --workspace=@tutor/md-dsl run gen-spec`, or `npm -w @tutor/md-dsl test`.\n',
    'package.json': JSON.stringify({
      name: 'root-fixture',
      private: true,
      scripts: { 'gate:fast': 'node scripts/run-fast-guard.mjs' },
    }),
    'packages/md-dsl/package.json': JSON.stringify({
      name: '@tutor/md-dsl',
      private: true,
      scripts: { 'gen-spec': 'node scripts/gen-spec.ts', test: 'vitest run' },
    }),
    'docs/dsl/完整样例.md': 'line1\nline2\n',
    'dsl-kit/完整样例.md': 'line1\nline2\n',
  });
  try {
    assertBothStacksPass(cleanDocsTmp);
  } finally {
    fs.rmSync(cleanDocsTmp, { recursive: true, force: true });
  }

  const badDocsTmp = makeTempRoot({
    'docs/HANDOFF-wave5.md': '# Handoff log\n',
    'packages/ownclass-plugins/tests/fixtures/ownclass-samples/v2/dup.md': '# Dup\n',
    'docs/dsl/完整样例.md': 'line1\ncanonical-line2\n',
    'dsl-kit/完整样例.md': 'line1\nhand-edited-line2\n',
    'README.md': [
      '# Bad README',
      'Missing path `docs/CCR_TEMPLATE.md` and dead `npm run gate:phase0`.',
    ].join('\n'),
    'package.json': JSON.stringify({
      name: 'root-fixture',
      private: true,
      scripts: { 'gate:fast': 'node scripts/run-fast-guard.mjs' },
    }),
  });
  try {
    assertBothStacksReject(badDocsTmp, [
      /docs\/HANDOFF-wave5\.md:1:1 \[NO_HANDOFF_LOG\].*Fix:/,
      /packages\/ownclass-plugins\/tests\/fixtures\/ownclass-samples\/v2\/dup\.md:1:1 \[NO_DUPLICATE_SAMPLES\].*Fix:/,
      /dsl-kit\/完整样例\.md:2:1 \[DSL_MIRROR_DRIFT\].*at line 2.*Fix:.*gen-spec/,
      /README\.md:2:.*\[DOC_DRIFT\] README\.md -> "docs\/CCR_TEMPLATE\.md".*Fix:/,
      /README\.md:2:.*\[DOC_DRIFT\] README\.md -> "npm run gate:phase0".*Fix:/,
    ]);
  } finally {
    fs.rmSync(badDocsTmp, { recursive: true, force: true });
  }
});

// === Rule 20 adversarial parity suite (interrogate bypass & dual-stack isomorphism regressions) ===

test('Rule 20a adversarial lexer & TS hygiene parity: postfix x! / 2, ++ / 2, if (cond) /any/ regex, CRLF & comment double-casts, (x as unknown) as T, as never as, zod.any(), window.console.log, and optional/bracket pointer-capture across packages', () => {
  const cleanAdvTmp = makeTempRoot({
    'apps/server/src/cond-regex-ok.ts': [
      'export function matchAfterControlParen(cond: boolean, s: string) {',
      '  if (cond) /any/.exec(s);',
      '  while (cond && (s.length > 100)) /console\\.log\\(1\\)/.test(s);',
      '  for (const item of [s]) /as unknown as/.exec(item);',
      '  return !/any/.test(s);',
      '}',
    ].join('\n'),
    'packages/kits/ink-kit/src/kit-pointer-ok.ts': [
      'export function kitCapture(el: HTMLElement, id: number) {',
      '  el.setPointerCapture(id);',
      '}',
    ].join('\n'),
    'packages/sample-pkg/src/__snapshots__/index.ts': 'export const snapFixtureOk = 1;\n',
  });
  try {
    assertBothStacksPass(cleanAdvTmp);
  } finally {
    fs.rmSync(cleanAdvTmp, { recursive: true, force: true });
  }

  const badAdvTmp = makeTempRoot({
    'apps/server/src/lexer-bypass.ts': [
      'import * as zod from "zod";',
      'export function calc(map: Map<string, number>, n: number) {',
      '  const half = map.get("k")! / 2; const leaked: any = half / 2;',
      '  let c = n; const inc = c++ / 2; const zSchema = zod.any();',
      '  const crlfCast = inc as\r\nunknown\r\nas string;',
      '  const commentCast = crlfCast as /* bypass */ unknown as number;',
      '  const parenCast = (commentCast as unknown) as boolean;',
      '  const neverCast = (parenCast as never) as string;',
      '  window.console.log(neverCast);',
      '  globalThis.console?.log(zSchema);',
      '}',
    ].join('\n'),
    'apps/web/src/features/student/opt-pointer.tsx': [
      'export function hijackVariants(el?: HTMLElement) {',
      '  el?.setPointerCapture(1);',
      '  el!.setPointerCapture?.(2);',
      '  el!["setPointerCapture"](3);',
      '}',
    ].join('\n'),
    'packages/ownclass-web-sdk/src/ext-pointer.ts': [
      'export function extHijack(el: HTMLElement) {',
      "  el['setPointerCapture'](1);",
      '}',
    ].join('\n'),
    'apps/server/src/routes/index.mjs': 'export const mjsBarrel = 1;\n',
  });
  try {
    assertBothStacksReject(badAdvTmp, [
      /apps\/server\/src\/lexer-bypass\.ts:3:49 \[NO_EXPLICIT_ANY\].*Fix:/,
      /apps\/server\/src\/lexer-bypass\.ts:4:55 \[NO_EXPLICIT_ANY\] Explicit 'any' \(zod\.any\(\)\)/,
      /apps\/server\/src\/lexer-bypass\.ts:5:24 \[NO_DOUBLE_CAST\] Blind double-cast 'as unknown as'/,
      /apps\/server\/src\/lexer-bypass\.ts:8:32 \[NO_DOUBLE_CAST\] Blind double-cast 'as unknown as'/,
      /apps\/server\/src\/lexer-bypass\.ts:9:34 \[NO_DOUBLE_CAST\] Blind double-cast 'as unknown as'/,
      /apps\/server\/src\/lexer-bypass\.ts:10:32 \[NO_DOUBLE_CAST\] Blind double-cast 'as never as'/,
      /apps\/server\/src\/lexer-bypass\.ts:11:10 \[NO_PROD_CONSOLE_LOG\]/,
      /apps\/server\/src\/lexer-bypass\.ts:12:14 \[NO_PROD_CONSOLE_LOG\]/,
      /apps\/web\/src\/features\/student\/opt-pointer\.tsx:2:7 \[POINTER_CAPTURE_BYPASS\]/,
      /apps\/web\/src\/features\/student\/opt-pointer\.tsx:3:7 \[POINTER_CAPTURE_BYPASS\]/,
      /apps\/web\/src\/features\/student\/opt-pointer\.tsx:4:7 \[POINTER_CAPTURE_BYPASS\]/,
      /packages\/ownclass-web-sdk\/src\/ext-pointer\.ts:2:6 \[POINTER_CAPTURE_BYPASS\]/,
      /apps\/server\/src\/routes\/index\.mjs:1:1 \[NO_BARREL_FILE\]/,
    ]);
  } finally {
    fs.rmSync(badAdvTmp, { recursive: true, force: true });
  }
});

test('Rule 20b adversarial CDN, cross-plane DEPS_BOUNDARY, Chinese block-comment exact line:col parity, string <details> mask, *handoff*.md, and chained prefix/suffix workspace npm run DOC_DRIFT', () => {
  const cleanCdnTmp = makeTempRoot({
    'apps/web/src/components/CleanIcon.tsx': [
      'export function CleanIcon() {',
      '  const localOrigin = "http://localhost:8787";',
      '  return <svg xmlns="http://www.w3.org/2000/svg" data-origin={localOrigin} />;',
      '}',
    ].join('\n'),
    'README.md': 'Check [Charter](./AGENTS.md) and run `npm run gate:fast && npm run test:gates`.\n',
    'AGENTS.md': '# Clean Charter\n',
    '运维控制台使用说明.md': 'Run `npm run ops`.\n',
    'package.json': JSON.stringify({
      name: 'adv-clean-fixture',
      private: true,
      scripts: { 'gate:fast': 'node x.js', 'test:gates': 'node y.js', ops: 'node z.js' },
    }),
  });
  try {
    assertBothStacksPass(cleanCdnTmp);
  } finally {
    fs.rmSync(cleanCdnTmp, { recursive: true, force: true });
  }

  const badParityTmp = makeTempRoot({
    'apps/web/index.html': [
      '<!doctype html>',
      '<script src=https://evil-cdn.example/tracker.js></script>',
      '<link rel=stylesheet href=//evil-cdn.example/theme.css>',
      '<script type="module">import "https://evil-cdn.example/esm.js";</script>',
    ].join('\n'),
    'apps/web/src/pages/EvilCdn.tsx': [
      'export function EvilCdn() {',
      '  const fakeDetails = "<details>";',
      '  const mirror = "fastly.jsdelivr.net";',
      '  void new FontFace("RemoteFont", "url(https://fonts-evil.example/a.woff2)");',
      '  const endFake = "</details>";',
      '  return (',
      '    <div data-a={fakeDetails} data-b={mirror} data-c={endFake}>',
      '      <script src="https://any-domain.example/sdk.js" />',
      '      <link rel="stylesheet" href="//any-domain.example/remote.css" />',
      '      <p>底层状态已写入 Plane 2 cognitive.db</p>',
      '    </div>',
      '  );',
      '}',
    ].join('\n'),
    'apps/web/src/features/cross-plane.ts': [
      '/* 第一行多字节中文注释校验行列对齐',
      ' * 第二行多字节中文注释，确保 Go 与 Node 行列完全一致',
      ' */',
      "import { OwnClassKernelApp } from '@ownclass/plugins';",
      "import { AuthorityStore } from '../../../../packages/authority-store/src/index.js';",
      'export const leak = [OwnClassKernelApp, AuthorityStore];',
    ].join('\n'),
    'packages/contract/src/reverse-dep.ts': [
      "import type { RunId } from '@learning-kernel/core';",
      "import { v3 } from '../../../apps/server/src/v3-app.js';",
      'export type BadContract = [RunId, typeof v3];',
    ].join('\n'),
    'docs/v12-HANDOFF.md': '# Suffix handoff must be caught\n',
    '运维控制台使用说明.md': 'Broken chain `npm run ghost:first && npm run ops` and [Missing](./docs/no-such-doc.md).\n',
    'README.md':
      'Chained `npm run gate:fast && npm --workspace @tutor/md-dsl run ghost:prefix && npm run ghost:second --workspace web && npm -w web run ghost:short`.\n',
    'package.json': JSON.stringify({
      name: 'adv-bad-fixture',
      private: true,
      scripts: { 'gate:fast': 'node x.js', ops: 'node z.js' },
    }),
    'apps/web/package.json': JSON.stringify({
      name: 'web',
      private: true,
      scripts: { test: 'vitest run' },
    }),
    'packages/md-dsl/package.json': JSON.stringify({
      name: '@tutor/md-dsl',
      private: true,
      scripts: { 'gen-spec': 'node scripts/gen-spec.ts' },
    }),
  });
  try {
    const { nodeRes, goRes } = assertBothStacksReject(badParityTmp, [
      /apps\/web\/index\.html:2:9 \[NO_EXTERNAL_CDN\].*evil-cdn\.example\/tracker\.js/,
      /apps\/web\/index\.html:3:22 \[NO_EXTERNAL_CDN\].*\/\/evil-cdn\.example\/theme\.css/,
      /apps\/web\/index\.html:4:23 \[NO_EXTERNAL_CDN\].*evil-cdn\.example\/esm\.js/,
      /apps\/web\/src\/pages\/EvilCdn\.tsx:3:19 \[NO_EXTERNAL_CDN\].*fastly\.jsdelivr\.net/,
      /apps\/web\/src\/pages\/EvilCdn\.tsx:4:8 \[NO_EXTERNAL_CDN\].*fonts-evil\.example\/a\.woff2/,
      /apps\/web\/src\/pages\/EvilCdn\.tsx:8:7 \[NO_EXTERNAL_CDN\].*any-domain\.example\/sdk\.js/,
      /apps\/web\/src\/pages\/EvilCdn\.tsx:9:7 \[NO_EXTERNAL_CDN\].*\/\/any-domain\.example\/remote\.css/,
      /apps\/web\/src\/pages\/EvilCdn\.tsx:10:18 \[UI_RAW_JARGON\].*Plane 2/,
      /apps\/web\/src\/features\/cross-plane\.ts:4:36 \[DEPS_BOUNDARY\].*@ownclass\/plugins/,
      /apps\/web\/src\/features\/cross-plane\.ts:5:33 \[DEPS_BOUNDARY\].*authority-store/,
      /packages\/contract\/src\/reverse-dep\.ts:1:29 \[DEPS_BOUNDARY\].*shared domain contract layer/,
      /packages\/contract\/src\/reverse-dep\.ts:2:21 \[DEPS_BOUNDARY\].*shared domain contract layer/,
      /docs\/v12-HANDOFF\.md:1:1 \[NO_HANDOFF_LOG\]/,
      /运维控制台使用说明\.md:1:15 \[DOC_DRIFT\].*npm run ghost:first/,
      /运维控制台使用说明\.md:1:65 \[DOC_DRIFT\].*\.\/docs\/no-such-doc\.md/,
      /README\.md:1:31 \[DOC_DRIFT\].*npm run ghost:prefix.*workspace "@tutor\/md-dsl"/,
      /README\.md:1:81 \[DOC_DRIFT\].*npm run ghost:second.*workspace "web"/,
      /README\.md:1:121 \[DOC_DRIFT\].*npm run ghost:short.*workspace "web"/,
    ]);

    // Exact line:col & order parity check between Node and Go
    const extractParityLocs = (stderr) =>
      stderr
        .split('\n')
        .filter((l) => l.includes('apps/web/src/features/cross-plane.ts:') || l.includes('README.md:'))
        .map((l) => l.trim());
    assert.deepEqual(
      extractParityLocs(goRes.stderr),
      extractParityLocs(nodeRes.stderr),
      'Go oc-guard and Node check-deps must report identical line:col, order, and diagnostic text',
    );
  } finally {
    fs.rmSync(badParityTmp, { recursive: true, force: true });
  }
});

test('F-07 & PR-11b P2-3 dual-stack V3 handwriting ancestor parity: both Go oc-guard and Node check-deps guard all 21 containers, KernelRunPage/KernelAttemptHost subtrees, and CSS individual transforms', () => {
  assert.equal(INK_ANCESTOR_FILES.length, 22, 'INK_ANCESTOR_FILES must cover all 22 handwriting ancestor containers (including v2.2 V22WorkspaceAdapter)');

  const cleanV3Tmp = makeTempRoot({
    'apps/web/src/kernel/KernelAttemptHost.tsx': 'export function KernelAttemptHost({ children }: { children: unknown }) {\n  return <div data-slot="kernel-attempt-host"><div>{children}</div><KernelRunPage /></div>;\n}',
    'apps/web/src/portals/personal/PersonalLearningWorkspace.tsx': 'export function PersonalLearningWorkspace({ children }: { children: unknown }) {\n  return <section><div>{children}</div><KernelAttemptHost /></section>;\n}',
    'apps/web/src/kernel/KernelLessonOutlineFrame.tsx': 'export function KernelLessonOutlineFrame({ children }: { children: unknown }) {\n  return <div className="flex min-w-0">{children}</div>;\n}',
    'apps/web/src/components/patterns/QuestionPillStrip.tsx': 'export function QuestionPillStrip() {\n  return <button type="button" className="min-h-11 border bg-card hover:opacity-90">1</button>;\n}',
  });
  try {
    assertBothStacksPass(cleanV3Tmp);
  } finally {
    fs.rmSync(cleanV3Tmp, { recursive: true, force: true });
  }

  const badV3Tmp = makeTempRoot({
    'apps/web/src/kernel/KernelAttemptHost.tsx': [
      'export function KernelAttemptHost({ children }: { children: unknown }) {',
      '  return <div style={{ scale: "1.02", translate: "0 4px", rotate: "1deg", perspective: "500px", willChange: "transform" }}><div>{children}</div><div className="contain-paint translate-x-2"><KernelRunPage /></div></div>;',
      '}',
    ].join('\n'),
    'apps/web/src/portals/personal/PersonalLearningWorkspace.tsx': 'export function PersonalLearningWorkspace({ children }: { children: unknown }) {\n  return <div><div>{children}</div><div className="backdrop-blur-md"><KernelAttemptHost /></div></div>;\n}',
    'apps/web/src/kernel/KernelLessonOutlineFrame.tsx': 'export function KernelLessonOutlineFrame({ children }: { children: unknown }) {\n  return <div className="perspective-distant">{children}</div>;\n}',
    'apps/web/src/kernel/KernelAttemptWorkspace.tsx': 'export function KernelAttemptWorkspace() {\n  return <div className="relative backdrop-blur-sm transform" />;\n}',
    'apps/web/src/components/patterns/QuestionPillStrip.tsx': 'export function QuestionPillStrip() {\n  return <button type="button" className="border bg-card hover:brightness-95">1</button>;\n}',
  });
  try {
    const { nodeRes, goRes } = assertBothStacksReject(badV3Tmp, [
      /apps\/web\/src\/components\/patterns\/QuestionPillStrip\.tsx:2 \[INK_ANCESTOR_COORDINATE_TRAP\].*hover:brightness-95/,
      /apps\/web\/src\/kernel\/KernelAttemptHost\.tsx:2 \[INK_ANCESTOR_COORDINATE_TRAP\].*contain-paint/,
      /apps\/web\/src\/kernel\/KernelAttemptHost\.tsx:2 \[INK_ANCESTOR_COORDINATE_TRAP\].*translate-x-2/,
      /apps\/web\/src\/kernel\/KernelAttemptHost\.tsx:2 \[INK_ANCESTOR_COORDINATE_TRAP\].*inline style property "scale"/,
      /apps\/web\/src\/kernel\/KernelAttemptHost\.tsx:2 \[INK_ANCESTOR_COORDINATE_TRAP\].*inline style property "translate"/,
      /apps\/web\/src\/kernel\/KernelAttemptHost\.tsx:2 \[INK_ANCESTOR_COORDINATE_TRAP\].*inline style property "rotate"/,
      /apps\/web\/src\/kernel\/KernelAttemptHost\.tsx:2 \[INK_ANCESTOR_COORDINATE_TRAP\].*inline style property "perspective"/,
      /apps\/web\/src\/kernel\/KernelAttemptHost\.tsx:2 \[INK_ANCESTOR_COORDINATE_TRAP\].*inline style property "willChange"/,
      /apps\/web\/src\/kernel\/KernelAttemptWorkspace\.tsx:2 \[INK_ANCESTOR_COORDINATE_TRAP\].*backdrop-blur-sm/,
      /apps\/web\/src\/kernel\/KernelAttemptWorkspace\.tsx:2 \[INK_ANCESTOR_COORDINATE_TRAP\].*transform/,
      /apps\/web\/src\/portals\/personal\/PersonalLearningWorkspace\.tsx:2 \[INK_ANCESTOR_COORDINATE_TRAP\].*backdrop-blur-md/,
      /apps\/web\/src\/kernel\/KernelLessonOutlineFrame\.tsx:2 \[INK_ANCESTOR_COORDINATE_TRAP\].*perspective-distant/,
    ]);

    const extractInkTraps = (stderr) =>
      stderr
        .split('\n')
        .filter((l) => l.includes('[INK_ANCESTOR_COORDINATE_TRAP]'))
        .map((l) => l.trim());
    assert.deepEqual(
      extractInkTraps(goRes.stderr),
      extractInkTraps(nodeRes.stderr),
      'Go oc-guard and Node check-deps must report identical V3 INK_ANCESTOR_COORDINATE_TRAP lines in identical order',
    );
  } finally {
    fs.rmSync(badV3Tmp, { recursive: true, force: true });
  }
});

test('PR-10 dual-stack 10 structural redlines positive & negative parity: Go 1.19 oc-guard and Node check-deps align 100% character-for-character', () => {
  const cleanTmp = makeTempRoot({
    'apps/server/src/v3-app.ts': "import { checkCsrfRequest } from './http-boundary.js';\nexport const mount = (app: { use: (p: string, fn: (c: { req: { raw: Request } }) => unknown) => void }) => app.use('*', (c) => checkCsrfRequest(c.req.raw));\n",
    'apps/server/src/http-boundary.ts': [
      "function requiresCsrfCheck(m: string, p: string) { return m !== 'GET' || p === '/api/teacher/backup/download'; }",
      'export function checkCsrfRequest(req: Request) {',
      '  const p = new URL(req.url).pathname;',
      '  if (!requiresCsrfCheck(req.method, p)) return { allowed: true };',
      "  if (p === '/mcp' || p === '/mcp/student' || p === '/mcp/personal' || p === '/api/teacher/backup/ops-snapshot') return { allowed: true };",
      "  return req.headers.get('sec-fetch-site') === 'cross-site' ? { allowed: false, status: 403 } : { allowed: true };",
      '}',
      'export const parseBody = (r: Request) => r.json();',
    ].join('\n'),
    'apps/server/src/host-blob-erasure.ts': [
      "export const ERASURE_REGISTERED_TABLES = Object.freeze(['host_students', 'runs']);",
      "export const ERASURE_EXEMPT_TABLES = Object.freeze({ erasure_ledger: 'monotonic tombstone ledger' });",
    ].join('\n'),
    'apps/server/src/demo-routes.ts': [
      'export function ensureDemoSchema() {}',
      'export function mountDemoRoutes(app: { get: (p: string, fn: (c: { json: (x: unknown) => unknown }) => unknown) => void }, engine: { getPrincipalOpaqueId: () => string }) {',
      '  ensureDemoSchema();',
      "  app.get('/api/demo', (c) => c.json({ id: engine.getPrincipalOpaqueId() }));",
      '}',
    ].join('\n'),
    'apps/server/src/offline-backup.ts': "import fs from 'node:fs';\nexport const snap = (dbPath: string, dst: string) => fs.copyFileSync(dbPath, dst);\n",
    'apps/server/src/blob-stage.ts': "import fs from 'node:fs';\nexport const stageAsset = (sourcePath: string, stagedPath: string) => fs.copyFileSync(sourcePath, stagedPath);\n",
    'apps/web/src/lib/scoped-web-storage.ts': "export const saveScoped = () => window.localStorage.setItem('dock', '1');\n",
    'apps/web/src/kernel/block-host-scheduler.ts': "export const bind = (fn: () => void) => window.addEventListener('scroll', fn, { passive: true });\n",
    'apps/web/src/kernel/LocalScrollBox.tsx': "export const bindEl = (el: HTMLElement, fn: () => void) => el.addEventListener('scroll', fn);\n",
    'apps/web/src/kernel/SafeCanvas.tsx': "export function probeCanvas() { const c = document.createElement('canvas'); try { return c.getContext('2d'); } finally { c.width = 0; c.height = 0; } }\n",
    'apps/web/src/kernel/SafeAttempt.test.tsx': "import { vi } from 'vitest';\nvi.mock('./other-helper.js');\n",
  });
  try {
    assertBothStacksPass(cleanTmp);
  } finally {
    fs.rmSync(cleanTmp, { recursive: true, force: true });
  }

  const badTmp = makeTempRoot({
    'apps/server/src/v3-app.ts': "export const boot = (app: { use: (p: string, fn: () => void) => void }) => app.use('*', () => {});\n",
    'apps/server/src/http-boundary.ts': [
      'export function checkCsrfRequest(req: Request) {',
      "  if (new URL(req.url).pathname === '/api/rogue-csrf-hole') return { allowed: true };",
      "  return req.headers.get('sec-fetch-site') === 'cross-site' ? { allowed: false } : { allowed: true };",
      '}',
    ].join('\n'),
    'apps/server/src/host-blob-erasure.ts': 'export const ERASURE_REGISTERED_TABLES = Object.freeze([]);\n',
    'apps/server/src/bad-routes.ts': [
      'import fs from "node:fs";',
      'export function ensureBadSchema() {}',
      'async function handleExtra() { ensureBadSchema(); }',
      'export function mountBadRoutes(app: { get: (p: string, fn: (c: { req: Request }) => unknown) => void; post: (p: string, fn: (c: { req: Request }) => unknown) => void }, k: { resolveActorOpaqueId: () => string; executeCommand: () => void }) {',
      "  app.post('/api/raw', async (c) => { ensureBadSchema(); fs.copyFileSync('live.db-wal', 'bak'); return c.req.json(); });",
      "  app.get('/api/mut', () => { k.resolveActorOpaqueId(); k.executeCommand(); return handleExtra(); });",
      '}',
    ].join('\n'),
    'apps/server/src/bad-auth-service.ts': [
      'export class BadAuthService {',
      '  async authorizeRun(k: { withSynchronousPersistence: (fn: () => void) => void }) {',
      '    k.withSynchronousPersistence(() => {});',
      '  }',
      '}',
    ].join('\n'),
    'apps/web/src/kernel/RogueDraft.ts': [
      'export function saveRogue(fn: () => void) {',
      "  window.localStorage.setItem('draft', 'x');",
      "  window.sessionStorage.setItem('k', 'v');",
      "  window.addEventListener('scroll', fn);",
      '}',
    ].join('\n'),
    'apps/web/src/kernel/KernelAiCompanionDock.tsx': [
      'export function retiredExemptionCheck() {',
      "  localStorage['setItem']('dock', '1');",
      "  sessionStorage['setItem']('k', 'v');",
      '}',
    ].join('\n'),
    'apps/server/src/bad-v22-copy.ts': "import fs from 'node:fs';\nexport const badCopy = (workspacePath: string, dst: string) => fs.copyFileSync(workspacePath, dst);\n",
    'apps/web/src/kernel/LeakyCanvas.tsx': "export const Leaky = () => <canvas data-slot='leak' />;\n",
    'apps/web/src/kernel/HollowAttempt.test.tsx': [
      "import { vi } from 'vitest';",
      "vi.mock('@/kernel/KernelAttemptHost');",
      "vi.mock('./KernelAttemptWorkspace.tsx');",
    ].join('\n'),
  });
  try {
    const { nodeRes, goRes } = assertBothStacksReject(badTmp, [
      /apps\/server\/src\/v3-app\.ts:1:76 \[CSRF_ROUTE_BYPASS\]/,
      /apps\/server\/src\/http-boundary\.ts:2:37 \[CSRF_ROUTE_BYPASS\].*\/api\/rogue-csrf-hole/,
      /apps\/server\/src\/host-blob-erasure\.ts:1:1 \[UNREGISTERED_ERASURE_TABLE\]/,
      /apps\/server\/src\/bad-auth-service\.ts:3:7 \[READ_PATH_SYNC_MUTATION\].*withSynchronousPersistence\(\)/,
      /apps\/server\/src\/bad-routes\.ts:5:110 \[RAW_BODY_PARSE_BYPASS\].*\.json\(\)/,
      /apps\/server\/src\/bad-routes\.ts:5:61 \[RAW_DB_COPYFILESYNC\]/,
      /apps\/server\/src\/bad-v22-copy\.ts:2:67 \[RAW_DB_COPYFILESYNC\]/,
      /apps\/server\/src\/bad-routes\.ts:3:32 \[HOT_PATH_SCHEMA_INIT\].*ensureBadSchema\(\)/,
      /apps\/server\/src\/bad-routes\.ts:5:39 \[HOT_PATH_SCHEMA_INIT\].*ensureBadSchema\(\)/,
      /apps\/server\/src\/bad-routes\.ts:6:33 \[READ_PATH_SYNC_MUTATION\].*resolveActorOpaqueId\(\)/,
      /apps\/server\/src\/bad-routes\.ts:6:59 \[READ_PATH_SYNC_MUTATION\].*executeCommand\(\)/,
      /apps\/web\/src\/kernel\/HollowAttempt\.test\.tsx:2:1 \[HOLLOW_ATTEMPT_MOCK\].*KernelAttemptHost/,
      /apps\/web\/src\/kernel\/HollowAttempt\.test\.tsx:3:1 \[HOLLOW_ATTEMPT_MOCK\].*KernelAttemptWorkspace/,
      /apps\/web\/src\/kernel\/LeakyCanvas\.tsx:1:28 \[CANVAS_GPU_LEAK\]/,
      /apps\/web\/src\/kernel\/KernelAiCompanionDock\.tsx:2:3 \[KERNEL_LOCALSTORAGE_WRITE\] Forbidden localStorage\.setItem\(\) in kernel workspace module apps\/web\/src\/kernel\/KernelAiCompanionDock\.tsx\./,
      /apps\/web\/src\/kernel\/KernelAiCompanionDock\.tsx:3:3 \[KERNEL_LOCALSTORAGE_WRITE\] Forbidden sessionStorage\.setItem\(\) in kernel workspace module apps\/web\/src\/kernel\/KernelAiCompanionDock\.tsx\./,
      /apps\/web\/src\/kernel\/RogueDraft\.ts:2:10 \[KERNEL_LOCALSTORAGE_WRITE\] Forbidden localStorage\.setItem\(\) in kernel workspace module apps\/web\/src\/kernel\/RogueDraft\.ts\./,
      /apps\/web\/src\/kernel\/RogueDraft\.ts:3:10 \[KERNEL_LOCALSTORAGE_WRITE\] Forbidden sessionStorage\.setItem\(\) in kernel workspace module apps\/web\/src\/kernel\/RogueDraft\.ts\./,
      /apps\/web\/src\/kernel\/RogueDraft\.ts:4:3 \[DIRECT_WINDOW_SCROLL_LISTENER\]/,
    ]);

    const normLines = (stderr) => stderr.split('\n').map((l) => l.trim()).filter(Boolean);
    assert.deepEqual(
      normLines(goRes.stderr),
      normLines(nodeRes.stderr),
      'Go 1.19 oc-guard and Node check-deps must emit byte-identical lines in identical order for all 10 redlines',
    );
  } finally {
    fs.rmSync(badTmp, { recursive: true, force: true });
  }
});
