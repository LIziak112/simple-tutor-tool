import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  AI_REPLY_MAX_CHARS,
  aiStatusDataSchema,
  aiTaskDetailDataSchema,
  aiTaskFollowupDataSchema,
  aiTaskPublicSchema,
} from '@tutor/contract';
import { FormalAiTaskService } from '../../apps/server/dist/formal-ai-task-service.js';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const NOW = '2026-11-27T16:00:00.000Z';
const markdown = `---
kind: practice
unit: formal_ai_source
title: Formal AI source
---

::::question{id=formal_ai_q1 type=choice difficulty=2 knowledge="algebra"}
What is 1 + 1?
- [x] 2
- [ ] 3
::::
`;

async function fixture(t, assignmentSettings = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'formal-ai-task-'));
  let currentIso = NOW;
  const options = {
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    clock: {
      nowIso: () => currentIso,
      monotonicMs: () => Date.parse(currentIso),
    },
  };
  let server = createOwnClassV3Server(options);
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function raw(cookie, url, data, method) {
    return server.app.request('http://localhost' + url, {
      method: method ?? (data === undefined ? 'GET' : 'POST'),
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'x-portal': cookie.includes('student') ? 'student' : 'teacher',
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
  }

  async function req(cookie, url, data, expectedStatus = 200, method) {
    const response = await raw(cookie, url, data, method);
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text };
    }
    assert.equal(
      response.status,
      expectedStatus,
      `${method ?? (data === undefined ? 'GET' : 'POST')} ${url}: ${JSON.stringify(body)}`,
    );
    return body.data ?? body.value;
  }

  const register = await raw('', '/api/public/teacher/setup', {
    loginName: 'formal_ai_teacher',
    password: 'Synthetic-only-123!',
  });
  assert.equal(register.status, 201);
  const teacherCookie = register.headers.get('set-cookie').split(';')[0];
  const student = await req(
    teacherCookie,
    '/api/teacher/students',
    { displayName: 'Formal AI student' },
    201,
  );
  const otherStudent = await req(
    teacherCookie,
    '/api/teacher/students',
    { displayName: 'Other formal AI student' },
    201,
  );
  const login = await raw('', '/api/public/s/' + encodeURIComponent(student.linkToken));
  assert.equal(login.status, 200);
  const studentCookie = login.headers.get('set-cookie').split(';')[0];
  const otherLogin = await raw('', '/api/public/s/' + encodeURIComponent(otherStudent.linkToken));
  assert.equal(otherLogin.status, 200);
  const otherStudentCookie = otherLogin.headers.get('set-cookie').split(';')[0];
  const unit = await req(
    teacherCookie,
    '/api/teacher/import/commit',
    { markdown },
  );
  const assignment = (
    await req(
      teacherCookie,
      '/api/teacher/assignments',
      {
        operationId: randomUUID(),
        unitIds: [unit.unitId],
        studentIds: [student.student.id],
        unitGrouping: 'merged',
        allowPerQuestionFeedback: false,
        allowRedo: false,
        ...assignmentSettings,
      },
      201,
    )
  ).assignments[0];
  const attempt = await req(
    studentCookie,
    `/api/student/assignments/${assignment.id}/attempt`,
    {},
  );
  const bootstrap = await req(
    studentCookie,
    `/api/kernel/runs/${attempt.runId}/bootstrap`,
  );
  const record = (await req(studentCookie, '/api/student/records')).records[0];
  const node = bootstrap.spec.nodes[0];
  const itemRef = node.slots.find((slot) => slot.itemRef)?.itemRef;
  assert.ok(itemRef, 'fixture question must have a frozen item reference');

  const studentIdentity = server.handle.app.kernel.store.db
    .prepare('SELECT namespace_id FROM host_students WHERE student_id = ?')
    .get(student.student.id);
  assert.ok(studentIdentity?.namespace_id);
  const otherStudentIdentity = server.handle.app.kernel.store.db
    .prepare('SELECT namespace_id FROM host_students WHERE student_id = ?')
    .get(otherStudent.student.id);
  assert.ok(otherStudentIdentity?.namespace_id);
  const actor = {
    namespaceId: studentIdentity.namespace_id,
    principalId: student.student.id,
    principalKind: 'human',
    learnerId: student.student.id,
    auditPurpose: 'student_ai',
    hostMeta: { role: 'student' },
  };
  const learnerOpaqueId = server.handle.app.kernel.engine.ensurePrincipalOpaqueId(
    actor.namespaceId,
    actor.principalId,
  ).actorOpaqueId;
  const otherActor = {
    namespaceId: otherStudentIdentity.namespace_id,
    principalId: otherStudent.student.id,
    principalKind: 'human',
    learnerId: otherStudent.student.id,
    auditPurpose: 'student_ai',
    hostMeta: { role: 'student' },
  };

  return {
    req,
    teacherCookie,
    studentCookie,
    otherStudentCookie,
    actor,
    otherActor,
    learnerOpaqueId,
    attemptId: record.attemptId,
    assignmentId: assignment.id,
    runId: attempt.runId,
    nodeId: node.nodeId,
    revision: `${attempt.runId}:${node.nodeId}:${itemRef.itemId}@${itemRef.version}`,
    formalService() {
      return new FormalAiTaskService({
        getDb: () => server.handle.app.kernel.store.db,
        handle: server.handle,
        clock: options.clock,
        cognitiveStore: server.cognitiveStore,
        authorityStore: server.authorityStore,
        resolveActorOpaqueId: (subject) =>
          server.handle.app.kernel.engine.ensurePrincipalOpaqueId(
            subject.namespaceId,
            subject.principalId,
          ).actorOpaqueId,
        authorizeLearningRead: async () => true,
      });
    },
    eraseSubject(eraseOpId) {
      const erasedThroughSeq = server.authorityStore.getLatestErasureSeq() + 1;
      server.authorityStore.acceptErasure({
        eraseOpId,
        namespaceId: actor.namespaceId,
        scope: {
          scope: 'subject',
          learnerOpaqueId,
          erasedThroughSeq,
        },
        baselineParticipants: ['cognitive.db:authoritative'],
        nowMs: Date.parse(NOW),
      });
      const record = server.authorityStore
        .listAllErasures()
        .find((entry) => entry.eraseOpId === eraseOpId);
      assert.ok(record, 'subject erasure must be persisted in the authority ledger');
      server.cognitiveStore.forceApplyErasure(record);
    },
    advanceClock(milliseconds) {
      currentIso = new Date(Date.parse(currentIso) + milliseconds).toISOString();
    },
    restart() {
      server.close();
      server = createOwnClassV3Server(options);
    },
    readTranscript(taskId) {
      return server.cognitiveStore.getChatTranscript(actor.namespaceId, learnerOpaqueId, `ai_task_${taskId}`);
    },
  };
}

function createRequest(f, mutationId = 'formal-create-1') {
  return {
    attemptId: f.attemptId,
    questionId: f.nodeId,
    question: 'Why does this method work?',
    channel: 'mcp',
    materials: { annotation: false, draft: false, formalInk: false },
    mutationId,
  };
}

test('formal AI status is authorized and matches the strict question-scoped contract', async (t) => {
  const f = await fixture(t);
  await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  await f.req(
    f.studentCookie,
    '/api/student/ai/tasks',
    createRequest(f),
    201,
  );

  const status = aiStatusDataSchema.parse(
    await f.req(
      f.studentCookie,
      `/api/student/ai/status?attemptId=${encodeURIComponent(f.attemptId)}&questionId=${encodeURIComponent(f.nodeId)}`,
    ),
  );
  assert.deepEqual(status, {
    resolution: {
      usable: true,
      mode: 'open_study',
      reason: 'teacher_default',
    },
    completed: false,
    channelDefault: 'mcp',
    connectionReady: true,
    firstUseRequired: false,
    taskSummary: { total: 1, active: 1, unreadReplies: 0 },
  });
});

test('formal task creation uses the authorized frozen question projection', async (t) => {
  const f = await fixture(t);
  await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );

  const task = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );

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
});

test('formal tasks and authorized question snapshots are isolated between students', async (t) => {
  const f = await fixture(t);
  await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  const otherConnection = await f.req(
    f.otherStudentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  const task = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );

  const isolatedList = await f.req(
    f.otherStudentCookie,
    '/api/student/ai/tasks',
  );
  assert.deepEqual(isolatedList.tasks, []);
  await f.req(
    f.otherStudentCookie,
    `/api/student/ai/tasks/${task.id}`,
    undefined,
    404,
  );
  await f.req(
    f.otherStudentCookie,
    '/api/student/ai/tasks',
    createRequest(f, 'other-student-create'),
    404,
  );
  await assert.rejects(
    () =>
      f.formalService().claimMcpTask(
        f.otherActor,
        task.id,
        otherConnection.connection.id,
      ),
    (error) => error?.code === 'NOT_FOUND',
  );
});

test('formal task creation rejects a stale question revision', async (t) => {
  const f = await fixture(t);
  await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  await f.req(
    f.studentCookie,
    '/api/student/ai/tasks',
    {
      ...createRequest(f),
      questionRevisionId: `${f.revision}-stale`,
    },
    409,
  );
  assert.deepEqual(
    (await f.req(f.studentCookie, '/api/student/ai/tasks')).tasks,
    [],
  );
});

test('formal task creation is idempotent for one student mutation', async (t) => {
  const f = await fixture(t);
  await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  const first = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );
  const replay = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );
  assert.equal(replay.id, first.id);
  const listed = await f.req(f.studentCookie, '/api/student/ai/tasks');
  assert.deepEqual(listed.tasks.map((task) => task.id), [first.id]);
});

test('formal task detail preserves its original student message and creation fact across restart', async (t) => {
  const f = await fixture(t);
  await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  const task = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );

  const beforeRestart = aiTaskDetailDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`),
  );
  assert.equal(beforeRestart.task.id, task.id);
  assert.deepEqual(
    beforeRestart.messages.map((message) => [message.role, message.contentMd]),
    [['student', 'Why does this method work?']],
  );
  assert.deepEqual(
    beforeRestart.facts.map((fact) => fact.type),
    ['task_created'],
  );

  f.restart();
  const afterRestart = aiTaskDetailDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`),
  );
  assert.deepEqual(afterRestart, beforeRestart);
});

test('subject erasure purges formal task snapshots and remains purged after restart', async (t) => {
  const f = await fixture(t);
  await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  const task = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );

  f.eraseSubject('erase_formal_ai_task');
  assert.deepEqual(
    (await f.req(f.studentCookie, '/api/student/ai/tasks')).tasks,
    [],
  );
  await f.req(
    f.studentCookie,
    `/api/student/ai/tasks/${task.id}`,
    undefined,
    404,
  );

  f.restart();
  assert.equal(f.readTranscript(task.id), null);
  await f.req(f.studentCookie, '/api/student/ai/tasks', undefined, 401);
});

test('MCP claims expose the frozen task context through the formal service', async (t) => {
  const f = await fixture(t);
  const connection = await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  const task = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );
  const service = f.formalService();
  const listed = service.listMcpTasks(f.actor);
  assert.deepEqual(listed.tasks.map((item) => item.taskId), [task.id]);

  const claim = await service.claimMcpTask(
    f.actor,
    task.id,
    connection.connection.id,
  );
  assert.equal(claim.taskId, task.id);
  assert.equal(claim.attemptId, f.attemptId);
  assert.equal(claim.questionId, f.nodeId);
  assert.equal(claim.questionRevisionId, f.revision);
  assert.match(claim.context.stemMd, /What is 1 \+ 1\?/);
  assert.equal(claim.context.referenceAnswerMd, null);
  assert.equal(claim.context.solutionMd, null);
  assert.equal(claim.lease.leaseToken.length > 20, true);
  assert.equal(claim.turnsUsed, 0);

  const detail = aiTaskDetailDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`),
  );
  assert.equal(detail.task.status, 'claimed');
  assert.deepEqual(detail.facts.map((fact) => fact.type), [
    'task_created',
    'dispatched',
  ]);
});

test('an expired MCP lease returns to the discoverable pending queue', async (t) => {
  const f = await fixture(t);
  const connection = await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  const task = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );
  const service = f.formalService();
  await service.claimMcpTask(f.actor, task.id, connection.connection.id);
  f.advanceClock(11 * 60 * 1000);

  assert.deepEqual(
    service.listMcpTasks(f.actor).tasks.map((item) => item.taskId),
    [task.id],
  );
  const detail = aiTaskDetailDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`),
  );
  assert.equal(detail.task.status, 'created');
  assert.deepEqual(detail.task.allowedActions, ['dispatch', 'cancel']);
});

test('MCP reply submission persists one unread assistant message', async (t) => {
  const f = await fixture(t);
  const connection = await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  const task = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );
  const service = f.formalService();
  const claim = await service.claimMcpTask(
    f.actor,
    task.id,
    connection.connection.id,
  );
  const submitted = await service.submitMcpReply(f.actor, {
    taskId: task.id,
    leaseToken: claim.lease.leaseToken,
    replyMarkdown: 'Use the additive identity and combine the two units.',
  });
  assert.equal(submitted.truncated, false);
  assert.equal(submitted.task.status, 'replied');
  assert.equal(submitted.task.hasReply, true);
  assert.equal(submitted.task.replyDeliveredAt, null);
  assert.equal(submitted.message.role, 'assistant');

  const detail = aiTaskDetailDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`),
  );
  assert.deepEqual(
    detail.messages.map((message) => [message.role, message.contentMd]),
    [
      ['student', 'Why does this method work?'],
      ['assistant', 'Use the additive identity and combine the two units.'],
    ],
  );
  assert.deepEqual(detail.facts.map((fact) => fact.type), [
    'task_created',
    'dispatched',
    'reply_received',
  ]);
  assert.deepEqual(
    await f.req(f.studentCookie, '/api/student/ai/queue-summary'),
    { pendingCount: 0, processingCount: 0, unreadReplyCount: 1 },
  );
});

test('MCP reply submission truncates overlong replies with an explicit marker', async (t) => {
  const f = await fixture(t);
  const connection = await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  const task = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );
  const service = f.formalService();
  const claim = await service.claimMcpTask(
    f.actor,
    task.id,
    connection.connection.id,
  );
  const submitted = await service.submitMcpReply(f.actor, {
    taskId: task.id,
    leaseToken: claim.lease.leaseToken,
    replyMarkdown: 'x'.repeat(AI_REPLY_MAX_CHARS + 100),
  });

  assert.equal(submitted.truncated, true);
  assert.equal(submitted.message.contentMd.length, AI_REPLY_MAX_CHARS);
  assert.match(submitted.message.contentMd, /回信超过长度上限，已截断/u);
  const detail = aiTaskDetailDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`),
  );
  assert.equal(detail.messages.at(-1)?.contentMd, submitted.message.contentMd);
});

test('opening a formal reply records one delivery fact and clears the unread count', async (t) => {
  const f = await fixture(t);
  const connection = await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  const task = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );
  const service = f.formalService();
  const claim = await service.claimMcpTask(
    f.actor,
    task.id,
    connection.connection.id,
  );
  await service.submitMcpReply(f.actor, {
    taskId: task.id,
    leaseToken: claim.lease.leaseToken,
    replyMarkdown: 'A persisted reply.',
  });

  const opened = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      `/api/student/ai/tasks/${task.id}/opened`,
      undefined,
      200,
      'POST',
    ),
  );
  assert.equal(opened.replyDeliveredAt, NOW);
  const openedAgain = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      `/api/student/ai/tasks/${task.id}/opened`,
      undefined,
      200,
      'POST',
    ),
  );
  assert.equal(openedAgain.replyDeliveredAt, NOW);
  assert.deepEqual(
    await f.req(f.studentCookie, '/api/student/ai/queue-summary'),
    { pendingCount: 0, processingCount: 0, unreadReplyCount: 0 },
  );
  const detail = aiTaskDetailDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`),
  );
  assert.equal(
    detail.facts.filter((fact) => fact.type === 'reply_delivered').length,
    1,
  );

  f.restart();
  const afterRestart = aiTaskDetailDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`),
  );
  assert.equal(afterRestart.task.replyDeliveredAt, NOW);
  assert.deepEqual(afterRestart.messages, detail.messages);
  assert.deepEqual(afterRestart.facts, detail.facts);
  assert.deepEqual(
    await f.req(f.studentCookie, '/api/student/ai/queue-summary'),
    { pendingCount: 0, processingCount: 0, unreadReplyCount: 0 },
  );
});

test('a replied formal task accepts one idempotent same-task follow-up', async (t) => {
  const f = await fixture(t);
  const connection = await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  const task = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );
  const service = f.formalService();
  const claim = await service.claimMcpTask(
    f.actor,
    task.id,
    connection.connection.id,
  );
  await service.submitMcpReply(f.actor, {
    taskId: task.id,
    leaseToken: claim.lease.leaseToken,
    replyMarkdown: 'First answer.',
  });
  const request = {
    question: 'Can you give one more hint?',
    mutationId: 'followup-1',
  };
  const first = aiTaskFollowupDataSchema.parse(
    await f.req(
      f.studentCookie,
      `/api/student/ai/tasks/${task.id}/followup`,
      request,
    ),
  );
  const replay = aiTaskFollowupDataSchema.parse(
    await f.req(
      f.studentCookie,
      `/api/student/ai/tasks/${task.id}/followup`,
      request,
    ),
  );
  assert.equal(first.task.id, task.id);
  assert.equal(first.task.status, 'created');
  assert.deepEqual(
    first.messages.map((message) => [message.role, message.contentMd]),
    [
      ['student', 'Why does this method work?'],
      ['assistant', 'First answer.'],
      ['student', 'Can you give one more hint?'],
    ],
  );
  assert.deepEqual(replay, first);
  assert.deepEqual(
    service.listMcpTasks(f.actor).tasks.map((item) => item.taskId),
    [task.id],
  );
});

test('formal queue actions cancel and archive without fabricating processing success', async (t) => {
  const f = await fixture(t);
  await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  const task = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );
  const cancelled = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      `/api/student/ai/tasks/${task.id}/cancel`,
      undefined,
      200,
      'POST',
    ),
  );
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.hasReply, false);
  assert.deepEqual(cancelled.allowedActions, ['archive']);
  assert.deepEqual(
    await f.req(f.studentCookie, '/api/student/ai/queue-summary'),
    { pendingCount: 0, processingCount: 0, unreadReplyCount: 0 },
  );

  const archived = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      `/api/student/ai/tasks/${task.id}/archive`,
      undefined,
      200,
      'POST',
    ),
  );
  assert.equal(archived.status, 'cancelled');
  assert.equal(archived.archivedAt, NOW);
  assert.deepEqual(archived.allowedActions, []);
  assert.deepEqual(
    (await f.req(f.studentCookie, '/api/student/ai/tasks?archived=exclude')).tasks,
    [],
  );
  assert.deepEqual(
    (await f.req(f.studentCookie, '/api/student/ai/tasks?archived=only')).tasks.map(
      (item) => item.id,
    ),
    [task.id],
  );
  const detail = aiTaskDetailDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`),
  );
  assert.deepEqual(detail.facts.map((fact) => fact.type), [
    'task_created',
    'cancelled',
    'archived',
  ]);
});

test('a created formal task can rebuild its pending snapshot and replace its first question', async (t) => {
  const f = await fixture(t);
  await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'mcp', isDefault: true },
    201,
  );
  const task = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      '/api/student/ai/tasks',
      createRequest(f),
      201,
    ),
  );
  const updated = aiTaskPublicSchema.parse(
    await f.req(
      f.studentCookie,
      `/api/student/ai/tasks/${task.id}/update-pending`,
      { question: 'Please inspect my newest attempt.' },
    ),
  );
  assert.equal(updated.id, task.id);
  assert.equal(updated.status, 'created');
  assert.equal(updated.question, 'Please inspect my newest attempt.');
  assert.equal(updated.questionRevisionId, f.revision);
  const detail = aiTaskDetailDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}`),
  );
  assert.deepEqual(
    detail.messages.map((message) => [message.role, message.contentMd]),
    [['student', 'Please inspect my newest attempt.']],
  );
  assert.deepEqual(detail.facts.map((fact) => fact.type), ['task_created']);
});

test('after-due formal AI and link sharing both follow the released projection', async (t) => {
  const dueAt = '2026-11-27T17:00:00.000Z';
  const f = await fixture(t, { answerRelease: 'after_due', dueAt });
  const { studentCookie: learner, teacherCookie: teacher } = f;
  assert.equal((await f.req(learner, '/api/student/records')).records[0].answersReleased, false);
  await f.req(teacher, '/api/teacher/ai/settings', { defaultMode: 'guided_only' }, 200, 'PUT');
  await f.req(learner, '/api/student/ai/connections', { channel: 'link', defaultValidHours: 12 }, 201);
  const bootstrap = await f.req(learner, `/api/kernel/runs/${f.runId}/bootstrap`);
  await f.req(learner, `/api/kernel/runs/${f.runId}/commands`, {
    kind: 'submit_delivery', runId: f.runId, nodeId: f.nodeId, operationId: randomUUID(),
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: bootstrap.spec.nodes[0].slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
  });
  await f.req(learner, `/api/student/assignments/${f.assignmentId}/submit`, { runId: f.runId });
  const endpoint = `/api/student/ai/status?attemptId=${f.attemptId}&questionId=${f.nodeId}`;
  const status = await f.req(learner, endpoint);
  assert.equal(status.completed, false);
  assert.equal(status.resolution.mode, 'guided_only');
  const task = await f.req(learner, '/api/student/ai/tasks', { ...createRequest(f, randomUUID()), channel: 'link' }, 201);
  const path = `/api/student/ai/tasks/${task.id}/share`;
  const receipt = await f.req(learner, path, {});
  const share = await f.req('', new URL(receipt.ticketUrl).pathname);
  assert.equal(share.context.referenceAnswerMd, null);
  assert.equal(share.context.solutionMd, null);
  assert.equal((await f.req(learner, path + '/status')).viewCount, 1);
  assert.equal((await f.req(learner, `/api/student/ai/tasks/${task.id}`)).task.status, 'paused');
  assert.equal((await f.req(learner, path, undefined, 200, 'DELETE')).revokedCount, 1);
  await f.req('', new URL(receipt.ticketUrl).pathname, undefined, 404);
  f.advanceClock(3600_001);
  assert.equal((await f.req(learner, endpoint)).completed, true);
  assert.equal((await f.req(learner, endpoint)).resolution.mode, 'open_study');
});

test('the background queue completes both in-app and companion tasks through the guarded provider', async (t) => {
  const { default: https } = await import('node:https');
  const { syncBuiltinESMExports } = await import('node:module');
  const { PassThrough } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const { setTimeout: delay } = await import('node:timers/promises');
  const prompts = [];
  const stub = t.mock.method(https, 'request', (url, options, read) => {
    assert.equal(url.href, 'https://1.1.1.1/v1/chat/completions');
    assert.equal(options.method, 'POST');
    assert.equal(typeof options.lookup, 'function');
    assert.ok(options.signal instanceof AbortSignal);
    return Object.assign(new EventEmitter(), {
      end(payload) {
        prompts.push(JSON.parse(payload).messages[0].content);
        const response = Object.assign(new PassThrough(), { statusCode: 200 });
        read(response);
        response.end(JSON.stringify({ choices: [{ message: { content: 'Verified provider reply' } }] }));
      },
    });
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  const f = await fixture(t);
  const learner = f.studentCookie;
  await f.req(learner, '/api/student/ai/connections', { channel: 'inapp', baseUrl: 'https://1.1.1.1/v1', model: 'fixture', apiKey: 'fixture-provider-secret' }, 201);
  const formal = await f.req(learner, '/api/student/ai/tasks', { ...createRequest(f, randomUUID()), channel: 'inapp' }, 201);
  const companion = await f.req(learner, '/api/student/ai/companion-tasks', { prompt: 'Practice a short explanation.' }, 201);
  f.restart();
  let detail, companionDetail;
  for (let index = 0; index < 50; index++) {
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
  assert.ok(prompts.some(prompt => prompt.includes('Practice a short explanation.')));
});

test('GET /api/student/ai/tasks populates origins across assignment, course, lesson, and wrong sources', async (t) => {
  const { aiTaskListDataSchema } = await import('@tutor/contract');
  const f = await fixture(t);
  const { teacherCookie: teacher, studentCookie: learner } = f;
  await f.req(learner, '/api/student/ai/connections', { channel: 'mcp', isDefault: true }, 201);

  const assignTask = await f.req(learner, '/api/student/ai/tasks', createRequest(f, randomUUID()), 201);
  const assignBoot = await f.req(learner, `/api/kernel/runs/${f.runId}/bootstrap`);
  await f.req(learner, `/api/kernel/runs/${f.runId}/commands`, {
    kind: 'submit_delivery',
    runId: f.runId,
    nodeId: f.nodeId,
    operationId: randomUUID(),
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: assignBoot.spec.nodes[0].slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }],
  });
  await f.req(learner, `/api/student/assignments/${f.assignmentId}/submit`, { runId: f.runId });

  const courseUnit = await f.req(teacher, '/api/teacher/import/commit', {
    markdown: `---\nkind: practice\nunit: "有理数小练"\n---\n\n::::question{id=course_q1 type=choice difficulty=1 knowledge="num"}\n2 + 2 = ?\n- [x] 4\n- [ ] 5\n::::\n`,
  });
  const lessonDoc = await f.req(teacher, '/api/teacher/import/commit', {
    markdown: `---\nkind: lesson\nunit: lesson_origin_unit\n---\n\n# 绝对值讲练\n\n绝对值表示距离。\n\n::::question{id=lesson_q1 type=choice difficulty=1 knowledge="abs"}\n|-3| = ?\n- [x] 3\n- [ ] -3\n::::\n`,
  });
  const course = await f.req(teacher, '/api/teacher/courses', { name: '七年级数学同步课' }, 201);
  const courseId = course.course?.id ?? course.id;
  await f.req(teacher, `/api/teacher/courses/${courseId}/members`, { studentIds: [f.actor.principalId] });
  await f.req(teacher, `/api/teacher/courses/${courseId}/items`, { items: [{ kind: 'unit', refId: courseUnit.unitId }, { kind: 'lecture', refId: lessonDoc.lectures[0].id }] }, 201);

  const courseAttempt = await f.req(learner, `/api/student/courses/${courseId}/units/${courseUnit.unitId}/attempt`, {});
  const courseBoot = await f.req(learner, `/api/kernel/runs/${courseAttempt.runId}/bootstrap`);
  const courseNodeId = courseBoot.spec.nodes[0].nodeId;
  const courseTask = await f.req(learner, '/api/student/ai/tasks', {
    attemptId: courseAttempt.attemptId,
    questionId: courseNodeId,
    question: '课程题求助',
    channel: 'mcp',
    materials: { annotation: false, draft: false, formalInk: false },
    mutationId: randomUUID(),
  }, 201);

  const lessonAttempt = await f.req(learner, `/api/student/lectures/${lessonDoc.lectures[0].id}/lesson/attempt?courseId=${encodeURIComponent(courseId)}`, {});
  const lessonBoot = await f.req(learner, `/api/kernel/runs/${lessonAttempt.runId}/bootstrap`);
  const lessonNodeId = lessonBoot.spec.nodes[0].nodeId;
  const lessonTask = await f.req(learner, '/api/student/ai/tasks', {
    attemptId: lessonAttempt.attemptId,
    questionId: lessonNodeId,
    question: '讲练题求助',
    channel: 'mcp',
    materials: { annotation: false, draft: false, formalInk: false },
    mutationId: randomUUID(),
  }, 201);

  const wrongList = await f.req(learner, '/api/student/wrong-questions');
  assert.ok(wrongList.questions.length >= 1, 'expected at least 1 wrong question');
  const wrongAttempt = await f.req(learner, '/api/student/wrong-practice', {
    operationId: randomUUID(),
    questionIds: [wrongList.questions[0].questionId],
  }, 201);
  const wrongBoot = await f.req(learner, `/api/kernel/runs/${wrongAttempt.runId}/bootstrap`);
  const wrongNodeId = wrongBoot.spec.nodes[0].nodeId;
  const wrongTask = await f.req(learner, '/api/student/ai/tasks', {
    attemptId: wrongAttempt.attemptId,
    questionId: wrongNodeId,
    question: '错题重练求助',
    channel: 'mcp',
    materials: { annotation: false, draft: false, formalInk: false },
    mutationId: randomUUID(),
  }, 201);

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

  const courseOrigin = listed.origins[courseTask.id];
  assert.deepEqual(courseOrigin, {
    sourceType: 'course',
    attemptNo: 1,
    title: '七年级数学同步课',
    unitTitle: '有理数小练',
    assignmentId: null,
    courseId,
    unitId: courseUnit.unitId,
    lectureId: null,
    attemptStatus: 'draft',
    questionNo: 1,
    batch: null,
  });

  const lessonOrigin = listed.origins[lessonTask.id];
  assert.deepEqual(lessonOrigin, {
    sourceType: 'lesson',
    attemptNo: 1,
    title: '绝对值讲练',
    unitTitle: null,
    assignmentId: null,
    courseId,
    unitId: lessonOrigin?.unitId ?? null,
    lectureId: lessonDoc.lectures[0].id,
    attemptStatus: 'draft',
    questionNo: 1,
    batch: null,
  });
  assert.ok(lessonOrigin?.unitId, 'lesson origin must retain linked unitId');

  const wrongOrigin = listed.origins[wrongTask.id];
  assert.deepEqual(wrongOrigin, {
    sourceType: 'wrong',
    attemptNo: 1,
    title: null,
    unitTitle: null,
    assignmentId: null,
    courseId: null,
    unitId: null,
    lectureId: null,
    attemptStatus: 'draft',
    questionNo: 1,
    batch: null,
  });
});

test('per-question material snapshot route returns JSON 404 and claimMcpTask omits unbacked material URLs', async (t) => {
  const f = await fixture(t);
  const connection = await f.req(f.studentCookie, '/api/student/ai/connections', { channel: 'mcp', isDefault: true }, 201);
  const task = await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f, randomUUID()), 201);

  const stored = f.readTranscript(task.id);
  assert.ok(stored);
  const seededContent = {
    ...stored.content,
    task: {
      ...stored.content.task,
      materials: [
        {
          id: '99999999-9999-4999-8999-999999999999',
          taskId: task.id,
          kind: 'formal_ink',
          pageIndex: 0,
          pixelWidth: 800,
          pixelHeight: 600,
          byteSize: 1024,
          hash: 'a'.repeat(64),
          state: 'ready',
          missingReason: null,
        },
      ],
    },
  };
  const service = f.formalService();
  service.deps.cognitiveStore.saveChatTranscript({
    namespaceId: f.actor.namespaceId,
    learnerOpaqueId: f.learnerOpaqueId,
    transcriptId: `ai_task_${task.id}`,
    originErasureSeq: 1,
    content: seededContent,
    createdAt: stored.createdAt,
  });

  const claim = await service.claimMcpTask(f.actor, task.id, connection.connection.id);
  assert.deepEqual(claim.materials, []);

  await f.req('', `/api/student/ai/tasks/${task.id}/materials/0.png`, undefined, 401);
  const notFound = await f.req(f.studentCookie, `/api/student/ai/tasks/${task.id}/materials/0.png`, undefined, 404);
  assert.equal(notFound, undefined);
});

test('concurrent public share views, reply-open receipts, and idempotent follow-ups serialize without conflict', async (t) => {
  const f = await fixture(t);
  await f.req(f.studentCookie, '/api/student/ai/connections', { channel: 'link', defaultValidHours: 24 }, 201);
  const mcpConn = await f.req(f.studentCookie, '/api/student/ai/connections', { channel: 'mcp', isDefault: true }, 201);

  const linkTask = await f.req(
    f.studentCookie,
    '/api/student/ai/tasks',
    { ...createRequest(f, randomUUID()), channel: 'link' },
    201,
  );
  const sharePath = `/api/student/ai/tasks/${linkTask.id}/share`;
  const receipt = await f.req(f.studentCookie, sharePath, { validHours: 24 });
  const publicSharePath = new URL(receipt.ticketUrl).pathname;

  const [shareViewA, shareViewB] = await Promise.all([
    f.req('', publicSharePath),
    f.req('', publicSharePath),
  ]);
  assert.equal(shareViewA.taskId, linkTask.id);
  assert.equal(shareViewB.taskId, linkTask.id);
  const shareStatus = await f.req(f.studentCookie, `${sharePath}/status`);
  assert.equal(shareStatus.viewCount, 2);

  const mcpTask = await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f, randomUUID()), 201);
  const service = f.formalService();
  const claim = await service.claimMcpTask(f.actor, mcpTask.id, mcpConn.connection.id);
  await service.submitMcpReply(
    f.actor,
    {
      taskId: mcpTask.id,
      leaseToken: claim.lease.leaseToken,
      replyMarkdown: 'Step-by-step guidance.',
    },
    mcpConn.connection.id,
  );

  const [openA, openB] = await Promise.all([
    f.req(f.studentCookie, `/api/student/ai/tasks/${mcpTask.id}/opened`, undefined, 200, 'POST'),
    f.req(f.studentCookie, `/api/student/ai/tasks/${mcpTask.id}/opened`, undefined, 200, 'POST'),
  ]);
  assert.equal(openA.replyDeliveredAt, NOW);
  assert.equal(openB.replyDeliveredAt, NOW);
  const afterOpen = aiTaskDetailDataSchema.parse(await f.req(f.studentCookie, `/api/student/ai/tasks/${mcpTask.id}`));
  assert.equal(afterOpen.facts.filter((fact) => fact.type === 'reply_delivered').length, 1);

  const followupPayload = {
    question: 'Could you clarify the second step?',
    mutationId: 'concurrent-followup-same-id',
  };
  const [followupA, followupB] = await Promise.all([
    f.req(f.studentCookie, `/api/student/ai/tasks/${mcpTask.id}/followup`, followupPayload),
    f.req(f.studentCookie, `/api/student/ai/tasks/${mcpTask.id}/followup`, followupPayload),
  ]);
  assert.equal(followupA.task.status, 'created');
  assert.deepEqual(followupB, followupA);
  assert.equal(followupA.messages.filter((msg) => msg.role === 'student').length, 2);
});

test('expired MCP task leases immediately revert to created across queue summary, task list, and detail without steady-state writes', async (t) => {
  const f = await fixture(t);
  const mcpConn = await f.req(f.studentCookie, '/api/student/ai/connections', { channel: 'mcp', isDefault: true }, 201);
  const taskA = await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f, randomUUID()), 201);
  const service = f.formalService();
  await service.claimMcpTask(f.actor, taskA.id, mcpConn.connection.id);

  const updateSpy = t.mock.method(service.deps.cognitiveStore, 'updateChatTranscript');
  t.after(() => updateSpy.mock.restore());
  assert.deepEqual(await f.req(f.studentCookie, '/api/student/ai/queue-summary'), {
    pendingCount: 0,
    processingCount: 1,
    unreadReplyCount: 0,
  });
  assert.equal(updateSpy.mock.callCount(), 0);

  f.advanceClock(15 * 60 * 1000);

  assert.deepEqual(await f.req(f.studentCookie, '/api/student/ai/queue-summary'), {
    pendingCount: 1,
    processingCount: 0,
    unreadReplyCount: 0,
  });
  const listed = await f.req(f.studentCookie, '/api/student/ai/tasks');
  const listedTaskA = listed.tasks.find((item) => item.id === taskA.id);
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
    await f.req(f.studentCookie, `/api/student/ai/tasks/${taskC.id}/update-pending`, {
      question: 'Updated after MCP lease expiration.',
    }),
  );
  assert.equal(rebuilt.status, 'created');
  assert.equal(rebuilt.question, 'Updated after MCP lease expiration.');
});

test('MCP reply submission enforces lease connection ownership and rejects revoked connections while recording late_reply', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'formal-ai-mcp-lease-owner-'));
  const server = createOwnClassV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const setupRes = await server.app.request('http://localhost/api/public/teacher/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ loginName: 'mcp_lease_teacher', password: 'Synthetic-only-123!' }),
  });
  const teacherCookie = setupRes.headers.get('set-cookie').split(';')[0];
  const jsonCall = async (cookie, url, body, expectedStatus = 200, method) => {
    const res = await server.app.request('http://localhost' + url, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'x-portal': cookie.includes('student') ? 'student' : 'teacher',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(res.status, expectedStatus);
    const parsed = await res.json();
    return parsed.data ?? parsed.value;
  };
  const mcpToolCall = async (token, name, args) => {
    const res = await server.app.request('http://localhost/mcp/student', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    return res.text();
  };

  await jsonCall(teacherCookie, '/api/teacher/ai/settings', { defaultMode: 'open_study' }, 200, 'PUT');
  const student = await jsonCall(teacherCookie, '/api/teacher/students', { displayName: 'MCP Student' }, 201);
  const stuLogin = await server.app.request('http://localhost/api/public/s/' + encodeURIComponent(student.linkToken));
  const studentCookie = stuLogin.headers.get('set-cookie').split(';')[0];
  const unit = await jsonCall(teacherCookie, '/api/teacher/import/commit', { markdown });
  const assignment = (
    await jsonCall(
      teacherCookie,
      '/api/teacher/assignments',
      {
        operationId: randomUUID(),
        unitIds: [unit.unitId],
        studentIds: [student.student.id],
        unitGrouping: 'merged',
        allowPerQuestionFeedback: false,
        allowRedo: false,
      },
      201,
    )
  ).assignments[0];
  const attempt = await jsonCall(studentCookie, `/api/student/assignments/${assignment.id}/attempt`, {});
  const boot = await jsonCall(studentCookie, `/api/kernel/runs/${attempt.runId}/bootstrap`);
  const record = (await jsonCall(studentCookie, '/api/student/records')).records[0];
  const nodeId = boot.spec.nodes[0].nodeId;

  const connA = await jsonCall(studentCookie, '/api/student/ai/connections', { channel: 'mcp', isDefault: true }, 201);
  const connB = await jsonCall(studentCookie, '/api/student/ai/connections', { channel: 'mcp' }, 201);

  const task1 = await jsonCall(
    studentCookie,
    '/api/student/ai/tasks',
    {
      attemptId: record.attemptId,
      questionId: nodeId,
      question: 'Check connection binding',
      channel: 'mcp',
      materials: { annotation: false, draft: false, formalInk: false },
      mutationId: randomUUID(),
    },
    201,
  );
  const claim1Text = await mcpToolCall(connA.credential.token, 'claim_ai_task', { taskId: task1.id });
  const lease1 = claim1Text.match(/stai_lease_[A-Za-z0-9_-]+/)?.[0];
  assert.ok(lease1);

  const crossReplyText = await mcpToolCall(connB.credential.token, 'submit_ai_reply', {
    taskId: task1.id,
    leaseToken: lease1,
    replyMarkdown: 'Cross-connection reply should be rejected.',
  });
  assert.match(crossReplyText, /"isError":true/);
  assert.match(crossReplyText, /AI_TASK_CONFLICT/);

  const detail1 = aiTaskDetailDataSchema.parse(await jsonCall(studentCookie, `/api/student/ai/tasks/${task1.id}`));
  assert.equal(detail1.messages.some((m) => m.role === 'assistant'), false);
  assert.ok(detail1.facts.some((fact) => fact.type === 'late_reply'));

  await jsonCall(studentCookie, `/api/student/ai/connections/${connA.connection.id}`, undefined, 200, 'DELETE');
  const postRevokeReplyText = await mcpToolCall(connB.credential.token, 'submit_ai_reply', {
    taskId: task1.id,
    leaseToken: lease1,
    replyMarkdown: 'Revoked connection lease reply should be rejected.',
  });
  assert.match(postRevokeReplyText, /"isError":true/);
  assert.match(postRevokeReplyText, /AI_TASK_CONFLICT/);
});

test('annotation, skill trace, and outbox v2 endpoints reject coerced non-numeric inputs and invalid kernel identifiers', async (t) => {
  const f = await fixture(t);

  await f.req(
    f.studentCookie,
    `/api/v3/annotations/${f.runId}/${f.nodeId}`,
    { expectedRevision: null, mutationId: 'mut_null_rev', draft: { text: 'bad' } },
    400,
  );
  await f.req(
    f.studentCookie,
    `/api/v3/annotations/${f.runId}/${f.nodeId}`,
    { expectedRevision: false, mutationId: 'mut_false_rev', draft: { text: 'bad' } },
    400,
  );
  await f.req(
    f.studentCookie,
    `/api/v3/annotations/invalid%20run!/${f.nodeId}`,
    { expectedRevision: 0, mutationId: 'mut_bad_run', draft: { text: 'bad' } },
    400,
  );

  await f.req(
    f.teacherCookie,
    '/api/v3/cognitive/experiments/exp_validation_1/traces',
    {
      traceId: 'trace_null_score',
      assignmentUnitId: 'unit_1',
      learnerOpaqueId: f.learnerOpaqueId,
      outcomeScore: null,
    },
    400,
  );
  await f.req(
    f.teacherCookie,
    '/api/v3/cognitive/experiments/exp_validation_1/traces',
    {
      traceId: 'trace_empty_score',
      assignmentUnitId: 'unit_1',
      learnerOpaqueId: f.learnerOpaqueId,
      outcomeScore: '',
    },
    400,
  );

  await f.req(f.teacherCookie, '/api/v3/outbox/v2?limit=abc', undefined, 400);
  await f.req(f.teacherCookie, '/api/v3/outbox/v2?limit=0', undefined, 400);
});

test('creating and patching default student AI connections preserves a single default connection', async (t) => {
  const f = await fixture(t);
  const first = await f.req(f.studentCookie, '/api/student/ai/connections', { channel: 'mcp', isDefault: true }, 201);
  const second = await f.req(f.studentCookie, '/api/student/ai/connections', { channel: 'link', defaultValidHours: 12, isDefault: true }, 201);
  const third = await f.req(f.studentCookie, '/api/student/ai/connections', { channel: 'mcp', isDefault: false }, 201);

  await Promise.all([
    f.req(f.studentCookie, `/api/student/ai/connections/${first.connection.id}`, { channel: 'mcp', isDefault: true }, 200, 'PATCH'),
    f.req(f.studentCookie, `/api/student/ai/connections/${second.connection.id}`, { channel: 'link', isDefault: true }, 200, 'PATCH'),
    f.req(f.studentCookie, `/api/student/ai/connections/${third.connection.id}`, { channel: 'mcp', isDefault: true }, 200, 'PATCH'),
  ]);

  const listed = await f.req(f.studentCookie, '/api/student/ai/connections');
  const defaults = listed.connections.filter((conn) => conn.isDefault);
  assert.equal(defaults.length, 1);
});

test('multi-turn pending edit, channel-scoped allowedActions, disallowed queue actions, and policy-tightened resume guards hold', async (t) => {
  const f = await fixture(t);
  const mcpConn = await f.req(f.studentCookie, '/api/student/ai/connections', { channel: 'mcp', isDefault: true }, 201);
  await f.req(f.studentCookie, '/api/student/ai/connections', { channel: 'link', defaultValidHours: 12 }, 201);
  await f.req(
    f.studentCookie,
    '/api/student/ai/connections',
    { channel: 'inapp', baseUrl: 'https://1.1.1.1/v1', model: 'fixture', apiKey: 'fixture-secret' },
    201,
  );

  // F-AI-3 & F-AI-2: channel-scoped allowedActions and strict allowedActions enforcement on link tasks
  const linkCreated = aiTaskPublicSchema.parse(
    await f.req(f.studentCookie, '/api/student/ai/tasks', { ...createRequest(f, randomUUID()), channel: 'link' }, 201),
  );
  assert.deepEqual(linkCreated.allowedActions, ['dispatch', 'share', 'cancel']);
  await f.req(f.studentCookie, `/api/student/ai/tasks/${linkCreated.id}/share`, { validHours: 12 });
  const linkPaused = aiTaskDetailDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${linkCreated.id}`),
  );
  assert.equal(linkPaused.task.status, 'paused');
  assert.deepEqual(linkPaused.task.allowedActions, ['share', 'cancel']);
  await f.req(f.studentCookie, `/api/student/ai/tasks/${linkCreated.id}/resume`, undefined, 409, 'POST');
  await f.req(f.studentCookie, `/api/student/ai/tasks/${linkCreated.id}/retry`, undefined, 409, 'POST');
  await f.req(f.studentCookie, `/api/student/ai/tasks/${linkCreated.id}/archive`, undefined, 409, 'POST');

  // F-AI-1: multi-turn followup -> update-pending edits only trailing pending student message and preserves monotonic timestamps
  const multiTask = aiTaskPublicSchema.parse(
    await f.req(f.studentCookie, '/api/student/ai/tasks', createRequest(f, randomUUID()), 201),
  );
  assert.deepEqual(multiTask.allowedActions, ['dispatch', 'cancel']);
  const service = f.formalService();
  f.advanceClock(10_000);
  const claim1 = await service.claimMcpTask(f.actor, multiTask.id, mcpConn.connection.id);
  f.advanceClock(10_000);
  await service.submitMcpReply(
    f.actor,
    { taskId: multiTask.id, leaseToken: claim1.lease.leaseToken, replyMarkdown: 'First turn guidance.' },
    mcpConn.connection.id,
  );
  f.advanceClock(10_000);
  const followed = aiTaskFollowupDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${multiTask.id}/followup`, {
      question: 'Initial follow-up draft',
      mutationId: 'followup-edit-guard',
    }),
  );
  const lockedTurn0 = structuredClone(followed.messages[0]);
  const lockedTurn1 = structuredClone(followed.messages[1]);

  f.advanceClock(10_000);
  const edited = aiTaskPublicSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${multiTask.id}/update-pending`, {
      question: 'Refined second-turn follow-up question',
    }),
  );
  assert.equal(edited.question, 'Refined second-turn follow-up question');
  const afterEdit = aiTaskDetailDataSchema.parse(
    await f.req(f.studentCookie, `/api/student/ai/tasks/${multiTask.id}`),
  );
  assert.equal(afterEdit.messages.length, 3);
  assert.deepEqual(afterEdit.messages[0], lockedTurn0);
  assert.deepEqual(afterEdit.messages[1], lockedTurn1);
  assert.equal(afterEdit.messages[2].role, 'student');
  assert.equal(afterEdit.messages[2].contentMd, 'Refined second-turn follow-up question');
  assert.ok(Date.parse(afterEdit.messages[0].createdAt) <= Date.parse(afterEdit.messages[1].createdAt));
  assert.ok(Date.parse(afterEdit.messages[1].createdAt) <= Date.parse(afterEdit.messages[2].createdAt));

  // F-AI-4: tightening open_study -> guided_only blocks multi-turn pending edit and blocks resume after Worker pause
  await f.req(f.teacherCookie, '/api/teacher/ai/settings', { defaultMode: 'guided_only' }, 200, 'PUT');
  await f.req(
    f.studentCookie,
    `/api/student/ai/tasks/${multiTask.id}/update-pending`,
    { question: 'Should be blocked under guided_only' },
    403,
  );

  // Switch back to open_study to create an inapp multi-turn conversation, then tighten to guided_only and verify Worker pause + resume 403
  const { default: https } = await import('node:https');
  const { syncBuiltinESMExports } = await import('node:module');
  const { PassThrough } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const httpsStub = t.mock.method(https, 'request', (_url, _options, read) =>
    Object.assign(new EventEmitter(), {
      end() {
        const response = Object.assign(new PassThrough(), { statusCode: 200 });
        read(response);
        response.end(JSON.stringify({ choices: [{ message: { content: 'Open study turn-1 reply.' } }] }));
      },
    }),
  );
  syncBuiltinESMExports();
  t.after(() => {
    httpsStub.mock.restore();
    syncBuiltinESMExports();
  });

  await f.req(f.teacherCookie, '/api/teacher/ai/settings', { defaultMode: 'open_study' }, 200, 'PUT');
  const inappTask = aiTaskPublicSchema.parse(
    await service.createTask(f.actor, { ...createRequest(f, randomUUID()), channel: 'inapp' }),
  );
  assert.deepEqual(inappTask.allowedActions, ['dispatch', 'cancel']);
  await service.consumeInappTask(f.actor, inappTask.id, new AbortController().signal);
  await service.followupTask(f.actor, inappTask.id, {
    question: 'Second turn before policy tightens',
    mutationId: 'inapp-fu-policy',
  });
  await f.req(f.teacherCookie, '/api/teacher/ai/settings', { defaultMode: 'guided_only' }, 200, 'PUT');
  await service.consumeInappTask(f.actor, inappTask.id, new AbortController().signal);

  const listedAfterTighten = await f.req(f.studentCookie, '/api/student/ai/tasks');
  assert.equal(listedAfterTighten.tasks.find((item) => item.id === inappTask.id)?.status, 'paused');
  await f.req(f.studentCookie, `/api/student/ai/tasks/${inappTask.id}`, undefined, 403);
  await f.req(f.studentCookie, `/api/student/ai/tasks/${inappTask.id}/resume`, undefined, 403, 'POST');
});
