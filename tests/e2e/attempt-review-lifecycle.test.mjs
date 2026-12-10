import test from 'node:test';
import { captureEnvKey } from './fixtures/expect-compat.mjs';
import { cloneBlankV3DataDir, openFastV3Server } from '../harness/in-process-v3-server.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { resolveActorFromCookies } from '@ownclass/plugins';
function assertDefined(value, message) {
    assert.ok(value !== undefined, message);
    return value;
}
function cookieOf(response) {
    const cookie = response.headers.get('set-cookie');
    assert.ok(cookie);
    return assertDefined(cookie.split(';')[0], 'Login response must contain a session cookie');
}
import { aiAttemptReviewPreviewDataSchema, aiAttemptReviewCreateDataSchema, aiAttemptReviewListDataSchema, aiAttemptReviewDetailDataSchema, aiAttemptReviewTaskPublicSchema, aiAttemptReviewMcpClaimViewSchema, } from '@tutor/contract';

// Real Host/Kernel/Cognitive stores; no listener, model, browser or external I/O.
async function fixture(t, { afterDue = false } = {}) {
    const restoreSecret = captureEnvKey('OWNCLASS_SECRET_KEY');
    process.env.OWNCLASS_SECRET_KEY = 'synthetic-attempt-review-secret-key';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attempt-review-'));
    cloneBlankV3DataDir(dir, { dbFileName: 'db', writeSecretFile: false });
    let now = '2026-11-27T12:00:00.000Z';
    const options = { databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups'), clock: { nowIso: () => now, monotonicMs: () => Date.parse(now) } };
    let server = openFastV3Server(options);
    t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); restoreSecret(); });
    const raw = (cookie, url, data, method) => server.app.request('http://localhost' + url, { method: method ?? (data === undefined ? 'GET' : 'POST'), headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-portal': cookie.includes('student') ? 'student' : 'teacher' }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    async function req(cookie, url, data, status = 200, method) {
        const res = await raw(cookie, url, data, method);
        const text = await res.text();
        assert.equal(res.status, status, url + ': ' + text);
        const body = JSON.parse(text);
        return body.data ?? body.value;
    }
    const registered = await raw('', '/api/public/teacher/setup', { loginName: 'review_teacher', password: 'Synthetic-only-123!' });
    assert.equal(registered.status, 201);
    let teacherCookie = cookieOf(registered);
    async function createStudent(displayName) {
        const student = await req(teacherCookie, '/api/teacher/students', { displayName }, 201);
        const login = await raw('', '/api/public/s/' + encodeURIComponent(student.linkToken));
        const cookie = cookieOf(login);
        const connection = await req(cookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
        return { id: student.student.id, linkToken: student.linkToken, cookie, token: connection.credential.token, connectionId: connection.connection.id };
    }
    const students = [await createStudent('Review owner'), await createStudent('Other owner')];
    const unit = await req(teacherCookie, '/api/teacher/import/commit', { markdown: '---\nkind: practice\nunit: whole_review\n---\n\n::::question{id=q1 type=choice difficulty=2 knowledge="algebra"}\nWhich value is two?\n- [x] Two\n- [ ] Three\n::::\n\n::::question{id=q2 type=choice difficulty=1}\nWhich value is one?\n- [x] One\n- [ ] Four\n::::\n' });
    const assignment = (await req(teacherCookie, '/api/teacher/assignments', { operationId: randomUUID(), unitIds: [unit.unitId], studentIds: [students[0].id], unitGrouping: 'merged', allowPerQuestionFeedback: false, allowRedo: false, ...(afterDue ? { answerRelease: 'after_due', dueAt: '2026-11-27T13:00:00.000Z' } : {}) }, 201)).assignments[0];
    const { runId, attemptId: openedAttemptId } = await req(students[0].cookie, `/api/student/assignments/${assignment.id}/attempt`, {});
    const boot = z.object({ spec: z.object({ nodes: z.array(z.object({ nodeId: z.string(), slots: z.array(z.object({ slotId: z.string() })).min(1) })) }) }).parse(await req(students[0].cookie, `/api/kernel/runs/${runId}/bootstrap`));
    const { attemptId } = (await req(students[0].cookie, '/api/student/records')).records[0];
    assert.equal(openedAttemptId, attemptId, 'assignment open attemptId must align with runIdToUuid');
    const http = (url, data, status = 200) => req(students[0].cookie, '/api/student/ai/attempt-reviews' + url, data, status);
    async function finish() {
        for (const [index, node] of boot.spec.nodes.entries()) {
            const slot = assertDefined(node.slots[0], 'Fixture question must have a submission slot');
            await req(students[0].cookie, `/api/kernel/runs/${runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId: node.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: slot.slotId, payload: { kind: 'scalar', value: index === 0 ? 'B' : 'A' } }] });
        }
        const submitted = await req(students[0].cookie, `/api/student/assignments/${assignment.id}/submit`, { runId });
        assert.equal(submitted.attemptId, attemptId, 'assignment submit attemptId must align with runIdToUuid');
        const detail = await req(teacherCookie, `/api/teacher/assignments/${assignment.id}`);
        assert.equal(detail.roster[0]?.attemptId, attemptId, 'teacher assignment roster attemptId must align with runIdToUuid');
    }
    async function rpc(name, args, student = students[0], status = 200) {
        const res = await server.app.request('http://localhost/mcp/student', { method: 'POST', headers: { Authorization: `Bearer ${student.token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }) });
        const text = await res.text();
        assert.equal(res.status, status, text);
        const event = text.split('\n').find(line => line.startsWith('data: '));
        if (res.headers.get('content-type')?.includes('text/event-stream')) {
            assert.ok(event);
            return JSON.parse(event.slice(6));
        }
        return JSON.parse(text);
    }
    async function call(name, args, student) {
        const response = await rpc(name, args, student);
        assert.equal(response.error, undefined, JSON.stringify(response));
        assert.notEqual(response.result.isError, true, JSON.stringify(response));
        return response.result.structuredContent ?? JSON.parse(response.result.content[0].text);
    }
    async function create(mutationId = randomUUID()) {
        const preview = aiAttemptReviewPreviewDataSchema.parse(await http(`/preview?attemptId=${attemptId}`));
        const input = { attemptId, mutationId, expectedPreviewVersion: preview.opaquePreviewVersion, purpose: 'Explain mistakes without changing grades.', channel: 'mcp' };
        return { input, ...aiAttemptReviewCreateDataSchema.parse(await http('', input, 201)) };
    }
    return { raw, req, http, call, rpc, create, finish, attemptId, runId, students, get teacherCookie() { return teacherCookie; }, boot,
        async backup() {
            const response = await raw(teacherCookie, '/api/teacher/backup/download');
            assert.equal(response.status, 200, await response.clone().text());
            return response.arrayBuffer();
        },
        async restore(bytes) {
            const form = new FormData();
            form.set('password', 'Synthetic-only-123!');
            form.set('zip', new File([bytes], 'synthetic-review-backup.zip', { type: 'application/zip' }));
            const response = await server.app.request('http://localhost/api/teacher/backup/restore', { method: 'POST', headers: { Cookie: teacherCookie, 'x-portal': 'teacher' }, body: form });
            assert.equal(response.status, 200, await response.text());
            const tLogin = await raw('', '/api/public/teacher/login', { loginName: 'review_teacher', password: 'Synthetic-only-123!' });
            assert.equal(tLogin.status, 200);
            teacherCookie = cookieOf(tLogin);
            for (const s of students) {
                const sLogin = await raw('', '/api/public/s/' + encodeURIComponent(s.linkToken));
                if (sLogin.status === 200) s.cookie = cookieOf(sLogin);
            }
        },
        server: () => server, advance: (ms) => { now = new Date(Date.parse(now) + ms).toISOString(); },
        restart: () => { server.close(); server = openFastV3Server(options); }, };
}
const report = { schemaVersion: 1, overview: 'One correct and one incorrect according to platform feedback.', knowledgeFindings: [{ statement: 'Revisit the first question.', evidenceQuestionNos: [1], basis: 'ai_hypothesis', confidence: 'low' }], errorPatterns: [], performanceNotes: [], trainingPlan: [{ knowledgePoint: 'algebra', relatedQuestionNos: [1], action: 'Compare the choices.', priority: 'high', caveat: null }], limitations: ['Timing and handwriting process are unavailable.'] };
const submission = (claim, value = report) => ({ taskId: claim.taskId, leaseToken: claim.lease.leaseToken, generation: claim.generation, snapshotVersion: claim.snapshotVersion, report: value });
test('whole-attempt preview refuses drafts and unpublished results instead of returning empty success', async (t) => {
    const f = await fixture(t, { afterDue: true });
    await f.http(`/preview?attemptId=${f.attemptId}`, undefined, 409);
    await f.finish();
    await f.http(`/preview?attemptId=${f.attemptId}`, undefined, 409);
    f.advance(61 * 60_000);
    const preview = aiAttemptReviewPreviewDataSchema.parse(await f.http(`/preview?attemptId=${f.attemptId}`));
    assert.equal(preview.questionCount, 2);
    assert.equal(preview.counts.correctCount, 1);
    assert.equal(preview.counts.incorrectCount, 1);
    assert.equal(preview.counts.accuracyAmongGraded, 0.5);
});
test('HTTP creation, MCP frozen claim/report and cookie read/open/archive share one durable lifecycle', async (t) => {
    const f = await fixture(t);
    await f.finish();
    const created = await f.create();
    assert.equal(created.created, true);
    const replay = aiAttemptReviewCreateDataSchema.parse(await f.http('', created.input));
    assert.equal(replay.created, false);
    assert.equal(replay.task.id, created.task.id);
    await f.http('', { ...created.input, purpose: 'Changed purpose' }, 409);
    const claim = aiAttemptReviewMcpClaimViewSchema.parse(await f.call('claim_attempt_review', { taskId: created.task.id }));
    assert.equal(claim.snapshot.questions.length, 2);
    const firstQuestion = assertDefined(claim.snapshot.questions[0], 'Frozen review snapshot must include the first question');
    assert.equal(firstQuestion.studentAnswerText, 'B');
    assert.deepEqual(firstQuestion.options, [{ text: 'Two' }, { text: 'Three' }]);
    assert.notEqual(firstQuestion.referenceAnswerMd, null);
    assert.equal(firstQuestion.gradingState, 'incorrect');
    const summaryBefore = (await f.req(f.students[0].cookie, `/api/kernel/runs/${f.runId}/bootstrap`)).initialView.summary;
    const submitted = await f.call('submit_attempt_review_result', submission(claim));
    assert.deepEqual(submitted, { submitted: true, taskId: created.task.id, duplicate: false });
    assert.equal((await f.call('submit_attempt_review_result', submission(claim))).duplicate, true);
    let detail = aiAttemptReviewDetailDataSchema.parse(await f.http(`/${created.task.id}`));
    assert.deepEqual(detail.result, report);
    assert.deepEqual(detail.questionIds, f.boot.spec.nodes.map(node => node.nodeId));
    assert.equal(detail.task.openedAt, null);
    const opened = aiAttemptReviewTaskPublicSchema.parse(await f.http(`/${created.task.id}/actions`, { action: 'open' }));
    assert.notEqual(opened.openedAt, null);
    assert.equal(opened.updatedAt, detail.task.updatedAt);
    await f.http(`/${created.task.id}/actions`, { action: 'archive' });
    assert.equal(aiAttemptReviewListDataSchema.parse(await f.http('?archived=exclude')).tasks.length, 0);
    const archivedTask = assertDefined(aiAttemptReviewListDataSchema.parse(await f.http('?archived=only')).tasks[0], 'Archived task must remain listed');
    assert.equal(archivedTask.id, created.task.id);
    const cookieText = JSON.stringify(detail);
    for (const key of ['referenceAnswerMd', 'solutionMd', 'leaseToken', 'tokenHash', 'contextSnapshot', 'promptMd'])
        assert.equal(cookieText.includes(key), false, key);
    assert.deepEqual((await f.req(f.students[0].cookie, `/api/kernel/runs/${f.runId}/bootstrap`)).initialView.summary, summaryBefore);
    f.restart();
    detail = aiAttemptReviewDetailDataSchema.parse(await f.http(`/${created.task.id}`));
    assert.deepEqual(detail.result, report);
    assert.notEqual(detail.task.archivedAt, null);
});
test('owner isolation, stale preview and report evidence are enforced before writes', async (t) => {
    const f = await fixture(t);
    await f.finish();
    const created = await f.create();
    await f.req(f.students[1].cookie, `/api/student/ai/attempt-reviews/${created.task.id}`, undefined, 404);
    await f.req(f.students[1].cookie, `/api/student/ai/attempt-reviews/preview?attemptId=${f.attemptId}`, undefined, 404);
    assert.deepEqual((await f.req(f.students[1].cookie, '/api/student/ai/attempt-reviews')).tasks, []);
    await f.http('', { ...created.input, mutationId: randomUUID(), expectedPreviewVersion: 'forged' }, 409);
    assert.equal((await f.rpc('claim_attempt_review', { taskId: created.task.id }, f.students[1])).result.isError, true);
    const claim = await f.call('claim_attempt_review', { taskId: created.task.id });
    for (const bad of [
        { ...report, private: 'not allowed' },
        { ...report, knowledgeFindings: [{ ...report.knowledgeFindings[0], evidenceQuestionNos: [3] }] },
        { ...report, trainingPlan: [{ ...report.trainingPlan[0], relatedQuestionNos: [999] }] },
        { ...report, overview: 'x'.repeat(100_000) },
    ])
        assert.equal((await f.rpc('submit_attempt_review_result', submission(claim, bad))).result.isError, true);
    assert.equal((await f.http(`/${created.task.id}`)).result, null);
    assert.equal((await f.rpc('submit_attempt_review_result', { ...submission(claim), generation: claim.generation + 1 })).result.isError, true);
    assert.equal((await f.rpc('submit_attempt_review_result', { ...submission(claim), snapshotVersion: 'forged' })).result.isError, true);
    await f.call('submit_attempt_review_result', submission(claim));
});
test('finite leases, cancellation and restore incarnation prevent stale result resurrection', async (t) => {
    const f = await fixture(t);
    await f.finish();
    const created = await f.create();
    const first = await f.call('claim_attempt_review', { taskId: created.task.id });
    assert.equal((await f.rpc('claim_attempt_review', { taskId: created.task.id })).result.isError, true);
    f.advance(61 * 60_000);
    assert.equal((await f.rpc('submit_attempt_review_result', submission(first))).result.isError, true);
    const second = await f.call('claim_attempt_review', { taskId: created.task.id });
    assert.equal(second.generation, first.generation + 1);
    f.server().authorityStore.issueNextIncarnation('synthetic-restore-fence', Date.now());
    assert.equal((await f.http(`/${created.task.id}`)).task.status, 'paused');
    assert.equal((await f.rpc('submit_attempt_review_result', submission(second))).result.isError, true);
    await f.http(`/${created.task.id}/actions`, { action: 'retry' });
    const third = await f.call('claim_attempt_review', { taskId: created.task.id });
    const cancelled = await f.http(`/${created.task.id}/actions`, { action: 'cancel' });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal((await f.rpc('submit_attempt_review_result', submission(third))).result.isError, true);
    assert.equal((await f.http(`/${created.task.id}`)).result, null);
});
test('subject erasure purges frozen reports and their leases across restart', async (t) => {
    const f = await fixture(t);
    await f.finish();
    const created = await f.create();
    const claim = await f.call('claim_attempt_review', { taskId: created.task.id });
    const actor = resolveActorFromCookies({ cookieHeader: f.students[0].cookie, portal: 'student', nowIso: '2026-11-27T12:00:00.000Z', sessions: { findByToken: token => f.server().sessionStore.findByToken(token) } });
    assert.ok(actor);
    const learnerOpaqueId = f.server().handle.app.kernel.engine.ensurePrincipalOpaqueId(actor.namespaceId, actor.principalId).actorOpaqueId;
    const eraseOpId = randomUUID();
    f.server().authorityStore.acceptErasure({ eraseOpId, namespaceId: actor.namespaceId, scope: { scope: 'subject', learnerOpaqueId, erasedThroughSeq: f.server().authorityStore.getLatestErasureSeq() + 1 }, baselineParticipants: ['cognitive.db:authoritative'], nowMs: Date.now() });
    const erasure = f.server().authorityStore.listAllErasures().find(row => row.eraseOpId === eraseOpId);
    assert.ok(erasure);
    f.server().cognitiveStore.forceApplyErasure(erasure);
    assert.equal((await f.http('')).tasks.length, 0);
    await f.http(`/${created.task.id}`, undefined, 404);
    assert.equal((await f.rpc('submit_attempt_review_result', submission(claim))).result.isError, true);
    f.restart();
    await f.http(`/${created.task.id}`, undefined, 401);
    await f.rpc('submit_attempt_review_result', submission(claim), f.students[0], 401);
    assert.deepEqual(f.server().cognitiveStore.listChatTranscriptRecords(actor.namespaceId, learnerOpaqueId, 'attempt_review_'), []);
});
test('real ZIP restore pauses in-flight review leases and replays later erasure without resurrecting snapshots', async (t) => {
    const f = await fixture(t);
    await f.finish();
    const created = await f.create();
    const before = aiAttemptReviewMcpClaimViewSchema.parse(await f.call('claim_attempt_review', { taskId: created.task.id }));
    const bytes = await f.backup();
    await f.call('submit_attempt_review_result', submission(before));
    await f.restore(bytes);
    assert.equal((await f.http(`/${created.task.id}`)).task.status, 'paused');
    assert.equal((await f.rpc('submit_attempt_review_result', submission(before))).result.isError, true);
    await f.http(`/${created.task.id}/actions`, { action: 'retry' });
    const after = aiAttemptReviewMcpClaimViewSchema.parse(await f.call('claim_attempt_review', { taskId: created.task.id }));
    assert.equal(after.generation, before.generation + 1);
    assert.equal(after.snapshotVersion, before.snapshotVersion);
    const actor = resolveActorFromCookies({ cookieHeader: f.students[0].cookie, portal: 'student', nowIso: '2026-11-27T12:00:00.000Z', sessions: { findByToken: token => f.server().sessionStore.findByToken(token) } });
    assert.ok(actor);
    const learnerOpaqueId = f.server().handle.app.kernel.engine.ensurePrincipalOpaqueId(actor.namespaceId, actor.principalId).actorOpaqueId;
    await f.req(f.teacherCookie, '/api/v3/authority/erasure', { eraseOpId: randomUUID(), scope: { scope: 'subject', learnerOpaqueId } });
    await f.restore(bytes);
    await f.http(`/${created.task.id}`, undefined, 401);
    await f.rpc('submit_attempt_review_result', submission(after), f.students[0], 401);
    await f.http('', undefined, 401);
    assert.deepEqual(f.server().cognitiveStore.listChatTranscriptRecords(actor.namespaceId, learnerOpaqueId, 'attempt_review_'), []);
});
test('parallel idempotent creates and claims are serialized, and list cursors cannot duplicate rows', async (t) => {
    const f = await fixture(t);
    await f.finish();
    const preview = aiAttemptReviewPreviewDataSchema.parse(await f.http(`/preview?attemptId=${f.attemptId}`));
    const input = { attemptId: f.attemptId, mutationId: randomUUID(), expectedPreviewVersion: preview.opaquePreviewVersion, purpose: 'First', channel: 'mcp' };
    const responses = await Promise.all([0, 1].map(() => f.raw(f.students[0].cookie, '/api/student/ai/attempt-reviews', input)));
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 201]);
    const bodies = await Promise.all(responses.map(async (response) => z.object({ data: aiAttemptReviewCreateDataSchema }).parse(await response.json()).data));
    const firstBody = assertDefined(bodies[0], 'First parallel create must return its task');
    const secondBody = assertDefined(bodies[1], 'Second parallel create must return its task');
    assert.equal(firstBody.task.id, secondBody.task.id);
    const claims = await Promise.all([0, 1].map(() => f.rpc('claim_attempt_review', { taskId: firstBody.task.id })));
    assert.equal(claims.filter(result => result.result?.isError !== true).length, 1);
    await f.http('', { ...input, mutationId: randomUUID(), purpose: 'Second' }, 201);
    const first = aiAttemptReviewListDataSchema.parse(await f.http('?limit=1'));
    assert.ok(first.nextCursor);
    const second = aiAttemptReviewListDataSchema.parse(await f.http(`?limit=1&cursor=${first.nextCursor}`));
    const firstTask = assertDefined(first.tasks[0], 'First page must contain a review task');
    const secondTask = assertDefined(second.tasks[0], 'Second page must contain a review task');
    assert.notEqual(firstTask.id, secondTask.id);
    assert.equal(second.nextCursor, null);
    assert.equal(first.origins?.[firstTask.id]?.sourceType, 'assignment');
    for (const query of ['?limit=0', '?cursor=abc', `?attemptId=${f.attemptId}&attemptId=${f.attemptId}`, '?unexpected=true'])
        await f.http(query, undefined, 400);
});
test('teacher final verdict precedence changes preview version and fences stale claims and reports', async (t) => {
    const f = await fixture(t);
    await f.finish();
    const created = await f.create();
    const claim = aiAttemptReviewMcpClaimViewSchema.parse(await f.call('claim_attempt_review', { taskId: created.task.id }));
    const bootstrap = await f.req(f.teacherCookie, `/api/kernel/runs/${f.runId}/bootstrap`);
    const firstNode = assertDefined(f.boot.spec.nodes[0], 'Fixture must include a question to regrade');
    const initial = bootstrap.initialView.nodes[firstNode.nodeId].feedback.unitVerdicts[0];
    assert.equal(initial.outcome, 'incorrect');
    const manual = await f.req(f.teacherCookie, `/api/kernel/runs/${f.runId}/commands`, { operationId: randomUUID(), runId: f.runId,
        kind: 'record_verdict', action: 'assert', target: initial.target, lane: 'manual', expectedRevision: initial.latestCasRevision, outcome: 'correct' });
    await f.req(f.teacherCookie, `/api/kernel/runs/${f.runId}/commands`, { operationId: randomUUID(), runId: f.runId,
        kind: 'record_verdict', action: 'assert', target: initial.target, lane: 'auto', expectedRevision: manual.fact.casRevision, outcome: 'incorrect' });
    const preview = aiAttemptReviewPreviewDataSchema.parse(await f.http(`/preview?attemptId=${f.attemptId}`));
    assert.equal(preview.counts.correctCount, 2);
    assert.equal(preview.counts.incorrectCount, 0);
    assert.notEqual(preview.opaquePreviewVersion, created.input.expectedPreviewVersion);
    await f.http('', { ...created.input, mutationId: randomUUID() }, 409);
    assert.equal((await f.rpc('submit_attempt_review_result', submission(claim))).result.isError, true);
    assert.equal((await f.http(`/${created.task.id}`)).result, null);
    const updated = aiAttemptReviewCreateDataSchema.parse(await f.http('', { ...created.input, mutationId: randomUUID(), expectedPreviewVersion: preview.opaquePreviewVersion }, 201));
    const latest = aiAttemptReviewMcpClaimViewSchema.parse(await f.call('claim_attempt_review', { taskId: updated.task.id }));
    const revisedQuestion = assertDefined(latest.snapshot.questions[0], 'Updated snapshot must retain the regraded question');
    assert.equal(revisedQuestion.gradingState, 'correct');
});
test('a second connection owned by the same learner cannot submit another connection lease', async (t) => {
    const f = await fixture(t);
    await f.finish();
    const created = await f.create();
    const claim = aiAttemptReviewMcpClaimViewSchema.parse(await f.call('claim_attempt_review', { taskId: created.task.id }));
    const connection = await f.req(f.students[0].cookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);
    const otherConnection = { ...f.students[0], token: connection.credential.token, connectionId: connection.connection.id };
    assert.equal((await f.rpc('submit_attempt_review_result', submission(claim), otherConnection)).result.isError, true);
    await f.call('submit_attempt_review_result', submission(claim));
});
