import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { hashHostPassword } from '../../apps/server/dist/password-auth.js';
import { OwnClassKernelClient, BlockRendererRegistry, SlotToolRegistry } from '../../packages/ownclass-web-sdk/dist/index.js';
import { OutboxWrongBookProjector, STUDENT_SESSION_COOKIE, TEACHER_SESSION_COOKIE } from '../../packages/ownclass-plugins/dist/index.js';

const ADMIN_PW = 'Synthetic-admin-123!';
const ADMIN_SALT = '0123456789abcdef0123456789abcdef';
function seedAdminAccount(db, accountId, namespaceId) {
  db.prepare(
    "INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at) VALUES (?, ?, 'teacher', ?, ?, ?, ?, '2026-11-24T13:00:00.000Z')"
  ).run(accountId, namespaceId, accountId, ADMIN_SALT, hashHostPassword(ADMIN_PW, ADMIN_SALT), accountId);
}
async function projectWrongBookFromOutbox(baseUrl, cookie) {
  const ob = await (await fetch(`${baseUrl}/api/v3/outbox/v2`, {
    headers: { cookie, 'x-portal': 'teacher' },
  })).json();
  assert.equal(ob.ok, true);
  const projector = new OutboxWrongBookProjector();
  for (const entry of ob.value.entries) projector.applyEnvelopeV2(entry);
  return projector.listWrongEntries();
}

const E2E_MD = `---
kind: practice
unit: u_v3_e2e
title: 全栈端到端实测
---

::::material{id=mat_e2e title="材料"}
已知 $x = 0.5$。
::::

::::question{id=q_choice type=choice difficulty=1}
::ref{material=mat_e2e}
$2x = ?$
- [x] 1
- [ ] 2
::::

::::question{id=q_ink type=solve difficulty=2}
::ref{material=mat_e2e}
手写求 $4x$ 的值。

:::answer
2
:::
::::
`;

test('Full-Stack v3 E2E: Hono Server + Dual-Cookie SQLite Sessions + Web SDK + Ink Upload + WrongBook + Hot Restore', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v3-e2e-'));
  const backupDir = path.join(tmpDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });

  const srv = createOwnClassV3Server({
    databasePath: path.join(tmpDir, 'tutor.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir,
    clock: { nowIso: () => '2026-11-24T13:00:00.000Z', monotonicMs: () => 1 },
    adminPrincipalIds: ['teacher_1'],
  });

  // Create real persisted teacher & student sessions in SQLite
  seedAdminAccount(srv.handle.app.kernel.store.db, 'teacher_1', 'ns_e2e');
  const tSess = srv.sessionStore.createSession({ subjectType: 'teacher', subjectId: 'teacher_1', namespaceId: 'ns_e2e', nowIso: '2026-11-24T13:00:00.000Z' });
  const sSess = srv.sessionStore.createSession({ subjectType: 'student', subjectId: 'stu_1', namespaceId: 'ns_e2e', nowIso: '2026-11-24T13:00:00.000Z' });
  const sOtherSess = srv.sessionStore.createSession({ subjectType: 'student', subjectId: 'stu_2', namespaceId: 'ns_e2e', nowIso: '2026-11-24T13:00:00.000Z' });

  const httpServer = serve({ fetch: srv.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise((r) => httpServer.once('listening', r));

  try {
    const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
    const teacherClient = new OwnClassKernelClient({
      baseUrl,
      headers: { cookie: `${TEACHER_SESSION_COOKIE}=${tSess.token}`, 'x-portal': 'teacher', 'x-learner-id': 'stu_1' },
    });
    const studentClient = new OwnClassKernelClient({
      baseUrl,
      headers: { cookie: `${STUDENT_SESSION_COOKIE}=${sSess.token}`, 'x-portal': 'student' },
    });
    const otherStudentClient = new OwnClassKernelClient({
      baseUrl,
      headers: { cookie: `${STUDENT_SESSION_COOKIE}=${sOtherSess.token}`, 'x-portal': 'student' },
    });

    // 1. Teacher publishes real OwnClass v2 Markdown DSL document
    const pub = await teacherClient.publishDocument({
      documentKind: 'ownclass.md-dsl',
      specId: 'e2e_hw',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: E2E_MD,
    });
    assert.equal(pub.ok, true);

    // 2. Teacher starts run for stu_1; stu_2 is strictly blocked (IDOR defense!)
    const started = await teacherClient.startRun({
      operationId: 'op-e2e-start',
      spec: { kind: 'registered', specId: 'e2e_hw', specVersion: '1.0.0' },
    });
    assert.equal(started.ok, true);
    const runId = started.value.run.runId;
    assert.equal((await otherStudentClient.getView(runId)).ok, false, 'stu_2 must NOT read stu_1 run');

    // 3. stu_1 submits wrong choice -> OutboxWrongBookProjector records real nodeId 'q_choice'
    const wrong = await studentClient.executeCommand(runId, {
      kind: 'submit_delivery',
      operationId: 'op-e2e-w',
      runId,
      nodeId: 'q_choice',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }],
    });
    assert.equal(wrong.ok, true);
    assert.equal(wrong.value.view.nodes['q_choice'].feedback.verdictFields.outcome, 'incorrect');

    const wbEntries1 = await projectWrongBookFromOutbox(baseUrl, `${TEACHER_SESSION_COOKIE}=${tSess.token}`);
    assert.equal(wbEntries1.length, 1);
    assert.equal(wbEntries1[0].nodeId, 'q_choice');

    // 4. Take consistent hot backup BEFORE stu_1 uploads Ink & redoes q_choice
    const bakDl = await fetch(`${baseUrl}/api/teacher/backup/download`, {
      headers: { cookie: `${TEACHER_SESSION_COOKIE}=${tSess.token}`, 'x-portal': 'teacher' },
    });
    assert.equal(bakDl.status, 200);
    const snap1Zip = await bakDl.arrayBuffer();

    // 5. stu_1 freezes InkDoc artifact and submits to q_ink, and redoes q_choice correctly
    const inkRef = await studentClient.freezeArtifact({
      driverKey: 'ownclass.ink@1.0.0',
      runId,
      nodeId: 'q_ink',
      rawContent: {
        engine: 'atrament',
        logicalWidth: 1000,
        strokes: [{ id: 'stk_e2e_01', tool: 'pen', color: '#111', weight: 2, points: [{ x: 1, y: 2, p: 0.5, t: 0 }] }],
      },
    });
    assert.equal(inkRef.ok, true);

    const inkSub = await studentClient.executeCommand(runId, {
      kind: 'submit_delivery',
      operationId: 'op-e2e-ink',
      runId,
      nodeId: 'q_ink',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'artifact_ref', ref: inkRef.value } }],
    });
    assert.equal(inkSub.ok, true);

    const redo = await studentClient.executeCommand(runId, {
      kind: 'submit_delivery',
      operationId: 'op-e2e-redo',
      runId,
      nodeId: 'q_choice',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 1 },
      entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
    });
    assert.equal(redo.ok, true);
    assert.equal(redo.value.view.nodes['q_choice'].completed, true);

    // 6. Hot-restore snap1.zip in-process -> pre-restore sessions are purged, q_ink delivery & q_choice redo vanish cleanly!
    const restForm = new FormData();
    restForm.set('password', ADMIN_PW);
    restForm.set('zip', new File([snap1Zip], 'snap1.zip', { type: 'application/zip' }));
    const restHttp = await fetch(`${baseUrl}/api/teacher/backup/restore`, {
      method: 'POST',
      headers: { cookie: `${TEACHER_SESSION_COOKIE}=${tSess.token}`, 'x-portal': 'teacher' },
      body: restForm,
    });
    assert.equal(restHttp.status, 200);
    const restRes = await restHttp.json();
    assert.equal(restRes.ok, true);
    assert.equal(srv.handle.openGeneration, 2);
    assert.equal((await studentClient.getView(runId)).ok, false, 'pre-restore student session must be invalidated on restore');

    const postRestoreStuSess = srv.sessionStore.createSession({ subjectType: 'student', subjectId: 'stu_1', namespaceId: 'ns_e2e', nowIso: '2026-11-24T13:00:00.000Z' });
    const postRestoreStudentClient = new OwnClassKernelClient({
      baseUrl,
      headers: { cookie: `${STUDENT_SESSION_COOKIE}=${postRestoreStuSess.token}`, 'x-portal': 'student' },
    });
    const viewAfterRestore = await postRestoreStudentClient.getView(runId);
    assert.equal(viewAfterRestore.ok, true);
    assert.equal(viewAfterRestore.value.nodes['q_choice'].completed, false);
    assert.equal(viewAfterRestore.value.nodes['q_ink'].attemptCount, 0);

    // 7. Verify frontend BlockRendererRegistry & SlotToolRegistry render real hydrated View cleanly
    const blocks = new BlockRendererRegistry();
    blocks.register({ kind: 'ownclass.question.*', displayName: '题块', render: (c) => c.item.kind });
    const tools = new SlotToolRegistry();
    tools.register({ toolId: 'ink', displayName: '手写', handlesDriverId: 'ownclass.ink', supportsReadOnly: true, renderTool: (c) => `INK:${c.readOnly}` });
    assert.equal(
      tools.renderSlot({ nodeId: 'q_ink', slot: { slotId: 'response', acceptKinds: ['artifact_ref'], artifactDriverId: 'ownclass.ink' }, nodeView: viewAfterRestore.value.nodes['q_ink'], readOnly: false }),
      'INK:false'
    );
  } finally {
    httpServer.closeAllConnections?.();
    await new Promise((r) => httpServer.close(r));
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('Final Audit Regressions: C-1 actor overwrite blocked, C-2 multi-tenant wrong-book isolated & reset on restore, H-1 rollback preserves sessions, H-4 hashed tokens', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v3-aud2-'));
  const backupDir = path.join(tmpDir, 'backups');
  const srv = createOwnClassV3Server({
    databasePath: path.join(tmpDir, 'tutor.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir,
    clock: { nowIso: () => '2026-11-24T13:00:00.000Z', monotonicMs: () => 1 },
    adminPrincipalIds: ['sys_admin'],
  });

  seedAdminAccount(srv.handle.app.kernel.store.db, 'sys_admin', 'ns_a');
  const adminSess = srv.sessionStore.createSession({ subjectType: 'teacher', subjectId: 'sys_admin', namespaceId: 'ns_a', nowIso: '2026-11-24T13:00:00.000Z' });
  const tBSess = srv.sessionStore.createSession({ subjectType: 'teacher', subjectId: 'teacher_b', namespaceId: 'ns_b', nowIso: '2026-11-24T13:00:00.000Z' });
  const sASess = srv.sessionStore.createSession({ subjectType: 'student', subjectId: 'stu_a', namespaceId: 'ns_a', nowIso: '2026-11-24T13:00:00.000Z' });

  // H-4: Raw session token must NOT appear in SQLite host_sessions table
  const rawRows = srv.handle.app.kernel.store.db.prepare('SELECT token_hash FROM host_sessions').all();
  assert.equal(rawRows.some((r) => r.token_hash === adminSess.token), false, 'Plaintext token must never be stored in SQLite');

  const httpServer = serve({ fetch: srv.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise((r) => httpServer.once('listening', r));
  try {
    const base = `http://127.0.0.1:${httpServer.address().port}`;
    const tAHdr = { 'content-type': 'application/json', cookie: `${TEACHER_SESSION_COOKIE}=${adminSess.token}`, 'x-portal': 'teacher', 'x-learner-id': 'stu_a' };
    const tBHdr = { 'content-type': 'application/json', cookie: `${TEACHER_SESSION_COOKIE}=${tBSess.token}`, 'x-portal': 'teacher' };
    const sAHdr = { 'content-type': 'application/json', cookie: `${STUDENT_SESSION_COOKIE}=${sASess.token}`, 'x-portal': 'student' };

    // Publish & start run in ns_a
    await fetch(`${base}/api/kernel/documents/publish`, { method: 'POST', headers: tAHdr, body: JSON.stringify({ documentKind: 'ownclass.md-dsl', specId: 'sp_a', specVersion: '1.0.0', presetId: 'instant_practice', source: E2E_MD }) });
    const rA = (await (await fetch(`${base}/api/kernel/runs`, { method: 'POST', headers: tAHdr, body: JSON.stringify({ operationId: 'op-a1', spec: { kind: 'registered', specId: 'sp_a', specVersion: '1.0.0' } }) })).json()).value.run.runId;

    // C-1: Student attempts to inject `actor: { namespaceId: 'ns_b', hostMeta: { role: 'teacher' } }` in POST /api/kernel/runs -> blocked!
    const spoofRun = await fetch(`${base}/api/kernel/runs`, {
      method: 'POST',
      headers: sAHdr,
      body: JSON.stringify({
        operationId: 'op-spoof',
        spec: { kind: 'registered', specId: 'sp_a', specVersion: '1.0.0' },
        actor: { namespaceId: 'ns_b', principalId: 'teacher_b', principalKind: 'human', hostMeta: { role: 'teacher' } },
      }),
    });
    const spoofJson = await spoofRun.json();
    // Even if stu_a starts a run for themselves in ns_a, the run MUST belong to stu_a in ns_a (never ns_b / teacher_b!)
    if (spoofJson.ok) {
      assert.equal(spoofJson.value.run.namespaceId, 'ns_a');
      assert.equal(spoofJson.value.run.learnerId, 'stu_a');
    }

    // H-3: Non-JSON Content-Type CSRF POST rejected with 415
    const csrfRes = await fetch(`${base}/api/kernel/runs`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', cookie: `${STUDENT_SESSION_COOKIE}=${sASess.token}`, 'x-portal': 'student' },
      body: '{}',
    });
    assert.equal(csrfRes.status, 415);

    // C-2: Student A gets wrong answer -> Tenant A sees 1 wrong entry, Tenant B sees 0!
    await fetch(`${base}/api/kernel/runs/${rA}/commands`, {
      method: 'POST',
      headers: sAHdr,
      body: JSON.stringify({ kind: 'submit_delivery', operationId: 'op-wa', runId: rA, nodeId: 'q_choice', attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }] }),
    });
    const wbA = await projectWrongBookFromOutbox(base, `${TEACHER_SESSION_COOKIE}=${adminSess.token}`);
    const wbB = await projectWrongBookFromOutbox(base, `${TEACHER_SESSION_COOKIE}=${tBSess.token}`);
    assert.equal(wbA.length, 1);
    assert.equal(wbB.length, 0, 'Tenant B must NEVER see Tenant A wrong-book entries');

    // H-2: Non-admin teacher_b blocked from /api/teacher/backup/download with 403
    const nonAdminBak = await fetch(`${base}/api/teacher/backup/download`, { headers: { cookie: `${TEACHER_SESSION_COOKIE}=${tBSess.token}`, 'x-portal': 'teacher' } });
    assert.equal(nonAdminBak.status, 403);

    // H-1: Failed restore of corrupted archive rolls back AND keeps sessionStore alive (next authed request still succeeds!)
    const badForm = new FormData();
    badForm.set('password', ADMIN_PW);
    badForm.set('zip', new File([Buffer.from('NOT_A_ZIP')], 'corrupt.zip', { type: 'application/zip' }));
    const badRest = await fetch(`${base}/api/teacher/backup/restore`, { method: 'POST', headers: { cookie: `${TEACHER_SESSION_COOKIE}=${adminSess.token}`, 'x-portal': 'teacher' }, body: badForm });
    assert.equal(badRest.status, 400);
    const afterRollback = await fetch(`${base}/api/teacher/me`, { headers: { cookie: `${TEACHER_SESSION_COOKIE}=${adminSess.token}` } });
    assert.equal(afterRollback.status, 200, 'Session auth must remain healthy after failed-restore rollback');
  } finally {
    httpServer.closeAllConnections?.();
    await new Promise((r) => httpServer.close(r));
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('P0-1 & P0-3 (Hardened): Minimal bootstrap DTO, server-derived annotation IDs, latest r2 restore, and cross-student write/read IDOR blocked', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v3-p0-'));
  const backupDir = path.join(tmpDir, 'backups');
  const srv = createOwnClassV3Server({
    databasePath: path.join(tmpDir, 'tutor.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir,
    clock: { nowIso: () => '2026-11-24T19:45:00.000Z', monotonicMs: () => 1 },
  });

  const tSess = srv.sessionStore.createSession({ subjectType: 'teacher', subjectId: 't1', namespaceId: 'ns_p0', nowIso: '2026-11-24T19:45:00.000Z' });
  const s1Sess = srv.sessionStore.createSession({ subjectType: 'student', subjectId: 's1', namespaceId: 'ns_p0', nowIso: '2026-11-24T19:45:00.000Z' });
  const s2Sess = srv.sessionStore.createSession({ subjectType: 'student', subjectId: 's2', namespaceId: 'ns_p0', nowIso: '2026-11-24T19:45:00.000Z' });

  const httpServer = serve({ fetch: srv.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise((r) => httpServer.once('listening', r));
  try {
    const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
    const tClient = new OwnClassKernelClient({ baseUrl, headers: { cookie: `${TEACHER_SESSION_COOKIE}=${tSess.token}`, 'x-portal': 'teacher', 'x-learner-id': 's1' } });
    const s1Client = new OwnClassKernelClient({ baseUrl, headers: { cookie: `${STUDENT_SESSION_COOKIE}=${s1Sess.token}`, 'x-portal': 'student' } });
    const s2Client = new OwnClassKernelClient({ baseUrl, headers: { cookie: `${STUDENT_SESSION_COOKIE}=${s2Sess.token}`, 'x-portal': 'student' } });

    assert.equal((await tClient.publishDocument({ documentKind: 'ownclass.md-dsl', specId: 'sp_p0', specVersion: '1.0.0', presetId: 'timed_exam', source: E2E_MD })).ok, true);
    const runId = (await tClient.startRun({ operationId: 'op-p0-run', spec: { kind: 'registered', specId: 'sp_p0', specVersion: '1.0.0' } })).value.run.runId;

    // P0-1 & M-1: Bootstrap returns minimal public DTO (zero restrictedAssets, zero ownerPrincipalId, zero evaluatorDriverId!)
    const bootS1 = await s1Client.getBootstrap(runId);
    assert.equal(bootS1.ok, true);
    assert.equal(bootS1.value.publicItems.length, 3);
    assert.equal('defaultPolicies' in bootS1.value.spec, false, 'Bootstrap spec MUST NOT expose internal defaultPolicies');
    for (const n of bootS1.value.spec.nodes) {
      for (const s of n.slots) {
        assert.equal('evaluatorDriverId' in s, false, 'Bootstrap slot MUST NOT expose evaluatorDriverId');
      }
    }
    for (const item of bootS1.value.publicItems) {
      assert.equal('restrictedAssets' in item, false);
      assert.equal('ownerPrincipalId' in item, false);
      assert.equal('restrictedAssetKeys' in item, false);
    }
    assert.equal(bootS1.value.initialView.summary, undefined);
    assert.equal((await s2Client.getBootstrap(runId)).ok, false);

    // P0-3, C-1, H-1, H-2: s1 writes r1 then r2; s2 CANNOT overwrite s1's annotation; 'latest' restores r2!
    const r1 = await s1Client.freezeArtifact({
      driverKey: 'ownclass.annotation@1.0.0',
      runId,
      nodeId: 'q_choice',
      rawContent: { anchorTargetId: 'q_choice', marks: [{ id: 'm1', kind: 'callout', range: [0, 4], note: '第一版批注' }] },
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.value.revision, 1);

    const r2 = await s1Client.freezeArtifact({
      driverKey: 'ownclass.annotation@1.0.0',
      runId,
      nodeId: 'q_choice',
      rawContent: { anchorTargetId: 'q_choice', marks: [{ id: 'm1', kind: 'callout', range: [0, 4], note: '第一版批注' }, { id: 'm2', kind: 'callout', range: [0, 4], note: '第二版批注' }] },
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.value.revision, 2);

    // C-1: s2 attempting to write an annotation onto s1's runId is blocked!
    const spoofWrite = await s2Client.freezeArtifact({
      driverKey: 'ownclass.annotation@1.0.0',
      runId,
      nodeId: 'q_choice',
      rawContent: { anchorTargetId: 'q_choice', marks: [{ id: 'evil', kind: 'callout', range: [0, 1], note: 'pwn' }] },
    });
    assert.equal(spoofWrite.ok, false, 's2 MUST NOT write annotation into s1 run');

    // H-1: 'latest' restores r2 (2 marks), never stale r1!
    const latest = await s1Client.renderArtifact({ driverId: 'ownclass.annotation', artifactId: 'by-node', revision: 'latest', runId, nodeId: 'q_choice' });
    assert.equal(latest.ok, true);
    assert.equal(latest.value.generatedFromRevision, 2);
    assert.equal(latest.value.representation.marks.length, 2);
    assert.equal(latest.value.representation.marks[1].note, '第二版批注');

    // s2 reading s1's annotation is blocked!
    assert.equal((await s2Client.renderArtifact({ driverId: 'ownclass.annotation', artifactId: 'by-node', revision: 'latest', runId, nodeId: 'q_choice' })).ok, false);
  } finally {
    httpServer.closeAllConnections?.();
    await new Promise((r) => httpServer.close(r));
    srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
