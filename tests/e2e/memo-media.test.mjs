import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoListDataSchema, memoSchema, sharedMemoSchema } from '@tutor/contract';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { captureEnvKey, createSeededTemplateCache, expect } from './fixtures/expect-compat.mjs';
import { cloneBlankV3DataDir, openFastV3Server } from '../harness/in-process-v3-server.mjs';
import { z } from 'zod';

// A real 1x1 PNG, independent of the production detector and storage functions.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const NOW = '2026-11-27T00:00:00.000Z';
const PASSWORD = 'MediaFixturePass123!';
const memoResponse = z.object({ ok: z.literal(true), data: memoSchema });
const errorResponse = z.object({ ok: z.literal(false), error: z.string(), message: z.string() });
const accountResponse = z.object({ data: z.object({ id: z.string().min(1) }) });
const studentResponse = z.object({ data: z.object({ student: z.object({ id: z.string() }), linkToken: z.string() }) });
const listResponse = z.object({ data: memoListDataSchema });
const sharedResponse = z.object({ data: z.object({ memos: z.array(sharedMemoSchema) }) });
function cookie(response) {
    const header = response.headers.get('set-cookie');
    if (header === null)
        throw new Error('Fixture login did not return a cookie');
    return header.split(';')[0] ?? '';
}
async function teacher(server, first) {
    const response = await server.app.request(`/api/public/teacher/${first ? 'setup' : 'register'}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ loginName: first ? 'media_owner' : 'media_other', password: PASSWORD }),
    });
    expect(response.status).toBe(201);
    return { id: accountResponse.parse(await response.json()).data.id, cookie: cookie(response) };
}
async function student(server, owner, name) {
    const response = await server.app.request('/api/teacher/students', {
        method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: name, loginName: name, password: PASSWORD }),
    });
    expect(response.status).toBe(201);
    const created = studentResponse.parse(await response.json()).data;
    const login = await server.app.request(`/api/public/s/${encodeURIComponent(created.linkToken)}`);
    expect(login.status).toBe(200);
    return { id: created.student.id, linkToken: created.linkToken, cookie: cookie(login) };
}
function form(fields = {}, bytes = PNG, mime = 'application/octet-stream') {
    const body = new FormData();
    body.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), '../../untrusted.svg');
    body.append('clientId', randomUUID());
    body.append('kind', 'image');
    for (const [key, value] of Object.entries(fields))
        body.set(key, value);
    return body;
}
function wav() {
    const bytes = Buffer.alloc(46);
    bytes.write('RIFF', 0);
    bytes.writeUInt32LE(38, 4);
    bytes.write('WAVEfmt ', 8);
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(8000, 24);
    bytes.writeUInt32LE(16000, 28);
    bytes.writeUInt16LE(2, 32);
    bytes.writeUInt16LE(16, 34);
    bytes.write('data', 36);
    bytes.writeUInt32LE(2, 40);
    return bytes;
}
describe('private memo media source routes', { timeout: 30_000 }, () => {
    let root;
    let server;
    let owner;
    let outsider;
    let alice;
    let bob;
    let otherStudent;
    let restoreSecret = () => {};
    const openAt = (dir) => openFastV3Server({
        databasePath: join(dir, 'fixture.sqlite'), blobDir: join(dir, 'blobs'),
        backupDir: join(dir, 'backups'), sharedDir: join(dir, 'shared'),
        clock: { nowIso: () => NOW, monotonicMs: () => Date.parse(NOW) },
    });
    const open = () => openAt(root);
    const getMediaSeed = createSeededTemplateCache('ownclass-media-seed-', async (seedDir) => {
        cloneBlankV3DataDir(seedDir, { dbFileName: 'fixture.sqlite', writeSecretFile: false });
        const srv = openAt(seedDir);
        const seedOwner = await teacher(srv, true);
        const seedOutsider = await teacher(srv, false);
        const seedAlice = await student(srv, seedOwner, 'media_alice');
        const seedBob = await student(srv, seedOwner, 'media_bob');
        const seedOtherStudent = await student(srv, seedOutsider, 'media_other_student');
        return { server: srv, meta: { owner: seedOwner, outsider: seedOutsider, alice: seedAlice, bob: seedBob, otherStudent: seedOtherStudent } };
    });
    beforeEach(async () => {
        restoreSecret = captureEnvKey('OWNCLASS_SECRET_KEY');
        process.env.OWNCLASS_SECRET_KEY = 'synthetic-memo-media-secret-key';
        const seed = await getMediaSeed();
        root = mkdtempSync(join(tmpdir(), 'ownclass-media-'));
        cpSync(seed.dir, root, { recursive: true });
        server = open();
        owner = { ...seed.meta.owner };
        outsider = { ...seed.meta.outsider };
        alice = { ...seed.meta.alice };
        bob = { ...seed.meta.bob };
        otherStudent = { ...seed.meta.otherStudent };
    });
    afterEach(() => {
        server?.close();
        if (root) rmSync(root, { recursive: true, force: true });
        restoreSecret();
    });
    const upload = (body, account = alice, extra = {}) => server.app.request('/api/student/memos/media', {
        method: 'POST', headers: { cookie: account.cookie, 'x-tutor-memo-account': account.id, ...extra }, body,
    });
    const read = (id, account = alice, extra = {}) => server.app.request(`/api/student/memos/${id}/media`, { headers: { cookie: account.cookie, ...extra } });
    const readShared = (id, account = owner, studentId = alice.id) => server.app.request(`/api/teacher/students/${studentId}/memos/${id}/media`, { headers: { cookie: account.cookie } });
    const share = async (id) => {
        const response = await server.app.request(`/api/student/memos/${id}/share`, {
            method: 'PUT', headers: { cookie: alice.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ teacherId: owner.id }),
        });
        expect(response.status).toBe(200);
    };
    const created = async (body, account = alice) => {
        const response = await upload(body, account);
        expect(response.status).toBe(201);
        return memoResponse.parse(await response.json()).data;
    };
    const files = () => existsSync(join(root, 'blobs', 'memos')) ? readdirSync(join(root, 'blobs', 'memos')) : [];
    const remove = async (id, account = alice) => {
        const response = await server.app.request(`/api/student/memos/${id}`, { method: 'DELETE', headers: { cookie: account.cookie, 'sec-fetch-site': 'same-origin' } });
        expect(response.status).toBe(200);
    };
    const snapshot = async () => {
        const response = await server.app.request('/api/teacher/backup/download', { headers: { cookie: owner.cookie, 'sec-fetch-site': 'same-origin' } });
        expect(response.status).toBe(200);
        return new Uint8Array(await response.arrayBuffer());
    };
    const restore = async (bytes) => {
        const body = new FormData();
        body.append('zip', new Blob([new Uint8Array(bytes)]), 'fixture.zip');
        body.append('password', PASSWORD);
        const response = await server.app.request('/api/teacher/backup/restore', { method: 'POST', headers: { cookie: owner.cookie, 'x-portal': 'teacher' }, body });
        expect(response.status).toBe(200);
        const ownerLogin = await server.app.request('/api/public/teacher/login', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ loginName: 'media_owner', password: PASSWORD }),
        });
        expect(ownerLogin.status).toBe(200);
        owner.cookie = cookie(ownerLogin);
        for (const stu of [alice, bob, otherStudent]) {
            const stuLogin = await server.app.request(`/api/public/s/${encodeURIComponent(stu.linkToken)}`);
            if (stuLogin.status === 200) stu.cookie = cookie(stuLogin);
        }
    };
    for (const range of ['bytes=-9999999999999999999999999', 'bytes=0-9999999999999999999999999']) {
        it(`rejects unsafe numeric range ${range}`, async () => {
        const memo = await created(form({ kind: 'voice' }, wav()));
        const response = await read(memo.id, alice, { range });
        expect(response.status).toBe(416);
        expect(response.headers.get('content-range')).toBe('bytes */46');
        });
    }
    it('stores bytes by content, returns media DTOs, and survives restart without trusting MIME or filename', async () => {
        const clientId = randomUUID();
        const context = {
            schemaVersion: 1,
            content: { courseId: 'course_media', unitId: 'unit_media', lectureId: null, sectionId: null, questionId: 'question_media', titles: { course: 'Media course', unit: 'Source snapshot', lecture: null } },
            session: null, view: { surface: 'other', layout: null, viewId: 'memo-fixture' }, deviceId: null,
        };
        const input = { clientId, text: '  Camera note  ', device: 'phone', tags: '["易错","易错"]', recordedAt: '2026-11-26T20:00:00+08:00', anchor: '{"kind":"none"}', context: JSON.stringify(context), deviceId: 'ca01b66a-5dc1-4b6c-92cb-bd01ce27ae9d' };
        const memo = await created(form(input, PNG, 'text/html'));
        expect(memo).toMatchObject({ seq: 1, kind: 'image', text: 'Camera note', media: { format: 'png', bytes: 68, durationSec: null }, device: 'phone', tags: ['易错'], recordedAt: '2026-11-26T12:00:00.000Z', context: null, sourceUnavailable: true, deviceId: 'ca01b66a-5dc1-4b6c-92cb-bd01ce27ae9d' });
        const hash = createHash('sha256').update(PNG).digest('hex');
        expect(files()).toEqual([`${hash}.png`]);
        expect(readFileSync(join(root, 'blobs', 'memos', `${hash}.png`))).toEqual(PNG);
        const response = await read(memo.id);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('image/png');
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
        expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG);
        const listed = listResponse.parse(await (await server.app.request('/api/student/memos?kind=image', { headers: { cookie: alice.cookie } })).json()).data.memos;
        expect(listed).toEqual([memo]);
        const replay = await upload(form({ ...input, text: 'must not replace' }));
        expect(replay.status).toBe(200);
        expect(memoResponse.parse(await replay.json()).data).toEqual(memo);
        expect(files()).toHaveLength(1);
        server.close();
        server = open();
        expect(Buffer.from(await (await read(memo.id)).arrayBuffer())).toEqual(PNG);
    });
    it('enforces private owner access and rechecks explicit teacher sharing on every read', async () => {
        const memo = await created(form());
        expect((await server.app.request(`/api/student/memos/${memo.id}/media`)).status).toBe(401);
        expect((await read(memo.id, bob)).status).toBe(404);
        expect((await read(memo.id, otherStudent)).status).toBe(404);
        expect((await readShared(memo.id)).status).toBe(404);
        await share(memo.id);
        expect((await readShared(memo.id)).status).toBe(200);
        expect((await readShared(memo.id, outsider)).status).toBe(404);
        expect((await readShared(memo.id, owner, bob.id)).status).toBe(404);
        const list = sharedResponse.parse(await (await server.app.request(`/api/teacher/students/${alice.id}/memos`, { headers: { cookie: owner.cookie } })).json()).data.memos;
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({ kind: 'image', media: { format: 'png', bytes: 68 } });
        expect((await server.app.request(`/api/student/memos/${memo.id}/share`, { method: 'DELETE', headers: { cookie: alice.cookie, 'sec-fetch-site': 'same-origin' } })).status).toBe(200);
        const revoked = await readShared(memo.id);
        expect(revoked.status).toBe(404);
        expect(revoked.headers.get('cache-control')).toContain('no-store');
        expect((await read(memo.id)).status).toBe(200);
        expect((await server.app.request(`/blobs/memos/${files()[0]}`)).status).toBe(404);
    });
    it('supports audio range requests used by phone playback without exposing other owners', async () => {
        const bytes = wav();
        const memo = await created(form({ kind: 'voice', durationSec: '1' }, bytes));
        expect(memo).toMatchObject({ kind: 'voice', media: { format: 'wav', bytes: 46, durationSec: 1 } });
        const range = await read(memo.id, alice, { range: 'bytes=0-9' });
        expect(range.status).toBe(206);
        expect(range.headers.get('content-range')).toBe('bytes 0-9/46');
        expect(range.headers.get('content-length')).toBe('10');
        expect(Buffer.from(await range.arrayBuffer())).toEqual(bytes.subarray(0, 10));
        const suffix = await read(memo.id, alice, { range: 'bytes=-2' });
        expect(suffix.status).toBe(206);
        expect(Buffer.from(await suffix.arrayBuffer())).toEqual(bytes.subarray(44));
        const invalid = await read(memo.id, alice, { range: 'bytes=46-' });
        expect(invalid.status).toBe(416);
        expect(invalid.headers.get('content-range')).toBe('bytes */46');
        expect((await read(memo.id, bob, { range: 'bytes=0-9' })).status).toBe(404);
        for (const rangeHeader of ['bytes=0-1,4-5', 'bytes=-9999999999999999999999999', 'bytes=0-9999999999999999999999999']) {
            expect((await read(memo.id, alice, { range: rangeHeader })).status).toBe(416);
        }
        const head = await server.app.request(`/api/student/memos/${memo.id}/media`, { method: 'HEAD', headers: { cookie: alice.cookie } });
        expect(head.status).toBe(200);
        expect(head.headers.get('content-length')).toBe('46');
        expect((await head.arrayBuffer()).byteLength).toBe(0);
    });
    for (const { name, bytes, fields, status, code } of [
        { name: 'HTML disguised as PNG', bytes: Buffer.from('<html><script>alert(1)</script></html>'), fields: {}, status: 415, code: 'MEMO_UNSUPPORTED_TYPE' },
        { name: 'empty upload', bytes: Buffer.alloc(0), fields: {}, status: 415, code: 'MEMO_UNSUPPORTED_TYPE' },
        { name: 'truncated PNG magic', bytes: PNG.subarray(0, 8), fields: {}, status: 415, code: 'MEMO_UNSUPPORTED_TYPE' },
        { name: 'image labeled voice', bytes: PNG, fields: { kind: 'voice' }, status: 415, code: 'MEMO_UNSUPPORTED_TYPE' },
        { name: 'image beyond 10 MiB', bytes: Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]), fields: {}, status: 413, code: 'MEMO_TOO_LARGE' },
        { name: 'voice beyond 20 MiB', bytes: Buffer.alloc(20 * 1024 * 1024 + 1), fields: { kind: 'voice' }, status: 413, code: 'MEMO_TOO_LARGE' },
        { name: 'too long voice metadata', bytes: wav(), fields: { kind: 'voice', durationSec: '601' }, status: 400, code: 'VALIDATION_ERROR' },
        { name: 'malformed JSON metadata', bytes: PNG, fields: { tags: '[' }, status: 400, code: 'VALIDATION_ERROR' },
        { name: 'oversized metadata', bytes: PNG, fields: { text: 'x'.repeat(100_000) }, status: 413, code: 'MEMO_METADATA_TOO_LARGE' },
    ]) {
        it(`rejects ${name} without creating memo rows or blobs`, async () => {
        const response = await upload(form(fields, bytes, 'image/png'));
        expect(response.status).toBe(status);
        expect(errorResponse.parse(await response.json()).error).toBe(code);
        expect(files()).toEqual([]);
        expect(listResponse.parse(await (await server.app.request('/api/student/memos', { headers: { cookie: alice.cookie } })).json()).data.memos).toEqual([]);
        });
    }
    it('rejects duplicate file parts, stale outbox accounts and cross-site uploads', async () => {
        const duplicate = form();
        duplicate.append('file', new Blob([new Uint8Array(PNG)]));
        expect((await upload(duplicate)).status).toBe(400);
        expect((await upload(form(), alice, { 'x-tutor-memo-account': bob.id })).status).toBe(409);
        expect((await upload(form(), alice, { origin: 'https://untrusted.invalid' })).status).toBe(403);
        expect(files()).toEqual([]);
    });
    it('does not let another student reuse an active media client key or replace an ink original', async () => {
        const clientId = randomUUID();
        const memo = await created(form({ clientId, kind: 'ink' }));
        expect(memo).toMatchObject({ kind: 'ink', text: null, media: { format: 'png', bytes: 68, durationSec: null } });
        const collision = await upload(form({ clientId }), bob);
        expect(collision.status).toBe(409);
        expect(errorResponse.parse(await collision.json()).error).toBe('MEMO_CLIENT_ID_CONFLICT');
        const changed = await server.app.request(`/api/student/memos/${memo.id}`, {
            method: 'PATCH', headers: { cookie: alice.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'must not change original' }),
        });
        expect(changed.status).toBe(409);
        expect(Buffer.from(await (await read(memo.id)).arrayBuffer())).toEqual(PNG);
        expect(files()).toHaveLength(1);
    });
    it('keeps deduplicated bytes while another memo references them and prevents deleted reuploads', async () => {
        const clientId = randomUUID();
        const first = await created(form({ clientId }));
        const second = await created(form(), bob);
        expect(files()).toHaveLength(1);
        await remove(first.id);
        expect((await read(first.id)).status).toBe(404);
        expect(Buffer.from(await (await read(second.id, bob)).arrayBuffer())).toEqual(PNG);
        const stale = await upload(form({ clientId }));
        expect(stale.status).toBe(409);
        expect(errorResponse.parse(await stale.json()).error).toBe('MEMO_STALE_UPLOAD');
        await remove(second.id, bob);
        expect(files()).toEqual([]);
    });
    it('restores live media bytes but never resurrects bytes or metadata deleted after a signed backup', async () => {
        const clientId = randomUUID();
        const memo = await created(form({ clientId }));
        const backup = await snapshot();
        await restore(backup);
        expect(Buffer.from(await (await read(memo.id)).arrayBuffer())).toEqual(PNG);
        await remove(memo.id);
        expect(files()).toEqual([]);
        await restore(backup);
        expect((await read(memo.id)).status).toBe(404);
        expect(files()).toEqual([]);
        expect((await upload(form({ clientId }))).status).toBe(409);
    });
    it('erases subject media and shares, preserves another owner, and replays erasure after restore', async () => {
        const erased = await created(form());
        const survivor = await created(form({ kind: 'voice' }, wav()), bob);
        await share(erased.id);
        const backup = await snapshot();
        const binding = z.object({ actor_opaque_id: z.string() }).parse(server.handle.app.kernel.store.db.prepare('SELECT actor_opaque_id FROM principal_bindings WHERE principal_id=?').get(alice.id));
        const response = await server.app.request('/api/v3/authority/erasure', {
            method: 'POST', headers: { cookie: owner.cookie, 'x-portal': 'teacher', 'content-type': 'application/json' },
            body: JSON.stringify({ eraseOpId: `media_${randomUUID()}`, scope: { scope: 'subject', learnerOpaqueId: binding.actor_opaque_id } }),
        });
        expect(response.status).toBe(200);
        expect(files()).toHaveLength(1);
        expect((await read(erased.id)).status).toBe(401);
        expect((await readShared(erased.id)).status).toBe(404);
        await restore(backup);
        expect(files()).toHaveLength(1);
        expect((await read(erased.id)).status).toBe(401);
        expect((await readShared(erased.id)).status).toBe(404);
        expect(Buffer.from(await (await read(survivor.id, bob)).arrayBuffer())).toEqual(wav());
    });
});
