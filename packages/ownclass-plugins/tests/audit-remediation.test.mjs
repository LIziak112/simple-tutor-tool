import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  InkArtifactDriver,
  OutboxWrongBookProjector,
  OwnClassKernelApp,
  OwnClassObjectiveGradingDriver,
  parseCookieHeader,
  RestartableOwnClassKernel,
  STUDENT_SESSION_COOKIE,
  TEACHER_SESSION_COOKIE,
} from '../dist/index.js';

test('Audit C-1 & M-2: HTTP fails closed without sessionStore, rejects forged x-role headers, enforces URL/body runId match', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-aud-c1-'));
  // Default production mode (no sessionStore, no allowInsecureDevHeaderAuth) -> 401 even with forged x-role: teacher!
  const appClosed = new OwnClassKernelApp({ databasePath: path.join(tmpDir, 'closed.db'), blobDir: path.join(tmpDir, 'b1') });
  const srvClosed = appClosed.createHttpServer();
  await new Promise((r) => srvClosed.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${srvClosed.address().port}/api/kernel/documents/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-role': 'teacher', 'x-namespace-id': 't1', 'x-principal-id': 't1' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 401);
  } finally {
    srvClosed.closeAllConnections?.();
    await new Promise((r) => srvClosed.close(r));
    appClosed.close();
  }

  // With sessionStore: real cookie auth works, forged x-role is ignored, URL vs body runId mismatch returns 400
  const sessions = new Map([
    ['t_tok', { token: 't_tok', subjectType: 'teacher', subjectId: 't1', namespaceId: 'ns1', expiresAt: '2099-01-01T00:00:00Z' }],
    ['s_tok', { token: 's_tok', subjectType: 'student', subjectId: 's1', namespaceId: 'ns1', expiresAt: '2099-01-01T00:00:00Z' }],
  ]);
  const appAuth = new OwnClassKernelApp({
    databasePath: path.join(tmpDir, 'auth.db'),
    blobDir: path.join(tmpDir, 'b2'),
    sessionStore: { findByToken: (t) => sessions.get(t) ?? null },
  });
  const srvAuth = appAuth.createHttpServer();
  await new Promise((r) => srvAuth.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${srvAuth.address().port}`;
    // Student cookie trying to impersonate teacher via x-portal: teacher -> 401
    const spoof = await fetch(`${base}/api/kernel/documents/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `${STUDENT_SESSION_COOKIE}=s_tok`, 'x-portal': 'teacher' },
      body: JSON.stringify({}),
    });
    assert.equal(spoof.status, 401);

    // URL runId != body.runId -> 400
    const mismatch = await fetch(`${base}/api/kernel/runs/run_A/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `${TEACHER_SESSION_COOKIE}=t_tok`, 'x-portal': 'teacher' },
      body: JSON.stringify({ kind: 'record_observation', runId: 'run_B', operationId: 'op1', observationType: 'hint', meta: {} }),
    });
    assert.equal(mismatch.status, 400);
  } finally {
    srvAuth.closeAllConnections?.();
    await new Promise((r) => srvAuth.close(r));
    appAuth.close();
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Audit F-05: createHttpServer rejects null/array bodies and malformed KernelCommand payloads with exact 400 VALIDATION_FAILED (zero 500)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-aud-f05-'));
  const sessions = new Map([
    ['t_tok', { token: 't_tok', subjectType: 'teacher', subjectId: 't1', namespaceId: 'ns1', expiresAt: '2099-01-01T00:00:00Z' }],
    ['s_tok', { token: 's_tok', subjectType: 'student', subjectId: 's1', namespaceId: 'ns1', expiresAt: '2099-01-01T00:00:00Z' }],
  ]);
  const app = new OwnClassKernelApp({
    databasePath: path.join(tmpDir, 'f05.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    sessionStore: { findByToken: (t) => sessions.get(t) ?? null },
  });
  const teacherActor = {
    namespaceId: 'ns1',
    principalId: 't1',
    principalKind: 'human',
    learnerId: 's1',
    auditPurpose: 'f05-seed',
    hostMeta: { role: 'teacher' },
  };
  await app.compileAndPublish(teacherActor, {
    documentKind: 'ownclass.md-dsl',
    specId: 'sp_f05',
    specVersion: '1.0.0',
    presetId: 'instant_practice',
    source: '---\nkind: practice\nunit: u_f05\ntitle: F05\n---\n\n::::question{id=q1 type=choice difficulty=1}\nQ?\n- [x] A\n- [ ] B\n::::\n',
  });
  const started = await app.kernel.startRun({
    actor: teacherActor,
    operationId: 'op_start_f05',
    spec: { kind: 'registered', specId: 'sp_f05', specVersion: '1.0.0' },
  });
  assert.equal(started.ok, true);
  const runId = started.value.run.runId;

  const srv = app.createHttpServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const headers = {
      'content-type': 'application/json',
      cookie: `${STUDENT_SESSION_COOKIE}=s_tok`,
      'x-portal': 'student',
    };

    const cases = [
      {
        name: '1. null JSON body',
        urlRunId: runId,
        rawBody: 'null',
        expectedMessage: 'JSON request body must be a plain object.',
      },
      {
        name: '2. missing operationId',
        urlRunId: runId,
        rawBody: JSON.stringify({
          kind: 'submit_delivery',
          runId,
          nodeId: 'q1',
          attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
          entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
        }),
        expectedMessage: 'Invalid command payload.',
      },
      {
        name: '3. missing entries',
        urlRunId: runId,
        rawBody: JSON.stringify({
          kind: 'submit_delivery',
          runId,
          operationId: 'op_missing_entries',
          nodeId: 'q1',
          attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        }),
        expectedMessage: 'Invalid command payload.',
      },
      {
        name: '4. unknown kind',
        urlRunId: runId,
        rawBody: JSON.stringify({
          kind: 'finish_run_nonexistent',
          runId,
          operationId: 'op_unknown_kind',
        }),
        expectedMessage: 'Invalid command payload.',
      },
      {
        name: '5. valid command shape with runId mismatch',
        urlRunId: 'run_mismatch_url',
        rawBody: JSON.stringify({
          kind: 'submit_delivery',
          runId,
          operationId: 'op_mismatch_run',
          nodeId: 'q1',
          attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
          entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
        }),
        expectedMessage: 'URL runId does not match command.runId.',
      },
    ];

    for (const tc of cases) {
      const res = await fetch(`${base}/api/kernel/runs/${encodeURIComponent(tc.urlRunId)}/commands`, {
        method: 'POST',
        headers,
        body: tc.rawBody,
      });
      assert.equal(res.status, 400, `${tc.name}: expected HTTP 400, got ${res.status}`);
      const json = await res.json();
      assert.equal(json.ok, false, `${tc.name}: expected ok=false`);
      assert.equal(json.error?.code, 'VALIDATION_FAILED', `${tc.name}: expected VALIDATION_FAILED`);
      assert.equal(json.error?.message, tc.expectedMessage, `${tc.name}: unexpected error message`);
    }
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Audit C-2 & L-2: InkArtifactDriver blocks path traversal & invalid PNG, and increments revisions across restarts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-aud-c2-'));
  const actor = { namespaceId: 'ns1', principalId: 's1', principalKind: 'human', auditPurpose: 'aud' };
  const validDoc = { engine: 'atrament', logicalWidth: 1000, strokes: [] };

  const d1 = new InkArtifactDriver(tmpDir);
  const trav = await d1.freezeAndVerify({ actor, rawContent: validDoc, existingArtifactId: '../escape' });
  assert.equal(trav.ok, false);

  const badPng = await d1.freezeAndVerify({ actor, rawContent: { ...validDoc, snapshotPngBase64: Buffer.from('NOT_A_PNG').toString('base64') } });
  assert.equal(badPng.ok, false);

  const r1 = await d1.freezeAndVerify({ actor, rawContent: validDoc, existingArtifactId: 'ink_stable' });
  assert.equal(r1.ok, true);
  assert.equal(r1.value.revision, 1);

  // Cold restart driver on same blobDir -> must advance to revision 2 without overwriting r1!
  const d2 = new InkArtifactDriver(tmpDir);
  const r2 = await d2.freezeAndVerify({ actor, rawContent: validDoc, existingArtifactId: 'ink_stable' });
  assert.equal(r2.ok, true);
  assert.equal(r2.value.revision, 2);
  assert.ok(fs.existsSync(path.join(tmpDir, 'ink_stable.r1.json.gz')));
  assert.ok(fs.existsSync(path.join(tmpDir, 'ink_stable.r2.json.gz')));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Audit H-1, H-2, H-3 & M-1: WrongBook real nodeId + revoke + redo clear; corrupted restore rollback; malformed cookie; empty choice != A', async () => {
  // H-3: malformed cookie does not throw URIError
  assert.deepEqual(parseCookieHeader('bad=%E0%A4%A; good=ok'), { good: 'ok' });

  // M-1: empty string "" on choice is NOT graded as index 0 (A)!
  const grader = new OwnClassObjectiveGradingDriver();
  const qChoiceA = {
    id: 'q1', type: 'choice', difficulty: 1, knowledge: [], stemMd: 'Q?',
    options: [{ text: 'A', correct: true }, { text: 'B', correct: false }],
    answers: { kind: 'choice', index: 0 }, hints: [], sourceMd: '',
  };
  const emptyRes = await grader.evaluate({
    schemaVersion: 1, jobId: 'j', executionId: 'e', runId: 'r', nodeId: 'q1', attemptId: 'a',
    triggerDeliveryId: 'd', deliveryWatermarkRunSeq: 1,
    deliveryChainBySlot: { response: [{ entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '' } }] }] },
    restrictedAssetsBySlot: { response: { question: qChoiceA } },
    restrictedAssetsByMaterial: {}, ruleVersion: '1.0.0',
  });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.value[0].outcome, 'incorrect', 'Empty string must NOT be coerced to choice index 0 (A)');

  // H-1 & H-2: WrongBook real nodeId + revoke + corrupted backup auto-rollback
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-aud-h12-'));
  const handle = new RestartableOwnClassKernel({ databasePath: path.join(tmpDir, 'db.sqlite'), blobDir: path.join(tmpDir, 'blobs') });
  const teacher = { namespaceId: 't1', principalId: 't1', principalKind: 'human', learnerId: 's1', auditPurpose: 'aud', hostMeta: { role: 'teacher' } };
  const student = { namespaceId: 't1', principalId: 's1', principalKind: 'human', learnerId: 's1', auditPurpose: 'aud', hostMeta: { role: 'student' } };

  await handle.app.compileAndPublish(teacher, {
    documentKind: 'ownclass.md-dsl', specId: 'sp1', specVersion: '1.0.0', presetId: 'instant_practice',
    source: '---\nkind: practice\nunit: u1\ntitle: T\n---\n\n::::question{id=q_real_id type=choice difficulty=1}\nQ?\n- [x] A\n- [ ] B\n::::\n',
  });
  const runId = (await handle.app.kernel.startRun({ actor: teacher, operationId: 'op-r', spec: { kind: 'registered', specId: 'sp1', specVersion: '1.0.0' } })).value.run.runId;

  // Corrupted backup fails preflight without destroying live DB!
  const badBak = path.join(tmpDir, 'corrupt.db');
  fs.writeFileSync(badBak, 'NOT A SQLITE FILE');
  assert.throws(() => handle.restoreFromFile(badBak));
  assert.equal((await handle.app.kernel.engine.getView(student, runId)).ok, true, 'Live DB must remain intact after rejected corrupt restore');

  // Wrong answer -> WrongBook records REAL nodeId ('q_real_id', NOT 'response')
  await handle.app.submitAndAutoGrade(student, {
    kind: 'submit_delivery', operationId: 'op-w', runId, nodeId: 'q_real_id',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }],
  });
  const wb = new OutboxWrongBookProjector();
  await wb.sync(handle.app, teacher);
  assert.equal(wb.listWrongEntries().length, 1);
  assert.equal(wb.listWrongEntries()[0].nodeId, 'q_real_id');

  // Redo with correct answer -> WrongBook automatically clears the wrong entry!
  await handle.app.submitAndAutoGrade(student, {
    kind: 'submit_delivery', operationId: 'op-c', runId, nodeId: 'q_real_id',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 1 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
  });
  await wb.sync(handle.app, teacher);
  assert.equal(wb.listWrongEntries().length, 0);

  handle.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
