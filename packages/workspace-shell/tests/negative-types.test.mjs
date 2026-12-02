import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = process.cwd();
const TSC_BIN = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

function runTscNegativeFixture(code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-neg-type-'));
  const file = path.join(dir, 'fixture.ts');
  const tsconfig = path.join(dir, 'tsconfig.json');
  fs.writeFileSync(file, code, 'utf8');
  fs.writeFileSync(
    tsconfig,
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        noEmit: true,
        skipLibCheck: true,
        baseUrl: REPO_ROOT,
        paths: {
          '@learning-kernel/core': ['packages/kernel-core/dist/index.d.ts'],
          '@ownclass/workspace-shell/core': ['packages/workspace-shell/dist/core/index.d.ts'],
        },
      },
      files: ['fixture.ts'],
    }),
    'utf8'
  );
  try {
    const res = spawnSync(process.execPath, [TSC_BIN, '--noEmit', '-p', tsconfig], { encoding: 'utf8' });
    if (res.error) throw res.error;
    return { status: res.status, output: (res.stdout || '') + (res.stderr || '') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('V-13 / W-2 negative type fixture: bare string passed as RunId triggers TS2345', () => {
  const res = runTscNegativeFixture(`
    import type { KernelEngine, ActorContext } from '@learning-kernel/core';
    declare const engine: KernelEngine;
    declare const actor: ActorContext;
    engine.getView(actor, 'bare_unbranded_run_id');
  `);
  assert.notEqual(res.status, 0);
  assert.match(res.output, /TS2345/);
});

test('W-2 negative type fixture: local_only mount context has NO commitDelivery (triggers TS2339)', () => {
  const res = runTscNegativeFixture(`
    import type { LocalOnlyMountContext } from '@ownclass/workspace-shell/core';
    declare const ctx: LocalOnlyMountContext<string>;
    ctx.commitDelivery({ draft: 'x', payloadSchemaVersion: 1 });
  `);
  assert.notEqual(res.status, 0);
  assert.match(res.output, /TS2339/);
});

test('W-2 negative type fixture: readonly function property catches incomplete writable-only plugin (triggers TS2322)', () => {
  const res = runTscNegativeFixture(`
    import type { WorkspaceToolDescriptor, SlotDeliveryMountContext } from '@ownclass/workspace-shell/core';
    import { PluginSemVerSchema } from '@ownclass/workspace-shell/core';

    type WritableOnly = Extract<SlotDeliveryMountContext<string>, { readonly mode: 'slot_delivery_writable' }>;
    const badRender = (ctx: WritableOnly): (() => void) => {
      void ctx.commitDelivery;
      return () => {};
    };

    const badPlugin: WorkspaceToolDescriptor<string> = {
      toolId: 'bad_hw',
      version: PluginSemVerSchema.parse('1.0.0'),
      payloadSchemaVersion: 1,
      draftFormatCodecId: 'codec.ink_strokes.v1',
      persistenceMode: 'slot_delivery',
      pairedArtifactDriverId: 'ownclass.ink',
      renderInstance: badRender,
    };
    void badPlugin;
  `);
  assert.notEqual(res.status, 0);
  assert.match(res.output, /TS2322/);
});
