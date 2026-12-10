import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { serve } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-report-'));
  let time = '2026-11-27T12:00:00.000Z';
  const options = { databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups'), clock: { nowIso: () => time, monotonicMs: () => Date.parse(time) } };
  let server = createOwnClassV3Server(options);
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function raw(cookie, url, data, method) {
    return server.app.request('http://localhost' + url, { method: method ?? (data === undefined ? 'GET' : 'POST'), headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-portal': cookie.includes('student') ? 'student' : 'teacher' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  }
  async function req(cookie, url, data, status = 200, method) {
    const res = await raw(cookie, url, data, method); const body = await res.json();
    assert.equal(res.status, status, url + ': ' + JSON.stringify(body)); return body.data ?? body.value;
  }
  let adminCookiePromise;
  function ensureAdmin() {
    if (!adminCookiePromise) {
      adminCookiePromise = (async () => {
        const setup = await raw('', '/api/public/teacher/setup', { loginName: 'fixture_admin', password: 'Synthetic-only-123!' });
        assert.equal(setup.status, 201);
        return setup.headers.getSetCookie()[0].split(';')[0];
      })();
    }
    return adminCookiePromise;
  }
  async function teacher(name) {
    await ensureAdmin();
    const res = await raw('', '/api/public/teacher/register', { loginName: name, password: 'Synthetic-only-123!' });
    assert.equal(res.status, 201); const cookie = res.headers.get('set-cookie').split(';')[0];
    const { token } = await req(cookie, '/api/teacher/api-token', {});
    return { cookie, token };
  }
  async function student(tc, name) {
    const created = await req(tc, '/api/teacher/students', { displayName: name }, 201);
    const res = await raw('', '/api/public/s/' + encodeURIComponent(created.linkToken));
    assert.equal(res.status, 200);
    return { id: created.student.id, cookie: res.headers.get('set-cookie').split(';')[0] };
  }
  async function personal(name) {
    const password = 'Synthetic-only-123!';
    const adminCookie = await ensureAdmin();
    const inviteCode = randomUUID();
    await req(adminCookie, '/api/admin/settings', { personalInviteCode: inviteCode }, 200, 'PATCH');
    const registration = await raw('', '/api/public/personal/register', { loginName: name, password, inviteCode });
    assert.equal(registration.status, 201);
    const cookies = registration.headers.getSetCookie().map(cookie => cookie.split(';')[0]);
    const teacherCookie = cookies.find(cookie => cookie.startsWith('tutor_session='));
    const studentCookie = cookies.find(cookie => cookie.startsWith('tutor_student_session='));
    assert.ok(teacherCookie && studentCookie);
    return { teacherCookie, studentCookie };
  }
  async function rpc(token, method, params = {}, endpoint = '/mcp', extraHeaders = {}) {
    const res = await server.app.request('http://localhost' + endpoint, { method: 'POST', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...extraHeaders }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }) });
    const text = await res.text();
    const body = res.headers.get('content-type')?.includes('text/event-stream') ? JSON.parse(text.split('\n').find(l => l.startsWith('data: ')).slice(6)) : res.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text;
    return { status: res.status, body };
  }
  const call = async (token, name, args = {}, endpoint) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args }, endpoint);
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.error, undefined, JSON.stringify(r.body));
    assert.notEqual(r.body.result.isError, true, JSON.stringify(r.body));
    return r.body.result.structuredContent ?? JSON.parse(r.body.result.content[0].text);
  };
  return { raw, req, teacher, student, personal, rpc, call, tick: value => { time = value; }, app: () => server.app, server: () => server, restart: () => { server.close(); server = createOwnClassV3Server(options); } };
}

test('MCP content reads use tenant-owned source and real DSL validation', async t => {
  const f = await fixture(t); const owner = await f.teacher('content_owner'); const other = await f.teacher('content_other');
  const markdown = '---\nkind: practice\nunit: Algebra\n---\n\n::::question{id=algebra-q1 type=choice difficulty=1}\nUnique algebra prompt\n- [x] First\n- [ ] Second\n::::\n';
  const unit = await f.req(owner.cookie, '/api/teacher/import/commit', { markdown });
  const lecture = await f.req(owner.cookie, '/api/teacher/import/commit', { markdown: '---\nkind: lecture\n---\n\n# Algebra notes\n\nPRIVATE-LECTURE-CONTENT\n' });
  const spec = await f.call(owner.token, 'get_dsl_spec');
  assert.ok(spec.content.includes('question')); assert.ok(spec.content.length > 5000);
  for (const file of ['prompt.md', 'example.md', 'schema.json', 'capabilities.json']) {
    const document = await f.call(owner.token, 'get_dsl_spec', { file }); assert.ok(document.content.length > 100);
    if (file.endsWith('.json')) assert.ok(JSON.parse(document.content));
  }
  const linted = await f.call(owner.token, 'lint_markdown', { markdown }); assert.equal(linted.valid, true);
  assert.equal((await f.call(owner.token, 'lint_markdown', { markdown: '---\nkind: practice\n---\n\n::::question{type=choice}\nMissing close\n' })).valid, false);
  const catalog = await f.call(owner.token, 'get_library_catalog'); assert.ok(catalog.units.some(row => row.id === unit.units[0].id));
  assert.equal((await f.call(owner.token, 'get_unit', { unitId: unit.units[0].id })).markdown, markdown);
  assert.ok((await f.call(owner.token, 'get_lecture', { lectureId: lecture.lectures[0].id })).markdown.includes('PRIVATE-LECTURE'));
  assert.equal((await f.call(owner.token, 'search_questions', { q: 'Unique algebra' })).questions.length, 1);
  const course = await f.req(owner.cookie, '/api/teacher/courses', { name: 'Algebra course' }, 201);
  await f.req(owner.cookie, `/api/teacher/courses/${course.id}/items`, { items: [{ kind: 'unit', refId: unit.units[0].id }] }, 201);
  assert.ok((await f.call(owner.token, 'list_courses')).courses.some(row => row.id === course.id));
  assert.equal((await f.call(owner.token, 'get_course_catalog', { courseId: course.id })).items[0].refId, unit.units[0].id);
  for (const [name, args] of [['get_unit', { unitId: unit.units[0].id }], ['get_lecture', { lectureId: lecture.lectures[0].id }], ['get_course_catalog', { courseId: course.id }]]) {
    const result = await f.rpc(other.token, 'tools/call', { name, arguments: args });
    assert.equal(result.body.result.isError, true); assert.ok(!JSON.stringify(result).includes('PRIVATE-LECTURE'));
  }
  assert.deepEqual((await f.call(other.token, 'get_library_catalog')).units, []);
  assert.deepEqual((await f.call(other.token, 'search_questions', { q: 'Unique algebra' })).questions, []);
});

test('personal content tools use the bound owner namespace and never appear on class student tokens', async t => {
  const f = await fixture(t);
  const { teacherCookie, studentCookie } = await f.personal('personal_content');
  const teacher = await f.teacher('class_content');
  const learner = await f.student(teacher.cookie, 'Class learner');
  const classConnection = await f.req(learner.cookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
  const classTools = await f.rpc(classConnection.credential.token, 'tools/list', {}, '/mcp/student');
  assert.ok(!classTools.body.result.tools.some(tool => ['get_unit', 'search_questions', 'get_library_catalog'].includes(tool.name)));
  const connection = await f.req(studentCookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
  const unit = await f.req(teacherCookie, '/api/teacher/import/commit', { markdown: '---\nkind: practice\nunit: Personal authoring\n---\n\n::::question{id=personal-q type=choice}\nOwn authored question\n- [x] First\n- [ ] Second\n::::\n' });
  assert.equal((await f.call(connection.credential.token, 'get_library_catalog', {}, '/mcp/personal')).units[0].id, unit.units[0].id);
  assert.ok((await f.call(connection.credential.token, 'get_dsl_spec', {}, '/mcp/personal')).content.includes('question'));
  const input = { scope: { days: 'all' }, modules: { summaries: true }, goal: 'period-summary' };
  assert.equal((await f.rpc(connection.credential.token, 'tools/call', { name: 'get_student_learning_pack', arguments: input }, '/mcp/personal')).body.result.isError, true);
  await f.req(studentCookie, `/api/student/ai/connections/${connection.connection.id}`, { channel: 'mcp', liveContextEnabled: true }, 200, 'PATCH');
  const pack = await f.call(connection.credential.token, 'get_student_learning_pack', input, '/mcp/personal');
  assert.equal(pack.pack.students.length, 1);
  const denied = await f.rpc(connection.credential.token, 'tools/call', { name: 'get_student_learning_pack', arguments: { ...input, scope: { studentIds: [randomUUID()] } } }, '/mcp/personal');
  assert.equal(denied.body.result.isError, true);
});

test('MCP learning packs reuse real host export and enforce student ownership', async t => {
  const f = await fixture(t); const teacher = await f.teacher('pack_mcp'); const learner = await f.student(teacher.cookie, 'Pack learner'); const other = await f.teacher('pack_other');
  const input = { scope: { studentIds: [learner.id], days: 'all' }, modules: { summaries: true }, goal: 'period-summary' };
  const pack = await f.call(teacher.token, 'get_student_learning_pack', input);
  assert.ok(pack.pack); assert.ok(pack.preview); assert.ok(pack.prompt.length > 0);
  assert.equal((await f.rpc(other.token, 'tools/call', { name: 'get_student_learning_pack', arguments: input })).body.result.isError, true);
});

test('MCP authoring commits through the shared import service and course commands round-trip through HTTP', async t => {
  const f = await fixture(t); const teacher = await f.teacher('write_mcp'); const other = await f.teacher('write_other');
  const markdown = '---\nkind: practice\nunit: Shared authoring\n---\n\n::::question{id=write-q1 type=choice}\nAuthored question\n- [x] First\n- [ ] Second\n::::\n';
  assert.equal((await f.call(teacher.token, 'import_markdown', { markdown })).valid, true);
  assert.equal((await f.call(teacher.token, 'get_library_catalog')).units.length, 0, 'preview must not publish');
  const imported = await f.call(teacher.token, 'import_markdown', { markdown, mode: 'commit' });
  const unitId = imported.units[0].id;
  const course = await f.req(teacher.cookie, '/api/teacher/courses', { name: 'MCP writing' }, 201);
  const folder = await f.call(teacher.token, 'manage_course_catalog', { courseId: course.id, command: { action: 'createFolder', title: 'First folder', parentId: null } });
  const added = await f.call(teacher.token, 'add_course_content', { courseId: course.id, items: [{ kind: 'unit', refId: unitId }], parentId: folder.id });
  assert.equal(added.added.length, 1);
  assert.equal((await f.req(teacher.cookie, `/api/teacher/courses/${course.id}`)).items.find(item => item.refId === unitId).parentId, folder.id);
  assert.equal((await f.call(teacher.token, 'add_course_content', { courseId: course.id, items: [{ kind: 'unit', refId: unitId }] })).skipped.length, 1);
  const outsider = await f.req(other.cookie, '/api/teacher/courses', { name: 'Outside' }, 201);
  const wrongRef = await f.rpc(other.token, 'tools/call', { name: 'add_course_content', arguments: { courseId: outsider.id, items: [{ kind: 'unit', refId: unitId }] } });
  assert.equal(wrongRef.body.result.isError, true);
  assert.deepEqual((await f.call(other.token, 'get_course_catalog', { courseId: outsider.id })).items, []);
  const cycle = await f.rpc(teacher.token, 'tools/call', { name: 'manage_course_catalog', arguments: { courseId: course.id, command: { action: 'move', ids: [folder.id], parentId: folder.id } } });
  assert.equal(cycle.body.result.isError, true);
  await f.call(teacher.token, 'manage_course_catalog', { courseId: course.id, command: { action: 'remove', ids: [folder.id], keepChildren: true } });
  assert.equal((await f.call(teacher.token, 'get_course_catalog', { courseId: course.id })).items[0].parentId, null);
});

test('MCP assignments use real host publication, idempotency, student visibility and tenant checks', async t => {
  const f = await fixture(t); const teacher = await f.teacher('assignment_mcp'); const learner = await f.student(teacher.cookie, 'Assigned'); const other = await f.teacher('assignment_other');
  const unit = await f.req(teacher.cookie, '/api/teacher/import/commit', { markdown: '---\nkind: practice\nunit: Assign\n---\n\n::::question{id=assignment-q type=choice}\nQuestion\n- [x] First\n- [ ] Second\n::::\n' });
  const args = { operationId: randomUUID(), unitIds: [unit.units[0].id], studentIds: [learner.id], unitGrouping: 'merged', allowRedo: false, allowPerQuestionFeedback: false };
  const created = await f.call(teacher.token, 'create_assignment', args);
  assert.deepEqual((await f.call(teacher.token, 'create_assignment', args)).assignments.map(row => row.id), created.assignments.map(row => row.id));
  assert.equal((await f.call(teacher.token, 'list_assignments')).assignments.length, 1);
  assert.equal((await f.req(learner.cookie, '/api/student/assignments')).assignments[0].id, created.assignments[0].id);
  const foreign = await f.rpc(other.token, 'tools/call', { name: 'delete_assignment', arguments: { assignmentId: created.assignments[0].id } });
  assert.equal(foreign.body.result.isError, true);
  const opened = await f.req(learner.cookie, `/api/student/assignments/${created.assignments[0].id}/attempt`, {}); assert.ok(opened.runId);
  await f.call(teacher.token, 'delete_assignment', { assignmentId: created.assignments[0].id });
  assert.deepEqual((await f.req(learner.cookie, '/api/student/assignments')).assignments, []);
});

test('MCP companions follow explicit lesson links and same-folder source without cross-folder matches', async t => {
  const f = await fixture(t); const teacher = await f.teacher('companion_mcp');
  const question = id => `::::question{id=${id} type=choice}\nQuestion\n- [x] First\n- [ ] Second\n::::\n`;
  const commit = input => f.call(teacher.token, 'import_markdown', { mode: 'commit', ...input });
  const lesson = await commit({ markdown: '---\nkind: lesson\nunit: embedded_companion\n---\n\n# Companion notes\n\n' + question('embedded'), folderName: 'Original' });
  const practice = await commit({ markdown: '---\nkind: practice\nunit: ordinary_companion\nlecture: Companion notes\n---\n\n' + question('ordinary'), folderName: 'Original' });
  const elsewhere = await commit({ markdown: '---\nkind: practice\nunit: unrelated_companion\nlecture: Companion notes\n---\n\n' + question('elsewhere'), folderName: 'Elsewhere' });
  const lectureId = lesson.lectures[0].id;
  const course = await f.req(teacher.cookie, '/api/teacher/courses', { name: 'Companions' }, 201);
  const added = await f.call(teacher.token, 'add_course_content', { courseId: course.id, items: [{ kind: 'lecture', refId: lectureId }, { kind: 'unit', refId: practice.units[0].id }], withCompanionUnits: true, visible: false });
  assert.equal(added.added.length, 3);
  assert.equal(added.added[0].refId, lectureId); assert.equal(added.added[0].companion, false);
  assert.deepEqual(new Set(added.added.filter(row => row.companion).map(row => row.refId)), new Set([lesson.units[0].id, practice.units[0].id]));
  assert.ok(added.added.every(row => row.visible === false));
  assert.equal(added.skipped.length, 1);
  assert.ok(!added.added.some(row => row.refId === elsewhere.units[0].id));
  const repeated = await f.req(teacher.cookie, `/api/teacher/courses/${course.id}/items`, { items: [{ kind: 'lecture', refId: lectureId }], withCompanionUnits: true }, 201);
  assert.equal(repeated.added.length, 0); assert.equal(repeated.skipped.length, 3);
  const db = f.server().handle.app.kernel.store.db;
  db.prepare('INSERT INTO host_library_lectures(id,namespace_id,folder_id,kind,title,markdown,deleted_at,updated_at) SELECT ?,namespace_id,folder_id,kind,title,markdown,NULL,updated_at FROM host_library_lectures WHERE id=?').run(randomUUID(), lectureId);
  const target = await f.req(teacher.cookie, '/api/teacher/courses', { name: 'Ambiguous legacy content' }, 201);
  const denied = await f.rpc(teacher.token, 'tools/call', { name: 'add_course_content', arguments: { courseId: target.id, items: [{ kind: 'lecture', refId: lectureId }], withCompanionUnits: true } });
  assert.equal(denied.body.result.isError, true); assert.match(denied.body.result.content[0].text, /COMPANION_AMBIGUOUS/);
  assert.deepEqual((await f.call(teacher.token, 'get_course_catalog', { courseId: target.id })).items, []);
});

test('shared course commands preserve legacy HTTP, reject cycles and roll back mixed batches', async t => {
  const f = await fixture(t); const teacher = await f.teacher('catalog_commands'); const other = await f.teacher('catalog_outsider');
  const markdown = '---\nkind: practice\nunit: Catalog resource\n---\n\n::::question{id=catalog-q type=choice}\nQuestion\n- [x] First\n- [ ] Second\n::::\n';
  const imported = await f.req(teacher.cookie, '/api/teacher/import/commit', { markdown });
  const unitId = imported.units[0].id;
  const course = await f.req(teacher.cookie, '/api/teacher/courses', { name: 'Commands' }, 201);
  const command = command => f.call(teacher.token, 'manage_course_catalog', { courseId: course.id, command });
  const read = () => f.call(teacher.token, 'get_course_catalog', { courseId: course.id });
  const folder = await command({ action: 'createFolder', title: 'Parent', parentId: null });
  const child = await command({ action: 'createFolder', title: 'Child', parentId: folder.id });
  const addedBatch = await f.req(teacher.cookie, `/api/teacher/courses/${course.id}/items`, { items: [{ kind: 'unit', refId: unitId }], visible: true }, 201);
  const legacy = addedBatch.added[0];
  assert.equal(legacy.kind, 'unit'); assert.equal(legacy.refId, unitId);
  const duplicateBatch = await f.req(teacher.cookie, `/api/teacher/courses/${course.id}/items`, { items: [{ kind: 'unit', refId: unitId }], visible: true }, 201);
  assert.equal(duplicateBatch.added.length, 0); assert.equal(duplicateBatch.skipped.length, 1);
  await command({ action: 'rename', id: child.id, title: 'Renamed child' });
  await command({ action: 'setVisibility', ids: [legacy.id], visible: false });
  let catalog = await read(); assert.equal(catalog.items.find(row => row.id === child.id).title, 'Renamed child');
  assert.equal(catalog.items.find(row => row.id === legacy.id).visible, false);
  await command({ action: 'reorder', ids: [legacy.id, folder.id], parentId: null });
  assert.equal((await read()).items.find(row => row.id === legacy.id).order, 0);
  const before = await read();
  for (const invalid of [
    { action: 'move', ids: [folder.id], parentId: child.id },
    { action: 'move', ids: [folder.id], parentId: legacy.id },
    { action: 'reorder', ids: [folder.id], parentId: null },
    { action: 'setVisibility', ids: [legacy.id, randomUUID()], visible: true },
  ]) {
    const denied = await f.rpc(teacher.token, 'tools/call', { name: 'manage_course_catalog', arguments: { courseId: course.id, command: invalid } });
    assert.equal(denied.body.result.isError, true); assert.deepEqual(await read(), before);
  }
  await f.req(other.cookie, `/api/teacher/courses/${course.id}/catalog`, { action: 'rename', id: folder.id, title: 'Foreign' }, 404);
  const elsewhere = await f.req(teacher.cookie, '/api/teacher/courses', { name: 'Other course' }, 201);
  await f.req(teacher.cookie, `/api/teacher/courses/${elsewhere.id}/catalog`, { action: 'setVisibility', ids: [legacy.id], visible: true }, 404);
  await f.req(teacher.cookie, `/api/teacher/courses/${elsewhere.id}/items`, { items: [{ kind: 'unit', refId: unitId }, { kind: 'unit', refId: randomUUID() }] }, 404);
  assert.deepEqual((await f.call(teacher.token, 'get_course_catalog', { courseId: elsewhere.id })).items, [], 'valid first insert must roll back with the invalid second reference');
  await command({ action: 'move', ids: [legacy.id], parentId: child.id });
  await command({ action: 'remove', ids: [folder.id], keepChildren: false });
  assert.deepEqual((await read()).items, []);
  assert.equal((await f.call(teacher.token, 'get_unit', { unitId })).id, unitId, 'removing references must not delete source');
});

test('personal authoring is confined to owned content and has no class assignment tools', async t => {
  const f = await fixture(t);
  const { studentCookie } = await f.personal('personal_author');
  const connection = await f.req(studentCookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
  const tools = await f.rpc(connection.credential.token, 'tools/list', {}, '/mcp/personal');
  assert.ok(!tools.body.result.tools.some(tool => ['create_assignment', 'delete_assignment', 'list_assignments'].includes(tool.name)));
  const imported = await f.call(connection.credential.token, 'import_markdown', { markdown: '---\nkind: lecture\n---\n\n# My personal notes\n\nOwned source\n', mode: 'commit' }, '/mcp/personal');
  assert.ok((await f.call(connection.credential.token, 'get_lecture', { lectureId: imported.lectures[0].id }, '/mcp/personal')).markdown.includes('Owned source'));
});

test('personal accounts cannot issue or retrieve teacher API tokens', async t => {
  const f = await fixture(t);
  const { teacherCookie } = await f.personal('personal_restriction');
  for (const method of ['GET', 'POST']) {
    const response = await f.raw(teacherCookie, '/api/teacher/api-token', method === 'POST' ? {} : undefined, method);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, 'PERSONAL_ACCOUNT_RESTRICTED');
  }
});

test('generic cognitive chat writes cannot forge teacher report records', async t => {
  const f = await fixture(t); const teacher = await f.teacher('forgery_restriction'); const learner = await f.student(teacher.cookie, 'Subject');
  const id = randomUUID();
  await f.req(learner.cookie, `/api/v3/cognitive/chats/${encodeURIComponent('learning-report:' + id)}`, { content: { kind: 'learning-report-v1', state: 'published', report: { id, markdown: 'FORGED' } } }, 400);
});

test('teacher MCP initializes through the real route, lists tools and persists reports readable by both portals', async t => {
  const f = await fixture(t); const teacher = await f.teacher('mcp_teacher'); const learner = await f.student(teacher.cookie, 'Learner');
  const init = await f.rpc(teacher.token, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'regression', version: '1' } });
  assert.equal(init.status, 200, JSON.stringify(init.body)); assert.ok(init.body.result.capabilities.tools);
  const tools = await f.rpc(teacher.token, 'tools/list');
  assert.ok(tools.body.result.tools.some(x => x.name === 'save_report'));
  const report = await f.call(teacher.token, 'save_report', { studentId: learner.id, title: 'Progress', markdown: '# Progress\nSynthetic analysis.' });
  assert.equal((await f.req(teacher.cookie, `/api/teacher/students/${learner.id}/reports`)).reports[0].id, report.id);
  assert.equal((await f.req(teacher.cookie, `/api/teacher/reports/${report.id}`)).markdown, '# Progress\nSynthetic analysis.');
  assert.equal((await f.req(learner.cookie, '/api/student/reports')).reports[0].id, report.id);
  assert.equal((await f.req(learner.cookie, `/api/student/reports/${report.id}`)).markdown, '# Progress\nSynthetic analysis.');
  f.restart();
  assert.equal((await f.call(teacher.token, 'get_report', { reportId: report.id })).markdown, '# Progress\nSynthetic analysis.');
  const deleted = await f.raw(teacher.cookie, `/api/teacher/reports/${report.id}`, undefined, 'DELETE');
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { ok: true, data: null }, 'delete response must match the existing teacher client contract');
  await f.req(learner.cookie, `/api/student/reports/${report.id}`, undefined, 404);
  assert.deepEqual((await f.req(teacher.cookie, `/api/teacher/students/${learner.id}/reports`)).reports, []);
});

test('report default learner ignores archived students but explicit history remains readable', async t => {
  const f = await fixture(t); const teacher = await f.teacher('archive_report'); const active = await f.student(teacher.cookie, 'Active'); const archived = await f.student(teacher.cookie, 'Archived');
  const report = await f.call(teacher.token, 'save_report', { studentId: active.id, title: 'Active report', markdown: 'active' });
  const historical = await f.call(teacher.token, 'save_report', { studentId: archived.id, title: 'Historical report', markdown: 'historical' });
  const subject = f.server().sessionStore.findByToken(archived.cookie.split('=')[1]);
  await f.req(teacher.cookie, `/api/teacher/students/${subject.subjectId}`, { archived: true }, 200, 'PATCH');
  assert.deepEqual((await f.call(teacher.token, 'get_report')).reports.map(row => row.id), [report.id]);
  assert.deepEqual((await f.call(teacher.token, 'list_students')).students.map(row => row.id), [active.id]);
  assert.equal((await f.call(teacher.token, 'get_report', { reportId: historical.id })).markdown, 'historical');
});

test('official MCP client negotiates transport and can actually call a registered tool', async t => {
  const f = await fixture(t); const teacher = await f.teacher('sdk_teacher');
  const http = serve({ fetch: f.app().fetch, port: 0, hostname: '127.0.0.1' });
  await once(http, 'listening');
  t.after(() => new Promise(resolve => { http.closeAllConnections(); http.close(resolve); }));
  const client = new Client({ name: 'sdk-regression', version: '1' });
  t.after(() => client.close());
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.address().port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${teacher.token}` } } });
  await client.connect(transport);
  const tools = await client.listTools(); assert.ok(tools.tools.some(x => x.name === 'list_students'));
  const result = await client.callTool({ name: 'list_students', arguments: {} });
  assert.notEqual(result.isError, true); assert.deepEqual(result.structuredContent.students, []);
});

test('report ownership, token rotation, invalid parameters and disabled owners fail closed', async t => {
  const f = await fixture(t); const a = await f.teacher('owner_a'); const b = await f.teacher('owner_b');
  const s1 = await f.student(a.cookie, 'One'); const s2 = await f.student(a.cookie, 'Two'); const other = await f.student(b.cookie, 'Other');
  const saved = await f.call(a.token, 'save_report', { studentId: s1.id, title: 'Private', markdown: 'Synthetic-private-report' });
  for (const cookie of [b.cookie, s2.cookie, other.cookie]) await f.req(cookie, `/api/${cookie.includes('student') ? 'student' : 'teacher'}/reports/${saved.id}`, undefined, 404);
  await f.req(b.cookie, `/api/teacher/reports/${saved.id}`, undefined, 404, 'DELETE');
  const fail = await f.rpc(b.token, 'tools/call', { name: 'get_report', arguments: { reportId: saved.id } });
  assert.equal(fail.body.result.isError, true); assert.ok(!JSON.stringify(fail).includes('Synthetic-private-report'));
  for (const args of [{ studentId: other.id, title: 'x', markdown: 'x' }, { studentId: s1.id, title: 'x', markdown: 'x', namespaceId: 'forged' }]) {
    const denied = await f.rpc(a.token, 'tools/call', { name: 'save_report', arguments: args }); assert.ok(denied.body.result?.isError || denied.body.error);
  }
  assert.equal((await f.req(a.cookie, `/api/teacher/students/${s1.id}/reports`)).reports.length, 1);
  const rotated = await f.req(a.cookie, '/api/teacher/api-token', {});
  assert.equal((await f.rpc(a.token, 'tools/list')).status, 401);
  assert.equal((await f.rpc(rotated.token, 'tools/list')).status, 200);
  assert.equal((await f.rpc(rotated.token, 'tools/list', {}, '/mcp', { Origin: 'https://evil.invalid' })).status, 403);
  assert.equal((await f.rpc('invalid', 'tools/list')).status, 401);
  const owner = f.server().sessionStore.findByToken(a.cookie.split('=')[1]);
  f.server().handle.app.kernel.store.db.prepare('INSERT INTO host_disabled_accounts(account_id,disabled_at) VALUES (?,?)').run(owner.subjectId, '2026-11-27T12:00:00Z');
  assert.equal((await f.rpc(rotated.token, 'tools/list')).status, 401);
});

test('student and personal tokens cannot cross endpoints, owners, or live-context opt-in', async t => {
  const f = await fixture(t); const teacher = await f.teacher('student_tokens'); const s1 = await f.student(teacher.cookie, 'One'); const s2 = await f.student(teacher.cookie, 'Two');
  const c1 = await f.req(s1.cookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
  const c2 = await f.req(s2.cookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
  const token = c1.credential.token;
  assert.equal((await f.rpc(token, 'tools/list', {}, '/mcp')).status, 401);
  assert.equal((await f.rpc(token, 'tools/list', {}, '/mcp/personal')).status, 401);
  assert.equal((await f.rpc(teacher.token, 'tools/list', {}, '/mcp/student')).status, 401);
  const list = await f.rpc(token, 'tools/list', {}, '/mcp/student'); assert.equal(list.status, 200);
  assert.ok(!list.body.result.tools.some(tool => ['save_report', 'get_report', 'list_students'].includes(tool.name)));
  const gated = await f.rpc(token, 'tools/call', { name: 'query_student_attempts', arguments: {} }, '/mcp/student'); assert.equal(gated.body.result.isError, true);
  await f.req(s1.cookie, `/api/student/ai/connections/${c1.connection.id}`, { channel: 'mcp', liveContextEnabled: true }, 200, 'PATCH');
  assert.deepEqual((await f.call(token, 'query_student_attempts', {}, '/mcp/student')).attempts, []);
  const cross = await f.rpc(token, 'tools/call', { name: 'query_student_attempts', arguments: { studentId: s2.id } }, '/mcp/student'); assert.equal(cross.body.result.isError, true);
  const rotation = await f.req(s1.cookie, `/api/student/ai/connections/${c1.connection.id}`, { channel: 'mcp', resetToken: true }, 200, 'PATCH');
  assert.equal((await f.rpc(token, 'tools/list', {}, '/mcp/student')).status, 401);
  assert.equal((await f.rpc(rotation.credential.token, 'tools/list', {}, '/mcp/student')).status, 200);
  assert.equal((await f.rpc(c2.credential.token, 'tools/list', {}, '/mcp/student')).status, 200);
  const owner = f.server().sessionStore.findByToken(teacher.cookie.split('=')[1]);
  f.server().handle.app.kernel.store.db.prepare("INSERT INTO host_kv_prefs(namespace_id,scope_id,pref_key,value_json,updated_at) VALUES (?,?,'account_kind','\"personal\"',?)").run(owner.namespaceId, owner.subjectId, '2026-11-27T12:00:00Z');
  assert.equal((await f.rpc(rotation.credential.token, 'tools/list', {}, '/mcp/student')).status, 401);
  assert.equal((await f.rpc(teacher.token, 'tools/list')).status, 401);
  const personal = await f.rpc(rotation.credential.token, 'tools/list', {}, '/mcp/personal'); assert.equal(personal.status, 200);
  assert.ok(!personal.body.result.tools.some(tool => ['save_report', 'get_report', 'list_students', 'create_assignment'].includes(tool.name)));
  assert.equal((await f.rpc(c2.credential.token, 'tools/list', {}, '/mcp/personal')).status, 401, 'personal token must belong to the fixed bound learner');
});

test('MCP accepts loopback reverse proxy hosts while enforcing the configured public Origin', async t => {
  const previous = process.env.PUBLIC_URL;
  process.env.PUBLIC_URL = 'https://mcp.example.invalid';
  t.after(() => { if (previous === undefined) delete process.env.PUBLIC_URL; else process.env.PUBLIC_URL = previous; });
  const f = await fixture(t); const teacher = await f.teacher('proxy_mcp');
  const headers = { Authorization: `Bearer ${teacher.token}`, Origin: process.env.PUBLIC_URL, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
  const body = JSON.stringify({ jsonrpc: '2.0', id: 'proxy', method: 'tools/list', params: {} });
  assert.equal((await f.app().request('http://127.0.0.1:18787/mcp', { method: 'POST', headers, body })).status, 200);
  assert.equal((await f.app().request('http://127.0.0.1:18787/mcp', { method: 'POST', headers: { ...headers, Origin: 'https://evil.invalid' }, body })).status, 403);
  assert.equal((await f.app().request('http://evil.invalid/mcp', { method: 'POST', headers, body })).status, 403);
});

test('MCP transport rejects malformed bodies, untrusted hosts and unsupported session methods', async t => {
  const f = await fixture(t); const teacher = await f.teacher('protocol_checks');
  const headers = { Authorization: `Bearer ${teacher.token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
  for (const method of ['GET', 'DELETE']) assert.equal((await f.app().request('http://localhost/mcp', { method, headers })).status, 405);
  assert.equal((await f.app().request('http://localhost/mcp', { method: 'POST', headers, body: '{' })).status, 400);
  assert.equal((await f.app().request('http://localhost/mcp', { method: 'POST', headers: { ...headers, 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await f.app().request('http://localhost/mcp', { method: 'POST', headers, body: JSON.stringify({ x: 'x'.repeat(4 * 1024 * 1024) }) })).status, 413);
  assert.equal((await f.app().request('http://untrusted.invalid/mcp', { method: 'POST', headers, body: '{}' })).status, 403);
  const notification = await f.app().request('http://localhost/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  assert.equal(notification.status, 202);
});

test('student MCP never releases hidden answers or another learner run', async t => {
  const f = await fixture(t); const teacher = await f.teacher('blind_mcp'); const learner = await f.student(teacher.cookie, 'Learner'); const stranger = await f.student(teacher.cookie, 'Stranger');
  const markdown = '---\nkind: practice\nunit: Blind\n---\n\n::::question{id=q1 type=choice difficulty=1}\nChoose\n- [x] First\n- [ ] Second\n\n:::solution\nSECRET-SOLUTION-MUST-STAY-HIDDEN\n:::\n::::\n';
  const unit = await f.req(teacher.cookie, '/api/teacher/import/commit', { markdown });
  const { assignments: [assignment] } = await f.req(teacher.cookie, '/api/teacher/assignments', { operationId: randomUUID(), unitIds: [unit.unitId], studentIds: [learner.id], unitGrouping: 'merged', answerRelease: 'after_due', dueAt: '2026-11-27T13:00:00.000Z', allowRedo: false, allowPerQuestionFeedback: false }, 201);
  const { runId } = await f.req(learner.cookie, `/api/student/assignments/${assignment.id}/attempt`, {});
  const bootstrap = await f.req(learner.cookie, `/api/kernel/runs/${runId}/bootstrap`); const node = bootstrap.spec.nodes[0];
  await f.req(learner.cookie, `/api/kernel/runs/${runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId: node.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }] });
  await f.req(learner.cookie, `/api/student/assignments/${assignment.id}/submit`, { runId });
  const connection = await f.req(learner.cookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
  await f.req(learner.cookie, `/api/student/ai/connections/${connection.connection.id}`, { channel: 'mcp', liveContextEnabled: true }, 200, 'PATCH');
  const hidden = await f.call(connection.credential.token, 'query_student_responses', { runId }, '/mcp/student');
  assert.equal(hidden.record.score, null); assert.equal(hidden.questions[0].feedback, null);
  assert.ok(!JSON.stringify(hidden).includes('SECRET-SOLUTION')); assert.ok(!JSON.stringify(hidden).includes('incorrect'));
  const other = await f.req(stranger.cookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
  await f.req(stranger.cookie, `/api/student/ai/connections/${other.connection.id}`, { channel: 'mcp', liveContextEnabled: true }, 200, 'PATCH');
  const denied = await f.rpc(other.credential.token, 'tools/call', { name: 'query_student_responses', arguments: { runId } }, '/mcp/student'); assert.equal(denied.body.result.isError, true);
  f.tick('2026-11-27T13:00:01.000Z');
  const released = await f.call(connection.credential.token, 'query_student_responses', { runId }, '/mcp/student');
  assert.equal(released.record.score, 0); assert.equal(released.questions[0].feedback.verdictFields.outcome, 'incorrect');
});

test('MCP learner reads honor host revocation of a started draft', async t => {
  const f = await fixture(t); const teacher = await f.teacher('revoked_mcp'); const learner = await f.student(teacher.cookie, 'Draft learner');
  const unit = await f.req(teacher.cookie, '/api/teacher/import/commit', { markdown: '---\nkind: practice\nunit: Revocable\n---\n\n::::question{id=q1 type=choice difficulty=1}\nChoose\n- [x] First\n- [ ] Second\n::::\n' });
  const { assignments: [assignment] } = await f.req(teacher.cookie, '/api/teacher/assignments', { operationId: randomUUID(), unitIds: [unit.unitId], studentIds: [learner.id], unitGrouping: 'merged', allowRedo: false, allowPerQuestionFeedback: false }, 201);
  const { runId } = await f.req(learner.cookie, `/api/student/assignments/${assignment.id}/attempt`, {});
  const connection = await f.req(learner.cookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
  await f.req(learner.cookie, `/api/student/ai/connections/${connection.connection.id}`, { channel: 'mcp', liveContextEnabled: true }, 200, 'PATCH');
  assert.equal((await f.call(connection.credential.token, 'query_student_responses', { runId }, '/mcp/student')).record.runId, runId);
  await f.req(teacher.cookie, `/api/teacher/assignments/${assignment.id}`, { removeStudentIds: [learner.id], confirmStarted: true }, 200, 'PATCH');
  assert.deepEqual((await f.call(connection.credential.token, 'query_student_attempts', {}, '/mcp/student')).attempts, []);
  const denied = await f.rpc(connection.credential.token, 'tools/call', { name: 'query_student_responses', arguments: { runId } }, '/mcp/student');
  assert.equal(denied.body.result.isError, true); assert.ok(!JSON.stringify(denied).includes('Revocable'));
});

test('formal AI tasks traverse MCP claim and reply with leases and portal readback', async t => {
  const f = await fixture(t); const teacher = await f.teacher('formal_mcp'); const learner = await f.student(teacher.cookie, 'Owner'); const other = await f.student(teacher.cookie, 'Other');
  const connection = await f.req(learner.cookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
  const otherConnection = await f.req(other.cookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
  const unit = await f.req(teacher.cookie, '/api/teacher/import/commit', { markdown: '---\nkind: practice\nunit: MCP task\n---\n\n::::question{id=q1 type=choice difficulty=1}\nChoose\n- [x] First\n- [ ] Second\n::::\n' });
  const { assignments: [assignment] } = await f.req(teacher.cookie, '/api/teacher/assignments', { operationId: randomUUID(), unitIds: [unit.unitId], studentIds: [learner.id], unitGrouping: 'merged', allowRedo: false, allowPerQuestionFeedback: false }, 201);
  const { runId } = await f.req(learner.cookie, `/api/student/assignments/${assignment.id}/attempt`, {});
  const bootstrap = await f.req(learner.cookie, `/api/kernel/runs/${runId}/bootstrap`);
  const record = (await f.req(learner.cookie, '/api/student/records')).records[0];
  const task = await f.req(learner.cookie, '/api/student/ai/tasks', { attemptId: record.attemptId, questionId: bootstrap.spec.nodes[0].nodeId, question: 'How can I reason about this?', channel: 'mcp', materials: { annotation: false, draft: false, formalInk: false }, mutationId: 'mcp-lifecycle' }, 201);
  assert.deepEqual((await f.call(connection.credential.token, 'list_my_ai_tasks', {}, '/mcp/student')).tasks.map(x => x.taskId), [task.id]);
  assert.deepEqual((await f.call(otherConnection.credential.token, 'list_my_ai_tasks', {}, '/mcp/student')).tasks, []);
  const forbidden = await f.rpc(otherConnection.credential.token, 'tools/call', { name: 'claim_ai_task', arguments: { taskId: task.id } }, '/mcp/student'); assert.equal(forbidden.body.result.isError, true);
  const claim = await f.call(connection.credential.token, 'claim_ai_task', { taskId: task.id }, '/mcp/student');
  assert.ok(claim.lease.leaseToken); assert.equal(claim.context.referenceAnswerMd, null);
  const replay = await f.rpc(connection.credential.token, 'tools/call', { name: 'claim_ai_task', arguments: { taskId: task.id } }, '/mcp/student'); assert.equal(replay.body.result.isError, true);
  const invalid = await f.rpc(connection.credential.token, 'tools/call', { name: 'submit_ai_reply', arguments: { taskId: task.id, leaseToken: 'wrong-lease', replyMarkdown: 'Should not be delivered' } }, '/mcp/student'); assert.equal(invalid.body.result.isError, true);
  f.restart();
  const reply = await f.call(connection.credential.token, 'submit_ai_reply', { taskId: task.id, leaseToken: claim.lease.leaseToken, replyMarkdown: 'Synthetic helper reply, no inference used.' }, '/mcp/student');
  assert.equal(reply.task.status, 'replied');
  const detail = await f.req(learner.cookie, `/api/student/ai/tasks/${task.id}`);
  assert.ok(detail.messages.some(message => message.contentMd === 'Synthetic helper reply, no inference used.'));
  assert.ok(!JSON.stringify(detail).includes(claim.lease.leaseToken));
  await f.req(other.cookie, `/api/student/ai/tasks/${task.id}`, undefined, 404);
});

test('report subject erasure survives recovery of a pre-erasure backup', async t => {
  const f = await fixture(t); const teacher = await f.teacher('erasure_mcp'); const learner = await f.student(teacher.cookie, 'Subject');
  const saved = await f.call(teacher.token, 'save_report', { studentId: learner.id, title: 'Erase me', markdown: 'ERASABLE-SYNTHETIC-BODY' });
  const ts = f.server().sessionStore.findByToken(teacher.cookie.split('=')[1]);
  await f.req(learner.cookie, `/api/v3/cognitive/chats/${encodeURIComponent('learning-report:' + saved.id)}`, { content: { kind: 'learning-report-v1', state: 'deleted' } }, 400);
  assert.equal((await f.req(teacher.cookie, `/api/teacher/reports/${saved.id}`)).markdown, 'ERASABLE-SYNTHETIC-BODY');
  const ss = f.server().sessionStore.findByToken(learner.cookie.split('=')[1]);
  f.server().handle.app.kernel.store.db.prepare('INSERT INTO host_admin_accounts(account_id,granted_at) VALUES (?,?)').run(ts.subjectId, '2026-11-27T12:00:00Z');
  const opaque = f.server().handle.app.kernel.engine.ensurePrincipalOpaqueId(ss.namespaceId, ss.subjectId).actorOpaqueId;
  const backupRes = await f.raw(teacher.cookie, '/api/teacher/backup/download');
  assert.equal(backupRes.status, 200);
  const zipBytes = await backupRes.arrayBuffer();
  await f.req(teacher.cookie, '/api/v3/authority/erasure', { eraseOpId: 'mcp-report-erasure', scope: { scope: 'subject', learnerOpaqueId: opaque } });
  await f.req(teacher.cookie, `/api/teacher/reports/${saved.id}`, undefined, 404);
  await f.req(learner.cookie, '/api/student/reports', undefined, 401);
  const restoreForm = new FormData();
  restoreForm.set('password', 'Synthetic-only-123!');
  restoreForm.set('zip', new File([zipBytes], 'before-erasure.zip', { type: 'application/zip' }));
  const restoreRes = await f.app().request('http://localhost/api/teacher/backup/restore', { method: 'POST', headers: { Cookie: teacher.cookie, 'x-portal': 'teacher' }, body: restoreForm });
  assert.equal(restoreRes.status, 200, await restoreRes.clone().text());
  const relogin = await f.raw('', '/api/public/teacher/login', { loginName: 'erasure_mcp', password: 'Synthetic-only-123!' });
  assert.equal(relogin.status, 200);
  teacher.cookie = relogin.headers.get('set-cookie').split(';')[0];
  await f.req(teacher.cookie, `/api/teacher/reports/${saved.id}`, undefined, 404);
  await f.req(learner.cookie, '/api/student/reports', undefined, 401);
  f.restart();
  await f.req(learner.cookie, '/api/student/reports', undefined, 401);
  assert.deepEqual(f.server().cognitiveStore.listChatTranscriptRecords(ss.namespaceId, opaque, 'learning-report:'), []);
});
