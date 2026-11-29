import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { mediaUploadResultSchema } from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { createLearningPackZip } from '../../apps/server/dist/learning-pack-zip.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const NOW = '2026-11-27T12:00:00.000Z';

async function createFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-media-mcp-'));
  const server = createOwnClassV3Server({
    databasePath: path.join(dir, 'db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
  });
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function json(cookie, url, body, status = 200) {
    const response = await server.app.request('http://localhost' + url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'x-portal': cookie.includes('student') ? 'student' : 'teacher',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await response.json();
    assert.equal(response.status, status, `${url}: ${JSON.stringify(payload)}`);
    return payload.data ?? payload.value;
  }

  const reg = await server.app.request('http://localhost/api/auth/register-teacher', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'media_mcp_teacher',
      password: 'Synthetic-only-123!',
      displayName: 'Media Teacher',
    }),
  });
  assert.equal(reg.status, 201);
  const teacherCookie = reg.headers.get('set-cookie').split(';')[0];
  const { token: teacherToken } = await json(teacherCookie, '/api/teacher/api-token', {});

  const createdStudent = await json(teacherCookie, '/api/teacher/students', { displayName: 'Media Student' }, 201);
  const stuLogin = await server.app.request('http://localhost/api/auth/student-link-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ loginToken: createdStudent.linkToken }),
  });
  assert.equal(stuLogin.status, 200);
  const studentCookie = stuLogin.headers.get('set-cookie').split(';')[0];

  async function connectMcp(bearer, endpoint) {
    const client = new Client({ name: 'host-media-mcp-test', version: '1' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://localhost' + endpoint), {
        requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
        fetch: async (input, init) => server.app.fetch(new Request(input, init)),
      }),
    );
    return client;
  }

  return { server, teacherCookie, teacherToken, studentCookie, json, connectMcp };
}

test('HTTP POST /api/teacher/media uploads real image and GET /blobs/media/:filename serves it to authorized users', async t => {
  const f = await createFixture(t);

  // Reject unauthenticated upload
  const unauthForm = new FormData();
  unauthForm.append('file', new Blob([PNG], { type: 'image/png' }), 'a.png');
  assert.equal((await f.server.app.request('http://localhost/api/teacher/media', { method: 'POST', body: unauthForm })).status, 401);

  // Reject cross-site upload
  const crossForm = new FormData();
  crossForm.append('file', new Blob([PNG], { type: 'image/png' }), 'a.png');
  assert.equal(
    (await f.server.app.request('http://localhost/api/teacher/media', {
      method: 'POST',
      headers: { Cookie: f.teacherCookie, 'sec-fetch-site': 'cross-site' },
      body: crossForm,
    })).status,
    403,
  );

  // Reject fake PNG bytes
  const fakeForm = new FormData();
  fakeForm.append('file', new Blob([Buffer.from('not-a-png')], { type: 'image/png' }), 'fake.png');
  assert.equal(
    (await f.server.app.request('http://localhost/api/teacher/media', {
      method: 'POST',
      headers: { Cookie: f.teacherCookie },
      body: fakeForm,
    })).status,
    415,
  );

  // Upload real PNG
  const form = new FormData();
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'diagram.png');
  const res = await f.server.app.request('http://localhost/api/teacher/media', {
    method: 'POST',
    headers: { Cookie: f.teacherCookie },
    body: form,
  });
  assert.equal(res.status, 201);
  const uploaded = mediaUploadResultSchema.parse((await res.json()).data);
  assert.equal(uploaded.bytes, PNG.length);

  // Unauthenticated read rejected
  assert.equal((await f.server.app.request('http://localhost/' + uploaded.src)).status, 401);

  // Teacher and student can read exact bytes
  for (const cookie of [f.teacherCookie, f.studentCookie]) {
    const imgRes = await f.server.app.request('http://localhost/' + uploaded.src, { headers: { Cookie: cookie } });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), PNG);
  }
});

test('MCP upload_image and import_zip preview/commit work end-to-end with companion images', async t => {
  const f = await createFixture(t);
  const client = await f.connectMcp(f.teacherToken, '/mcp');

  const imgResult = await client.callTool({
    name: 'upload_image',
    arguments: { dataBase64: PNG.toString('base64'), filename: 'fig1.png' },
  });
  assert.notEqual(imgResult.isError, true, JSON.stringify(imgResult));
  const uploaded = mediaUploadResultSchema.parse(imgResult.structuredContent);
  assert.equal(uploaded.bytes, PNG.length);

  const md = [
    '---',
    'kind: lecture',
    'title: ZIP配图讲义',
    '---',
    '',
    '# 讲义正文',
    '',
    '::image{src="fig1.png" alt="示意图"}',
  ].join('\n');

  const zipBytes = createLearningPackZip(
    [
      { path: '专题一/lec1.md', bytes: Buffer.from(md, 'utf8') },
      { path: '专题一/fig1.png', bytes: PNG },
    ],
    NOW,
  );

  // Preview does not write
  const previewRes = await client.callTool({
    name: 'import_zip',
    arguments: { dataBase64: zipBytes.toString('base64'), mode: 'preview' },
  });
  assert.notEqual(previewRes.isError, true, JSON.stringify(previewRes));
  assert.equal(previewRes.structuredContent.mode, 'preview');
  assert.equal(previewRes.structuredContent.mediaCount, 1);
  assert.equal(previewRes.structuredContent.files.length, 1);
  assert.equal(
    f.server.handle.app.kernel.store.db.prepare('SELECT COUNT(*) AS count FROM host_library_lectures').get().count,
    0,
  );

  // Commit imports lecture and rewrites companion image src
  const commitRes = await client.callTool({
    name: 'import_zip',
    arguments: { dataBase64: zipBytes.toString('base64'), mode: 'commit' },
  });
  assert.notEqual(commitRes.isError, true, JSON.stringify(commitRes));
  assert.equal(commitRes.structuredContent.mode, 'commit');
  assert.equal(commitRes.structuredContent.importedCount, 1);
  assert.equal(commitRes.structuredContent.mediaUploaded.length, 1);
  const storedLecture = f.server.handle.app.kernel.store.db
    .prepare('SELECT markdown FROM host_library_lectures WHERE title = ?')
    .get('ZIP配图讲义');
  assert.ok(storedLecture?.markdown.includes(uploaded.src), 'companion image src must be rewritten to content-addressed path');
});

test('MCP get_memo_media enforces liveContextEnabled and returns owned memo media bytes', async t => {
  const f = await createFixture(t);

  // Upload an image memo as student
  const form = new FormData();
  form.append('file', new Blob([PNG], { type: 'image/png' }), 'memo.png');
  form.append('kind', 'image');
  form.append('clientId', randomUUID());
  const createRes = await f.server.app.request('http://localhost/api/student/memos/media', {
    method: 'POST',
    headers: { Cookie: f.studentCookie },
    body: form,
  });
  assert.equal(createRes.status, 201);
  const memoId = (await createRes.json()).data.id;

  // Create student MCP connection (liveContextEnabled starts false by default)
  const conn = await f.json(f.studentCookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
  const client = await f.connectMcp(conn.credential.token, '/mcp/student');

  // Blocked while liveContextEnabled is false
  const blocked = await client.callTool({ name: 'get_memo_media', arguments: { memoId } });
  assert.equal(blocked.isError, true);

  // Enable liveContextEnabled on connection
  const patch = await f.server.app.request(`http://localhost/api/student/ai/connections/${conn.connection.id}`, {
    method: 'PATCH',
    headers: { Cookie: f.studentCookie, 'Content-Type': 'application/json', 'x-portal': 'student' },
    body: JSON.stringify({ channel: 'mcp', liveContextEnabled: true }),
  });
  assert.equal(patch.status, 200);

  const ok = await client.callTool({ name: 'get_memo_media', arguments: { memoId } });
  assert.notEqual(ok.isError, true, JSON.stringify(ok));
  assert.equal(ok.structuredContent.format, 'png');
  assert.equal(ok.structuredContent.contentType, 'image/png');
  assert.deepEqual(Buffer.from(ok.structuredContent.contentBase64, 'base64'), PNG);
});
