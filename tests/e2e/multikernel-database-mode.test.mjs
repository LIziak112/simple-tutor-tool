import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashHostPassword } from '../../apps/server/dist/password-auth.js';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const namespaceId = 'fixture';
const scopeKey = 'fixture-annotation';
const cursor = 'seq:7';
const nowIso = '2026-11-27T00:00:00.000Z';

function options(root) {
  return {
    blobDir: path.join(root, 'blobs'),
    backupDir: path.join(root, 'backups'),
    sharedDir: path.join(root, 'shared'),
  };
}

function writeCompanions(server) {
  const result = server.annotationStore.saveAnnotation({
    scopeKey, namespaceId, learnerOpaqueId: 'fixture-learner', runId: 'fixture-run',
    nodeId: 'fixture-node', originErasureSeq: 1, expectedRevision: 0, mutationId: 'fixture-mutation',
    payloadSchemaVersion: 1, draft: { marks: [] }, nowMs: Date.parse(nowIso),
  });
  assert.equal(result.status, 'saved');
  server.cognitiveStore.setProjectionCursor(namespaceId, cursor, nowIso);
}

function checkCompanions(server, populated) {
  assert.deepEqual(server.annotationStore.getAnnotation(scopeKey), populated ? { revision: 1, draft: { marks: [] } } : undefined);
  assert.equal(server.cognitiveStore.getProjectionCursor(namespaceId), populated ? cursor : 'seq:0');
}

function useTemporaryCwd(t, name) {
  const cwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  process.chdir(dir);
  t.after(() => { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

async function createMemo(server) {
  const post = (url, body, cookie) => server.app.request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
  const teacher = await post('/api/public/teacher/setup', { loginName: 'storage_owner', password: 'StorageFixture123!' });
  assert.equal(teacher.status, 201, await teacher.clone().text());
  const student = await post('/api/teacher/students', {
    displayName: 'Storage fixture', loginName: 'storage_student', password: 'StorageFixture123!',
  }, teacher.headers.get('set-cookie').split(';')[0]);
  assert.equal(student.status, 201, await student.clone().text());
  const { linkToken } = (await student.json()).data;
  const login = await server.app.request(`/api/public/s/${encodeURIComponent(linkToken)}`);
  assert.equal(login.status, 200, await login.clone().text());
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const memo = await post('/api/student/memos', {
    clientId: randomUUID(), text: 'Synthetic memo', recordedAt: nowIso,
    anchor: { kind: 'none' }, device: 'desktop',
  }, cookie);
  assert.equal(memo.status, 201, await memo.clone().text());
  return { cookie, id: (await memo.json()).data.id };
}

function checkAuthorityHasMemo(server, snapshotPath, memoId) {
  server.authorityStore.backupToFile(snapshotPath);
  const snapshot = new DatabaseSync(snapshotPath, { readOnly: true });
  try {
    assert.equal(snapshot.prepare('SELECT state FROM host_memo_client_keys WHERE memo_id = ?').get(memoId)?.state, 'active');
  } finally { snapshot.close(); }
}

function checkNoCompanionFiles(dir) {
  const companionFile = /^(?::memory:\.(?:authority|annotation|cognitive)\.db|(?:file:)?ownclass-authority-)/;
  assert.deepEqual(fs.readdirSync(dir).filter(name => companionFile.test(name)), []);
}

for (const [label, mode] of [
  ['omitted database path', {}],
  ['explicit databasePath memory', { databasePath: ':memory:' }],
  ['explicit dbPath memory', { dbPath: ':memory:' }],
]) {
  test(`${label} keeps product storage in memory`, async t => {
    const dir = useTemporaryCwd(t, 'ownclass-db-memory-');
    const open = () => createOwnClassV3Server({ ...options(dir), ...mode });
    const first = open();
    const authorityUri = first.authorityStore.dbPath;
    const identity = first.authorityStore.getRecoveryIdentity();
    try {
      writeCompanions(first);
      checkCompanions(first, true);
      const memo = await createMemo(first);
      checkAuthorityHasMemo(first, path.join(dir, 'backups', 'authority.db'), memo.id);
      checkNoCompanionFiles(dir);
    } finally { first.close(); }

    assert.match(authorityUri, /^file:.*\?mode=memory&cache=shared$/);
    const reopenedUri = new DatabaseSync(authorityUri);
    try {
      assert.equal(reopenedUri.prepare("SELECT name FROM sqlite_schema WHERE name = 'recovery_identity'").get(), undefined);
    } finally { reopenedUri.close(); }

    const fresh = open();
    try {
      checkCompanions(fresh, false);
      assert.notEqual(fresh.authorityStore.dbPath, authorityUri);
      assert.notEqual(fresh.authorityStore.getRecoveryIdentity(), identity);
    } finally { fresh.close(); }
    checkNoCompanionFiles(dir);
  });
}

for (const [label, companionPrefix, mode] of [
  ['database path', 'class', dir => ({ databasePath: path.join(dir, 'class.sqlite'), dbPath: ':memory:' })],
  ['SQLite disk URI', 'class', () => ({ dbPath: 'file:class.sqlite?mode=rwc' })],
]) {
  test(`explicit ${label} persists across restart`, async t => {
    const dir = useTemporaryCwd(t, 'ownclass-db-persistent-');
    const open = () => createOwnClassV3Server({ ...options(dir), ...mode(dir) });
    const first = open();
    const authorityIdentity = first.authorityStore.getRecoveryIdentity();
    let memo;
    try {
      first.handle.app.kernel.store.db.exec('CREATE TABLE storage_fixture (id INTEGER NOT NULL); INSERT INTO storage_fixture VALUES (42)');
      writeCompanions(first);
      memo = await createMemo(first);
      checkAuthorityHasMemo(first, path.join(dir, 'backups', 'before-restart.db'), memo.id);
    } finally { first.close(); }

    const restarted = open();
    try {
      assert.equal(restarted.handle.app.kernel.store.db.prepare('SELECT id FROM storage_fixture').pluck().get(), 42);
      assert.equal(restarted.authorityStore.getRecoveryIdentity(), authorityIdentity);
      checkCompanions(restarted, true);
      const response = await restarted.app.request('/api/student/memos', { headers: { cookie: memo.cookie } });
      assert.equal(response.status, 200, await response.clone().text());
      assert.ok((await response.json()).data.memos.some(row => row.id === memo.id));
      checkAuthorityHasMemo(restarted, path.join(dir, 'backups', 'after-restart.db'), memo.id);
    } finally { restarted.close(); }
    assert.ok(fs.statSync(path.join(dir, 'class.sqlite')).isFile());
    for (const companion of ['authority', 'annotation', 'cognitive']) {
      assert.ok(fs.statSync(path.join(dir, `${companionPrefix}.${companion}.db`)).isFile());
    }
  });
}

test('file restore is declined before changing an in-memory server', async t => {
  const cwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-memory-restore-'));
  process.chdir(dir);
  t.after(() => { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });

  const server = createOwnClassV3Server({
    ...options(dir), adminPrincipalIds: ['fixture-admin'],
    clock: { nowIso: () => nowIso, monotonicMs: () => Date.parse(nowIso) },
  });
  try {
    const adminPassword = 'StorageFixtureAdmin123!';
    const saltHex = '11'.repeat(16);
    const hashHex = hashHostPassword(adminPassword, saltHex);
    server.handle.app.kernel.store.db.prepare(
      "INSERT INTO host_accounts (account_id, namespace_id, role, username, display_name, password_salt, password_hash, created_at) VALUES (?, ?, 'teacher', ?, ?, ?, ?, ?)"
    ).run('fixture-admin', namespaceId, 'fixture_admin', 'Fixture Admin', saltHex, hashHex, nowIso);
    const session = server.sessionStore.createSession({
      subjectType: 'teacher', subjectId: 'fixture-admin', namespaceId, nowIso,
    });
    const authHeaders = { cookie: `tutor_session=${session.token}`, 'x-portal': 'teacher' };
    assert.equal((await server.app.request('http://localhost/api/admin/backup', { method: 'POST', headers: authHeaders })).status, 404);
    assert.equal((await server.app.request('http://localhost/api/admin/restore', { method: 'POST', headers: authHeaders })).status, 404);

    const backup = await server.app.request('http://localhost/api/teacher/backup/download', { headers: authHeaders });
    assert.equal(backup.status, 200);
    const zipBytes = new Uint8Array(await backup.arrayBuffer());
    const liveFiles = fs.readdirSync(dir).sort();
    const incarnation = server.authorityStore.getCurrentIncarnation();
    const generation = server.handle.openGeneration;

    const form = new FormData();
    form.set('zip', new File([zipBytes], 'fixture.zip', { type: 'application/zip' }));
    form.set('password', adminPassword);
    const restore = await server.app.request('http://localhost/api/teacher/backup/restore', {
      method: 'POST',
      headers: authHeaders,
      body: form,
    });
    assert.equal(restore.status, 400, await restore.text());
    assert.equal(server.authorityStore.getCurrentIncarnation(), incarnation);
    assert.equal(server.handle.openGeneration, generation);
    assert.deepEqual(fs.readdirSync(dir).sort(), liveFiles);
  } finally { server.close(); }
});
