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
import { isAllowedHttpsUrl, resolvesToPublicAddresses } from '../../apps/server/dist/ai-provider-diagnostics.js';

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

    // Second setup must be rejected with 409 TEACHER_EXISTS
    const dupSetup = await app.request('http://localhost/api/public/teacher/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'teacher_two', password: 'Password123!' }),
    });
    assert.equal(dupSetup.status, 409);
    assert.equal((await dupSetup.json()).error, 'TEACHER_EXISTS');

    // Legacy non-UUID teacher account_id must normalize identically across /api/teacher/me and /api/admin/teachers
    server.handle.app.kernel.store.db.prepare(
      "INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at) VALUES ('tch_e07c45e28fc5ff84', 'ns_legacy_tch', 'teacher', 'legacy_tch', '00112233445566778899aabbccddeeff', '00', 'Legacy Teacher', '2026-11-27T00:00:00.000Z')"
    ).run();
    const legacySess = server.sessionStore.createSession({ subjectType: 'teacher', subjectId: 'tch_e07c45e28fc5ff84', namespaceId: 'ns_legacy_tch', nowIso: '2026-11-27T00:00:00.000Z' });
    const legacyMe = await (await app.request('http://localhost/api/teacher/me', { headers: { Cookie: 'tutor_session=' + legacySess.token } })).json();
    const adminList = await (await app.request('http://localhost/api/admin/teachers?status=all', { headers: { Cookie: teacherCookie } })).json();
    const legacyInAdmin = adminList.data.teachers.find(row => row.loginName === 'legacy_tch');
    assert.ok(legacyInAdmin);
    assert.equal(legacyMe.data.id, legacyInAdmin.id);

    // 3. GET /api/teacher/me (TeacherLayout guard — works with cookie alone, no x-portal needed)
    const meT = await app.request('http://localhost/api/teacher/me', {
      headers: { Cookie: teacherCookie },
    });
    assert.equal(meT.status, 200);
    const meTBody = await meT.json();
    assert.equal(meTBody.ok, true);
    assert.equal(meTBody.data.loginName, 'teacher_one');

    // 4. Create student via formal /api/teacher/students, then login via GET /api/public/s/:token
    const stuCreate = await app.request('http://localhost/api/teacher/students', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie, 'x-portal': 'teacher' },
      body: JSON.stringify({ displayName: '张同学' }),
    });
    assert.equal(stuCreate.status, 201);
    const loginToken = (await stuCreate.json()).data.linkToken;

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

test('Personal sign-in uses paired sessions and account disabling revokes the pair', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-personal-auth-'));
  const server = createOwnClassV3Server({ databasePath: path.join(tmpDir, 'ownclass.db'), blobDir: path.join(tmpDir, 'blobs'), backupDir: path.join(tmpDir, 'backups') });
  t.after(() => { server.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const request = (route, { method = 'GET', cookie = '', data, portal = 'teacher' } = {}) => server.app.request('http://localhost' + route, {
    method, headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-portal': portal },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const setup = await request('/api/public/teacher/setup', { method: 'POST', data: { loginName: 'owner', password: 'Synthetic-only-123!' } });
  assert.equal(setup.status, 201);
  const admin = cookiePair(setup);
  const inviteCode = 'personal-fixture-invite';
  const settings = (await (await request('/api/admin/settings', { cookie: admin })).json()).data;
  assert.equal((await request('/api/admin/settings', { method: 'PATCH', cookie: admin,
    data: { personalInviteCode: inviteCode, baseUpdatedAt: settings.updatedAt },
  })).status, 200);
  assert.equal((await request('/api/admin/settings', { method: 'PATCH', cookie: admin,
    data: { personalInviteCode: null, baseUpdatedAt: settings.updatedAt },
  })).status, 409);
  const data = { loginName: 'personal_alex', password: 'Synthetic-only-123!' };
  const registered = await request('/api/public/personal/register', { method: 'POST', data: { ...data, inviteCode } });
  assert.equal(registered.status, 201);
  const identity = (await registered.json()).data;
  const login = await request('/api/public/teacher/login', { method: 'POST', data });
  assert.equal(login.status, 200);
  const paired = (await login.json()).data;
  assert.equal(paired.accountKind, 'personal');
  assert.equal(paired.student.id, identity.student.id);
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  assert.equal(login.headers.getSetCookie().length, 2);
  assert.equal((await (await request('/api/teacher/me', { cookie })).json()).data.accountKind, 'personal');
  assert.equal((await (await request('/api/student/me', { cookie })).json()).data.accountKind, 'personal');
  assert.equal((await request('/api/teacher/students', { method: 'POST', cookie, data: { displayName: '班级学生' } })).status, 403);
  assert.equal((await request('/api/admin/teachers/' + identity.teacher.id + '/disable', { method: 'POST', cookie: admin })).status, 200);
  assert.equal((await request('/api/teacher/me', { cookie })).status, 401);
  assert.equal((await request('/api/student/me', { cookie })).status, 401);
  for (const route of ['/api/public/personal/login', '/api/public/teacher/login']) {
    const response = await request(route, { method: 'POST', data });
    assert.equal(response.status, 403);
    assert.equal(response.headers.has('set-cookie'), false);
  }
});

test('Device and unassigned revocation remove real scoped student sessions', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-device-sessions-'));
  const server = createOwnClassV3Server({ databasePath: path.join(tmpDir, 'ownclass.db'), blobDir: path.join(tmpDir, 'blobs'), backupDir: path.join(tmpDir, 'backups') });
  t.after(() => { server.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
  const request = (route, { method = 'GET', cookie = '', data, deviceId, portal = 'student' } = {}) => server.app.request('http://localhost' + route, {
    method, headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-portal': portal, ...(deviceId ? { 'x-tutor-device-id': deviceId } : {}) },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const teacher = cookiePair(await request('/api/public/teacher/setup', { method: 'POST', data: { loginName: 'teacher', password: 'Synthetic-only-123!' } }));
  const practiceRoute = '/api/teacher/settings/practice-feedback';
  const { updatedAt: baseUpdatedAt } = (await (await request(practiceRoute, { cookie: teacher })).json()).data;
  assert.equal((await request(practiceRoute, { method: 'PUT', cookie: teacher, data: { studentSelfReviewEnabled: true, baseUpdatedAt } })).status, 200);
  assert.equal((await request(practiceRoute, { method: 'PUT', cookie: teacher, data: { studentSelfReviewEnabled: false, baseUpdatedAt } })).status, 409);
  const created = await request('/api/teacher/students', { method: 'POST', cookie: teacher, portal: 'teacher', data: { displayName: 'Student' } });
  assert.equal(created.status, 201);
  const { student, linkToken } = (await created.json()).data;
  const deviceId = '04ba9dca-5481-4878-b2da-16549ca14a12';
  const linked = () => '/api/public/s/' + linkToken;
  const device = cookiePair(await request(linked(), { deviceId }));
  const other = cookiePair(await request(linked()));
  const registered = await server.app.request('http://localhost/api/student/devices/register', { method: 'POST', headers: {
    Cookie: device, 'x-tutor-device-id': deviceId, 'x-tutor-device-info': JSON.stringify({ deviceId, type: 'desktop' }),
  } });
  assert.equal(registered.status, 200);
  const list = (await (await request('/api/student/devices', { cookie: other })).json()).data;
  assert.equal(list.devices[0].activeSessionCount, 1);
  assert.equal(list.unassignedSessionCount, 1);
  const revoke = await request(`/api/student/devices/${deviceId}/revoke-sessions`, { method: 'POST', cookie: other });
  assert.equal((await revoke.json()).data.revoked, 1);
  assert.equal((await request('/api/student/me', { cookie: device })).status, 401);
  assert.equal((await request('/api/student/me', { cookie: other })).status, 200);
  const cursor = Buffer.from(JSON.stringify({ recordedAt: 'not-a-timestamp', seq: 1, id: deviceId })).toString('base64url');
  assert.equal((await request('/api/student/memos?cursor=' + cursor, { cookie: other })).status, 400);
  const clear = await request('/api/student/devices/unassigned-sessions/revoke', { method: 'POST', cookie: other });
  assert.equal((await clear.json()).data.revoked, 1);
  assert.equal((await request('/api/student/me', { cookie: other })).status, 401);
  const existing = cookiePair(await request(linked()));
  const settings = await request(`/api/teacher/students/${student.id}`, { method: 'PATCH', cookie: teacher, portal: 'teacher',
    data: { archived: true, linkEnabled: false, passwordEnabled: false } });
  assert.equal(settings.status, 200);
  assert.equal((await request('/api/student/me', { cookie: existing })).status, 401);
  assert.equal((await request(linked())).status, 401);
});

test('AI provider URL validation admits public HTTPS and rejects reserved address ranges', async () => {
  assert.equal(await resolvesToPublicAddresses('https://1.1.1.1/v1'), true);
  for (const address of ['[2001:2::1]', '[2001:20::1]', '[2001:4860::200:5efe:c0a8:2]', '198.51.100.1', '203.0.113.1']) {
    assert.equal(isAllowedHttpsUrl(`https://${address}/v1`), false);
  }
});
