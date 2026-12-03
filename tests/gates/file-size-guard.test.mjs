import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const guard = fileURLToPath(new URL('../../scripts/file-size-guard.mjs', import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ownclass-file-size-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, data) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  };
  const baseline = entries => write('scripts/file-size-baseline.json', JSON.stringify(entries));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  baseline({});
  return {
    root, write, baseline,
    run: () => spawnSync(process.execPath, [guard], { cwd: root, encoding: 'utf8' }),
  };
}

test('counts physical lines for tracked and new source with exact advisory and blocking thresholds', t => {
  const { root, write, run } = fixture(t);
  write('src/模块.ts', 'x\r\n'.repeat(400));
  execFileSync('git', ['add', '--', 'src/模块.ts'], { cwd: root });
  const soft = run();
  assert.equal(soft.status, 0, soft.stderr);
  assert.match(soft.stdout, /0 above 400/);
  write('src/模块.ts', 'x\r\n'.repeat(400) + 'x');
  write('src/new.mjs', 'x\n'.repeat(1000));
  const allowed = run();
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /2 above 400/);
  write('src/new.mjs', 'x\n'.repeat(1000) + 'x');
  const blocked = run();
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /src\/new\.mjs has 1001 lines \(limit 1000\)/);
  rmSync(join(root, 'src/new.mjs'));
  rmSync(join(root, 'src/模块.ts'));
  assert.equal(run().status, 0);
});

test('legacy files can shrink and leave the baseline but cannot grow back', t => {
  const { write, baseline, run } = fixture(t);
  const path = 'src/legacy.tsx';
  const source = n => write(path, 'x\n'.repeat(n));
  baseline({ [path]: 1200 });
  source(1200);
  assert.equal(run().status, 0);
  source(1201);
  assert.match(run().stderr, /1201 lines \(limit 1200\)/);
  source(1100);
  assert.match(run().stderr, /reduce baseline from 1200 to 1100/);
  baseline({ [path]: 1100 });
  assert.equal(run().status, 0);
  source(1101);
  assert.equal(run().status, 1);
  source(1000);
  assert.match(run().stderr, /remove obsolete entry/);
  baseline({});
  assert.equal(run().status, 0);
});

test('exempts tests, fixtures, generated outputs and ignored build artifacts', t => {
  const { write, run } = fixture(t);
  const large = 'x\n'.repeat(1001);
  write('.gitignore', 'dist/\n');
  for (const path of ['src/feature.spec.tsx', 'tests/e2e/check.mjs', 'src/fixtures/data.ts',
    'src/generated/types.ts', 'src/types.d.ts', 'dist/app.js']) {
    write(path, large);
  }
  write('src/client.ts', '// @generated\n' + large);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /0 source files/);
});
