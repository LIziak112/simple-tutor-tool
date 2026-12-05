import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TSC_BIN = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

const NEGATIVE_FIXTURES = {
  'f1_bare_run_id.ts': `
    import type { KernelEngine, ActorContext } from '@learning-kernel/core';
    declare const engine: KernelEngine;
    declare const actor: ActorContext;
    engine.getView(actor, 'bare_unbranded_run_id');
  `,
  'f2_local_only_no_commit.ts': `
    import type { LocalOnlyMountContext } from '@ownclass/workspace-shell/core';
    declare const ctx: LocalOnlyMountContext<string>;
    ctx.commitDelivery({ draft: 'x', payloadSchemaVersion: 1 });
  `,
  'f3_readonly_writable_only.ts': `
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
  `,
};

let cachedBatch = null;

function runBatchedNegativeTypeFixtures() {
  if (cachedBatch) return cachedBatch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-neg-types-'));
  try {
    const fileNames = Object.keys(NEGATIVE_FIXTURES);
    for (const [name, code] of Object.entries(NEGATIVE_FIXTURES)) {
      fs.writeFileSync(path.join(dir, name), code, 'utf8');
    }
    const tsconfig = path.join(dir, 'tsconfig.json');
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
        files: fileNames,
      }),
      'utf8',
    );
    const res = spawnSync(process.execPath, [TSC_BIN, '--noEmit', '--pretty', 'false', '-p', tsconfig], {
      cwd: dir,
      encoding: 'utf8',
    });
    if (res.error) throw res.error;
    const output = `${res.stdout || ''}\n${res.stderr || ''}`;
    const byFile = Object.fromEntries(fileNames.map((f) => [f, []]));
    for (const line of output.split(/\r?\n/)) {
      for (const f of fileNames) {
        if (line.includes(f)) byFile[f].push(line);
      }
    }
    cachedBatch = { status: res.status, output, byFile };
    return cachedBatch;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('V-13 / W-2 negative type fixture: bare string passed as RunId triggers TS2345', () => {
  const res = runBatchedNegativeTypeFixtures();
  assert.notEqual(res.status, 0);
  assert.match(res.byFile['f1_bare_run_id.ts'].join('\n'), /TS2345/);
});

test('W-2 negative type fixture: local_only mount context has NO commitDelivery (triggers TS2339)', () => {
  const res = runBatchedNegativeTypeFixtures();
  assert.notEqual(res.status, 0);
  assert.match(res.byFile['f2_local_only_no_commit.ts'].join('\n'), /TS2339/);
});

test('W-2 negative type fixture: readonly function property catches incomplete writable-only plugin (triggers TS2322)', () => {
  const res = runBatchedNegativeTypeFixtures();
  assert.notEqual(res.status, 0);
  assert.match(res.byFile['f3_readonly_writable_only.ts'].join('\n'), /TS2322/);
});
