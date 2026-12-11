import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { publicSessionResponseSchema } from '@tutor/contract';
import { cloneBlankV3DataDir, openFastV3Server } from '../harness/in-process-v3-server.mjs';

const ORIGIN = 'http://localhost';

function getCookie(setCookies, name) {
  return (setCookies.find((c) => c.startsWith(`${name}=`)) ?? '').split(';')[0] ?? '';
}

test('PR-D [D3]: GET /api/public/session always returns HTTP 200 (private, no-store) across anonymous, class, valid personal pair, orphaned/mismatched personal pair, and disabled account states', async (t) => {
  const prevSecret = process.env.OWNCLASS_SECRET_KEY;
  process.env.OWNCLASS_SECRET_KEY = 'synthetic-prd-public-session-secret';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-prd-session-'));
  cloneBlankV3DataDir(dir, { dbFileName: 'ownclass.db', writeSecretFile: false });

  const now = '2026-12-11T10:00:00.000Z';
  const clock = { nowIso: () => now, monotonicMs: () => Date.parse(now) };
  let adminIds = [];
  const server = openFastV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    sharedDir: path.join(dir, 'shared'),
    clock,
    get adminPrincipalIds() {
      return adminIds;
    },
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevSecret === undefined) delete process.env.OWNCLASS_SECRET_KEY;
    else process.env.OWNCLASS_SECRET_KEY = prevSecret;
  });

  async function req(urlPath, { method = 'GET', cookie = '', portal = '', body } = {}) {
    const headers = { origin: ORIGIN, 'sec-fetch-site': 'same-origin' };
    if (cookie) headers.cookie = cookie;
    if (portal) headers['x-portal'] = portal;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await server.app.request(
      new Request(`${ORIGIN}${urlPath}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const json = await res.json();
    return {
      status: res.status,
      cacheControl: res.headers.get('cache-control'),
      json,
      cookies: res.headers.getSetCookie?.() ?? [],
    };
  }

  // 1) Anonymous cold probe -> 200 { teacher: null, student: null }
  const anon = await req('/api/public/session');
  assert.equal(anon.status, 200);
  assert.equal(anon.cacheControl, 'private, no-store');
  assert.deepEqual(publicSessionResponseSchema.parse(anon.json), {
    ok: true,
    data: { teacher: null, student: null },
  });

  // 2) Class teacher (first teacher = admin) + class student
  const setup = await req('/api/public/teacher/setup', {
    method: 'POST',
    body: { loginName: 'class_admin', password: 'Password123!' },
  });
  assert.equal(setup.status, 201);
  const classTeacherCookie = getCookie(setup.cookies, 'tutor_session');

  const classTeacherSnap = await req('/api/public/session', { cookie: classTeacherCookie });
  assert.equal(classTeacherSnap.status, 200);
  assert.equal(classTeacherSnap.json.data.teacher.loginName, 'class_admin');
  assert.equal(classTeacherSnap.json.data.teacher.accountKind, 'class');
  assert.equal(classTeacherSnap.json.data.teacher.isAdmin, true);
  assert.equal(classTeacherSnap.json.data.student, null);

  const stuCreate = await req('/api/teacher/students', {
    method: 'POST',
    cookie: classTeacherCookie,
    portal: 'teacher',
    body: { displayName: '班级小王', loginName: 'class_wang', password: 'Password123!' },
  });
  assert.equal(stuCreate.status, 201);

  const stuLogin = await req('/api/public/student/login', {
    method: 'POST',
    body: { loginName: 'class_wang', password: 'Password123!' },
  });
  assert.equal(stuLogin.status, 200);
  const classStudentCookie = getCookie(stuLogin.cookies, 'tutor_student_session');

  // 3) Class student only + dual class cookies coexisting
  const classStudentSnap = await req('/api/public/session', { cookie: classStudentCookie });
  assert.equal(classStudentSnap.status, 200);
  assert.equal(classStudentSnap.json.data.teacher, null);
  assert.equal(classStudentSnap.json.data.student.displayName, '班级小王');
  assert.equal(classStudentSnap.json.data.student.accountKind, 'class');

  const dualClassSnap = await req('/api/public/session', {
    cookie: `${classTeacherCookie}; ${classStudentCookie}`,
  });
  assert.equal(dualClassSnap.status, 200);
  assert.equal(dualClassSnap.json.data.teacher.loginName, 'class_admin');
  assert.equal(dualClassSnap.json.data.student.displayName, '班级小王');

  // 4) Enable personal registration invite code and register two personal accounts
  const db = server.handle.app.kernel.store.db;
  db.prepare(
    `INSERT OR REPLACE INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
     VALUES ('__system__', '__admin__', 'settings', '{"allowRegistration":true,"personalInviteCode":"INVITE-PRD"}', ?)`,
  ).run(now);

  const p1Reg = await req('/api/public/personal/register', {
    method: 'POST',
    body: {
      loginName: 'personal_one',
      password: 'Password123!',
      inviteCode: 'INVITE-PRD',
      displayName: '个人一号',
    },
  });
  assert.equal(p1Reg.status, 201);
  const p1TCookie = getCookie(p1Reg.cookies, 'tutor_session');
  const p1SCookie = getCookie(p1Reg.cookies, 'tutor_student_session');

  // Valid personal pair -> both sides returned with accountKind: 'personal'
  const p1Valid = await req('/api/public/session', { cookie: `${p1TCookie}; ${p1SCookie}` });
  assert.equal(p1Valid.status, 200);
  assert.equal(p1Valid.json.data.teacher.loginName, 'personal_one');
  assert.equal(p1Valid.json.data.teacher.accountKind, 'personal');
  assert.equal(p1Valid.json.data.student.displayName, '个人一号');
  assert.equal(p1Valid.json.data.student.accountKind, 'personal');

  // 5) Half-broken personal pair (orphaned student cookie or orphaned teacher cookie) & mismatched session_group_id
  const orphanPersonalStu = await req('/api/public/session', { cookie: p1SCookie });
  assert.equal(orphanPersonalStu.status, 200);
  assert.deepEqual(
    orphanPersonalStu.json.data,
    { teacher: null, student: null },
    'orphaned personal student cookie must be nulled out so / never renders a false green personal card',
  );

  const orphanPersonalTea = await req('/api/public/session', { cookie: p1TCookie });
  assert.equal(orphanPersonalTea.status, 200);
  assert.deepEqual(orphanPersonalTea.json.data, { teacher: null, student: null });

  // Class teacher + orphaned personal student cookie -> class teacher kept, orphaned personal student nulled out
  const classTeaWithOrphanPersonalStu = await req('/api/public/session', {
    cookie: `${classTeacherCookie}; ${p1SCookie}`,
  });
  assert.equal(classTeaWithOrphanPersonalStu.status, 200);
  assert.equal(classTeaWithOrphanPersonalStu.json.data.teacher.loginName, 'class_admin');
  assert.equal(classTeaWithOrphanPersonalStu.json.data.student, null);

  // Re-login personal_one to mint a second session_group_id, then mix old teacher cookie + new student cookie
  const p1Login2 = await req('/api/public/personal/login', {
    method: 'POST',
    body: { loginName: 'personal_one', password: 'Password123!' },
  });
  assert.equal(p1Login2.status, 200);
  const p1SCookieGroup2 = getCookie(p1Login2.cookies, 'tutor_student_session');

  const groupMismatchSnap = await req('/api/public/session', {
    cookie: `${p1TCookie}; ${p1SCookieGroup2}`,
  });
  assert.equal(groupMismatchSnap.status, 200);
  assert.deepEqual(
    groupMismatchSnap.json.data,
    { teacher: null, student: null },
    'mismatched session_group_id personal pair must null out both sides matching /api/public/personal/session/check',
  );

  // Cross-account personal pair (personal_one teacher + personal_two student) -> both nulled out
  const p2Reg = await req('/api/public/personal/register', {
    method: 'POST',
    body: {
      loginName: 'personal_two',
      password: 'Password123!',
      inviteCode: 'INVITE-PRD',
      displayName: '个人二号',
    },
  });
  assert.equal(p2Reg.status, 201);
  const p2SCookie = getCookie(p2Reg.cookies, 'tutor_student_session');

  const crossPersonalSnap = await req('/api/public/session', {
    cookie: `${p1TCookie}; ${p2SCookie}`,
  });
  assert.equal(crossPersonalSnap.status, 200);
  assert.deepEqual(crossPersonalSnap.json.data, { teacher: null, student: null });

  // 6) Disabled account -> 200 { teacher: null, student: null } (never 401/403/500)
  const p1AccountId = db
    .prepare("SELECT account_id FROM host_accounts WHERE username = 'personal_one'")
    .pluck()
    .get();
  db.prepare('INSERT INTO host_disabled_accounts (account_id, disabled_at) VALUES (?, ?)').run(
    p1AccountId,
    now,
  );
  const p1Login2TCookie = getCookie(p1Login2.cookies, 'tutor_session');
  const disabledSnap = await req('/api/public/session', {
    cookie: `${p1Login2TCookie}; ${p1SCookieGroup2}`,
  });
  assert.equal(disabledSnap.status, 200);
  assert.deepEqual(disabledSnap.json.data, { teacher: null, student: null });
});
