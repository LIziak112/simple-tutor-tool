import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import {
  AI_REPLY_MAX_CHARS,
  aiStatusDataSchema,
  aiTaskDetailDataSchema,
  aiTaskFollowupDataSchema,
  aiTaskListDataSchema,
  aiTaskPublicSchema,
} from '@tutor/contract';
import { FormalAiTaskService } from '../../apps/server/dist/formal-ai-task-service.js';
import { createV3TestServer } from '../harness/in-process-v3-server.mjs';

const NOW = '2026-11-27T16:00:00.000Z';
const NO_MATERIALS = { annotation: false, draft: false, formalInk: false };
const markdown = `---
kind: practice
unit: formal_ai_source
title: Formal AI source
---

::::question{id=formal_ai_q1 type=choice difficulty=2 knowledge="algebra"}
What is 1 + 1?
- [x] 2
- [ ] 3

:::solution
Combine one unit and one unit to obtain 2.
:::
::::
`;

function stubHttpsCompletion(t, replyContent, onRequest) {
  const stub = t.mock.method(https, 'request', (url, options, read) => {
    onRequest?.(url, options);
    return Object.assign(new EventEmitter(), {
      end(payload) {
        onRequest?.(url, options, payload);
        const response = Object.assign(new PassThrough(), { statusCode: 200 });
        read(response);
        response.end(JSON.stringify({ choices: [{ message: { content: replyContent } }] }));
      },
    });
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  return stub;
}

const studentActor = (namespaceId, id) => ({
  namespaceId, principalId: id, principalKind: 'human', learnerId: id,
  auditPurpose: 'student_ai', hostMeta: { role: 'student' },
});

async function fixture(t, assignmentSettings = {}) {
  let nowMs = Date.parse(NOW);
  const srv = createV3TestServer({ prefix: 'formal-ai-task-', initialTime: NOW });
  await srv.restart();
  t.after(() => srv.dispose());

  async function raw(cookie, url, data, method) {
    return srv.fetch(url, {
      method: method ?? (data === undefined ? 'GET' : 'POST'),
      headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-portal': cookie.includes('student') ? 'student' : 'teacher' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
  }

  async function req(cookie, url, data, expectedStatus = 200, method) {
    const response = await raw(cookie, url, data, method);
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { raw: text }; }
    assert.equal(response.status, expectedStatus, `${method ?? (data === undefined ? 'GET' : 'POST')} ${url}: ${JSON.stringify(body)}`);
    return body.data ?? body.value;
  }

  const register = await raw('', '/api/public/teacher/setup', { loginName: 'formal_ai_teacher', password: 'Synthetic-only-123!' });
  assert.equal(register.status, 201);
  const teacherCookie = register.headers.get('set-cookie').split(';')[0];
  const student = await req(teacherCookie, '/api/teacher/students', { displayName: 'Formal AI student' }, 201);
  const otherStudent = await req(teacherCookie, '/api/teacher/students', { displayName: 'Other formal AI student' }, 201);
  const login = await raw('', '/api/public/s/' + encodeURIComponent(student.linkToken));
  const otherLogin = await raw('', '/api/public/s/' + encodeURIComponent(otherStudent.linkToken));
  assert.equal(login.status, 200);
  assert.equal(otherLogin.status, 200);
  const studentCookie = login.headers.get('set-cookie').split(';')[0];
  const otherStudentCookie = otherLogin.headers.get('set-cookie').split(';')[0];

  const unit = await req(teacherCookie, '/api/teacher/import/commit', { markdown });
  const assignment = (await req(teacherCookie, '/api/teacher/assignments', {
    operationId: randomUUID(), unitIds: [unit.unitId], studentIds: [student.student.id],
    unitGrouping: 'merged', allowPerQuestionFeedback: false, allowRedo: false, ...assignmentSettings,
  }, 201)).assignments[0];
  const attempt = await req(studentCookie, `/api/student/assignments/${assignment.id}/attempt`, {});
  const bootstrap = await req(studentCookie, `/api/kernel/runs/${attempt.runId}/bootstrap`);
  const record = (await req(studentCookie, '/api/student/records')).records[0];
  const node = bootstrap.spec.nodes[0];
  const itemRef = node.slots.find((slot) => slot.itemRef)?.itemRef;
  assert.ok(itemRef, 'fixture question must have a frozen item reference');

  const initialDb = srv.instance().handle.app.kernel.store.db;
  const studentIdentity = initialDb.prepare('SELECT namespace_id FROM host_students WHERE student_id = ?').get(student.student.id);
  const otherIdentity = initialDb.prepare('SELECT namespace_id FROM host_students WHERE student_id = ?').get(otherStudent.student.id);
  assert.ok(studentIdentity?.namespace_id && otherIdentity?.namespace_id);

  const actor = studentActor(studentIdentity.namespace_id, student.student.id);
  const otherActor = studentActor(otherIdentity.namespace_id, otherStudent.student.id);
  const learnerOpaqueId = srv.instance().handle.app.kernel.engine.ensurePrincipalOpaqueId(actor.namespaceId, actor.principalId).actorOpaqueId;

  return {
    req, teacherCookie, studentCookie, otherStudentCookie, actor, otherActor, learnerOpaqueId,
    attemptId: record.attemptId, assignmentId: assignment.id, runId: attempt.runId, nodeId: node.nodeId,
    revision: `${attempt.runId}:${node.nodeId}:${itemRef.itemId}@${itemRef.version}`,
    addConn: (body, cookie = studentCookie) => req(cookie, '/api/student/ai/connections', body, 201),
    async submitAssignment(scalarValue) {
      await req(studentCookie, `/api/kernel/runs/${attempt.runId}/commands`, {
        kind: 'submit_delivery', runId: attempt.runId, nodeId: node.nodeId, operationId: randomUUID(),
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: scalarValue } }],
      });
      await req(studentCookie, `/api/student/assignments/${assignment.id}/submit`, { runId: attempt.runId });
    },
    async mcpToolCall(token, name, args) {
      const res = await srv.fetch('/mcp/student', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return res.text();
    },
    formalService() {
      const server = srv.instance();
      return new FormalAiTaskService({
        getDb: () => server.handle.app.kernel.store.db,
        handle: server.handle,
        clock: { nowIso: () => new Date(nowMs).toISOString(), monotonicMs: () => nowMs },
        cognitiveStore: server.cognitiveStore,
        authorityStore: server.authorityStore,
        resolveActorOpaqueId: (s) => server.handle.app.kernel.engine.ensurePrincipalOpaqueId(s.namespaceId, s.principalId).actorOpaqueId,
        authorizeLearningRead: async () => true,
      });
    },
    eraseSubject(eraseOpId) {
      const server = srv.instance();
      const erasedThroughSeq = server.authorityStore.getLatestErasureSeq() + 1;
      server.authorityStore.acceptErasure({
        eraseOpId, namespaceId: actor.namespaceId,
        scope: { scope: 'subject', learnerOpaqueId, erasedThroughSeq },
        baselineParticipants: ['cognitive.db:authoritative'], nowMs,
      });
      const entry = server.authorityStore.listAllErasures().find((item) => item.eraseOpId === eraseOpId);
      assert.ok(entry, 'subject erasure must be persisted in the authority ledger');
      server.cognitiveStore.forceApplyErasure(entry);
    },
    advanceClock(ms) { nowMs += ms; return srv.move(new Date(nowMs).toISOString()); },
    restart: () => srv.restart(),
    readTranscript: (taskId) => srv.instance().cognitiveStore.getChatTranscript(actor.namespaceId, learnerOpaqueId, `ai_task_${taskId}`),
  };
}

const createRequest = (f, mutationId = 'formal-create-1') => ({
  attemptId: f.attemptId, questionId: f.nodeId, question: 'Why does this method work?',
  channel: 'mcp', materials: NO_MATERIALS, mutationId,
});

test('1. task creation, strict status schema, revision CAS 409, idempotency, first-turn update, cross-student isolation, and single default connection', async (t) => {
  const f = await fixture(t);
  const firstConn = await f.addConn({ channel: 'mcp', isDefault: true });
  const task = aiTaskPublicSchema.parse(await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f), 201));

  assert.equal(task.attemptId, f.attemptId);
  assert.equal(task.questionId, f.nodeId);
  assert.equal(task.questionRevisionId, f.revision);
  assert.equal(task.modeAtSend, 'open_study');
  assert.equal(task.beforeSubmit, true);
  assert.equal(task.status, 'created');
  assert.equal(task.hasReply, false);
  assert.equal(task.replyDeliveredAt, null);
  assert.deepEqual(task.allowedActions, ['dispatch', 'cancel']);
  assert.equal(task.snapshotAt, NOW);

  const status = aiStatusDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/status?attemptId=${encodeURIComponent(f.attemptId)}&questionId=${encodeURIComponent(f.nodeId)}`),
  );
  assert.deepEqual(status, {
    resolution: { usable: true, mode: 'open_study', reason: 'teacher_default' },
    completed: false, channelDefault: 'mcp', connectionReady: true, firstUseRequired: false,
    taskSummary: { total: 1, active: 1, unreadReplies: 0 },
  });

  const initialDetail = aiTaskDetailDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`));
  assert.deepEqual(initialDetail.messages.map((m) => [m.role, m.contentMd]), [['student', 'Why does this method work?']]);
  assert.deepEqual(initialDetail.facts.map((fact) => fact.type), ['task_created']);

  await f.req(f.studentCookie, '/api/student/ai/tasks', { ...createRequest(f, 'stale-rev'), questionRevisionId: `${f.revision}-stale` }, 409);

  const replay = aiTaskPublicSchema.parse(await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f), 201));
  assert.equal(replay.id, task.id);
  assert.deepEqual((await f.req(f.studentCookie, '/api/student/ai/tasks')).tasks.map((item) => item.id), [task.id]);

  const otherConn = await f.addConn({ channel: 'mcp', isDefault: true }, f.otherStudentCookie);
  assert.deepEqual((await f.req(f.otherStudentCookie, '/api/student/ai/tasks')).tasks, []);
  await f.req(f.otherStudentCookie, `/api/student/ai/tasks/${task.id}`, undefined, 404);
  await f.req(f.otherStudentCookie, '/api/student/ai/tasks', createRequest(f, 'other-student-create'), 404);
  await assert.rejects(() => f.formalService().claimMcpTask(f.otherActor, task.id, otherConn.connection.id), (err) => err?.code === 'NOT_FOUND');

  const updated = aiTaskPublicSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}/update-pending`, { question: 'Please inspect my newest attempt.' }),
  );
  assert.equal(updated.id, task.id);
  assert.equal(updated.status, 'created');
  assert.equal(updated.question, 'Please inspect my newest attempt.');
  assert.equal(updated.questionRevisionId, f.revision);
  const updatedDetail = aiTaskDetailDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`));
  assert.deepEqual(updatedDetail.messages.map((m) => [m.role, m.contentMd]), [['student', 'Please inspect my newest attempt.']]);
  assert.deepEqual(updatedDetail.facts.map((fact) => fact.type), ['task_created']);

  const secondConn = await f.addConn({ channel: 'link', defaultValidHours: 12, isDefault: true });
  const thirdConn = await f.addConn({ channel: 'mcp', isDefault: false });
  await Promise.all([
    f.req(f.studentCookie, `/api/student/ai/connections/${firstConn.connection.id}`, { channel: 'mcp', isDefault: true }, 200, 'PATCH'),
    f.req(f.studentCookie, `/api/student/ai/connections/${secondConn.connection.id}`, { channel: 'link', isDefault: true }, 200, 'PATCH'),
    f.req(f.studentCookie, `/api/student/ai/connections/${thirdConn.connection.id}`, { channel: 'mcp', isDefault: true }, 200, 'PATCH'),
  ]);
  assert.equal((await f.req(f.studentCookie, '/api/student/ai/connections')).connections.filter((c) => c.isDefault).length, 1);
});

test('2. Plane 2 subject erasure purges formal task snapshots and remains purged across restart', async (t) => {
  const f = await fixture(t);
  await f.addConn({ channel: 'mcp', isDefault: true });
  const task = aiTaskPublicSchema.parse(await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f), 201));

  f.eraseSubject('erase_formal_ai_task');
  assert.deepEqual((await f.req(f.studentCookie, '/api/student/ai/tasks')).tasks, []);
  await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`, undefined, 404);

  await f.restart();
  assert.equal(f.readTranscript(task.id), null);
  await f.req(f.studentCookie, '/api/student/ai/tasks', undefined, 401);
});

test('3. MCP claim blind scrubbing, reply delivery, overlong truncation, restart persistence, follow-up idempotency, and cancel/archive filtering', async (t) => {
  const f = await fixture(t);
  const connection = await f.addConn({ channel: 'mcp', isDefault: true });

  const cancelTask = aiTaskPublicSchema.parse(await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f, 'cancel-archive-task'), 201));
  const cancelled = aiTaskPublicSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${cancelTask.id}/cancel`, undefined, 200, 'POST'));
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.hasReply, false);
  assert.deepEqual(cancelled.allowedActions, ['archive']);
  assert.deepEqual(await f.req(f.studentCookie, '/api/student/ai/queue-summary'), { pendingCount: 0, processingCount: 0, unreadReplyCount: 0 });

  const archived = aiTaskPublicSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${cancelTask.id}/archive`, undefined, 200, 'POST'));
  assert.equal(archived.status, 'cancelled');
  assert.equal(archived.archivedAt, NOW);
  assert.deepEqual(archived.allowedActions, []);
  assert.deepEqual((await f.req(f.studentCookie, '/api/student/ai/tasks?archived=exclude')).tasks, []);
  assert.deepEqual((await f.req(f.studentCookie, '/api/student/ai/tasks?archived=only')).tasks.map((item) => item.id), [cancelTask.id]);
  const archivedDetail = aiTaskDetailDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${cancelTask.id}`));
  assert.deepEqual(archivedDetail.facts.map((fact) => fact.type), ['task_created', 'cancelled', 'archived']);

  const task = aiTaskPublicSchema.parse(await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f, 'mcp-lifecycle-main'), 201));
  assert.deepEqual(f.formalService().listMcpTasks(f.actor).tasks.map((item) => item.taskId), [task.id]);

  const claim = await f.formalService().claimMcpTask(f.actor, task.id, connection.connection.id);
  assert.equal(claim.taskId, task.id);
  assert.equal(claim.attemptId, f.attemptId);
  assert.equal(claim.questionId, f.nodeId);
  assert.equal(claim.questionRevisionId, f.revision);
  assert.match(claim.context.stemMd, /What is 1 \+ 1\?/);
  assert.equal(claim.context.referenceAnswerMd, null);
  assert.equal(claim.context.solutionMd, null);
  assert.equal(claim.lease.leaseToken.length > 20, true);
  assert.equal(claim.turnsUsed, 0);

  const claimedDetail = aiTaskDetailDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`));
  assert.equal(claimedDetail.task.status, 'claimed');
  assert.deepEqual(claimedDetail.facts.map((fact) => fact.type), ['task_created', 'dispatched']);

  const submitted = await f.formalService().submitMcpReply(f.actor, {
    taskId: task.id, leaseToken: claim.lease.leaseToken, replyMarkdown: 'Use the additive identity and combine the two units.',
  });
  assert.equal(submitted.truncated, false);
  assert.equal(submitted.task.status, 'replied');
  assert.equal(submitted.task.hasReply, true);
  assert.equal(submitted.task.replyDeliveredAt, null);
  assert.equal(submitted.message.role, 'assistant');
  assert.deepEqual(await f.req(f.studentCookie, '/api/student/ai/queue-summary'), { pendingCount: 0, processingCount: 0, unreadReplyCount: 1 });

  const opened = aiTaskPublicSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}/opened`, undefined, 200, 'POST'));
  const openedAgain = aiTaskPublicSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}/opened`, undefined, 200, 'POST'));
  assert.equal(opened.replyDeliveredAt, NOW);
  assert.equal(openedAgain.replyDeliveredAt, NOW);
  const beforeRestart = aiTaskDetailDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`));
  assert.deepEqual(beforeRestart.messages.map((m) => [m.role, m.contentMd]), [
    ['student', 'Why does this method work?'],
    ['assistant', 'Use the additive identity and combine the two units.'],
  ]);
  assert.deepEqual(beforeRestart.facts.map((fact) => fact.type), ['task_created', 'dispatched', 'reply_received', 'reply_delivered']);

  await f.restart();
  const afterRestart = aiTaskDetailDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`));
  assert.equal(afterRestart.task.replyDeliveredAt, NOW);
  assert.deepEqual(afterRestart.messages, beforeRestart.messages);
  assert.deepEqual(afterRestart.facts, beforeRestart.facts);
  assert.deepEqual(await f.req(f.studentCookie, '/api/student/ai/queue-summary'), { pendingCount: 0, processingCount: 0, unreadReplyCount: 0 });

  const followupReq = { question: 'Can you give one more hint?', mutationId: 'followup-1' };
  const firstFollowup = aiTaskFollowupDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}/followup`, followupReq));
  const replayFollowup = aiTaskFollowupDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}/followup`, followupReq));
  assert.equal(firstFollowup.task.id, task.id);
  assert.equal(firstFollowup.task.status, 'created');
  assert.deepEqual(firstFollowup.messages.map((m) => [m.role, m.contentMd]), [
    ['student', 'Why does this method work?'],
    ['assistant', 'Use the additive identity and combine the two units.'],
    ['student', 'Can you give one more hint?'],
  ]);
  assert.deepEqual(replayFollowup, firstFollowup);
  assert.deepEqual(f.formalService().listMcpTasks(f.actor).tasks.map((item) => item.taskId), [task.id]);

  const truncTask = aiTaskPublicSchema.parse(await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f, 'mcp-trunc-task'), 201));
  const truncClaim = await f.formalService().claimMcpTask(f.actor, truncTask.id, connection.connection.id);
  const truncSubmitted = await f.formalService().submitMcpReply(f.actor, {
    taskId: truncTask.id, leaseToken: truncClaim.lease.leaseToken, replyMarkdown: 'x'.repeat(AI_REPLY_MAX_CHARS + 100),
  });
  assert.equal(truncSubmitted.truncated, true);
  assert.equal(truncSubmitted.message.contentMd.length, AI_REPLY_MAX_CHARS);
  assert.match(truncSubmitted.message.contentMd, /回信超过长度上限，已截断/u);
  const truncDetail = aiTaskDetailDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${truncTask.id}`));
  assert.equal(truncDetail.messages.at(-1)?.contentMd, truncSubmitted.message.contentMd);
});

test('4. MCP lease expiration lazy revert without steady-state writes, plus concurrent share/open/followup serialization', async (t) => {
  const f = await fixture(t);
  await f.addConn({ channel: 'link', defaultValidHours: 24 });
  const mcpConn = await f.addConn({ channel: 'mcp', isDefault: true });
  const service = f.formalService();

  const linkTask = await f.req(f.studentCookie, '/api/student/ai/tasks', { ...createRequest(f, randomUUID()), channel: 'link' }, 201);
  const sharePath = `/api/student/ai/tasks/${linkTask.id}/share`;
  const receipt = await f.req(f.studentCookie, sharePath, { validHours: 24 });
  const publicSharePath = new URL(receipt.ticketUrl).pathname;
  const [shareViewA, shareViewB] = await Promise.all([f.req('', publicSharePath), f.req('', publicSharePath)]);
  assert.equal(shareViewA.taskId, linkTask.id);
  assert.equal(shareViewB.taskId, linkTask.id);
  assert.equal((await f.req(f.studentCookie, `${sharePath}/status`)).viewCount, 2);

  const concMcpTask = await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f, randomUUID()), 201);
  const concClaim = await service.claimMcpTask(f.actor, concMcpTask.id, mcpConn.connection.id);
  await service.submitMcpReply(f.actor, { taskId: concMcpTask.id, leaseToken: concClaim.lease.leaseToken, replyMarkdown: 'Step-by-step guidance.' }, mcpConn.connection.id);
  const [openA, openB] = await Promise.all([
    f.req(f.studentCookie, `/api/student/ai/tasks/${concMcpTask.id}/opened`, undefined, 200, 'POST'),
    f.req(f.studentCookie, `/api/student/ai/tasks/${concMcpTask.id}/opened`, undefined, 200, 'POST'),
  ]);
  assert.equal(openA.replyDeliveredAt, NOW);
  assert.equal(openB.replyDeliveredAt, NOW);
  const afterOpen = aiTaskDetailDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${concMcpTask.id}`));
  assert.equal(afterOpen.facts.filter((fact) => fact.type === 'reply_delivered').length, 1);

  const followupPayload = { question: 'Could you clarify the second step?', mutationId: 'concurrent-followup-same-id' };
  const [followupA, followupB] = await Promise.all([
    f.req(f.studentCookie, `/api/student/ai/tasks/${concMcpTask.id}/followup`, followupPayload),
    f.req(f.studentCookie, `/api/student/ai/tasks/${concMcpTask.id}/followup`, followupPayload),
  ]);
  assert.equal(followupA.task.status, 'created');
  assert.deepEqual(followupB, followupA);
  assert.equal(followupA.messages.filter((msg) => msg.role === 'student').length, 2);

  await f.req(f.studentCookie, `/api/student/ai/tasks/${linkTask.id}/cancel`, undefined, 200, 'POST');
  await f.req(f.studentCookie, `/api/student/ai/tasks/${concMcpTask.id}/cancel`, undefined, 200, 'POST');

  const taskA = await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f, randomUUID()), 201);
  await service.claimMcpTask(f.actor, taskA.id, mcpConn.connection.id);
  const updateSpy = t.mock.method(service.deps.cognitiveStore, 'updateChatTranscript');
  t.after(() => updateSpy.mock.restore());
  assert.deepEqual(await f.req(f.studentCookie, '/api/student/ai/queue-summary'), { pendingCount: 0, processingCount: 1, unreadReplyCount: 0 });
  assert.equal(updateSpy.mock.callCount(), 0);

  f.advanceClock(11 * 60 * 1000);
  assert.deepEqual(service.listMcpTasks(f.actor).tasks.map((item) => item.taskId), [taskA.id]);
  assert.deepEqual(await f.req(f.studentCookie, '/api/student/ai/queue-summary'), { pendingCount: 1, processingCount: 0, unreadReplyCount: 0 });
  const listedTaskA = (await f.req(f.studentCookie, '/api/student/ai/tasks')).tasks.find((item) => item.id === taskA.id);
  assert.equal(listedTaskA?.status, 'created');
  assert.deepEqual(listedTaskA?.allowedActions, ['dispatch', 'cancel']);

  const taskB = await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f, randomUUID()), 201);
  await service.claimMcpTask(f.actor, taskB.id, mcpConn.connection.id);
  f.advanceClock(15 * 60 * 1000);
  const detailB = aiTaskDetailDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${taskB.id}`));
  assert.equal(detailB.task.status, 'created');
  assert.deepEqual(detailB.task.allowedActions, ['dispatch', 'cancel']);

  const taskC = await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f, randomUUID()), 201);
  await service.claimMcpTask(f.actor, taskC.id, mcpConn.connection.id);
  f.advanceClock(15 * 60 * 1000);
  const rebuilt = aiTaskPublicSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${taskC.id}/update-pending`, { question: 'Updated after MCP lease expiration.' }),
  );
  assert.equal(rebuilt.status, 'created');
  assert.equal(rebuilt.question, 'Updated after MCP lease expiration.');
});

test('5. after_due blind-period share scrubbing, ticket revocation 404, due-date release, and extended dueAt dynamic scrubbing', async (t) => {
  const f = await fixture(t, { answerRelease: 'after_due', dueAt: '2026-11-27T17:00:00.000Z' });
  const { studentCookie: learner, teacherCookie: teacher } = f;

  assert.equal((await f.req(learner, '/api/student/records')).records[0].answersReleased, false);
  await f.req(teacher, '/api/teacher/ai/settings', { defaultMode: 'guided_only' }, 200, 'PUT');
  await f.addConn({ channel: 'link', defaultValidHours: 12 });
  await f.submitAssignment('A');

  const endpoint = `/api/student/ai/status?attemptId=${f.attemptId}&questionId=${f.nodeId}`;
  const preDueStatus = await f.req(learner, endpoint);
  assert.equal(preDueStatus.completed, false);
  assert.equal(preDueStatus.resolution.mode, 'guided_only');

  const task = await f.req(learner, '/api/student/ai/tasks', { ...createRequest(f, randomUUID()), channel: 'link' }, 201);
  const shareEndpoint = `/api/student/ai/tasks/${task.id}/share`;
  const receipt = await f.req(learner, shareEndpoint, {});
  const share = await f.req('', new URL(receipt.ticketUrl).pathname);
  assert.equal(share.context.referenceAnswerMd, null);
  assert.equal(share.context.solutionMd, null);
  assert.equal((await f.req(learner, `${shareEndpoint}/status`)).viewCount, 1);
  assert.equal((await f.req(learner, `/api/student/ai/tasks/${task.id}`)).task.status, 'paused');
  assert.equal((await f.req(learner, shareEndpoint, undefined, 200, 'DELETE')).revokedCount, 1);
  await f.req('', new URL(receipt.ticketUrl).pathname, undefined, 404);

  f.advanceClock(3600_001);
  const postDueStatus = await f.req(learner, endpoint);
  assert.equal(postDueStatus.completed, true);
  assert.equal(postDueStatus.resolution.mode, 'open_study');

  const releasedTask = await f.req(learner, '/api/student/ai/tasks', { ...createRequest(f, randomUUID()), channel: 'link' }, 201);
  const releasedReceipt = await f.req(learner, `/api/student/ai/tasks/${releasedTask.id}/share`, {});
  const releasedSharePath = new URL(releasedReceipt.ticketUrl).pathname;
  const releasedShare = await f.req('', releasedSharePath);
  assert.notEqual(releasedShare.context.referenceAnswerMd, null);
  assert.match(releasedShare.context.solutionMd ?? '', /Combine one unit/);

  await f.req(teacher, `/api/teacher/assignments/${f.assignmentId}`, { dueAt: '2026-11-27T18:00:00.000Z' }, 409, 'PATCH');
  await f.advanceClock(-120_000);
  const retractedShare = await f.req('', releasedSharePath);
  assert.equal(retractedShare.context.referenceAnswerMd, null);
  assert.equal(retractedShare.context.solutionMd, null);
});

test('6. guarded https.request provider completes both formal in-app and companion tasks across restart', async (t) => {
  const prompts = [];
  stubHttpsCompletion(t, 'Verified provider reply', (url, options, payload) => {
    assert.equal(url.href, 'https://1.1.1.1/v1/chat/completions');
    assert.equal(options.method, 'POST');
    assert.equal(typeof options.lookup, 'function');
    assert.ok(options.signal instanceof AbortSignal);
    if (payload !== undefined) prompts.push(JSON.parse(payload).messages[0].content);
  });

  const f = await fixture(t);
  const learner = f.studentCookie;
  await f.addConn({ channel: 'inapp', baseUrl: 'https://1.1.1.1/v1', model: 'fixture', apiKey: 'fixture-provider-secret' });
  const formal = await f.req(learner, '/api/student/ai/tasks', { ...createRequest(f, randomUUID()), channel: 'inapp' }, 201);
  const companion = await f.req(learner, '/api/student/ai/companion-tasks', { prompt: 'Practice a short explanation.' }, 201);

  await f.restart();
  let detail;
  let companionDetail;
  for (let index = 0; index < 50; index += 1) {
    detail = await f.req(learner, `/api/student/ai/tasks/${formal.id}`);
    companionDetail = await f.req(learner, `/api/student/ai/companion-tasks/${companion.id}`);
    if (detail.task.status === 'replied' && companionDetail.status === 'completed') break;
    await delay(25);
  }
  assert.equal(detail.task.status, 'replied');
  assert.equal(detail.messages.at(-1).contentMd, 'Verified provider reply');
  assert.equal(companionDetail.status, 'completed');
  assert.equal(companionDetail.resultText, 'Verified provider reply');
  assert.equal(prompts.length, 2);
  assert.ok(prompts.some((prompt) => prompt.includes('Practice a short explanation.')));
});

test('7. GET /api/student/ai/tasks populates 4-source origins dictionary and unbacked material snapshots return JSON 401/404', async (t) => {
  const f = await fixture(t);
  const { teacherCookie: teacher, studentCookie: learner } = f;
  const mcpConn = await f.addConn({ channel: 'mcp', isDefault: true });
  const askOnAttempt = (attemptId, questionId, question) =>
    f.req(learner, '/api/student/ai/tasks', { attemptId, questionId, question, channel: 'mcp', materials: NO_MATERIALS, mutationId: randomUUID() }, 201);

  const assignTask = await f.req(learner, '/api/student/ai/tasks', createRequest(f, randomUUID()), 201);
  const stored = f.readTranscript(assignTask.id);
  assert.ok(stored);
  const service = f.formalService();
  service.deps.cognitiveStore.saveChatTranscript({
    namespaceId: f.actor.namespaceId, learnerOpaqueId: f.learnerOpaqueId,
    transcriptId: `ai_task_${assignTask.id}`, originErasureSeq: 1, createdAt: stored.createdAt,
    content: {
      ...stored.content,
      task: {
        ...stored.content.task,
        materials: [{
          id: '99999999-9999-4999-8999-999999999999', taskId: assignTask.id, kind: 'formal_ink',
          pageIndex: 0, pixelWidth: 800, pixelHeight: 600, byteSize: 1024, hash: 'a'.repeat(64), state: 'ready', missingReason: null,
        }],
      },
    },
  });
  assert.deepEqual((await service.claimMcpTask(f.actor, assignTask.id, mcpConn.connection.id)).materials, []);
  await f.req('', `/api/student/ai/tasks/${assignTask.id}/materials/0.png`, undefined, 401);
  assert.equal(await f.req(learner, `/api/student/ai/tasks/${assignTask.id}/materials/0.png`, undefined, 404), undefined);

  await f.submitAssignment('B');

  const courseUnit = await f.req(teacher, '/api/teacher/import/commit', {
    markdown: `---\nkind: practice\nunit: "有理数小练"\n---\n\n::::question{id=course_q1 type=choice difficulty=1 knowledge="num"}\n2 + 2 = ?\n- [x] 4\n- [ ] 5\n::::\n`,
  });
  const lessonDoc = await f.req(teacher, '/api/teacher/import/commit', {
    markdown: `---\nkind: lesson\nunit: lesson_origin_unit\n---\n\n# 绝对值讲练\n\n绝对值表示距离。\n\n::::question{id=lesson_q1 type=choice difficulty=1 knowledge="abs"}\n|-3| = ?\n- [x] 3\n- [ ] -3\n::::\n`,
  });
  const course = await f.req(teacher, '/api/teacher/courses', { name: '七年级数学同步课' }, 201);
  const courseId = course.course?.id ?? course.id;
  await f.req(teacher, `/api/teacher/courses/${courseId}/members`, { studentIds: [f.actor.principalId] });
  await f.req(teacher, `/api/teacher/courses/${courseId}/items`, {
    items: [{ kind: 'unit', refId: courseUnit.unitId }, { kind: 'lecture', refId: lessonDoc.lectures[0].id }],
  }, 201);

  const courseAttempt = await f.req(learner, `/api/student/courses/${courseId}/units/${courseUnit.unitId}/attempt`, {});
  const courseBoot = await f.req(learner, `/api/kernel/runs/${courseAttempt.runId}/bootstrap`);
  const courseTask = await askOnAttempt(courseAttempt.attemptId, courseBoot.spec.nodes[0].nodeId, '课程题求助');

  const lessonAttempt = await f.req(learner, `/api/student/lectures/${lessonDoc.lectures[0].id}/lesson/attempt?courseId=${encodeURIComponent(courseId)}`, {});
  const lessonBoot = await f.req(learner, `/api/kernel/runs/${lessonAttempt.runId}/bootstrap`);
  const lessonTask = await askOnAttempt(lessonAttempt.attemptId, lessonBoot.spec.nodes[0].nodeId, '讲练题求助');

  const wrongList = await f.req(learner, '/api/student/wrong-questions');
  assert.ok(wrongList.questions.length >= 1, 'expected at least 1 wrong question');
  const wrongAttempt = await f.req(learner, '/api/student/wrong-practice', { operationId: randomUUID(), questionIds: [wrongList.questions[0].questionId] }, 201);
  const wrongBoot = await f.req(learner, `/api/kernel/runs/${wrongAttempt.runId}/bootstrap`);
  const wrongTask = await askOnAttempt(wrongAttempt.attemptId, wrongBoot.spec.nodes[0].nodeId, '错题重练求助');

  const listed = aiTaskListDataSchema.parse(await f.req(learner, '/api/student/ai/tasks?limit=20'));
  assert.ok(listed.origins, 'GET /api/student/ai/tasks must populate origins dictionary');

  const assignOrigin = listed.origins[assignTask.id];
  assert.equal(assignOrigin?.sourceType, 'assignment');
  assert.equal(typeof assignOrigin?.title, 'string');
  assert.equal(assignOrigin?.unitTitle, null);
  assert.equal(assignOrigin?.assignmentId, f.assignmentId);
  assert.equal(assignOrigin?.attemptStatus, 'graded');
  assert.equal(assignOrigin?.questionNo, 1);
  assert.equal(assignOrigin?.batch, null);

  assert.deepEqual(listed.origins[courseTask.id], {
    sourceType: 'course', attemptNo: 1, title: '七年级数学同步课', unitTitle: '有理数小练',
    assignmentId: null, courseId, unitId: courseUnit.unitId, lectureId: null, attemptStatus: 'draft', questionNo: 1, batch: null,
  });

  const lessonOrigin = listed.origins[lessonTask.id];
  assert.deepEqual(lessonOrigin, {
    sourceType: 'lesson', attemptNo: 1, title: '绝对值讲练', unitTitle: null, assignmentId: null, courseId,
    unitId: lessonOrigin?.unitId ?? null, lectureId: lessonDoc.lectures[0].id, attemptStatus: 'draft', questionNo: 1, batch: null,
  });
  assert.ok(lessonOrigin?.unitId, 'lesson origin must retain linked unitId');

  assert.deepEqual(listed.origins[wrongTask.id], {
    sourceType: 'wrong', attemptNo: 1, title: null, unitTitle: null, assignmentId: null,
    courseId: null, unitId: null, lectureId: null, attemptStatus: 'draft', questionNo: 1, batch: null,
  });
});

test('8. /mcp/student Bearer token enforces lease connection ownership, records late_reply on mismatch, and blocks revoked connections', async (t) => {
  const f = await fixture(t);
  await f.req(f.teacherCookie, '/api/teacher/ai/settings', { defaultMode: 'open_study' }, 200, 'PUT');

  const connA = await f.addConn({ channel: 'mcp', isDefault: true });
  const connB = await f.addConn({ channel: 'mcp' });
  const task1 = await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f, randomUUID()), 201);

  const claim1Text = await f.mcpToolCall(connA.credential.token, 'claim_ai_task', { taskId: task1.id });
  const lease1 = claim1Text.match(/stai_lease_[A-Za-z0-9_-]+/)?.[0];
  assert.ok(lease1);

  const crossReplyText = await f.mcpToolCall(connB.credential.token, 'submit_ai_reply', {
    taskId: task1.id, leaseToken: lease1, replyMarkdown: 'Cross-connection reply should be rejected.',
  });
  assert.match(crossReplyText, /"isError":true/);
  assert.match(crossReplyText, /AI_TASK_CONFLICT/);

  const detail1 = aiTaskDetailDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${task1.id}`));
  assert.equal(detail1.messages.some((m) => m.role === 'assistant'), false);
  assert.ok(detail1.facts.some((fact) => fact.type === 'late_reply'));

  await f.req(f.studentCookie, `/api/student/ai/connections/${connA.connection.id}`, undefined, 200, 'DELETE');
  const postRevokeReplyText = await f.mcpToolCall(connB.credential.token, 'submit_ai_reply', {
    taskId: task1.id, leaseToken: lease1, replyMarkdown: 'Revoked connection lease reply should be rejected.',
  });
  assert.match(postRevokeReplyText, /"isError":true/);
  assert.match(postRevokeReplyText, /AI_TASK_CONFLICT/);
});

test('9. channel allowedActions, disallowed queue actions 409, multi-turn pending edit, guided_only 403 tightening, and v3 input validation 400', async (t) => {
  const f = await fixture(t);
  const mcpConn = await f.addConn({ channel: 'mcp', isDefault: true });
  await f.addConn({ channel: 'link', defaultValidHours: 12 });
  await f.addConn({ channel: 'inapp', baseUrl: 'https://1.1.1.1/v1', model: 'fixture', apiKey: 'fixture-secret' });

  const linkCreated = aiTaskPublicSchema.parse(
    await f.req(f.studentCookie, '/api/student/ai/tasks', { ...createRequest(f, randomUUID()), channel: 'link' }, 201),
  );
  assert.deepEqual(linkCreated.allowedActions, ['dispatch', 'share', 'cancel']);
  await f.req(f.studentCookie, `/api/student/ai/tasks/${linkCreated.id}/share`, { validHours: 12 });
  const linkPaused = aiTaskDetailDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${linkCreated.id}`));
  assert.equal(linkPaused.task.status, 'paused');
  assert.deepEqual(linkPaused.task.allowedActions, ['share', 'cancel']);
  for (const disallowed of ['resume', 'retry', 'archive']) {
    await f.req(f.studentCookie, `/api/student/ai/tasks/${linkCreated.id}/${disallowed}`, undefined, 409, 'POST');
  }

  const multiTask = aiTaskPublicSchema.parse(await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f, randomUUID()), 201));
  assert.deepEqual(multiTask.allowedActions, ['dispatch', 'cancel']);
  const service = f.formalService();
  f.advanceClock(10_000);
  const claim1 = await service.claimMcpTask(f.actor, multiTask.id, mcpConn.connection.id);
  f.advanceClock(10_000);
  await service.submitMcpReply(f.actor, { taskId: multiTask.id, leaseToken: claim1.lease.leaseToken, replyMarkdown: 'First turn guidance.' }, mcpConn.connection.id);
  f.advanceClock(10_000);
  const followed = aiTaskFollowupDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${multiTask.id}/followup`, { question: 'Initial follow-up draft', mutationId: 'followup-edit-guard' }),
  );
  const [lockedTurn0, lockedTurn1] = [structuredClone(followed.messages[0]), structuredClone(followed.messages[1])];

  f.advanceClock(10_000);
  const edited = aiTaskPublicSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${multiTask.id}/update-pending`, { question: 'Refined second-turn follow-up question' }),
  );
  assert.equal(edited.question, 'Refined second-turn follow-up question');
  const afterEdit = aiTaskDetailDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${multiTask.id}`));
  assert.equal(afterEdit.messages.length, 3);
  assert.deepEqual(afterEdit.messages[0], lockedTurn0);
  assert.deepEqual(afterEdit.messages[1], lockedTurn1);
  assert.equal(afterEdit.messages[2].role, 'student');
  assert.equal(afterEdit.messages[2].contentMd, 'Refined second-turn follow-up question');
  assert.ok(Date.parse(afterEdit.messages[0].createdAt) <= Date.parse(afterEdit.messages[1].createdAt));
  assert.ok(Date.parse(afterEdit.messages[1].createdAt) <= Date.parse(afterEdit.messages[2].createdAt));

  await f.req(f.teacherCookie, '/api/teacher/ai/settings', { defaultMode: 'guided_only' }, 200, 'PUT');
  await f.req(f.studentCookie, `/api/student/ai/tasks/${multiTask.id}/update-pending`, { question: 'Should be blocked under guided_only' }, 403);

  stubHttpsCompletion(t, 'Open study turn-1 reply.');
  await f.req(f.teacherCookie, '/api/teacher/ai/settings', { defaultMode: 'open_study' }, 200, 'PUT');
  const inappTask = aiTaskPublicSchema.parse(await service.createTask(f.actor, { ...createRequest(f, randomUUID()), channel: 'inapp' }));
  assert.deepEqual(inappTask.allowedActions, ['dispatch', 'cancel']);
  await service.consumeInappTask(f.actor, inappTask.id, new AbortController().signal);
  await service.followupTask(f.actor, inappTask.id, { question: 'Second turn before policy tightens', mutationId: 'inapp-fu-policy' });
  await f.req(f.teacherCookie, '/api/teacher/ai/settings', { defaultMode: 'guided_only' }, 200, 'PUT');
  await service.consumeInappTask(f.actor, inappTask.id, new AbortController().signal);

  const listedAfterTighten = await f.req(f.studentCookie, '/api/student/ai/tasks');
  assert.equal(listedAfterTighten.tasks.find((item) => item.id === inappTask.id)?.status, 'paused');
  await f.req(f.studentCookie, `/api/student/ai/tasks/${inappTask.id}`, undefined, 403);
  await f.req(f.studentCookie, `/api/student/ai/tasks/${inappTask.id}/resume`, undefined, 403, 'POST');

  for (const [cookie, url, payload] of [
    [f.studentCookie, `/api/v3/annotations/${f.runId}/${f.nodeId}`, { expectedRevision: null, mutationId: 'mut_null_rev', draft: { text: 'bad' } }],
    [f.studentCookie, `/api/v3/annotations/${f.runId}/${f.nodeId}`, { expectedRevision: false, mutationId: 'mut_false_rev', draft: { text: 'bad' } }],
    [f.studentCookie, `/api/v3/annotations/invalid%20run!/${f.nodeId}`, { expectedRevision: 0, mutationId: 'mut_bad_run', draft: { text: 'bad' } }],
    [f.teacherCookie, '/api/v3/cognitive/experiments/exp_validation_1/traces', { traceId: 'trace_null_score', assignmentUnitId: 'unit_1', learnerOpaqueId: f.learnerOpaqueId, outcomeScore: null }],
    [f.teacherCookie, '/api/v3/cognitive/experiments/exp_validation_1/traces', { traceId: 'trace_empty_score', assignmentUnitId: 'unit_1', learnerOpaqueId: f.learnerOpaqueId, outcomeScore: '' }],
    [f.teacherCookie, '/api/v3/outbox/v2?limit=abc', undefined],
    [f.teacherCookie, '/api/v3/outbox/v2?limit=0', undefined],
  ]) {
    await f.req(cookie, url, payload, 400);
  }
});
