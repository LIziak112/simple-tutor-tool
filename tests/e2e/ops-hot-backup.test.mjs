import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createOpsHttpServer } from '../../ops/ops-server.mjs';
import { runHotBackup, verifyBackupIntegrity } from '../../ops/hot-backup.mjs';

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
  for (const name of ['ownclass.db', 'ownclass.authority.db', 'ownclass.annotation.db', 'ownclass.cognitive.db']) {
    const db = new DatabaseSync(path.join(dataDir, name));
    db.exec("CREATE TABLE synthetic_fixture (label TEXT); INSERT INTO synthetic_fixture VALUES ('fixture')");
    db.close();
  }
  const backup = await runHotBackup(project, config);
  assert.equal(backup.fileCount, 5);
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
      headers: { authorization: `Bearer ${config.opsAccessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ backupId: backup.backupId }),
    });
    assert.equal(response.status, 400);
    const result = await response.json();
    assert.equal(result.ok, false);
    assert.match(result.error, refusal);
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
  assert.equal(backup.status, 0, backup.stderr);
  const backupId = backup.stdout.match(/backup-[\d_-]+[a-f0-9]{4}/)?.[0];
  assert.ok(backupId, backup.stdout);
  const list = cli('list-backups');
  assert.equal(list.status, 0, list.stderr);
  assert.ok(list.stdout.includes(backupId), list.stdout);
  assert.equal(verifyBackupIntegrity(project, backupId).ok, true);
});
