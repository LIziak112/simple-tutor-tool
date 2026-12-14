import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import {
  aiTaskDetailDataSchema,
  teacherAttemptAiHelpDataSchema,
} from '@tutor/contract';
import { createV3TestServer } from '../../../tests/harness/in-process-v3-server.mjs';

const INITIAL_ISO = '2026-12-13T09:00:00.000Z';
const PUBLIC_TEST_PROVIDER_URL = 'https://93.184.216.34/v1';
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const UNIT_MD = `---
kind: practice
unit: interrogate_w3_unit
title: Wave 3 对抗审计练习单元
---

::::question{id=iw3_q1 type=choice difficulty=2 knowledge="函数"}
已知 $f(x) = x + 2$，则 $f(3)$ 的值为：
- [x] 5
- [ ] 6

:::solution
$3 + 2 = 5$。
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

function buildValidRgbPng(width, height, seed = 1) {
  const rowBytes = width * 3;
  const stride = rowBytes + 1;
  const raw = Buffer.alloc(height * stride, 0);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let i = 0; i < rowBytes; i += 1) {
      raw[rowStart + 1 + i] = (seed * 53 + y * 17 + i * 31) & 0xff;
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

test('Interrogate W3 Server: E-M4 cross-attempt/cross-tenant taskId IDOR, path traversal, and course/wrong runId vs attemptId parity', async (t) => {
  stubHttpsProvider(t, () => ({
    status: 200,
    json: { choices: [{ message: { content: 'AI 辅导回复内容。' } }] },
  }));

  let nowMs = Date.parse(INITIAL_ISO);
  const clock = {
    nowIso: () => new Date(nowMs).toISOString(),
    monotonicMs: () => nowMs,
  };
  const srv = createV3TestServer({ prefix: 'interrogate-w3-srv-', clock });
  await srv.restart();
  t.after(() => srv.dispose());

  async function rawFetch(cookie, url, { method = 'GET', body, portal } = {}) {
    const inferredPortal = portal ?? (cookie.includes('student') ? 'student' : 'teacher');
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

  // 1. Setup Teacher A + Teacher B
  const setupRes = await rawFetch('', '/api/public/teacher/setup', {
    method: 'POST',
    body: JSON.stringify({
      loginName: 't_alpha_iw3',
      password: 'Synthetic-Only-Password-123!',
    }),
  });
  assert.equal(setupRes.status, 201);
  const teacherACookie = setupRes.headers.get('set-cookie').split(';')[0];

  await jsonReq(
    teacherACookie,
    '/api/admin/teachers',
    {
      loginName: 't_beta_iw3',
      password: 'Synthetic-Only-Password-456!',
    },
    201,
  );
  const loginTeacherB = await rawFetch('', '/api/public/teacher/login', {
    method: 'POST',
    body: JSON.stringify({
      loginName: 't_beta_iw3',
      password: 'Synthetic-Only-Password-456!',
    }),
  });
  const teacherBCookie = loginTeacherB.headers.get('set-cookie').split(';')[0];

  for (const tCookie of [teacherACookie, teacherBCookie]) {
    const s = await jsonReq(tCookie, '/api/teacher/ai/settings');
    await jsonReq(tCookie, '/api/teacher/ai/settings', {
      baseUpdatedAt: s.updatedAt,
      defaultMode: 'open_study',
    }, 200, 'PUT');
  }

  // 2. Setup Student A under Teacher A & Student B under Teacher B
  const studentA = await jsonReq(teacherACookie, '/api/teacher/students', { displayName: '学生甲' }, 201);
  const studentB = await jsonReq(teacherBCookie, '/api/teacher/students', { displayName: '学生乙' }, 201);
  const studentACookie = (await rawFetch('', `/api/public/s/${encodeURIComponent(studentA.linkToken)}`))
    .headers.get('set-cookie').split(';')[0];
  const studentBCookie = (await rawFetch('', `/api/public/s/${encodeURIComponent(studentB.linkToken)}`))
    .headers.get('set-cookie').split(';')[0];

  for (const sCookie of [studentACookie, studentBCookie]) {
    await jsonReq(
      sCookie,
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
  }

  // 3. Create Assignment A1 & Assignment A2 for Student A (same student, two attempts) + Assignment B1 for Student B
  const unitA = await jsonReq(teacherACookie, '/api/teacher/import/commit', { markdown: UNIT_MD });
  const unitB = await jsonReq(teacherBCookie, '/api/teacher/import/commit', { markdown: UNIT_MD });

  async function startAssignmentWithAiTask(tCookie, sCookie, studentId, unitId, pngSeed) {
    const created = await jsonReq(tCookie, '/api/teacher/assignments', {
      operationId: randomUUID(),
      unitIds: [unitId],
      studentIds: [studentId],
      unitGrouping: 'merged',
      allowPerQuestionFeedback: true,
      allowRedo: false,
    }, 201);
    const assignment = created.assignments[0];
    const att = await jsonReq(sCookie, `/api/student/assignments/${assignment.id}/attempt`, {});
    const boot = await jsonReq(sCookie, `/api/kernel/runs/${att.runId}/bootstrap`);
    const records = (await jsonReq(sCookie, '/api/student/records')).records;
    const rec = records.find((r) => r.runId === att.runId);
    assert.ok(rec, 'expected matching student record');
    const qId = boot.spec.nodes[0].nodeId;
    const pngBytes = buildValidRgbPng(16, 16, pngSeed);
    const task = await jsonReq(sCookie, '/api/student/ai/tasks', {
      mutationId: `mut_${randomUUID()}`,
      attemptId: rec.attemptId,
      questionId: qId,
      channel: 'inapp',
      question: `求助 seed=${pngSeed}`,
      materials: { annotation: false, draft: true, formalInk: false },
    }, 201);
    await jsonReq(sCookie, `/api/student/ai/tasks/${task.id}/materials`, {
      items: [{
        kind: 'draft',
        pageIndex: 0,
        pixelWidth: 16,
        pixelHeight: 16,
        pngBase64: `data:image/png;base64,${pngBytes.toString('base64')}`,
      }],
      finalize: true,
    }, 200);
    const detail = await waitForTaskReplied(jsonReq, sCookie, task.id);
    return {
      runId: att.runId,
      attemptId: rec.attemptId,
      questionId: qId,
      taskId: task.id,
      materialId: detail.task.materials[0].id,
      pngBytes,
    };
  }

  const a1 = await startAssignmentWithAiTask(teacherACookie, studentACookie, studentA.student.id, unitA.unitId, 11);
  nowMs += 2000;
  const a2 = await startAssignmentWithAiTask(teacherACookie, studentACookie, studentA.student.id, unitA.unitId, 22);
  nowMs += 2000;
  const b1 = await startAssignmentWithAiTask(teacherBCookie, studentBCookie, studentB.student.id, unitB.unitId, 33);

  // S1: Cross-namespace taskId IDOR under owned Attempt A1 -> MUST 404 (never return Teacher B's PNG)
  for (const idForm of [a1.attemptId, a1.runId]) {
    const crossNsIdor = await rawFetch(
      teacherACookie,
      `/api/teacher/attempts/${encodeURIComponent(idForm)}/ai-help/tasks/${encodeURIComponent(b1.taskId)}/materials/${encodeURIComponent(b1.materialId)}.png`,
    );
    assert.equal(crossNsIdor.status, 404);
  }

  // S2: Same-namespace, same-student cross-attempt taskId splice (Attempt A1 + Task from Attempt A2) -> MUST 404
  const sameStudentCrossAttempt = await rawFetch(
    teacherACookie,
    `/api/teacher/attempts/${encodeURIComponent(a1.attemptId)}/ai-help/tasks/${encodeURIComponent(a2.taskId)}/materials/${encodeURIComponent(a2.materialId)}.png`,
  );
  assert.equal(sameStudentCrossAttempt.status, 404);

  // S3: Path traversal & unlisted material UUID on disk -> MUST 404
  const rogueUuid = randomUUID();
  const blobDir = srv.blobDir;
  if (blobDir && fs.existsSync(blobDir)) {
    fs.writeFileSync(path.join(blobDir, `${rogueUuid}.png`), buildValidRgbPng(8, 8, 99));
  }
  const traversalPayloads = [
    '..%2f..%2fpackage.json',
    '%2e%2e%2fsecret.png',
    '..%5csecret.png',
    '../secret.png',
    `${rogueUuid}.png`,
    `${a1.materialId}.jpg`,
    `${a1.materialId}.png%00`,
  ];
  for (const badFile of traversalPayloads) {
    const res = await rawFetch(
      teacherACookie,
      `/api/teacher/attempts/${encodeURIComponent(a1.attemptId)}/ai-help/tasks/${encodeURIComponent(a1.taskId)}/materials/${badFile}`,
    );
    assert.notEqual(res.status, 200, `traversal payload ${badFile} unexpectedly returned 200`);
  }

  // S4: Course unit practice run & Wrong-practice run (runId vs attemptId UUID parity)
  const createdCourse = await jsonReq(teacherACookie, '/api/teacher/courses', {
    name: '对抗测试课程',
  }, 201);
  const courseId = createdCourse.course?.id ?? createdCourse.id;
  await jsonReq(teacherACookie, `/api/teacher/courses/${courseId}/items`, {
    items: [{ kind: 'unit', refId: unitA.unitId }],
  }, 201);
  await jsonReq(teacherACookie, `/api/teacher/courses/${courseId}/members`, {
    studentIds: [studentA.student.id],
  }, 200);

  const courseStart = await jsonReq(
    studentACookie,
    `/api/student/courses/${courseId}/units/${encodeURIComponent(unitA.unitId)}/attempt`,
    {},
  );
  const courseRunId = courseStart.runId;
  const courseAttemptUuid = courseStart.attemptId ?? courseStart.id;
  const courseBoot = await jsonReq(studentACookie, `/api/kernel/runs/${courseRunId}/bootstrap`);
  const courseNodeId = courseBoot.spec.nodes[0].nodeId;
  const courseSlotId = courseBoot.spec.nodes[0].slots[0].slotId;

  const courseTask = await jsonReq(studentACookie, '/api/student/ai/tasks', {
    mutationId: `mut_course_${randomUUID()}`,
    attemptId: courseAttemptUuid,
    questionId: courseNodeId,
    channel: 'inapp',
    question: '课程单元练习求助：这题怎么代值？',
    materials: { annotation: false, draft: false, formalInk: false },
  }, 201);
  await waitForTaskReplied(jsonReq, studentACookie, courseTask.id);

  for (const ref of [courseRunId, courseAttemptUuid]) {
    const help = teacherAttemptAiHelpDataSchema.parse(
      await jsonReq(teacherACookie, `/api/teacher/attempts/${encodeURIComponent(ref)}/ai-help?questionId=${encodeURIComponent(courseNodeId)}`),
    );
    assert.equal(help.attemptId, courseAttemptUuid);
    assert.equal(help.runId, courseRunId);
    assert.equal(help.tasks.length, 1);
    assert.equal(help.tasks[0].taskId, courseTask.id);
  }
  const teacherCourseDetail = await jsonReq(teacherACookie, `/api/teacher/attempts/${encodeURIComponent(courseRunId)}`);
  assert.equal(teacherCourseDetail.questions[0].hasAiHelp, true);

  // Submit wrong answer on course unit run so we can start a Wrong-Practice run
  await jsonReq(studentACookie, `/api/kernel/runs/${courseRunId}/commands`, {
    kind: 'submit_delivery',
    operationId: `op_wrong_${randomUUID()}`,
    runId: courseRunId,
    nodeId: courseNodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: courseSlotId, payload: { kind: 'scalar', value: 'B' } }],
  });
  await jsonReq(
    studentACookie,
    `/api/student/courses/${courseId}/units/${encodeURIComponent(unitA.unitId)}/submit`,
    { runId: courseRunId },
  );

  const wrongList = await jsonReq(studentACookie, '/api/student/wrong-questions');
  const wrongStart = await jsonReq(studentACookie, '/api/student/wrong-practice', {
    operationId: randomUUID(),
    questionIds: wrongList.questions.map((q) => q.questionId),
  }, 201);
  const wrongRunId = wrongStart.runId;
  const wrongAttemptUuid = wrongStart.attemptId ?? wrongStart.id;
  const wrongBoot = await jsonReq(studentACookie, `/api/kernel/runs/${wrongRunId}/bootstrap`);
  const wrongNodeId = wrongBoot.spec.nodes[0].nodeId;

  const wrongTask = await jsonReq(studentACookie, '/api/student/ai/tasks', {
    mutationId: `mut_wrong_${randomUUID()}`,
    attemptId: wrongAttemptUuid,
    questionId: wrongNodeId,
    channel: 'inapp',
    question: '错题重练求助：为什么选 A 不选 B？',
    materials: { annotation: false, draft: false, formalInk: false },
  }, 201);
  await waitForTaskReplied(jsonReq, studentACookie, wrongTask.id);

  for (const ref of [wrongRunId, wrongAttemptUuid]) {
    const help = teacherAttemptAiHelpDataSchema.parse(
      await jsonReq(teacherACookie, `/api/teacher/attempts/${encodeURIComponent(ref)}/ai-help?questionId=${encodeURIComponent(wrongNodeId)}`),
    );
    assert.equal(help.attemptId, wrongAttemptUuid);
    assert.equal(help.runId, wrongRunId);
    assert.equal(help.tasks.length, 1);
    assert.equal(help.tasks[0].taskId, wrongTask.id);
  }

  // S5: Cross-namespace attempt read -> 404 ATTEMPT_NOT_FOUND (matching /api/teacher/attempts/:id); student -> 403; anon -> 401
  const crossTeacherRead = await rawFetch(
    teacherACookie,
    `/api/teacher/attempts/${encodeURIComponent(b1.attemptId)}/ai-help`,
  );
  assert.equal(crossTeacherRead.status, 404);
  assert.equal((await crossTeacherRead.json()).error, 'ATTEMPT_NOT_FOUND');
  const studentRead = await rawFetch(
    studentACookie,
    `/api/teacher/attempts/${encodeURIComponent(a1.attemptId)}/ai-help`,
    { portal: 'teacher' },
  );
  assert.equal(studentRead.status, 403);
  const anonRead = await rawFetch(
    '',
    `/api/teacher/attempts/${encodeURIComponent(a1.attemptId)}/ai-help`,
    { portal: 'teacher' },
  );
  assert.equal(anonRead.status, 401);
});
