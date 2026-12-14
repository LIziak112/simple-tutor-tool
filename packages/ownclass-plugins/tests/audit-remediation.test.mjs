import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AnnotationArtifactDriver,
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

test('AnnotationArtifactDriver enforces symlink containment, payload schema, namespace-scoped IDs, JCS hash verification, and derived sentinel compatibility', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-ann-drv-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const blobDir = path.join(tmpDir, 'blobs');
  const drv = new AnnotationArtifactDriver(blobDir);
  const actorA = { namespaceId: 'ns_alpha', principalId: 's1', principalKind: 'human', auditPurpose: 'ann-test' };
  const actorB = { namespaceId: 'ns_beta', principalId: 's2', principalKind: 'human', auditPurpose: 'ann-test' };
  const validPayload = {
    anchorTargetId: 'mat_1',
    marks: [{ id: 'm1', kind: 'highlight', range: [0, 5], note: 'important' }],
  };

  // 1. Reject invalid marks array items
  const badMarks = await drv.freezeAndVerify({
    actor: actorA,
    rawContent: { anchorTargetId: 'mat_1', marks: [null, 42] },
  });
  assert.equal(badMarks.ok, false);

  // 2. Default artifactId is scoped by tenant namespace so identical annotations in two namespaces do not collide
  const refA = await drv.freezeAndVerify({ actor: actorA, rawContent: validPayload });
  const refB = await drv.freezeAndVerify({ actor: actorB, rawContent: validPayload });
  assert.equal(refA.ok, true);
  assert.equal(refB.ok, true);
  assert.notEqual(refA.value.artifactId, refB.value.artifactId);

  // 3. Cold-start read with derived sentinel ('sha256:jcs-v1:derived') succeeds on untampered payload
  const coldDrv = new AnnotationArtifactDriver(blobDir);
  const derivedOk = await coldDrv.renderReadOnly({
    ...refA.value,
    contentHash: 'sha256:jcs-v1:derived',
  });
  assert.equal(derivedOk.ok, true);
  assert.deepEqual(derivedOk.value.representation, validPayload);

  // 4. Symlink inside blobDir pointing outside is blocked
  const outsidePath = path.join(tmpDir, 'outside.json');
  fs.writeFileSync(outsidePath, JSON.stringify(validPayload), 'utf8');
  fs.symlinkSync(outsidePath, path.join(blobDir, 'ann_sym.r1.ann.json'));
  const symRes = await coldDrv.renderReadOnly({
    ...refA.value,
    artifactId: 'ann_sym',
    revision: 1,
    contentHash: 'sha256:jcs-v1:derived',
  });
  assert.equal(symRes.ok, false);

  // 5. Tampering valid-schema field on disk is caught by real contentHash AND by warm-instance derived sentinel
  const diskFileA = path.join(blobDir, `${refA.value.artifactId}.r${refA.value.revision}.ann.json`);
  fs.writeFileSync(
    diskFileA,
    JSON.stringify({
      anchorTargetId: 'mat_1',
      marks: [{ id: 'm1', kind: 'highlight', range: [0, 5], note: 'tampered note' }],
    }),
    'utf8',
  );
  const tamperedRealRef = await coldDrv.renderReadOnly(refA.value);
  assert.equal(tamperedRealRef.ok, false);
  const tamperedWarmDerived = await drv.renderReadOnly({
    ...refA.value,
    contentHash: 'sha256:jcs-v1:derived',
  });
  assert.equal(tamperedWarmDerived.ok, false);

  // 6. Corrupt JSON on disk returns Result error instead of throwing SyntaxError
  fs.writeFileSync(diskFileA, '{broken-json', 'utf8');
  const corruptRes = await coldDrv.renderReadOnly({
    ...refA.value,
    contentHash: 'sha256:jcs-v1:derived',
  });
  assert.equal(corruptRes.ok, false);
});

test('OwnClassKernelApp rejects malformed percent-encoded URLs, empty startRun bodies, and invalid telemetry arrays with HTTP 400', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-kapp-400-'));
  const app = new OwnClassKernelApp({
    databasePath: path.join(tmpDir, 'kernel.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    allowInsecureDevHeaderAuth: true,
  });
  const srv = app.createHttpServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${srv.address().port}`;
  const headers = {
    'x-namespace-id': 'ns_1',
    'x-principal-id': 'tch_1',
    'x-role': 'teacher',
    'x-learner-id': 'stu_1',
    'content-type': 'application/json',
  };

  const badView = await fetch(`${base}/api/kernel/runs/%E0%A4%A/view`, { headers });
  assert.equal(badView.status, 400);

  const badCmd = await fetch(`${base}/api/kernel/runs/%E0%A4%A/commands`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(badCmd.status, 400);

  const badStartRun = await fetch(`${base}/api/kernel/runs`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(badStartRun.status, 400);

  const badTelStr = await fetch(`${base}/api/kernel/telemetry`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ events: 'not-an-array' }),
  });
  assert.equal(badTelStr.status, 400);

  const badTelNull = await fetch(`${base}/api/kernel/telemetry`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ events: [null] }),
  });
  assert.equal(badTelNull.status, 400);
});

test('PR-1: OwnClassMdDslCompiler injected lintDocument, dynamic 0-hint & 5-hint bounds, and rollback-safe publishCompiledBatch', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-pr1-batch-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const { lintDocument } = await import('@tutor/md-dsl');
  let customLintCalls = 0;
  const app = new OwnClassKernelApp({
    databasePath: path.join(tmpDir, 'pr1.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    mdDslCompilerOptions: {
      lintDocument: (md, opts) => {
        customLintCalls += 1;
        return lintDocument(md, opts);
      },
    },
  });
  t.after(() => app.close());

  const teacher = {
    namespaceId: 'ns_pr1',
    principalId: 't_pr1',
    principalKind: 'human',
    learnerId: 's_pr1',
    auditPurpose: 'pr1-test',
    hostMeta: { role: 'teacher' },
  };

  // 1) 0-hint unit has [] progressiveHintAssetKeys and zero phantom hint_* in resolvedMaxDisclosableAssetKeys
  const zeroHintMd = [
    '---',
    'kind: practice',
    'unit: u_zero',
    '---',
    '',
    '::::question{id=q0 type=choice difficulty=1}',
    '1+1=?',
    '- [ ] 1',
    '- [x] 2',
    '::::',
  ].join('\n');
  const pub0 = await app.compileAndPublish(teacher, {
    documentKind: 'ownclass.md-dsl',
    specId: 'sp_zero_hint',
    specVersion: '1.0.0',
    presetId: 'host.course_unit_instant',
    source: zeroHintMd,
  });
  assert.equal(pub0.ok, true);
  assert.equal(customLintCalls, 1);
  const spec0 = app.kernel.engine.getCompiledSpec('ns_pr1', 'sp_zero_hint', '1.0.0');
  assert.deepEqual(spec0.defaultPolicies.feedback.progressiveHintAssetKeys, []);
  assert.deepEqual(spec0.resolvedMaxDisclosableAssetKeys, ['answer', 'solution']);

  // 2) 5-hint unit dynamically expands both progressiveHintAssetKeys and resolvedMaxDisclosableAssetKeys
  const fiveHintMd = [
    '---',
    'kind: practice',
    'unit: u_five',
    '---',
    '',
    '::::question{id=q5 type=choice difficulty=1}',
    '2+2=?',
    '- [ ] 3',
    '- [x] 4',
    ':::hint',
    'H1',
    ':::',
    ':::hint',
    'H2',
    ':::',
    ':::hint',
    'H3',
    ':::',
    ':::hint',
    'H4',
    ':::',
    ':::hint',
    'H5',
    ':::',
    '::::',
  ].join('\n');
  const pub5 = await app.compileAndPublish(teacher, {
    documentKind: 'ownclass.md-dsl',
    specId: 'sp_five_hint',
    specVersion: '1.0.0',
    presetId: 'host.course_unit_instant',
    source: fiveHintMd,
  });
  assert.equal(pub5.ok, true);
  assert.equal(customLintCalls, 2);
  const spec5 = app.kernel.engine.getCompiledSpec('ns_pr1', 'sp_five_hint', '1.0.0');
  assert.deepEqual(spec5.defaultPolicies.feedback.progressiveHintAssetKeys, [
    'hint_1',
    'hint_2',
    'hint_3',
    'hint_4',
    'hint_5',
  ]);
  assert.deepEqual(spec5.resolvedMaxDisclosableAssetKeys, [
    'answer',
    'hint_1',
    'hint_2',
    'hint_3',
    'hint_4',
    'hint_5',
    'solution',
  ]);

  // 3) F3.1 Guard: rollback on failed batch MUST NOT poison OwnClassKernelApp.itemCache
  const compiler = app.compilers.get('ownclass.md-dsl').value;
  const preset = app.presets.get('host.course_unit_instant').value;
  const bundle = compiler.compile({
    namespaceId: 'ns_pr1',
    ownerPrincipalId: 't_pr1',
    specId: 'sp_rollback',
    specVersion: '9.9.9',
    source: zeroHintMd,
    preset,
    nowIso: '2026-12-14T00:00:00.000Z',
  }).value;

  await assert.rejects(async () => {
    await app.publishCompiledBatch(
      teacher,
      { items: bundle.items, specs: [bundle.spec] },
      () => {
        throw new Error('simulated companion SQL failure');
      },
    );
  }, /simulated companion SQL failure/);

  assert.equal(app.itemCache.has('ns_pr1|q0@9.9.9'), false, 'itemCache must stay clean on transaction rollback');
  assert.equal(app.kernel.engine.getContentItem('ns_pr1', 'q0', '9.9.9'), undefined);
});

test('PR-4 F-07: tests/harness/jsdom-canvas-png-stub encodeRgbPixelsToPng passes server readableInkPngSize on 1200x1600 in < 45 ms & < 250 KB', async () => {
  const { readableInkPngSize } = await import('../dist/ink-png.js');
  const { encodeRgbPixelsToPng } = await import('../../../tests/harness/jsdom-canvas-png-stub.ts');
  const width = 1200;
  const height = 1600;
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < rgb.length; i += 3) {
    rgb[i] = 241;
    rgb[i + 1] = 239;
    rgb[i + 2] = 233;
  }
  for (let sIdx = 0; sIdx < 150; sIdx += 1) {
    const row = Math.floor(sIdx / 5);
    const col = sIdx % 5;
    const y = 60 + row * 48;
    const x0 = 40 + col * 220;
    for (let x = x0; x < x0 + 160 && x < width; x += 1) {
      const p = (y * width + x) * 3;
      rgb[p] = 29;
      rgb[p + 1] = 78;
      rgb[p + 2] = 216;
    }
  }
  // Warm up & take best-of-3 to eliminate single-quantum OS scheduling jitter under parallel E2E load
  encodeRgbPixelsToPng(new Uint8Array(16 * 16 * 3), 16, 16);
  let pngBytes;
  let elapsedMs = Number.POSITIVE_INFINITY;
  for (let sample = 0; sample < 3; sample += 1) {
    const t0 = performance.now();
    pngBytes = encodeRgbPixelsToPng(rgb, width, height);
    elapsedMs = Math.min(elapsedMs, performance.now() - t0);
  }
  assert.ok(elapsedMs < 45, `Expected < 45 ms, got ${elapsedMs.toFixed(2)} ms`);
  assert.ok(pngBytes.byteLength < 250 * 1024, `Expected < 250 KB, got ${pngBytes.byteLength} B`);
  assert.deepEqual(readableInkPngSize(Buffer.from(pngBytes)), { width: 1200, height: 1600 });
});
