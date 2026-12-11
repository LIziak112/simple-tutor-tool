import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sharedFileListSchema, sharedPreviewDataSchema, sharedImportDataSchema, importPreviewDataSchema, importCommitDataSchema } from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const markdown = '---\nkind: practice\nunit: shared_unit\n---\n\n::::question{id=shared_q type=choice difficulty=1}\nFrozen shared question\n- [x] 2\n- [ ] 3\n::::\n';
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-content-'));
  const sharedDir = path.join(dir, 'shared');
  fs.mkdirSync(sharedDir);
  const server = createOwnClassV3Server({ databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups'), sharedDir, adminPrincipalIds: [] });
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function raw(cookie, url, data, method = data === undefined ? 'GET' : 'POST') {
    return server.app.request('http://localhost' + url, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-portal': cookie.includes('student') ? 'student' : 'teacher' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  }
  async function req(cookie, url, data, status = 200, method) {
    const r = await raw(cookie, url, data, method); const text = await r.text();
    assert.equal(r.status, status, url + ': ' + text); const body = JSON.parse(text); return body.data ?? body.value;
  }
  const a = await raw('', '/api/public/teacher/setup', { loginName: 'sharing_teacher_a', password: 'Synthetic-only-123!' }); assert.equal(a.status, 201);
  const b = await raw('', '/api/public/teacher/register', { loginName: 'sharing_teacher_b', password: 'Synthetic-only-123!' }); assert.equal(b.status, 201);
  const ac = a.headers.get('set-cookie').split(';')[0]; const bc = b.headers.get('set-cookie').split(';')[0];
  return { server, dir, sharedDir, req, raw, ac, bc };
}

test('published snapshots are independently previewed, imported and compiled in the receiving teacher namespace', async t => {
  const f = await fixture(t);
  const original = await f.req(f.ac, '/api/teacher/import/commit', { markdown, filename: 'original.md' });
  const published = await f.req(f.ac, `/api/teacher/library/units/${original.unitId}/publish`, {});
  const list = sharedFileListSchema.parse(await f.req(f.bc, '/api/teacher/shared'));
  assert.equal(list.files.length, 1); assert.equal(list.files[0].source, 'published'); assert.equal(list.files[0].publisher, 'sharing_teacher_a'); assert.equal(list.files[0].canDelete, false);
  assert.equal(list.files[0].questionCount, 1);
  f.server.handle.app.kernel.store.db.prepare('UPDATE host_library_units SET markdown=? WHERE id=?').run(markdown.replace('Frozen shared question', 'Changed private original'), original.unitId);
  const preview = sharedPreviewDataSchema.parse(await f.req(f.bc, '/api/teacher/shared/preview', { filename: published.filename }));
  assert.match(preview.markdown, /Frozen shared question/); assert.doesNotMatch(preview.markdown, /Changed private original/);
  assert.equal(preview.summary.typeDistribution.choice, 1); assert.equal(preview.actions[0].kind, 'createUnit');
  const importedRaw = await f.req(f.bc, '/api/teacher/shared/import', { filename: published.filename });
  const imported = sharedImportDataSchema.parse(importedRaw); assert.equal(imported.units.length, 1); assert.equal(imported.units[0].inserted, true);
  assert.deepEqual(imported.questions, { inserted: 1, updated: 0 }); assert.equal(imported.folderId, null);
  const repeatPreview = sharedPreviewDataSchema.parse(await f.req(f.bc, '/api/teacher/shared/preview', { filename: published.filename }));
  assert.equal(repeatPreview.actions[0].kind, 'updateUnit');
  const student = await f.req(f.bc, '/api/teacher/students', { displayName: 'Receiver learner' }, 201);
  const course = await f.req(f.bc, '/api/teacher/courses', { name: 'Shared Receiver Course' }, 201);
  await f.req(f.bc, `/api/teacher/courses/${course.id}/members`, { studentIds: [student.student.id] });
  await f.req(f.bc, `/api/teacher/courses/${course.id}/items`, { items: [{ kind: 'unit', refId: imported.units[0].id }], visible: true }, 201);
  const login = await f.raw('', '/api/public/s/' + encodeURIComponent(student.linkToken)); const sc = login.headers.get('set-cookie').split(';')[0];
  const started = await f.req(sc, `/api/student/courses/${course.id}/units/${imported.units[0].id}/attempt`, {});
  const boot = await f.req(sc, `/api/kernel/runs/${started.runId}/bootstrap`);
  assert.equal(boot.spec.nodes.length, 1); assert.match(boot.publicItems.find(i => i.kind.startsWith('ownclass.question.')).publicPayload.stemMd, /Frozen shared question/);
  await f.req(f.bc, '/api/teacher/shared/' + encodeURIComponent(published.filename), undefined, 403, 'DELETE');
  await f.req(f.ac, '/api/teacher/shared/' + encodeURIComponent(published.filename), undefined, 200, 'DELETE');
  assert.equal((await f.req(f.bc, '/api/teacher/shared')).files.length, 0);
  assert.equal(fs.existsSync(path.join(f.sharedDir, published.filename)), false);
});

test('single-file import uses real contract reports and versioned updates for shared imports', async t => {
  const f = await fixture(t);
  const preview = importPreviewDataSchema.parse(await f.req(f.ac, '/api/teacher/import/preview', { markdown, filename: 'test.md' }));
  assert.equal(preview.summary.questionCount, 1); assert.equal(preview.actions[0].kind, 'createUnit');
  const first = await f.req(f.ac, '/api/teacher/import/commit', { markdown, filename: 'test.md' });
  assert.deepEqual(importCommitDataSchema.parse(first).questions, { inserted: 1, updated: 0 });
  const updatedMd = markdown.replace('Frozen shared question', 'Updated question');
  const next = await f.req(f.ac, '/api/teacher/import/commit', { markdown: updatedMd, filename: 'test.md' });
  const report = importCommitDataSchema.parse(next);
  assert.equal(next.unitId, first.unitId); assert.notEqual(next.specVersion, first.specVersion); assert.deepEqual(report.questions, { inserted: 0, updated: 1 });
  assert.equal(report.units[0].updated, true);
  const stored = f.server.handle.app.kernel.store.db.prepare('SELECT markdown FROM host_library_units WHERE id=?').get(next.unitId);
  assert.match(stored.markdown, /Updated question/);
  await f.req(f.bc, '/api/teacher/import/commit', { markdown, filename: 'test.md', folderId: randomUUID() }, 404);
});

test('independent imported units and reimports retain immutable historical runs despite colliding question IDs', async t => {
  const f = await fixture(t);
  const first = await f.req(f.ac, '/api/teacher/import/commit', { markdown, filename: 'first.md' });
  const student = await f.req(f.ac, '/api/teacher/students', { displayName: 'Collision learner' }, 201);
  const course = await f.req(f.ac, '/api/teacher/courses', { name: 'Collision Course' }, 201);
  await f.req(f.ac, `/api/teacher/courses/${course.id}/members`, { studentIds: [student.student.id] });
  await f.req(f.ac, `/api/teacher/courses/${course.id}/items`, { items: [{ kind: 'unit', refId: first.unitId }], visible: true }, 201);
  const login = await f.raw('', '/api/public/s/' + encodeURIComponent(student.linkToken));
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const originalRun = await f.req(cookie, `/api/student/courses/${course.id}/units/${first.unitId}/attempt`, {});
  const origNodeId = Object.keys(originalRun.view.nodes)[0];
  await f.req(cookie, `/api/kernel/runs/${originalRun.runId}/commands`, {
    kind: 'submit_delivery', operationId: randomUUID(), runId: originalRun.runId, nodeId: origNodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
  });
  await f.req(cookie, `/api/student/courses/${course.id}/units/${first.unitId}/submit`, { runId: originalRun.runId });
  const second = await f.req(f.ac, '/api/teacher/import/commit', { markdown: markdown.replace('shared_unit', 'another_unit').replace('Frozen shared question', 'Second unit question'), filename: 'second.md' });
  await f.req(f.ac, `/api/teacher/courses/${course.id}/items`, { items: [{ kind: 'unit', refId: second.unitId }], visible: true }, 201);
  const secondRun = await f.req(cookie, `/api/student/courses/${course.id}/units/${second.unitId}/attempt`, {});
  const updated = await f.req(f.ac, '/api/teacher/import/commit', { markdown: markdown.replace('Frozen shared question', 'Updated first unit question'), filename: 'first.md' });
  const updatedRun = await f.req(cookie, `/api/student/courses/${course.id}/units/${updated.unitId}/redo`, { runId: originalRun.runId });
  for (const [run, expected] of [[originalRun, 'Frozen shared question'], [secondRun, 'Second unit question'], [updatedRun, 'Updated first unit question']]) {
    const boot = await f.req(cookie, `/api/kernel/runs/${run.runId}/bootstrap`);
    assert.equal(boot.publicItems.find(item => item.kind.startsWith('ownclass.question.')).publicPayload.stemMd, expected);
  }
  assert.equal(updated.unitId, first.unitId);
  assert.equal(new Set([first.specVersion, second.specVersion, updated.specVersion]).size, 3);
  for (const version of [first.specVersion, second.specVersion, updated.specVersion]) {
    assert.match(version, /^\d+\.\d+\.\d+$/);
    assert.equal(version.split('.').every(part => Number.isSafeInteger(Number(part))), true);
  }
});

test('formal import options create tenant folders and append real authorized course catalog entries', async t => {
  const f = await fixture(t);
  const course = await f.req(f.ac, '/api/teacher/courses', { title: 'Import course' }, 201);
  const foreignCourse = await f.req(f.bc, '/api/teacher/courses', { title: 'Foreign course' }, 201);
  const request = { markdown, filename: 'options.md', folderName: 'Imported folder', batchId: randomUUID(), sourcePath: 'chapter/options.md', addToCourse: { courseId: course.id, visible: false, folderPath: ['Chapter', 'Section'] } };
  const result = await f.req(f.ac, '/api/teacher/import/commit', request);
  const report = importCommitDataSchema.parse(result); assert.equal(report.courseId, course.id); assert.ok(report.folderId);
  const db = f.server.handle.app.kernel.store.db;
  const folder = db.prepare('SELECT name FROM host_library_folders WHERE id=?').get(report.folderId); assert.equal(folder.name, 'Imported folder');
  const storedUnit = db.prepare('SELECT folder_id FROM host_library_units WHERE id=?').get(result.unitId); assert.equal(storedUnit.folder_id, report.folderId);
  const audit = db.prepare('SELECT * FROM host_content_imports WHERE id=?').get(report.importId);
  assert.equal(audit.batch_id, request.batchId); assert.equal(audit.source_path, request.sourcePath);
  const items = db.prepare('SELECT * FROM host_course_items WHERE course_id=? ORDER BY sort_order').all(course.id);
  assert.deepEqual(items.map(item => [item.item_type, item.title, item.visible]), [['section', 'Chapter', 1], ['section', 'Section', 1], ['unit', 'shared_unit', 0]]);
  const parents = JSON.parse(db.prepare("SELECT value_json FROM host_kv_prefs WHERE scope_id=? AND pref_key='course_item_parents'").get(course.id).value_json);
  assert.equal(parents[items[1].id], items[0].id); assert.equal(parents[items[2].id], items[1].id);
  const repeated = await f.req(f.ac, '/api/teacher/import/commit', request); assert.equal(repeated.folderId, report.folderId);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM host_course_items WHERE course_id=?').get(course.id).n, 3);
  const before = db.prepare('SELECT COUNT(*) AS n FROM host_content_imports').get().n;
  await f.req(f.ac, '/api/teacher/import/commit', { ...request, folderName: 'Must not be created', addToCourse: { courseId: foreignCourse.id, visible: true } }, 404);
  await f.req(f.ac, '/api/teacher/import/commit', { ...request, addToCourse: { courseId: course.id, visible: true, parentId: randomUUID() } }, 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM host_content_imports').get().n, before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM host_library_folders WHERE name=?').get('Must not be created').n, 0);
  const legacy = await f.req(f.ac, '/api/teacher/import/commit', { markdown: markdown.replace('shared_unit', 'legacy_unit'), filename: 'legacy.md', courseId: course.id });
  assert.equal(legacy.courseId, course.id); assert.equal(db.prepare('SELECT name FROM host_library_folders WHERE id=?').get(legacy.folderId).name, 'Import course');
  assert.equal(db.prepare('SELECT visible FROM host_course_items WHERE ref_id=?').get(legacy.unitId).visible, 0);
  const unitCount = db.prepare('SELECT COUNT(*) AS n FROM host_library_units').get().n;
  const itemCount = db.prepare('SELECT COUNT(*) AS n FROM host_course_items').get().n;
  db.exec("CREATE TEMP TRIGGER fail_report BEFORE INSERT ON host_content_imports BEGIN SELECT RAISE(ABORT,'synthetic report failure'); END");
  await f.req(f.ac, '/api/teacher/import/commit', { markdown: markdown.replace('shared_unit', 'rollback_unit'), filename: 'rollback.md', folderName: 'Rollback folder', addToCourse: { courseId: course.id, visible: true } }, 500);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM host_library_units').get().n, unitCount);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM host_course_items').get().n, itemCount);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM host_library_folders WHERE name=?').get('Rollback folder').n, 0);
  db.exec('DROP TRIGGER fail_report');
});

test('shared reimport preserves the existing unit folder and rejects foreign target folders', async t => {
  const f = await fixture(t);
  const source = await f.req(f.ac, '/api/teacher/import/commit', { markdown, filename: 'source.md' });
  const publication = await f.req(f.ac, `/api/teacher/library/units/${source.unitId}/publish`, {});
  const ownFolder = await f.req(f.bc, '/api/teacher/library/folders', { name: 'Target folder' }, 201);
  const foreignFolder = await f.req(f.ac, '/api/teacher/library/folders', { name: 'Foreign folder' }, 201);
  const initial = await f.req(f.bc, '/api/teacher/shared/import', { filename: publication.filename });
  const preview = await f.req(f.bc, '/api/teacher/shared/preview', { filename: publication.filename, folderId: ownFolder.id });
  assert.equal(preview.actions[0].folderName, null, 'update must describe the actual original folder, not the requested target');
  const next = await f.req(f.bc, '/api/teacher/shared/import', { filename: publication.filename, folderId: ownFolder.id });
  assert.equal(next.unitId, initial.unitId);
  assert.equal(f.server.handle.app.kernel.store.db.prepare('SELECT folder_id FROM host_library_units WHERE id=?').get(initial.unitId).folder_id, null);
  await f.req(f.bc, '/api/teacher/shared/preview', { filename: publication.filename, folderId: foreignFolder.id }, 404);
  await f.req(f.bc, '/api/teacher/shared/import', { filename: publication.filename, folderId: foreignFolder.id }, 404);
});

test('lecture and lesson publications import real library records and preserve document kind', async t => {
  const f = await fixture(t);
  for (const kind of ['lecture', 'lesson']) {
    const source = kind === 'lecture' ? '---\nkind: lecture\n---\n\n# Shared lecture\n\nFrozen explanation.\n' : markdown.replace('kind: practice', 'kind: lesson').replace('::::question', '# Shared lesson\n\nFrozen explanation.\n\n::::question');
    const imported = await f.req(f.ac, '/api/teacher/import/commit', { markdown: source, filename: kind + '.md' });
    assert.equal(imported.lectures.length, 1); assert.equal(imported.kind, kind);
    const publication = await f.req(f.ac, `/api/teacher/library/lectures/${imported.lectures[0].id}/publish`, {});
    const list = await f.req(f.bc, '/api/teacher/shared'); assert.equal(list.files.find(file => file.filename === publication.filename).kind, kind);
    const preview = sharedPreviewDataSchema.parse(await f.req(f.bc, '/api/teacher/shared/preview', { filename: publication.filename }));
    assert.equal(preview.summary.kind, kind); assert.equal(preview.summary.lectureCount, 1); assert.equal(preview.summary.questionCount, kind === 'lesson' ? 1 : 0);
    const receiver = sharedImportDataSchema.parse(await f.req(f.bc, '/api/teacher/shared/import', { filename: publication.filename }));
    assert.equal(receiver.lectures[0].inserted, true); assert.notEqual(receiver.lectures[0].id, imported.lectures[0].id);
    const listed = await f.req(f.bc, '/api/teacher/library/lectures'); assert.equal(listed.lectures.find(lecture => lecture.id === receiver.lectures[0].id).kind, kind);
  }
});

test('local malformed content and unsafe filenames cannot poison the shared listing', async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.sharedDir, '.md'), '');
  fs.writeFileSync(path.join(f.sharedDir, 'valid.md'), markdown);
  // Colon is an ordinary POSIX filename but a Windows alternate data stream.
  // Neither representation is an eligible shared Markdown basename.
  fs.writeFileSync(path.join(f.sharedDir, 'bad:local.md'), markdown);
  const list = sharedFileListSchema.parse(await f.req(f.bc, '/api/teacher/shared'));
  assert.equal(list.files.some(file => file.filename === 'valid.md'), true);
  assert.equal(list.files.some(file => file.filename === 'bad:local.md'), false);
  assert.equal(list.files.find(file => file.filename === '.md').title, '.md');
  await f.req(f.bc, '/api/teacher/shared/preview', { filename: 'bad:local.md' }, 400);
});

test('shared local-file permissions, traversal, symlinks and directory limits fail closed', async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.sharedDir, 'local.md'), markdown);
  const list = sharedFileListSchema.parse(await f.req(f.bc, '/api/teacher/shared'));
  assert.equal(list.files[0].source, 'local'); assert.equal(list.files[0].canDelete, false);
  await f.req(f.bc, '/api/teacher/shared/local.md', undefined, 403, 'DELETE');
  const admin = sharedFileListSchema.parse(await f.req(f.ac, '/api/admin/shared-files')); assert.equal(admin.files[0].canDelete, true);
  await f.req(f.bc, '/api/admin/shared-files/local.md', undefined, 403, 'DELETE');
  for (const filename of ['../outside.md', '..\\outside.md', '.', '..', 'bad\0.md']) await f.req(f.bc, '/api/teacher/shared/preview', { filename }, 400);
  fs.writeFileSync(path.join(f.dir, 'outside.md'), 'private outside root');
  await t.test('file symlinks are excluded when the OS permits their creation', async sub => {
    try { fs.symlinkSync(path.join(f.dir, 'outside.md'), path.join(f.sharedDir, 'link.md'), 'file'); }
    catch (error) { if (process.platform === 'win32' && error.code === 'EPERM') { sub.skip('Windows does not grant file-symlink creation privilege'); return; } throw error; }
    await f.req(f.bc, '/api/teacher/shared/preview', { filename: 'link.md' }, 404);
    assert.equal((await f.req(f.bc, '/api/teacher/shared')).files.some(x => x.filename === 'link.md'), false);
  });
  fs.symlinkSync(f.dir, path.join(f.sharedDir, 'junction.md'), 'junction');
  await f.req(f.bc, '/api/teacher/shared/preview', { filename: 'junction.md' }, 404);
  assert.equal((await f.req(f.bc, '/api/teacher/shared')).files.some(x => x.filename === 'junction.md'), false);
  fs.writeFileSync(path.join(f.sharedDir, 'oversize.md'), 'x'.repeat(1024 * 1024 + 1));
  await f.req(f.bc, '/api/teacher/shared/preview', { filename: 'oversize.md' }, 404);
  for (let i = 0; i < 201; i++) fs.writeFileSync(path.join(f.sharedDir, `bounded-${String(i).padStart(3, '0')}.md`), markdown);
  const bounded = sharedFileListSchema.parse(await f.req(f.bc, '/api/teacher/shared'));
  assert.equal(bounded.files.length, 200); assert.equal(bounded.truncated, true); assert.equal(bounded.oversizeHidden, 1);
  await f.req(f.ac, '/api/admin/shared-files/local.md', undefined, 200, 'DELETE');
  assert.equal(fs.existsSync(path.join(f.sharedDir, 'local.md')), false); assert.equal(fs.readFileSync(path.join(f.dir, 'outside.md'), 'utf8'), 'private outside root');
});
