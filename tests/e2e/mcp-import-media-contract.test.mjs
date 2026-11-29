import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { attachmentFileUrl } from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-import-media-'));
  const server = createOwnClassV3Server({ databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups') });
  const clients = [];
  t.after(async () => { for (const client of clients) await client.close(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function json(cookie, url, body, status = 200) {
    const response = await server.app.request('http://localhost' + url, { method: body === undefined ? 'GET' : 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-portal': cookie.includes('student') ? 'student' : 'teacher' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const value = await response.json(); assert.equal(response.status, status, url + ': ' + JSON.stringify(value)); return value.data ?? value.value;
  }
  const registration = await server.app.request('http://localhost/api/auth/register-teacher', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'media_synthetic_owner', password: 'Synthetic-only-123!', displayName: 'Synthetic owner' }) });
  assert.equal(registration.status, 201); const cookie = registration.headers.get('set-cookie').split(';')[0];
  const { token } = await json(cookie, '/api/teacher/api-token', {});
  async function connect(bearer, endpoint) {
    const client = new Client({ name: 'in-process-import-media-regression', version: '1' }); clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL('http://localhost' + endpoint), {
      requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        assert.equal(new URL(request.url).origin, 'http://localhost', 'fixture never sends external HTTP requests');
        return server.app.fetch(request);
      },
    }));
    return client;
  }
  return { server, cookie, token, json, connect };
}

for (const endpoint of ['teacher', 'personal']) test(`official SDK exposes the confirmed import_zip and upload_image names on ${endpoint}`, async t => {
  const f = await fixture(t); let token = f.token; let route = '/mcp';
  if (endpoint === 'personal') {
    const created = await f.json(f.cookie, '/api/teacher/students', { displayName: 'Personal learner' }, 201);
    const login = await f.server.app.request('http://localhost/api/auth/student-link-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loginToken: created.linkToken }) });
    assert.equal(login.status, 200); const learnerCookie = login.headers.get('set-cookie').split(';')[0];
    const connection = await f.json(learnerCookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
    const session = f.server.sessionStore.findByToken(f.cookie.split('=')[1]);
    f.server.handle.app.kernel.store.db.prepare("INSERT INTO host_kv_prefs(namespace_id,scope_id,pref_key,value_json,updated_at) VALUES (?,?,'account_kind','\"personal\"',?)").run(session.namespaceId, session.subjectId, new Date().toISOString());
    token = connection.credential.token; route = '/mcp/personal';
  }
  const client = await f.connect(token, route); const names = (await client.listTools()).tools.map(tool => tool.name);
  assert.deepEqual(['import_zip', 'upload_image'].filter(name => !names.includes(name)), [], 'confirmed tool names must be registered; no unknown argument protocol is invented by this regression');
});

test('existing attachment HTTP rejects image MIME claims when the bytes are not an image', async t => {
  const f = await fixture(t);
  const response = await f.server.app.request('http://localhost/api/teacher/attachments', { method: 'POST', headers: { Cookie: f.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ filename: 'claimed.png', mimeType: 'image/png', contentBase64: Buffer.from('not image bytes').toString('base64') }) });
  const body = await response.json(); assert.equal(response.status, 400, JSON.stringify(body));
  assert.equal(f.server.handle.app.kernel.store.db.prepare('SELECT COUNT(*) AS count FROM host_attachments').get().count, 0);
});

test('existing attachment upload accepts the actual web multipart contract instead of requiring unrelated JSON', async t => {
  const f = await fixture(t);
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>', '<< /Length 0 >>\nstream\n\nendstream'];
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  for (const [i, object] of objects.entries()) { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = Buffer.byteLength(pdf); pdf += `xref\n0 5\n0000000000 65535 f \n${offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const form = new FormData(); form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'synthetic.pdf'); form.append('visibility', 'teacher_only');
  const response = await f.server.app.request('http://localhost/api/teacher/attachments', { method: 'POST', headers: { Cookie: f.cookie }, body: form });
  const body = await response.json(); assert.equal(response.status, 201, JSON.stringify(body));
});

test('a real uploaded image is available through the contracted authorized attachment file route', async t => {
  const f = await fixture(t);
  const uploaded = await f.json(f.cookie, '/api/teacher/attachments', { filename: 'synthetic.png', mimeType: 'image/png', contentBase64: PNG.toString('base64') }, 201);
  const response = await f.server.app.request('http://localhost' + attachmentFileUrl('teacher', uploaded.id), { headers: { Cookie: f.cookie } });
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);
});
