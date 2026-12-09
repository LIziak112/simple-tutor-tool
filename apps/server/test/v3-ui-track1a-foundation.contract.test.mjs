import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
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
