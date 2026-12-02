import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assignmentCreateRequestSchema, assignmentCheckRequestSchema, learningPackExportRequestSchema } from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const markdown = '---\nkind: practice\nunit: readiness\ntitle: Readiness\n---\n\n::::question{id=q1 type=choice difficulty=1}\nPick one\n- [x] 1\n- [ ] 2\n::::\n';

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-release-'));
  const server = createOwnClassV3Server({ databasePath: path.join(dir, 'ownclass.db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups') });
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const req = (cookie, url, body) => server.app.request('http://localhost' + url, {
    headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-portal': cookie.includes('student') ? 'student' : 'teacher' },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  });
  const registration = await req('', '/api/auth/register-teacher', { username: 'release_teacher', password: 'Synthetic-only-123!', displayName: 'Release teacher' });
  assert.equal(registration.status, 201);
  const teacher = registration.headers.get('set-cookie').split(';')[0];
  const students = [];
  for (const displayName of ['Selected student', 'Unselected student']) {
    const created = await req(teacher, '/api/teacher/students', { displayName });
    assert.equal(created.status, 201);
    const { data } = await created.json();
    const login = await req('', '/api/auth/student-link-login', { loginToken: data.linkToken });
    assert.equal(login.status, 200);
    students.push({ id: data.student.id, cookie: login.headers.get('set-cookie').split(';')[0] });
  }
  const imported = await req(teacher, '/api/teacher/import/commit', { markdown, filename: 'release.md' });
  assert.equal(imported.status, 200);
  const doc = (await imported.json()).data;
  const input = assignmentCreateRequestSchema.parse({ operationId: randomUUID(), unitIds: [doc.unitId], studentIds: [students[0].id], unitGrouping: 'separate', answerRelease: 'on_submit', allowPerQuestionFeedback: false, allowRedo: false });
  return { req, teacher, students, doc, input };
}

test('release: the real assignment precheck accepts the wizard contract', async t => {
  const f = await fixture(t);
  const body = assignmentCheckRequestSchema.parse({ unitIds: f.input.unitIds, studentIds: f.input.studentIds });
  const res = await f.req(f.teacher, '/api/teacher/assignments/check', body);
  assert.equal(res.status, 200, 'missing route is not an empty history');
  assert.deepEqual((await res.json()).data.hints, []);
});

test('release: publishing a selected unit supports the optional default title', async t => {
  const f = await fixture(t);
  const res = await f.req(f.teacher, '/api/teacher/assignments', f.input);
  assert.equal(res.status, 201, 'the formal create contract does not require a title');
  const { data } = await res.json();
  assert.equal(data.assignments.length, 1);
  assert.deepEqual(data.assignments[0].units.map(unit => unit.unitId), [f.doc.unitId]);
  assert.equal(data.assignments[0].totalQuestionCount, 1);
});

test('release: a successful publish preserves teacher feedback and redo restrictions', async t => {
  const f = await fixture(t);
  const res = await f.req(f.teacher, '/api/teacher/assignments', { ...f.input, title: 'Selected only' });
  assert.equal(res.status, 201);
  const card = (await res.json()).data.assignments[0];
  assert.equal(card.allowPerQuestionFeedback, false, 'a teacher restriction must not be silently widened');
  assert.equal(card.allowRedo, false);
  assert.equal(card.studentCount, 1);
  assert.equal(card.rosterStats.notStarted, 1);
});

test('release: an unselected student cannot see a no-course assignment', async t => {
  const f = await fixture(t);
  const res = await f.req(f.teacher, '/api/teacher/assignments', { ...f.input, title: 'Selected only' });
  assert.equal(res.status, 201);
  const assignmentId = (await res.json()).data.assignments[0].id;
  const other = f.students[1].cookie;
  const list = await f.req(other, '/api/student/assignments');
  assert.equal(list.status, 200);
  assert.equal((await list.json()).data.assignments.some(a => a.id === assignmentId), false, 'no course does not mean all students');
  assert.equal((await f.req(other, `/api/student/assignments/${assignmentId}/attempt`, {})).status, 404);
});

test('release: learning-pack rejects requests missing scope, modules, and goal', async t => {
  const f = await fixture(t);
  for (const url of ['/api/teacher/export/learning-pack/preview', '/api/teacher/export/learning-pack']) {
    const res = await f.req(f.teacher, url, {});
    assert.equal(res.status, 400, url + ' must validate its public request contract');
  }
});

test('release: a valid learning-pack request produces a ZIP, not a mislabeled CSV', async t => {
  const f = await fixture(t);
  const body = learningPackExportRequestSchema.parse({ scope: { studentIds: [f.students[0].id], days: 'all' }, modules: { summaries: true }, goal: 'diagnose-weakness', privacy: { anonymize: true } });
  const res = await f.req(f.teacher, '/api/teacher/export/learning-pack', body);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /application\/zip/);
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
});
