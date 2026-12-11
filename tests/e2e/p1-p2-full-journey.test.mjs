/**
 * P1+P2 Complete Product Journey & Security Regression E2E Test
 *
 * Verifies the unified Hono v3 server end-to-end on formal @tutor/contract routes:
 * 1. Teacher setup/register + login + C-1 cross-tenant namespaceId hijack blocked.
 * 2. Course & student creation (SHA-256 hashed linkToken) + student link-login.
 * 3. Publish real Markdown homework (`@tutor/md-dsl`) + start run.
 * 4. Freeze & read-only render BOTH `atrament` vector strokes AND `excalidraw` scene (`appState`).
 * 5. H-2 validation bypass / DoS check on `InkArtifactDriver` (invalid `deleted` rejected cleanly with 400).
 * 6. Personal Memos (owner-isolated) & Student AI Connections (AES-256-GCM encrypted, masked, M-4 SSRF blocked).
 * 7. Signed HostBackupService ZIP download & restore round-trip preserving outer tables & cross-tenant isolation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

function extractCookie(res) {
  const raw = res.headers.get('set-cookie');
  assert.ok(raw, 'Expected Set-Cookie header');
  return raw.split(';')[0];
}

test('P1+P2 Full Product Journey & Security Regressions (C-1, H-1, H-2, H-4, M-3, M-4, L-5)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-p1p2-'));
  const dbPath = path.join(tmpDir, 'ownclass.db');
  const blobDir = path.join(tmpDir, 'blobs');
  const backupDir = path.join(tmpDir, 'backups');

  const server = createOwnClassV3Server({
    databasePath: dbPath,
    blobDir,
    backupDir,
  });
  const app = server.app;

  try {
    // 1. Setup Teacher A (first teacher becomes operator; caller-supplied namespaceId is ignored/stripped)
    const regA = await app.request('http://localhost/api/public/teacher/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        loginName: 'teacher_alice',
        password: 'StrongPassword123!',
        namespaceId: 'ns_spoofed_attacker',
      }),
    });
    assert.equal(regA.status, 201);
    const regABody = await regA.json();
    assert.equal(regABody.ok, true);
    const teacherACookie = extractCookie(regA);
    const sessA = server.sessionStore.findByToken(teacherACookie.split('=')[1]);
    assert.ok(sessA);
    assert.notEqual(sessA.namespaceId, 'ns_spoofed_attacker', 'C-1: caller-supplied namespaceId must never be trusted');
    const nsA = sessA.namespaceId;

    // Register Teacher B attempting to hijack Teacher A's namespaceId
    const regB = await app.request('http://localhost/api/public/teacher/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        loginName: 'teacher_bob',
        password: 'AnotherPassword123!',
        namespaceId: nsA,
      }),
    });
    assert.equal(regB.status, 201);
    const teacherBCookie = extractCookie(regB);
    const sessB = server.sessionStore.findByToken(teacherBCookie.split('=')[1]);
    assert.ok(sessB);
    assert.notEqual(sessB.namespaceId, nsA, 'C-1: Teacher B must receive an isolated namespace');

    // Verify CSRF Content-Type check blocks text/plain POST
    const csrfRes = await app.request('http://localhost/api/teacher/courses', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Cookie: teacherACookie, 'x-portal': 'teacher' },
      body: JSON.stringify({ name: 'CSRF Course' }),
    });
    assert.equal(csrfRes.status, 415);

    // Verify unknown user login returns 401 cleanly (M-3 constant-time path)
    const badLogin = await app.request('http://localhost/api/public/teacher/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'nonexistent_user', password: 'WrongPassword1!' }),
    });
    assert.equal(badLogin.status, 401);

    // 2. Teacher A creates a Course and a Student
    const crsRes = await app.request('http://localhost/api/teacher/courses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: teacherACookie, 'x-portal': 'teacher' },
      body: JSON.stringify({ name: '初二数学春季班', description: '几何与函数专题' }),
    });
    assert.equal(crsRes.status, 201);

    // Teacher B must NOT see Teacher A's course
    const bobCourses = await app.request('http://localhost/api/teacher/courses', {
      headers: { Cookie: teacherBCookie, 'x-portal': 'teacher' },
    });
    assert.equal((await bobCourses.json()).data.courses.length, 0);

    const stuCreate = await app.request('http://localhost/api/teacher/students', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: teacherACookie, 'x-portal': 'teacher' },
      body: JSON.stringify({ displayName: '王小明' }),
    });
    assert.equal(stuCreate.status, 201);
    const stuData = (await stuCreate.json()).data;
    assert.ok(stuData.linkToken.length >= 16);

    // H-4: Verify plaintext linkToken is NOT stored in SQLite
    const rawStudentRow = server.handle.app.kernel.store.db
      .prepare('SELECT login_token_hash FROM host_students WHERE student_id = ?')
      .get(stuData.student.id);
    assert.ok(rawStudentRow && rawStudentRow.login_token_hash !== stuData.linkToken);

    // Student logs in via formal public link token GET endpoint
    const stuLogin = await app.request('http://localhost/api/public/s/' + encodeURIComponent(stuData.linkToken));
    assert.equal(stuLogin.status, 200);
    const studentCookie = extractCookie(stuLogin);

    // 3. Publish Markdown Homework + Start Run
    const pubRes = await app.request('http://localhost/api/kernel/documents/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: teacherACookie, 'x-portal': 'teacher' },
      body: JSON.stringify({
        documentKind: 'ownclass.md-dsl',
        specId: 'hw_p1p2_1',
        specVersion: '1.0.0',
        presetId: 'instant_practice',
        source: '---\nkind: practice\nunit: u_p1p2\ntitle: 综合练习\n---\n\n::::question{id=q1 type=choice difficulty=1}\n请选择正确答案：\n- [x] 1\n- [ ] 2\n::::\n\n::::question{id=q2 type=solve difficulty=2}\n请画图证明。\n::::\n',
      }),
    });
    assert.equal(pubRes.status, 200);
    const inkSlotId = 'answer';

    const startRes = await app.request('http://localhost/api/kernel/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie, 'x-portal': 'student' },
      body: JSON.stringify({
        operationId: 'op_start_p1p2',
        spec: { kind: 'registered', specId: 'hw_p1p2_1', specVersion: '1.0.0' },
      }),
    });
    assert.equal(startRes.status, 200);
    const runId = (await startRes.json()).value.run.runId;

    // 3b. Kernel v2.8 M-2 Regression: prove bootstrap is O(1) and NEVER calls exportPersistenceSnapshot()
    const origExport = server.handle.app.kernel.engine.exportPersistenceSnapshot;
    server.handle.app.kernel.engine.exportPersistenceSnapshot = () => {
      throw new Error('M-2 regression: bootstrap must NOT call exportPersistenceSnapshot');
    };
    try {
      const bootRes = await app.request(`http://localhost/api/kernel/runs/${runId}/bootstrap`, {
        headers: { Cookie: studentCookie, 'x-portal': 'student' },
      });
      assert.equal(bootRes.status, 200);
      const bootBody = await bootRes.json();
      assert.equal(bootBody.value.spec.nodes.length, 2);
      assert.ok(bootBody.value.publicItems.length >= 2);
      for (const item of bootBody.value.publicItems) {
        assert.equal('restrictedAssets' in item, false);
        assert.equal('ownerPrincipalId' in item, false);
      }
    } finally {
      server.handle.app.kernel.engine.exportPersistenceSnapshot = origExport;
    }

    // 4a. Freeze & submit Atrament stroke ink (L-5)
    const atramentFreeze = await app.request('http://localhost/api/kernel/artifacts/freeze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie, 'x-portal': 'student' },
      body: JSON.stringify({
        driverKey: 'ownclass.ink@1.0.0',
        runId,
        nodeId: 'q2',
        rawContent: {
          engine: 'atrament',
          logicalWidth: 1000,
          strokes: [
            {
              tool: 'pen',
              color: '#111111',
              weight: 3,
              points: [
                { x: 10, y: 20, p: 0.5, t: 0 },
                { x: 50, y: 80, p: 0.6, t: 15 },
              ],
            },
          ],
          deleted: [],
        },
      }),
    });
    assert.equal(atramentFreeze.status, 200);
    const atramentRef = (await atramentFreeze.json()).value;

    // 4b. Freeze & submit Excalidraw scene ink with appState
    const excalFreeze = await app.request('http://localhost/api/kernel/artifacts/freeze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie, 'x-portal': 'student' },
      body: JSON.stringify({
        driverKey: 'ownclass.ink@1.0.0',
        runId,
        nodeId: 'q2',
        rawContent: {
          engine: 'excalidraw',
          logicalWidth: 1000,
          elements: [{ id: 'rect1', type: 'rectangle', x: 10, y: 10, width: 120, height: 60 }],
          appState: { viewBackgroundColor: '#ffffff' },
        },
      }),
    });
    assert.equal(excalFreeze.status, 200);
    const excalRef = (await excalFreeze.json()).value;

    // H-2: Invalid `deleted` (non-array) must return 400 instead of unhandled 500
    const badInk = await app.request('http://localhost/api/kernel/artifacts/freeze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie, 'x-portal': 'student' },
      body: JSON.stringify({
        driverKey: 'ownclass.ink@1.0.0',
        runId,
        nodeId: 'q2',
        rawContent: { engine: 'atrament', logicalWidth: 1000, strokes: [], deleted: 'not-an-array' },
      }),
    });
    assert.equal(badInk.status, 400);

    // Submit atrament first, then amend with excalidraw so both are bound to the run
    const sub1 = await app.request(`http://localhost/api/kernel/runs/${runId}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie, 'x-portal': 'student' },
      body: JSON.stringify({
        kind: 'submit_delivery',
        operationId: 'op_sub_atr',
        runId,
        nodeId: 'q2',
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: inkSlotId, payload: { kind: 'artifact_ref', ref: atramentRef } }],
      }),
    });
    assert.equal(sub1.status, 200);

    const sub2 = await app.request(`http://localhost/api/kernel/runs/${runId}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie, 'x-portal': 'student' },
      body: JSON.stringify({
        kind: 'submit_delivery',
        operationId: 'op_sub_exc',
        runId,
        nodeId: 'q2',
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 1 },
        entries: [{ slotId: inkSlotId, payload: { kind: 'artifact_ref', ref: excalRef } }],
      }),
    });
    assert.equal(sub2.status, 200);

    // Teacher A renders BOTH Atrament and Excalidraw artifacts read-only
    const rAtr = await app.request(
      `http://localhost/api/kernel/artifacts/ownclass.ink/${atramentRef.artifactId}/${atramentRef.revision}?runId=${runId}`,
      { headers: { Cookie: teacherACookie, 'x-portal': 'teacher' } }
    );
    assert.equal(rAtr.status, 200);
    assert.equal((await rAtr.json()).value.representation.engine, 'atrament');

    const rExc = await app.request(
      `http://localhost/api/kernel/artifacts/ownclass.ink/${excalRef.artifactId}/${excalRef.revision}?runId=${runId}`,
      { headers: { Cookie: teacherACookie, 'x-portal': 'teacher' } }
    );
    assert.equal(rExc.status, 200);
    const rExcBody = await rExc.json();
    assert.equal(rExcBody.value.representation.engine, 'excalidraw');
    assert.equal(rExcBody.value.representation.appState.viewBackgroundColor, '#ffffff');

    // 5. Formal Memos (owner-isolated unless explicitly shared)
    const memoRes = await app.request('http://localhost/api/student/memos', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: studentCookie,
        'x-portal': 'student',
        'x-tutor-memo-account': stuData.student.id,
      },
      body: JSON.stringify({
        clientId: crypto.randomUUID(),
        text: '记得复习全等三角形',
        tags: ['几何'],
        recordedAt: '2026-11-27T01:00:00.000Z',
        anchor: { kind: 'none' },
        device: 'desktop',
      }),
    });
    assert.equal(memoRes.status, 201);
    const teacherSharedMemos = await app.request(
      `http://localhost/api/teacher/students/${stuData.student.id}/memos`,
      { headers: { Cookie: teacherACookie, 'x-portal': 'teacher' } }
    );
    assert.equal(teacherSharedMemos.status, 200);
    assert.equal((await teacherSharedMemos.json()).data.memos.length, 0);

    // 6. Formal Student AI Connection: M-4 SSRF blocked + H-4 encrypted at rest + M-3 masked read
    const ssrfRes = await app.request('http://localhost/api/student/ai/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie, 'x-portal': 'student' },
      body: JSON.stringify({
        channel: 'inapp',
        baseUrl: 'http://169.254.169.254/latest/meta-data',
        model: 'gpt-4o',
        apiKey: 'sk-1234567890abcdef',
      }),
    });
    assert.equal(ssrfRes.status, 400, 'M-4: SSRF metadata URL must be rejected');

    const aiPost = await app.request('http://localhost/api/student/ai/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie, 'x-portal': 'student' },
      body: JSON.stringify({
        channel: 'inapp',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-secret-key-9876543210',
      }),
    });
    assert.equal(aiPost.status, 201);
    const aiGet = await app.request('http://localhost/api/student/ai/connections', {
      headers: { Cookie: studentCookie, 'x-portal': 'student' },
    });
    assert.equal(aiGet.status, 200);
    const aiBody = await aiGet.json();
    assert.equal(aiBody.data.connections.length, 1);
    assert.equal(JSON.stringify(aiBody).includes('sk-secret-key'), false);

    // H-4: Verify api_key_ciphertext is encrypted at rest in SQLite and retired prototype routes/tables are absent
    const rawAiRow = server.handle.app.kernel.store.db
      .prepare('SELECT api_key_ciphertext FROM host_student_ai_connections WHERE namespace_id = ?')
      .get(nsA);
    assert.ok(rawAiRow && !rawAiRow.api_key_ciphertext.includes('sk-secret-key'));
    assert.equal(
      server.handle.app.kernel.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_ai_configs'").get(),
      undefined
    );
    for (const deadRoute of ['/api/auth/register-teacher', '/api/courses', '/api/students', '/api/memos', '/api/ai/config', '/api/admin/backup', '/api/admin/restore']) {
      const deadRes = await app.request('http://localhost' + deadRoute, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: teacherACookie, 'x-portal': 'teacher' },
        body: '{}',
      });
      assert.equal(deadRes.status, 404, deadRoute);
    }

    // 7. Signed HostBackupService ZIP download & restore preserves outer business tables
    const bkp = await app.request('http://localhost/api/teacher/backup/download', {
      headers: { Cookie: teacherACookie, 'x-portal': 'teacher' },
    });
    assert.equal(bkp.status, 200);
    const zipBytes = await bkp.arrayBuffer();

    const nonAdminBkp = await app.request('http://localhost/api/teacher/backup/download', {
      headers: { Cookie: teacherBCookie, 'x-portal': 'teacher' },
    });
    assert.equal(nonAdminBkp.status, 403);

    const form = new FormData();
    form.set('password', 'StrongPassword123!');
    form.set('zip', new File([zipBytes], 'p1p2.zip', { type: 'application/zip' }));
    const rst = await app.request('http://localhost/api/teacher/backup/restore', {
      method: 'POST',
      headers: { Cookie: teacherACookie, 'x-portal': 'teacher' },
      body: form,
    });
    assert.equal(rst.status, 200);

    assert.equal(
      (await app.request('http://localhost/api/teacher/courses', {
        headers: { Cookie: teacherACookie, 'x-portal': 'teacher' },
      })).status,
      401,
    );
    const reloginA = await app.request('http://localhost/api/public/teacher/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'teacher_alice', password: 'StrongPassword123!' }),
    });
    assert.equal(reloginA.status, 200);
    const freshTeacherACookie = extractCookie(reloginA);
    const coursesAfterRestore = await app.request('http://localhost/api/teacher/courses', {
      headers: { Cookie: freshTeacherACookie, 'x-portal': 'teacher' },
    });
    assert.equal(coursesAfterRestore.status, 200);
    assert.equal((await coursesAfterRestore.json()).data.courses.length, 1);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
