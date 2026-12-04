import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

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

test('W-15 / V-18 negative proof: check-deps rejects horizontal cross-import between sibling extensions', () => {
  const tmp = makeTempRoot({
    'extensions/handwriting/src/bad.ts': `
      import { x } from '../../annotation/src/index.js';
      export const y = x;
    `,
    'extensions/annotation/src/index.ts': `export const x = 1;`,
  });
  try {
    const res = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', tmp], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, 'check-deps must exit non-zero on horizontal extension import');
    assert.match(res.stderr, /must not cross-import sibling extension/);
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

test('Rule 11 negative proof: check-deps rejects unauthorized index.ts/index.tsx barrel files (including retired answering/index.tsx) while allowing the 3 grandfathered barrels', () => {
  const allowedTmp = makeTempRoot({
    'apps/web/src/kernel/index.ts': `export const ok = 1;`,
    'apps/web/src/features/ink/engine/index.ts': `export const ok = 2;`,
    'apps/web/src/features/markdown/directives/index.tsx': `export const ok = 3;`,
  });
  try {
    const okRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', allowedTmp], { encoding: 'utf8' });
    assert.equal(okRes.status, 0, `grandfathered barrels should pass: ${okRes.stderr}`);
  } finally {
    fs.rmSync(allowedTmp, { recursive: true, force: true });
  }

  const blockedTmp = makeTempRoot({
    'apps/web/src/features/answering/index.tsx': `export const legacy = 1;`,
    'apps/web/src/features/ink/components/index.ts': `export * from './ink-evidence-canvas';`,
    'apps/web/src/components/ui/index.tsx': `export * from './button';`,
  });
  try {
    const badRes = spawnSync(process.execPath, [DEPS_SCRIPT, '--root', blockedTmp], { encoding: 'utf8' });
    assert.notEqual(badRes.status, 0, 'check-deps must reject retired or new barrel files in apps/web/src');
    assert.match(badRes.stderr, /apps\/web\/src\/features\/answering\/index\.tsx: unauthorized barrel file/);
    assert.match(badRes.stderr, /apps\/web\/src\/features\/ink\/components\/index\.ts: unauthorized barrel file/);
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
      '- Manifest: `LOCKED_MANIFEST.sha256`',
      '- Gate: `npm run gate:deps`',
    ].join('\n'),
    'packages/kernel-core/src/contracts.ts': 'export const ok = true;\n',
    'LOCKED_MANIFEST.sha256': '0000000000000000000000000000000000000000000000000000000000000000  contracts.ts\n',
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
