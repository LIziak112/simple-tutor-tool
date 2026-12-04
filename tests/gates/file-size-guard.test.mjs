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
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  baseline({});
  return {
    root, write, baseline,
    run: () => spawnSync(process.execPath, [guard], { cwd: root, encoding: 'utf8' }),
  };
}

test('counts physical lines for tracked and new source with exact 500 advisory and 1000 blocking thresholds', t => {
  const { root, write, run } = fixture(t);
  write('src/模块.ts', 'x\r\n'.repeat(500));
  execFileSync('git', ['add', '--', 'src/模块.ts'], { cwd: root });
  const soft = run();
  assert.equal(soft.status, 0, soft.stderr);
  assert.match(soft.stdout, /0 above 500/);
  assert.doesNotMatch(soft.stdout, /\[Cohesion Self-Check\]/);

  write('src/模块.ts', 'x\r\n'.repeat(500) + 'x');
  write('src/new.mjs', 'x\n'.repeat(1000));
  const allowed = run();
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /2 above 500/);
  assert.match(allowed.stdout, /\[Cohesion Self-Check\]/);
  assert.match(allowed.stdout, /src\/模块\.ts \(501 lines\)/);
  assert.match(allowed.stdout, /src\/new\.mjs \(1000 lines\)/);
  assert.match(allowed.stdout, /保持单文件内聚/);

  write('src/new.mjs', 'x\n'.repeat(1000) + 'x');
  const blocked = run();
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /src\/new\.mjs has 1001 lines \(limit 1000\)/);
  assert.match(blocked.stderr, /严禁按行数腰斩/);

  rmSync(join(root, 'src/new.mjs'));
  rmSync(join(root, 'src/模块.ts'));
  assert.equal(run().status, 0);
});

test('emits Cohesion Self-Check only for current-round touched 501-1000 line files and suppresses untouched historical files', t => {
  const { root, write, run } = fixture(t);
  write('src/historical-cohesive.ts', 'x\n'.repeat(620));
  write('src/small.ts', 'export const a = 1;\n');
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['commit', '-m', 'seed historical'], { cwd: root });

  // Edit only a small file in the working tree -> historical 620-line file must NOT spam self-check
  write('src/small.ts', 'export const a = 2;\n');
  const quietRes = run();
  assert.equal(quietRes.status, 0, quietRes.stderr);
  assert.match(quietRes.stdout, /1 above 500/);
  assert.doesNotMatch(quietRes.stdout, /\[Cohesion Self-Check\]/);

  // Touch a new 540-line module -> self-check names only the newly touched file
  write('src/wizard-step.tsx', 'x\n'.repeat(540));
  const activeRes = run();
  assert.equal(activeRes.status, 0, activeRes.stderr);
  assert.match(activeRes.stdout, /2 above 500/);
  assert.match(activeRes.stdout, /src\/wizard-step\.tsx \(540 lines\)/);
  assert.doesNotMatch(activeRes.stdout, /historical-cohesive\.ts/);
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
