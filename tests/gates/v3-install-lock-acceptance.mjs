import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const baseline = 'c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8';
const manifest = 'LOCKED_MANIFEST.sha256';
const [mode = 'patched', revision = mode === 'baseline' ? baseline : 'HEAD'] = process.argv.slice(2);
assert.ok(['baseline', 'patched'].includes(mode), 'usage: node tests/gates/v3-install-lock-acceptance.mjs [baseline|patched] [revision]');

const tmp = mkdtempSync(join(tmpdir(), 'ownclass-v3-acceptance-'));
const env = { ...process.env, npm_config_cache: join(tmp, 'npm-cache') };
delete env.CCR_APPROVED;
delete env.NODE_PATH;
delete env.NODE_OPTIONS;
delete env.OWNCLASS_SQLITE_ADDON;

function run(command, args, cwd, { status = 0, quiet = false } = {}) {
  if (!quiet) console.log('$', command, ...args, '(cwd:', cwd + ')');
  const windowsNpm = process.platform === 'win32' && command === 'npm';
  const result = spawnSync(
    windowsNpm ? 'cmd.exe' : command,
    windowsNpm ? ['/d', '/c', ['npm', ...args].join(' ')] : args,
    { cwd, env, maxBuffer: 8 * 1024 * 1024 },
  );
  assert.ifError(result.error);
  if (!quiet || status !== result.status) {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
  }
  assert.equal(result.status, status, command + ' ' + args.join(' '));
  return result;
}

function gitText(cwd, args, options) {
  return run('git', args, cwd, options).stdout.toString('utf8').trim();
}

function npm(cwd, args, status) {
  const result = run('npm', args, cwd, { status });
  return Buffer.concat([result.stdout, result.stderr]).toString('utf8');
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function clone(root, name, revision, autocrlf) {
  const cwd = join(tmp, name);
  run('git', ['clone', '--local', '--no-hardlinks', '--no-checkout', '-c', 'core.autocrlf=' + autocrlf, root, cwd], root);
  run('git', ['checkout', '--detach', revision], cwd);
  assert.equal(gitText(cwd, ['status', '--porcelain']), '', 'clone must be clean');
  assert.equal(existsSync(join(cwd, 'node_modules')), false, 'clone must start without dependencies');
  return cwd;
}

function checkLockBytes(root, lf, crlf, revision, baselineRun) {
  const sentinel = 'AGENTS.md';
  assert.equal(readFileSync(join(lf, sentinel)).includes('\r\n'), false);
  assert.ok(readFileSync(join(crlf, sentinel)).includes('\r\n'), 'CRLF checkout must contain actual CRLF bytes');
  for (const cwd of [lf, crlf]) {
    run('git', ['ls-files', '--eol', '--', sentinel, 'scripts/check-locked-manifest.mjs'], cwd);
  }

  const originalManifest = run('git', ['show', baseline + ':' + manifest], root, { quiet: true }).stdout;
  assert.deepEqual(run('git', ['show', revision + ':' + manifest], root, { quiet: true }).stdout, originalManifest);
  const lines = originalManifest.toString('utf8').trim().split('\n');
  assert.equal(lines.length, 32);
  for (const line of lines) {
    const [expected, file] = line.split('  ');
    const blob = run('git', ['show', revision + ':' + file], root, { quiet: true }).stdout;
    const lfBytes = readFileSync(join(lf, file));
    const crlfBytes = readFileSync(join(crlf, file));
    assert.equal(hash(blob), expected, 'Git blob: ' + file);
    assert.deepEqual(lfBytes, blob, 'LF bytes: ' + file);
    if (baselineRun) {
      assert.ok(crlfBytes.includes('\r\n'), 'expected baseline CRLF: ' + file);
      assert.notEqual(hash(crlfBytes), expected, 'expected baseline byte mismatch: ' + file);
      assert.deepEqual(Buffer.from(crlfBytes.toString('utf8').replaceAll('\r\n', '\n')), blob, 'baseline LF-normalized bytes: ' + file);
    } else {
      assert.deepEqual(crlfBytes, blob, 'CRLF-configured checkout locked bytes: ' + file);
      for (const cwd of [lf, crlf]) {
        assert.equal(gitText(cwd, ['check-attr', 'eol', '--', file], { quiet: true }), file + ': eol: lf');
      }
    }
  }
  console.log('227-BYTES git=32/32 LF=32/32 CRLF raw=' + (baselineRun ? '0/32; normalized=32/32' : '32/32; locked paths forced LF'));

  npm(lf, ['run', 'gate:lock']);
  if (baselineRun) {
    const output = npm(crlf, ['run', 'gate:lock'], 1);
    assert.equal((output.match(/Modified locked file:/g) ?? []).length, 32);
    console.log('227-RED: all 32 CRLF files rejected');
    return;
  }
  npm(crlf, ['run', 'gate:lock']);
  console.log('227-GREEN: direct gate passed in both clean checkouts');
  const file = 'packages/kernel-core/src/contracts.ts';
  const path = join(crlf, file);
  const original = readFileSync(path);
  try {
    writeFileSync(path, Buffer.concat([original, Buffer.from('\nexport const changedForLockTest = true;\n')]));
    const output = npm(crlf, ['run', 'gate:lock'], 1);
    assert.ok(output.includes('Modified locked file: ' + file));
    assert.equal((output.match(/Modified locked file:/g) ?? []).length, 1);
  } finally {
    writeFileSync(path, original);
  }
  npm(crlf, ['run', 'gate:lock']);
  assert.equal(gitText(crlf, ['status', '--porcelain']), '');
  console.log('227-NEG: substantive edit rejected, restored bytes accepted');
}

try {
  const root = gitText(process.cwd(), ['rev-parse', '--show-toplevel']);
  const ref = gitText(root, ['rev-parse', '--verify', revision + '^{commit}']);
  const baselineRun = mode === 'baseline';
  console.log('platform=' + process.platform, 'arch=' + process.arch, 'node=' + process.version, 'mode=' + mode);
  assert.equal(process.version, 'v24.19.0');
  assert.equal(npm(root, ['--version']).trim().split(/\r?\n/)[0], '11.17.0');
  const lf = clone(root, 'lf', ref, 'false');
  const crlf = clone(root, 'crlf', ref, 'true');
  const packageLock = join(lf, 'package-lock.json');
  const originalLock = readFileSync(packageLock);
  const { packages } = JSON.parse(originalLock);
  const rootPackage = JSON.parse(readFileSync(join(lf, 'package.json'), 'utf8'));
  const adapter = 'packages/better-sqlite3';
  const link = packages['node_modules/better-sqlite3'];
  assert.ok(rootPackage.workspaces.includes('packages/*'));
  assert.deepEqual(packages[''].workspaces, rootPackage.workspaces);
  assert.equal(JSON.parse(readFileSync(join(lf, adapter, 'package.json'))).version, '13.2.0');
  for (const workspace of Object.keys(packages).filter((key) => key && !key.includes('node_modules/'))) {
    assert.equal(existsSync(join(lf, workspace, 'node_modules')), false, 'preexisting workspace dependencies: ' + workspace);
  }

  if (baselineRun) {
    assert.match(link.resolved, /^https:\/\/registry\.npmjs\.org\/better-sqlite3\//);
    assert.equal(packages[adapter], undefined);
    console.log('226-GRAPH-RED lock entry:', link.resolved, 'workspace omitted');
    const output = npm(lf, ['ci', '--offline', '--no-audit', '--no-fund'], 1);
    assert.match(output, /code EUSAGE/);
    assert.match(output, /Missing: better-sqlite3@13\.2\.0 from lock file/);
  } else {
    assert.equal(rootPackage.dependencies['better-sqlite3'], 'file:' + adapter);
    assert.deepEqual(packages[''].dependencies, rootPackage.dependencies);
    assert.deepEqual(link, { resolved: adapter, link: true });
    assert.equal(packages[adapter].version, '13.2.0');
    console.log('226-GRAPH-GREEN lock entry:', JSON.stringify(link));
    npm(lf, ['ci', '--no-audit', '--no-fund']);
  }
  assert.deepEqual(readFileSync(packageLock), originalLock, 'npm ci must leave raw lock bytes unchanged');
  run('git', ['diff', '--exit-code', '--', 'package-lock.json'], lf);
  if (!baselineRun) console.log('226-INSTALL: empty-workspace npm ci passed with unchanged lock bytes');
  checkLockBytes(root, lf, crlf, ref, baselineRun);
  if (!baselineRun) {
    run(process.execPath, ['--test', 'tests/gates/sqlite-workspace-smoke.test.mjs'], lf);
    npm(lf, ['run', 'build']);
    npm(lf, ['run', 'gate:all']);
    run('git', ['diff', '--exit-code', '--', 'package-lock.json'], lf);
    console.log('W1-GATES: root build and gate:all passed after clean install');

    // Control only: leave the cleanly installed dependency tree in place and return to baseline.
    run('git', ['checkout', '--detach', baseline], lf);
    assert.ok(existsSync(join(lf, 'node_modules')));
    npm(lf, ['run', 'build']);
    npm(lf, ['run', 'gate:all']);
    console.log('226-CONTROL: baseline gates pass with dependencies already installed');
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
