import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { HostBlobErasure } from '../../apps/server/dist/host-blob-erasure.js';
import { HostMemoDurabilityStore } from '../../apps/server/dist/host-memo-store.js';

const INK_UNIT_MD = `---
kind: practice
unit: blob_erasure_shared_unit
title: Blob erasure shared ownership
---

::::question{id=q_ink type=solve difficulty=2}
Write a synthetic solution.
::::
`;
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function cookiePair(response) {
  const raw = response.headers.get('set-cookie');
  assert.ok(raw);
  return raw.split(';')[0];
}

async function post(app, url, cookie, portal, body) {
  return app.request('http://localhost' + url, {
    method: 'POST',
    headers: {
      cookie,
      'x-portal': portal,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

test('a backup taken before the first opaque ID cannot restore an erased profile or session', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-subject-erasure-'));
  const options = { databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups') };
  const server = createOwnClassV3Server(options);
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { app } = server;
  const password = 'Synthetic-only-123!';
  const setup = await post(app, '/api/public/teacher/setup', '', 'teacher', {
    loginName: 'subject_erasure_teacher', password,
  });
  assert.equal(setup.status, 201, await setup.clone().text());
  const teacherCookie = cookiePair(setup);
  const added = await post(app, '/api/teacher/students', teacherCookie, 'teacher', {
    displayName: 'Learner before the first run', loginName: 'first_enrollment',
  });
  assert.equal(added.status, 201, await added.clone().text());
  const { student, linkToken } = (await added.json()).data;
  const login = await app.request(`/api/public/s/${encodeURIComponent(linkToken)}`);
  assert.equal(login.status, 200);
  const studentCookie = cookiePair(login);
  const studentToken = studentCookie.split('=')[1];
  const { namespaceId } = server.sessionStore.findByToken(studentToken);
  assert.match(server.handle.app.kernel.engine.getPrincipalOpaqueId(namespaceId, student.id) ?? '', /^opq_/);
  // Simulate a legacy pre-PR-4 backup taken before eager principal_bindings existed for this student:
  const { kernel } = server.handle.app;
  const snap = kernel.engine.exportPersistenceSnapshot();
  kernel.engine.hydrateFromPersistenceSnapshot({
    ...snap,
    principalBindings: snap.principalBindings.filter(
      b => !(b.namespaceId === namespaceId && b.principalId === student.id),
    ),
  });
  kernel.store.persist(kernel.engine, kernel.subsystems);
  assert.equal(kernel.engine.getPrincipalOpaqueId(namespaceId, student.id), undefined);
  assert.deepEqual([...server.handle.app.kernel.engine.readRunAnchors(namespaceId, student.id)], []);

  const backup = await app.request('/api/teacher/backup/download', { headers: { cookie: teacherCookie, 'x-portal': 'teacher' } });
  assert.equal(backup.status, 200, await backup.clone().text());
  const zip = await backup.arrayBuffer();
  const chat = await post(app, '/api/v3/cognitive/chats/first_chat', studentCookie, 'student', { content: { text: 'Private note' } });
  assert.equal(chat.status, 200);
  const { learnerOpaqueId } = (await chat.json()).value;
  const erased = await post(app, '/api/v3/authority/erasure', teacherCookie, 'teacher', {
    eraseOpId: 'erase_before_first_run', scope: { scope: 'subject', learnerOpaqueId },
  });
  assert.equal(erased.status, 200);
  assert.equal(server.sessionStore.findByToken(studentToken), null);

  const form = new FormData();
  form.set('password', password);
  form.set('zip', new File([zip], 'before-first-binding.zip', { type: 'application/zip' }));
  const restored = await app.request('/api/teacher/backup/restore', {
    method: 'POST', headers: { cookie: teacherCookie, 'x-portal': 'teacher' }, body: form,
  });
  assert.equal(restored.status, 200, await restored.clone().text());
  assert.equal(server.sessionStore.findByToken(studentToken), null);
  assert.equal(server.handle.app.kernel.store.db.prepare('SELECT 1 FROM host_students WHERE student_id = ?').get(student.id), undefined);
  assert.deepEqual(server.cognitiveStore.listChatTranscripts(namespaceId, learnerOpaqueId), []);
});

test('recovery blob erasure waits until every run sharing an ArtifactRef is erased', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-blob-erasure-'));
  const blobDir = path.join(dir, 'blobs');
  const server = createOwnClassV3Server({
    databasePath: path.join(dir, 'db'),
    blobDir,
    backupDir: path.join(dir, 'backups'),
  });
  const memoDurability = new HostMemoDurabilityStore(server.authorityStore);
  t.after(() => {
    memoDurability.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const app = server.app;
  const setup = await post(app, '/api/public/teacher/setup', '', 'teacher', {
    loginName: 'blob_erasure_teacher',
    password: 'Synthetic-only-123!',
  });
  assert.equal(setup.status, 201, await setup.clone().text());
  const teacherCookie = cookiePair(setup);

  const students = [];
  for (const [displayName, loginName] of [
    ['First blob learner', 'blob_learner_one'],
    ['Second blob learner', 'blob_learner_two'],
  ]) {
    const created = await post(app, '/api/teacher/students', teacherCookie, 'teacher', { displayName, loginName });
    assert.equal(created.status, 201, await created.clone().text());
    const data = (await created.json()).data;
    const login = await app.request(`http://localhost/api/public/s/${encodeURIComponent(data.linkToken)}`);
    assert.equal(login.status, 200, await login.clone().text());
    students.push({ id: data.student.id, cookie: cookiePair(login) });
  }

  const imported = await post(app, '/api/teacher/import/commit', teacherCookie, 'teacher', {
    markdown: INK_UNIT_MD,
    filename: 'blob-erasure-unit.md',
  });
  assert.equal(imported.status, 200, await imported.clone().text());
  const unitId = (await imported.json()).data.unitId;
  const assigned = await post(app, '/api/teacher/assignments', teacherCookie, 'teacher', {
    unitIds: [unitId],
    studentIds: students.map(student => student.id),
  });
  assert.equal(assigned.status, 201, await assigned.clone().text());
  const assignmentId = (await assigned.json()).data.assignments[0].id;

  const runs = [];
  for (const student of students) {
    const opened = await post(app, `/api/student/assignments/${assignmentId}/attempt`, student.cookie, 'student', {});
    assert.equal(opened.status, 200, await opened.clone().text());
    const data = (await opened.json()).data;
    runs.push({ runId: data.runId, nodeId: Object.keys(data.view.nodes)[0], cookie: student.cookie });
  }

  const frozen = await post(app, '/api/kernel/artifacts/freeze', runs[0].cookie, 'student', {
    driverKey: 'ownclass.ink@1.0.0',
    runId: runs[0].runId,
    nodeId: runs[0].nodeId,
    rawContent: {
      engine: 'atrament',
      logicalWidth: 1000,
      strokes: [{
        id: 'shared_blob_stroke', tool: 'pen', color: '#111111', weight: 2,
        points: [{ x: 1, y: 2, p: 0.5, t: 0 }, { x: 3, y: 4, p: 0.6, t: 10 }],
      }],
      snapshotPngBase64: ONE_PIXEL_PNG.toString('base64'),
    },
  });
  assert.equal(frozen.status, 200, await frozen.clone().text());
  const ref = (await frozen.json()).value;
  for (const [index, run] of runs.entries()) {
    const delivered = await post(app, `/api/kernel/runs/${run.runId}/commands`, run.cookie, 'student', {
      kind: 'submit_delivery',
      operationId: `op_shared_blob_${index}`,
      runId: run.runId,
      nodeId: run.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'artifact_ref', ref } }],
    });
    assert.equal(delivered.status, 200, await delivered.clone().text());
  }

  const payloadPath = path.join(blobDir, `${ref.artifactId}.r${ref.revision}.json.gz`);
  const pngPath = path.join(blobDir, `${ref.artifactId}.r${ref.revision}.png`);
  const unrelatedPath = path.join(blobDir, `${ref.artifactId}.r999.json.gz`);
  fs.writeFileSync(unrelatedPath, 'unrelated revision');
  const erasure = new HostBlobErasure(server.handle, blobDir, memoDurability);
  erasure.captureRecoverySnapshot();
  const firstAnchor = server.handle.app.kernel.engine.getRunAnchor(runs[0].runId);
  const secondAnchor = server.handle.app.kernel.engine.getRunAnchor(runs[1].runId);
  assert.ok(firstAnchor);
  assert.ok(secondAnchor);

  const first = erasure.replayRecoveryErasure({
    erasureSeq: 1,
    eraseOpId: 'erase-first-subject',
    namespaceId: firstAnchor.namespaceId,
    scope: { scope: 'subject', learnerOpaqueId: firstAnchor.learnerOpaqueId, erasedThroughSeq: 1 },
    requiredParticipants: [],
    acceptedAtMs: 1,
  });
  assert.equal(first.targetedRunCount, 1);
  assert.equal(first.removedArtifactCount, 0);
  assert.equal(fs.existsSync(payloadPath), true);
  assert.equal(fs.existsSync(pngPath), true);

  const second = erasure.replayRecoveryErasure({
    erasureSeq: 2,
    eraseOpId: 'erase-second-run',
    namespaceId: secondAnchor.namespaceId,
    scope: { scope: 'run', runId: secondAnchor.runId },
    requiredParticipants: [],
    acceptedAtMs: 2,
  });
  assert.equal(second.targetedRunCount, 1);
  assert.equal(second.removedArtifactCount, 1);
  assert.equal(second.removedFileCount, 2);
  assert.equal(fs.existsSync(payloadPath), false);
  assert.equal(fs.existsSync(pngPath), false);
  assert.equal(fs.existsSync(unrelatedPath), true, 'a different revision must never be removed by prefix');
});
