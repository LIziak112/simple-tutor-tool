import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import { aiTaskListDataSchema } from '@tutor/contract';

test('Legacy Portal -> Plane 2 Migration E2E: /api/student/ai/companion-tasks persists exclusively to cognitive.db (0 rows in kernel.db), purges on subject erasure, and OwnClassKernelClient Plane 2 SDK works end-to-end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-portal-p2-'));
  const srv = createOwnClassV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    clock: { nowIso: () => '2026-11-26T00:00:00.000Z' },
    adminPrincipalIds: ['teacher_admin'],
  });

  try {
    const tSess = srv.sessionStore.createSession({
      subjectType: 'teacher',
      subjectId: 'teacher_admin',
      namespaceId: 'default',
      nowIso: '2026-11-26T00:00:00.000Z',
    });
    const sSess = srv.sessionStore.createSession({
      subjectType: 'student',
      subjectId: 'student_ai_mig',
      namespaceId: 'default',
      nowIso: '2026-11-26T00:00:00.000Z',
    });

    const teacherHeaders = {
      cookie: `tutor_session=${tSess.token}`,
      'content-type': 'application/json',
      'x-portal': 'teacher',
    };
    const studentHeaders = {
      cookie: `tutor_student_session=${sSess.token}`,
      'content-type': 'application/json',
      'x-portal': 'student',
    };

    // 1. Legacy Student AI Tasks API: create -> list -> get -> queue-summary -> mark opened
    const createRes = await srv.app.request('/api/student/ai/companion-tasks', {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ prompt: '请解释二次函数顶点式' }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()).data;
    assert.equal(created.status, 'queued');
    assert.equal(created.prompt, '请解释二次函数顶点式');

    // Verify legacy kernel.db host_student_ai_tasks table has been retired completely!
    const legacyTable = srv.handle.app.kernel.store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_student_ai_tasks'")
      .get();
    assert.equal(legacyTable, undefined);

    // Verify list, get-by-id, queue-summary, and opened all work from cognitive.db
    const listJson = await (await srv.app.request('/api/student/ai/companion-tasks', { method: 'GET', headers: studentHeaders })).json();
    assert.equal(listJson.ok, true);
    assert.equal(listJson.data.tasks.length, 1);
    assert.equal(listJson.data.tasks[0].id, created.id);

    const summaryJson = await (await srv.app.request('/api/student/ai/queue-summary', { method: 'GET', headers: studentHeaders })).json();
    assert.equal(summaryJson.ok, true);
    assert.deepEqual(summaryJson.data, { pendingCount: 1, processingCount: 0, unreadReplyCount: 0 });

    const openRes = await srv.app.request(`/api/student/ai/companion-tasks/${created.id}/opened`, { method: 'POST', headers: studentHeaders });
    assert.equal(openRes.status, 200);

    const detailJson = await (await srv.app.request(`/api/student/ai/companion-tasks/${created.id}`, { method: 'GET', headers: studentHeaders })).json();
    assert.equal(detailJson.ok, true);
    assert.equal(detailJson.data.openedAt, '2026-11-26T00:00:00.000Z');

    // 2. OwnClassKernelClient Plane 2 SDK end-to-end check
    const sdk = new OwnClassKernelClient({
      baseUrl: 'http://localhost',
      headers: { cookie: `tutor_student_session=${sSess.token}`, 'x-portal': 'student' },
      fetchImpl: (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const reqPath = url.startsWith('http://localhost') ? url.slice('http://localhost'.length) : url;
        return Promise.resolve(srv.app.request(reqPath, init));
      },
    });

    const saveChat = await sdk.saveCognitiveChat('sdk_chat_1', { turns: [{ role: 'student', text: 'hello plane 2' }] });
    assert.equal(saveChat.ok, true);
    const learnerOpaqueId = saveChat.value.learnerOpaqueId;

    const readChat = await sdk.getCognitiveChat('sdk_chat_1');
    assert.equal(readChat.ok, true);
    assert.equal(readChat.value.content.turns[0].text, 'hello plane 2');

    const memRes = await sdk.getCognitiveMemories();
    assert.equal(memRes.ok, true);
    assert.equal(memRes.value.learnerOpaqueId, learnerOpaqueId);

    // Companion prompts and formal attempt/question tasks share storage, not API DTOs.
    // A mixed student must receive strict formal pages from /tasks and only generic
    // prompts from /companion-tasks; neither projection may fabricate or leak fields.
    const formalTask = {
      id: '11111111-1111-4111-8111-111111111111',
      attemptId: '22222222-2222-4222-8222-222222222222',
      questionId: 'q-formal',
      questionRevisionId: 'revision-formal',
      channel: 'inapp',
      status: 'created',
      modeAtSend: 'open_study',
      question: '正式题目任务',
      beforeSubmit: true,
      contextVersion: 'context-formal',
      snapshotAt: '2026-11-26T00:00:00.000Z',
      hasReply: false,
      replyDeliveredAt: null,
      errorText: null,
      retryCount: 0,
      archivedAt: null,
      allowedActions: [],
      materials: [],
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:00:00.000Z',
    };
    srv.cognitiveStore.saveChatTranscript({
      transcriptId: `ai_task_${formalTask.id}`,
      namespaceId: 'default',
      learnerOpaqueId,
      originErasureSeq: srv.authorityStore.getLatestErasureSeq() + 1,
      content: formalTask,
      createdAt: formalTask.createdAt,
    });
    const formalDefault = await (await srv.app.request('/api/student/ai/tasks', {
      method: 'GET', headers: studentHeaders,
    })).json();
    assert.deepEqual(aiTaskListDataSchema.parse(formalDefault.data).tasks, [formalTask]);
    const formalPage = await (await srv.app.request('/api/student/ai/tasks?limit=1', {
      method: 'GET', headers: studentHeaders,
    })).json();
    assert.deepEqual(aiTaskListDataSchema.parse(formalPage.data).tasks, [formalTask]);
    const companionAfterFormal = await (await srv.app.request('/api/student/ai/companion-tasks', {
      method: 'GET', headers: studentHeaders,
    })).json();
    assert.equal(companionAfterFormal.data.tasks.length, 1);
    assert.equal(companionAfterFormal.data.tasks[0].id, created.id);

    // 3. Subject erasure purges BOTH legacy /api/student/ai/companion-tasks AND Plane 2 SDK chats!
    const eraseRes = await srv.app.request('/api/v3/authority/erasure', {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({
        eraseOpId: 'erase_ai_mig_1',
        scope: { scope: 'subject', learnerOpaqueId },
      }),
    });
    assert.equal(eraseRes.status, 200);

    const listAfterErase = await srv.app.request('/api/student/ai/companion-tasks', { method: 'GET', headers: studentHeaders });
    assert.equal(listAfterErase.status, 401);
    assert.deepEqual(srv.cognitiveStore.listChatTranscripts('default', learnerOpaqueId), []);

    const chatAfterErase = await sdk.getCognitiveChat('sdk_chat_1');
    assert.equal(chatAfterErase.ok, false);
    assert.equal(chatAfterErase.error.code, 'UNAUTHORIZED');
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
