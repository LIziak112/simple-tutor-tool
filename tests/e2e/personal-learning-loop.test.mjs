import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cloneBlankV3DataDir, openFastV3Server } from '../harness/in-process-v3-server.mjs';

async function createPersonalFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-personal-loop-'));
  cloneBlankV3DataDir(dir, { dbFileName: 'ownclass.db', writeSecretFile: false });
  let now = '2026-12-05T08:00:00.000Z';
  const server = openFastV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    clock: { nowIso: () => now, monotonicMs: () => Date.parse(now) },
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function request(portal, cookie, url, data, { method = data === undefined ? 'GET' : 'POST', status = 200 } = {}) {
    const res = await server.app.request('http://localhost' + url, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(portal ? { 'x-portal': portal } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    });
    const body = await res.json();
    assert.equal(res.status, status, `${method} ${url} -> ${res.status}: ${JSON.stringify(body)}`);
    return body.data ?? body.value ?? body;
  }

  const password = 'Personal-Loop-123!';
  const setupRes = await server.app.request('http://localhost/api/public/teacher/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ loginName: 'fixture_admin', password }),
  });
  assert.equal(setupRes.status, 201);
  const adminCookie = setupRes.headers.getSetCookie()[0].split(';')[0];

  const inviteCode = randomUUID();
  await request('teacher', adminCookie, '/api/admin/settings', { personalInviteCode: inviteCode }, { method: 'PATCH', status: 200 });

  const regRes = await server.app.request('http://localhost/api/public/personal/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ loginName: 'self_learner_01', password, inviteCode }),
  });
  assert.equal(regRes.status, 201);
  const setCookies = regRes.headers.getSetCookie().map((c) => c.split(';')[0]);
  const teacherCookie = setCookies.find((c) => c.startsWith('tutor_session='));
  const studentCookie = setCookies.find((c) => c.startsWith('tutor_student_session='));
  assert.ok(teacherCookie && studentCookie, 'expected dual cookies from personal register');
  const dualCookie = `${teacherCookie}; ${studentCookie}`;

  return {
    db: server.handle.app.kernel.store.db,
    manage: (url, data, opts) => request('teacher', dualCookie, url, data, opts),
    learn: (url, data, opts) => request('student', dualCookie, url, data, opts),
    advance: (iso) => {
      now = iso;
    },
  };
}

test('personal workspace /p/learn full loop: lesson context lectureId & redo, wrong-practice submit, review-facts, memo source path, and dual-cookie scratchpad', async (t) => {
  const f = await createPersonalFixture(t);

  // 1. Personal manage side imports lesson unit, inserts lesson lecture, and mounts in personal course
  const lessonMarkdown = `---
kind: lesson
title: 自驱第一讲 一次方程
unit: personal_lesson_u1
---

## 概念导入

移项要变号。

::::question{id=pl_q1 type=choice difficulty=1}
解方程 $x + 2 = 5$，$x = ?$
- [x] 3
- [ ] 7

:::hint
两边同时减去 2。
:::

:::solution
$x = 5 - 2 = 3$。
:::
::::
`;

  const imported = await f.manage('/api/teacher/import/commit', {
    markdown: lessonMarkdown,
    filename: 'personal-lesson.md',
  });
  assert.ok(imported.unitId, 'expected unitId from lesson import');

  const me = await f.learn('/api/student/me');
  const course = await f.manage('/api/teacher/courses', { name: '个人自学课程' }, { status: 201 });
  await f.manage(`/api/teacher/courses/${course.id}/members`, { studentIds: [me.id] });

  const lectureId = '77777777-7777-4777-8777-777777777777';
  const namespaceId = f.db.prepare('SELECT namespace_id FROM host_courses WHERE course_id = ?').get(course.id).namespace_id;
  f.db.prepare(
    `INSERT INTO host_library_lectures
      (id, namespace_id, folder_id, kind, title, markdown, deleted_at, updated_at)
     VALUES (?, ?, NULL, 'lesson', ?, ?, NULL, ?)`,
  ).run(lectureId, namespaceId, '自驱第一讲 一次方程', lessonMarkdown, '2026-12-05T08:00:00.000Z');

  await f.manage(
    `/api/teacher/courses/${course.id}/items`,
    { items: [{ kind: 'lecture', refId: lectureId }], visible: true },
    { status: 201 },
  );
  await f.manage(
    `/api/teacher/courses/${course.id}/items`,
    { items: [{ kind: 'unit', refId: imported.unitId }], visible: false },
    { status: 201 },
  );

  // 2. Personal learn side starts lesson, checks dual-cookie bootstrap & scratch-drafts 200
  const lessonBase = `/api/student/lectures/${lectureId}/lesson`;
  const attempt1 = await f.learn(`${lessonBase}/attempt?courseId=${course.id}`, {});
  assert.equal(attempt1.feedbackMode, 'per_question');

  const boot1 = await f.learn(`/api/kernel/runs/${attempt1.runId}/bootstrap`);
  assert.equal(boot1.spec.nodes.length, 1);
  const [node] = boot1.spec.nodes;

  // Dual-cookie + x-portal: student must return 200 on scratch-drafts (never 403)
  const scratchRead = await f.learn(`/api/v3/scratch-drafts/${attempt1.runId}/${node.nodeId}`);
  assert.equal(scratchRead.revision, 0);

  // Answer wrongly on attempt 1 so question enters wrong-book, then submit lesson
  await f.learn(`/api/kernel/runs/${attempt1.runId}/commands`, {
    kind: 'submit_delivery',
    operationId: randomUUID(),
    runId: attempt1.runId,
    nodeId: node.nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }],
  });

  const submitted1 = await f.learn(`${lessonBase}/submit?courseId=${course.id}`, { runId: attempt1.runId });
  assert.ok(submitted1.submittedAt);

  // 3. Verify /api/student/attempts/:id/context exposes lectureId for personal lesson redo routing
  const context1 = await f.learn(`/api/student/attempts/${attempt1.attemptId}/context`);
  assert.equal(context1.lectureId, lectureId);

  // 4. Verify review-facts (flag & correction note) work on personal attempt
  const factsBefore = await f.learn(`/api/student/attempts/${attempt1.attemptId}/review-facts`);
  assert.equal(factsBefore.questions.length, 1);
  await f.learn(
    `/api/student/attempts/${attempt1.attemptId}/review-facts/${node.nodeId}`,
    { kind: 'correction', text: '移项时 +2 变成 -2，所以是 3。', expectedRevision: 0 },
    { method: 'PUT', status: 200 },
  );
  const factsAfter = await f.learn(`/api/student/attempts/${attempt1.attemptId}/review-facts`);
  assert.equal(factsAfter.questions[0].correction?.text, '移项时 +2 变成 -2，所以是 3。');

  // 5. Verify lesson redo creates attempt 2 cleanly
  f.advance('2026-12-05T08:10:00.000Z');
  const attempt2 = await f.learn(`${lessonBase}/redo?courseId=${course.id}`, { runId: attempt1.runId });
  assert.equal(attempt2.attemptNo, 2);
  assert.equal(attempt2.submittedAt, null);

  // 6. Verify wrong-practice creation & whole-attempt submit via /api/student/wrong-practice/:runId/submit
  const wrongBook = await f.learn('/api/student/wrong-questions?includeResolved=true');
  assert.equal(wrongBook.questions.length, 1);
  const wrongCreated = await f.learn(
    '/api/student/wrong-practice',
    {
      questionIds: [wrongBook.questions[0].questionId],
      feedbackMode: 'per_question',
      workflowVersion: 1,
      operationId: randomUUID(),
    },
    { status: 201 },
  );
  assert.ok(wrongCreated.id && wrongCreated.runId);
  const wrongBoot = await f.learn(`/api/kernel/runs/${wrongCreated.runId}/bootstrap`);
  const [wNode] = wrongBoot.spec.nodes;
  await f.learn(`/api/kernel/runs/${wrongCreated.runId}/commands`, {
    kind: 'submit_delivery',
    operationId: randomUUID(),
    runId: wrongCreated.runId,
    nodeId: wNode.nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: wNode.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
  });
  const wrongSubmitted = await f.learn(`/api/student/wrong-practice/${wrongCreated.runId}/submit`, {});
  assert.ok(wrongSubmitted.submittedAt);

  // 7. Verify personal memo source-question returns /p/learn/attempts/:attemptId (not /s/attempts/...)
  const resolvedCtx = await f.learn('/api/student/learning-context/resolve', {
    kind: 'question',
    attemptId: attempt1.attemptId,
    questionId: 'pl_q1',
    surface: 'result',
  });
  const memo = await f.learn(
    '/api/student/memos',
    {
      clientId: randomUUID(),
      text: '个人端错题闪念',
      context: resolvedCtx,
      anchor: {
        kind: 'question',
        attemptId: attempt1.attemptId,
        questionId: 'pl_q1',
        label: '一次方程第1题',
      },
    },
    { status: 201 },
  );
  const sourceQuestion = await f.learn(`/api/student/memos/${memo.id}/source-question`);
  assert.equal(sourceQuestion.kind, 'question');
  assert.equal(sourceQuestion.attemptPath, `/p/learn/attempts/${attempt1.attemptId}`);
  assert.equal(sourceQuestion.attemptId, attempt1.attemptId);
});
