import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { captureEnvKey, createViCompat, expect } from './fixtures/expect-compat.mjs';
import { cloneBlankV3DataDir, openFastV3Server } from '../harness/in-process-v3-server.mjs';
const vi = createViCompat();
import { resolveActorFromCookies } from '@ownclass/plugins';
import { z } from 'zod';
import { kernelAssignmentAttemptSchema, wrongQuestionsDataSchema, studentRecordsDataSchema, attemptStartDataSchema } from '@tutor/contract';

const markdown = '---\nkind: practice\nunit: retry_source\ntitle: Frozen retry source\n---\n\n::::question{id=q_retry type=choice difficulty=1}\nOriginal frozen question\n- [x] 2\n- [ ] 3\n::::\n';
const shell = z.object({ data: z.unknown().optional(), value: z.unknown().optional() });
const createdStudent = z.object({ student: z.object({ id: z.string() }), linkToken: z.string() });
const importedUnit = z.object({ unitId: z.string() });
const assignments = z.object({ assignments: z.array(z.object({ id: z.string() })) });
const bootstrapSchema = z.object({
    spec: z.object({ specId: z.string(), version: z.string(), nodes: z.array(z.object({ nodeId: z.string() })) }),
    publicItems: z.array(z.object({ publicPayload: z.unknown() })),
});
function session(response) {
    const value = response.headers.get('set-cookie');
    if (!value)
        throw new Error('Missing session cookie');
    return value.split(';')[0] ?? '';
}
async function payload(response, schema) {
    const body = shell.parse(await response.json());
    return schema.parse(body.data ?? body.value);
}
describe('wrong practice uses frozen authorized Kernel sources', () => {
    let root;
    let server;
    let teacher;
    let student;
    let other;
    let sourceKey;
    let assignmentId;
    let sourceRunId;
    const call = async (auth, url, body, status = 200, method = body === undefined ? 'GET' : 'POST') => {
        const response = await server.app.request('http://localhost' + url, {
            method, headers: { cookie: auth, 'content-type': 'application/json', 'x-portal': auth.includes('student') ? 'student' : 'teacher' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        expect(response.status, await response.clone().text()).toBe(status);
        return response;
    };
    const listWrong = async () => (await payload(await call(student, '/api/student/wrong-questions'), wrongQuestionsDataSchema)).questions;
    const answer = async (runId, value) => {
        const boot = await payload(await call(student, `/api/kernel/runs/${runId}/bootstrap`), bootstrapSchema);
        const node = boot.spec.nodes[0];
        if (!node)
            throw new Error('Missing question');
        await call(student, `/api/kernel/runs/${runId}/commands`, {
            kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId: node.nodeId,
            attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
            entries: [{ slotId: 'response', payload: { kind: 'scalar', value } }],
        });
    };
    let restoreSecret = () => {};
    beforeEach(async () => {
        restoreSecret = captureEnvKey('OWNCLASS_SECRET_KEY');
        process.env.OWNCLASS_SECRET_KEY = 'synthetic-wrong-practice-secret-key';
        root = mkdtempSync(join(tmpdir(), 'ownclass-wrong-practice-'));
        cloneBlankV3DataDir(root, { dbFileName: 'db', writeSecretFile: false });
        server = openFastV3Server({ databasePath: join(root, 'db'), blobDir: join(root, 'blobs'), backupDir: join(root, 'backups') });
        teacher = session(await call('', '/api/public/teacher/setup', { loginName: 'retry_teacher', password: 'Synthetic-only-123!' }, 201));
        const addStudent = async (displayName) => {
            const created = await payload(await call(teacher, '/api/teacher/students', { displayName }, 201), createdStudent);
            const auth = session(await call('', '/api/auth/student-link-login', { loginToken: created.linkToken }));
            return { id: created.student.id, auth };
        };
        const learner = await addStudent('Retry learner');
        student = learner.auth;
        other = (await addStudent('Other learner')).auth;
        const unit = await payload(await call(teacher, '/api/teacher/import/commit', { markdown }), importedUnit);
        const publication = await payload(await call(teacher, '/api/teacher/assignments', {
            title: 'Wrong source', unitIds: [unit.unitId], studentIds: [learner.id],
        }, 201), assignments);
        const assignment = publication.assignments[0];
        if (!assignment)
            throw new Error('Missing assignment');
        assignmentId = assignment.id;
        const started = await payload(await call(student, `/api/student/assignments/${assignmentId}/attempt`, {}), kernelAssignmentAttemptSchema);
        sourceRunId = started.runId;
        await answer(sourceRunId, 'B');
        await call(student, `/api/student/assignments/${assignmentId}/submit`, { runId: sourceRunId });
        const wrong = await listWrong();
        const question = wrong[0];
        if (!question)
            throw new Error('Missing actual wrong verdict');
        sourceKey = question.questionId;
    });
    afterEach(() => {
        vi.restoreAllMocks();
        server?.close();
        if (root) rmSync(root, { recursive: true, force: true });
        restoreSecret();
    });
    it('creates a new frozen run, explicitly submits it, and keeps source history unified', async () => {
        await call(teacher, '/api/teacher/import/commit', { markdown: markdown.replace('Original frozen question', 'Changed live question') });
        const response = await call(student, '/api/student/wrong-practice', { questionIds: [sourceKey], operationId: randomUUID() }, 201);
        const responseCopy = response.clone();
        const practice = await payload(response, kernelAssignmentAttemptSchema);
        const summary = await payload(responseCopy, attemptStartDataSchema);
        expect(summary.sourceType).toBe('wrong');
        expect(practice.runId).not.toBe(sourceRunId);
        const context = await payload(await call(student, `/api/student/attempts/${summary.id}/context`), z.object({ runId: z.string(), sourceType: z.string(), submittedAt: z.string().nullable() }));
        expect(context).toMatchObject({ runId: practice.runId, sourceType: 'wrong', submittedAt: null });
        await call(other, `/api/student/attempts/${summary.id}/context`, undefined, 404);
        const boot = await payload(await call(student, `/api/kernel/runs/${practice.runId}/bootstrap`), bootstrapSchema);
        expect(JSON.stringify(boot.publicItems)).toContain('Original frozen question');
        expect(JSON.stringify(boot.publicItems)).not.toContain('Changed live question');
        await call(student, `/api/student/wrong-practice/${practice.runId}/submit`, {}, 409);
        await answer(practice.runId, 'A');
        const answered = await payload(await call(student, `/api/student/wrong-practice/${practice.runId}`), kernelAssignmentAttemptSchema);
        expect(answered.submittedAt).toBeNull();
        expect(answered.allowedActions.submit).toBe(true);
        const submitted = await payload(await call(student, `/api/student/wrong-practice/${practice.runId}/submit`, {}), kernelAssignmentAttemptSchema);
        expect(submitted.submittedAt).not.toBeNull();
        const records = await payload(await call(student, '/api/student/records'), studentRecordsDataSchema);
        expect(records.records.find(r => r.runId === practice.runId)?.sourceType).toBe('wrong');
        expect(await listWrong()).toEqual([]);
        const resolved = await payload(await call(student, '/api/student/wrong-questions?includeResolved=true'), wrongQuestionsDataSchema);
        expect(resolved.questions).toHaveLength(1);
        expect(resolved.questions[0]?.rounds).toHaveLength(2);
        expect(resolved.questions[0]?.resolved).toBe(true);
    });
    it('deduplicates ids, binds operation ids to a request, and blocks direct starts and foreign access', async () => {
        const operationId = randomUUID();
        const body = { questionIds: [sourceKey, sourceKey], operationId };
        const first = await payload(await call(student, '/api/student/wrong-practice', body, 201), kernelAssignmentAttemptSchema);
        const again = await payload(await call(student, '/api/student/wrong-practice', body, 201), kernelAssignmentAttemptSchema);
        expect(again.runId).toBe(first.runId);
        const boot = await payload(await call(student, `/api/kernel/runs/${first.runId}/bootstrap`), bootstrapSchema);
        expect(boot.spec.nodes).toHaveLength(1);
        await call(student, '/api/student/wrong-practice', { ...body, questionIds: ['unknown'] }, 409);
        await call(other, '/api/student/wrong-practice', { questionIds: [sourceKey] }, 400);
        await call(other, `/api/student/wrong-practice/${first.runId}`, undefined, 404);
        await call(student, '/api/kernel/runs', {
            operationId: randomUUID(), spec: { kind: 'registered', specId: boot.spec.specId, specVersion: boot.spec.version },
        }, 403);
        await call(other, '/api/kernel/runs', {
            operationId: randomUUID(), spec: { kind: 'registered', specId: boot.spec.specId, specVersion: boot.spec.version },
        }, 403);
    });
    it('offers MCP creation only with live-context consent and preserves idempotency and provenance', async () => {
        const connection = await payload(await call(student, '/api/student/ai/connections', { channel: 'mcp' }, 201), z.object({ connection: z.object({ id: z.string() }), credential: z.object({ token: z.string() }) }));
        const client = new Client({ name: 'in-process-wrong-practice', version: '1' });
        const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp/student'), {
            requestInit: { headers: { Authorization: `Bearer ${connection.credential.token}` } },
            fetch: async (url, init) => server.app.request(new Request(String(url), init)),
        });
        try {
            await client.connect(transport);
            expect((await client.listTools()).tools.some(tool => tool.name === 'create_wrong_practice')).toBe(true);
            const args = { questionIds: [sourceKey], operationId: randomUUID(), label: 'Repeat the selected error' };
            expect((await client.callTool({ name: 'create_wrong_practice', arguments: args })).isError).toBe(true);
            await call(student, `/api/student/ai/connections/${connection.connection.id}`, { channel: 'mcp', liveContextEnabled: true }, 200, 'PATCH');
            const result = await client.callTool({ name: 'create_wrong_practice', arguments: args });
            expect(result.isError).not.toBe(true);
            const created = kernelAssignmentAttemptSchema.parse(result.structuredContent);
            const summary = attemptStartDataSchema.parse(result.structuredContent);
            expect(summary.wrongScopeLabel).toBe(args.label);
            const replay = await client.callTool({ name: 'create_wrong_practice', arguments: args });
            expect(kernelAssignmentAttemptSchema.parse(replay.structuredContent).runId).toBe(created.runId);
            await call(student, '/api/student/wrong-practice', { questionIds: [sourceKey], operationId: args.operationId }, 409);
            expect((await client.callTool({ name: 'create_wrong_practice', arguments: { ...args, operationId: randomUUID(), questionIds: ['foreign'] } })).isError).toBe(true);
        }
        finally {
            await client.close();
        }
    });
    it('does not republish an erased source when erasure overlaps the last authorized source read', async () => {
        const actor = resolveActorFromCookies({
            cookieHeader: student, portal: 'student', nowIso: new Date().toISOString(),
            sessions: { findByToken: token => server.sessionStore.findByToken(token) },
        });
        if (!actor)
            throw new Error('Missing fixture student actor');
        const learnerOpaqueId = server.handle.app.kernel.engine.ensurePrincipalOpaqueId(actor.namespaceId, actor.principalId).actorOpaqueId;
        const engine = server.handle.app.kernel.engine;
        const original = engine.getAuthorizedRunBootstrap.bind(engine);
        let reads = 0;
        const spy = vi.spyOn(engine, 'getAuthorizedRunBootstrap').mockImplementation(async (...args) => {
            const result = await original(...args);
            if (args[0].principalId === actor.principalId && args[1] === sourceRunId && ++reads === 2) {
                await call(teacher, '/api/v3/authority/erasure', { eraseOpId: randomUUID(), scope: { scope: 'subject', learnerOpaqueId } });
            }
            return result;
        });
        try {
            await call(student, '/api/student/wrong-practice', { questionIds: [sourceKey], operationId: randomUUID() }, 409);
            expect(reads).toBe(2);
            expect(server.handle.app.kernel.store.db.prepare("SELECT COUNT(*) AS count FROM host_learning_attempts WHERE source_type='wrong'").get()).toEqual({ count: 0 });
        }
        finally {
            spy.mockRestore();
        }
    });
    it('discards a run started from a source erased during asynchronous Kernel start', async () => {
        const actor = resolveActorFromCookies({
            cookieHeader: student, portal: 'student', nowIso: new Date().toISOString(),
            sessions: { findByToken: token => server.sessionStore.findByToken(token) },
        });
        if (!actor)
            throw new Error('Missing fixture student actor');
        const kernel = server.handle.app.kernel;
        const learnerOpaqueId = kernel.engine.ensurePrincipalOpaqueId(actor.namespaceId, actor.principalId).actorOpaqueId;
        const original = kernel.startRun.bind(kernel);
        let erased = false;
        const spy = vi.spyOn(kernel, 'startRun').mockImplementation(async (input) => {
            if (input.hostAnchor?.containerType === 'wrong') {
                await call(teacher, '/api/v3/authority/erasure', { eraseOpId: randomUUID(), scope: { scope: 'subject', learnerOpaqueId } });
                erased = true;
            }
            return original(input);
        });
        try {
            await call(student, '/api/student/wrong-practice', { questionIds: [sourceKey], operationId: randomUUID() }, 409);
            expect(erased).toBe(true);
            expect(kernel.engine.exportPersistenceSnapshot().runs.filter(run => run.anchor.hostAnchor?.containerType === 'wrong')).toEqual([]);
            expect(kernel.store.db.prepare("SELECT COUNT(*) AS count FROM host_learning_attempts WHERE source_type='wrong'").get()).toEqual({ count: 0 });
        }
        finally {
            spy.mockRestore();
        }
    });
    it('rejects empty selections and a forged AI scope without creating a run', async () => {
        const before = server.handle.app.kernel.engine.exportPersistenceSnapshot().runs.length;
        await call(student, '/api/student/wrong-practice', { questionIds: [] }, 400);
        await call(student, '/api/student/wrong-practice', { questionIds: [sourceKey], scope: { kind: 'ai', label: 'forged' } }, 400);
        expect(server.handle.app.kernel.engine.exportPersistenceSnapshot().runs).toHaveLength(before);
    });
});
