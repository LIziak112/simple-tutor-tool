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

function assertPreSubmitHintOnlyZeroLeakage(nodeFeedback, rawText, label) {
  assert.equal(rawText.includes('SECRET_SOL_INTERROGATE_1'), false, `${label}: must never leak solution`);
  assert.ok(nodeFeedback, `${label}: expected pre-submit hint feedback`);
  assert.equal(nodeFeedback.verdictFields, undefined, `${label}: must not expose verdictFields pre-submit`);
  const assets = nodeFeedback.assets ?? {};
  assert.equal('answer' in assets, false, `${label}: must not expose answer asset pre-submit`);
  assert.equal('solution' in assets, false, `${label}: must not expose solution asset pre-submit`);
}

const UNIT_MD = `---
kind: practice
unit: interrogate_w1_unit
title: Interrogate Wave1 验证卷
topic: 代数
practice:
  feedback: after_attempt
---

::::question{id=q_hint_target type=choice difficulty=2}
已知 $x + 2 = 5$，则 $x =$？

- [ ] $1$
- [x] $3$
- [ ] $5$

:::hint
提示一_HINT1_MARKER：两边同时减去 2。
:::

:::hint
提示二_HINT2_MARKER：$5 - 2 = 3$。
:::

:::solution
绝密解析_SECRET_SOL_INTERROGATE_1：移项得 $x = 3$。
:::
::::
`;

async function setupServerFixture(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-interrogate-w1-'));
  let nowIso = '2026-12-13T10:00:00.000Z';
  const clock = {
    nowIso: () => nowIso,
    monotonicMs: () => Date.parse(nowIso),
  };
  const dbPath = path.join(tmpDir, 'ownclass.db');
  const blobDir = path.join(tmpDir, 'blobs');
  const backupDir = path.join(tmpDir, 'backups');

  let server = createOwnClassV3Server({
    databasePath: dbPath,
    blobDir,
    backupDir,
    clock,
    adminPrincipalIds: [],
  });
  t.after(() => {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const setup = await fetchJson(server.app, '/api/public/teacher/setup', {
    method: 'POST',
    body: { loginName: 'interrogate_t', password: 'Password123!' },
  });
  assert.equal(setup.status, 201);
  const teacherCookie = cookiePair(setup.res);

  const courseRes = await fetchJson(server.app, '/api/teacher/courses', {
    method: 'POST',
    cookie: teacherCookie,
    body: { name: 'Interrogate 课程', description: 'Clean-room audit' },
  });
  assert.equal(courseRes.status, 201);
  const courseId = courseRes.json.data.id;

  const mkStudent = async (name, login) => {
    const r = await fetchJson(server.app, '/api/teacher/students', {
      method: 'POST',
      cookie: teacherCookie,
      body: { displayName: name, loginName: login },
    });
    assert.equal(r.status, 201);
    const l = await fetchJson(server.app, `/api/public/s/${encodeURIComponent(r.json.data.linkToken)}`);
    assert.equal(l.status, 200);
    return { id: r.json.data.student.id, cookie: cookiePair(l.res) };
  };

  const s1 = await mkStudent('学生甲', 'interrogate_s1');
  const s2 = await mkStudent('学生乙', 'interrogate_s2');

  await fetchJson(server.app, `/api/teacher/courses/${courseId}/members`, {
    method: 'POST',
    cookie: teacherCookie,
    body: { studentIds: [s1.id, s2.id] },
  });

  await fetchJson(server.app, '/api/teacher/settings/practice-feedback', {
    method: 'PUT',
    cookie: teacherCookie,
    body: { practiceFeedbackPolicy: 'student_choice' },
  });

  const imp = await fetchJson(server.app, '/api/teacher/import/commit', {
    method: 'POST',
    cookie: teacherCookie,
    body: { markdown: UNIT_MD, filename: 'interrogate-unit.md' },
  });
  assert.equal(imp.status, 200);
  const unitId = imp.json.data.unitId;

  await fetchJson(server.app, `/api/teacher/courses/${courseId}/items`, {
    method: 'POST',
    cookie: teacherCookie,
    body: { items: [{ kind: 'unit', refId: unitId }], visible: true },
  });

  return {
    get server() {
      return server;
    },
    restartServer() {
      server.close();
      server = createOwnClassV3Server({
        databasePath: dbPath,
        blobDir,
        backupDir,
        clock,
        adminPrincipalIds: [],
      });
      return server;
    },
    teacherCookie,
    courseId,
    unitId,
    s1,
    s2,
    setNow(iso) {
      nowIso = iso;
    },
  };
}

test('H1 [1A X-01/X-02]: Host session/attempt endpoints project unlocked pre-submit hints consistently without leaking answers or solutions', async (t) => {
  const f = await setupServerFixture(t);

  // 1) Assignment per_question
  const asgnRes = await fetchJson(f.server.app, '/api/teacher/assignments', {
    method: 'POST',
    cookie: f.teacherCookie,
    body: {
      title: '逐题提示作业',
      courseId: f.courseId,
      unitIds: [f.unitId],
      studentIds: [f.s1.id],
      answerRelease: 'on_submit',
      allowPerQuestionFeedback: true,
    },
  });
  const assignmentId = asgnRes.json.data.assignments[0].id;
  const asgnOpen = await fetchJson(f.server.app, `/api/student/assignments/${assignmentId}/attempt`, {
    method: 'POST',
    cookie: f.s1.cookie,
    portal: 'student',
    body: { workflowVersion: 1, feedbackMode: 'per_question' },
  });
  const asgnRunId = asgnOpen.json.data.runId;
  const asgnBoot = await fetchJson(f.server.app, `/api/kernel/runs/${asgnRunId}/bootstrap`, {
    cookie: f.s1.cookie,
    portal: 'student',
  });
  const asgnNodeId = asgnBoot.json.value.spec.nodes[0].nodeId;

  const asgnHintCmd = await fetchJson(f.server.app, `/api/kernel/runs/${asgnRunId}/commands`, {
    method: 'POST',
    cookie: f.s1.cookie,
    portal: 'student',
    body: {
      kind: 'record_observation',
      operationId: 'op_h1_asgn_hint1',
      runId: asgnRunId,
      nodeId: asgnNodeId,
      observationType: 'hint',
      meta: { source: 'student_workspace' },
    },
  });
  assert.equal(asgnHintCmd.status, 200);
  const cmdView = asgnHintCmd.json.value.view;
  assert.deepEqual(Object.keys(cmdView.nodes[asgnNodeId].feedback?.assets ?? {}), ['hint_1']);

  const asgnSession = await fetchJson(f.server.app, `/api/student/assignments/${assignmentId}/session`, {
    cookie: f.s1.cookie,
    portal: 'student',
  });
  assert.equal(asgnSession.status, 200);
  const sessionView = asgnSession.json.data.attempt.view;

  // 2) Course practice per_question
  const courseOpen = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/attempt`,
    {
      method: 'POST',
      cookie: f.s1.cookie,
      portal: 'student',
      body: { workflowVersion: 1, feedbackMode: 'per_question' },
    },
  );
  const courseRunId = courseOpen.json.data.runId;
  const courseBoot = await fetchJson(f.server.app, `/api/kernel/runs/${courseRunId}/bootstrap`, {
    cookie: f.s1.cookie,
    portal: 'student',
  });
  const courseNodeId = courseBoot.json.value.spec.nodes[0].nodeId;

  const courseHintCmd = await fetchJson(f.server.app, `/api/kernel/runs/${courseRunId}/commands`, {
    method: 'POST',
    cookie: f.s1.cookie,
    portal: 'student',
    body: {
      kind: 'record_observation',
      operationId: 'op_h1_course_hint1',
      runId: courseRunId,
      nodeId: courseNodeId,
      observationType: 'hint',
      meta: { source: 'student_workspace' },
    },
  });
  assert.equal(courseHintCmd.status, 200);
  assert.deepEqual(
    Object.keys(courseHintCmd.json.value.view.nodes[courseNodeId].feedback?.assets ?? {}),
    ['hint_1'],
  );

  const courseRefresh = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/attempt`,
    {
      method: 'POST',
      cookie: f.s1.cookie,
      portal: 'student',
      body: {},
    },
  );
  assert.equal(courseRefresh.status, 200);
  const courseRefreshView = courseRefresh.json.data.view;

  // 3) Submit wrong answer on assignment so we can launch wrong-question retry in per_question mode
  await fetchJson(f.server.app, `/api/kernel/runs/${asgnRunId}/commands`, {
    method: 'POST',
    cookie: f.s1.cookie,
    portal: 'student',
    body: {
      kind: 'submit_delivery',
      operationId: 'op_h1_submit_wrong',
      runId: asgnRunId,
      nodeId: asgnNodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
    },
  });
  await fetchJson(f.server.app, `/api/student/assignments/${assignmentId}/submit`, {
    method: 'POST',
    cookie: f.s1.cookie,
    portal: 'student',
    body: { runId: asgnRunId },
  });
  const ctxRes = await fetchJson(f.server.app, `/api/student/attempts/${asgnRunId}/context`, {
    cookie: f.s1.cookie,
    portal: 'student',
  });
  const qKey = ctxRes.json.data.questionFacts[0].questionKey;
  const wrongStart = await fetchJson(f.server.app, '/api/student/wrong-practice', {
    method: 'POST',
    cookie: f.s1.cookie,
    portal: 'student',
    body: {
      questionIds: [qKey],
      workflowVersion: 1,
      feedbackMode: 'per_question',
      scope: { kind: 'result', sourceTitle: '错题重练' },
    },
  });
  assert.equal(wrongStart.status, 201, wrongStart.text);
  const wrongId = wrongStart.json.data.id ?? wrongStart.json.data.attemptId;
  const wrongRunId = wrongStart.json.data.runId;
  const wrongBoot = await fetchJson(f.server.app, `/api/kernel/runs/${wrongRunId}/bootstrap`, {
    cookie: f.s1.cookie,
    portal: 'student',
  });
  const wrongNodeId = wrongBoot.json.value.spec.nodes[0].nodeId;

  const wrongHintCmd = await fetchJson(f.server.app, `/api/kernel/runs/${wrongRunId}/commands`, {
    method: 'POST',
    cookie: f.s1.cookie,
    portal: 'student',
    body: {
      kind: 'record_observation',
      operationId: 'op_h1_wrong_hint1',
      runId: wrongRunId,
      nodeId: wrongNodeId,
      observationType: 'hint',
      meta: { source: 'student_workspace' },
    },
  });
  assert.equal(wrongHintCmd.status, 200, wrongHintCmd.text);
  assert.deepEqual(
    Object.keys(wrongHintCmd.json.value.view.nodes[wrongNodeId].feedback?.assets ?? {}),
    ['hint_1'],
  );

  const wrongRefresh = await fetchJson(
    f.server.app,
    `/api/student/wrong-practice/${encodeURIComponent(wrongId)}`,
    {
      cookie: f.s1.cookie,
      portal: 'student',
    },
  );
  assert.equal(wrongRefresh.status, 200, wrongRefresh.text);
  const wrongRefreshView = wrongRefresh.json.data.view;

  assert.deepEqual(Object.keys(sessionView.nodes[asgnNodeId].feedback?.assets ?? {}), ['hint_1']);
  assert.deepEqual(Object.keys(courseRefreshView.nodes[courseNodeId].feedback?.assets ?? {}), ['hint_1']);
  assert.deepEqual(Object.keys(wrongRefreshView.nodes[wrongNodeId].feedback?.assets ?? {}), ['hint_1']);

  assertPreSubmitHintOnlyZeroLeakage(sessionView.nodes[asgnNodeId].feedback, asgnSession.text, 'assignment session');
  assertPreSubmitHintOnlyZeroLeakage(courseRefreshView.nodes[courseNodeId].feedback, courseRefresh.text, 'course refresh');
  assertPreSubmitHintOnlyZeroLeakage(wrongRefreshView.nodes[wrongNodeId].feedback, wrongRefresh.text, 'wrong practice detail');
});

test('H2 [1A X-02]: Legacy persisted course_instant_<digest> spec from v3 upgrades safely to enable pre-submit hints', async (t) => {
  const f = await setupServerFixture(t);

  const open1 = await fetchJson(
    f.server.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/attempt`,
    {
      method: 'POST',
      cookie: f.s1.cookie,
      portal: 'student',
      body: { workflowVersion: 1, feedbackMode: 'per_question' },
    },
  );
  assert.equal(open1.status, 200);

  const db = f.server.handle.app.kernel.store.db;
  const specRow = db
    .prepare("SELECT spec_id, version, spec_json FROM compiled_specs WHERE spec_id LIKE 'course_instant_%'")
    .get();
  assert.ok(specRow, 'expected course_instant_* spec row');
  const legacySpec = JSON.parse(specRow.spec_json);
  legacySpec.defaultPolicies.reveal.allowHintBeforeSubmit = false;
  legacySpec.defaultPolicies.reveal.allowedScaffolds = [];
  delete legacySpec.defaultPolicies.feedback.progressiveHintAssetKeys;
  db.prepare('UPDATE compiled_specs SET spec_json = ? WHERE spec_id = ?').run(
    JSON.stringify(legacySpec),
    specRow.spec_id,
  );

  const restarted = f.restartServer();

  const open2 = await fetchJson(
    restarted.app,
    `/api/student/courses/${f.courseId}/units/${f.unitId}/attempt`,
    {
      method: 'POST',
      cookie: f.s2.cookie,
      portal: 'student',
      body: { workflowVersion: 1, feedbackMode: 'per_question' },
    },
  );
  assert.equal(open2.status, 200, open2.text);
  const run2 = open2.json.data.runId;
  const boot2 = await fetchJson(restarted.app, `/api/kernel/runs/${run2}/bootstrap`, {
    cookie: f.s2.cookie,
    portal: 'student',
  });
  assert.equal(boot2.status, 200);
  assert.equal(boot2.json.value.spec.specId, specRow.spec_id);
  assert.doesNotMatch(boot2.json.value.spec.specId, /_h2_/);
  const [m1, m2, m3] = specRow.version.split('.');
  assert.equal(boot2.json.value.spec.version, `${m1}.${m2}.${BigInt(m3) + 1n}`);
  assert.equal(restarted.handle.app.kernel.engine.getRunAnchor(open1.json.data.runId)?.specVersion, specRow.version);
  const node2 = boot2.json.value.spec.nodes[0];
  const allowed = boot2.json.value.initialView.nodes[node2.nodeId].allowedCommands;
  assert.equal(allowed.includes('request_hint'), true, 'legacy course_instant spec must allow request_hint');

  const hintRes = await fetchJson(restarted.app, `/api/kernel/runs/${run2}/commands`, {
    method: 'POST',
    cookie: f.s2.cookie,
    portal: 'student',
    body: {
      kind: 'record_observation',
      operationId: 'op_h2_course_upgraded_hint1',
      runId: run2,
      nodeId: node2.nodeId,
      observationType: 'hint',
      meta: { source: 'student_workspace' },
    },
  });
  assert.equal(hintRes.status, 200, hintRes.text);
  assert.deepEqual(Object.keys(hintRes.json.value.view.nodes[node2.nodeId].feedback?.assets ?? {}), ['hint_1']);
  assertPreSubmitHintOnlyZeroLeakage(
    hintRes.json.value.view.nodes[node2.nodeId].feedback,
    hintRes.text,
    'upgraded course_instant_h2 hint_1',
  );
});

test('H3 [Control / Anti-Leakage Probe]: Pre-submit link share & pre-release after_due endpoints do not leak raw answer/solution on server', async (t) => {
  const f = await setupServerFixture(t);

  const connRes = await fetchJson(f.server.app, '/api/student/ai/connections', {
    method: 'POST',
    cookie: f.s1.cookie,
    portal: 'student',
    body: { channel: 'link', isDefault: true, defaultValidHours: 24 },
  });
  assert.ok(connRes.status === 200 || connRes.status === 201, connRes.text);

  const asgnRes = await fetchJson(f.server.app, '/api/teacher/assignments', {
    method: 'POST',
    cookie: f.teacherCookie,
    body: {
      title: '截止后公布防泄露卷',
      courseId: f.courseId,
      unitIds: [f.unitId],
      studentIds: [f.s1.id],
      dueAt: '2026-12-20T10:00:00.000Z',
      answerRelease: 'after_due',
      allowPerQuestionFeedback: false,
    },
  });
  const assignmentId = asgnRes.json.data.assignments[0].id;
  const open = await fetchJson(f.server.app, `/api/student/assignments/${assignmentId}/attempt`, {
    method: 'POST',
    cookie: f.s1.cookie,
    portal: 'student',
    body: { workflowVersion: 1, feedbackMode: 'after_attempt' },
  });
  const runId = open.json.data.runId;
  const attemptId = open.json.data.attemptId;
  const boot = await fetchJson(f.server.app, `/api/kernel/runs/${runId}/bootstrap`, {
    cookie: f.s1.cookie,
    portal: 'student',
  });
  const nodeId = boot.json.value.spec.nodes[0].nodeId;

  const aiCreate = await fetchJson(f.server.app, '/api/student/ai/tasks', {
    method: 'POST',
    cookie: f.s1.cookie,
    portal: 'student',
    body: {
      attemptId,
      questionId: nodeId,
      question: '这道题怎么下手？',
      channel: 'link',
      materials: { annotation: false, draft: false, formalInk: false },
      mutationId: '11111111-1111-4111-8111-111111111111',
    },
  });
  if (aiCreate.status === 201) {
    const shareRes = await fetchJson(
      f.server.app,
      `/api/student/ai/tasks/${aiCreate.json.data.id}/share`,
      { method: 'POST', cookie: f.s1.cookie, portal: 'student', body: {} },
    );
    if (shareRes.status === 200) {
      const ticket = shareRes.json.data.ticketUrl.split('/s/ai-share/')[1] ?? shareRes.json.data.ticketUrl.split('/').pop();
      const pubRes = await fetchJson(f.server.app, `/api/public/ai/share/${ticket}`);
      assert.equal(pubRes.text.includes('SECRET_SOL_INTERROGATE_1'), false);
    }
  }

  await fetchJson(f.server.app, `/api/kernel/runs/${runId}/commands`, {
    method: 'POST',
    cookie: f.s1.cookie,
    portal: 'student',
    body: {
      kind: 'submit_delivery',
      operationId: 'op_h3_submit_wrong',
      runId,
      nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
    },
  });
  await fetchJson(f.server.app, `/api/student/assignments/${assignmentId}/submit`, {
    method: 'POST',
    cookie: f.s1.cookie,
    portal: 'student',
    body: { runId },
  });

  const ctx = await fetchJson(f.server.app, `/api/student/attempts/${attemptId}/context`, {
    cookie: f.s1.cookie,
    portal: 'student',
  });
  assert.equal(ctx.json.data.answersReleased, false);
  assert.equal(ctx.json.data.resultCounts, null);
  assert.equal(ctx.text.includes('SECRET_SOL_INTERROGATE_1'), false);

  const preReleaseSession = await fetchJson(f.server.app, `/api/student/assignments/${assignmentId}/session`, {
    cookie: f.s1.cookie,
    portal: 'student',
  });
  assert.equal(preReleaseSession.text.includes('SECRET_SOL_INTERROGATE_1'), false);
  assert.equal(preReleaseSession.json.data.attempt.view.nodes[nodeId].feedback, undefined);
});
