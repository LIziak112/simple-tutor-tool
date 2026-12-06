import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { applyUpdatePackage, createZipBuffer, previewUpdatePackage } from '../../ops/zip-and-patch.mjs';
import { createOpsHttpServer } from '../../ops/ops-server.mjs';
import { deleteBackup, listBackups, runHotBackup, verifyBackupIntegrity } from '../../ops/hot-backup.mjs';

function readTree(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const file = path.join(root, relative);
    return [relative, fs.statSync(file).isDirectory() ? null : fs.readFileSync(file)];
  });
}

test('legacy ops restore rejects a valid snapshot before touching storage or the service', async t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-ops-restore-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.cpSync(new URL('../../ops/', import.meta.url), path.join(project, 'ops'), { recursive: true });
  const config = {
    dataDir: './data-v3', adminIds: ['fixture'], opsBindHost: '127.0.0.1',
    opsAccessToken: 'test-operator-token', autoBackup: { enabled: false },
  };
  const dataDir = path.join(project, config.dataDir);
  fs.mkdirSync(path.join(dataDir, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'shared', 'lesson.md'), '# Sample lesson');
  fs.writeFileSync(path.join(dataDir, 'secret.key'), 'ops-backup-fixture-key-for-test-only');
  const host = createOwnClassV3Server({ databasePath: path.join(dataDir, 'ownclass.db'),
    blobDir: path.join(dataDir, 'blobs'), backupDir: path.join(dataDir, 'backups') });
  host.close();
  const backup = await runHotBackup(project, config);
  assert.equal(backup.fileCount, 6);
  assert.equal(verifyBackupIntegrity(project, backup.backupId).ok, true);
  fs.writeFileSync(path.join(project, 'ops-data', 'ops-config.json'), JSON.stringify(config));

  const { server, supervisor } = createOpsHttpServer({ projectRoot: project, forceRequireAuth: true });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  try {
    const isRunning = t.mock.method(supervisor, 'isRunning', () => true);
    const stopService = t.mock.method(supervisor, 'stopService', async () => {});
    const startService = t.mock.method(supervisor, 'startService', async () => {});
    const before = readTree(project);

    const cli = (...args) => spawnSync(process.execPath, ['ops/cli.mjs', ...args], {
      cwd: project, encoding: 'utf8', timeout: 15_000,
    });
    const list = cli('list-backups');
    assert.equal(list.status, 0, list.stderr);
    assert.ok(list.stdout.includes(backup.backupId));
    const refusal = /教师端「设置 → 备份与恢复」/;
    const restore = cli('restore', backup.backupId);
    assert.equal(restore.status, 1, restore.stderr);
    assert.match(restore.stderr, refusal);
    assert.deepEqual(readTree(project), before);

    const response = await fetch(`http://127.0.0.1:${server.address().port}/ops-api/backups/restore`, {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:' + server.address().port, authorization: `Bearer ${config.opsAccessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ backupId: backup.backupId }),
    });
    assert.equal(response.status, 404);
    assert.deepEqual(readTree(project), before);
    assert.equal(isRunning.mock.callCount(), 0);
    assert.equal(stopService.mock.callCount(), 0);
    assert.equal(startService.mock.callCount(), 0);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('first-run CLI rejects restore before initializing ops configuration', t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-ops-first-run-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.cpSync(new URL('../../ops/', import.meta.url), path.join(project, 'ops'), { recursive: true });
  const shared = path.join(project, 'data-v3', 'shared');
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'lesson.md'), '# Sample lesson');

  const cli = (...args) => spawnSync(process.execPath, ['ops/cli.mjs', ...args], {
    cwd: project, encoding: 'utf8', timeout: 15_000,
  });
  const before = readTree(project);
  for (const args of [['restore', 'backup-synthetic'], ['restore']]) {
    const result = cli(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /教师端「设置 → 备份与恢复」/);
    assert.deepEqual(fs.readdirSync(project).sort(), ['data-v3', 'ops']);
    assert.deepEqual(readTree(project), before);
  }

  const backup = cli('backup');
  assert.equal(backup.status, 1, 'an uninitialized directory cannot produce a restorable site backup');
  assert.equal(fs.existsSync(path.join(project, 'ops-data', 'backups')), false);
});

test('local console requires a session, same-origin writes, bounded browse roots and validated settings', async t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-ops-session-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.mkdirSync(path.join(project, 'ops', 'ui'), { recursive: true });
  fs.copyFileSync(new URL('../../ops/ui/index.html', import.meta.url), path.join(project, 'ops', 'ui', 'index.html'));
  fs.mkdirSync(path.join(project, 'data-v3'));
  const { server, supervisor } = createOpsHttpServer({ projectRoot: project });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const request = (path, options) => fetch(origin + path, options);
  assert.equal((await request('/ops-api/status')).status, 401);
  const page = await request('/');
  const cookie = page.headers.get('set-cookie').split(';')[0];
  const headers = { origin, cookie, 'content-type': 'application/json' };
  const write = (config, over = {}) => request('/ops-api/config', { method: 'POST', headers: { ...headers, ...over }, body: JSON.stringify(config) });
  assert.equal((await request('/ops-api/status', { headers })).status, 200);
  assert.equal((await write({ mode: 'prod', dataDir: './data-v3' })).status, 200);
  assert.equal((await write({ mode: 'prod' }, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await write({ mode: 'prod' }, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await write({ lastRunAt: null })).status, 400);
  assert.equal((await request('/ops-api/fs/browse?dir=' + encodeURIComponent(project), { headers })).status, 400);
  for (let i = 0; i < 5; i++) {
    assert.equal((await request('/ops-api/login', { method: 'POST', headers, body: '{"token":"invalid"}' })).status, 401);
  }
  assert.equal((await request('/ops-api/login', { method: 'POST', headers, body: JSON.stringify({ token: supervisor.config.opsAccessToken }) })).status, 429);
});

test('ops update preview permits ordinary edits and protects all locked inputs and the updater', t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-patch-policy-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const manifest = fs.readFileSync(new URL('../../LOCKED_MANIFEST.sha256', import.meta.url), 'utf8');
  fs.writeFileSync(path.join(project, 'LOCKED_MANIFEST.sha256'), manifest);
  const preview = file => previewUpdatePackage(project, 'fixture.zip', createZipBuffer([{ relPath: file, data: Buffer.from('test') }]));
  assert.equal(preview('apps/example.ts').canApply, true);
  const lockedFiles = manifest.trim().split(/\r?\n/).map(line => line.split('  ')[1]);
  for (const file of ['ops/ops-server.mjs', 'LOCKED_MANIFEST.sha256', ...lockedFiles]) {
    assert.throws(() => preview(file), /受保护/, file);
  }
});

test('ops console tolerates malformed sibling cookies, rejects concurrent background tasks with 409, and updates browse roots dynamically', async t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-ops-resilience-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.mkdirSync(path.join(project, 'ops', 'ui'), { recursive: true });
  fs.copyFileSync(new URL('../../ops/ui/index.html', import.meta.url), path.join(project, 'ops', 'ui', 'index.html'));
  fs.mkdirSync(path.join(project, 'data-v3'), { recursive: true });
  const customDataDir = path.join(project, 'data-v3-custom');
  fs.mkdirSync(path.join(customDataDir, 'nested'), { recursive: true });

  const { server, supervisor } = createOpsHttpServer({ projectRoot: project });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;

  // Malformed sibling cookie must not crash "/" or "/ops-api/status"
  const page = await fetch(origin + '/', { headers: { cookie: 'bad_neighbor=100%' } });
  assert.equal(page.status, 200);
  const sessCookie = page.headers.get('set-cookie').split(';')[0];
  const headers = { origin, cookie: `bad_neighbor=100%; ${sessCookie}`, 'content-type': 'application/json' };
  assert.equal((await fetch(origin + '/ops-api/status', { headers })).status, 200);

  // Active background task must return 409 on /ops-api/tasks/install and /ops-api/tasks/build
  supervisor.activeTask = 'build-full';
  try {
    const conflictInstall = await fetch(origin + '/ops-api/tasks/install', { method: 'POST', headers, body: '{}' });
    assert.equal(conflictInstall.status, 409);
    const conflictBuild = await fetch(origin + '/ops-api/tasks/build', { method: 'POST', headers, body: '{"fastBackendOnly":true}' });
    assert.equal(conflictBuild.status, 409);
  } finally {
    supervisor.activeTask = null;
  }

  // Updating dataDir via /ops-api/config must immediately allow browsing the new dataDir
  const updateCfg = await fetch(origin + '/ops-api/config', {
    method: 'POST',
    headers,
    body: JSON.stringify({ dataDir: './data-v3-custom' }),
  });
  assert.equal(updateCfg.status, 200);
  const browseCustom = await fetch(origin + '/ops-api/fs/browse?dir=' + encodeURIComponent(customDataDir), { headers });
  assert.equal(browseCustom.status, 200);
  const browseJson = await browseCustom.json();
  assert.equal(browseJson.ok, true);
});

test('ops patcher rolls back partial writes on read-only file failure, rejects oversized zip entries, and refuses symlink backup deletion', t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-patch-rollback-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-outside-target-'));
  const readonlyFile = path.join(project, 'apps', 'readonly.txt');
  t.after(() => {
    try { fs.chmodSync(readonlyFile, 0o644); } catch {}
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  const manifest = fs.readFileSync(new URL('../../LOCKED_MANIFEST.sha256', import.meta.url), 'utf8');
  fs.writeFileSync(path.join(project, 'LOCKED_MANIFEST.sha256'), manifest);
  fs.mkdirSync(path.join(project, 'apps'), { recursive: true });

  const firstFile = path.join(project, 'apps', 'first.txt');
  fs.writeFileSync(firstFile, 'original-first', 'utf8');
  fs.writeFileSync(readonlyFile, 'original-readonly', 'utf8');
  fs.chmodSync(readonlyFile, 0o444);

  const partialZip = createZipBuffer([
    { relPath: 'apps/first.txt', data: Buffer.from('mutated-first', 'utf8') },
    { relPath: 'apps/readonly.txt', data: Buffer.from('mutated-readonly', 'utf8') },
  ]);
  assert.throws(() => applyUpdatePackage(project, 'partial.zip', partialZip));
  assert.equal(fs.readFileSync(firstFile, 'utf8'), 'original-first');
  assert.equal(fs.readFileSync(readonlyFile, 'utf8'), 'original-readonly');
  assert.equal(fs.statSync(readonlyFile).mode & 0o777, 0o444);
  const rollbackRoot = path.join(project, 'ops-data', 'rollback');
  assert.deepEqual(fs.existsSync(rollbackRoot) ? fs.readdirSync(rollbackRoot) : [], []);

  // Oversized single entry (> 64 MiB uncompressed) must be rejected during ZIP parsing
  const oversizedZip = createZipBuffer([
    { relPath: 'apps/oversized.bin', data: Buffer.alloc(64 * 1024 * 1024 + 1024) },
  ]);
  assert.throws(() => previewUpdatePackage(project, 'oversized.zip', oversizedZip), /上限|大小|长度/);

  // Symlink inside ops-data/backups must neither be listed nor deleted
  const backupsRoot = path.join(project, 'ops-data', 'backups');
  fs.mkdirSync(backupsRoot, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'backup-manifest.json'), JSON.stringify({
    backupId: 'backup-symlink_trap',
    createdAt: '2026-12-05T00:00:00.000Z',
    trigger: 'manual',
    fileCount: 1,
    totalBytes: 10,
  }));
  const symlinkPath = path.join(backupsRoot, 'backup-symlink_trap');
  fs.symlinkSync(outsideDir, symlinkPath, 'dir');

  assert.deepEqual(listBackups(project), []);
  assert.throws(() => deleteBackup(project, 'backup-symlink_trap'));
  assert.equal(fs.existsSync(path.join(outsideDir, 'backup-manifest.json')), true);
});
