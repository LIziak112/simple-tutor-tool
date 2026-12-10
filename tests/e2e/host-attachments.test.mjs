import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ATTACHMENT_MAX_UPLOAD_BYTES, attachmentSchema, attachmentListDataSchema, studentAttachmentListDataSchema, attachmentFileUrl } from '@tutor/contract';
import { cloneBlankV3DataDir, openFastV3Server } from '../harness/in-process-v3-server.mjs';
import { captureEnvKey } from './fixtures/expect-compat.mjs';
import { createLearningPackZip } from '../../apps/server/dist/learning-pack-zip.js';

const stamp = '2026-11-27T10:00:00.000Z';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
function pdf(label = '') {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>', '<< /Length 0 >>\nstream\n\nendstream'];
  let value = '%PDF-1.4\n%' + label + '\n'; const offsets = [];
  for (const [i, object] of objects.entries()) { offsets.push(Buffer.byteLength(value)); value += `${i + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = Buffer.byteLength(value);
  return Buffer.from(value + `xref\n0 5\n0000000000 65535 f \n${offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
const docxEntries = () => [
  { path: '[Content_Types].xml', bytes: Buffer.from('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>') },
  { path: '_rels/.rels', bytes: Buffer.from('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>') },
  { path: 'word/document.xml', bytes: Buffer.from('<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Synthetic</w:t></w:r></w:p></w:body></w:document>') },
];
async function fixture(t) {
  const restoreSecret = captureEnvKey('OWNCLASS_SECRET_KEY');
  process.env.OWNCLASS_SECRET_KEY = 'synthetic-host-attachments-secret-key';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-attachments-'));
  cloneBlankV3DataDir(dir, { dbFileName: 'db', writeSecretFile: false });
  const options = { databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups') };
  let server = openFastV3Server(options);
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); restoreSecret(); });
  const request = (cookie, url, body, method = body === undefined ? 'GET' : 'POST') => server.app.request('http://localhost' + url, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  async function json(cookie, url, body, status = 200, method) { const r = await request(cookie, url, body, method); const value = await r.json(); assert.equal(r.status, status, url + ': ' + JSON.stringify(value)); return value.data ?? value.value; }
  let hasTeacher = false;
  async function teacher(name) { const r = await request('', hasTeacher ? '/api/public/teacher/register' : '/api/public/teacher/setup', { loginName: name, password: 'Synthetic-only-123!' }); assert.equal(r.status, 201); hasTeacher = true; const cookie = r.headers.get('set-cookie').split(';')[0]; return { cookie, ...server.sessionStore.findByToken(cookie.split('=')[1]) }; }
  async function student(owner, name) { const created = await json(owner.cookie, '/api/teacher/students', { displayName: name }, 201); const r = await request('', '/api/public/s/' + encodeURIComponent(created.linkToken)); assert.equal(r.status, 200); const cookie = r.headers.get('set-cookie').split(';')[0]; return { id: created.student.id, cookie, ...server.sessionStore.findByToken(cookie.split('=')[1]) }; }
  async function upload(owner, bytes = pdf(), fields = {}, name = 'synthetic.pdf', status = 201) {
    const form = new FormData(); form.append('file', new Blob([bytes], { type: 'application/octet-stream' }), name);
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    const r = await server.app.request('http://localhost/api/teacher/attachments', { method: 'POST', headers: { Cookie: owner.cookie, Origin: 'http://localhost' }, body: form });
    const value = await r.json(); assert.equal(r.status, status, JSON.stringify(value));
    if (status === 415) assert.equal(value.error, 'ATTACHMENT_UNSUPPORTED_TYPE');
    return value.data;
  }
  async function file(who, id, side = 'teacher', status = 200) { const r = await request(who.cookie, attachmentFileUrl(side, id)); assert.equal(r.status, status, status === 200 ? await r.clone().text() : attachmentFileUrl(side, id)); return r; }
  function pref(owner, scope, key, value) { server.handle.app.kernel.store.db.prepare('INSERT OR REPLACE INTO host_kv_prefs(namespace_id,scope_id,pref_key,value_json,updated_at) VALUES (?,?,?,?,?)').run(owner.namespaceId, scope, key, JSON.stringify(value), stamp); }
  const owner = await teacher('attachment_owner');
  return { get server() { return server; }, dir, options, owner, request, json, teacher, student, upload, file, pref, restart() { server.close(); server = openFastV3Server(options); } };
}

test('multipart PDF and DOCX use the formal response, content detection, list, update and authorized download contract', async t => {
  const f = await fixture(t); const bytes = pdf();
  const a = attachmentSchema.parse(await f.upload(f.owner, bytes, { visibility: 'teacher_only' }, 'misleading.docx'));
  assert.equal(a.format, 'pdf'); assert.equal(a.bytes, bytes.length); assert.equal(a.pageCount, null); assert.equal(a.courseTitle, null);
  const document = createLearningPackZip(docxEntries(), stamp);
  const b = attachmentSchema.parse(await f.upload(f.owner, document, {}, 'misleading.pdf'));
  assert.equal(b.format, 'docx'); assert.equal(b.visibility, 'students');
  const list = attachmentListDataSchema.parse(await f.json(f.owner.cookie, '/api/teacher/attachments')); assert.equal(list.attachments.length, 2);
  const downloaded = await f.file(f.owner, a.id); assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
  assert.match(downloaded.headers.get('content-type'), /^application\/pdf/); assert.match(downloaded.headers.get('content-disposition'), /^attachment;/);
  assert.match(downloaded.headers.get('cache-control'), /no-store/); assert.equal(downloaded.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await (await f.file(f.owner, b.id)).arrayBuffer()), document);
  const changed = attachmentSchema.parse(await f.json(f.owner.cookie, `/api/teacher/attachments/${a.id}`, { fileName: 'new.pdf', visibility: 'students' }, 200, 'PATCH'));
  assert.equal(changed.fileName, 'new.pdf'); assert.equal(changed.visibility, 'students');
  await f.json(f.owner.cookie, `/api/teacher/attachments/${a.id}`, undefined, 200, 'DELETE'); await f.file(f.owner, a.id, 'teacher', 404);
});

test('uploadId replay returns one row; content-addressed blobs survive another row deletion and restart', async t => {
  const f = await fixture(t); const uploadId = randomUUID(); const bytes = pdf();
  const first = await f.upload(f.owner, bytes, { uploadId });
  const replay = await f.upload(f.owner, bytes, { uploadId }, 'synthetic.pdf', 200); assert.equal(first.id, replay.id);
  const duplicate = await f.upload(f.owner, bytes); assert.notEqual(first.id, duplicate.id);
  let files = fs.readdirSync(path.join(f.options.blobDir, 'attachments')); assert.equal(files.length, 1); assert.match(files[0], /^[a-f0-9]{64}\.pdf$/);
  f.restart(); assert.deepEqual(Buffer.from(await (await f.file(f.owner, first.id)).arrayBuffer()), bytes);
  await f.json(f.owner.cookie, `/api/teacher/attachments/${first.id}`, undefined, 200, 'DELETE');
  await f.upload(f.owner, bytes, { uploadId }, 'synthetic.pdf', 409);
  assert.deepEqual(Buffer.from(await (await f.file(f.owner, duplicate.id)).arrayBuffer()), bytes);
  await f.json(f.owner.cookie, `/api/teacher/attachments/${duplicate.id}`, undefined, 200, 'DELETE');
  files = fs.readdirSync(path.join(f.options.blobDir, 'attachments')); assert.deepEqual(files, []);
});

test('teacher namespace and live course-member visibility gates apply to every student list and file read', async t => {
  const f = await fixture(t); const learner = await f.student(f.owner, 'Member'); const outsider = await f.student(f.owner, 'Nonmember');
  const foreign = await f.teacher('attachment_foreign');
  const course = await f.json(f.owner.cookie, '/api/teacher/courses', { name: 'Materials' }, 201);
  await f.json(f.owner.cookie, `/api/teacher/courses/${course.id}/members`, { studentIds: [learner.id] });
  const visible = await f.upload(f.owner, pdf(), { courseId: course.id });
  const hidden = await f.upload(f.owner, pdf('private'), { courseId: course.id, visibility: 'teacher_only' });
  await f.upload(foreign, pdf(), { courseId: course.id }, 'synthetic.pdf', 404);
  await f.file(foreign, visible.id, 'teacher', 404); await f.file(outsider, visible.id, 'student', 404); await f.file(learner, hidden.id, 'student', 404);
  const list = studentAttachmentListDataSchema.parse(await f.json(learner.cookie, `/api/student/courses/${course.id}/attachments`)); assert.deepEqual(list.attachments.map(row => row.id), [visible.id]);
  assert.equal('visibility' in list.attachments[0], false); await f.file(learner, visible.id, 'student');
  await f.json(foreign.cookie, `/api/teacher/attachments/${visible.id}`, { visibility: 'students' }, 404, 'PATCH');
  await f.json(foreign.cookie, `/api/teacher/attachments/${visible.id}`, undefined, 200, 'DELETE'); await f.file(f.owner, visible.id);
  await f.json(f.owner.cookie, `/api/teacher/attachments/${visible.id}`, { visibility: 'teacher_only' }, 200, 'PATCH'); await f.file(learner, visible.id, 'student', 404);
  await f.json(f.owner.cookie, `/api/teacher/attachments/${visible.id}`, { visibility: 'students' }, 200, 'PATCH');
  f.pref(f.owner, learner.subjectId, 'student_meta', { archived: true }); await f.file(learner, visible.id, 'student', 401); await f.json(learner.cookie, `/api/student/courses/${course.id}/attachments`, undefined, 401);
  f.pref(f.owner, learner.subjectId, 'student_meta', { archived: false }); f.pref(f.owner, course.id, 'course_meta', { archivedAt: stamp }); await f.file(learner, visible.id, 'student', 404);
  f.pref(f.owner, course.id, 'course_meta', {}); await f.file(learner, visible.id, 'student');
  f.server.handle.app.kernel.store.db.prepare('DELETE FROM host_course_members WHERE namespace_id=? AND course_id=? AND student_id=?').run(f.owner.namespaceId, course.id, learner.subjectId);
  await f.file(learner, visible.id, 'student', 404);
  assert.equal((await f.request('', attachmentFileUrl('teacher', visible.id))).status, 401);
});

test('multipart parsing rejects invalid fields, duplicate files, fake signatures and upload size excess without stored rows', async t => {
  const f = await fixture(t);
  for (const bytes of [Buffer.from('not a document'), Buffer.from('%PDF-1.4\nnot a pdf'), PNG, createLearningPackZip([{ path: 'readme.txt', bytes: Buffer.from('not docx') }], stamp)]) await f.upload(f.owner, bytes, {}, 'fake.pdf', 415);
  await f.upload(f.owner, pdf(), { uploadId: 'bad-id' }, 'synthetic.pdf', 400);
  await f.upload(f.owner, pdf(), { visibility: 'public' }, 'synthetic.pdf', 400);
  await f.upload(f.owner, pdf(), { unexpected: 'field' }, 'synthetic.pdf', 400);
  const duplicate = new FormData(); duplicate.append('file', new Blob([pdf()]), 'one.pdf'); duplicate.append('file', new Blob([pdf()]), 'two.pdf');
  assert.equal((await f.server.app.request('http://localhost/api/teacher/attachments', { method: 'POST', headers: { Cookie: f.owner.cookie, Origin: 'http://localhost' }, body: duplicate })).status, 400);
  await f.upload(f.owner, Buffer.alloc(ATTACHMENT_MAX_UPLOAD_BYTES + 1), {}, 'large.pdf', 413);
  assert.equal(f.server.handle.app.kernel.store.db.prepare('SELECT COUNT(*) AS count FROM host_attachments').get().count, 0);
});

test('DOCX container rejects traversal, case duplicates, links, encryption, inflated sizes and malformed package identity', async t => {
  const f = await fixture(t);
  const zip = entries => createLearningPackZip(entries, stamp);
  const valid = zip(docxEntries());
  const traversal = Buffer.from(valid); for (let at = traversal.indexOf('word/document.xml'); at !== -1; at = traversal.indexOf('word/document.xml', at + 17)) traversal.write('../x/document.xml', at);
  const symlink = Buffer.from(valid); const central = symlink.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); symlink.writeUInt32LE(0xa0000000, central + 38);
  const encrypted = Buffer.from(valid); encrypted.writeUInt16LE(encrypted.readUInt16LE(central + 8) | 1, central + 8);
  const inflated = Buffer.from(valid); inflated.writeUInt32LE(100 * 1024 * 1024, central + 24);
  const malformed = docxEntries(); malformed[0].bytes = Buffer.from('<Types>not an OOXML content type</Types>');
  for (const bytes of [traversal, symlink, encrypted, inflated, zip([...docxEntries(), { path: 'WORD/document.xml', bytes: Buffer.from('duplicate') }]), zip(malformed), zip([...docxEntries(), { path: 'word/vbaProject.bin', bytes: Buffer.from('macro') }])]) await f.upload(f.owner, bytes, {}, 'unsafe.docx', 415);
  const tooMany = [...docxEntries(), ...Array.from({ length: 2048 }, (_, i) => ({ path: `word/part${i}`, bytes: Buffer.from('x') }))]; await f.upload(f.owner, zip(tooMany), {}, 'many.docx', 415);
  for (const xml of [
    '<!DOCTYPE x [<!ENTITY external SYSTEM "file:///synthetic-no-read">]><x>&external;</x>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><unclosed></w:document>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' + '<x>'.repeat(130) + '</x>'.repeat(130) + '</w:document>',
  ]) { const entries = docxEntries(); entries[2].bytes = Buffer.from(xml); await f.upload(f.owner, zip(entries), {}, 'xml.docx', 415); }
  const corruptCrc = Buffer.from(valid); corruptCrc.writeUInt32LE((corruptCrc.readUInt32LE(central + 16) ^ 1) >>> 0, central + 16); await f.upload(f.owner, corruptCrc, {}, 'crc.docx', 415);
  assert.equal(f.server.handle.app.kernel.store.db.prepare('SELECT COUNT(*) AS count FROM host_attachments').get().count, 0);
});

test('existing JSON image uploads validate actual image signatures and keep an authorized attachment-only download', async t => {
  const f = await fixture(t);
  for (const [mimeType, bytes] of [['image/png', Buffer.from('not PNG')], ['image/jpeg', PNG], ['image/webp', Buffer.from('RIFFbadWEBP')]]) await f.json(f.owner.cookie, '/api/teacher/attachments', { filename: 'fake.bin', mimeType, contentBase64: bytes.toString('base64') }, 400);
  const image = await f.json(f.owner.cookie, '/api/teacher/attachments', { filename: 'pixel.png', mimeType: 'image/png', contentBase64: PNG.toString('base64') }, 201);
  assert.deepEqual(Buffer.from(await (await f.file(f.owner, image.id)).arrayBuffer()), PNG);
  const list = attachmentListDataSchema.parse(await f.json(f.owner.cookie, '/api/teacher/attachments')); assert.deepEqual(list.attachments, [], 'legacy image rows are not mislabeled as PDF/docx');
});

test('storage boundary rejects restored escaping and symlink paths without reading or deleting external data', async t => {
  const f = await fixture(t); const a = await f.upload(f.owner); const db = f.server.handle.app.kernel.store.db;
  const external = path.join(f.dir, 'outside.txt'); fs.writeFileSync(external, 'must remain private');
  db.prepare('UPDATE host_attachments SET storage_rel_path=? WHERE id=?').run('../../outside.txt', a.id);
  await f.file(f.owner, a.id, 'teacher', 404); await f.json(f.owner.cookie, `/api/teacher/attachments/${a.id}`, undefined, 200, 'DELETE');
  assert.equal(fs.readFileSync(external, 'utf8'), 'must remain private');
  const b = await f.upload(f.owner, pdf('junction'));
  const root = path.join(f.options.blobDir, 'attachments'); const held = path.join(f.options.blobDir, 'attachments-held');
  fs.renameSync(root, held); fs.symlinkSync(f.dir, root, process.platform === 'win32' ? 'junction' : 'dir');
  try { await f.file(f.owner, b.id, 'teacher', 404); await f.upload(f.owner, pdf('new'), {}, 'new.pdf', 500); }
  finally { fs.unlinkSync(root); fs.renameSync(held, root); }
});

test('failed database insert leaves no unreferenced blob and preserves existing shared bytes', async t => {
  const f = await fixture(t); const a = await f.upload(f.owner); const db = f.server.handle.app.kernel.store.db;
  db.exec("CREATE TRIGGER fail_attachment_insert BEFORE INSERT ON host_attachments BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END");
  await f.upload(f.owner, pdf('new content'), {}, 'synthetic.pdf', 500);
  await f.upload(f.owner, pdf(), {}, 'synthetic.pdf', 500);
  assert.equal(fs.readdirSync(path.join(f.options.blobDir, 'attachments')).length, 1); await f.file(f.owner, a.id);
});

test('chunked uploads without Content-Length are stopped and cancelled at the streaming body budget', async t => {
  const f = await fixture(t); let chunks = 0; let cancelled = false;
  const body = new ReadableStream({ pull(controller) { chunks += 1; controller.enqueue(new Uint8Array(1024 * 1024)); }, cancel() { cancelled = true; } });
  const request = new Request('http://localhost/api/teacher/attachments', { method: 'POST', headers: { Cookie: f.owner.cookie, Origin: 'http://localhost', 'Content-Type': 'multipart/form-data; boundary=synthetic' }, body, duplex: 'half' });
  const response = await f.server.app.request(request); assert.equal(response.status, 413, await response.clone().text());
  assert.equal(cancelled, true); assert.ok(chunks <= 23); assert.equal(f.server.handle.app.kernel.store.db.prepare('SELECT COUNT(*) AS count FROM host_attachments').get().count, 0);
});

test('attachment rows, shared blobs and retired upload IDs survive an authorized isolated backup restore', async t => {
  const f = await fixture(t); const uploadId = randomUUID();
  const deleted = await f.upload(f.owner, pdf(), { uploadId }); const retained = await f.upload(f.owner, pdf());
  await f.json(f.owner.cookie, `/api/teacher/attachments/${deleted.id}`, undefined, 200, 'DELETE');
  f.server.handle.app.kernel.store.db.prepare('INSERT OR IGNORE INTO host_admin_accounts(account_id,granted_at) VALUES (?,?)').run(f.owner.subjectId, stamp);
  const backup = await f.request(f.owner.cookie, '/api/teacher/backup/download'); assert.equal(backup.status, 200, await backup.clone().text());
  const bytes = Buffer.from(await backup.arrayBuffer()); const newer = await f.upload(f.owner, pdf('after backup'));
  const form = new FormData(); form.append('password', 'Synthetic-only-123!'); form.append('zip', new Blob([bytes], { type: 'application/zip' }), 'synthetic-backup.zip');
  const restored = await f.server.app.request('http://localhost/api/teacher/backup/restore', { method: 'POST', headers: { Cookie: f.owner.cookie, Origin: 'http://localhost' }, body: form });
  assert.equal(restored.status, 200, await restored.clone().text());
  const relogin = await f.request('', '/api/public/teacher/login', { loginName: 'attachment_owner', password: 'Synthetic-only-123!' });
  assert.equal(relogin.status, 200);
  f.owner.cookie = relogin.headers.get('set-cookie').split(';')[0];
  await f.file(f.owner, retained.id); await f.file(f.owner, deleted.id, 'teacher', 404); await f.file(f.owner, newer.id, 'teacher', 404);
  await f.upload(f.owner, pdf(), { uploadId }, 'synthetic.pdf', 409);
});

test('old attachment schema and blob paths migrate on restart without trusting old MIME claims or publishing to students', async t => {
  const f = await fixture(t); const db = f.server.handle.app.kernel.store.db; const root = path.join(f.options.blobDir, 'attachments', f.owner.namespaceId); fs.mkdirSync(root, { recursive: true });
  const id = randomUUID(); const fakeId = randomUUID(); fs.writeFileSync(path.join(root, id + '.bin'), pdf()); fs.writeFileSync(path.join(root, fakeId + '.bin'), 'bad legacy content');
  db.exec('DROP TABLE host_attachments; CREATE TABLE host_attachments(id TEXT PRIMARY KEY,namespace_id TEXT NOT NULL,course_id TEXT,filename TEXT NOT NULL,mime_type TEXT NOT NULL,size_bytes INTEGER NOT NULL,storage_rel_path TEXT NOT NULL,created_at TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO host_attachments VALUES (?,?,?,?,?,?,?,?)');
  insert.run(id, f.owner.namespaceId, null, 'old.pdf', 'application/pdf', pdf().length, `${f.owner.namespaceId}/${id}.bin`, stamp);
  insert.run(fakeId, f.owner.namespaceId, null, 'fake.pdf', 'application/pdf', 18, `${f.owner.namespaceId}/${fakeId}.bin`, stamp);
  f.restart();
  await f.file(f.owner, id); await f.file(f.owner, fakeId, 'teacher', 404);
  const list = attachmentListDataSchema.parse(await f.json(f.owner.cookie, '/api/teacher/attachments')); assert.deepEqual(list.attachments.map(row => row.id), [id]); assert.equal(list.attachments[0].visibility, 'teacher_only');
});
