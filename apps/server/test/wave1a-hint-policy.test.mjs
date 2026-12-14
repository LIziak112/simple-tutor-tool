import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOwnClassV3Server } from '../dist/v3-app.js';

function cookiePair(response) {
  const raw = response.headers.get('set-cookie');
  assert.ok(raw, 'expected Set-Cookie header');
  return raw.split(';')[0];
}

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

const HINT_UNIT_MARKDOWN = `---
kind: practice
unit: wave1a_hint_unit
title: 渐进提示与防泄露验证卷
topic: 一元二次方程
practice:
  feedback: after_attempt
---

::::question{id=q_two_hints type=choice difficulty=2}
已知方程 $x^2 - 5x + 6 = 0$，下列哪个是它的根？

- [ ] $1$
- [x] $2$
- [ ] $4$

:::hint
提示一：尝试把常数项 $6$ 分解成两个负数之积。
:::

:::hint
提示二：$(x - 2)(x - 3) = 0$。
:::

:::solution
绝密解析_SECRET_SOL_WAVE1A_901：因式分解得 $(x-2)(x-3)=0$，故根为 $2$ 或 $3$。
:::
::::

::::question{id=q_no_hints type=fill difficulty=2}
计算：$3 + 4 =$ [[7]]

:::solution
绝密解析_SECRET_SOL_WAVE1A_902：直接相加得 7。
:::
::::
`;

async function createWave1AFixture(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-wave1a-hints-'));
  let nowIso = '2026-12-13T10:00:00.000Z';
  const clock = {
    nowIso: () => nowIso,
    monotonicMs: () => Date.parse(nowIso),
  };
  const server = createOwnClassV3Server({
    databasePath: path.join(tmpDir, 'ownclass.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir: path.join(tmpDir, 'backups'),
    clock,
    adminPrincipalIds: [],
  });
  t.after(() => {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const setup = await fetchJson(server.app, '/api/public/teacher/setup', {
    method: 'POST',
    body: { loginName: 'wave1a_teacher', password: 'Password123!' },
  });
  assert.equal(setup.status, 201, setup.text);
  const teacherCookie = cookiePair(setup.res);

  const courseRes = await fetchJson(server.app, '/api/teacher/courses', {
    method: 'POST',
    cookie: teacherCookie,
    body: { name: 'Wave1A 代数课', description: '提示链路与防泄露验证' },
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

  const student1 = await createStudent('张同学', 'wave1a_s1');
  const student2 = await createStudent('李同学', 'wave1a_s2');

  const addMember = await fetchJson(server.app, `/api/teacher/courses/${courseId}/members`, {
    method: 'POST',
    cookie: teacherCookie,
    body: { studentIds: [student1.id, student2.id] },
  });
  assert.equal(addMember.status, 200, addMember.text);

  const imported = await fetchJson(server.app, '/api/teacher/import/commit', {
    method: 'POST',
    cookie: teacherCookie,
    body: { markdown: HINT_UNIT_MARKDOWN, filename: 'wave1a-hints.md' },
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
    server,
    teacherCookie,
    courseId,
    unitId,
    student1,
    student2,
    setNow(iso) {
      nowIso = iso;
    },
  };
}

function assertZeroAnswerOrSolutionLeak(nodeFeedback, rawText, contextLabel) {
  assert.equal(
    rawText.includes('SECRET_SOL_WAVE1A_901'),
    false,
    `${contextLabel}: must never leak Q1 solution`,
  );
  assert.equal(
    rawText.includes('SECRET_SOL_WAVE1A_902'),
    false,
    `${contextLabel}: must never leak Q2 solution`,
  );
  if (nodeFeedback !== undefined) {
    assert.equal(
      nodeFeedback.verdictFields,
      undefined,
      `${contextLabel}: pre-submit hint feedback must not include verdictFields`,
    );
    const assets = nodeFeedback.assets ?? {};
    assert.equal('answer' in assets, false, `${contextLabel}: must never disclose answer asset`);
    assert.equal('solution' in assets, false, `${contextLabel}: must never disclose solution asset`);
    assert.equal('question' in assets, false, `${contextLabel}: must never disclose raw question asset`);
  }
}

test('X-01: 作业逐题模式(per_question)交卷前支持渐进解锁 hint_1/hint_2，且严格零泄露 answer/solution；存量旧 instant 规格自动升级', async (t) => {
  const f = await createWave1AFixture(t);

  const createdAssignment = await fetchJson(f.server.app, '/api/teacher/assignments', {
    method: 'POST',
    cookie: f.teacherCookie,
    body: {
      title: '逐题提示作业',
      courseId: f.courseId,
      unitIds: [f.unitId],
      studentIds: [f.student1.id, f.student2.id],
      answerRelease: 'on_submit',
      allowPerQuestionFeedback: true,
    },
  });
  assert.equal(createdAssignment.status, 201, createdAssignment.text);
  const assignmentId = createdAssignment.json.data.assignments[0].id;

  const opened = await fetchJson(
    f.server.app,
    `/api/student/assignments/${assignmentId}/attempt`,
    {
      method: 'POST',
      cookie: f.student1.cookie,
      portal: 'student',
      body: { workflowVersion: 1, feedbackMode: 'per_question' },
    },
  );
  assert.equal(opened.status, 200, opened.text);
  assert.equal(opened.json.data.feedbackMode, 'per_question');
  const runId = opened.json.data.runId;

  const boot = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/bootstrap`, {
    cookie: f.student1.cookie,
    portal: 'student',
  });
  assert.equal(boot.status, 200, boot.text);
  const [n1, n2] = boot.json.value.spec.nodes;
  assert.ok(n1 && n2, 'expected 2 question nodes');
  assert.equal(boot.json.value.initialView.nodes[n1.nodeId].feedback, undefined);
  assert.equal(
    boot.json.value.initialView.nodes[n1.nodeId].allowedCommands.includes('request_hint'),
    true,
  );
  assertZeroAnswerOrSolutionLeak(undefined, boot.text, 'assignment initial bootstrap');

  // 第 1 次点击「给我一点提示」：仅披露 hint_1，不披露 hint_2/answer/solution
  const hint1 = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/commands`, {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      kind: 'record_observation',
      operationId: 'op_asgn_hint_1',
      runId,
      nodeId: n1.nodeId,
      observationType: 'hint',
      meta: { source: 'hint-button' },
    },
  });
  assert.equal(hint1.status, 200, hint1.text);
  const fb1 = hint1.json.value.view.nodes[n1.nodeId].feedback;
  assert.ok(fb1, 'expected hint_1 feedback after first hint observation');
  assert.deepEqual(Object.keys(fb1.assets), ['hint_1']);
  assert.match(String(fb1.assets.hint_1), /提示一/);
  assertZeroAnswerOrSolutionLeak(fb1, hint1.text, 'assignment after hint_1');

  // 刷新 /view 仍稳定返回已解锁的 hint_1 且零泄露
  const viewAfterHint1 = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/view`, {
    cookie: f.student1.cookie,
    portal: 'student',
  });
  assert.equal(viewAfterHint1.status, 200);
  assert.deepEqual(
    Object.keys(viewAfterHint1.json.value.nodes[n1.nodeId].feedback.assets),
    ['hint_1'],
  );
  assertZeroAnswerOrSolutionLeak(
    viewAfterHint1.json.value.nodes[n1.nodeId].feedback,
    viewAfterHint1.text,
    'assignment /view after hint_1',
  );

  // 第 2 次点击「给我一点提示」：渐进解锁 hint_1 + hint_2，仍严格零泄露 answer/solution
  const hint2 = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/commands`, {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      kind: 'record_observation',
      operationId: 'op_asgn_hint_2',
      runId,
      nodeId: n1.nodeId,
      observationType: 'hint',
      meta: { source: 'hint-button' },
    },
  });
  assert.equal(hint2.status, 200, hint2.text);
  const fb2 = hint2.json.value.view.nodes[n1.nodeId].feedback;
  assert.ok(fb2);
  assert.deepEqual(Object.keys(fb2.assets).sort(), ['hint_1', 'hint_2']);
  assert.match(String(fb2.assets.hint_2), /提示二/);
  assertZeroAnswerOrSolutionLeak(fb2, hint2.text, 'assignment after hint_2');

  // 对无提示题目请求 hint 观测不会泄露 answer 或 solution
  const noHintProbe = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/commands`, {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      kind: 'record_observation',
      operationId: 'op_asgn_no_hint_probe',
      runId,
      nodeId: n2.nodeId,
      observationType: 'hint',
      meta: { source: 'probe' },
    },
  });
  assert.equal(noHintProbe.status, 200, noHintProbe.text);
  assert.equal(noHintProbe.json.value.view.nodes[n2.nodeId].feedback, undefined);
  assertZeroAnswerOrSolutionLeak(undefined, noHintProbe.text, 'assignment 0-hint question probe');

  // 提交第 1 题作答后（逐题模式），正常披露判分与 answer/solution
  const submitN1 = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/commands`, {
    method: 'POST',
    cookie: f.student1.cookie,
    portal: 'student',
    body: {
      kind: 'submit_delivery',
      operationId: 'op_asgn_submit_n1',
      runId,
      nodeId: n1.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '1' } }],
    },
  });
  assert.equal(submitN1.status, 200, submitN1.text);
  const postSubmitFb = submitN1.json.value.view.nodes[n1.nodeId].feedback;
  assert.ok(postSubmitFb?.verdictFields, 'post-submit should disclose verdictFields');
  assert.ok('answer' in (postSubmitFb.assets ?? {}), 'post-submit should disclose answer');
  assert.match(String(postSubmitFb.assets.solution), /SECRET_SOL_WAVE1A_901/);

  // 模拟存量旧库中 allowedScaffolds 为空的旧 instant 规格：新学生打开时自动升级到 instant_h2
  const db = f.server.handle.app.kernel.store.db;
  const oldInstantSpecId = `assignment_${assignmentId}_instant_1_0_0`;
  const row = db
    .prepare('SELECT spec_json FROM compiled_specs WHERE spec_id = ?')
    .get(oldInstantSpecId);
  assert.ok(row, 'expected initial instant spec row');
  const legacyJson = JSON.parse(row.spec_json);
  legacyJson.defaultPolicies.reveal.allowedScaffolds = [];
  delete legacyJson.defaultPolicies.feedback.progressiveHintAssetKeys;
  db.prepare('UPDATE compiled_specs SET spec_json = ? WHERE spec_id = ?').run(
    JSON.stringify(legacyJson),
    oldInstantSpecId,
  );

  const openedLegacyUpgrade = await fetchJson(
    f.server.app,
    `/api/student/assignments/${assignmentId}/attempt`,
    {
      method: 'POST',
      cookie: f.student2.cookie,
      portal: 'student',
      body: { workflowVersion: 1, feedbackMode: 'per_question' },
    },
  );
  assert.equal(openedLegacyUpgrade.status, 200, openedLegacyUpgrade.text);
  const upgradedRunId = openedLegacyUpgrade.json.data.runId;
  const upgradedBoot = await fetchJson(
    f.server.app,
    `/api/kernel/runs/${upgradedRunId}/bootstrap`,
    { cookie: f.student2.cookie, portal: 'student' },
  );
  assert.equal(upgradedBoot.status, 200);
  assert.equal(upgradedBoot.json.value.spec.specId, oldInstantSpecId);
  assert.equal(upgradedBoot.json.value.spec.version, '1.0.1');
  assert.equal(
    db.prepare('SELECT spec_version FROM host_assignments WHERE id = ?').pluck().get(assignmentId),
    '1.0.0',
  );
  assert.equal(f.server.handle.app.kernel.engine.getRunAnchor(runId)?.specVersion, '1.0.0');
  const blindSpecRow = db
    .prepare('SELECT spec_json FROM compiled_specs WHERE spec_id = ? AND version = ?')
    .get(`assignment_${assignmentId}_blind_1_0_0`, '1.0.0');
  const blindSpecParsed = JSON.parse(blindSpecRow.spec_json);
  assert.deepEqual(
    upgradedBoot.json.value.spec.nodes.map((n) => n.nodeId),
    blindSpecParsed.nodes.map((n) => n.nodeId),
    'blind and instant assignment specs must share identical mode-neutral an_* node IDs',
  );
  const upgradedNodeId = upgradedBoot.json.value.spec.nodes[0].nodeId;
  const upgradedHint = await fetchJson(
    f.server.app,
    `/api/kernel/runs/${upgradedRunId}/commands`,
    {
      method: 'POST',
      cookie: f.student2.cookie,
      portal: 'student',
      body: {
        kind: 'record_observation',
        operationId: 'op_asgn_legacy_upgraded_hint1',
        runId: upgradedRunId,
        nodeId: upgradedNodeId,
        observationType: 'hint',
        meta: { source: 'hint-button' },
      },
    },
  );
  assert.equal(upgradedHint.status, 200, upgradedHint.text);
  assert.deepEqual(
    Object.keys(upgradedHint.json.value.view.nodes[upgradedNodeId].feedback.assets),
    ['hint_1'],
  );
  assertZeroAnswerOrSolutionLeak(
    upgradedHint.json.value.view.nodes[upgradedNodeId].feedback,
    upgradedHint.text,
    'upgraded legacy instant assignment hint_1',
  );

  // F1.1 Blocker Regression: pre-submit hint_1 at 0 deliveries must NOT flip answersReleased or unlock correction draft
  const upgradedAttemptId = openedLegacyUpgrade.json.data.attemptId;
  const ctxDuringHint = await fetchJson(
    f.server.app,
    `/api/student/attempts/${upgradedAttemptId}/context`,
    { cookie: f.student2.cookie, portal: 'student' },
  );
  assert.equal(ctxDuringHint.status, 200, ctxDuringHint.text);
  assert.equal(ctxDuringHint.json.data.answersReleased, false, 'pre-submit hint must not flip answersReleased');

  const correctionWriteDuringHint = await fetchJson(
    f.server.app,
    `/api/v3/scratch-drafts/${upgradedRunId}/${upgradedNodeId}?phase=correction`,
    {
      method: 'PUT',
      cookie: f.student2.cookie,
      portal: 'student',
      body: {
        expectedRevision: 0,
        mutationId: 'mut_f1_1_guard',
        document: { version: 1, ink: { width: 1000, strokes: [] } },
      },
    },
  );
  assert.equal(correctionWriteDuringHint.status, 409, 'pre-submit hint must not bypass 409 DRAFT_LOCKED on correction phase');
});

test('X-02 & Blind Anti-Leakage: 课程普通练习逐题模式支持渐进提示且零泄露答案；整卷/after_due 盲评模式严格禁止泄露任何提示或答案', async (t) => {
  const f = await createWave1AFixture(t);

  // 1) 课程普通练习逐题模式（per_question）
  const instantOpen = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/attempt`,
    {
      method: 'POST',
      cookie: f.student1.cookie,
      portal: 'student',
      body: { workflowVersion: 1, feedbackMode: 'per_question' },
    },
  );
  assert.equal(instantOpen.status, 200, instantOpen.text);
  assert.equal(instantOpen.json.data.feedbackMode, 'per_question');
  const instantRunId = instantOpen.json.data.runId;

  const instantBoot = await fetchJson(
    f.server.app,
    `/api/kernel/runs/${instantRunId}/bootstrap`,
    { cookie: f.student1.cookie, portal: 'student' },
  );
  assert.equal(instantBoot.status, 200);
  const courseNode1 = instantBoot.json.value.spec.nodes[0];
  assert.equal(
    instantBoot.json.value.initialView.nodes[courseNode1.nodeId].allowedCommands.includes('request_hint'),
    true,
  );

  const courseHint1 = await fetchJson(
    f.server.app,
    `/api/kernel/runs/${instantRunId}/commands`,
    {
      method: 'POST',
      cookie: f.student1.cookie,
      portal: 'student',
      body: {
        kind: 'record_observation',
        operationId: 'op_course_instant_hint_1',
        runId: instantRunId,
        nodeId: courseNode1.nodeId,
        observationType: 'hint',
        meta: { source: 'hint-button' },
      },
    },
  );
  assert.equal(courseHint1.status, 200, courseHint1.text);
  const courseFb1 = courseHint1.json.value.view.nodes[courseNode1.nodeId].feedback;
  assert.ok(courseFb1);
  assert.deepEqual(Object.keys(courseFb1.assets), ['hint_1']);
  assert.match(String(courseFb1.assets.hint_1), /提示一/);
  assertZeroAnswerOrSolutionLeak(courseFb1, courseHint1.text, 'course instant unit hint_1');

  const courseHint2 = await fetchJson(
    f.server.app,
    `/api/kernel/runs/${instantRunId}/commands`,
    {
      method: 'POST',
      cookie: f.student1.cookie,
      portal: 'student',
      body: {
        kind: 'record_observation',
        operationId: 'op_course_instant_hint_2',
        runId: instantRunId,
        nodeId: courseNode1.nodeId,
        observationType: 'hint',
        meta: { source: 'hint-button' },
      },
    },
  );
  assert.equal(courseHint2.status, 200, courseHint2.text);
  const courseFb2 = courseHint2.json.value.view.nodes[courseNode1.nodeId].feedback;
  assert.deepEqual(Object.keys(courseFb2.assets).sort(), ['hint_1', 'hint_2']);
  assertZeroAnswerOrSolutionLeak(courseFb2, courseHint2.text, 'course instant unit hint_2');

  // 2) after_due 截止后公布盲评作业：交卷前后截止前绝不泄露任何提示或答案
  const blindAssignment = await fetchJson(f.server.app, '/api/teacher/assignments', {
    method: 'POST',
    cookie: f.teacherCookie,
    body: {
      title: '截止后公布盲评卷',
      courseId: f.courseId,
      unitIds: [f.unitId],
      studentIds: [f.student2.id],
      dueAt: '2026-12-20T10:00:00.000Z',
      answerRelease: 'after_due',
      allowPerQuestionFeedback: false,
    },
  });
  assert.equal(blindAssignment.status, 201, blindAssignment.text);
  const blindOpen = await fetchJson(
    f.server.app,
    `/api/student/assignments/${blindAssignment.json.data.assignments[0].id}/attempt`,
    {
      method: 'POST',
      cookie: f.student2.cookie,
      portal: 'student',
      body: { workflowVersion: 1, feedbackMode: 'after_attempt' },
    },
  );
  assert.equal(blindOpen.status, 200, blindOpen.text);
  const blindRunId = blindOpen.json.data.runId;
  const blindBoot = await fetchJson(
    f.server.app,
    `/api/kernel/runs/${blindRunId}/bootstrap`,
    { cookie: f.student2.cookie, portal: 'student' },
  );
  const blindNode1 = blindBoot.json.value.spec.nodes[0];
  assert.equal(
    blindBoot.json.value.initialView.nodes[blindNode1.nodeId].allowedCommands.includes('request_hint'),
    false,
  );
  const blindProbe = await fetchJson(
    f.server.app,
    `/api/kernel/runs/${blindRunId}/commands`,
    {
      method: 'POST',
      cookie: f.student2.cookie,
      portal: 'student',
      body: {
        kind: 'record_observation',
        operationId: 'op_after_due_blind_probe',
        runId: blindRunId,
        nodeId: blindNode1.nodeId,
        observationType: 'hint',
        meta: { source: 'probe' },
      },
    },
  );
  if (blindProbe.status === 200) {
    assert.equal(blindProbe.json.value.view.nodes[blindNode1.nodeId].feedback, undefined);
  }
  assertZeroAnswerOrSolutionLeak(undefined, blindProbe.text, 'after_due blind assignment probe');
});
