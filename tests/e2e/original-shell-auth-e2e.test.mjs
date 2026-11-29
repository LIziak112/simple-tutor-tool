/**
 * Stage A E2E Test: Original TeacherLayout & StudentLayout Shell Auth Routes on Hono v3
 *
 * Verifies that OwnClass's original `HomePage`, `SetupPage`, `LoginPage`, `RegisterPage`,
 * `TeacherLayout`, `StudentLinkLoginPage`, and `StudentLayout` auth endpoints work
 * end-to-end against Hono v3 + SQLite `host_accounts` / `host_students` / `SqliteSessionStore`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

function cookiePair(res) {
  const raw = res.headers.get('set-cookie');
  assert.ok(raw, 'Expected Set-Cookie header');
  return raw.split(';')[0];
}

test('Original TeacherLayout & StudentLayout shell auth contracts run natively on Hono v3', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-shell-auth-'));
  const server = createOwnClassV3Server({
    databasePath: path.join(tmpDir, 'ownclass.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir: path.join(tmpDir, 'backups'),
    adminPrincipalIds: [],
  });
  const app = server.app;

  try {
    // 1. GET /api/public/config & GET /api/public/teacher/status (before setup)
    const cfgRes = await app.request('http://localhost/api/public/config');
    assert.equal(cfgRes.status, 200);
    const cfgBody = await cfgRes.json();
    assert.equal(cfgBody.ok, true);
    assert.equal(typeof cfgBody.data.pwaEnabled, 'boolean');
    assert.equal(typeof cfgBody.data.publicUrl, 'string');

    const statusBefore = await (await app.request('http://localhost/api/public/teacher/status')).json();
    assert.equal(statusBefore.ok, true);
    assert.equal(statusBefore.data.hasTeacher, false);

    // 2. POST /api/public/teacher/setup (first teacher -> isAdmin: true)
    const setupRes = await app.request('http://localhost/api/public/teacher/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'teacher_one', password: 'Password123!' }),
    });
    assert.equal(setupRes.status, 201);
    const setupBody = await setupRes.json();
    assert.equal(setupBody.ok, true);
    assert.equal(setupBody.data.loginName, 'teacher_one');
    assert.equal(setupBody.data.isAdmin, true);
    assert.equal(setupBody.data.accountKind, 'class');
    const teacherCookie = cookiePair(setupRes);

    const statusAfter = await (await app.request('http://localhost/api/public/teacher/status')).json();
    assert.equal(statusAfter.data.hasTeacher, true);

    // Second setup must be rejected with 409
    const dupSetup = await app.request('http://localhost/api/public/teacher/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'teacher_two', password: 'Password123!' }),
    });
    assert.equal(dupSetup.status, 409);

    // 3. GET /api/teacher/me (TeacherLayout guard — works with cookie alone, no x-portal needed)
    const meT = await app.request('http://localhost/api/teacher/me', {
      headers: { Cookie: teacherCookie },
    });
    assert.equal(meT.status, 200);
    const meTBody = await meT.json();
    assert.equal(meTBody.ok, true);
    assert.equal(meTBody.data.loginName, 'teacher_one');

    // 4. Create student via v3 /api/students, then login via original GET /api/public/s/:token
    const stuCreate = await app.request('http://localhost/api/students', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie, 'x-portal': 'teacher' },
      body: JSON.stringify({ displayName: '张同学' }),
    });
    assert.equal(stuCreate.status, 201);
    const loginToken = (await stuCreate.json()).value.loginToken;

    const stuLink = await app.request(`http://localhost/api/public/s/${encodeURIComponent(loginToken)}`);
    assert.equal(stuLink.status, 200);
    const stuLinkBody = await stuLink.json();
    assert.equal(stuLinkBody.ok, true);
    assert.equal(stuLinkBody.data.displayName, '张同学');
    assert.equal(stuLinkBody.data.accountKind, 'class');
    const studentCookie = cookiePair(stuLink);

    // 5. GET /api/student/me (StudentLayout guard)
    const meS = await app.request('http://localhost/api/student/me', {
      headers: { Cookie: studentCookie },
    });
    assert.equal(meS.status, 200);
    assert.equal((await meS.json()).data.displayName, '张同学');

    // 6. Logout revokes sessions in SQLite
    const logoutT = await app.request('http://localhost/api/teacher/logout', {
      method: 'POST',
      headers: { Cookie: teacherCookie },
    });
    assert.equal(logoutT.status, 200);
    const meTAfter = await app.request('http://localhost/api/teacher/me', {
      headers: { Cookie: teacherCookie },
    });
    assert.equal(meTAfter.status, 401);

    const logoutS = await app.request('http://localhost/api/student/logout', {
      method: 'POST',
      headers: { Cookie: studentCookie },
    });
    assert.equal(logoutS.status, 200);
    const meSAfter = await app.request('http://localhost/api/student/me', {
      headers: { Cookie: studentCookie },
    });
    assert.equal(meSAfter.status, 401);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
