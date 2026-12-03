import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

for (const [label, mode] of [
  ['omitted database path', {}],
  ['explicit databasePath memory', { databasePath: ':memory:' }],
  ['explicit dbPath memory', { dbPath: ':memory:' }],
]) {
  test(`${label} keeps annotation and cognitive state in memory`, t => {
    const cwd = process.cwd();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-db-memory-'));
    process.chdir(dir);
    t.after(() => { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });

    const open = () => createOwnClassV3Server({ ...options(dir), ...mode });
    const first = open();
    try {
      writeCompanions(first);
      checkCompanions(first, true);
      assert.deepEqual(fs.readdirSync(dir).filter(name => /^:memory:\.(annotation|cognitive)\.db/.test(name)), []);
    } finally { first.close(); }

    const fresh = open();
    try { checkCompanions(fresh, false); }
    finally { fresh.close(); }
    assert.ok(!fs.readdirSync(dir).some(name => /^:memory:\.(annotation|cognitive)\.db/.test(name)));
  });
}

test('explicit disk database and companions remain available after reopening the server', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-db-persistent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = () => createOwnClassV3Server({ ...options(dir), databasePath: path.join(dir, 'class.sqlite'), dbPath: ':memory:' });

  const first = open();
  const authorityIdentity = first.authorityStore.getRecoveryIdentity();
  try {
    first.handle.app.kernel.store.db.exec('CREATE TABLE storage_fixture (id INTEGER NOT NULL); INSERT INTO storage_fixture VALUES (42)');
    writeCompanions(first);
  } finally { first.close(); }

  const restarted = open();
  try {
    assert.equal(restarted.handle.app.kernel.store.db.prepare('SELECT id FROM storage_fixture').pluck().get(), 42);
    assert.equal(restarted.authorityStore.getRecoveryIdentity(), authorityIdentity);
    checkCompanions(restarted, true);
  } finally { restarted.close(); }
  for (const file of ['class.sqlite', 'class.authority.db', 'class.annotation.db', 'class.cognitive.db']) {
    assert.ok(fs.statSync(path.join(dir, file)).isFile());
  }
});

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
    const session = server.sessionStore.createSession({
      subjectType: 'teacher', subjectId: 'fixture-admin', namespaceId, nowIso,
    });
    const call = endpoint => server.app.request(`/api/admin/${endpoint}`, {
      method: 'POST',
      headers: { cookie: `tutor_session=${session.token}`, 'x-portal': 'teacher', 'content-type': 'application/json' },
      body: JSON.stringify({ filename: 'fixture.db' }),
    });
    const backup = await call('backup');
    assert.equal(backup.status, 200, await backup.text());
    const liveFiles = fs.readdirSync(dir).sort();
    const incarnation = server.authorityStore.getCurrentIncarnation();
    const generation = server.handle.openGeneration;

    const restore = await call('restore');
    assert.equal(restore.status, 400, await restore.text());
    assert.equal(server.authorityStore.getCurrentIncarnation(), incarnation);
    assert.equal(server.handle.openGeneration, generation);
    assert.deepEqual(fs.readdirSync(dir).sort(), liveFiles);
  } finally { server.close(); }
});
