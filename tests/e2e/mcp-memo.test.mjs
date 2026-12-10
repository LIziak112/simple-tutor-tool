import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { captureEnvKey, createSeededTemplateCache, createViCompat, expect } from './fixtures/expect-compat.mjs';
import { cloneBlankV3DataDir, openFastV3Server } from '../harness/in-process-v3-server.mjs';
const vi = createViCompat();
import { z } from 'zod';
import { memoSchema, memoListDataSchema, kernelAssignmentAttemptSchema, personalSessionDataSchema } from '@tutor/contract';

const PASSWORD = 'MemoFixture-only-123!';
const shell = z.object({ data: z.unknown().optional(), value: z.unknown().optional() });
const studentSchema = z.object({ student: z.object({ id: z.string() }), linkToken: z.string() });
const connectionSchema = z.object({ connection: z.object({ id: z.string() }), credential: z.object({ token: z.string() }) });
function cookie(response) {
    const header = response.headers.get('set-cookie');
    if (!header)
        throw new Error('Missing fixture cookie');
    return header.split(';')[0] ?? '';
}
async function payload(response, schema) {
    const body = shell.parse(await response.json());
    return schema.parse(body.data ?? body.value);
}
describe('MCP add_memo shared Host persistence', { timeout: 30_000 }, () => {
    let root;
    let server;
    let teacher;
    let teacherToken;
    let alice;
    let bob;
    let restoreSecret = () => {};
    const openAt = (dir) => openFastV3Server({ databasePath: join(dir, 'db'), blobDir: join(dir, 'blobs'), backupDir: join(dir, 'backups'), sharedDir: join(dir, 'shared') });
    const open = () => openAt(root);
    const getMcpMemoSeed = createSeededTemplateCache('ownclass-mcp-memo-seed-', async (seedDir) => {
        cloneBlankV3DataDir(seedDir, { dbFileName: 'db', writeSecretFile: false });
        root = seedDir;
        server = openAt(seedDir);
        const seedTeacher = cookie(await request('', '/api/public/teacher/setup', { loginName: 'memo_teacher', password: PASSWORD }, 201));
        const seedTeacherToken = (await payload(await request(seedTeacher, '/api/teacher/api-token', {}), z.object({ token: z.string() }))).token;
        const seedAlice = await addLearner(seedTeacher, 'Memo learner');
        const seedBob = await addLearner(seedTeacher, 'Other learner');
        const srv = server;
        server = undefined;
        return { server: srv, meta: { teacher: seedTeacher, teacherToken: seedTeacherToken, alice: seedAlice, bob: seedBob } };
    });
    const request = async (auth, url, body, status = 200, method = body === undefined ? 'GET' : 'POST') => {
        const response = await server.app.request('http://localhost' + url, {
            method, headers: { cookie: auth, 'content-type': 'application/json', 'x-portal': auth.includes('student') ? 'student' : 'teacher' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        expect(response.status, await response.clone().text()).toBe(status);
        return response;
    };
    const addLearner = async (owner, name) => {
        const created = await payload(await request(owner, '/api/teacher/students', { displayName: name }, 201), studentSchema);
        const auth = cookie(await request('', '/api/public/s/' + encodeURIComponent(created.linkToken)));
        const connection = await payload(await request(auth, '/api/student/ai/connections', { channel: 'mcp' }, 201), connectionSchema);
        return { id: created.student.id, linkToken: created.linkToken, cookie: auth, connection };
    };
    const withClient = async (token, run, endpoint = '/mcp/student') => {
        const client = new Client({ name: 'in-process-memo-fixture', version: '1' });
        const transport = new StreamableHTTPClientTransport(new URL('http://localhost' + endpoint), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
            fetch: async (url, init) => server.app.request(new Request(String(url), init)),
        });
        try {
            await client.connect(transport);
            return await run(client);
        }
        finally {
            await client.close();
        }
    };
    const invoke = (args, learner = alice, endpoint = '/mcp/student') => withClient(learner.connection.credential.token, client => client.callTool({ name: 'add_memo', arguments: args }), endpoint);
    const create = async (args, learner = alice, endpoint = '/mcp/student') => {
        const result = await invoke(args, learner, endpoint);
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        return memoSchema.parse(result.structuredContent);
    };
    const list = async (learner = alice) => (await payload(await request(learner.cookie, '/api/student/memos'), memoListDataSchema)).memos;
    const live = (learner = alice, enabled = true) => request(learner.cookie, `/api/student/ai/connections/${learner.connection.connection.id}`, { channel: 'mcp', liveContextEnabled: enabled }, 200, 'PATCH');
    beforeEach(async () => {
        restoreSecret = captureEnvKey('OWNCLASS_SECRET_KEY');
        process.env.OWNCLASS_SECRET_KEY = 'synthetic-mcp-memo-secret-key';
        const seed = await getMcpMemoSeed();
        root = mkdtempSync(join(tmpdir(), 'ownclass-mcp-memo-'));
        cpSync(seed.dir, root, { recursive: true });
        server = open();
        teacher = seed.meta.teacher; teacherToken = seed.meta.teacherToken; alice = { ...seed.meta.alice }; bob = { ...seed.meta.bob };
    });
    afterEach(() => {
        vi.restoreAllMocks();
        server?.close();
        if (root) rmSync(root, { recursive: true, force: true });
        restoreSecret();
    });
    const source = async () => {
        const markdown = '---\nkind: practice\nunit: memo_source\ntitle: Memo source\n---\n\n::::question{id=memo_q type=choice}\nAuthorized question\n- [x] 2\n- [ ] 3\n::::\n';
        const unit = await payload(await request(teacher, '/api/teacher/import/commit', { markdown }), z.object({ unitId: z.string() }));
        const publication = await payload(await request(teacher, '/api/teacher/assignments', { title: 'Memo question source', unitIds: [unit.unitId], studentIds: [alice.id] }, 201), z.object({ assignments: z.array(z.object({ id: z.string() })) }));
        const assignmentId = publication.assignments[0]?.id;
        if (!assignmentId)
            throw new Error('Missing fixture assignment');
        const attempt = await payload(await request(alice.cookie, `/api/student/assignments/${assignmentId}/attempt`, {}), kernelAssignmentAttemptSchema);
        return { assignmentId, runId: attempt.runId, anchor: { kind: 'question', attemptId: attempt.runId, questionId: 'memo_q' } };
    };
    const backup = async () => new Uint8Array(await (await request(teacher, '/api/teacher/backup/download')).arrayBuffer());
    const restore = async (bytes) => {
        const body = new FormData();
        body.append('zip', new Blob([new Uint8Array(bytes)]), 'fixture.zip');
        body.append('password', PASSWORD);
        const response = await server.app.request('/api/teacher/backup/restore', { method: 'POST', headers: { cookie: teacher, 'x-portal': 'teacher' }, body });
        expect(response.status, await response.clone().text()).toBe(200);
        teacher = cookie(await request('', '/api/public/teacher/login', { loginName: 'memo_teacher', password: PASSWORD }));
        for (const learner of [alice, bob]) {
            const login = await server.app.request('http://localhost/api/public/s/' + encodeURIComponent(learner.linkToken));
            if (login.status === 200) learner.cookie = cookie(login);
        }
    };
    it('creates pure text without live context, persists agent source, and never auto-shares', async () => {
        const first = await create({ text: '  Agent memo  ', tags: ['易错', '易错'], recordedAt: '2026-11-25T08:00:00+08:00' });
        const second = await create({ text: 'Agent memo' });
        expect(first).toMatchObject({ source: 'agent', device: 'agent', text: 'Agent memo', tags: ['易错'], parentMemoSeq: null, anchor: { kind: 'none' }, recordedAt: '2026-11-25T00:00:00.000Z' });
        expect(second.id).not.toBe(first.id);
        expect(second.seq).toBe((first.seq ?? 0) + 1);
        expect(await list()).toHaveLength(2);
        expect(await list(bob)).toEqual([]);
        expect(z.object({ count: z.number() }).parse(server.handle.app.kernel.store.db.prepare('SELECT COUNT(*) AS count FROM host_memo_shares').get()).count).toBe(0);
        server.close();
        server = open();
        expect((await list()).find(memo => memo.id === first.id)).toEqual(first);
    });
    it('keeps fixed-operation idempotency and rejects conflicting payloads and cross-owner keys', async () => {
        const args = { operationId: randomUUID(), text: 'Fixed original', tags: ['复习'] };
        const first = await create(args);
        expect(await create(args)).toEqual(first);
        for (const change of [{ text: 'Different' }, { tags: ['易错'] }, { recordedAt: '2026-11-26T00:00:00Z' }]) {
            const rejected = await invoke({ ...args, ...change });
            expect(rejected.isError).toBe(true);
            expect(JSON.stringify(rejected)).toContain('MEMO_OPERATION_CONFLICT');
        }
        expect((await invoke(args, bob)).isError).toBe(true);
        const httpId = randomUUID();
        const self = await payload(await request(alice.cookie, '/api/student/memos', { clientId: httpId, text: 'HTTP original' }, 201), memoSchema);
        expect(self.source).toBe('self');
        expect((await invoke({ operationId: httpId, text: 'HTTP original' })).isError).toBe(true);
        const httpReplay = await payload(await request(alice.cookie, '/api/student/memos', { clientId: httpId, text: 'Different HTTP retry' }), memoSchema);
        expect(httpReplay).toEqual(self);
        expect(await list()).toHaveLength(2);
    });
    it('requires a live parent owned by the current learner without requiring learning consent', async () => {
        const parent = await create({ text: 'Parent' }, bob);
        expect((await invoke({ text: 'Foreign parent', parentMemoSeq: parent.seq })).isError).toBe(true);
        const mine = await create({ text: 'My parent' });
        const child = await create({ text: 'Child', parentMemoSeq: mine.seq });
        expect(child.parentMemoSeq).toBe(mine.seq);
        await request(alice.cookie, `/api/student/memos/${mine.id}`, undefined, 200, 'DELETE');
        expect((await invoke({ text: 'Deleted parent', parentMemoSeq: mine.seq })).isError).toBe(true);
        expect((await list()).map(memo => memo.id)).toEqual([child.id]);
    });
    it('validates text and rejects invented identity, sharing, or confirmation fields', async () => {
        for (const args of [{ text: '' }, { text: 'x'.repeat(5001) }, { text: 'x', studentId: bob.id }, { text: 'x', source: 'self' }, { text: 'x', confirm: true }, { text: 'x', operationId: 'bad' }]) {
            expect((await invoke(args)).isError).toBe(true);
        }
        expect((await create({ text: 'x'.repeat(5000) })).text).toHaveLength(5000);
        expect(await list()).toHaveLength(1);
    });
    it('authorizes question anchors through current learning projections, including revocation', async () => {
        const origin = await source();
        const args = { operationId: randomUUID(), text: 'Question note', anchor: origin.anchor };
        expect((await invoke(args)).isError).toBe(true);
        await live();
        const memo = await create(args);
        expect(memo.anchor).toMatchObject(origin.anchor);
        if (memo.anchor.kind !== 'question')
            throw new Error('Wrong anchor');
        expect(memo.anchor.label).toContain('Memo question source');
        await live(bob);
        expect((await invoke({ ...args, operationId: randomUUID() }, bob)).isError).toBe(true);
        expect((await invoke({ ...args, operationId: randomUUID(), anchor: { ...origin.anchor, questionId: 'missing' } })).isError).toBe(true);
        await request(teacher, `/api/teacher/assignments/${origin.assignmentId}`, undefined, 200, 'DELETE');
        expect((await invoke(args)).isError).toBe(true);
        expect((await create({ text: 'Plain text after source revocation' })).source).toBe('agent');
    });
    it('checks lecture membership and visibility and refuses unknown section authority', async () => {
        const imported = await payload(await request(teacher, '/api/teacher/import/commit', { markdown: '---\nkind: lecture\n---\n\n# Authorized lecture\n\nNotes\n' }), z.object({ lectures: z.array(z.object({ id: z.string() })) }));
        const lectureId = imported.lectures[0]?.id;
        if (!lectureId)
            throw new Error('Missing lecture');
        const course = await payload(await request(teacher, '/api/teacher/courses', { name: 'Memo course' }, 201), z.object({ id: z.string() }));
        await request(teacher, `/api/teacher/courses/${course.id}/members`, { studentIds: [alice.id] });
        const added = await payload(await request(teacher, `/api/teacher/courses/${course.id}/items`, { items: [{ kind: 'lecture', refId: lectureId }], visible: true }, 201), z.object({ added: z.array(z.object({ id: z.string() })) }));
        const item = added.added[0];
        if (!item)
            throw new Error('Missing course item');
        const args = { text: 'Lecture note', anchor: { kind: 'lecture', lectureId } };
        expect((await invoke(args)).isError).toBe(true);
        await live();
        await live(bob);
        expect((await create(args)).anchor).toEqual({ kind: 'lecture', lectureId, sectionId: null, label: 'Authorized lecture' });
        expect((await invoke(args, bob)).isError).toBe(true);
        expect((await invoke({ ...args, anchor: { ...args.anchor, sectionId: 'unverified-section' } })).isError).toBe(true);
        await request(teacher, `/api/teacher/courses/${course.id}/catalog`, { action: 'setVisibility', ids: [item.id], visible: false });
        expect((await invoke(args)).isError).toBe(true);
    });
    it('does not treat user-supplied context as permission to a foreign learning source', async () => {
        const context = { schemaVersion: 1, content: { courseId: null, unitId: null, lectureId: randomUUID(), sectionId: null, questionId: null, titles: { course: null, unit: null, lecture: null } }, session: null, view: null, deviceId: null };
        expect((await invoke({ text: 'Unconsented reference', context })).isError).toBe(true);
        await live();
        expect((await invoke({ text: 'Unknown source', context })).isError).toBe(true);
        expect(await list()).toEqual([]);
    });
    it('binds personal MCP to its learner rather than the owner or a second student', async () => {
        const inviteCode = randomUUID();
        await request(teacher, '/api/admin/settings', { personalInviteCode: inviteCode }, 200, 'PATCH');
        const registration = await request('', '/api/public/personal/register', { loginName: 'memo_personal', password: PASSWORD, inviteCode }, 201);
        const pair = await payload(registration, personalSessionDataSchema);
        const auth = registration.headers.getSetCookie().find(value => value.startsWith('tutor_student_session='))?.split(';')[0];
        if (!auth)
            throw new Error('Missing personal learner session');
        const connection = await payload(await request(auth, '/api/student/ai/connections', { channel: 'mcp' }, 201), connectionSchema);
        const personal = { id: pair.student.id, cookie: auth, connection };
        const memo = await create({ text: 'Personal memo' }, personal, '/mcp/personal');
        expect((await list(personal)).some(entry => entry.id === memo.id && entry.source === 'agent')).toBe(true);
        expect(await list(alice)).toEqual([]);
        await expect(withClient(bob.connection.credential.token, client => client.listTools(), '/mcp/personal')).rejects.toThrow();
        await expect(withClient(connection.credential.token, client => client.listTools(), '/mcp/student')).rejects.toThrow();
        const memoOwner = z.object({ owner_principal_id: z.string() }).parse(server.handle.app.kernel.store.db.prepare('SELECT owner_principal_id FROM host_memos WHERE memo_id=?').get(memo.id));
        expect(memoOwner.owner_principal_id).toBe(personal.id);
        expect(memoOwner.owner_principal_id).not.toBe(pair.teacher.id);
    });
    it('never resurrects a deleted operation across signed restore and restart', async () => {
        const args = { text: 'Delete once', operationId: randomUUID() };
        const memo = await create(args);
        const bytes = await backup();
        await restore(bytes);
        expect(await create(args)).toEqual(memo);
        await request(alice.cookie, `/api/student/memos/${memo.id}`, undefined, 200, 'DELETE');
        await restore(bytes);
        expect(await list()).toEqual([]);
        expect(JSON.stringify(await invoke(args))).toContain('MEMO_STALE_UPLOAD');
        server.close();
        server = open();
        expect(JSON.stringify(await invoke(args))).toContain('MEMO_STALE_UPLOAD');
        expect((await create({ text: 'Next generation' })).seq).toBeGreaterThan(memo.seq ?? 0);
    });
    it('replays subject erasure for agent memos and operation tombstones after signed restore', async () => {
        const args = { text: 'Erase once', operationId: randomUUID() };
        await create(args);
        const survivor = await create({ text: 'Other owner' }, bob);
        const bytes = await backup();
        const binding = z.object({ namespace_id: z.string(), actor_opaque_id: z.string() })
            .parse(server.handle.app.kernel.store.db.prepare('SELECT namespace_id, actor_opaque_id FROM principal_bindings WHERE principal_id=?').get(alice.id));
        await request(teacher, '/api/v3/authority/erasure', { eraseOpId: `memo_${randomUUID()}`, scope: { scope: 'subject', learnerOpaqueId: binding.actor_opaque_id } });
        await restore(bytes);
        await request(alice.cookie, '/api/student/memos', undefined, 401);
        await expect(invoke(args)).rejects.toThrow();
        expect((await list(bob)).map(memo => memo.id)).toEqual([survivor.id]);
        const now = new Date().toISOString();
        server.handle.app.kernel.store.db.prepare(`INSERT INTO host_students
      (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(alice.id, binding.namespace_id, 'Returning learner', randomUUID(), '2099-01-01T00:00:00.000Z', now);
        const session = server.sessionStore.createSession({ subjectType: 'student', subjectId: alice.id, namespaceId: binding.namespace_id, nowIso: now });
        const auth = `tutor_student_session=${session.token}`;
        const connection = await payload(await request(auth, '/api/student/ai/connections', { channel: 'mcp' }, 201), connectionSchema);
        const reenrolled = { id: alice.id, cookie: auth, connection };
        expect(await list(reenrolled)).toEqual([]);
        expect(JSON.stringify(await invoke(args, reenrolled))).toContain('MEMO_STALE_UPLOAD');
    });
    for (const boundary of ['erasure', 'incarnation']) {
        it(`rejects an authorized snapshot across an async ${boundary} boundary`, async () => {
        const origin = await source();
        await live();
        await create({ text: 'Bind learner for erasure' });
        const binding = z.object({ actor_opaque_id: z.string() }).parse(server.handle.app.kernel.store.db.prepare('SELECT actor_opaque_id FROM principal_bindings WHERE principal_id=?').get(alice.id));
        const engine = server.handle.app.kernel.engine;
        const original = engine.getAuthorizedRunBootstrap.bind(engine);
        let erased = false;
        let boundaryError;
        const spy = vi.spyOn(engine, 'getAuthorizedRunBootstrap').mockImplementation(async (actor, runId) => {
            const result = await original(actor, runId);
            if (!erased && runId === origin.runId && actor.principalId === alice.id) {
                erased = true;
                try {
                    if (boundary === 'erasure')
                        await request(teacher, '/api/v3/authority/erasure', { eraseOpId: `fence_${randomUUID()}`, scope: { scope: 'subject', learnerOpaqueId: binding.actor_opaque_id } });
                    else
                        server.authorityStore.issueNextIncarnation(`fixture_${randomUUID()}`, Date.now());
                }
                catch (error) {
                    boundaryError = error;
                    throw error;
                }
            }
            return result;
        });
        try {
            const denied = await invoke({ text: 'Must not enter a new erasure generation', anchor: origin.anchor });
            expect(boundaryError).toBeUndefined();
            expect(denied.isError).toBe(true);
            expect(erased).toBe(true);
            if (boundary === 'erasure') {
                expect(JSON.stringify(denied)).toContain('MEMO_SOURCE_NOT_FOUND');
                await request(alice.cookie, '/api/student/memos', undefined, 401);
                expect(server.handle.app.kernel.store.db.prepare('SELECT 1 FROM host_memos WHERE owner_principal_id = ?').get(alice.id)).toBeUndefined();
            }
            else {
                expect(JSON.stringify(denied)).toContain('MEMO_CONTEXT_CHANGED');
                expect((await list()).map(memo => memo.text)).toEqual(['Bind learner for erasure']);
            }
        }
        finally {
            spy.mockRestore();
        }
    });
    }
    it('isolates namespaces and rejects revoked or anonymous MCP credentials', async () => {
        const foreignTeacher = cookie(await request('', '/api/public/teacher/register', { loginName: 'memo_foreign', password: PASSWORD }, 201));
        const foreign = await addLearner(foreignTeacher, 'Foreign learner');
        const args = { text: 'Private original', operationId: randomUUID() };
        const memo = await create(args);
        expect((await invoke(args, foreign)).isError).toBe(true);
        expect((await invoke({ text: 'Foreign parent', parentMemoSeq: memo.seq }, foreign)).isError).toBe(true);
        expect(await list(foreign)).toEqual([]);
        await expect(withClient('', client => client.listTools())).rejects.toThrow();
        await request(alice.cookie, `/api/student/ai/connections/${alice.connection.connection.id}`, undefined, 200, 'DELETE');
        await expect(invoke({ text: 'Revoked token' })).rejects.toThrow();
        expect((await list()).map(entry => entry.id)).toEqual([memo.id]);
    });
    it('preserves valid authorized question context and rejects inconsistent references', async () => {
        const origin = await source();
        await live();
        const record = await payload(await request(alice.cookie, `/api/student/attempts/${origin.runId}/context`), z.object({ attemptId: z.string() }));
        const boot = await payload(await request(alice.cookie, `/api/kernel/runs/${origin.runId}/bootstrap`), z.object({ spec: z.object({ nodes: z.array(z.object({ nodeId: z.string(), slots: z.array(z.object({ itemRef: z.object({ itemId: z.string(), version: z.string() }).optional() })) })) }) }));
        const node = boot.spec.nodes[0];
        const ref = node?.slots.find(slot => slot.itemRef)?.itemRef;
        if (!node || !ref)
            throw new Error('Missing public fixture question');
        const context = { schemaVersion: 1, content: { courseId: null, unitId: null, lectureId: null, sectionId: null, questionId: 'memo_q', titles: { course: null, unit: 'Original source label', lecture: null } },
            session: { attemptId: record.attemptId, questionRevisionId: `${origin.runId}:${node.nodeId}:${ref.itemId}@${ref.version}`, questionNo: 1, questionCount: 1, settlementSeq: null }, view: null, deviceId: null };
        expect((await create({ text: 'Valid source snapshot', anchor: origin.anchor, context })).context).toEqual(context);
        for (const bad of [{ ...context, content: { ...context.content, questionId: 'foreign' } }, { ...context, session: { ...context.session, questionRevisionId: 'foreign-revision' } }, { ...context, content: { ...context.content, courseId: randomUUID() } }]) {
            expect((await invoke({ text: 'Unproven context', context: bad })).isError).toBe(true);
        }
        expect(await list()).toHaveLength(1);
    });
    it('bounds context metadata without truncating accepted snapshots', async () => {
        const context = { schemaVersion: 1, content: { courseId: null, unitId: null, lectureId: null, sectionId: null, questionId: null, titles: { course: null, unit: '界'.repeat(10_000), lecture: null } }, session: null, view: null, deviceId: null };
        expect((await create({ text: 'Snapshot metadata', context })).context).toEqual(context);
        const huge = { ...context, content: { ...context.content, titles: { ...context.content.titles, unit: '界'.repeat(30_000) } } };
        const denied = await invoke({ text: 'Too large', context: huge });
        expect(denied.isError).toBe(true);
        expect(JSON.stringify(denied)).toContain('MEMO_METADATA_TOO_LARGE');
        expect(await list()).toHaveLength(1);
    });
    it('advertises add_memo only on the authenticated learner endpoint', async () => {
        await withClient(alice.connection.credential.token, async (client) => {
            const tool = (await client.listTools()).tools.find(entry => entry.name === 'add_memo');
            expect(tool).toBeDefined();
            expect(tool?.inputSchema.required).toEqual(['text']);
            expect(tool?.inputSchema.properties).not.toHaveProperty('confirm');
        });
        await withClient(teacherToken, async (client) => {
            expect((await client.listTools()).tools.some(entry => entry.name === 'add_memo')).toBe(false);
        }, '/mcp');
    });
});
