import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { studentCreateDataSchema, courseDataSchema, courseSummarySchema, courseListDataSchema, courseDetailDataSchema, studentAssignmentListDataSchema, studentRecordsDataSchema, teacherAttemptListDataSchema } from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const markdown = `---\nkind: practice\nunit: u_contract\ntitle: Contract exercise\n---\n\n::::question{id=q1 type=choice difficulty=1}\nPick one\n- [x] 1\n- [ ] 2\n::::\n`;
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-contract-'));
  const options = { databasePath: path.join(dir, 'ownclass.db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups'), adminPrincipalIds: [] };
  let server = createOwnClassV3Server(options);
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function req(cookie, url, data, status = 200, method = 'POST') {
    const res = await server.app.request(`http://localhost${url}`, { headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-portal': cookie.includes('student') ? 'student' : 'teacher' }, ...(data !== undefined ? { method, body: JSON.stringify(data) } : {}) });
    const body = await res.json();
    assert.equal(res.status, status, `${url}: ${JSON.stringify(body)}`);
    return { body, cookie: res.headers.get('set-cookie')?.split(';')[0] };
  }
  const tc = (await req('', '/api/public/teacher/setup', { loginName: 'contract_teacher', password: 'Testing-only-123!' }, 201)).cookie;
  const doc = (await req(tc, '/api/teacher/import/commit', { markdown, filename: 'contract.md' })).body.data;
  const course = (await req(tc, '/api/teacher/courses', { name: 'Test course' }, 201)).body.data;
  const student = (await req(tc, '/api/teacher/students', { displayName: 'Test student' }, 201)).body.data;
  const sc = (await req('', '/api/public/s/' + encodeURIComponent(student.linkToken))).cookie;
  const other = (await req(tc, '/api/teacher/students', { displayName: 'Initially assigned' }, 201)).body.data;
  const makeAssignment = async (studentIds = [student.student.id]) => (await req(tc, '/api/teacher/assignments', { title: 'Test assignment', courseId: course.id, unitIds: [doc.unitId], studentIds }, 201)).body.data.assignments[0].id;
  const id = await makeAssignment([other.student.id]);
  const list = async () => (await req(sc, '/api/student/assignments')).body.data;
  const open = async (assignmentId = id) => (await req(sc, `/api/student/assignments/${assignmentId}/attempt`, {})).body.data.runId;
  const enroll = async () => {
    await req(tc, `/api/teacher/courses/${course.id}/members`, { studentIds: [student.student.id] });
    assert.equal((await list()).assignments.length, 0, 'course membership alone must not grant assignment access');
    await req(tc, `/api/teacher/assignments/${id}`, { addStudentIds: [student.student.id] }, 200, 'PATCH');
  };
  return { req, tc, sc, student, get server() { return server; }, id, list, open, enroll, makeAssignment, restart() { server.close(); server = createOwnClassV3Server(options); } };
}

test('course member add and remove satisfy the null response consumed by the UI', async t => {
  const f = await fixture(t);
  const course = (await f.req(f.tc, '/api/teacher/courses', { name: 'Membership contract' }, 201)).body.data;
  const path = `/api/teacher/courses/${course.id}/members`;
  assert.equal((await f.req(f.tc, path, { studentIds: [f.student.student.id] })).body.data, null);
  assert.ok((await f.req(f.tc, '/api/teacher/courses')).body.data.courses.find(c => c.id === course.id).memberIds.includes(f.student.student.id));
  assert.equal((await f.req(f.tc, path, { studentIds: [f.student.student.id] }, 200, 'DELETE')).body.data, null);
  assert.deepEqual((await f.req(f.tc, '/api/teacher/courses')).body.data.courses.find(c => c.id === course.id).memberIds, []);
});

test('course create and update return the metadata contract consumed by the actual form', async t => {
  const f = await fixture(t);
  const created = (await f.req(f.tc, '/api/teacher/courses', { title: 'Created through form', description: 'Description' }, 201)).body.data;
  const course = courseDataSchema.parse(created);
  assert.equal(course.title, 'Created through form');
  const updated = courseDataSchema.parse((await f.req(f.tc, '/api/teacher/courses/' + course.id, { name: 'Renamed' }, 200, 'PATCH')).body.data);
  assert.equal(updated.title, 'Renamed');
  const detail = (await f.req(f.tc, '/api/teacher/courses/' + course.id)).body.data;
  assert.equal(detail.name, 'Renamed');
});

test('student creation generates a working initial password only when none was supplied', async t => {
  const f = await fixture(t);
  const created = studentCreateDataSchema.parse((await f.req(f.tc, '/api/teacher/students', { displayName: 'Generated password', loginName: 'generated_login' }, 201)).body.data);
  assert.ok(created.initialPassword); assert.equal(created.student.hasPassword, true); assert.equal(created.student.passwordEnabled, true);
  await f.req('', '/api/public/student/login', { loginName: 'generated_login', password: created.initialPassword });
  const explicit = studentCreateDataSchema.parse((await f.req(f.tc, '/api/teacher/students', { displayName: 'Explicit password', loginName: 'explicit_login', password: 'Synthetic-only-123!' }, 201)).body.data);
  assert.equal(explicit.initialPassword, null);
  await f.req('', '/api/public/student/login', { loginName: 'explicit_login', password: 'Synthetic-only-123!' });
  await f.req(f.tc, '/api/teacher/students', { displayName: 'Duplicate login', loginName: 'generated_login' }, 409);
  const list = (await f.req(f.tc, '/api/teacher/students')).body.data;
  assert.equal(JSON.stringify(list).includes(created.initialPassword), false);
  assert.equal(list.students.some(s => s.displayName === 'Duplicate login'), false);
});

for (const method of ['password', 'public-link']) {
  test(`disabling ${method} login rejects new authentication across restart`, async t => {
    const f = await fixture(t);
    const field = method === 'password' ? 'passwordEnabled' : 'linkEnabled';
    const login = async expected => {
      const result = method === 'password'
        ? await f.req('', '/api/public/student/login', { loginName: f.student.student.loginName, password: f.student.initialPassword }, expected)
        : await f.req('', '/api/public/s/' + f.student.linkToken, undefined, expected);
      if (expected !== 200) assert.equal(result.cookie, undefined, 'rejected login must not issue a session cookie');
    };
    await login(200);
    await f.req(f.tc, '/api/teacher/students/' + f.student.student.id, { [field]: false }, 200, 'PATCH');
    f.restart();
    await login(401);
    await f.req(f.tc, '/api/teacher/students/' + f.student.student.id, { [field]: true }, 200, 'PATCH');
    await login(200);
  });
}

test('student me reports the persisted login name and enabled methods, not placeholder flags', async t => {
  const f = await fixture(t);
  await f.req(f.tc, '/api/teacher/students/' + f.student.student.id, { loginName: 'changed_login', linkEnabled: false, passwordEnabled: true }, 200, 'PATCH');
  const me = (await f.req(f.sc, '/api/student/me')).body.data;
  assert.equal(me.loginName, 'changed_login');
  assert.equal(me.linkEnabled, false);
  assert.equal(me.passwordEnabled, true);
  await f.req('', '/api/public/student/login', { loginName: 'changed_login', password: f.student.initialPassword });
  await f.req('', '/api/public/student/login', { loginName: f.student.student.loginName, password: f.student.initialPassword }, 401);
});

test('student login rename collisions and malformed patches preserve the old profile and credential', async t => {
  const f = await fixture(t);
  const created = (await f.req(f.tc, '/api/teacher/students', { displayName: 'Reserved name', loginName: 'reserved_login' }, 201)).body.data;
  await f.req(f.tc, '/api/teacher/students/' + f.student.student.id, { loginName: 'reserved_login', displayName: 'Must not persist' }, 409, 'PATCH');
  await f.req(f.tc, '/api/teacher/students/' + f.student.student.id, { passwordEnabled: 'false' }, 400, 'PATCH');
  await f.req('', '/api/public/student/login', { loginName: f.student.student.loginName, password: f.student.initialPassword });
  await f.req('', '/api/public/student/login', { loginName: 'reserved_login', password: created.initialPassword });
  const profile = (await f.req(f.tc, '/api/teacher/students')).body.data.students.find(s => s.id === f.student.student.id);
  assert.equal(profile.displayName, 'Test student');
  assert.equal(profile.loginName, f.student.student.loginName);
  assert.equal(profile.passwordEnabled, true);
});

test('unreadable stored login controls never fall back to enabled authentication', async t => {
  const f = await fixture(t);
  f.server.handle.app.kernel.store.db.prepare("UPDATE host_kv_prefs SET value_json=? WHERE scope_id=? AND pref_key='student_meta'").run('{invalid', f.student.student.studentId);
  await f.req('', '/api/public/s/' + f.student.linkToken, undefined, 401);
  await f.req('', '/api/public/student/login', { loginName: f.student.student.loginName, password: f.student.initialPassword }, 401);
});

test('student assignment cards satisfy the public contract without disclosing answers', async (t) => {
  const f = await fixture(t);
  assert.deepEqual((await f.list()).assignments, []);
  await f.req(f.sc, `/api/student/assignments/${f.id}/attempt`, {}, 404);
  await f.enroll();
  const data = await f.list();
  assert.equal(studentAssignmentListDataSchema.safeParse(data).success, true, JSON.stringify(data));
  assert.deepEqual(data.assignments[0].units.map(u => u.title), ['u_contract']);
  assert.equal(data.assignments[0].questionCount, 1);
  assert.equal(data.assignments[0].status, 'not_started');
  assert.equal(JSON.stringify(data).includes('Pick one'), false);
});

test('reopening and concurrent opening resume one assignment run, including after restart', async (t) => {
  const f = await fixture(t); await f.enroll();
  const ids = await Promise.all([f.open(), f.open(), f.open()]);
  assert.equal(new Set(ids).size, 1, 'refresh/StrictMode must not create duplicate runs');
  assert.equal((await f.list()).assignments[0].status, 'in_progress');
  const other = await f.makeAssignment();
  assert.notEqual(await f.open(other), ids[0], 'the same spec in another assignment is a separate run');
  f.restart();
  assert.equal(await f.open(), ids[0]);
});

test('teacher record contracts accept legacy non-UUID student IDs via public UUID aliases', async (t) => {
  const f = await fixture(t);
  const ts = f.server.sessionStore.findByToken(f.tc.split('=')[1]);
  const rawStudentId = 'stu_' + crypto.randomBytes(8).toString('hex');
  const loginToken = 'stulnk_' + crypto.randomBytes(16).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(loginToken, 'utf8').digest('hex');
  f.server.handle.app.kernel.store.db.prepare(
    'INSERT INTO host_students (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(rawStudentId, ts.namespaceId, 'Native student', tokenHash, '2099-01-01T00:00:00.000Z', '2026-11-27T00:00:00.000Z');
  const cookie = (await f.req('', '/api/public/s/' + encodeURIComponent(loginToken))).cookie;
  await f.req(f.tc, '/api/teacher/courses/' + (await f.req(f.tc, '/api/teacher/courses')).body.data.courses[0].id + '/members', { studentIds: [rawStudentId] });
  const publicStudent = (await f.req(f.tc, '/api/teacher/students')).body.data.students.find(s => s.displayName === 'Native student');
  await f.req(f.tc, `/api/teacher/assignments/${f.id}`, { addStudentIds: [publicStudent.id] }, 200, 'PATCH');
  await f.req(cookie, `/api/student/assignments/${f.id}/attempt`, {});
  const data = (await f.req(f.tc, '/api/teacher/attempts')).body.data;
  assert.equal(teacherAttemptListDataSchema.safeParse(data).success, true);
  const id = data.attempts[0].studentId;
  assert.equal((await f.req(f.tc, '/api/teacher/attempts?studentId=' + id)).body.data.attempts.length, 1);
});

test('teacher and student record counts satisfy the shared contracts for a new run', async (t) => {
  const f = await fixture(t); await f.enroll(); await f.open();
  const sr = (await f.req(f.sc, '/api/student/records')).body.data;
  const tr = (await f.req(f.tc, '/api/teacher/attempts')).body.data;
  assert.equal(studentRecordsDataSchema.safeParse(sr).success, true, JSON.stringify(sr));
  assert.equal(teacherAttemptListDataSchema.safeParse(tr).success, true, JSON.stringify(tr));
  assert.deepEqual(sr.records[0].answerProgress, { answeredCount: 0, totalCount: 1 });
  assert.equal(sr.records[0].resultCounts, null, 'unfinished record must not expose result counts');
  assert.deepEqual(tr.attempts[0].resultCounts, { correctCount: 0, totalCount: 1, pendingCount: 0, pendingSelfReviewCount: 0, wrongCount: 0, unansweredCount: 0 });
});

test("course delete guard blocks courses with work, cascades empty course kv prefs, and unifies summary counts", async (t) => {
  const f = await fixture(t);
  const delMissing = await f.server.app.request("http://localhost/api/teacher/courses/" + crypto.randomUUID(), {
    method: "DELETE",
    headers: { Cookie: f.tc, "x-portal": "teacher" },
  });
  assert.equal(delMissing.status, 404);
  assert.equal((await delMissing.json()).error, "COURSE_NOT_FOUND");

  const activeCourseId = (await f.req(f.tc, "/api/teacher/courses")).body.data.courses[0].id;
  const delWithAssignment = await f.server.app.request("http://localhost/api/teacher/courses/" + activeCourseId, {
    method: "DELETE",
    headers: { Cookie: f.tc, "x-portal": "teacher" },
  });
  assert.equal(delWithAssignment.status, 409);
  assert.equal((await delWithAssignment.json()).error, "COURSE_HAS_ATTEMPTS");

  const imported = (await f.req(f.tc, "/api/teacher/import/commit", { markdown, filename: "summary-sync.md" })).body.data;
  const c2 = (await f.req(f.tc, "/api/teacher/courses", { name: "Practice-only course" }, 201)).body.data;
  await f.req(f.tc, `/api/teacher/courses/${c2.id}/members`, { studentIds: [f.student.student.id] });
  const added = (await f.req(f.tc, `/api/teacher/courses/${c2.id}/items`, { items: [{ kind: "unit", refId: imported.unitId }], visible: true }, 201)).body.data.added[0];
  await f.req(f.sc, `/api/student/courses/${c2.id}/units/${imported.unitId}/attempt`, {});

  const listed = courseListDataSchema.parse((await f.req(f.tc, "/api/teacher/courses")).body.data).courses.find(c => c.id === c2.id);
  const detail = courseDetailDataSchema.parse((await f.req(f.tc, "/api/teacher/courses/" + c2.id)).body.data);
  const rawPatched = (await f.req(f.tc, "/api/teacher/courses/" + c2.id, { name: "Practice-only renamed" }, 200, "PATCH")).body.data;
  assert.equal(courseDataSchema.parse(rawPatched).title, "Practice-only renamed");
  const patched = courseSummarySchema.parse(rawPatched);
  assert.equal(listed.hasAttempts, true);
  assert.equal(detail.hasAttempts, true);
  assert.equal(patched.hasAttempts, true);
  assert.equal(listed.itemCount, 1);
  assert.equal(patched.itemCount, 1);
  assert.equal(listed.visibleItemCount, 1);
  assert.equal(patched.visibleItemCount, 1);
  assert.deepEqual(listed.memberIds, [f.student.student.id]);
  assert.deepEqual(patched.memberIds, [f.student.student.id]);
  const delWithCourseAttempt = await f.server.app.request("http://localhost/api/teacher/courses/" + c2.id, {
    method: "DELETE",
    headers: { Cookie: f.tc, "x-portal": "teacher" },
  });
  assert.equal(delWithCourseAttempt.status, 409);
  assert.equal((await delWithCourseAttempt.json()).error, "COURSE_HAS_ATTEMPTS");
  assert.ok(added.id);

  // Empty course with archived meta, section parent prefs, and item publishAt cleans up 100% of host_kv_prefs
  const emptyCourse = (await f.req(f.tc, "/api/teacher/courses", { name: "Disposable empty course" }, 201)).body.data;
  const section = (await f.req(f.tc, `/api/teacher/courses/${emptyCourse.id}/catalog`, { action: "createFolder", title: "Week 1", parentId: null }, 201)).body.data;
  const item = (await f.req(f.tc, `/api/teacher/courses/${emptyCourse.id}/items`, { items: [{ kind: "unit", refId: imported.unitId }], visible: true }, 201)).body.data.added[0];
  await f.req(f.tc, `/api/teacher/courses/${emptyCourse.id}/catalog`, { action: "move", ids: [item.id], parentId: section.id }, 200);
  await f.req(f.tc, `/api/teacher/course-items/${item.id}`, { publishAt: "2099-01-01T00:00:00.000Z" }, 200, "PATCH");
  await f.req(f.tc, "/api/teacher/courses/" + emptyCourse.id, { archived: true }, 200, "PATCH");

  const db = f.server.handle.app.kernel.store.db;
  const prefsBefore = db.prepare("SELECT COUNT(*) AS n FROM host_kv_prefs WHERE scope_id IN (?, ?)").get(emptyCourse.id, item.id).n;
  assert.equal(prefsBefore, 3);
  const delEmpty = await f.server.app.request("http://localhost/api/teacher/courses/" + emptyCourse.id, {
    method: "DELETE",
    headers: { Cookie: f.tc, "x-portal": "teacher" },
  });
  assert.equal(delEmpty.status, 200);
  const prefsAfter = db.prepare("SELECT COUNT(*) AS n FROM host_kv_prefs WHERE scope_id IN (?, ?)").get(emptyCourse.id, item.id).n;
  assert.equal(prefsAfter, 0);
  assert.ok(db.prepare("SELECT 1 FROM host_kv_prefs WHERE scope_id = ?").get(f.student.student.studentId));
});
