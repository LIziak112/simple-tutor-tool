import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { ZipFile } from 'yauzl';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEACHER_SESSION_COOKIE } from '@ownclass/plugins';
import { HostAttachmentService } from '../../apps/server/src/host-attachment-service.js';
import { mountHostAttachmentRoutes } from '../../apps/server/src/host-attachment-routes.js';
import { mountOriginalPortalShellRoutes } from '../../apps/server/src/portal-compat-routes.js';
import { ensureOuterSchema } from '../../apps/server/src/outer-routes.js';
import { ensureStageCSchema } from '../../apps/server/src/teacher-portal-routes.js';
import { SqliteSessionStore } from '../../apps/server/src/sqlite-session-store.js';
import { createLearningPackZip } from '../../apps/server/src/learning-pack-zip.js';

const NOW = '2026-11-27T12:00:00.000Z';
const ORIGIN = 'https://classroom.example.test';
const pdf = Buffer.from('%PDF-1.4\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\nstartxref\n9\n%%EOF\n');
function docx(): Buffer {
  return createLearningPackZip([
    { path: '[Content_Types].xml', bytes: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>') },
    { path: '_rels/.rels', bytes: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>') },
    { path: 'word/document.xml', bytes: Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>') },
  ], NOW);
}
function form(bytes: Buffer = pdf): FormData {
  const body = new FormData(); body.append('file', new Blob([new Uint8Array(bytes)]), 'synthetic.bin'); return body;
}
const uploadResponse = z.object({ ok: z.literal(true), data: z.object({ id: z.uuid() }) });

describe('attachment source-route request authorization boundaries', () => {
  let root: string; let db: Database.Database; let app: Hono;
  let sessionStore: SqliteSessionStore; let cookie: string; let token: string;
  beforeEach(() => {
    vi.stubEnv('PUBLIC_URL', ORIGIN);
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'attachment-boundary-'));
    db = new Database(path.join(root, 'fixture.db'));
    ensureOuterSchema(db);
    ensureStageCSchema(db);
    const clock = { nowIso: () => NOW, monotonicMs: () => Date.parse(NOW) };
    sessionStore = new SqliteSessionStore(db);
    const session = sessionStore.createSession({ subjectType: 'teacher', subjectId: randomUUID(), namespaceId: 'fixture_namespace', nowIso: NOW });
    token = session.token; cookie = `${TEACHER_SESSION_COOKIE}=${token}`;
    app = new Hono();
    mountOriginalPortalShellRoutes({ app, getDb: () => db, sessionStore, clock, adminPrincipalIds: new Set(), isAdminPrincipal: () => false,
      readJsonBounded: async request => ({ ok: true, data: z.record(z.string(), z.unknown()).parse(await request.json()) }),
    });
    const attachments = new HostAttachmentService(() => db, clock, path.join(root, 'blobs'));
    mountHostAttachmentRoutes({ app, attachments, sessionStore, clock });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const upload = (bytes: Buffer = pdf, headers: Record<string, string> = { origin: ORIGIN }) => app.request('http://localhost/api/teacher/attachments', { method: 'POST', headers: { cookie, ...headers }, body: form(bytes) });
  const rows = () => z.object({ count: z.number() }).parse(db.prepare('SELECT COUNT(*) AS count FROM host_attachments').get()).count;
  const noWrite = () => { expect(rows()).toBe(0); expect(fs.readdirSync(path.join(root, 'blobs', 'attachments'))).toEqual([]); };
  const logout = async () => { const response = await app.request('http://localhost/api/teacher/logout', { method: 'POST', headers: { cookie } }); expect(response.status).toBe(200); expect(sessionStore.findByToken(token, NOW)).toBeNull(); };

  it('accepts same-origin and non-browser requests through the real parser and storage', async () => {
    expect((await upload()).status).toBe(201);
    expect((await upload(docx(), {})).status).toBe(201);
    expect(rows()).toBe(2);
  });

  it.each([
    { origin: 'https://outside.example.test' },
    { origin: 'null' },
    { origin: ORIGIN, 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'cross-site' },
    { origin: 'https://outside.example.test', 'x-forwarded-host': 'outside.example.test', 'x-forwarded-proto': 'https' },
  ])('rejects cross-origin multipart before creating rows or blobs: %j', async headers => {
    const response = await upload(pdf, headers); expect(response.status).toBe(403); noWrite();
  });

  it('does not persist when the real logout route revokes the session while multipart is being read', async () => {
    const source = new Request('http://localhost/api/teacher/attachments', { method: 'POST', body: form() });
    const bytes = new Uint8Array(await source.arrayBuffer());
    const type = source.headers.get('content-type'); if (type === null) throw new Error('Fixture boundary absent');
    let read = false;
    const body = new ReadableStream<Uint8Array>({ async pull(controller) { read = true; await logout(); controller.enqueue(bytes); controller.close(); } }, { highWaterMark: 0 });
    const init: RequestInit & { duplex: 'half' } = { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': type }, body, duplex: 'half' };
    const request = new Request('http://localhost/api/teacher/attachments', init);
    const response = await app.request(request);
    expect(read).toBe(true); expect({ status: response.status, persistedRows: rows() }).toEqual({ status: 401, persistedRows: 0 }); noWrite();
  });

  it('does not persist when logout happens during real asynchronous DOCX entry validation', async () => {
    let revoked = false; const original = ZipFile.prototype.openReadStreamPromise;
    vi.spyOn(ZipFile.prototype, 'openReadStreamPromise').mockImplementation(async function(this: ZipFile, ...args: Parameters<ZipFile['openReadStreamPromise']>) {
      const stream = await original.apply(this, args);
      if (!revoked) { revoked = true; expect(rows()).toBe(0); await logout(); }
      return stream;
    });
    const response = await upload(docx());
    expect(revoked).toBe(true); expect({ status: response.status, persistedRows: rows() }).toEqual({ status: 401, persistedRows: 0 }); noWrite();
  });

  it.each(['PATCH', 'DELETE'])('rejects cross-origin %s rather than mutating an existing attachment', async method => {
    const created = uploadResponse.parse(await (await upload()).json()).data;
    const response = await app.request(`http://localhost/api/teacher/attachments/${created.id}`, { method,
      headers: { cookie, origin: 'https://outside.example.test', 'content-type': 'application/json' },
      ...(method === 'PATCH' ? { body: JSON.stringify({ visibility: 'teacher_only' }) } : {}),
    });
    expect(response.status).toBe(403);
    const row = z.object({ visibility: z.string(), deleted_at: z.string().nullable() }).parse(db.prepare('SELECT visibility,deleted_at FROM host_attachments WHERE id=?').get(created.id));
    expect(row).toEqual({ visibility: 'students', deleted_at: null });
  });
});
