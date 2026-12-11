import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

async function launch(dir) {
  const env = { ...process.env, NODE_ENV: 'development', OWNCLASS_SECRET_KEY: '', OWNCLASS_DATA_DIR: dir, HOST: '127.0.0.1', PORT: '0' };
  delete env.PUBLIC_URL;
  const child = spawn(process.execPath, ['--input-type=module', '-e', "process.on('message',()=>process.emit('SIGTERM'));await import('./apps/server/dist/start.js');"], {
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const exit = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('startup timed out: ' + stderr)), 15000);
      child.stdout.on('data', chunk => { const match = chunk.toString().match(/http:\/\/127\.0\.0\.1:\d+/); if (match) { clearTimeout(timer); resolve(match[0]); } });
      child.once('exit', code => { clearTimeout(timer); reject(new Error('early exit ' + code + ': ' + stderr)); });
      child.once('error', error => { clearTimeout(timer); reject(error); });
    });
    return { url, get stderr() { return stderr; }, async close() { if (child.exitCode === null) child.send('shutdown'); await exit; } };
  } catch (error) {
    if (child.exitCode === null) child.kill();
    await exit;
    throw error;
  }
}

async function login(url, endpoint = 'login') {
  const response = await fetch(url + '/api/public/teacher/' + endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ loginName: 'startup-backup-admin', password: 'synthetic-password123' }) });
  assert.equal(response.status, endpoint === 'setup' ? 201 : 200, await response.clone().text());
  return response.headers.get('set-cookie').split(';')[0];
}

test('development backup and encrypted state retain their effective key across process restarts', { timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-backup-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let processServer = await launch(dir);
  let zip;
  try {
    const cookie = await login(processServer.url, 'setup');
    const backup = await fetch(processServer.url + '/api/teacher/backup/download', { headers: { cookie, 'sec-fetch-site': 'same-origin' } });
    assert.equal(backup.status, 200);
    zip = await backup.arrayBuffer();
  } finally { await processServer.close(); }
  processServer = await launch(dir);
  try {
    const cookie = await login(processServer.url);
    const form = new FormData();
    form.set('zip', new File([zip], 'fixture.zip', { type: 'application/zip' }));
    form.set('password', 'synthetic-password123');
    const restored = await fetch(processServer.url + '/api/teacher/backup/restore', { method: 'POST', headers: { cookie, origin: processServer.url }, body: form });
    assert.equal(restored.status, 200, await restored.clone().text());
    assert.equal((await restored.json()).data.sessionWarning, true);
  } finally { await processServer.close(); }
});

test('automatic backup size failure reports degraded backup without blocking an otherwise healthy server', { timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-backup-size-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'blobs'));
  const fd = fs.openSync(path.join(dir, 'blobs', 'large-fixture.bin'), 'w');
  try { fs.ftruncateSync(fd, 257 * 1024 * 1024); } finally { fs.closeSync(fd); }
  const processServer = await launch(dir);
  try {
    assert.equal((await fetch(processServer.url + '/api/public/health')).status, 200);
    assert.match(processServer.stderr, /Automatic backup failed/);
    const cookie = await login(processServer.url, 'setup');
    const response = await fetch(processServer.url + '/api/teacher/backup/download', { headers: { cookie, 'sec-fetch-site': 'same-origin' } });
    assert.equal(response.status, 413);
    assert.equal((await response.json()).error, 'BACKUP_TOO_LARGE');
  } finally { await processServer.close(); }
});
