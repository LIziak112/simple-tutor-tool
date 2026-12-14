import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import {
  aiTaskDetailDataSchema,
  teacherAttemptAiHelpDataSchema,
  teacherAttemptDetailDataSchema,
} from '@tutor/contract';
import { deriveAiHelpCategoryLabel } from '../dist/formal-ai-task-service.js';
import { createV3TestServer } from '../../../tests/harness/in-process-v3-server.mjs';

const INITIAL_ISO = '2026-12-13T08:00:00.000Z';
const PUBLIC_TEST_PROVIDER_URL = 'https://93.184.216.34/v1';
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const SAMPLE_MD = `---
kind: practice
unit: wave3a_ai_help_unit
title: Wave 3A 教师端 AI 求助审阅联调卷
---

::::question{id=w3a_q1 type=choice difficulty=2 knowledge="导数"}
已知 $f(x) = x^2 + 1$，则 $f(1)$ 的值为：
- [x] 2
- [ ] 3

:::solution
代入 $x = 1$ 得 $1 + 1 = 2$。
:::
::::

::::question{id=w3a_q2 type=choice difficulty=2 knowledge="一次函数"}
已知 $g(x) = 2x$，则 $g(3)$ 的值为：
- [x] 6
- [ ] 5

:::solution
代入 $x = 3$ 得 $2 \\times 3 = 6$。
:::
::::
`;

function makePngChunk(type, payload) {
  const buf = Buffer.allocUnsafe(12 + payload.length);
  buf.writeUInt32BE(payload.length, 0);
  buf.write(type, 4, 4, 'latin1');
  payload.copy(buf, 8);
  buf.writeUInt32BE(crc32(buf.subarray(4, 8 + payload.length)), 8 + payload.length);
  return buf;
}

function buildValidRgbPng(width, height) {
  const rowBytes = width * 3;
  const stride = rowBytes + 1;
  const raw = Buffer.alloc(height * stride, 0);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let i = 0; i < rowBytes; i += 1) {
      raw[rowStart + 1 + i] = (y * 17 + i * 31) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function stubHttpsProvider(t, handler) {
  const stub = t.mock.method(https, 'request', (url, options, onResponse) => {
    const reqStream = new EventEmitter();
    return Object.assign(reqStream, {
      end(payload) {
        const parsedBody = typeof payload === 'string' && payload.length > 0 ? JSON.parse(payload) : null;
        const decision = handler({ url: String(url), options, body: parsedBody });
        const response = Object.assign(new PassThrough(), { statusCode: decision.status ?? 200 });
        onResponse(response);
        response.end(JSON.stringify(decision.json));
      },
    });
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
}

async function waitForTaskReplied(jsonReq, cookie, taskId) {
  for (let i = 0; i < 80; i += 1) {
    const detail = aiTaskDetailDataSchema.parse(
      await jsonReq(cookie, `/api/student/ai/tasks/${taskId}`),
    );
    if (detail.task.status === 'replied') return detail;
    await delay(20);
  }
  assert.fail(`AI task ${taskId} did not reach replied status in time`);
}

test('deriveAiHelpCategoryLabel server heuristic classifies plain-Chinese student AI help intent and phase', () => {
  assert.equal(
    deriveAiHelpCategoryLabel({ prompt: '提示一下切入点，先别给答案', beforeSubmit: true }),
    '思路引导',
  );
  assert.equal(
    deriveAiHelpCategoryLabel({ prompt: '导数的几何意义概念和定义是什么？', beforeSubmit: true }),
    '概念追问',
  );
  assert.equal(
    deriveAiHelpCategoryLabel({ prompt: '检查我上面的手写推导对不对', beforeSubmit: true }),
    '步骤核查',
  );
  assert.equal(
    deriveAiHelpCategoryLabel({ prompt: '为什么我的解法不对？总结易错点', beforeSubmit: false }),
    '错因复盘',
  );
});

test('E-M4 & PR-2: Teacher per-attempt AI help endpoint returns categorized turns & PNG materials, enforces O(1) 404 cross-tenant firewall (0 cross-namespace rows scanned), and gates personal accounts on unsettled runs', async (t) => {
  let replyCallCount = 0;
  stubHttpsProvider(t, () => {
    replyCallCount += 1;
    const replyContent =
      replyCallCount === 1
        ? '先核对你的第一步代入：$f(1) = 1^2 + 1 = 2$。'
        : '切入点：把自变量 $x=1$ 直接替换进解析式求值即可。';
    return {
      status: 200,
      json: { choices: [{ message: { content: replyContent } }] },
    };
  });

  let nowMs = Date.parse(INITIAL_ISO);
  const clock = {
    nowIso: () => new Date(nowMs).toISOString(),
    monotonicMs: () => nowMs,
  };
  const srv = createV3TestServer({ prefix: 'wave3a-teacher-ai-help-', clock });
  await srv.restart();
  t.after(() => srv.dispose());

  async function rawFetch(cookie, url, { method = 'GET', body, portal } = {}) {
    const inferredPortal =
      portal ?? (cookie.includes('student') ? 'student' : 'teacher');
    return srv.fetch(url, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        'x-portal': inferredPortal,
      },
      ...(body !== undefined ? { body } : {}),
    });
  }

  async function jsonReq(cookie, url, data, expectedStatus = 200, method) {
    const res = await rawFetch(cookie, url, {
      method: method ?? (data === undefined ? 'GET' : 'POST'),
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    const text = await res.text();
    const parsed = JSON.parse(text);
    assert.equal(res.status, expectedStatus, `${url} -> ${res.status}: ${text}`);
    return parsed.data ?? parsed.value;
  }

  // 1. Setup Teacher A (also instance admin) + create Teacher B in an isolated namespace
  const setupRes = await rawFetch('', '/api/public/teacher/setup', {
    method: 'POST',
    body: JSON.stringify({
      loginName: 'teacher_alpha',
      password: 'Synthetic-Only-Password-123!',
    }),
  });
  assert.equal(setupRes.status, 201);
  const teacherACookie = setupRes.headers.get('set-cookie').split(';')[0];

  await jsonReq(
    teacherACookie,
    '/api/admin/teachers',
    {
      loginName: 'teacher_beta',
      password: 'Synthetic-Only-Password-456!',
    },
    201,
  );
  const loginTeacherB = await rawFetch('', '/api/public/teacher/login', {
    method: 'POST',
    body: JSON.stringify({
      loginName: 'teacher_beta',
      password: 'Synthetic-Only-Password-456!',
    }),
  });
  assert.equal(loginTeacherB.status, 200);
  const teacherBCookie = loginTeacherB.headers.get('set-cookie').split(';')[0];

  // Enable open_study AI help for Teacher A's class
  const aiSettings = await jsonReq(teacherACookie, '/api/teacher/ai/settings');
  await jsonReq(
    teacherACookie,
    '/api/teacher/ai/settings',
    {
      baseUpdatedAt: aiSettings.updatedAt,
      defaultMode: 'open_study',
    },
    200,
    'PUT',
  );

  // 2. Create Student A & Student B under Teacher A
  const studentA = await jsonReq(
    teacherACookie,
    '/api/teacher/students',
    { displayName: '林晓' },
    201,
  );
  const studentB = await jsonReq(
    teacherACookie,
    '/api/teacher/students',
    { displayName: '周桐' },
    201,
  );
  const loginA = await rawFetch('', `/api/public/s/${encodeURIComponent(studentA.linkToken)}`);
  const loginB = await rawFetch('', `/api/public/s/${encodeURIComponent(studentB.linkToken)}`);
  const studentACookie = loginA.headers.get('set-cookie').split(';')[0];
  const studentBCookie = loginB.headers.get('set-cookie').split(';')[0];

  // 3. Import unit, assign to Student A, start attempt
  const imported = await jsonReq(teacherACookie, '/api/teacher/import/commit', {
    markdown: SAMPLE_MD,
  });
  const createdAssignments = await jsonReq(
    teacherACookie,
    '/api/teacher/assignments',
    {
      operationId: randomUUID(),
      unitIds: [imported.unitId],
      studentIds: [studentA.student.id],
      unitGrouping: 'merged',
      allowPerQuestionFeedback: true,
      allowRedo: false,
    },
    201,
  );
  const assignment = createdAssignments.assignments[0];
  const attempt = await jsonReq(
    studentACookie,
    `/api/student/assignments/${assignment.id}/attempt`,
    {},
  );
  const bootstrap = await jsonReq(
    studentACookie,
    `/api/kernel/runs/${attempt.runId}/bootstrap`,
  );
  const records = (await jsonReq(studentACookie, '/api/student/records')).records;
  const attemptId = records[0].attemptId;
  const q1Id = bootstrap.spec.nodes[0].nodeId;
  const q2Id = bootstrap.spec.nodes[1].nodeId;

  // 4. Configure Student A's in-app AI connection, create task with attached draft PNG + follow-up
  await jsonReq(
    studentACookie,
    '/api/student/ai/connections',
    {
      channel: 'inapp',
      baseUrl: PUBLIC_TEST_PROVIDER_URL,
      model: 'gpt-4o-mini',
      apiKey: 'sk-synthetic-test-key-123456',
      isDefault: true,
    },
    201,
  );

  const pngBytes = buildValidRgbPng(32, 24);
  const createdTask = await jsonReq(
    studentACookie,
    '/api/student/ai/tasks',
    {
      mutationId: `mut_w3a_${randomUUID()}`,
      attemptId,
      questionId: q1Id,
      channel: 'inapp',
      question: '检查我上面的手写推导对不对',
      materials: { annotation: false, draft: true, formalInk: false },
    },
    201,
  );

  await jsonReq(
    studentACookie,
    `/api/student/ai/tasks/${createdTask.id}/materials`,
    {
      items: [
        {
          kind: 'draft',
          pageIndex: 0,
          pixelWidth: 32,
          pixelHeight: 24,
          pngBase64: `data:image/png;base64,${pngBytes.toString('base64')}`,
        },
      ],
      finalize: true,
    },
    200,
  );

  await waitForTaskReplied(jsonReq, studentACookie, createdTask.id);
  nowMs += 5_000;

  await jsonReq(
    studentACookie,
    `/api/student/ai/tasks/${createdTask.id}/followup`,
    {
      mutationId: `mut_w3a_followup_${randomUUID()}`,
      question: '提示一下切入点思路，先别给答案',
    },
    200,
  );
  await waitForTaskReplied(jsonReq, studentACookie, createdTask.id);

  // 5. Verify owning Teacher A reads AI help details by attemptId and by runId
  const teacherHelp = teacherAttemptAiHelpDataSchema.parse(
    await jsonReq(
      teacherACookie,
      `/api/teacher/attempts/${encodeURIComponent(attemptId)}/ai-help?questionId=${encodeURIComponent(q1Id)}`,
    ),
  );
  assert.equal(teacherHelp.attemptId, attemptId);
  assert.equal(teacherHelp.runId, attempt.runId);
  assert.equal(teacherHelp.questionId, q1Id);
  assert.equal(teacherHelp.tasks.length, 1);

  const [taskItem] = teacherHelp.tasks;
  assert.equal(taskItem.questionId, q1Id);
  assert.equal(taskItem.channel, 'inapp');
  assert.equal(taskItem.categoryLabel, '步骤核查');
  assert.equal(taskItem.turns.length, 2);
  assert.equal(taskItem.turns[0].categoryLabel, '步骤核查');
  assert.equal(taskItem.turns[0].studentPromptMd, '检查我上面的手写推导对不对');
  assert.match(taskItem.turns[0].aiReplyMd ?? '', /先核对你的第一步代入/);
  assert.ok(taskItem.turns[0].completedAt);

  assert.equal(taskItem.turns[1].categoryLabel, '思路引导');
  assert.equal(taskItem.turns[1].studentPromptMd, '提示一下切入点思路，先别给答案');
  assert.match(taskItem.turns[1].aiReplyMd ?? '', /切入点/);
  assert.ok(taskItem.turns[1].completedAt);

  assert.equal(taskItem.materials.length, 1);
  const [material] = taskItem.materials;
  assert.equal(material.kind, 'draft');
  assert.equal(material.state, 'ready');
  assert.ok(material.imageUrl);

  // Question 2 has zero AI help turns
  const q2Help = teacherAttemptAiHelpDataSchema.parse(
    await jsonReq(
      teacherACookie,
      `/api/teacher/attempts/${encodeURIComponent(attempt.runId)}/ai-help?questionId=${encodeURIComponent(q2Id)}`,
    ),
  );
  assert.equal(q2Help.tasks.length, 0);

  // Owning Teacher A can fetch the attached PNG material image directly
  const matRes = await rawFetch(teacherACookie, material.imageUrl);
  assert.equal(matRes.status, 200);
  assert.equal(matRes.headers.get('content-type'), 'image/png');
  const downloadedBytes = Buffer.from(await matRes.arrayBuffer());
  assert.deepEqual(downloadedBytes, pngBytes);

  // Server-projected authoritativeScore is populated on GET /api/teacher/attempts/:id
  const teacherDetail = teacherAttemptDetailDataSchema.parse(
    await jsonReq(teacherACookie, `/api/teacher/attempts/${encodeURIComponent(attemptId)}`),
  );
  assert.deepEqual(teacherDetail.questions[0].authoritativeScore, {
    earned: null,
    max: 1,
    verdictLabel: '未交卷',
  });

  // 6. Strict ACL & tenant firewall checks:
  //    anonymous -> 401; Student A / Student B -> 403; cross-namespace Teacher B -> 404 ATTEMPT_NOT_FOUND
  //    (matching GET /api/teacher/attempts/:id with 0 cross-namespace rows scanned!)
  const anonJsonRes = await rawFetch('', `/api/teacher/attempts/${attemptId}/ai-help`);
  assert.equal(anonJsonRes.status, 401);
  const anonPngRes = await rawFetch('', material.imageUrl);
  assert.equal(anonPngRes.status, 401);

  for (const stuCookie of [studentACookie, studentBCookie]) {
    const stuJsonRes = await rawFetch(
      stuCookie,
      `/api/teacher/attempts/${attemptId}/ai-help`,
      { portal: 'teacher' },
    );
    assert.equal(stuJsonRes.status, 403);

    const stuPngRes = await rawFetch(stuCookie, material.imageUrl, {
      portal: 'teacher',
    });
    assert.equal(stuPngRes.status, 403);
  }

  const engine = srv.instance().handle.app.kernel.engine;
  const readRunAnchorsSpy = t.mock.method(engine, 'readRunAnchors');
  const otherTeacherAttemptDetail = await rawFetch(
    teacherBCookie,
    `/api/teacher/attempts/${attemptId}`,
  );
  assert.equal(otherTeacherAttemptDetail.status, 404);

  readRunAnchorsSpy.mock.resetCalls();
  const otherTeacherJsonByUuid = await rawFetch(
    teacherBCookie,
    `/api/teacher/attempts/${attemptId}/ai-help`,
  );
  assert.equal(otherTeacherJsonByUuid.status, otherTeacherAttemptDetail.status);
  assert.equal(otherTeacherJsonByUuid.status, 404);
  assert.equal((await otherTeacherJsonByUuid.json()).error, 'ATTEMPT_NOT_FOUND');
  for (const call of readRunAnchorsSpy.mock.calls) {
    assert.notEqual(call.arguments[0], undefined, 'must never scan unscoped namespaces');
  }
  assert.ok(
    readRunAnchorsSpy.mock.calls.length <= 1,
    `expected <= 1 scoped readRunAnchors call, got ${readRunAnchorsSpy.mock.calls.length}`,
  );

  readRunAnchorsSpy.mock.resetCalls();
  const otherTeacherJsonByRunId = await rawFetch(
    teacherBCookie,
    `/api/teacher/attempts/${attempt.runId}/ai-help`,
  );
  assert.equal(otherTeacherJsonByRunId.status, 404);
  assert.equal((await otherTeacherJsonByRunId.json()).error, 'ATTEMPT_NOT_FOUND');
  assert.equal(readRunAnchorsSpy.mock.calls.length, 0, 'run_<N> cross-tenant lookup must scan 0 rows');

  const otherTeacherPng = await rawFetch(teacherBCookie, material.imageUrl);
  assert.equal(otherTeacherPng.status, 404);
  assert.equal((await otherTeacherPng.json()).error, 'ATTEMPT_NOT_FOUND');
  readRunAnchorsSpy.mock.restore();

  // Non-existent attempt returns 404 for authenticated teacher
  const missingAttemptRes = await rawFetch(
    teacherACookie,
    '/api/teacher/attempts/00000000-0000-4000-8000-000000000099/ai-help',
  );
  assert.equal(missingAttemptRes.status, 404);

  // 7. Personal account holding tutor_session is blocked (403) on unsettled run, allowed (200) once settled
  await jsonReq(
    teacherACookie,
    '/api/admin/settings',
    { allowRegistration: true, personalInviteCode: 'PR2-PERSONAL-CODE' },
    200,
    'PATCH',
  );
  const personalRegRes = await rawFetch('', '/api/public/personal/register', {
    method: 'POST',
    body: JSON.stringify({
      loginName: 'personal_pr2_user',
      password: 'Synthetic-Only-Password-789!',
      inviteCode: 'PR2-PERSONAL-CODE',
    }),
  });
  assert.equal(personalRegRes.status, 201);
  const personalCookies = personalRegRes.headers.getSetCookie().map((h) => h.split(';')[0]);
  const personalTeacherCookie = personalCookies[0];
  const personalStudentCookie = personalCookies[1];
  const personalRegData = (await personalRegRes.json()).data;

  const personalUnit = await jsonReq(personalTeacherCookie, '/api/teacher/import/commit', {
    markdown: SAMPLE_MD,
  });
  const personalAssignResp = await jsonReq(
    personalTeacherCookie,
    '/api/teacher/assignments',
    {
      operationId: randomUUID(),
      unitIds: [personalUnit.unitId],
      studentIds: [personalRegData.student.id],
      unitGrouping: 'merged',
      allowPerQuestionFeedback: false,
      allowRedo: false,
    },
    201,
  );
  const personalAssignment = personalAssignResp.assignments[0];
  const personalAttempt = await jsonReq(
    personalStudentCookie,
    `/api/student/assignments/${personalAssignment.id}/attempt`,
    {},
  );
  const unsettledPersonalAiHelp = await rawFetch(
    personalTeacherCookie,
    `/api/teacher/attempts/${encodeURIComponent(personalAttempt.runId)}/ai-help`,
    { portal: 'teacher' },
  );
  assert.equal(unsettledPersonalAiHelp.status, 403);

  const personalBoot = await jsonReq(
    personalStudentCookie,
    `/api/kernel/runs/${personalAttempt.runId}/bootstrap`,
  );
  for (const node of personalBoot.spec.nodes) {
    await jsonReq(personalStudentCookie, `/api/kernel/runs/${personalAttempt.runId}/commands`, {
      kind: 'submit_delivery',
      operationId: `op_p_${randomUUID()}`,
      runId: personalAttempt.runId,
      nodeId: node.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
    });
  }
  await jsonReq(
    personalStudentCookie,
    `/api/student/assignments/${personalAssignment.id}/submit`,
    { runId: personalAttempt.runId },
  );
  const settledPersonalAiHelp = await rawFetch(
    personalTeacherCookie,
    `/api/teacher/attempts/${encodeURIComponent(personalAttempt.runId)}/ai-help`,
    { portal: 'teacher' },
  );
  assert.equal(settledPersonalAiHelp.status, 200);
});
