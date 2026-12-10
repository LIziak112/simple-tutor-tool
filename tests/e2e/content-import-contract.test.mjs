import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { importPreviewBatchDataSchema, importBatchDataSchema, importPreviewDataSchema } from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const question = (id, stem = 'Frozen original question') => `::::question{id=${id} type=choice difficulty=1}\n${stem}\n- [x] A\n- [ ] B\n::::\n`;
const practice = (unit, stem) => `---\nkind: practice\nunit: ${unit}\n---\n\n${question('same_q', stem)}`;
const lesson = (unit, title, questions = question('old_q')) => `---\nkind: lesson\nunit: ${unit}\n---\n\n# ${title}\n\n${questions}`;
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'content-import-contract-'));
  const server = createOwnClassV3Server({ databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups') });
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function raw(cookie, url, data, method = data === undefined ? 'GET' : 'POST') {
    return server.app.request('http://localhost' + url, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-portal': cookie.includes('student') ? 'student' : 'teacher' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  }
  async function req(cookie, url, data, status = 200, method) {
    const response = await raw(cookie, url, data, method); const text = await response.text();
    assert.equal(response.status, status, url + ': ' + text); const json = JSON.parse(text); return json.data ?? json.value ?? json;
  }
  async function teacher(username, setup = false) {
    const response = await raw('', setup ? '/api/public/teacher/setup' : '/api/public/teacher/register', { loginName: username, password: 'Synthetic-only-123!' });
    assert.equal(response.status, 201); return response.headers.get('set-cookie').split(';')[0];
  }
  let ac = await teacher('import_owner', true); const bc = await teacher('import_foreign');
  async function student(name) {
    const created = await req(ac, '/api/teacher/students', { displayName: name }, 201);
    const response = await raw('', '/api/public/s/' + encodeURIComponent(created.linkToken));
    assert.equal(response.status, 200); return { id: created.student.id, cookie: response.headers.get('set-cookie').split(';')[0] };
  }
  const commit = (data, cookie = ac) => req(cookie, '/api/teacher/import/commit', { filename: 'source.md', ...data });
  const preview = data => req(ac, '/api/teacher/import/preview', { filename: 'source.md', ...data });
  return {
    server, db: server.handle.app.kernel.store.db, get ac() { return ac; }, set ac(v) { ac = v; },
    bc, raw, req, student, commit, preview,
  };
}

test('batch preview handles distinct units and folder plans without writes, then reports actual commits', async t => {
  const f = await fixture(t);
  const input = { autoFolderBySubdir: true, files: [{ path: 'Chapter/one.md', markdown: practice('one') }, { path: 'Chapter/two.md', markdown: practice('two', 'Independent second question') }] };
  const preview = importPreviewBatchDataSchema.parse(await f.req(f.ac, '/api/teacher/import/preview-batch', input));
  assert.deepEqual(preview.files.map(file => [file.folderName, file.folderToCreate, file.hasError]), [['Chapter', true, false], ['Chapter', true, false]]);
  assert.deepEqual(preview.files.map(file => file.preview.actions[0].unitId), ['one', 'two']);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM host_library_folders').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM host_content_imports').get().n, 0);
  const batchId = randomUUID(); const commits = [];
  for (const file of input.files) commits.push(await f.commit({ markdown: file.markdown, filename: path.posix.basename(file.path), folderName: 'Chapter', batchId, sourcePath: file.path }));
  assert.notEqual(commits[0].unitId, commits[1].unitId);
  const report = importBatchDataSchema.parse(await f.req(f.ac, '/api/teacher/import/batches/' + batchId));
  assert.deepEqual(report.files.map(file => file.sourcePath), input.files.map(file => file.path));
  assert.deepEqual(report.files.map(file => file.importId), commits.map(value => value.importId));
  assert.deepEqual(report.files.map(file => file.report.questions), [{ inserted: 1, updated: 0 }, { inserted: 1, updated: 0 }]);
  assert.ok(report.files.every(file => file.folderId === commits[0].folderId));
  assert.deepEqual((await f.req(f.bc, '/api/teacher/import/batches/' + batchId)).files, []);
  assert.deepEqual((await f.req(f.ac, '/api/teacher/import/batches/' + randomUUID())).files, []);
});

test('files without an explicit unit use the documented filename fallback instead of colliding at unit', async t => {
  const f = await fixture(t);
  const markdown = '---\nkind: practice\n---\n\n' + question('same_q');
  const preview = await f.req(f.ac, '/api/teacher/import/preview-batch', { autoFolderBySubdir: false, files: [{ path: 'one.md', markdown }, { path: 'two.md', markdown }] });
  assert.deepEqual(preview.files.map(file => [file.preview.actions[0].unitId, file.hasError]), [['one', false], ['two', false]]);
  const first = await f.commit({ markdown, filename: 'one.md' }); const second = await f.commit({ markdown, filename: 'two.md' });
  assert.notEqual(first.unitId, second.unitId);
  f.db.prepare('DELETE FROM host_content_import_keys').run();
  const repeated = await f.commit({ markdown, filename: 'one.md' });
  assert.equal(repeated.unitId, first.unitId, 'persisted normalized source must also support proven legacy recovery');
});

test('batch conflicts flag both files and respect the effective destination folder', async t => {
  const f = await fixture(t); const lecture = '---\nkind: lecture\n---\n\n# Same title\nText\n';
  const result = await f.req(f.ac, '/api/teacher/import/preview-batch', { autoFolderBySubdir: true, files: [
    { path: 'A/one.md', markdown: practice('duplicate') }, { path: 'B/two.md', markdown: practice('duplicate') },
    { path: 'A/lecture.md', markdown: lecture }, { path: 'B/lecture.md', markdown: lecture }, { path: 'A/again.md', markdown: lecture },
  ] });
  assert.deepEqual(result.files.map(file => file.hasError), [true, true, true, false, true]);
  assert.ok(result.files[0].conflicts.some(value => value.code === 'DUPLICATE_UNIT_ID' && value.otherPath === 'B/two.md'));
  assert.ok(result.files[1].conflicts.some(value => value.code === 'DUPLICATE_UNIT_ID' && value.otherPath === 'A/one.md'));
  assert.equal(result.files[2].conflicts[0].code, 'DUPLICATE_LECTURE_TITLE');
});

test('batch import enforces UTF-8 budgets and validates tenant folders before preview', async t => {
  const f = await fixture(t); const file = { path: 'one.md', markdown: practice('one') };
  for (const files of [Array.from({ length: 51 }, (_, i) => ({ ...file, path: i + '.md' })), [{ ...file, markdown: '中'.repeat(350000) }], Array.from({ length: 11 }, (_, i) => ({ path: i + '.md', markdown: 'x'.repeat(1000000) }))]) {
    const error = await f.req(f.ac, '/api/teacher/import/preview-batch', { autoFolderBySubdir: false, files }, 413);
    assert.equal(error.error, 'IMPORT_TOO_LARGE');
  }
  const foreignFolder = await f.req(f.bc, '/api/teacher/library/folders', { name: 'Foreign' }, 201);
  await f.req(f.ac, '/api/teacher/import/preview-batch', { folderId: foreignFolder.id, autoFolderBySubdir: false, files: [file] }, 404);
  await f.req('', '/api/teacher/import/preview-batch', { autoFolderBySubdir: false, files: [file] }, 401);
  await f.req(f.ac, '/api/teacher/import/batches/not-a-uuid', undefined, 400);
  // The 10MB limit is Markdown UTF-8, not the generic 4MB JSON body limit.
  const validFiles = Array.from({ length: 5 }, (_, i) => ({ path: i + '.md', markdown: practice('large_' + i) + '\n' + ' '.repeat(850000) }));
  const accepted = await f.req(f.ac, '/api/teacher/import/preview-batch', { autoFolderBySubdir: false, files: validFiles });
  assert.equal(accepted.files.length, 5); assert.ok(accepted.files.every(file => !file.hasError));
});

test('legacy DSL mapping recovery preserves proven library identity and rejects ambiguous matches', async t => {
  const f = await fixture(t); const old = await f.commit({ markdown: practice('legacy') });
  f.db.prepare('DELETE FROM host_content_import_keys WHERE library_unit_id=?').run(old.unitId);
  const planned = await f.preview({ markdown: practice('legacy', 'Updated source') });
  assert.equal(planned.actions[0].kind, 'updateUnit');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM host_content_import_keys').get().n, 0, 'preview is read-only');
  const updated = await f.commit({ markdown: practice('legacy', 'Updated source') });
  assert.equal(updated.unitId, old.unitId); assert.equal(updated.specId, old.specId); assert.notEqual(updated.specVersion, old.specVersion);
  f.db.prepare('DELETE FROM host_content_import_keys WHERE library_unit_id=?').run(old.unitId);
  f.db.prepare(`INSERT INTO host_library_units SELECT ?,namespace_id,folder_id,spec_id,spec_version,title,topic,question_count,markdown,deleted_at,updated_at FROM host_library_units WHERE id=?`).run(randomUUID(), old.unitId);
  const error = await f.req(f.ac, '/api/teacher/import/commit', { filename: 'source.md', markdown: practice('legacy') }, 422);
  assert.equal(error.error, 'IMPORT_SOURCE_AMBIGUOUS');
});

test('explicit lesson replacement keeps the selected identity and folder and supersedes only its embedded units', async t => {
  const f = await fixture(t); const folder = await f.req(f.ac, '/api/teacher/library/folders', { name: 'Original folder' }, 201);
  const course = await f.req(f.ac, '/api/teacher/courses', { name: 'Lesson course' }, 201);
  const original = await f.commit({ markdown: lesson('old_embedded', 'Original title'), folderId: folder.id, addToCourse: { courseId: course.id, visible: true } });
  const lectureId = original.lectures[0].id;
  const unrelated = await f.commit({ markdown: practice('independent') });
  const learners = await Promise.all(['Submitted', 'Draft', 'Fresh'].map(name => f.student(name)));
  await f.req(f.ac, `/api/teacher/courses/${course.id}/members`, { studentIds: learners.map(learner => learner.id) });
  const entry = `/api/student/lectures/${lectureId}/lesson`;
  const oldRuns = [];
  for (const learner of learners.slice(0, 2)) oldRuns.push(await f.req(learner.cookie, entry + '/attempt?courseId=' + course.id, {}));
  const firstBoot = await f.req(learners[0].cookie, `/api/kernel/runs/${oldRuns[0].runId}/bootstrap`);
  await f.req(learners[0].cookie, `/api/kernel/runs/${oldRuns[0].runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: oldRuns[0].runId, nodeId: firstBoot.spec.nodes[0].nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }] });
  await f.req(learners[0].cookie, entry + '/submit?courseId=' + course.id, { runId: oldRuns[0].runId });
  const originalItems = f.db.prepare('SELECT * FROM host_course_items WHERE course_id=? ORDER BY sort_order').all(course.id);
  const input = { markdown: lesson('new_embedded', 'Renamed title', question('new_q', 'New question')), replaceLectureId: lectureId };
  const planned = importPreviewDataSchema.parse(await f.preview(input));
  assert.equal(planned.actions.find(action => action.kind === 'updateLecture').folderName, 'Original folder');
  assert.ok(planned.warnings.some(warning => warning.code === 'LESSON_EMBEDDED_UNIT_SUPERSEDED'));
  const replacement = await f.commit(input);
  assert.equal(replacement.lectures[0].id, lectureId); assert.equal(replacement.lectures[0].updated, true); assert.equal(replacement.folderId, folder.id);
  assert.ok(f.db.prepare('SELECT deleted_at FROM host_library_units WHERE id=?').get(original.unitId).deleted_at);
  assert.equal(f.db.prepare('SELECT deleted_at FROM host_library_units WHERE id=?').get(unrelated.unitId).deleted_at, null);
  assert.equal(f.db.prepare('SELECT folder_id FROM host_library_units WHERE id=?').get(replacement.unitId).folder_id, folder.id);
  const currentItems = f.db.prepare('SELECT * FROM host_course_items WHERE course_id=? ORDER BY sort_order').all(course.id);
  assert.deepEqual(currentItems.map(item => [item.id, item.visible, item.sort_order]), originalItems.map(item => [item.id, item.visible, item.sort_order]));
  assert.equal(currentItems.find(item => item.item_type === 'lecture').ref_id, lectureId);
  assert.equal(currentItems.find(item => item.item_type === 'unit').ref_id, replacement.unitId);
  for (let i = 0; i < oldRuns.length; i++) {
    const bootstrap = await f.req(learners[i].cookie, `/api/kernel/runs/${oldRuns[i].runId}/bootstrap`);
    assert.match(bootstrap.publicItems.find(item => item.kind.startsWith('ownclass.question.')).publicPayload.stemMd, /Frozen original question/);
    assert.equal((await f.req(learners[i].cookie, entry + '/attempt?courseId=' + course.id, {})).runId, oldRuns[i].runId);
  }
  const draftBoot = await f.req(learners[1].cookie, `/api/kernel/runs/${oldRuns[1].runId}/bootstrap`);
  await f.req(learners[1].cookie, `/api/kernel/runs/${oldRuns[1].runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: oldRuns[1].runId, nodeId: draftBoot.spec.nodes[0].nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }] });
  const continued = await f.req(learners[1].cookie, entry + '/submit?courseId=' + course.id, { runId: oldRuns[1].runId });
  assert.ok(continued.submittedAt, 'the old frozen draft must still be completable, not merely readable');
  const fresh = await f.req(learners[2].cookie, entry + '/attempt?courseId=' + course.id, {});
  const freshBoot = await f.req(learners[2].cookie, `/api/kernel/runs/${fresh.runId}/bootstrap`);
  assert.match(freshBoot.publicItems.find(item => item.kind.startsWith('ownclass.question.')).publicPayload.stemMd, /New question/);
});

test('lesson reimport removes omitted questions but ordinary practice keeps them', async t => {
  const f = await fixture(t);
  const original = await f.commit({ markdown: lesson('same_embedded', 'Same lesson', question('old_q') + '\n' + question('omitted_q')) });
  const input = { markdown: lesson('same_embedded', 'Same lesson', question('old_q', 'Revised question')) };
  const planned = await f.preview(input);
  assert.ok(planned.warnings.some(warning => warning.code === 'LESSON_EMBEDDED_QUESTIONS_SUPERSEDED'));
  const updated = await f.commit(input); assert.equal(updated.unitId, original.unitId); assert.equal(updated.questionCount, 1);
  assert.doesNotMatch(f.db.prepare('SELECT markdown FROM host_library_units WHERE id=?').get(updated.unitId).markdown, /omitted_q/);
  const standalone = await f.commit({ markdown: practice('standalone') + '\n' + question('kept_q') });
  const reduced = await f.commit({ markdown: practice('standalone') });
  assert.equal(reduced.unitId, standalone.unitId); assert.equal(reduced.questionCount, 2);
});

test('replacement preconditions are namespace-safe and validate title conflicts and single lecture', async t => {
  const f = await fixture(t);
  const first = await f.commit({ markdown: lesson('one', 'First') });
  const foreign = await f.commit({ markdown: lesson('foreign', 'Foreign') }, f.bc);
  await f.commit({ markdown: '---\nkind: lecture\n---\n\n# Occupied\nText\n' });
  const cases = [
    [{ markdown: lesson('two', 'Next'), replaceLectureId: foreign.lectures[0].id }, 404, 'REPLACE_LECTURE_NOT_FOUND'],
    [{ markdown: practice('two'), replaceLectureId: first.lectures[0].id }, 422, 'REPLACE_REQUIRES_SINGLE_LECTURE'],
    [{ markdown: '---\nkind: lecture\n---\n\n# One\nText\n\n# Two\nText\n', replaceLectureId: first.lectures[0].id }, 422, 'REPLACE_REQUIRES_SINGLE_LECTURE'],
    [{ markdown: lesson('two', 'Occupied'), replaceLectureId: first.lectures[0].id }, 422, 'REPLACE_TITLE_CONFLICT'],
  ];
  for (const [input, status, code] of cases) for (const suffix of ['preview', 'commit']) {
    const error = await f.req(f.ac, '/api/teacher/import/' + suffix, { filename: 'source.md', ...input }, status); assert.equal(error.error, code);
  }
  f.db.prepare('UPDATE host_library_lectures SET deleted_at=? WHERE id=?').run(new Date().toISOString(), first.lectures[0].id);
  const preview = await f.preview({ markdown: lesson('restored', 'Restored'), replaceLectureId: first.lectures[0].id });
  assert.equal(preview.actions.find(action => action.kind === 'updateLecture').restore, true);
  await f.commit({ markdown: lesson('restored', 'Restored'), replaceLectureId: first.lectures[0].id });
  assert.equal(f.db.prepare('SELECT deleted_at FROM host_library_lectures WHERE id=?').get(first.lectures[0].id).deleted_at, null);
});

test('superseded drafts follow an explicit takeover chain but still enforce every current access boundary', async t => {
  const f = await fixture(t); const course = await f.req(f.ac, '/api/teacher/courses', { name: 'Chain course' }, 201);
  const first = await f.commit({ markdown: lesson('chain_one', 'Chain title'), addToCourse: { courseId: course.id, visible: true } });
  const lectureId = first.lectures[0].id; const learner = await f.student('Owner'); const peer = await f.student('Peer');
  await f.req(f.ac, `/api/teacher/courses/${course.id}/members`, { studentIds: [learner.id, peer.id] });
  const attemptPath = `/api/student/lectures/${lectureId}/lesson/attempt?courseId=${course.id}`;
  const opened = await f.req(learner.cookie, attemptPath, {});
  const original = await f.req(learner.cookie, `/api/kernel/runs/${opened.runId}/bootstrap`);
  await f.commit({ markdown: lesson('chain_two', 'Chain two', question('two_q')), replaceLectureId: lectureId });
  const last = await f.commit({ markdown: lesson('chain_three', 'Chain three', question('three_q')), replaceLectureId: lectureId });
  const bootstrapPath = `/api/kernel/runs/${opened.runId}/bootstrap`;
  assert.deepEqual((await f.req(learner.cookie, bootstrapPath)).publicItems, original.publicItems);
  assert.equal((await f.req(learner.cookie, attemptPath, {})).runId, opened.runId);
  await f.req(peer.cookie, bootstrapPath, undefined, 403);
  const foreign = await f.req(f.bc, '/api/teacher/students', { displayName: 'Foreign student' }, 201);
  const foreignLogin = await f.raw('', '/api/public/s/' + encodeURIComponent(foreign.linkToken));
  await f.req(foreignLogin.headers.get('set-cookie').split(';')[0], bootstrapPath, undefined, 403);
  const origin = f.db.prepare('SELECT namespace_id,student_id FROM host_learning_attempts WHERE run_id=?').get(opened.runId);
  const membership = f.db.prepare('SELECT * FROM host_course_members WHERE course_id=? AND student_id=?').get(course.id, origin.student_id);
  f.db.prepare('DELETE FROM host_course_members WHERE course_id=? AND student_id=?').run(course.id, origin.student_id);
  await f.req(learner.cookie, bootstrapPath, undefined, 403);
  f.db.prepare('INSERT INTO host_course_members(course_id,student_id,namespace_id,added_at) VALUES (?,?,?,?)').run(membership.course_id, membership.student_id, membership.namespace_id, membership.added_at);
  for (const [table, key, id, column, hidden] of [
    ['host_course_items', 'ref_id', lectureId, 'visible', 0],
    ['host_library_lectures', 'id', lectureId, 'deleted_at', new Date().toISOString()],
    ['host_library_units', 'id', last.unitId, 'deleted_at', new Date().toISOString()],
  ]) {
    f.db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${key}=?`).run(hidden, id);
    await f.req(learner.cookie, bootstrapPath, undefined, 404);
    f.db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${key}=?`).run(column === 'visible' ? 1 : null, id);
  }
  f.db.prepare("INSERT INTO host_kv_prefs(namespace_id,scope_id,pref_key,value_json,updated_at) VALUES (?,?,'course_meta',?,?)").run(origin.namespace_id, course.id, JSON.stringify({ archivedAt: new Date().toISOString() }), new Date().toISOString());
  await f.req(learner.cookie, bootstrapPath, undefined, 403);
  f.db.prepare("DELETE FROM host_kv_prefs WHERE namespace_id=? AND scope_id=? AND pref_key='course_meta'").run(origin.namespace_id, course.id);
  // A current unit mismatch without a recorded transition must remain forbidden.
  f.db.prepare('DELETE FROM host_content_lesson_supersessions WHERE namespace_id=? AND lecture_id=? AND old_unit_id=?').run(origin.namespace_id, lectureId, first.unitId);
  await f.req(learner.cookie, bootstrapPath, undefined, 403);
});

test('a lesson replaced by a plain lecture keeps only the already-created frozen draft', async t => {
  const f = await fixture(t); const course = await f.req(f.ac, '/api/teacher/courses', { name: 'Converted lesson' }, 201);
  const original = await f.commit({ markdown: lesson('convert', 'Before conversion'), addToCourse: { courseId: course.id, visible: true } });
  const learner = await f.student('Existing learner'); const fresh = await f.student('New learner');
  await f.req(f.ac, `/api/teacher/courses/${course.id}/members`, { studentIds: [learner.id, fresh.id] });
  const entry = `/api/student/lectures/${original.lectures[0].id}/lesson/attempt?courseId=${course.id}`;
  const opened = await f.req(learner.cookie, entry, {});
  await f.commit({ markdown: '---\nkind: lecture\n---\n\n# Plain lecture\nNo new exercise.\n', replaceLectureId: original.lectures[0].id });
  assert.equal((await f.req(learner.cookie, entry, {})).runId, opened.runId);
  await f.req(learner.cookie, `/api/kernel/runs/${opened.runId}/bootstrap`);
  await f.req(fresh.cookie, entry, {}, 404);
  await f.commit({ markdown: lesson('convert_back', 'New lesson', question('new_q')), replaceLectureId: original.lectures[0].id });
  assert.equal((await f.req(learner.cookie, entry, {})).runId, opened.runId);
  await f.req(learner.cookie, `/api/kernel/runs/${opened.runId}/bootstrap`);
  await f.commit({ markdown: lesson('empty_lesson', 'Explanation only', ''), replaceLectureId: original.lectures[0].id });
  assert.equal((await f.req(learner.cookie, entry, {})).runId, opened.runId);
  await f.req(fresh.cookie, entry, {}, 404);
  await f.commit({ markdown: lesson('after_empty', 'Questions restored', question('restored_q')), replaceLectureId: original.lectures[0].id });
  assert.equal((await f.req(learner.cookie, entry, {})).runId, opened.runId);
});

test('restoring a pre-import-schema v3 archive reinitializes the shared importer before serving requests', async t => {
  const f = await fixture(t); const original = await f.commit({ markdown: practice('restore_origin') });
  for (const table of ['host_content_lesson_supersessions', 'host_content_lesson_units', 'host_content_import_keys', 'host_content_imports']) f.db.exec(`DROP TABLE ${table}`);
  const backup = await f.raw(f.ac, '/api/teacher/backup/download');
  assert.equal(backup.status, 200, await backup.clone().text());
  const bytes = new Uint8Array(await backup.arrayBuffer());
  const form = new FormData(); form.set('password', 'Synthetic-only-123!'); form.set('zip', new File([bytes], 'old-v3.zip', { type: 'application/zip' }));
  const restored = await f.server.app.request('http://localhost/api/teacher/backup/restore', { method: 'POST', headers: { Cookie: f.ac, 'x-portal': 'teacher' }, body: form });
  assert.equal(restored.status, 200, await restored.clone().text());
  const relogin = await f.raw('', '/api/public/teacher/login', { loginName: 'import_owner', password: 'Synthetic-only-123!' });
  assert.equal(relogin.status, 200);
  f.ac = relogin.headers.get('set-cookie').split(';')[0];
  const preview = await f.preview({ markdown: practice('restore_origin', 'Restored revision') });
  assert.equal(preview.actions[0].kind, 'updateUnit');
  const batchId = randomUUID(); const committed = await f.commit({ markdown: practice('restore_origin', 'Restored revision'), batchId });
  assert.equal(committed.unitId, original.unitId);
  assert.equal((await f.req(f.ac, '/api/teacher/import/batches/' + batchId)).files.length, 1);
});

test('replacement rollback preserves library and course state when import report persistence fails', async t => {
  const f = await fixture(t); const course = await f.req(f.ac, '/api/teacher/courses', { name: 'Rollback course' }, 201);
  const original = await f.commit({ markdown: lesson('rollback_old', 'Before'), addToCourse: { courseId: course.id, visible: false } });
  const snapshots = () => ['host_library_units', 'host_library_lectures', 'host_content_import_keys', 'host_content_lesson_units', 'host_content_lesson_supersessions', 'host_course_items', 'host_content_imports'].map(table => f.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = snapshots(); f.db.exec("CREATE TEMP TRIGGER fail_report BEFORE INSERT ON host_content_imports BEGIN SELECT RAISE(ABORT,'synthetic report failure'); END");
  await f.req(f.ac, '/api/teacher/import/commit', { filename: 'replace.md', markdown: lesson('rollback_new', 'After'), replaceLectureId: original.lectures[0].id }, 500);
  assert.deepEqual(snapshots(), before);
});
