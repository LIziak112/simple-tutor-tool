import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { once } from 'node:events';
import { runHotBackup, exportBackupAsZip } from '../../ops/hot-backup.mjs';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { cloneBlankV3DataDir, openFastV3Server } from '../harness/in-process-v3-server.mjs';
import { captureEnvKey } from './fixtures/expect-compat.mjs';
import { createLearningPackZip } from '../../apps/server/dist/learning-pack-zip.js';
import { CourseLearningService } from '../../apps/server/dist/course-learning-service.js';
import { HostBlobErasure } from '../../apps/server/dist/host-blob-erasure.js';

function useBackupTestSecret(t) {
  const restore = captureEnvKey('OWNCLASS_SECRET_KEY');
  process.env.OWNCLASS_SECRET_KEY = 'synthetic-backup-key-not-used-outside-tests';
  t.after(restore);
}

const INK_UNIT_MD = `---
kind: practice
unit: backup_ink_unit
title: Backup ink erasure fixture
---

::::question{id=q_ink type=solve difficulty=2}
Write a synthetic solution.
::::
`;
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function unpack(bytes) {
  const entries = new Map();
  let at = 0;
  while (bytes.readUInt32LE(at) === 0x04034b50) {
    const method = bytes.readUInt16LE(at + 8);
    const size = bytes.readUInt32LE(at + 18);
    const nameLength = bytes.readUInt16LE(at + 26);
    const extraLength = bytes.readUInt16LE(at + 28);
    const name = bytes.subarray(at + 30, at + 30 + nameLength).toString('utf8');
    const start = at + 30 + nameLength + extraLength;
    const compressed = bytes.subarray(start, start + size);
    entries.set(name, method === 8 ? zlib.inflateRawSync(compressed) : compressed);
    at = start + size;
  }
  return entries;
}

async function fixture(t, configure = () => {}) {
  useBackupTestSecret(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-teacher-backup-'));
  cloneBlankV3DataDir(dir, { dbFileName: 'ownclass.db', writeSecretFile: false });
  const options = { databasePath: path.join(dir, 'ownclass.db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups') };
  let server = openFastV3Server(options);
  configure(server);
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function register(endpoint, loginName) {
    const res = await server.app.request('http://localhost/api/public/teacher/' + endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ loginName, password: 'password123' }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    return { cookie: res.headers.get('set-cookie').split(';')[0], 'x-portal': 'teacher' };
  }
  const admin = await register('setup', 'backup-admin');
  const teacher = await register('register', 'backup-other');
  return {
    dir, admin, teacher, get server() { return server; },
    restart() { server.close(); server = openFastV3Server(options); },
    async whileStopped(fn) { server.close(); try { return await fn(); } finally { server = openFastV3Server(options); } },
    async call(url, headers = admin, body) {
      return server.app.request('http://localhost' + url, {
        headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      });
    },
    async restore(bytes, password = 'password123', headers = admin) {
      const form = new FormData(); form.set('password', password); form.set('zip', new File([bytes], 'backup.zip', { type: 'application/zip' }));
      const res = await server.app.request('http://localhost/api/teacher/backup/restore', { method: 'POST', headers, body: form });
      if (res.status === 200 && headers === admin) {
        const login = await server.app.request('http://localhost/api/public/teacher/login', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ loginName: 'backup-admin', password }),
        });
        if (login.status === 200) admin.cookie = login.headers.get('set-cookie').split(';')[0];
      }
      return res;
    },
  };
}

test('only an active instance backup operator can list, download or restore whole-instance data', async t => {
  const f = await fixture(t);
  for (const url of ['/api/teacher/backup/download', '/api/teacher/backup/snapshots']) {
    assert.equal((await f.call(url, {})).status, 401);
    const other = await f.call(url, f.teacher);
    assert.equal(other.status, 403, url);
    assert.equal((await other.json()).error, 'BACKUP_OPERATOR_REQUIRED');
  }
  assert.equal((await f.restore(Buffer.from('invalid'), 'password123', f.teacher)).status, 403);
  const res = await f.call('/api/teacher/backup/download');
  assert.equal(res.status, 200, await res.clone().text());
  assert.match(res.headers.get('content-type'), /application\/zip/);
  assert.match(res.headers.get('content-disposition'), /attachment/);
  assert.match(res.headers.get('cache-control'), /no-store/);
  const files = unpack(Buffer.from(await res.arrayBuffer()));
  for (const name of ['manifest.json', 'manifest.hmac', 'kernel.db', 'annotation.db', 'cognitive.db', 'authority.db', 'secret.key']) assert.ok(files.has(name), name);
  assert.ok(![...files.keys()].some(name => name.startsWith('backups/')));
  const snapshots = await (await f.call('/api/teacher/backup/snapshots')).json();
  assert.ok(snapshots.data.snapshots.length > 0);
  assert.ok(snapshots.data.snapshots.every(s => s.sizeBytes > 0 && !Number.isNaN(Date.parse(s.createdAt))));
  f.restart();
  assert.equal((await f.call('/api/teacher/backup/download')).status, 200, 'setup operator capability must survive restart');
  const me = await (await f.call('/api/teacher/me')).json();
  assert.equal(me.data.canManageInstanceBackup, true);
  f.server.handle.app.kernel.store.db.prepare('DELETE FROM host_admin_accounts WHERE account_id=?').run(me.data.id);
  assert.equal((await f.call('/api/teacher/backup/download')).status, 403, 'revocation must not be bypassed by a stale in-memory grant');
});

test('teacher ZIP restore restores databases and attachments, retains authority, and rejects invalid inputs before mutation', async t => {
  const f = await fixture(t);
  const course = await (await f.call('/api/teacher/courses', f.admin, { name: 'Before backup' })).json();
  assert.equal(course.ok, true);
  fs.mkdirSync(path.join(f.dir, 'blobs'), { recursive: true });
  fs.mkdirSync(path.join(f.dir, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(f.dir, 'blobs', 'fixture.bin'), 'before');
  fs.writeFileSync(path.join(f.dir, 'shared', 'fixture.md'), '# before');
  const backup = await f.call('/api/teacher/backup/download');
  assert.equal(backup.status, 200, await backup.clone().text());
  const zip = Buffer.from(await backup.arrayBuffer());
  const incarnation = f.server.authorityStore.getCurrentIncarnation();
  await f.call('/api/teacher/courses', f.admin, { name: 'After backup' });
  fs.writeFileSync(path.join(f.dir, 'blobs', 'fixture.bin'), 'after');
  fs.writeFileSync(path.join(f.dir, 'blobs', 'new.bin'), 'new');
  const assertUnchanged = async () => {
    assert.equal(fs.readFileSync(path.join(f.dir, 'blobs', 'fixture.bin'), 'utf8'), 'after');
    const courses = await (await f.call('/api/teacher/courses')).json();
    assert.ok(JSON.stringify(courses).includes('After backup'));
  };
  const badPassword = await f.restore(zip, 'wrong');
  assert.equal(badPassword.status, 403);
  assert.equal((await badPassword.json()).error, 'BACKUP_INVALID_PASSWORD');
  await assertUnchanged();
  assert.equal((await f.restore(zip, 'password123', { ...f.admin, origin: 'https://foreign.example' })).status, 403);
  for (const bad of [Buffer.from('not a zip'), createLearningPackZip([{ path: 'kernel.db', bytes: Buffer.from('bad') }], '2026-11-27T00:00:00Z')]) {
    assert.equal((await f.restore(bad)).status, 400);
    await assertUnchanged();
  }
  const changed = unpack(zip); changed.set('kernel.db', Buffer.from('not sqlite'));
  const tampered = createLearningPackZip([...changed].map(([path, bytes]) => ({ path, bytes })), '2026-11-27T00:00:00Z');
  assert.equal((await f.restore(tampered)).status, 400);
  await assertUnchanged();
  const res = await f.restore(zip);
  assert.equal(res.status, 200, await res.clone().text());
  const restored = await res.json();
  assert.equal(restored.data.sessionWarning, true);
  assert.ok(restored.data.restoredFiles >= 5);
  assert.equal(fs.readFileSync(path.join(f.dir, 'blobs', 'fixture.bin'), 'utf8'), 'before');
  assert.equal(fs.existsSync(path.join(f.dir, 'blobs', 'new.bin')), false);
  assert.equal(fs.readFileSync(path.join(f.dir, 'shared', 'fixture.md'), 'utf8'), '# before');
  const courses = await (await f.call('/api/teacher/courses')).json();
  assert.ok(JSON.stringify(courses).includes('Before backup'));
  assert.ok(!JSON.stringify(courses).includes('After backup'));
  assert.ok(f.server.authorityStore.getCurrentIncarnation() > incarnation);
  f.restart();
  assert.equal((await f.call('/api/teacher/backup/download')).status, 200);
});

test('teacher ZIP restore does not resurrect cognitive records erased after the backup', async t => {
  const f = await fixture(t);
  const me = await (await f.call('/api/teacher/me')).json();
  const ns = f.server.handle.app.kernel.store.db.prepare('SELECT namespace_id FROM host_accounts WHERE account_id=?').get(me.data.id).namespace_id;
  const now = new Date().toISOString();
  const opaque = 'backup-erased-subject';
  f.server.cognitiveStore.saveChatTranscript({ namespaceId: ns, learnerOpaqueId: opaque, transcriptId: 'backup-fixture', originErasureSeq: 1, content: { text: 'erasable fixture' }, createdAt: now });
  const response = await f.call('/api/teacher/backup/download'); assert.equal(response.status, 200);
  const zip = Buffer.from(await response.arrayBuffer());
  const erased = await f.call('/api/v3/authority/erasure', f.admin, { eraseOpId: 'backup-erase-fixture', scope: { scope: 'subject', learnerOpaqueId: opaque } });
  assert.equal(erased.status, 200, await erased.clone().text());
  const ledger = f.server.authorityStore.listAllErasures(); assert.equal(ledger.length, 1);
  assert.equal(f.server.cognitiveStore.listChatTranscripts(ns, opaque).length, 0);
  assert.equal((await f.restore(zip)).status, 200);
  assert.equal(f.server.cognitiveStore.listChatTranscripts(ns, opaque).length, 0);
  assert.deepEqual(f.server.authorityStore.listAllErasures(), ledger);
});

test('restore cannot resurrect artifact blobs erased after an older backup', async t => {
  const f = await fixture(t);
  const studentResponse = await f.call('/api/teacher/students', f.admin, {
    displayName: 'Backup artifact learner',
    loginName: 'backup_artifact_learner',
  });
  assert.equal(studentResponse.status, 201, await studentResponse.clone().text());
  const student = (await studentResponse.json()).data;
  const importedResponse = await f.call('/api/teacher/import/commit', f.admin, {
    markdown: INK_UNIT_MD,
    filename: 'backup-ink-unit.md',
  });
  assert.equal(importedResponse.status, 200, await importedResponse.clone().text());
  const unit = (await importedResponse.json()).data;
  const assignedResponse = await f.call('/api/teacher/assignments', f.admin, {
    unitIds: [unit.unitId],
    studentIds: [student.student.id],
  });
  assert.equal(assignedResponse.status, 201, await assignedResponse.clone().text());
  const assignmentId = (await assignedResponse.json()).data.assignments[0].id;

  const login = await f.server.app.request(`http://localhost/api/public/s/${encodeURIComponent(student.linkToken)}`);
  assert.equal(login.status, 200, await login.clone().text());
  const studentHeaders = { cookie: login.headers.get('set-cookie').split(';')[0], 'x-portal': 'student' };
  const studentPost = (url, body) => f.server.app.request('http://localhost' + url, {
    method: 'POST',
    headers: { ...studentHeaders, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const startedResponse = await studentPost(`/api/student/assignments/${assignmentId}/attempt`, {});
  assert.equal(startedResponse.status, 200, await startedResponse.clone().text());
  const started = (await startedResponse.json()).data;
  const nodeId = Object.keys(started.view.nodes)[0];
  assert.ok(nodeId);
  const frozenResponse = await studentPost('/api/kernel/artifacts/freeze', {
    driverKey: 'ownclass.ink@1.0.0',
    runId: started.runId,
    nodeId,
    rawContent: {
      engine: 'atrament',
      logicalWidth: 1000,
      strokes: [{
        id: 'backup_erase_stroke', tool: 'pen', color: '#111111', weight: 2,
        points: [{ x: 10, y: 20, p: 0.5, t: 0 }, { x: 30, y: 40, p: 0.6, t: 20 }],
      }],
      snapshotPngBase64: ONE_PIXEL_PNG.toString('base64'),
    },
  });
  assert.equal(frozenResponse.status, 200, await frozenResponse.clone().text());
  const artifactRef = (await frozenResponse.json()).value;
  const delivered = await studentPost(`/api/kernel/runs/${started.runId}/commands`, {
    kind: 'submit_delivery', operationId: 'op_backup_blob_erasure', runId: started.runId, nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'artifact_ref', ref: artifactRef } }],
  });
  assert.equal(delivered.status, 200, await delivered.clone().text());

  const jsonName = `${artifactRef.artifactId}.r${artifactRef.revision}.json.gz`;
  const pngName = `${artifactRef.artifactId}.r${artifactRef.revision}.png`;
  assert.equal(fs.existsSync(path.join(f.dir, 'blobs', jsonName)), true);
  assert.equal(fs.existsSync(path.join(f.dir, 'blobs', pngName)), true);
  const oldBackupResponse = await f.call('/api/teacher/backup/download');
  assert.equal(oldBackupResponse.status, 200, await oldBackupResponse.clone().text());
  const oldBackup = Buffer.from(await oldBackupResponse.arrayBuffer());
  const oldEntries = unpack(oldBackup);
  assert.equal(oldEntries.has(`blobs/${jsonName}`), true);
  assert.equal(oldEntries.has(`blobs/${pngName}`), true);

  const erased = await f.call('/api/v3/authority/erasure', f.admin, {
    eraseOpId: 'backup-artifact-erasure',
    scope: { scope: 'run', runId: started.runId },
  });
  assert.equal(erased.status, 200, await erased.clone().text());
  assert.equal(fs.existsSync(path.join(f.dir, 'blobs', jsonName)), false, 'normal erasure must remove the frozen payload');
  assert.equal(fs.existsSync(path.join(f.dir, 'blobs', pngName)), false, 'normal erasure must remove the PNG companion');

  const restored = await f.restore(oldBackup);
  assert.equal(restored.status, 200, await restored.clone().text());
  assert.equal(fs.existsSync(path.join(f.dir, 'blobs', jsonName)), false, 'erasure replay must remove restored payload bytes');
  assert.equal(fs.existsSync(path.join(f.dir, 'blobs', pngName)), false, 'erasure replay must remove restored PNG bytes');
  const nextBackupResponse = await f.call('/api/teacher/backup/download');
  assert.equal(nextBackupResponse.status, 200, await nextBackupResponse.clone().text());
  const nextEntries = unpack(Buffer.from(await nextBackupResponse.arrayBuffer()));
  assert.equal(nextEntries.has(`blobs/${jsonName}`), false);
  assert.equal(nextEntries.has(`blobs/${pngName}`), false);
});

test('foreign instance and oversized archive metadata are rejected before restoring any data', async t => {
  const f = await fixture(t); const other = await fixture(t);
  const response = await f.call('/api/teacher/backup/download'); assert.equal(response.status, 200);
  const zip = Buffer.from(await response.arrayBuffer());
  assert.equal((await other.restore(zip)).status, 400);
  const bomb = Buffer.from(zip); const central = bomb.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(central > 0); bomb.writeUInt32LE(257 * 1024 * 1024, central + 24);
  assert.equal((await f.restore(bomb)).status, 413);
  assert.equal((await f.call('/api/teacher/me')).status, 200);
});

test('restoring an earlier v3 archive reapplies all Host schemas before serving it', async t => {
  const f = await fixture(t);
  f.server.handle.app.kernel.store.db.exec('DROP TABLE host_course_attempt_sources');
  const backup = await f.call('/api/teacher/backup/download');
  assert.equal(backup.status, 200);
  const zip = Buffer.from(await backup.arrayBuffer());
  f.restart();
  assert.equal((await f.restore(zip)).status, 200);
  const table = f.server.handle.app.kernel.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='host_course_attempt_sources'").get();
  assert.ok(table, 'hot restore must reapply the same course source schema as startup');
});

test('Host schema failure during restore rolls back the restored data before reopening access', async t => {
  const f = await fixture(t);
  const backup = await f.call('/api/teacher/backup/download');
  assert.equal(backup.status, 200);
  const zip = Buffer.from(await backup.arrayBuffer());
  const created = await (await f.call('/api/teacher/courses', f.admin, { name: 'Must survive failed restore' })).json();
  assert.equal(created.ok, true);
  const ensureSchema = CourseLearningService.prototype.ensureSchema;
  let failOnce = true;
  t.mock.method(CourseLearningService.prototype, 'ensureSchema', function () {
    if (failOnce) { failOnce = false; throw new Error('synthetic Host schema initialization failure'); }
    return ensureSchema.call(this);
  });
  assert.equal((await f.restore(zip)).status, 500);
  const courses = await (await f.call('/api/teacher/courses')).json();
  assert.equal(courses.ok, true);
  assert.ok(courses.data.courses.some(course => course.name === 'Must survive failed restore'), 'failed schema initialization must restore the pre-operation database');
  assert.equal(f.server.recoveryCoordinator.isWritesPaused(), false, 'a complete rollback may reopen access');
});

test('media uploaded after a backup survives failure after restored-tree activation and restart', async t => {
  const f = await fixture(t);
  const created = await f.call('/api/teacher/students', f.admin, { displayName: 'Rollback media learner' });
  assert.equal(created.status, 201);
  const student = (await created.json()).data;
  const login = await f.server.app.request('http://localhost/api/public/s/' + encodeURIComponent(student.linkToken));
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const archive = await f.call('/api/teacher/backup/download');
  assert.equal(archive.status, 200);
  const zip = Buffer.from(await archive.arrayBuffer());
  const form = new FormData();
  form.set('clientId', crypto.randomUUID()); form.set('kind', 'image');
  form.set('file', new File([ONE_PIXEL_PNG], 'rollback.png', { type: 'image/png' }));
  const upload = await f.server.app.request('http://localhost/api/student/memos/media', { method: 'POST', headers: { cookie, 'x-portal': 'student' }, body: form });
  assert.equal(upload.status, 201, await upload.clone().text());
  const memo = (await upload.json()).data;
  const capture = HostBlobErasure.prototype.captureRecoverySnapshot;
  let failOnce = true;
  t.mock.method(HostBlobErasure.prototype, 'captureRecoverySnapshot', function () {
    capture.call(this);
    if (failOnce) { failOnce = false; throw new Error('synthetic failure after restored media activation'); }
  });
  assert.equal((await f.restore(zip)).status, 500);
  assert.equal(failOnce, false, 'failure must occur after the restored tree was activated');
  assert.equal(f.server.recoveryCoordinator.isWritesPaused(), false);
  const verifyMedia = async () => {
    const response = await f.server.app.request(`http://localhost/api/student/memos/${memo.id}/media`, { headers: { cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), ONE_PIXEL_PNG);
  };
  await verifyMedia();
  f.restart();
  await verifyMedia();
});

test('an interrupted archive write never publishes a partial snapshot', async t => {
  const f = await fixture(t);
  const before = await (await f.call('/api/teacher/backup/snapshots')).json();
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (filename, bytes, options) => {
    if (String(filename).endsWith('.zip')) {
      write(filename, Buffer.from('partial archive'), options);
      throw Object.assign(new Error('synthetic full disk'), { code: 'ENOSPC' });
    }
    return write(filename, bytes, options);
  });
  assert.equal((await f.call('/api/teacher/backup/download')).status, 500);
  const after = await (await f.call('/api/teacher/backup/snapshots')).json();
  assert.deepEqual(after.data.snapshots, before.data.snapshots, 'partial ZIP must not be advertised as a usable snapshot');
});

test('snapshot refuses case-colliding names from a case-sensitive filesystem', async t => {
  const f = await fixture(t);
  const root = path.join(f.dir, 'blobs');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'case.txt'), 'case fixture');
  fs.writeFileSync(path.join(root, 'CASE.txt'), 'second case fixture');
  const readDirectory = fs.readdirSync;
  // Windows cannot create both spellings; only directory enumeration simulates Linux.
  t.mock.method(fs, 'readdirSync', (dir, ...args) => path.resolve(dir) === path.resolve(root) ? ['case.txt', 'CASE.txt'] : readDirectory(dir, ...args));
  const response = await f.call('/api/teacher/backup/download');
  assert.equal(response.status, 400, 'a generated ZIP must not violate the restore case-folded uniqueness check');
  assert.equal((await response.json()).error, 'BACKUP_ZIP_INVALID');
});

test('managed backup and attachment roots cannot contain the live databases', t => {
  useBackupTestSecret(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-overlap-'));
  const opened = [];
  t.after(() => { for (const server of opened) server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const container of ['blobs', 'shared', 'backups']) {
    const base = path.join(dir, container);
    const options = { databasePath: path.join(base, container, 'ownclass.db'), blobDir: path.join(base, 'blobs'), sharedDir: path.join(base, 'shared'), backupDir: path.join(base, 'backups') };
    assert.throws(() => { opened.push(createOwnClassV3Server(options)); }, /outside|contain|overlap/i, container);
    assert.equal(fs.existsSync(options.databasePath), false, 'reject before opening live data');
  }
});

test('an interrupted recovery keeps all business and backup access fenced across server restart', async t => {
  const f = await fixture(t);
  f.server.authorityStore.beginRecovery('interrupted-fixture', Date.now());
  f.restart();
  assert.equal(f.server.recoveryCoordinator.isWritesPaused(), true);
  for (const url of ['/api/teacher/me', '/api/teacher/courses', '/api/teacher/backup/download', '/api/teacher/backup/snapshots', '/mcp']) {
    const response = await f.call(url);
    assert.ok(response.status === 503 || response.status === 409, `${url} exposed status ${response.status} during interrupted recovery`);
  }
});

for (const change of ['revoke-operator', 'change-password']) {
  test(`backup rechecks ${change} after draining already active requests`, async t => {
    let me;
    let entered, release;
    const started = new Promise(resolve => { entered = resolve; });
    const drain = new Promise(resolve => { release = resolve; });
    const f = await fixture(t, server => server.app.post('/api/test/in-flight-security-change', async c => {
      entered();
      await drain;
      const db = f.server.handle.app.kernel.store.db;
      if (change === 'revoke-operator') db.prepare('DELETE FROM host_admin_accounts WHERE account_id=?').run(me.data.id);
      else {
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.scryptSync('changed-password123', salt, 64).toString('hex');
        db.prepare('UPDATE host_accounts SET password_salt=?, password_hash=? WHERE account_id=?').run(salt, hash, me.data.id);
      }
      return c.json({ ok: true });
    }));
    me = await (await f.call('/api/teacher/me')).json();
    let archive;
    if (change === 'change-password') archive = Buffer.from(await (await f.call('/api/teacher/backup/download')).arrayBuffer());
    const active = f.call('/api/test/in-flight-security-change', f.admin, { fixture: true });
    await started;
    const backup = change === 'revoke-operator' ? f.call('/api/teacher/backup/download') : f.restore(archive);
    try {
      let paused = false;
      for (let i = 0; i < 100; i++) {
        const probe = change === 'revoke-operator'
          ? await f.call('/api/teacher/courses', f.admin, { name: 'fence-probe' })
          : await f.call('/api/teacher/me');
        if (probe.status === 503) {
          if (change === 'revoke-operator') {
            assert.equal((await f.call('/api/teacher/me')).status, 200, 'read-only GET must stay 200 during backup write fence');
          }
          paused = true;
          break;
        }
        await setImmediate();
      }
      assert.equal(paused, true, 'backup must wait for the active request to finish');
    } finally { release(); }
    assert.equal((await active).status, 200);
    const response = await backup;
    assert.equal(response.status, 403, 'stale operator grant or password must not authorize backup access');
    assert.equal((await response.json()).error, change === 'revoke-operator' ? 'BACKUP_OPERATOR_REQUIRED' : 'BACKUP_INVALID_PASSWORD');
  });
}

test('downloads never create an archive exceeding their own expanded restore budget', async t => {
  const f = await fixture(t);
  const response = await f.call('/api/teacher/backup/download');
  assert.equal(response.status, 200);
  const files = unpack(Buffer.from(await response.arrayBuffer()));
  const databaseBytes = ['kernel.db', 'annotation.db', 'cognitive.db', 'authority.db'].reduce((total, name) => total + files.get(name).length, 0);
  fs.mkdirSync(path.join(f.dir, 'blobs'), { recursive: true });
  const fd = fs.openSync(path.join(f.dir, 'blobs', 'compressible.bin'), 'w');
  try { fs.ftruncateSync(fd, 256 * 1024 * 1024 - databaseBytes); } finally { fs.closeSync(fd); }
  const oversized = await f.call('/api/teacher/backup/download');
  assert.equal(oversized.status, 413, 'manifest, signature and key also consume the restore expanded-byte budget');
  assert.equal((await oversized.json()).error, 'BACKUP_TOO_LARGE');
  assert.equal((await f.call('/api/teacher/me')).status, 200);
});

test('backup refuses symlink directories rather than packaging files outside the data boundary', async t => {
  const f = await fixture(t);
  const outside = path.join(f.dir, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'private.txt'), 'synthetic-private');
  fs.mkdirSync(path.join(f.dir, 'blobs'), { recursive: true });
  fs.symlinkSync(outside, path.join(f.dir, 'blobs', 'escape'), 'junction');
  const res = await f.call('/api/teacher/backup/download');
  assert.equal(res.status, 400);
  assert.doesNotMatch(await res.text(), /synthetic-private/);
});

for (const online of [true, false]) {
  test('teacher restore accepts a signed ' + (online ? 'online' : 'offline') + ' ops backup', async t => {
    const f = await fixture(t);
    if (online) fs.writeFileSync(path.join(f.dir, 'secret.key'), process.env.OWNCLASS_SECRET_KEY);
    fs.mkdirSync(path.join(f.dir, 'shared'), { recursive: true });
    const evidence = path.join(f.dir, 'shared', 'example.md');
    fs.writeFileSync(evidence, 'saved content');
    let http;
    const config = { dataDir: f.dir, autoBackup: { enabled: false } };
    let backup;
    if (online) {
      http = serve({ fetch: f.server.app.fetch, hostname: '127.0.0.1', port: 0 });
      try {
        await once(http, 'listening');
        backup = await runHotBackup(f.dir, { ...config, port: http.address().port });
      } finally { await new Promise(resolve => http.close(resolve)); }
    } else {
      backup = await f.whileStopped(() => runHotBackup(f.dir, config));
    }
    assert.equal(backup.sqliteSnapshotMethod, online ? 'maintenance' : 'exclusive');
    fs.writeFileSync(evidence, 'changed after backup');
    const restored = await f.restore(await exportBackupAsZip(f.dir, backup.backupId));
    assert.equal(restored.status, 200, await restored.text());
    assert.equal(fs.readFileSync(evidence, 'utf8'), 'saved content');
  });
}

test('complete legacy ops inventory converts to a restorable ZIP with only its verified files', async t => {
  const f = await fixture(t);
  const original = unpack(Buffer.from(await (await f.call('/api/teacher/backup/download')).arrayBuffer()));
  const backupId = 'backup-legacy';
  const dir = path.join(f.dir, 'ops-data', 'backups', backupId);
  fs.mkdirSync(path.join(dir, 'shared'), { recursive: true });
  const files = [];
  for (const [canonical, legacy] of [['kernel.db', 'ownclass.db'], ['authority.db', 'ownclass.authority.db'],
    ['cognitive.db', 'ownclass.cognitive.db'], ['annotation.db', 'ownclass.annotation.db'], ['secret.key', 'secret.key']]) {
    const bytes = original.get(canonical);
    fs.writeFileSync(path.join(dir, legacy), bytes);
    files.push({ path: legacy, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
  }
  fs.writeFileSync(path.join(dir, 'shared', 'unlisted.md'), 'added after the snapshot');
  fs.writeFileSync(path.join(dir, 'backup-manifest.json'), JSON.stringify({ format: 'ownclass-ops-hotbackup-v1', files }));
  const converted = await exportBackupAsZip(f.dir, backupId);
  assert.equal(unpack(converted).has('shared/unlisted.md'), false);
  const restored = await f.restore(converted);
  assert.equal(restored.status, 200, await restored.text());
});
