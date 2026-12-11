import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { ZipFile } from 'yauzl';
import { z } from 'zod';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createViCompat, expect } from './fixtures/expect-compat.mjs';
const vi = createViCompat();
import { TEACHER_SESSION_COOKIE } from '@ownclass/plugins';
import { HostAttachmentService } from '../../apps/server/dist/host-attachment-service.js';
import { mountHostAttachmentRoutes } from '../../apps/server/dist/host-attachment-routes.js';
import { mountOriginalPortalShellRoutes } from '../../apps/server/dist/portal-compat-routes.js';
import { ensureOuterSchema, ensureStageCSchema } from '../../apps/server/dist/host-stagec-kv.js';
import { SqliteSessionStore } from '../../apps/server/dist/sqlite-session-store.js';
import { createLearningPackZip } from '../../apps/server/dist/learning-pack-zip.js';
const NOW = '2026-11-27T12:00:00.000Z';
const ORIGIN = 'https://classroom.example.test';
const pdf = Buffer.from('%PDF-1.4\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\nstartxref\n9\n%%EOF\n');
function docx() {
    return createLearningPackZip([
        { path: '[Content_Types].xml', bytes: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>') },
        { path: '_rels/.rels', bytes: Buffer.from('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>') },
        { path: 'word/document.xml', bytes: Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>') },
    ], NOW);
}
function form(bytes = pdf) {
    const body = new FormData();
    body.append('file', new Blob([new Uint8Array(bytes)]), 'synthetic.bin');
    return body;
}
const uploadResponse = z.object({ ok: z.literal(true), data: z.object({ id: z.uuid() }) });
describe('attachment source-route request authorization boundaries', () => {
    let root;
    let db;
    let app;
    let sessionStore;
    let cookie;
    let token;
    beforeEach(() => {
        vi.stubEnv('PUBLIC_URL', ORIGIN);
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'attachment-boundary-'));
        db = new Database(path.join(root, 'fixture.db'));
    db.pragma('synchronous = OFF');
        ensureOuterSchema(db);
        ensureStageCSchema(db);
        const clock = { nowIso: () => NOW, monotonicMs: () => Date.parse(NOW) };
        sessionStore = new SqliteSessionStore(db);
        const session = sessionStore.createSession({ subjectType: 'teacher', subjectId: randomUUID(), namespaceId: 'fixture_namespace', nowIso: NOW });
        token = session.token;
        cookie = `${TEACHER_SESSION_COOKIE}=${token}`;
        app = new Hono();
        mountOriginalPortalShellRoutes({ app, getDb: () => db, sessionStore, clock, adminPrincipalIds: new Set(), isAdminPrincipal: () => false,
            readJsonBounded: async (request) => ({ ok: true, data: z.record(z.string(), z.unknown()).parse(await request.json()) }),
        });
        const attachments = new HostAttachmentService(() => db, clock, path.join(root, 'blobs'));
        mountHostAttachmentRoutes({ app, attachments, sessionStore, clock });
    });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const upload = (bytes = pdf, headers = { origin: ORIGIN }) => app.request('http://localhost/api/teacher/attachments', { method: 'POST', headers: { cookie, ...headers }, body: form(bytes) });
    const rows = () => z.object({ count: z.number() }).parse(db.prepare('SELECT COUNT(*) AS count FROM host_attachments').get()).count;
    const noWrite = () => { expect(rows()).toBe(0); expect(fs.readdirSync(path.join(root, 'blobs', 'attachments'))).toEqual([]); };
    const logout = async () => { const response = await app.request('http://localhost/api/teacher/logout', { method: 'POST', headers: { cookie, 'sec-fetch-site': 'same-origin' } }); expect(response.status).toBe(200); expect(sessionStore.findByToken(token, NOW)).toBeNull(); };
    it('accepts same-origin and non-browser requests through the real parser and storage', async () => {
        expect((await upload()).status).toBe(201);
        expect((await upload(docx(), { 'x-portal': 'teacher' })).status).toBe(201);
        expect(rows()).toBe(2);
    });
    for (const headers of [
        { origin: 'https://outside.example.test' },
        { origin: 'null' },
        { origin: ORIGIN, 'sec-fetch-site': 'cross-site' },
        { 'sec-fetch-site': 'cross-site' },
        {},
        { origin: 'https://outside.example.test', 'x-forwarded-host': 'outside.example.test', 'x-forwarded-proto': 'https' },
    ]) {
        it(`rejects cross-origin multipart before creating rows or blobs: ${JSON.stringify(headers)}`, async () => {
        const response = await upload(pdf, headers);
        expect(response.status).toBe(403);
        noWrite();
    });
    }
    it('does not persist when the real logout route revokes the session while multipart is being read', async () => {
        const source = new Request('http://localhost/api/teacher/attachments', { method: 'POST', body: form() });
        const bytes = new Uint8Array(await source.arrayBuffer());
        const type = source.headers.get('content-type');
        if (type === null)
            throw new Error('Fixture boundary absent');
        let read = false;
        const body = new ReadableStream({ async pull(controller) { read = true; await logout(); controller.enqueue(bytes); controller.close(); } }, { highWaterMark: 0 });
        const init = { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': type }, body, duplex: 'half' };
        const request = new Request('http://localhost/api/teacher/attachments', init);
        const response = await app.request(request);
        expect(read).toBe(true);
        expect({ status: response.status, persistedRows: rows() }).toEqual({ status: 401, persistedRows: 0 });
        noWrite();
    });
    it('does not persist when logout happens during real asynchronous DOCX entry validation', async () => {
        let revoked = false;
        const original = ZipFile.prototype.openReadStreamPromise;
        vi.spyOn(ZipFile.prototype, 'openReadStreamPromise').mockImplementation(async function (...args) {
            const stream = await original.apply(this, args);
            if (!revoked) {
                revoked = true;
                expect(rows()).toBe(0);
                await logout();
            }
            return stream;
        });
        const response = await upload(docx());
        expect(revoked).toBe(true);
        expect({ status: response.status, persistedRows: rows() }).toEqual({ status: 401, persistedRows: 0 });
        noWrite();
    });
    for (const method of ['PATCH', 'DELETE']) {
        it(`rejects cross-origin ${method} rather than mutating an existing attachment`, async () => {
        const created = uploadResponse.parse(await (await upload()).json()).data;
        const response = await app.request(`http://localhost/api/teacher/attachments/${created.id}`, { method,
            headers: { cookie, origin: 'https://outside.example.test', 'content-type': 'application/json' },
            ...(method === 'PATCH' ? { body: JSON.stringify({ visibility: 'teacher_only' }) } : {}),
        });
        expect(response.status).toBe(403);
        const row = z.object({ visibility: z.string(), deleted_at: z.string().nullable() }).parse(db.prepare('SELECT visibility,deleted_at FROM host_attachments WHERE id=?').get(created.id));
        expect(row).toEqual({ visibility: 'students', deleted_at: null });
        });
    }
});
