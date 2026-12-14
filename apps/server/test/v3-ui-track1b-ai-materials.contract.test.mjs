import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import {
  aiMaterialBatchUploadRequestSchema,
  aiMaterialUploadReceiptDataSchema,
  aiTaskDetailDataSchema,
  teacherAttemptDetailDataSchema,
} from '@tutor/contract';
import { readableInkPngSize, renderAtramentInkPng } from '@ownclass/plugins';
import { createV3TestServer } from '../../../tests/harness/in-process-v3-server.mjs';

const INITIAL_ISO = '2026-12-09T08:00:00.000Z';
const PUBLIC_TEST_PROVIDER_URL = 'https://93.184.216.34/v1';
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const SAMPLE_MD = `---
kind: practice
unit: track1b_ai_materials_unit
title: 子轨道 1B 手写材料与教师 AI 标记联调卷
---

::::question{id=track1b_q1 type=choice difficulty=2 knowledge="二次函数"}
已知 $f(x) = x^2 + 1$，则 $f(1)$ 的值为：
- [x] 2
- [ ] 3

:::solution
代入 $x = 1$ 得 $1 + 1 = 2$。
:::
::::

::::question{id=track1b_q2 type=choice difficulty=2 knowledge="一次函数"}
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

/**
 * 生成指定宽高与压缩级别的合法 8-bit RGB PNG（level=0 用于快速构造 >1.8MiB 高熵合法 PNG）。
 */
function buildValidRgbPng(width, height, { compressionLevel = 6, seed = 1 } = {}) {
  const rowBytes = width * 3;
  const stride = rowBytes + 1;
  const raw = Buffer.allocUnsafe(height * stride);
  let state = seed >>> 0 || 1;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let i = 0; i < rowBytes; i += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      raw[rowStart + 1 + i] = (state >>> 24) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = deflateSync(raw, { level: compressionLevel });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function stubHttpsProvider(t, handler) {
  const calls = [];
  const stub = t.mock.method(https, 'request', (url, options, onResponse) => {
    const reqStream = new EventEmitter();
    return Object.assign(reqStream, {
      end(payload) {
        const parsedBody = typeof payload === 'string' && payload.length > 0 ? JSON.parse(payload) : null;
        calls.push({ url: String(url), method: options?.method ?? 'GET', body: parsedBody });
        const decision = handler({ url: String(url), options, body: parsedBody, callIndex: calls.length - 1 });
        const response = Object.assign(new PassThrough(), { statusCode: decision.status ?? 200 });
        onResponse(response);
        response.end(JSON.stringify(decision.json ?? { choices: [{ message: { content: '默认辅导回复' } }] }));
      },
    });
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return calls;
}

async function setupPortalFixture(t) {
  let nowMs = Date.parse(INITIAL_ISO);
  const clock = {
    nowIso: () => new Date(nowMs).toISOString(),
    monotonicMs: () => nowMs,
  };
  const srv = createV3TestServer({ prefix: 'track1b-ai-mat-', clock });
  await srv.restart();
  t.after(() => srv.dispose());

  async function rawFetch(cookie, url, { method = 'GET', body, contentType = 'application/json', portal } = {}) {
    const inferredPortal = portal ?? (cookie.includes('student') ? 'student' : 'teacher');
    const headers = {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined && contentType ? { 'Content-Type': contentType } : {}),
      'x-portal': inferredPortal,
    };
    return srv.fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
  }

  async function jsonReq(cookie, url, data, expectedStatus = 200, method) {
    const res = await rawFetch(cookie, url, {
      method: method ?? (data === undefined ? 'GET' : 'POST'),
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
    assert.equal(
      res.status,
      expectedStatus,
      `${method ?? (data === undefined ? 'GET' : 'POST')} ${url} expected ${expectedStatus}, got ${res.status}: ${text.slice(0, 400)}`,
    );
    return parsed.data ?? parsed.value;
  }

  const setupRes = await rawFetch('', '/api/public/teacher/setup', {
    method: 'POST',
    body: JSON.stringify({ loginName: 'track1b_teacher', password: 'Synthetic-Only-Password-123!' }),
  });
  assert.equal(setupRes.status, 201);
  const teacherCookie = setupRes.headers.get('set-cookie').split(';')[0];

  const studentA = await jsonReq(teacherCookie, '/api/teacher/students', { displayName: '学生甲' }, 201);
  const studentB = await jsonReq(teacherCookie, '/api/teacher/students', { displayName: '学生乙' }, 201);

  const loginA = await rawFetch('', `/api/public/s/${encodeURIComponent(studentA.linkToken)}`);
  const loginB = await rawFetch('', `/api/public/s/${encodeURIComponent(studentB.linkToken)}`);
  assert.equal(loginA.status, 200);
  assert.equal(loginB.status, 200);
  const studentACookie = loginA.headers.get('set-cookie').split(';')[0];
  const studentBCookie = loginB.headers.get('set-cookie').split(';')[0];

  const imported = await jsonReq(teacherCookie, '/api/teacher/import/commit', { markdown: SAMPLE_MD });
  const createdAssignments = await jsonReq(
    teacherCookie,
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
  const attempt = await jsonReq(studentACookie, `/api/student/assignments/${assignment.id}/attempt`, {});
  const bootstrap = await jsonReq(studentACookie, `/api/kernel/runs/${attempt.runId}/bootstrap`);
  const records = (await jsonReq(studentACookie, '/api/student/records')).records;
  const attemptId = records[0].attemptId;
  const [node1, node2] = bootstrap.spec.nodes;
  assert.ok(node1 && node2);

  return {
    srv,
    advanceMs(deltaMs) {
      nowMs += deltaMs;
    },
    rawFetch,
    jsonReq,
    teacherCookie,
    studentACookie,
    studentBCookie,
    assignmentId: assignment.id,
    runId: attempt.runId,
    attemptId,
    q1Id: node1.nodeId,
    q2Id: node2.nodeId,
    node1,
    node2,
  };
}

async function waitForTaskStatus(jsonReq, cookie, taskId, targetStatuses, maxAttempts = 60) {
  for (let i = 0; i < maxAttempts; i += 1) {
    const detail = aiTaskDetailDataSchema.parse(await jsonReq(cookie, `/api/student/ai/tasks/${taskId}`));
    if (targetStatuses.includes(detail.task.status)) {
      return detail;
    }
    await delay(20);
  }
  const last = await jsonReq(cookie, `/api/student/ai/tasks/${taskId}`);
  assert.fail(`Task ${taskId} did not reach ${targetStatuses.join('/')} (stuck at ${last.task.status})`);
}

test('1. renderAtramentInkPng 支持 4200px 长纸高度：y=3850 笔画零截断，超 4200 笔画安全封顶', () => {
  const tallStrokes = [
    {
      id: 's_tall_1',
      tool: 'pen',
      color: '#1c1b1a',
      weight: 4,
      points: [
        { x: 120, y: 80, p: 0.6, t: 0 },
        { x: 360, y: 1950, p: 0.7, t: 20 },
        { x: 640, y: 3850, p: 0.8, t: 40 },
      ],
    },
  ];
  const rendered = renderAtramentInkPng(tallStrokes, 1000);
  assert.equal(rendered.width, 1000);
  assert.ok(rendered.height > 3850, `Expected height > 3850 without truncation, got ${rendered.height}`);
  assert.ok(rendered.height <= 4200, `Expected height <= 4200, got ${rendered.height}`);
  assert.deepEqual(readableInkPngSize(rendered.pngBytes), {
    width: 1000,
    height: rendered.height,
  });

  const capped = renderAtramentInkPng(
    [
      {
        id: 's_over_cap',
        tool: 'pen',
        color: '#0055ff',
        weight: 6,
        points: [
          { x: 100, y: 3900 },
          { x: 500, y: 4900 },
        ],
      },
    ],
    1000,
  );
  assert.equal(capped.height, 4200);
  assert.deepEqual(readableInkPngSize(capped.pngBytes), { width: 1000, height: 4200 });
});

test('2. 12MiB 专用读取器支持 >3.6MiB 双 PNG（~5MB Base64 JSON）上传、本人二进制读取、跨学生/路径穿越 404 与零内部路径泄露', async (t) => {
  const fx = await setupPortalFixture(t);
  await fx.jsonReq(fx.studentACookie, '/api/student/ai/connections', { channel: 'link', isDefault: true }, 201);

  const task = await fx.jsonReq(
    fx.studentACookie,
    '/api/student/ai/tasks',
    {
      attemptId: fx.attemptId,
      questionId: fx.q1Id,
      question: '请帮我看一下草稿和正式手写步骤哪里算错了',
      channel: 'link',
      materials: { annotation: false, draft: true, formalInk: true },
      mutationId: 'mut_batch_large_png',
    },
    201,
  );

  // 验证全局通用 4MB JSON 限额未被放宽：向普通任务创建接口发 >4MB JSON 仍返回 413
  const oversizedNormalRes = await fx.rawFetch(fx.studentACookie, '/api/student/ai/tasks', {
    method: 'POST',
    body: JSON.stringify({ padding: 'x'.repeat(4 * 1024 * 1024 + 2048) }),
  });
  assert.equal(oversizedNormalRes.status, 413);

  // 构造两张合法 PNG：每张 900x700 store deflate ~1.89MiB <= 2MiB，合计 ~3.78MiB > 3.6MiB，Base64 JSON ~5.05MB > 4MB
  const pngDraft = buildValidRgbPng(900, 700, { compressionLevel: 0, seed: 101 });
  const pngFormal = buildValidRgbPng(900, 700, { compressionLevel: 0, seed: 202 });
  assert.ok(pngDraft.byteLength > 1_800_000 && pngDraft.byteLength <= 2 * 1024 * 1024);
  assert.ok(pngDraft.byteLength + pngFormal.byteLength > 3_600_000);

  const uploadBody = aiMaterialBatchUploadRequestSchema.parse({
    items: [
      {
        kind: 'draft',
        pageIndex: 0,
        pixelWidth: 900,
        pixelHeight: 700,
        pngBase64: pngDraft.toString('base64'),
      },
      {
        kind: 'formal_ink',
        pageIndex: 1,
        pixelWidth: 900,
        pixelHeight: 700,
        pngBase64: `data:image/png;base64,${pngFormal.toString('base64')}`,
      },
    ],
    finalize: true,
  });
  const uploadJson = JSON.stringify(uploadBody);
  assert.ok(Buffer.byteLength(uploadJson, 'utf8') > 4 * 1024 * 1024 + 512 * 1024, 'Base64 JSON payload must exceed legacy 4MB cap');

  const uploadRes = await fx.rawFetch(fx.studentACookie, `/api/student/ai/tasks/${task.id}/materials`, {
    method: 'POST',
    body: uploadJson,
  });
  assert.equal(uploadRes.status, 200);
  const uploadEnvelope = await uploadRes.json();
  assert.equal(uploadEnvelope.ok, true);
  const receipt = aiMaterialUploadReceiptDataSchema.parse(uploadEnvelope.data);
  assert.equal(receipt.materials.length, 2);
  assert.equal(receipt.totalBytes, pngDraft.byteLength + pngFormal.byteLength);
  assert.equal(receipt.materials[0].hash, createHash('sha256').update(pngDraft).digest('hex'));
  assert.equal(receipt.materials[1].hash, createHash('sha256').update(pngFormal).digest('hex'));

  // 严禁泄露服务器内部磁盘路径或 pngPath 字段
  const detail = await fx.jsonReq(fx.studentACookie, `/api/student/ai/tasks/${task.id}`);
  const serializedPublic = JSON.stringify({ receipt, detail });
  assert.equal(serializedPublic.includes('pngPath'), false);
  assert.equal(serializedPublic.includes('ai-task-materials'), false);

  // 本人读取材料二进制（兼容 :id.png 与纯 :id）
  const getMat0 = await fx.rawFetch(
    fx.studentACookie,
    `/api/student/ai/tasks/${task.id}/materials/${receipt.materials[0].id}.png`,
  );
  assert.equal(getMat0.status, 200);
  assert.equal(getMat0.headers.get('content-type'), 'image/png');
  assert.equal(getMat0.headers.get('cache-control'), 'private, no-store');
  const downloaded0 = Buffer.from(await getMat0.arrayBuffer());
  assert.equal(downloaded0.equals(pngDraft), true);

  const getMat1 = await fx.rawFetch(
    fx.studentACookie,
    `/api/student/ai/tasks/${task.id}/materials/${receipt.materials[1].id}`,
  );
  assert.equal(getMat1.status, 200);
  assert.equal(Buffer.from(await getMat1.arrayBuffer()).equals(pngFormal), true);

  // 破坏性隔离反例：跨学生访问、路径穿越、不存在文件统一返回 404；未登录返回 401
  const crossStudentRes = await fx.rawFetch(
    fx.studentBCookie,
    `/api/student/ai/tasks/${task.id}/materials/${receipt.materials[0].id}.png`,
  );
  assert.equal(crossStudentRes.status, 404);

  const traversalRes = await fx.rawFetch(
    fx.studentACookie,
    `/api/student/ai/tasks/${task.id}/materials/..%2F..%2Fsecret.key`,
  );
  assert.equal(traversalRes.status, 404);

  const missingFileRes = await fx.rawFetch(
    fx.studentACookie,
    `/api/student/ai/tasks/${task.id}/materials/${randomUUID()}.png`,
  );
  assert.equal(missingFileRes.status, 404);

  const unauthRes = await fx.rawFetch(
    '',
    `/api/student/ai/tasks/${task.id}/materials/${receipt.materials[0].id}.png`,
  );
  assert.equal(unauthRes.status, 401);

  // 破坏性反例：已定稿非空材料的任务拒绝二次覆盖篡改（返回 409）
  const overwriteRes = await fx.rawFetch(fx.studentACookie, `/api/student/ai/tasks/${task.id}/materials`, {
    method: 'POST',
    body: JSON.stringify({ items: [], finalize: true }),
  });
  assert.equal(overwriteRes.status, 409);
});

test('3. 破坏性边界反例：伪造非 PNG 魔数、谎报 IHDR 宽高、单图超 2MiB 与超 12MiB 请求精准返回 400/413', async (t) => {
  const fx = await setupPortalFixture(t);
  await fx.jsonReq(fx.studentACookie, '/api/student/ai/connections', { channel: 'link', isDefault: true }, 201);

  const task = await fx.jsonReq(
    fx.studentACookie,
    '/api/student/ai/tasks',
    {
      attemptId: fx.attemptId,
      questionId: fx.q1Id,
      question: '边界反例校验任务',
      channel: 'link',
      materials: { annotation: true, draft: false, formalInk: false },
      mutationId: 'mut_negative_bounds',
    },
    201,
  );

  // 反例 A：伪造 JPEG 魔数冒充 PNG -> 400
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(64, 0x41)]);
  const badMagicRes = await fx.rawFetch(fx.studentACookie, `/api/student/ai/tasks/${task.id}/materials`, {
    method: 'POST',
    body: JSON.stringify({
      items: [
        {
          kind: 'annotation',
          pageIndex: 0,
          pixelWidth: 16,
          pixelHeight: 16,
          pngBase64: fakeJpeg.toString('base64'),
        },
      ],
      finalize: true,
    }),
  });
  assert.equal(badMagicRes.status, 400);

  // 反例 B：真实 16x16 PNG 但请求谎报 800x600（IHDR 宽高不一致）-> 400
  const smallPng = buildValidRgbPng(16, 16);
  const badSizeRes = await fx.rawFetch(fx.studentACookie, `/api/student/ai/tasks/${task.id}/materials`, {
    method: 'POST',
    body: JSON.stringify({
      items: [
        {
          kind: 'annotation',
          pageIndex: 0,
          pixelWidth: 800,
          pixelHeight: 600,
          pngBase64: smallPng.toString('base64'),
        },
      ],
      finalize: true,
    }),
  });
  assert.equal(badSizeRes.status, 400);

  // 反例 C：单张 PNG 原始字节超过 2MiB（1000x720 store deflate ~2.16MiB）-> 400
  const over2MibPng = buildValidRgbPng(1000, 720, { compressionLevel: 0, seed: 303 });
  assert.ok(over2MibPng.byteLength > 2 * 1024 * 1024);
  const singleTooLargeRes = await fx.rawFetch(fx.studentACookie, `/api/student/ai/tasks/${task.id}/materials`, {
    method: 'POST',
    body: JSON.stringify({
      items: [
        {
          kind: 'annotation',
          pageIndex: 0,
          pixelWidth: 1000,
          pixelHeight: 720,
          pngBase64: over2MibPng.toString('base64'),
        },
      ],
      finalize: true,
    }),
  });
  assert.equal(singleTooLargeRes.status, 400);

  // 反例 D：请求体超过 12MiB 上限 -> 精准返回 413
  const over12MibPayload = `{"items":[{"kind":"draft","pageIndex":0,"pixelWidth":1,"pixelHeight":1,"pngBase64":"${'A'.repeat(12 * 1024 * 1024 + 4096)}"}],"finalize":true}`;
  const over12MibRes = await fx.rawFetch(fx.studentACookie, `/api/student/ai/tasks/${task.id}/materials`, {
    method: 'POST',
    body: over12MibPayload,
  });
  assert.equal(over12MibRes.status, 413);
});

test('4. inapp 材料等待锁防抢跑、空数组秒级唤醒、15s 超时唤醒，以及 OpenAI Vision 多模态与 HTTP 400/422 纯文本自动降级', async (t) => {
  const fx = await setupPortalFixture(t);
  let rejectImagesStatus = null;

  const providerCalls = stubHttpsProvider(t, ({ url, body }) => {
    if (url.endsWith('/models')) {
      return { status: 200, json: { data: [{ id: 'vision-or-text-model' }] } };
    }
    const userMessage = body?.messages?.findLast?.((m) => m.role === 'user') ?? body?.messages?.at(-1);
    const content = userMessage?.content;
    if (Array.isArray(content) && rejectImagesStatus !== null) {
      return {
        status: rejectImagesStatus,
        json: { error: { message: 'This model does not support image_url inputs' } },
      };
    }
    if (Array.isArray(content)) {
      return {
        status: 200,
        json: { choices: [{ message: { content: '已读取你的手写图片，第二步移项符号写反了。' } }] },
      };
    }
    return {
      status: 200,
      json: { choices: [{ message: { content: '根据题干与文字作答，建议先代入求值。' } }] },
    };
  });

  await fx.jsonReq(
    fx.studentACookie,
    '/api/student/ai/connections',
    {
      channel: 'inapp',
      baseUrl: PUBLIC_TEST_PROVIDER_URL,
      model: 'vision-or-text-model',
      apiKey: 'sk-track1b-synthetic-key-9999',
      isDefault: true,
    },
    201,
  );
  const baselineCalls = providerCalls.length;

  // (4a) 勾选材料创建 inapp 任务：finalize 前绝不抢跑
  const taskVision = await fx.jsonReq(
    fx.studentACookie,
    '/api/student/ai/tasks',
    {
      attemptId: fx.attemptId,
      questionId: fx.q1Id,
      question: '请结合我的手写图看看哪里不对',
      channel: 'inapp',
      materials: { annotation: false, draft: false, formalInk: true },
      mutationId: 'mut_inapp_vision_hold',
    },
    201,
  );
  await delay(80);
  const beforeFinalize = await fx.jsonReq(fx.studentACookie, `/api/student/ai/tasks/${taskVision.id}`);
  assert.equal(beforeFinalize.task.status, 'created', 'Task must remain in created state before materials finalize');
  assert.equal(providerCalls.length, baselineCalls, 'Worker must not call AI provider before materials finalize');

  // 上传 1 张 PNG 并 finalize: true -> 立即唤醒并以 OpenAI Vision image_url 多模态数组下发
  const samplePng = buildValidRgbPng(32, 24, { seed: 77 });
  await fx.jsonReq(
    fx.studentACookie,
    `/api/student/ai/tasks/${taskVision.id}/materials`,
    {
      items: [
        {
          kind: 'formal_ink',
          pageIndex: 0,
          pixelWidth: 32,
          pixelHeight: 24,
          pngBase64: samplePng.toString('base64'),
        },
      ],
      finalize: true,
    },
    200,
  );
  const visionDone = await waitForTaskStatus(fx.jsonReq, fx.studentACookie, taskVision.id, ['replied']);
  assert.equal(visionDone.messages.at(-1)?.contentMd, '已读取你的手写图片，第二步移项符号写反了。');
  const visionReq = providerCalls.at(-1);
  assert.equal(visionReq?.body?.messages?.[0]?.role, 'system');
  assert.equal(visionReq?.body?.messages?.[1]?.role, 'user');
  assert.ok(Array.isArray(visionReq?.body?.messages?.[1]?.content));
  assert.equal(visionReq.body.messages[1].content[0].type, 'text');
  assert.equal(visionReq.body.messages[1].content[1].type, 'image_url');
  assert.equal(
    visionReq.body.messages[1].content[1].image_url.url,
    `data:image/png;base64,${samplePng.toString('base64')}`,
  );

  // (4b) 上游纯文本模型返回 HTTP 422（或 400）拒绝 image_url -> 自动回退纯文本重试一次并前置提示说明
  rejectImagesStatus = 422;
  const taskFallback = await fx.jsonReq(
    fx.studentACookie,
    '/api/student/ai/tasks',
    {
      attemptId: fx.attemptId,
      questionId: fx.q1Id,
      question: '纯文本模型降级验证',
      channel: 'inapp',
      materials: { annotation: true, draft: false, formalInk: false },
      mutationId: 'mut_inapp_vision_fallback',
    },
    201,
  );
  const callsBeforeFallback = providerCalls.length;
  await fx.jsonReq(
    fx.studentACookie,
    `/api/student/ai/tasks/${taskFallback.id}/materials`,
    {
      items: [
        {
          kind: 'annotation',
          pageIndex: 0,
          pixelWidth: 32,
          pixelHeight: 24,
          pngBase64: samplePng.toString('base64'),
        },
      ],
      finalize: true,
    },
    200,
  );
  const fallbackDone = await waitForTaskStatus(fx.jsonReq, fx.studentACookie, taskFallback.id, ['replied']);
  assert.equal(providerCalls.length - callsBeforeFallback, 2, 'Expected 1 multimodal attempt + 1 plain-text fallback retry');
  assert.equal(Array.isArray(providerCalls.at(-2)?.body?.messages?.[1]?.content), true);
  assert.equal(typeof providerCalls.at(-1)?.body?.messages?.[1]?.content, 'string');
  const fallbackText = fallbackDone.messages.at(-1)?.contentMd ?? '';
  assert.ok(
    fallbackText.startsWith('[提示：当前所连 AI 模型不支持读取手写图片，以下仅依据题干与文字作答分析]'),
    `Unexpected fallback reply text: ${fallbackText}`,
  );
  assert.ok(fallbackText.includes('根据题干与文字作答，建议先代入求值。'));
  rejectImagesStatus = null;

  // (4c) 发送空数组 { items: [], finalize: true } 同样合法清空等待锁并秒级唤醒
  const taskEmptyFinalize = await fx.jsonReq(
    fx.studentACookie,
    '/api/student/ai/tasks',
    {
      attemptId: fx.attemptId,
      questionId: fx.q1Id,
      question: '画布空白时发空数组释放等待锁',
      channel: 'inapp',
      materials: { annotation: false, draft: true, formalInk: false },
      mutationId: 'mut_inapp_empty_finalize',
    },
    201,
  );
  await fx.jsonReq(
    fx.studentACookie,
    `/api/student/ai/tasks/${taskEmptyFinalize.id}/materials`,
    { items: [], finalize: true },
    200,
  );
  const emptyDone = await waitForTaskStatus(fx.jsonReq, fx.studentACookie, taskEmptyFinalize.id, ['replied']);
  assert.equal(emptyDone.task.materials.length, 0);

  // (4d) 客户端断网未调 finalize：15s 到期后准时解除等待锁并唤醒完成消费
  const taskTimeout = await fx.jsonReq(
    fx.studentACookie,
    '/api/student/ai/tasks',
    {
      attemptId: fx.attemptId,
      questionId: fx.q1Id,
      question: '断网未传图 15 秒到期自动放行',
      channel: 'inapp',
      materials: { annotation: false, draft: false, formalInk: true },
      mutationId: 'mut_inapp_15s_timeout',
    },
    201,
  );
  fx.advanceMs(10_000);
  const at10s = await fx.jsonReq(fx.studentACookie, `/api/student/ai/tasks/${taskTimeout.id}`);
  assert.equal(at10s.task.status, 'created', 'At +10s (<15s) task must still wait for materials');

  fx.advanceMs(5_500);
  // 达到 +15.5s 后读详情主动触发到期唤醒，worker 放行消费至 replied
  await fx.jsonReq(fx.studentACookie, `/api/student/ai/tasks/${taskTimeout.id}`);
  const timeoutDone = await waitForTaskStatus(fx.jsonReq, fx.studentACookie, taskTimeout.id, ['replied']);
  assert.equal(timeoutDone.task.status, 'replied');
});

test('5. 教师端 GET /api/teacher/attempts/:id 准确返回每题 hasAiHelp 标记', async (t) => {
  const fx = await setupPortalFixture(t);
  await fx.jsonReq(fx.studentACookie, '/api/student/ai/connections', { channel: 'link', isDefault: true }, 201);

  // 仅对第 1 题发起 AI 求助，第 2 题不发起
  await fx.jsonReq(
    fx.studentACookie,
    '/api/student/ai/tasks',
    {
      attemptId: fx.attemptId,
      questionId: fx.q1Id,
      question: '第 1 题求提示',
      channel: 'link',
      materials: { annotation: false, draft: false, formalInk: false },
      mutationId: 'mut_teacher_dto_q1_help',
    },
    201,
  );

  // 学生完成两道题作答并交卷
  for (const node of [fx.node1, fx.node2]) {
    await fx.jsonReq(fx.studentACookie, `/api/kernel/runs/${fx.runId}/commands`, {
      kind: 'submit_delivery',
      runId: fx.runId,
      nodeId: node.nodeId,
      operationId: randomUUID(),
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
    });
  }
  await fx.jsonReq(fx.studentACookie, `/api/student/assignments/${fx.assignmentId}/submit`, {
    runId: fx.runId,
  });

  const detail = teacherAttemptDetailDataSchema.parse(
    await fx.jsonReq(fx.teacherCookie, `/api/teacher/attempts/${fx.runId}`),
  );
  const q1Detail = detail.questions.find((q) => q.questionId === fx.q1Id);
  const q2Detail = detail.questions.find((q) => q.questionId === fx.q2Id);
  assert.ok(q1Detail && q2Detail);
  assert.equal(q1Detail.hasAiHelp, true);
  assert.equal(q2Detail.hasAiHelp, false);
});
