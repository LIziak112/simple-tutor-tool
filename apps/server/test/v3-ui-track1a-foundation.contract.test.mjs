import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  aiTaskDetailDataSchema,
  aiTaskPublicSchema,
  rubricReviewSchema,
  studentUnitLandingDataSchema,
} from '@tutor/contract';
import { createOwnClassV3Server } from '../dist/v3-app.js';
import { saveAgentRubricOpinion } from '../dist/host-rubric-reviews.js';

function cookiePair(response) {
  const raw = response.headers.get('set-cookie');
  assert.ok(raw, 'expected Set-Cookie header');
  return raw.split(';')[0];
}

function makeNoteDoc(strokeId) {
  return {
    version: 1,
    ink: {
      width: 1000,
      strokes: [
        {
          id: strokeId,
          tool: 'pen',
          color: '#1e293b',
          weight: 2,
          points: [
            { x: 24, y: 36, p: 0.5, t: 0 },
            { x: 120, y: 88, p: 0.6, t: 16 },
          ],
        },
      ],
    },
  };
}

const UNIT_MARKDOWN = `---
kind: practice
unit: track1a_rubric_unit
title: 申论与客观综合练习
topic: 论证结构与逻辑判析
practice:
  layout: single
  feedback: after_attempt
  timeLimitMinutes: 25
---

::::question{id=q_choice type=choice difficulty=2}
下列哪一项属于有效演绎推理？

- [x] 所有金属都导电，铜是金属，因此铜导电
- [ ] 铜导电，铁导电，因此所有物质都导电

:::solution
绝密客观题解析_SECRET_CHOICE_SOL_701
:::
::::

::::question{id=q_essay type=response difficulty=3}
结合材料论述基层数字化治理的边界与温度。

:::rubric
- 要点覆盖：是否准确提炼材料核心矛盾与对策
- 论证结构：总分总层次清晰、论据衔接自然
:::

:::answer
绝密主观题参考答案_SECRET_ESSAY_ANS_802
:::

:::solution
绝密主观题解析_SECRET_ESSAY_SOL_803
:::
::::
`;

async function fetchJson(app, pathname, { method = 'GET', cookie = '', portal, body } = {}) {
  const headers = {};
  if (cookie) headers['cookie'] = cookie;
  if (portal) headers['x-portal'] = portal;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const req = new Request(`http://localhost${pathname}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await app.fetch(req);
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  return { status: res.status, json, text, res };
}

async function callStudentMcpTool(app, bearerToken, name, args) {
  const req = new Request('http://localhost/mcp/student', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${bearerToken}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const res = await app.fetch(req);
  assert.equal(res.status, 200);
  const text = await res.text();
  const jsonLine = text
    .split('\n')
    .map((line) => line.replace(/^data:\s*/, '').trim())
    .find((line) => line.startsWith('{'));
  const rpc = JSON.parse(jsonLine ?? text);
  return rpc.result?.structuredContent ?? JSON.parse(rpc.result?.content?.[0]?.text ?? '{}');
}

async function createTrack1AFixture(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-track1a-contract-'));
  let nowIso = '2026-12-09T12:00:00.000Z';
  const clock = {
    nowIso: () => nowIso,
    monotonicMs: () => Date.parse(nowIso),
  };
  const serverOpts = {
    databasePath: path.join(tmpDir, 'ownclass.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir: path.join(tmpDir, 'backups'),
    clock,
    adminPrincipalIds: [],
  };

  let server = createOwnClassV3Server(serverOpts);
  t.after(() => {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const reopen = () => {
    server.close();
    server = createOwnClassV3Server(serverOpts);
  };

  const setup = await fetchJson(server.app, '/api/public/teacher/setup', {
    method: 'POST',
    body: { loginName: 'track1a_teacher', password: 'Password123!' },
  });
  assert.equal(setup.status, 201, setup.text);
  const teacherCookie = cookiePair(setup.res);

  const courseRes = await fetchJson(server.app, '/api/teacher/courses', {
    method: 'POST',
    cookie: teacherCookie,
    body: { name: '申论精讲课', description: '子轨道 1A 契约测试课程' },
  });
  assert.equal(courseRes.status, 201, courseRes.text);
  const courseId = courseRes.json.data.id;

  const createStudent = async (displayName, loginName) => {
    const res = await fetchJson(server.app, '/api/teacher/students', {
      method: 'POST',
      cookie: teacherCookie,
      body: { displayName, loginName },
    });
    assert.equal(res.status, 201, res.text);
    const login = await fetchJson(
      server.app,
      `/api/public/s/${encodeURIComponent(res.json.data.linkToken)}`,
    );
    assert.equal(login.status, 200, login.text);
    return {
      id: res.json.data.student.id,
      cookie: cookiePair(login.res),
    };
  };

  const student1 = await createStudent('学员甲', 'track1a_s1');
  const student2 = await createStudent('学员乙', 'track1a_s2');

  const addMember = await fetchJson(server.app, `/api/teacher/courses/${courseId}/members`, {
    method: 'POST',
    cookie: teacherCookie,
    body: { studentIds: [student1.id] },
  });
  assert.equal(addMember.status, 200, addMember.text);

  const imported = await fetchJson(server.app, '/api/teacher/import/commit', {
    method: 'POST',
    cookie: teacherCookie,
    body: { markdown: UNIT_MARKDOWN, filename: 'track1a-unit.md' },
  });
  assert.equal(imported.status, 200, imported.text);
  const unitId = imported.json.data.unitId;

  const catalogRes = await fetchJson(server.app, `/api/teacher/courses/${courseId}/items`, {
    method: 'POST',
    cookie: teacherCookie,
    body: { items: [{ kind: 'unit', refId: unitId }], visible: true },
  });
  assert.equal(catalogRes.status, 201, catalogRes.text);

  return {
    get server() {
      return server;
    },
    reopen,
    setNow(nextIso) {
      nowIso = nextIso;
    },
    teacherCookie,
    courseId,
    unitId,
    student1,
    student2,
  };
}

test('① 新编译与存量旧卷（抹除 publicPayload.rubric）在 bootstrap 与 attempts/:id/rubric 均返回公开 rubric 且零答案泄露', async (t) => {
  const f = await createTrack1AFixture(t);

  const opened = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/attempt`,
    { method: 'POST', cookie: f.student1.cookie, body: {} },
  );
  assert.equal(opened.status, 200, opened.text);
  const { runId, attemptId } = opened.json.data;

  // 新编译盲测未交卷态：GET /bootstrap 含公开 rubric 且零 answer/solution 泄露
  const bootNew = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/bootstrap`, {
    cookie: f.student1.cookie,
    portal: 'student',
  });
  assert.equal(bootNew.status, 200, bootNew.text);
  assert.equal(bootNew.text.includes('SECRET_CHOICE_SOL_701'), false);
  assert.equal(bootNew.text.includes('SECRET_ESSAY_ANS_802'), false);
  assert.equal(bootNew.text.includes('SECRET_ESSAY_SOL_803'), false);

  const essayItemNew = bootNew.json.value.publicItems.find(
    (it) => it.kind === 'ownclass.question.response',
  );
  assert.ok(essayItemNew, 'expected response ContentItem');
  assert.deepEqual(essayItemNew.publicPayload.rubric, {
    levels: 4,
    items: [
      { id: 'r1', title: '要点覆盖', desc: '是否准确提炼材料核心矛盾与对策' },
      { id: 'r2', title: '论证结构', desc: '总分总层次清晰、论据衔接自然' },
    ],
  });

  const essayNode = bootNew.json.value.spec.nodes.find((n) =>
    n.slots.some((s) => s.itemRef?.itemId === essayItemNew.itemId),
  );
  assert.ok(essayNode);

  // GET /api/student/attempts/:id/rubric 同样拿到公开量表
  const rubricGetNew = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric`,
    { cookie: f.student1.cookie },
  );
  assert.equal(rubricGetNew.status, 200, rubricGetNew.text);
  assert.equal(Object.keys(rubricGetNew.json.data).length, 1);
  const parsedNewReview = rubricReviewSchema.parse(rubricGetNew.json.data[essayNode.nodeId]);
  assert.equal(parsedNewReview.rubric.items.length, 2);
  assert.equal(parsedNewReview.self, null);

  // 反例 1：模拟升级前存量旧卷——直接从 SQLite content_items.payload_json 抹除 publicPayload.rubric，
  // 保留 restrictedAssets.{question.rubric, answer, solution}，并重启服务清空内存缓存从 SQLite 冷加载
  const db = f.server.handle.app.kernel.store.db;
  const row = db
    .prepare('SELECT payload_json FROM content_items WHERE item_id = ? AND version = ?')
    .get(essayItemNew.itemId, essayItemNew.version);
  assert.ok(row?.payload_json);
  const storedItem = JSON.parse(row.payload_json);
  assert.ok(storedItem.publicPayload.rubric, 'new item initially persisted publicPayload.rubric');
  delete storedItem.publicPayload.rubric;
  assert.ok(storedItem.restrictedAssets?.question?.rubric, 'restrictedAssets retains question.rubric');
  assert.ok(storedItem.restrictedAssets?.answer, 'restrictedAssets retains secret answer');
  assert.ok(storedItem.restrictedAssets?.solution, 'restrictedAssets retains secret solution');
  db.prepare('UPDATE content_items SET payload_json = ? WHERE item_id = ? AND version = ?').run(
    JSON.stringify(storedItem),
    essayItemNew.itemId,
    essayItemNew.version,
  );

  f.reopen();

  // 确认重启后内核内存快照中的原始 publicPayload.rubric 确实为 undefined（杜绝假绿）
  const rawReloaded = f.server.handle.app.kernel.engine
    .exportPersistenceSnapshot()
    .contentItems.find((it) => it.itemId === essayItemNew.itemId);
  assert.equal(rawReloaded?.publicPayload?.rubric, undefined);

  // 验证存量旧卷在 GET /bootstrap 与 GET /attempts/:id/rubric 均成功只读回填公开 rubric 且零泄题
  const bootLegacy = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/bootstrap`, {
    cookie: f.student1.cookie,
    portal: 'student',
  });
  assert.equal(bootLegacy.status, 200, bootLegacy.text);
  assert.equal(bootLegacy.text.includes('SECRET_CHOICE_SOL_701'), false);
  assert.equal(bootLegacy.text.includes('SECRET_ESSAY_ANS_802'), false);
  assert.equal(bootLegacy.text.includes('SECRET_ESSAY_SOL_803'), false);
  const essayItemLegacy = bootLegacy.json.value.publicItems.find(
    (it) => it.itemId === essayItemNew.itemId,
  );
  assert.deepEqual(essayItemLegacy.publicPayload.rubric, {
    levels: 4,
    items: [
      { id: 'r1', title: '要点覆盖', desc: '是否准确提炼材料核心矛盾与对策' },
      { id: 'r2', title: '论证结构', desc: '总分总层次清晰、论据衔接自然' },
    ],
  });

  const rubricGetLegacy = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric`,
    { cookie: f.student1.cookie },
  );
  assert.equal(rubricGetLegacy.status, 200, rubricGetLegacy.text);
  assert.equal(rubricGetLegacy.text.includes('SECRET_ESSAY_ANS_802'), false);
  assert.equal(rubricGetLegacy.text.includes('SECRET_ESSAY_SOL_803'), false);
  assert.deepEqual(
    rubricReviewSchema.parse(rubricGetLegacy.json.data[essayNode.nodeId]).rubric,
    essayItemLegacy.publicPayload.rubric,
  );

  // 破坏性容错验证：若存量 payload_json 中 restrictedAssets.question.rubric 结构非法，safeParse 安全忽略不崩
  const corruptedItem = JSON.parse(JSON.stringify(storedItem));
  corruptedItem.restrictedAssets.question.rubric = { levels: 99, items: [] };
  f.server.handle.app.kernel.store.db
    .prepare('UPDATE content_items SET payload_json = ? WHERE item_id = ? AND version = ?')
    .run(JSON.stringify(corruptedItem), essayItemNew.itemId, essayItemNew.version);
  const bootCorrupted = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/bootstrap`, {
    cookie: f.student1.cookie,
    portal: 'student',
  });
  assert.equal(bootCorrupted.status, 200, bootCorrupted.text);
  const corruptedOut = bootCorrupted.json.value.publicItems.find(
    (it) => it.itemId === essayItemNew.itemId,
  );
  assert.equal(corruptedOut.publicPayload.rubric, undefined);
});

test('② 课程单元 GET .../landing 契约投影与 timeLimitMinutes 限时开卷/重做生效', async (t) => {
  const f = await createTrack1AFixture(t);

  // 非课程成员访问 landing 返回 403
  const deniedLanding = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/landing`,
    { cookie: f.student2.cookie },
  );
  assert.equal(deniedLanding.status, 403);

  // 开卷前初始 landing
  const initialLandingRes = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/landing`,
    { cookie: f.student1.cookie },
  );
  assert.equal(initialLandingRes.status, 200, initialLandingRes.text);
  const initialLanding = studentUnitLandingDataSchema.parse(initialLandingRes.json.data);
  assert.equal(initialLanding.courseId, f.courseId);
  assert.equal(initialLanding.courseName, '申论精讲课');
  assert.equal(initialLanding.unitId, f.unitId);
  assert.equal(initialLanding.topic, '论证结构与逻辑判析');
  assert.equal(initialLanding.questionCount, 2);
  assert.deepEqual(initialLanding.typeDistribution, { choice: 1, response: 1 });
  assert.deepEqual(initialLanding.practiceRecommendation, {
    layout: 'single',
    feedback: 'after_attempt',
    timeLimitMinutes: 25,
  });
  assert.deepEqual(initialLanding.attempts, []);
  assert.equal(initialLanding.summary, null);

  // 非法 timeLimitMinutes（超出 1..600）返回 400
  const invalidTimed = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/attempt`,
    { method: 'POST', cookie: f.student1.cookie, body: { timeLimitMinutes: 601 } },
  );
  assert.equal(invalidTimed.status, 400);

  // 带 timeLimitMinutes: 15 开卷 -> effectiveDeadline = 12:15:00.000Z
  const opened1 = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/attempt`,
    { method: 'POST', cookie: f.student1.cookie, body: { timeLimitMinutes: 15 } },
  );
  assert.equal(opened1.status, 200, opened1.text);
  assert.equal(opened1.json.data.view.effectiveDeadline, '2026-12-09T12:15:00.000Z');
  assert.equal(opened1.json.data.allowedActions.submit, true);
  const runId1 = opened1.json.data.runId;

  // 完成作答并交卷
  const boot1 = await fetchJson(f.server.app, `/api/kernel/runs/${runId1}/bootstrap`, {
    cookie: f.student1.cookie,
    portal: 'student',
  });
  for (const node of boot1.json.value.spec.nodes) {
    const del = await fetchJson(f.server.app, `/api/kernel/runs/${runId1}/commands`, {
      method: 'POST',
      cookie: f.student1.cookie,
      portal: 'student',
      body: {
        kind: 'submit_delivery',
        operationId: randomUUID(),
        runId: runId1,
        nodeId: node.nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'explicit_blank' } }],
      },
    });
    assert.equal(del.status, 200, del.text);
  }
  const sub1 = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/submit`,
    { method: 'POST', cookie: f.student1.cookie, body: { runId: runId1 } },
  );
  assert.equal(sub1.status, 200, sub1.text);

  // 重做带新限时 timeLimitMinutes: 30 -> 新卷按重做时刻起算 30 分钟
  f.setNow('2026-12-09T13:00:00.000Z');
  const redo2 = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/redo`,
    {
      method: 'POST',
      cookie: f.student1.cookie,
      body: { runId: runId1, timeLimitMinutes: 30 },
    },
  );
  assert.equal(redo2.status, 200, redo2.text);
  assert.notEqual(redo2.json.data.runId, runId1);
  assert.equal(redo2.json.data.attemptNo, 2);
  assert.equal(redo2.json.data.view.effectiveDeadline, '2026-12-09T13:30:00.000Z');

  // 再次查 landing：倒序返回第 2 次（draft）与第 1 次（已交卷），summary.hasDraft === true
  const afterLandingRes = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/landing`,
    { cookie: f.student1.cookie },
  );
  assert.equal(afterLandingRes.status, 200, afterLandingRes.text);
  const afterLanding = studentUnitLandingDataSchema.parse(afterLandingRes.json.data);
  assert.deepEqual(
    afterLanding.attempts.map((a) => [a.attemptNo, a.status]),
    [
      [2, 'draft'],
      [1, 'submitted'],
    ],
  );
  assert.equal(afterLanding.summary?.count, 2);
  assert.equal(afterLanding.summary?.submittedCount, 1);
  assert.equal(afterLanding.summary?.hasDraft, true);
});

test('③ 作业、课程单元与错题重练未答完卷 allowedActions.submit===true，直调 /submit 返 409，补 explicit_blank 后 200 交卷', async (t) => {
  const f = await createTrack1AFixture(t);

  // 1) 作业链路
  const createAsgn = await fetchJson(f.server.app, '/api/teacher/assignments', {
    method: 'POST',
    cookie: f.teacherCookie,
    body: {
      operationId: randomUUID(),
      unitIds: [f.unitId],
      studentIds: [f.student1.id],
      unitGrouping: 'merged',
      allowPerQuestionFeedback: false,
      allowRedo: true,
    },
  });
  assert.equal(createAsgn.status, 201, createAsgn.text);
  const assignmentId = createAsgn.json.data.assignments[0].id;

  const asgnOpen = await fetchJson(
    f.server.app,
    `/api/student/assignments/${assignmentId}/attempt`,
    { method: 'POST', cookie: f.student1.cookie, body: {} },
  );
  assert.equal(asgnOpen.status, 200, asgnOpen.text);
  assert.equal(asgnOpen.json.data.allowedActions.submit, true);
  const asgnRunId = asgnOpen.json.data.runId;

  const asgnBoot = await fetchJson(f.server.app, `/api/kernel/runs/${asgnRunId}/bootstrap`, {
    cookie: f.student1.cookie,
    portal: 'student',
  });
  const [asgnNode0, asgnNode1] = asgnBoot.json.value.spec.nodes;

  // 只答第 1 题（故意选错 'B' 以便进入错题本供第 3 段测错题重练）
  const ans0 = await fetchJson(f.server.app, `/api/kernel/runs/${asgnRunId}/commands`, {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      kind: 'submit_delivery',
      operationId: randomUUID(),
      runId: asgnRunId,
      nodeId: asgnNode0.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: asgnNode0.slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }],
    },
  });
  assert.equal(ans0.status, 200, ans0.text);

  // 未补第 2 题 explicit_blank 直调 /submit -> 409 ASSIGNMENT_INCOMPLETE
  const asgnEarlySubmit = await fetchJson(
    f.server.app,
    `/api/student/assignments/${assignmentId}/submit`,
    { method: 'POST', cookie: f.student1.cookie, body: { runId: asgnRunId } },
  );
  assert.equal(asgnEarlySubmit.status, 409);
  assert.equal(asgnEarlySubmit.json.error, 'ASSIGNMENT_INCOMPLETE');

  // 补发第 2 题 { kind: 'explicit_blank' } 后调 /submit -> 200
  const blank1 = await fetchJson(f.server.app, `/api/kernel/runs/${asgnRunId}/commands`, {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      kind: 'submit_delivery',
      operationId: randomUUID(),
      runId: asgnRunId,
      nodeId: asgnNode1.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: asgnNode1.slots[0].slotId, payload: { kind: 'explicit_blank' } }],
    },
  });
  assert.equal(blank1.status, 200, blank1.text);

  const asgnSubmitted = await fetchJson(
    f.server.app,
    `/api/student/assignments/${assignmentId}/submit`,
    { method: 'POST', cookie: f.student1.cookie, body: { runId: asgnRunId } },
  );
  assert.equal(asgnSubmitted.status, 200, asgnSubmitted.text);
  assert.equal(asgnSubmitted.json.data.allowedActions.submit, false);
  assert.ok(asgnSubmitted.json.data.submittedAt);

  // 2) 课程单元链路：未作答时 allowedActions.submit===true，直调 /submit -> 409 COURSE_INCOMPLETE
  const unitOpen = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/attempt`,
    { method: 'POST', cookie: f.student1.cookie, body: {} },
  );
  assert.equal(unitOpen.status, 200, unitOpen.text);
  assert.equal(unitOpen.json.data.allowedActions.submit, true);
  const unitEarlySubmit = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/submit`,
    { method: 'POST', cookie: f.student1.cookie, body: { runId: unitOpen.json.data.runId } },
  );
  assert.equal(unitEarlySubmit.status, 409);
  assert.equal(unitEarlySubmit.json.error, 'COURSE_INCOMPLETE');

  // 3) 错题重练链路：未作答时 allowedActions.submit===true，直调 /submit -> 409 PRACTICE_INCOMPLETE，补 explicit_blank 后 -> 200
  const wrongList = await fetchJson(f.server.app, '/api/student/wrong-questions', {
    cookie: f.student1.cookie,
  });
  assert.equal(wrongList.status, 200, wrongList.text);
  assert.equal(wrongList.json.data.questions.length, 1);
  const wrongQuestionId = wrongList.json.data.questions[0].questionId;

  const wrongStart = await fetchJson(f.server.app, '/api/student/wrong-practice', {
    method: 'POST',
    cookie: f.student1.cookie,
    body: { questionIds: [wrongQuestionId], operationId: randomUUID() },
  });
  assert.equal(wrongStart.status, 201, wrongStart.text);
  assert.equal(wrongStart.json.data.allowedActions.submit, true);
  const wrongRunId = wrongStart.json.data.runId;

  const wrongEarlySubmit = await fetchJson(
    f.server.app,
    `/api/student/wrong-practice/${wrongRunId}/submit`,
    { method: 'POST', cookie: f.student1.cookie, body: {} },
  );
  assert.equal(wrongEarlySubmit.status, 409);
  assert.equal(wrongEarlySubmit.json.error, 'PRACTICE_INCOMPLETE');

  const wrongBoot = await fetchJson(f.server.app, `/api/kernel/runs/${wrongRunId}/bootstrap`, {
    cookie: f.student1.cookie,
    portal: 'student',
  });
  const wrongNode = wrongBoot.json.value.spec.nodes[0];
  const wrongBlank = await fetchJson(f.server.app, `/api/kernel/runs/${wrongRunId}/commands`, {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      kind: 'submit_delivery',
      operationId: randomUUID(),
      runId: wrongRunId,
      nodeId: wrongNode.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: wrongNode.slots[0].slotId, payload: { kind: 'explicit_blank' } }],
    },
  });
  assert.equal(wrongBlank.status, 200, wrongBlank.text);

  const wrongSubmitted = await fetchJson(
    f.server.app,
    `/api/student/wrong-practice/${wrongRunId}/submit`,
    { method: 'POST', cookie: f.student1.cookie, body: {} },
  );
  assert.equal(wrongSubmitted.status, 200, wrongSubmitted.text);
  assert.equal(wrongSubmitted.json.data.allowedActions.submit, false);
});

test('④ scratch-drafts?phase=correction 交卷前拒写且隔离，交卷后可读写且绝不覆盖原 phase=scratch 演草（反例 2）', async (t) => {
  const f = await createTrack1AFixture(t);

  const opened = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/attempt`,
    { method: 'POST', cookie: f.student1.cookie, body: {} },
  );
  const { runId } = opened.json.data;
  const boot = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/bootstrap`, {
    cookie: f.student1.cookie,
    portal: 'student',
  });
  const [node0, node1] = boot.json.value.spec.nodes;

  // 非法 phase 参数 -> 400
  const badPhase = await fetchJson(
    f.server.app,
    `/api/v3/scratch-drafts/${runId}/${node0.nodeId}?phase=invalid`,
    { cookie: f.student1.cookie, portal: 'student' },
  );
  assert.equal(badPhase.status, 400);

  // 交卷前写入原始演草 (phase=scratch) -> 200
  const putScratch = await fetchJson(
    f.server.app,
    `/api/v3/scratch-drafts/${runId}/${node0.nodeId}`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      portal: 'student',
      body: {
        expectedRevision: 0,
        mutationId: 'mut_orig_scratch_1',
        document: makeNoteDoc('stk_orig_before_submit'),
      },
    },
  );
  assert.equal(putScratch.status, 200, putScratch.text);

  // 反例 2A：交卷前且盲测未释放反馈时尝试写 ?phase=correction -> 409 DRAFT_LOCKED
  const putCorrectionBefore = await fetchJson(
    f.server.app,
    `/api/v3/scratch-drafts/${runId}/${node0.nodeId}?phase=correction`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      portal: 'student',
      body: {
        expectedRevision: 0,
        mutationId: 'mut_corr_early',
        document: makeNoteDoc('stk_corr_early'),
      },
    },
  );
  assert.equal(putCorrectionBefore.status, 409);
  assert.equal(putCorrectionBefore.json.error, 'DRAFT_LOCKED');

  // 交卷前 GET ?phase=correction 读到空草稿（与 scratch 完全隔离）
  const getCorrectionBefore = await fetchJson(
    f.server.app,
    `/api/v3/scratch-drafts/${runId}/${node0.nodeId}?phase=correction`,
    { cookie: f.student1.cookie, portal: 'student' },
  );
  assert.equal(getCorrectionBefore.status, 200);
  assert.deepEqual(getCorrectionBefore.json.value, { revision: 0, document: null });

  // 提交整卷
  for (const node of [node0, node1]) {
    await fetchJson(f.server.app, `/api/kernel/runs/${runId}/commands`, {
      method: 'POST',
      cookie: f.student1.cookie,
      portal: 'student',
      body: {
        kind: 'submit_delivery',
        operationId: randomUUID(),
        runId,
        nodeId: node.nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'explicit_blank' } }],
      },
    });
  }
  const sub = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/submit`,
    { method: 'POST', cookie: f.student1.cookie, body: { runId } },
  );
  assert.equal(sub.status, 200, sub.text);

  // 反例 2B：交卷后篡改原始 phase=scratch -> 409 拒绝写入
  const tamperScratchAfter = await fetchJson(
    f.server.app,
    `/api/v3/scratch-drafts/${runId}/${node0.nodeId}?phase=scratch`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      portal: 'student',
      body: {
        expectedRevision: 1,
        mutationId: 'mut_tamper_scratch',
        document: makeNoteDoc('stk_tampered'),
      },
    },
  );
  assert.equal(tamperScratchAfter.status, 409);
  assert.ok(['ALREADY_SUBMITTED', 'DRAFT_LOCKED'].includes(tamperScratchAfter.json.error));

  // 他人越权读写 ?phase=correction -> 403
  const foreignCorr = await fetchJson(
    f.server.app,
    `/api/v3/scratch-drafts/${runId}/${node0.nodeId}?phase=correction`,
    {
      method: 'PUT',
      cookie: f.student2.cookie,
      portal: 'student',
      body: {
        expectedRevision: 0,
        mutationId: 'mut_foreign_corr',
        document: makeNoteDoc('stk_foreign'),
      },
    },
  );
  assert.equal(foreignCorr.status, 403);

  // 交卷后本人写入与二次更新 ?phase=correction -> 200，且原 phase=scratch 完好无损
  const putCorr1 = await fetchJson(
    f.server.app,
    `/api/v3/scratch-drafts/${runId}/${node0.nodeId}?phase=correction`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      portal: 'student',
      body: {
        expectedRevision: 0,
        mutationId: 'mut_corr_1',
        document: makeNoteDoc('stk_corr_after_1'),
      },
    },
  );
  assert.equal(putCorr1.status, 200, putCorr1.text);

  const putCorr2 = await fetchJson(
    f.server.app,
    `/api/v3/scratch-drafts/${runId}/${node0.nodeId}?phase=correction`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      portal: 'student',
      body: {
        expectedRevision: 1,
        mutationId: 'mut_corr_2',
        document: makeNoteDoc('stk_corr_after_2'),
      },
    },
  );
  assert.equal(putCorr2.status, 200, putCorr2.text);

  const readCorr = await fetchJson(
    f.server.app,
    `/api/v3/scratch-drafts/${runId}/${node0.nodeId}?phase=correction`,
    { cookie: f.student1.cookie, portal: 'student' },
  );
  assert.equal(readCorr.status, 200);
  assert.equal(readCorr.json.value.revision, 2);
  assert.equal(readCorr.json.value.document.ink.strokes[0].id, 'stk_corr_after_2');

  const readOrigScratch = await fetchJson(
    f.server.app,
    `/api/v3/scratch-drafts/${runId}/${node0.nodeId}`,
    { cookie: f.student1.cookie, portal: 'student' },
  );
  assert.equal(readOrigScratch.status, 200);
  assert.equal(readOrigScratch.json.value.revision, 1);
  assert.equal(readOrigScratch.json.value.document.ink.strokes[0].id, 'stk_orig_before_submit');
});

test('⑤ 量表评定：交卷前拒写 409、非量表题 400、自评缺项 400、完整自评与 self/custom/agent 最终裁定持久化 200', async (t) => {
  const f = await createTrack1AFixture(t);

  const opened = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/attempt`,
    { method: 'POST', cookie: f.student1.cookie, body: {} },
  );
  const { runId, attemptId } = opened.json.data;
  const boot = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/bootstrap`, {
    cookie: f.student1.cookie,
    portal: 'student',
  });
  const choiceItem = boot.json.value.publicItems.find((it) => it.kind === 'ownclass.question.choice');
  const essayItem = boot.json.value.publicItems.find((it) => it.kind === 'ownclass.question.response');
  const choiceNode = boot.json.value.spec.nodes.find((n) =>
    n.slots.some((s) => s.itemRef?.itemId === choiceItem.itemId),
  );
  const essayNode = boot.json.value.spec.nodes.find((n) =>
    n.slots.some((s) => s.itemRef?.itemId === essayItem.itemId),
  );

  // 交卷前尝试写量表自评 -> 409 DRAFT_LOCKED
  const preSubmitRubric = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric/${essayNode.nodeId}`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      body: {
        kind: 'self',
        ratings: [
          { id: 'r1', level: 3 },
          { id: 'r2', level: 3 },
        ],
        note: '未交卷抢写',
      },
    },
  );
  assert.equal(preSubmitRubric.status, 409);

  // 完成作答并交卷
  for (const [node, payload] of [
    [choiceNode, { kind: 'scalar', value: 'A' }],
    [essayNode, { kind: 'scalar', value: '治理既要有技术精度，也要保留基层服务的温度。' }],
  ]) {
    const del = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/commands`, {
      method: 'POST',
      cookie: f.student1.cookie,
      portal: 'student',
      body: {
        kind: 'submit_delivery',
        operationId: randomUUID(),
        runId,
        nodeId: node.nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: node.slots[0].slotId, payload }],
      },
    });
    assert.equal(del.status, 200, del.text);
  }
  const sub = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/submit`,
    { method: 'POST', cookie: f.student1.cookie, body: { runId } },
  );
  assert.equal(sub.status, 200, sub.text);

  // 对无 rubric 的选择题节点写自评 -> 400 RUBRIC_UNAVAILABLE
  const noRubricPut = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric/${choiceNode.nodeId}`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      body: { kind: 'self', ratings: [{ id: 'r1', level: 3 }] },
    },
  );
  assert.equal(noRubricPut.status, 400);
  assert.equal(noRubricPut.json.error, 'RUBRIC_UNAVAILABLE');

  // 自评缺项（漏掉 r2） -> 400 VALIDATION_ERROR
  const missingItemSelf = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric/${essayNode.nodeId}`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      body: {
        kind: 'self',
        ratings: [{ id: 'r1', level: 3 }],
        note: '漏评了第二项',
      },
    },
  );
  assert.equal(missingItemSelf.status, 400);
  assert.match(missingItemSelf.json.message, /论证结构/);

  // 尚未自评时裁定 decision: 'self' -> 409 RUBRIC_CONFLICT
  const prematureSelfFinal = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric/${essayNode.nodeId}`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      body: { kind: 'final', decision: 'self', note: '无自评硬裁' },
    },
  );
  assert.equal(prematureSelfFinal.status, 409);

  // 完整自评 -> 200
  const validSelf = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric/${essayNode.nodeId}`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      body: {
        kind: 'self',
        ratings: [
          { id: 'r1', level: 3 },
          { id: 'r2', level: 2 },
        ],
        note: '核心对策提到了，但段落过渡偏生硬',
      },
    },
  );
  assert.equal(validSelf.status, 200, validSelf.text);
  assert.equal(validSelf.json.data.self.note, '核心对策提到了，但段落过渡偏生硬');

  // 尚未有 AI 意见时裁定 decision: 'agent' -> 409 RUBRIC_CONFLICT
  const prematureAgentFinal = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric/${essayNode.nodeId}`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      body: { kind: 'final', decision: 'agent', note: '无意见硬采纳' },
    },
  );
  assert.equal(prematureAgentFinal.status, 409);

  // 最终裁定 decision: 'custom' -> 200
  const customFinal = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric/${essayNode.nodeId}`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      body: {
        kind: 'final',
        decision: 'custom',
        ratings: [
          { id: 'r1', level: 4 },
          { id: 'r2', level: 3 },
        ],
        note: '对照参考要点后复核上调',
      },
    },
  );
  assert.equal(customFinal.status, 200, customFinal.text);
  assert.equal(customFinal.json.data.final.decision, 'custom');
  assert.deepEqual(customFinal.json.data.final.ratings, [
    { id: 'r1', level: 4 },
    { id: 'r2', level: 3 },
  ]);

  // 写入 Agent 结构化意见后再执行 decision: 'agent' 裁定并重启验证持久化 -> 200
  const namespaceId = f.server.handle.app.kernel.store.db
    .prepare('SELECT namespace_id FROM host_courses WHERE course_id = ?')
    .get(f.courseId).namespace_id;
  const taskId = randomUUID();
  const agentSaved = saveAgentRubricOpinion(
    f.server.handle.app.kernel.store.db,
    { namespaceId, runId, nodeId: essayNode.nodeId },
    essayItem.publicPayload.rubric,
    {
      ratings: [
        { id: 'r1', level: 3, evidence: '首段点出了技术与温度张力' },
        { id: 'r2', level: 4, evidence: '三层递进结构清晰' },
      ],
      note: '论证层次完整，对策还可补充细则',
      taskId,
    },
    '2026-12-09T12:10:00.000Z',
  );
  assert.equal(agentSaved.ok, true);

  const agentFinal = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric/${essayNode.nodeId}`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      body: { kind: 'final', decision: 'agent', note: '采纳 AI 逐项证据评定' },
    },
  );
  assert.equal(agentFinal.status, 200, agentFinal.text);
  assert.equal(agentFinal.json.data.final.decision, 'agent');
  assert.equal(agentFinal.json.data.final.ratings[1].level, 4);

  // 重启服务后再次 GET /api/student/attempts/:id/rubric 验证 self/agent/final 全量持久化
  f.reopen();
  const persistedGet = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric`,
    { cookie: f.student1.cookie },
  );
  assert.equal(persistedGet.status, 200, persistedGet.text);
  const persistedReview = rubricReviewSchema.parse(persistedGet.json.data[essayNode.nodeId]);
  assert.equal(persistedReview.self?.ratings[0]?.level, 3);
  assert.equal(persistedReview.agent?.taskId, taskId);
  assert.equal(persistedReview.final?.decision, 'agent');
  assert.equal(persistedReview.final?.note, '采纳 AI 逐项证据评定');
});

test('⑥ 量表 AI 参谋全链路 L2 路由契约（F1）：建任务写 pendingAgentTaskId、MCP/页内回信解析未闭合/标准 rubric-opinion 块落库并剥离裸 JSON、损坏块/取消/失败自动释放锁', async (t) => {
  const f = await createTrack1AFixture(t);

  const opened = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/attempt`,
    { method: 'POST', cookie: f.student1.cookie, body: {} },
  );
  const { runId, attemptId } = opened.json.data;
  const boot = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/bootstrap`, {
    cookie: f.student1.cookie,
    portal: 'student',
  });
  const choiceItem = boot.json.value.publicItems.find((it) => it.kind === 'ownclass.question.choice');
  const essayItem = boot.json.value.publicItems.find((it) => it.kind === 'ownclass.question.response');
  const choiceNode = boot.json.value.spec.nodes.find((n) =>
    n.slots.some((s) => s.itemRef?.itemId === choiceItem.itemId),
  );
  const essayNode = boot.json.value.spec.nodes.find((n) =>
    n.slots.some((s) => s.itemRef?.itemId === essayItem.itemId),
  );

  for (const [node, payload] of [
    [choiceNode, { kind: 'scalar', value: 'A' }],
    [essayNode, { kind: 'scalar', value: '既要数据治理提效，也要为老年人保留人工服务窗口。' }],
  ]) {
    const del = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/commands`, {
      method: 'POST',
      cookie: f.student1.cookie,
      portal: 'student',
      body: {
        kind: 'submit_delivery',
        operationId: randomUUID(),
        runId,
        nodeId: node.nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: node.slots[0].slotId, payload }],
      },
    });
    assert.equal(del.status, 200, del.text);
  }
  const sub = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/submit`,
    { method: 'POST', cookie: f.student1.cookie, body: { runId } },
  );
  assert.equal(sub.status, 200, sub.text);

  // 配置 MCP 与页内双连接
  const mcpConn = await fetchJson(f.server.app, '/api/student/ai/connections', {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: { channel: 'mcp', isDefault: true },
  });
  assert.equal(mcpConn.status, 201, mcpConn.text);
  const mcpToken = mcpConn.json.data.credential.token;

  const inappConn = await fetchJson(f.server.app, '/api/student/ai/connections', {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      channel: 'inapp',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-synthetic-rubric-test-1234567890',
      isDefault: false,
    },
  });
  assert.equal(inappConn.status, 201, inappConn.text);

  // 反例 0：错误 materials 键名必被严格 schema 400 拦截
  const badMaterialsRes = await fetchJson(f.server.app, '/api/student/ai/tasks', {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      attemptId,
      questionId: essayNode.nodeId,
      question: '请按量表评定',
      channel: 'mcp',
      materials: { useAnnotation: false, useDraft: false, useFormalInk: false },
      mutationId: randomUUID(),
      purpose: 'rubric_opinion',
    },
  });
  assert.equal(badMaterialsRes.status, 400);
  assert.equal(badMaterialsRes.json.error, 'VALIDATION_ERROR');

  // 1) 正例（MCP 通道 + 未闭合围栏容错补齐）：建任务立写 pendingAgentTaskId -> 回信自动落库 agent 并剥离裸 JSON -> 支持 decision: 'agent'
  const createMcpTask = await fetchJson(f.server.app, '/api/student/ai/tasks', {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      attemptId,
      questionId: essayNode.nodeId,
      question: '请结合量表 r1(要点覆盖)、r2(论证结构) 给出评定并在末尾附 rubric-opinion 围栏块。',
      channel: 'mcp',
      materials: { annotation: false, draft: false, formalInk: false },
      mutationId: randomUUID(),
      purpose: 'rubric_opinion',
    },
  });
  assert.equal(createMcpTask.status, 201, createMcpTask.text);
  const task1 = aiTaskPublicSchema.parse(createMcpTask.json.data);

  const pendingCheck1 = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric`,
    { cookie: f.student1.cookie },
  );
  assert.equal(pendingCheck1.status, 200);
  assert.equal(pendingCheck1.json.data[essayNode.nodeId].pendingAgentTaskId, task1.id);
  assert.equal(pendingCheck1.json.data[essayNode.nodeId].agent, null);

  const claimed1 = await callStudentMcpTool(f.server.app, mcpToken, 'claim_ai_task', {
    taskId: task1.id,
  });
  assert.ok(claimed1.lease?.leaseToken);

  // 故意省略闭合 ``` 验证未闭合围栏容错补齐与裸 JSON 剥离
  const unclosedReplyMd = [
    '你准确抓住了数字化效率与老年人人工窗口之间的张力。',
    '',
    '```rubric-opinion',
    JSON.stringify({
      ratings: [
        { id: 'r1', level: 4, evidence: '明确提出为老年人保留人工服务窗口' },
        { id: 'r2', level: 3, evidence: '并列对比清晰但缺少过渡总结' },
      ],
      note: '论点扎实，结尾可补一段制度衔接总结',
    }),
  ].join('\n');

  await callStudentMcpTool(f.server.app, mcpToken, 'submit_ai_reply', {
    taskId: task1.id,
    leaseToken: claimed1.lease.leaseToken,
    replyMarkdown: unclosedReplyMd,
  });

  const syncedCheck1 = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric`,
    { cookie: f.student1.cookie },
  );
  assert.equal(syncedCheck1.status, 200, syncedCheck1.text);
  const review1 = rubricReviewSchema.parse(syncedCheck1.json.data[essayNode.nodeId]);
  assert.equal(review1.pendingAgentTaskId, null);
  assert.equal(review1.agent?.taskId, task1.id);
  assert.equal(review1.agent?.ratings[0]?.level, 4);
  assert.equal(review1.agent?.ratings[1]?.level, 3);
  assert.equal(review1.agent?.note, '论点扎实，结尾可补一段制度衔接总结');

  const detailRes1 = await fetchJson(f.server.app, `/api/student/ai/tasks/${task1.id}`, {
    cookie: f.student1.cookie,
    portal: 'student',
  });
  assert.equal(detailRes1.status, 200, detailRes1.text);
  const detail1 = aiTaskDetailDataSchema.parse(detailRes1.json.data);
  const assistantMsg1 = detail1.messages.find((m) => m.role === 'assistant');
  assert.ok(assistantMsg1);
  assert.equal(assistantMsg1.contentMd.includes('```rubric-opinion'), false);
  assert.equal(assistantMsg1.contentMd.includes('"ratings"'), false);
  assert.equal(assistantMsg1.contentMd.includes('量表参谋评定意见'), true);
  assert.equal(assistantMsg1.contentMd.includes('**要点覆盖**：4 / 4 档'), true);

  const adoptAgent1 = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric/${essayNode.nodeId}`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      body: { kind: 'final', decision: 'agent', note: '采纳 AI 量表参谋意见' },
    },
  );
  assert.equal(adoptAgent1.status, 200, adoptAgent1.text);
  assert.equal(adoptAgent1.json.data.final.decision, 'agent');

  // 2) 反例 A：回信中 rubric-opinion JSON 损坏时自动释放 pendingAgentTaskId 且不覆盖既有有效 agent
  const createBrokenTask = await fetchJson(f.server.app, '/api/student/ai/tasks', {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      attemptId,
      questionId: essayNode.nodeId,
      question: '再次请求量表参谋（测试损坏 JSON 反例）',
      channel: 'mcp',
      materials: { annotation: false, draft: false, formalInk: false },
      mutationId: randomUUID(),
      purpose: 'rubric_opinion',
    },
  });
  assert.equal(createBrokenTask.status, 201);
  const task2 = aiTaskPublicSchema.parse(createBrokenTask.json.data);
  const pendingCheck2 = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric`,
    { cookie: f.student1.cookie },
  );
  assert.equal(pendingCheck2.json.data[essayNode.nodeId].pendingAgentTaskId, task2.id);

  const claimed2 = await callStudentMcpTool(f.server.app, mcpToken, 'claim_ai_task', {
    taskId: task2.id,
  });
  await callStudentMcpTool(f.server.app, mcpToken, 'submit_ai_reply', {
    taskId: task2.id,
    leaseToken: claimed2.lease.leaseToken,
    replyMarkdown: '分析如下：\n\n```rubric-opinion\n{bad_json: true\n```',
  });

  const unlockedAfterBroken = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric`,
    { cookie: f.student1.cookie },
  );
  assert.equal(unlockedAfterBroken.json.data[essayNode.nodeId].pendingAgentTaskId, null);
  assert.equal(unlockedAfterBroken.json.data[essayNode.nodeId].agent.taskId, task1.id);

  // 3) 反例 B：取消在途任务立即清空 pendingAgentTaskId
  const createCancelTask = await fetchJson(f.server.app, '/api/student/ai/tasks', {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      attemptId,
      questionId: essayNode.nodeId,
      question: '第三次请求量表参谋（测试主动取消解锁）',
      channel: 'mcp',
      materials: { annotation: false, draft: false, formalInk: false },
      mutationId: randomUUID(),
      purpose: 'rubric_opinion',
    },
  });
  assert.equal(createCancelTask.status, 201);
  const task3 = aiTaskPublicSchema.parse(createCancelTask.json.data);

  const cancelRes = await fetchJson(
    f.server.app,
    `/api/student/ai/tasks/${task3.id}/cancel`,
    { method: 'POST', cookie: f.student1.cookie, portal: 'student' },
  );
  assert.equal(cancelRes.status, 200, cancelRes.text);
  const unlockedAfterCancel = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric`,
    { cookie: f.student1.cookie },
  );
  assert.equal(unlockedAfterCancel.json.data[essayNode.nodeId].pendingAgentTaskId, null);

  // 4) 页内通道（AiTaskWorker 自动消费）：先测上游 500 失败解锁反例，再测成功回信自动落库
  let shouldFailHttps = true;
  const httpsStub = t.mock.method(https, 'request', (_url, _options, onResponse) =>
    Object.assign(new EventEmitter(), {
      end() {
        if (shouldFailHttps) {
          const errRes = Object.assign(new PassThrough(), { statusCode: 500 });
          onResponse(errRes);
          errRes.end(JSON.stringify({ error: { message: 'upstream error' } }));
          return;
        }
        const okRes = Object.assign(new PassThrough(), { statusCode: 200 });
        onResponse(okRes);
        okRes.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: [
                    '页内模型复核完毕。',
                    '',
                    '```rubric-opinion',
                    JSON.stringify({
                      ratings: [
                        { id: 'r1', level: 3, evidence: '页内提取核心对策' },
                        { id: 'r2', level: 4, evidence: '页内确认结构严谨' },
                      ],
                      note: '页内参谋自动落库完成',
                    }),
                    '```',
                  ].join('\n'),
                },
              },
            ],
          }),
        );
      },
    }),
  );
  syncBuiltinESMExports();
  t.after(() => {
    httpsStub.mock.restore();
    syncBuiltinESMExports();
  });

  const inappFailCreate = await fetchJson(f.server.app, '/api/student/ai/tasks', {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      attemptId,
      questionId: essayNode.nodeId,
      question: '页内通道失败反例测试',
      channel: 'inapp',
      materials: { annotation: false, draft: false, formalInk: false },
      mutationId: randomUUID(),
      purpose: 'rubric_opinion',
    },
  });
  assert.equal(inappFailCreate.status, 201, inappFailCreate.text);
  const task4 = aiTaskPublicSchema.parse(inappFailCreate.json.data);

  for (let attempt = 0; attempt < 40; attempt += 1) {
    const detail = await fetchJson(f.server.app, `/api/student/ai/tasks/${task4.id}`, {
      cookie: f.student1.cookie,
      portal: 'student',
    });
    if (detail.json?.data?.task?.status === 'failed') break;
    await delay(25);
  }
  const afterInappFail = await fetchJson(
    f.server.app,
    `/api/student/attempts/${attemptId}/rubric`,
    { cookie: f.student1.cookie },
  );
  assert.equal(afterInappFail.json.data[essayNode.nodeId].pendingAgentTaskId, null);

  shouldFailHttps = false;
  const inappOkCreate = await fetchJson(f.server.app, '/api/student/ai/tasks', {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      attemptId,
      questionId: essayNode.nodeId,
      question: '页内通道自动同步测试',
      channel: 'inapp',
      materials: { annotation: false, draft: false, formalInk: false },
      mutationId: randomUUID(),
      purpose: 'rubric_opinion',
    },
  });
  assert.equal(inappOkCreate.status, 201, inappOkCreate.text);
  const task5 = aiTaskPublicSchema.parse(inappOkCreate.json.data);

  let latestRubricReview = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const check = await fetchJson(
      f.server.app,
      `/api/student/attempts/${attemptId}/rubric`,
      { cookie: f.student1.cookie },
    );
    const rev = rubricReviewSchema.parse(check.json.data[essayNode.nodeId]);
    if (rev.agent?.taskId === task5.id) {
      latestRubricReview = rev;
      break;
    }
    await delay(25);
  }
  assert.ok(latestRubricReview, 'expected AiTaskWorker to persist rubric opinion from inapp reply');
  assert.equal(latestRubricReview.pendingAgentTaskId, null);
  assert.equal(latestRubricReview.agent?.note, '页内参谋自动落库完成');
  assert.equal(latestRubricReview.agent?.ratings[1]?.level, 4);
});

test('⑦ 双单元同题号 id=q1 端到端契约（R2 F1/F2）：review-facts 与 context 下发 source_<sha256> questionKey，驱动 wrong-practice 201 组卷、跨卷历史精确隔离同课单元 B 的 q1，且 wn_* 节点量表参谋 201 闭环', async (t) => {
  const {
    studentAttemptContextSchema,
    studentNotebookDataSchema,
    studentQuestionReviewFactsSchema,
  } = await import('@tutor/contract');
  const f = await createTrack1AFixture(t);

  const unitAMd = `---
kind: practice
unit: track1a_same_q1_unit_a
title: 代数第一单元（含 q1）
topic: 配方法
---

::::question{id=q1 type=choice difficulty=2}
单元 A 的第 1 题：$x^2 - 4x + 4 = 0$ 的根是？

- [x] x = 2
- [ ] x = -2

:::solution
绝密单元A解析_SECRET_UNIT_A_Q1_901
:::
::::

::::question{id=q2 type=response difficulty=3}
单元 A 的开放论述题：简述判别式与根的个数关系。

:::rubric
- 公式准确：正确写出 $\\Delta = b^2 - 4ac$
- 分类完整：准确区分大于、等于、小于零三类情形
:::

:::answer
绝密单元A参考答案_SECRET_UNIT_A_Q2_902
:::
::::
`;

  const unitBMd = `---
kind: practice
unit: track1a_same_q1_unit_b
title: 几何第二单元（同题号 q1）
topic: 勾股定理
---

::::question{id=q1 type=choice difficulty=2}
单元 B 的第 1 题：直角边为 3 和 4 的斜边长是？

- [x] 5
- [ ] 6

:::solution
绝密单元B解析_SECRET_UNIT_B_Q1_903
:::
::::
`;

  const impA = await fetchJson(f.server.app, '/api/teacher/import/commit', {
    method: 'POST',
    cookie: f.teacherCookie,
    body: { markdown: unitAMd, filename: 'same-id-unit-a.md' },
  });
  assert.equal(impA.status, 200, impA.text);
  const unitAId = impA.json.data.unitId;

  const impB = await fetchJson(f.server.app, '/api/teacher/import/commit', {
    method: 'POST',
    cookie: f.teacherCookie,
    body: { markdown: unitBMd, filename: 'same-id-unit-b.md' },
  });
  assert.equal(impB.status, 200, impB.text);
  const unitBId = impB.json.data.unitId;

  const mountBoth = await fetchJson(f.server.app, `/api/teacher/courses/${f.courseId}/items`, {
    method: 'POST',
    cookie: f.teacherCookie,
    body: {
      items: [
        { kind: 'unit', refId: unitAId },
        { kind: 'unit', refId: unitBId },
      ],
      visible: true,
    },
  });
  assert.equal(mountBoth.status, 201, mountBoth.text);

  async function completeUnitAttempt(unitId, action, prevRunId, choiceScalar) {
    const openBody = action === 'redo' ? { runId: prevRunId } : {};
    const opened = await fetchJson(
      f.server.app,
      `/api/student/courses/${f.courseId}/units/${unitId}/${action}`,
      { method: 'POST', cookie: f.student1.cookie, body: openBody },
    );
    assert.equal(opened.status, 200, opened.text);
    const { runId, attemptId } = opened.json.data;

    // 交卷前盲测草稿态：校验 /review-facts 与 /context 均下发 source_<sha256> 且零未公布答案泄露
    const preFacts = await fetchJson(
      f.server.app,
      `/api/student/attempts/${attemptId}/review-facts`,
      { cookie: f.student1.cookie },
    );
    assert.equal(preFacts.status, 200, preFacts.text);
    assert.equal(preFacts.text.includes('SECRET_UNIT_'), false);
    const parsedPreFacts = studentQuestionReviewFactsSchema.parse(preFacts.json.data);
    for (const q of parsedPreFacts.questions) {
      assert.match(q.questionKey ?? '', /^source_[0-9a-f]{64}$/);
    }

    const boot = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/bootstrap`, {
      cookie: f.student1.cookie,
      portal: 'student',
    });
    assert.equal(boot.status, 200, boot.text);
    assert.equal(boot.text.includes('SECRET_UNIT_'), false);

    for (const node of boot.json.value.spec.nodes) {
      const item = boot.json.value.publicItems.find((it) => it.itemId === node.slots[0]?.itemRef?.itemId);
      const scalar = item?.kind === 'ownclass.question.choice' ? choiceScalar : '判别式大于零有两个不等实根。';
      const del = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/commands`, {
        method: 'POST',
        cookie: f.student1.cookie,
        portal: 'student',
        body: {
          kind: 'submit_delivery',
          operationId: randomUUID(),
          runId,
          nodeId: node.nodeId,
          attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
          entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: scalar } }],
        },
      });
      assert.equal(del.status, 200, del.text);
    }

    const sub = await fetchJson(
      f.server.app,
      `/api/student/courses/${f.courseId}/units/${unitId}/submit`,
      { method: 'POST', cookie: f.student1.cookie, body: { runId } },
    );
    assert.equal(sub.status, 200, sub.text);
    return { runId, attemptId, spec: boot.json.value.spec, publicItems: boot.json.value.publicItems };
  }

  // 单元 A 第 1 轮（q1 选错 'B'）并写入错因订正笔记
  f.setNow('2026-12-09T14:00:00.000Z');
  const roundA1 = await completeUnitAttempt(unitAId, 'attempt', undefined, 'B');
  const unitAChoiceItem = roundA1.publicItems.find((it) => it.kind === 'ownclass.question.choice');
  const unitAEssayItem = roundA1.publicItems.find((it) => it.kind === 'ownclass.question.response');
  const unitAQ1Node = roundA1.spec.nodes.find((n) => n.slots[0]?.itemRef?.itemId === unitAChoiceItem.itemId);
  const unitAQ2Node = roundA1.spec.nodes.find((n) => n.slots[0]?.itemRef?.itemId === unitAEssayItem.itemId);

  const saveNoteA1 = await fetchJson(
    f.server.app,
    `/api/student/attempts/${roundA1.attemptId}/review-facts/${unitAQ1Node.nodeId}`,
    {
      method: 'PUT',
      cookie: f.student1.cookie,
      body: { kind: 'correction', text: '单元 A 首轮错把平方根正负号看反', expectedRevision: 0 },
    },
  );
  assert.equal(saveNoteA1.status, 200, saveNoteA1.text);

  // 单元 A 第 2 轮重做（q1 依然选错 'B'）
  f.setNow('2026-12-09T14:10:00.000Z');
  const roundA2 = await completeUnitAttempt(unitAId, 'redo', roundA1.runId, 'B');

  // 同课程单元 B 第 1 轮（同样含 id=q1，制造裸题号 'q1' 跨单元歧义）
  f.setNow('2026-12-09T14:20:00.000Z');
  const roundB1 = await completeUnitAttempt(unitBId, 'attempt', undefined, 'B');

  // 从单元 A 第 2 轮的 /review-facts 与 /context 提取公开 questionKey 并对账一致性
  const factsA2Res = await fetchJson(
    f.server.app,
    `/api/student/attempts/${roundA2.attemptId}/review-facts`,
    { cookie: f.student1.cookie },
  );
  assert.equal(factsA2Res.status, 200, factsA2Res.text);
  const factsA2 = studentQuestionReviewFactsSchema.parse(factsA2Res.json.data);
  const factQ1A = factsA2.questions.find((q) => q.nodeId === unitAQ1Node.nodeId);
  const factQ2A = factsA2.questions.find((q) => q.nodeId === unitAQ2Node.nodeId);
  assert.ok(factQ1A?.questionKey);
  assert.ok(factQ2A?.questionKey);

  const ctxA2Res = await fetchJson(
    f.server.app,
    `/api/student/attempts/${roundA2.attemptId}/context`,
    { cookie: f.student1.cookie },
  );
  assert.equal(ctxA2Res.status, 200, ctxA2Res.text);
  const ctxA2 = studentAttemptContextSchema.parse(ctxA2Res.json.data);
  const ctxFactQ1A = ctxA2.questionFacts?.find((q) => q.nodeId === unitAQ1Node.nodeId);
  assert.equal(ctxFactQ1A?.questionId, 'q1');
  assert.equal(ctxFactQ1A?.questionKey, factQ1A.questionKey);

  const factsB1Res = await fetchJson(
    f.server.app,
    `/api/student/attempts/${roundB1.attemptId}/review-facts`,
    { cookie: f.student1.cookie },
  );
  const factsB1 = studentQuestionReviewFactsSchema.parse(factsB1Res.json.data);
  assert.notEqual(factsB1.questions[0]?.questionKey, factQ1A.questionKey);

  // 反例验证 F1：传裸短 ID ['q1'] 必返 400 WRONG_PRACTICE_EMPTY；传提取的 source_<sha256> 必返 201
  const bareWrongLaunch = await fetchJson(f.server.app, '/api/student/wrong-practice', {
    method: 'POST',
    cookie: f.student1.cookie,
    body: { questionIds: ['q1'], scope: { kind: 'result', sourceTitle: '代数第一单元（含 q1）' }, workflowVersion: 1 },
  });
  assert.equal(bareWrongLaunch.status, 400);
  assert.equal(bareWrongLaunch.json.error, 'WRONG_PRACTICE_EMPTY');

  // 教师将单元 A 第 1 轮的开放量表题 q2 批改为 incorrect，使其与客观错题 q1 一并进入可练错题集
  const teacherBootA1 = await fetchJson(
    f.server.app,
    `/api/kernel/runs/${roundA1.runId}/bootstrap`,
    { cookie: f.teacherCookie, portal: 'teacher' },
  );
  assert.equal(teacherBootA1.status, 200, teacherBootA1.text);
  const q2LatestDelId =
    teacherBootA1.json.value.initialView.nodes[unitAQ2Node.nodeId].attempts.at(-1).deliveries.at(-1).factId;
  const q2SlotId = unitAQ2Node.slots[0].slotId;
  const q2Target =
    teacherBootA1.json.value.initialView.nodes[unitAQ2Node.nodeId].feedback?.unitVerdicts?.[0]?.target ?? {
      scope: 'slot',
      deliveryId: q2LatestDelId,
      slotId: q2SlotId,
      unitId: `auto_${q2SlotId}`,
    };
  const gradeQ2Res = await fetchJson(
    f.server.app,
    `/api/kernel/runs/${roundA1.runId}/commands`,
    {
      method: 'POST',
      cookie: f.teacherCookie,
      portal: 'teacher',
      body: {
        kind: 'record_verdict',
        action: 'assert',
        operationId: randomUUID(),
        runId: roundA1.runId,
        target: q2Target,
        lane: 'manual',
        expectedRevision: 'append_only',
        outcome: 'incorrect',
        score: 0,
      },
    },
  );
  assert.equal(gradeQ2Res.status, 200, gradeQ2Res.text);

  f.setNow('2026-12-09T14:30:00.000Z');
  const canonicalWrongLaunch = await fetchJson(f.server.app, '/api/student/wrong-practice', {
    method: 'POST',
    cookie: f.student1.cookie,
    body: {
      questionIds: [factQ1A.questionKey, factQ2A.questionKey],
      scope: { kind: 'result', sourceTitle: '代数第一单元（含 q1）' },
      workflowVersion: 1,
    },
  });
  assert.equal(canonicalWrongLaunch.status, 201, canonicalWrongLaunch.text);
  const wrongRunId = canonicalWrongLaunch.json.data.runId;
  const wrongAttemptId = canonicalWrongLaunch.json.data.attemptId;

  // 反例验证 F2：同课双单元含 id=q1 时，裸 /notebook/questions/q1 静默返 0 轮；传 source_<sha256> 精确返回单元 A 的 3 轮历史与订正笔记
  const ambiguousNotebook = await fetchJson(
    f.server.app,
    '/api/student/notebook/questions/q1',
    { cookie: f.student1.cookie },
  );
  assert.equal(ambiguousNotebook.status, 200, ambiguousNotebook.text);
  assert.equal(ambiguousNotebook.json.data.rounds.length, 0);

  const canonicalNotebook = await fetchJson(
    f.server.app,
    `/api/student/notebook/questions/${encodeURIComponent(factQ1A.questionKey)}`,
    { cookie: f.student1.cookie },
  );
  assert.equal(canonicalNotebook.status, 200, canonicalNotebook.text);
  const parsedNotebook = studentNotebookDataSchema.parse(canonicalNotebook.json.data);
  assert.equal(parsedNotebook.rounds.length, 2);
  assert.equal(parsedNotebook.rounds[0]?.correctionNote?.text, '单元 A 首轮错把平方根正负号看反');
  assert.deepEqual(
    parsedNotebook.rounds.map((r) => r.attemptId),
    [roundA1.attemptId, roundA2.attemptId],
  );
  assert.equal(parsedNotebook.rounds.some((r) => r.attemptId === roundB1.attemptId), false);

  // 交卷错题重练卷后验证 wn_* 节点：review-facts 仍保持原单元 questionKey，且用 wn_* nodeId 发起量表 AI 参谋返回 201（不 404）
  const wrongBoot = await fetchJson(f.server.app, `/api/kernel/runs/${wrongRunId}/bootstrap`, {
    cookie: f.student1.cookie,
    portal: 'student',
  });
  assert.equal(wrongBoot.status, 200, wrongBoot.text);
  for (const wnNode of wrongBoot.json.value.spec.nodes) {
    assert.match(wnNode.nodeId, /^wn_[0-9a-f]{64}$/);
    await fetchJson(f.server.app, `/api/kernel/runs/${wrongRunId}/commands`, {
      method: 'POST',
      cookie: f.student1.cookie,
      portal: 'student',
      body: {
        kind: 'submit_delivery',
        operationId: randomUUID(),
        runId: wrongRunId,
        nodeId: wnNode.nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: wnNode.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
      },
    });
  }
  const wrongSub = await fetchJson(
    f.server.app,
    `/api/student/wrong-practice/${wrongRunId}/submit`,
    { method: 'POST', cookie: f.student1.cookie, body: {} },
  );
  assert.equal(wrongSub.status, 200, wrongSub.text);

  const wrongFactsRes = await fetchJson(
    f.server.app,
    `/api/student/attempts/${wrongAttemptId}/review-facts`,
    { cookie: f.student1.cookie },
  );
  assert.equal(wrongFactsRes.status, 200, wrongFactsRes.text);
  const wrongFacts = studentQuestionReviewFactsSchema.parse(wrongFactsRes.json.data);
  const wnEssayFact = wrongFacts.questions.find((q) => q.questionKey === factQ2A.questionKey);
  assert.ok(wnEssayFact);
  assert.match(wnEssayFact.nodeId, /^wn_[0-9a-f]{64}$/);

  const mcpConn = await fetchJson(f.server.app, '/api/student/ai/connections', {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: { channel: 'mcp', isDefault: true },
  });
  assert.equal(mcpConn.status, 201, mcpConn.text);

  const wnRubricTaskRes = await fetchJson(f.server.app, '/api/student/ai/tasks', {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      attemptId: wrongAttemptId,
      questionId: wnEssayFact.nodeId,
      question: '请按公开量表评定错题重练卷中的论述作答',
      channel: 'mcp',
      materials: { annotation: false, draft: false, formalInk: false },
      mutationId: randomUUID(),
      purpose: 'rubric_opinion',
    },
  });
  assert.equal(wnRubricTaskRes.status, 201, wnRubricTaskRes.text);

  const notebookAfterWrongSub = await fetchJson(
    f.server.app,
    `/api/student/notebook/questions/${encodeURIComponent(factQ1A.questionKey)}`,
    { cookie: f.student1.cookie },
  );
  assert.equal(notebookAfterWrongSub.status, 200, notebookAfterWrongSub.text);
  assert.deepEqual(
    studentNotebookDataSchema.parse(notebookAfterWrongSub.json.data).rounds.map((r) => r.attemptId),
    [roundA1.attemptId, roundA2.attemptId, wrongAttemptId],
  );
});
