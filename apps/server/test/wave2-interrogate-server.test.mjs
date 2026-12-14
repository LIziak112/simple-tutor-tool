import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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

const LESSON_MARKDOWN = `---
kind: lesson
unit: w2_interrogate_lesson
---

# 一元一次方程互动讲义

先阅读例题，再完成随堂小练。

::::question{id=q_choice type=choice difficulty=1}
方程 $x - 2 = 3$ 的解是？
- [ ] $1$
- [x] $5$

:::solution
选择题详解：移项得 $x = 5$。
:::
::::

::::question{id=q_fill type=fill difficulty=1}
计算：$3 + 4 =$ [[7]]

:::solution
填空题详解：$3 + 4 = 7$。
:::
::::

::::question{id=q_solve type=solve difficulty=2}
解方程：$2x - 4 = 6$。

:::answer
5
:::

:::solution
解答题详解：$2x = 10 \\Rightarrow x = 5$。
:::
::::

::::question{id=q_resp type=response difficulty=2}
简述移项为什么要变号。

:::answer
等式两边同时加上或减去同一个整式。
:::

:::solution
简答题详解：依据等式的基本性质 1。
:::
::::
`;

const ALL_TEN_LESSON_MARKDOWN = `---
kind: lesson
unit: w2_all_ten_lesson
---

# 十题型全覆盖互动讲义

随堂练习覆盖全部十种题型。

::::material{id=mat_ten title="配对材料"}
等式性质甲对应 {{slot_a}}，等式性质乙对应 {{slot_b}}。
::::

::::question{id=q_choice type=choice difficulty=1}
方程 $x - 2 = 3$ 的解是？
- [ ] $1$
- [x] $5$

:::solution
单选详解_SOL_CHOICE：移项得 $x = 5$。
:::
::::

::::question{id=q_multi type=multi difficulty=2}
下列结果大于 $0$ 的有？
- [x] $1 + 2$
- [ ] $-5$
- [x] $3 \\times 2$

:::solution
多选详解_SOL_MULTI：正数之和与正数之积均大于 $0$。
:::
::::

::::question{id=q_judge type=judge difficulty=1}
$0$ 既不是正数也不是负数。[[正确]]

:::solution
判断详解_SOL_JUDGE：$0$ 是正负数的分界。
:::
::::

::::question{id=q_fill type=fill difficulty=1}
计算：$3 + 4 =$ [[7]]

:::hint
提示一_HINT_FILL_1：个位直接相加。
:::

:::hint
提示二_HINT_FILL_2：$3 + 4 = 7$。
:::

:::solution
填空详解_SOL_FILL：$3 + 4 = 7$。
:::
::::

::::question{id=q_solve type=solve difficulty=2}
解方程：$2x - 4 = 6$。

:::answer
5
:::

:::solution
解答详解_SOL_SOLVE：$2x = 10 \\Rightarrow x = 5$。
:::
::::

::::question{id=q_apply type=apply difficulty=2}
水箱初始水位 $1$ 米，上升 $2$ 米后水位是多少米？

:::answer
3
:::

:::solution
应用详解_SOL_APPLY：$1 + 2 = 3$（米）。
:::
::::

::::question{id=q_find_error type=find-error difficulty=2}
指出 $(-8) + (+3) = 11$ 的错误。

:::answer
异号相加应取绝对值较大数的符号并用大绝对值减小绝对值，得 -5。
:::

:::solution
找错详解_SOL_FIND_ERROR：$(-8)+(+3)=-5$。
:::
::::

::::question{id=q_resp type=response difficulty=2}
简述移项为什么要变号。

:::answer
等式两边同时加上或减去同一个整式。
:::

:::solution
简答详解_SOL_RESP：依据等式的基本性质 1。
:::
::::

:::::question{id=q_matching type=matching difficulty=2}
根据材料完成配对 ::ref{material=mat_ten slots=slot_a..slot_b}

::::options
:::option{id=opt_a}
两边同加减
:::
:::option{id=opt_b}
两边同乘非零数
:::
::::

:::answer
slot_a = opt_a
slot_b = opt_b
:::

:::solution
配对详解_SOL_MATCHING：性质 1 为同加减，性质 2 为同乘除。
:::
:::::

:::::question{id=q_ordering type=ordering difficulty=2}
按解一元一次方程的常规顺序排列：

:::item{id=ord_1}
移项
:::

:::item{id=ord_2}
合并同类项
:::

:::item{id=ord_3}
系数化为 1
:::

:::answer
ord_1
ord_2
ord_3
:::

:::solution
排序详解_SOL_ORDERING：先移项、再合并同类项、最后系数化为 1。
:::
:::::
`;

test('[Repro H1 / D-D2] Real server/kernel runtime lesson blank explicit_blank reveals answer and solution on choice/fill/solve/response lesson nodes', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-w2-interrogate-srv-'));
  const server = createOwnClassV3Server({
    databasePath: path.join(tmpDir, 'ownclass.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir: path.join(tmpDir, 'backups'),
    adminPrincipalIds: [],
  });
  t.after(() => {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const setup = await fetchJson(server.app, '/api/public/teacher/setup', {
    method: 'POST',
    body: { loginName: 'w2_teacher', password: 'Password123!' },
  });
  assert.equal(setup.status, 201);
  const teacherCookie = cookiePair(setup.res);

  const courseRes = await fetchJson(server.app, '/api/teacher/courses', {
    method: 'POST',
    cookie: teacherCookie,
    body: { name: 'Wave2 讲练测试课' },
  });
  assert.equal(courseRes.status, 201);
  const courseId = courseRes.json.data.id;

  const stuCreated = await fetchJson(server.app, '/api/teacher/students', {
    method: 'POST',
    cookie: teacherCookie,
    body: { displayName: '王同学', loginName: 'w2_stu1' },
  });
  assert.equal(stuCreated.status, 201);
  const stuLogin = await fetchJson(
    server.app,
    `/api/public/s/${encodeURIComponent(stuCreated.json.data.linkToken)}`,
  );
  assert.equal(stuLogin.status, 200);
  const studentCookie = cookiePair(stuLogin.res);

  await fetchJson(server.app, `/api/teacher/courses/${courseId}/members`, {
    method: 'POST',
    cookie: teacherCookie,
    body: { studentIds: [stuCreated.json.data.student.id] },
  });

  const committed = await fetchJson(server.app, '/api/teacher/import/commit', {
    method: 'POST',
    cookie: teacherCookie,
    body: {
      filename: 'lesson.md',
      markdown: LESSON_MARKDOWN,
      addToCourse: { courseId, visible: true },
    },
  });
  assert.equal(committed.status, 200, committed.text);
  const lectureId = committed.json.data.lectures[0].id;

  const opened = await fetchJson(
    server.app,
    `/api/student/lectures/${lectureId}/lesson/attempt?courseId=${encodeURIComponent(courseId)}`,
    { method: 'POST', cookie: studentCookie, portal: 'student', body: {} },
  );
  assert.equal(opened.status, 200, opened.text);
  const runId = opened.json.data.runId;

  const boot = await fetchJson(server.app, `/api/kernel/runs/${runId}/bootstrap`, {
    cookie: studentCookie,
    portal: 'student',
  });
  assert.equal(boot.status, 200, boot.text);

  const report = {};
  for (const node of boot.json.value.spec.nodes) {
    const sub = await fetchJson(server.app, `/api/kernel/runs/${runId}/commands`, {
      method: 'POST',
      cookie: studentCookie,
      portal: 'student',
      body: {
        kind: 'submit_delivery',
        runId,
        nodeId: node.nodeId,
        operationId: `blk_${randomUUID().replace(/-/g, '')}`,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: node.slots.map((s) => ({
          slotId: s.slotId,
          payload: { kind: 'explicit_blank' },
        })),
      },
    });
    assert.equal(sub.status, 200, `${node.nodeId}: ${sub.text}`);
    const nv = sub.json.value.view.nodes[node.nodeId];
    report[node.nodeId] = {
      allowedCommands: nv.allowedCommands,
      hasAnswer: nv.feedback?.assets?.answer !== undefined,
      hasSolution: nv.feedback?.assets?.solution !== undefined,
      feedbackDefined: nv.feedback !== undefined,
    };
  }

  for (const nodeId of ['q_choice', 'q_fill', 'q_solve', 'q_resp']) {
    assert.equal(
      report[nodeId].hasAnswer,
      true,
      `Expected lesson「显示答案」(explicit_blank) on ${nodeId} to disclose reference answer, got ${JSON.stringify(report[nodeId])}`,
    );
    assert.equal(
      report[nodeId].hasSolution,
      true,
      `Expected lesson「显示答案」(explicit_blank) on ${nodeId} to disclose solution, got ${JSON.stringify(report[nodeId])}`,
    );
  }
});

test('[F1 / D-D2 All 10 Types + Anti-Leakage + Spec Upgrade] discloses answer & solution across all 10 question types after lesson explicit_blank, preserves pre-submit zero-leakage, and upgrades legacy course_lesson_* specs', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-w2-all10-srv-'));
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
    body: { loginName: 'w2_t_all10', password: 'Password123!' },
  });
  assert.equal(setup.status, 201);
  const teacherCookie = cookiePair(setup.res);

  const courseRes = await fetchJson(server.app, '/api/teacher/courses', {
    method: 'POST',
    cookie: teacherCookie,
    body: { name: '十题型互动讲义课' },
  });
  assert.equal(courseRes.status, 201);
  const courseId = courseRes.json.data.id;

  const mkStu = async (name, login) => {
    const c = await fetchJson(server.app, '/api/teacher/students', {
      method: 'POST',
      cookie: teacherCookie,
      body: { displayName: name, loginName: login },
    });
    assert.equal(c.status, 201);
    const l = await fetchJson(
      server.app,
      `/api/public/s/${encodeURIComponent(c.json.data.linkToken)}`,
    );
    assert.equal(l.status, 200);
    return { id: c.json.data.student.id, cookie: cookiePair(l.res) };
  };

  const s1 = await mkStu('李同学', 'w2_s1_all10');
  const s2 = await mkStu('赵同学', 'w2_s2_all10');
  await fetchJson(server.app, `/api/teacher/courses/${courseId}/members`, {
    method: 'POST',
    cookie: teacherCookie,
    body: { studentIds: [s1.id, s2.id] },
  });

  const committed = await fetchJson(server.app, '/api/teacher/import/commit', {
    method: 'POST',
    cookie: teacherCookie,
    body: {
      filename: 'all-ten-lesson.md',
      markdown: ALL_TEN_LESSON_MARKDOWN,
      addToCourse: { courseId, visible: true },
    },
  });
  assert.equal(committed.status, 200, committed.text);
  const lectureId = committed.json.data.lectures[0].id;
  const unitId = committed.json.data.unitId;

  const opened = await fetchJson(
    server.app,
    `/api/student/lectures/${lectureId}/lesson/attempt?courseId=${encodeURIComponent(courseId)}`,
    { method: 'POST', cookie: s1.cookie, portal: 'student', body: {} },
  );
  assert.equal(opened.status, 200, opened.text);
  const runId = opened.json.data.runId;

  const boot = await fetchJson(server.app, `/api/kernel/runs/${runId}/bootstrap`, {
    cookie: s1.cookie,
    portal: 'student',
  });
  assert.equal(boot.status, 200, boot.text);

  const expectedNodeIds = [
    'q_choice',
    'q_multi',
    'q_judge',
    'q_fill',
    'q_solve',
    'q_apply',
    'q_find_error',
    'q_resp',
    'q_matching',
    'q_ordering',
  ];
  assert.deepEqual(
    boot.json.value.spec.nodes.map((n) => n.nodeId),
    expectedNodeIds,
  );

  // Pre-submit anti-leakage: zero answers or solutions before student action
  for (const nodeId of expectedNodeIds) {
    assert.equal(
      boot.json.value.initialView.nodes[nodeId].feedback,
      undefined,
      `pre-submit ${nodeId} must not leak feedback`,
    );
  }
  assert.equal(boot.text.includes('SOL_FILL'), false);

  // Unlock hint_1 on q_fill before explicit_blank: must only disclose hint_1, never hint_2/answer/solution
  const hintRes = await fetchJson(server.app, `/api/kernel/runs/${runId}/commands`, {
    method: 'POST',
    cookie: s1.cookie,
    portal: 'student',
    body: {
      kind: 'record_observation',
      operationId: 'op_all10_fill_hint1',
      runId,
      nodeId: 'q_fill',
      observationType: 'hint',
      meta: { source: 'student_workspace' },
    },
  });
  assert.equal(hintRes.status, 200, hintRes.text);
  assert.deepEqual(Object.keys(hintRes.json.value.view.nodes.q_fill.feedback.assets), ['hint_1']);

  // Submit explicit_blank across all 10 question types -> every single one must disclose answer + solution
  for (const node of boot.json.value.spec.nodes) {
    const sub = await fetchJson(server.app, `/api/kernel/runs/${runId}/commands`, {
      method: 'POST',
      cookie: s1.cookie,
      portal: 'student',
      body: {
        kind: 'submit_delivery',
        runId,
        nodeId: node.nodeId,
        operationId: `blk10_${node.nodeId}`,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: node.slots.map((s) => ({
          slotId: s.slotId,
          payload: { kind: 'explicit_blank' },
        })),
      },
    });
    assert.equal(sub.status, 200, `${node.nodeId}: ${sub.text}`);
    const nv = sub.json.value.view.nodes[node.nodeId];
    assert.ok(nv.feedback, `${node.nodeId}: expected feedback defined`);
    assert.notEqual(nv.feedback.assets?.answer, undefined, `${node.nodeId}: expected answer disclosed`);
    assert.notEqual(nv.feedback.assets?.solution, undefined, `${node.nodeId}: expected solution disclosed`);
    assert.equal('question' in (nv.feedback.assets ?? {}), false, `${node.nodeId}: must never leak raw question`);
  }

  // Unlocked hint_1 stays present on q_fill while unrequested hint_2 stays locked
  const viewCheck = await fetchJson(server.app, `/api/kernel/runs/${runId}/view`, {
    cookie: s1.cookie,
    portal: 'student',
  });
  assert.equal(viewCheck.status, 200);
  for (const nodeId of expectedNodeIds) {
    const assets = viewCheck.json.value.nodes[nodeId]?.feedback?.assets ?? {};
    assert.notEqual(assets.answer, undefined, `/view ${nodeId}: expected answer`);
    assert.notEqual(assets.solution, undefined, `/view ${nodeId}: expected solution`);
  }
  assert.match(String(viewCheck.json.value.nodes.q_fill.feedback.assets.hint_1), /HINT_FILL_1/);
  assert.equal(viewCheck.json.value.nodes.q_fill.feedback.assets.hint_2, undefined);

  // Legacy cached course_lesson_* spec lacking onWrongOrIncomplete.assetKeys auto-upgrades under canonical specId + bumped specVersion
  const db = server.handle.app.kernel.store.db;
  const lessonSpecRow = db
    .prepare("SELECT spec_id, version, spec_json FROM compiled_specs WHERE spec_id LIKE 'course_lesson_%'")
    .get();
  assert.ok(lessonSpecRow, 'expected persisted course_lesson_* spec');
  const degradedSpec = JSON.parse(lessonSpecRow.spec_json);
  degradedSpec.defaultPolicies.feedback.onWrongOrIncomplete.assetKeys = [];
  db.prepare('UPDATE compiled_specs SET spec_json = ? WHERE spec_id = ? AND version = ?').run(
    JSON.stringify(degradedSpec),
    lessonSpecRow.spec_id,
    lessonSpecRow.version,
  );

  const openedS2 = await fetchJson(
    server.app,
    `/api/student/lectures/${lectureId}/lesson/attempt?courseId=${encodeURIComponent(courseId)}`,
    { method: 'POST', cookie: s2.cookie, portal: 'student', body: {} },
  );
  assert.equal(openedS2.status, 200, openedS2.text);
  const bootS2 = await fetchJson(server.app, `/api/kernel/runs/${openedS2.json.data.runId}/bootstrap`, {
    cookie: s2.cookie,
    portal: 'student',
  });
  assert.equal(bootS2.status, 200);
  assert.equal(bootS2.json.value.spec.specId, lessonSpecRow.spec_id);
  assert.doesNotMatch(bootS2.json.value.spec.specId, /_h2_/);
  const [lm1, lm2, lm3] = lessonSpecRow.version.split('.');
  assert.equal(bootS2.json.value.spec.version, `${lm1}.${lm2}.${BigInt(lm3) + 1n}`);
  assert.equal(server.handle.app.kernel.engine.getRunAnchor(runId)?.specVersion, lessonSpecRow.version);

  // Anti-leakage check: after_due assignment created from the same 10-question unit never leaks answer/solution on explicit_blank before due date
  const blindAsgn = await fetchJson(server.app, '/api/teacher/assignments', {
    method: 'POST',
    cookie: teacherCookie,
    body: {
      title: '十题型截止后公布防泄露卷',
      courseId,
      unitIds: [unitId],
      studentIds: [s2.id],
      dueAt: '2026-12-20T10:00:00.000Z',
      answerRelease: 'after_due',
      allowPerQuestionFeedback: false,
    },
  });
  assert.equal(blindAsgn.status, 201, blindAsgn.text);
  const asgnId = blindAsgn.json.data.assignments[0].id;
  const asgnOpen = await fetchJson(server.app, `/api/student/assignments/${asgnId}/attempt`, {
    method: 'POST',
    cookie: s2.cookie,
    portal: 'student',
    body: { workflowVersion: 1, feedbackMode: 'after_attempt' },
  });
  assert.equal(asgnOpen.status, 200);
  const blindRunId = asgnOpen.json.data.runId;
  const blindBoot = await fetchJson(server.app, `/api/kernel/runs/${blindRunId}/bootstrap`, {
    cookie: s2.cookie,
    portal: 'student',
  });
  assert.equal(blindBoot.status, 200);
  const blindFillNode = blindBoot.json.value.spec.nodes[3];
  assert.ok(blindFillNode, 'expected q_fill node in blind assignment spec');
  const blindSub = await fetchJson(server.app, `/api/kernel/runs/${blindRunId}/commands`, {
    method: 'POST',
    cookie: s2.cookie,
    portal: 'student',
    body: {
      kind: 'submit_delivery',
      runId: blindRunId,
      nodeId: blindFillNode.nodeId,
      operationId: 'op_blind_fill_blank',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'explicit_blank' } }],
    },
  });
  assert.equal(blindSub.status, 200, blindSub.text);
  assert.equal(blindSub.json.value.view.nodes[blindFillNode.nodeId].feedback, undefined);
  assert.equal(blindSub.text.includes('SOL_FILL'), false);
});
