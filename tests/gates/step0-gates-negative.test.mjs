import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = process.cwd();
const PURITY_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-purity.mjs');
const DEPS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-deps.mjs');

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
