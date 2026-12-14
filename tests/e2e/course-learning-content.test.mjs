import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  lessonLandingDataSchema,
  studentCourseDetailDataSchema,
  studentCourseListDataSchema,
  studentLectureDetailSchema,
  studentLectureListDataSchema,
} from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

function cookiePair(response) {
  const raw = response.headers.get('set-cookie');
  assert.ok(raw, 'expected Set-Cookie header');
  return raw.split(';')[0];
}

async function postJson(app, pathname, cookie, body, extraHeaders = {}) {
  return app.request(`http://localhost${pathname}`, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

async function setupFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-course-learning-'));
  const server = createOwnClassV3Server({
    databasePath: path.join(tmpDir, 'ownclass.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir: path.join(tmpDir, 'backups'),
    adminPrincipalIds: [],
  });
  const app = server.app;

  const setup = await app.request('http://localhost/api/public/teacher/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ loginName: 'course_teacher', password: 'Password123!' }),
  });
  assert.equal(setup.status, 201);
  const teacherCookie = cookiePair(setup);

  const courseResponse = await postJson(app, '/api/teacher/courses', teacherCookie, {
    name: '真实内容课',
    description: '只展示已发布资源',
  });
  assert.equal(courseResponse.status, 201);
  const courseId = (await courseResponse.json()).data.id;

  const studentResponse = await postJson(app, '/api/teacher/students', teacherCookie, {
    displayName: '课程成员',
    loginName: 'course_student',
  });
  assert.equal(studentResponse.status, 201);
  const studentData = (await studentResponse.json()).data;
  const studentId = studentData.student.id;

  const memberResponse = await postJson(
    app,
    `/api/teacher/courses/${courseId}/members`,
    teacherCookie,
    { studentIds: [studentId] },
  );
  assert.equal(memberResponse.status, 200);

  const unitMarkdown = `---
kind: practice
unit: unit_visible
title: 可见练习
lecture: 第一讲 真内容
---

::::question{id=q_visible type=choice difficulty=1}
1 + 1 = ?
- [x] 2
- [ ] 3

:::hint
盲测提示绝不能在交卷前泄露。
:::

:::solution
因为 $1+1=2$。
:::
::::
`;
  const unitResponse = await postJson(app, '/api/teacher/import/commit', teacherCookie, {
    markdown: unitMarkdown,
    filename: 'visible-unit.md',
  });
  const unitPayload = await unitResponse.json();
  assert.equal(unitResponse.status, 200, JSON.stringify(unitPayload));
  const unit = unitPayload.data;

  const now = '2026-11-27T08:00:00.000Z';
  const lectureId = '11111111-1111-4111-a111-111111111111';
  const hiddenLectureId = '22222222-2222-4222-a222-222222222222';
  const deletedLectureId = '33333333-3333-4333-a333-333333333333';
  const db = server.handle.app.kernel.store.db;
  db.prepare('UPDATE host_library_units SET title = ? WHERE id = ?').run('可见练习', unit.unitId);
  const insertLecture = db.prepare(
    `INSERT INTO host_library_lectures
      (id, namespace_id, folder_id, kind, title, markdown, deleted_at, updated_at)
     VALUES (?, ?, NULL, 'lecture', ?, ?, ?, ?)`,
  );
  const namespaceId = db.prepare('SELECT namespace_id FROM host_courses WHERE course_id = ?').get(courseId).namespace_id;
  insertLecture.run(lectureId, namespaceId, '第一讲 真内容', '# 第一讲 真内容\n\n这是学生真正可读的讲义正文。', null, now);
  insertLecture.run(hiddenLectureId, namespaceId, '隐藏讲义', '# 隐藏讲义\n\n不应泄露。', null, now);
  insertLecture.run(deletedLectureId, namespaceId, '已删除讲义', '# 已删除讲义\n\n不应泄露。', null, now);

  const visibleItems = await postJson(app, `/api/teacher/courses/${courseId}/items`, teacherCookie, {
    items: [
      { kind: 'section', title: '第一章' },
      { kind: 'lecture', refId: lectureId },
      { kind: 'unit', refId: unit.unitId },
      { kind: 'lecture', refId: deletedLectureId },
    ],
    visible: true,
  });
  assert.equal(visibleItems.status, 201);
  // Historical catalog entries can outlive a resource. Create the valid entry
  // first, then delete its lecture; adding an already-deleted resource is refused.
  db.prepare('UPDATE host_library_lectures SET deleted_at=? WHERE id=?').run(now, deletedLectureId);
  const hiddenItems = await postJson(app, `/api/teacher/courses/${courseId}/items`, teacherCookie, {
    items: [{ kind: 'lecture', refId: hiddenLectureId }],
    visible: false,
  });
  assert.equal(hiddenItems.status, 201);

  const login = await app.request(`http://localhost/api/public/s/${encodeURIComponent(studentData.linkToken)}`);
  assert.equal(login.status, 200);

  return {
    app,
    server,
    tmpDir,
    studentCookie: cookiePair(login),
    teacherCookie,
    studentId,
    namespaceId,
    courseId,
    lectureId,
    hiddenLectureId,
    deletedLectureId,
    unitId: unit.unitId,
  };
}

function cleanupFixture(fixture) {
  fixture.server.close();
  fs.rmSync(fixture.tmpDir, { recursive: true, force: true });
}

test('student course and lecture projections expose only real visible non-deleted content', async () => {
  const fixture = await setupFixture();
  try {
    const headers = { Cookie: fixture.studentCookie, 'x-portal': 'student' };
    const coursesResponse = await fixture.app.request('http://localhost/api/student/courses', { headers });
    assert.equal(coursesResponse.status, 200);
    const courses = studentCourseListDataSchema.parse((await coursesResponse.json()).data);
    assert.deepEqual(courses.courses, [
      {
        id: fixture.courseId,
        name: '真实内容课',
        description: '只展示已发布资源',
        visibleLectureCount: 1,
        visibleUnitCount: 1,
        completedUnitCount: 0,
      },
    ]);

    const detailResponse = await fixture.app.request(
      `http://localhost/api/student/courses/${fixture.courseId}`,
      { headers },
    );
    assert.equal(detailResponse.status, 200);
    const detail = studentCourseDetailDataSchema.parse((await detailResponse.json()).data);
    assert.deepEqual(
      detail.items.map((item) => ({ kind: item.kind, refId: item.refId, title: item.title, docKind: item.docKind })),
      [
        { kind: 'section', refId: null, title: '第一章', docKind: null },
        { kind: 'lecture', refId: fixture.lectureId, title: '第一讲 真内容', docKind: 'lecture' },
        { kind: 'unit', refId: fixture.unitId, title: '可见练习', docKind: null },
      ],
    );
    assert.equal(detail.items[2].questionCount, 1);
    assert.equal(detail.items[2].attempt, null);

    const lecturesResponse = await fixture.app.request('http://localhost/api/student/lectures', { headers });
    assert.equal(lecturesResponse.status, 200);
    const lectures = studentLectureListDataSchema.parse((await lecturesResponse.json()).data);
    assert.deepEqual(lectures.lectures.map((lecture) => lecture.id), [fixture.lectureId]);
    assert.deepEqual(lectures.courses.map((course) => ({ courseId: course.courseId, lectureIds: course.lectures.map((lecture) => lecture.id) })), [
      { courseId: fixture.courseId, lectureIds: [fixture.lectureId] },
    ]);

    const lectureResponse = await fixture.app.request(
      `http://localhost/api/student/lectures/${fixture.lectureId}?courseId=${fixture.courseId}`,
      { headers },
    );
    assert.equal(lectureResponse.status, 200);
    const lecture = studentLectureDetailSchema.parse((await lectureResponse.json()).data);
    assert.equal(lecture.markdown, '# 第一讲 真内容\n\n这是学生真正可读的讲义正文。');
    assert.deepEqual(lecture.companionUnits, [
      { id: fixture.unitId, title: '可见练习', questionCount: 1 },
    ]);
  } finally {
    cleanupFixture(fixture);
  }
});

async function addLessonFixture(fixture) {
  const lessonMarkdown = `---
kind: lesson
unit: embedded_lesson_unit
title: 第二讲 讲练
---

# 第二讲 讲练

先阅读，再完成题目。

::::question{id=q_lesson type=choice difficulty=1}
2 + 2 = ?
- [ ] 3
- [x] 4

:::hint
提示1：把两个 2 相加。
:::

:::hint
提示2：再数一数手指。
:::

:::solution
因为 $2+2=4$。
:::
::::

题后小结正文。
`;
  const imported = await postJson(fixture.app, '/api/teacher/import/commit', fixture.teacherCookie, {
    markdown: lessonMarkdown,
    filename: 'lesson.md',
  });
  const importedBody = await imported.json();
  assert.equal(imported.status, 200, JSON.stringify(importedBody));
  const unitId = importedBody.data.unitId;
  const lessonId = '44444444-4444-4444-a444-444444444444';
  const db = fixture.server.handle.app.kernel.store.db;
  const namespaceId = db.prepare('SELECT namespace_id FROM host_courses WHERE course_id = ?').get(fixture.courseId).namespace_id;
  db.prepare('UPDATE host_library_units SET title = ? WHERE id = ?').run('第二讲随堂题', unitId);
  db.prepare(
    `INSERT INTO host_library_lectures
      (id, namespace_id, folder_id, kind, title, markdown, deleted_at, updated_at)
     VALUES (?, ?, NULL, 'lesson', ?, ?, NULL, ?)`,
  ).run(lessonId, namespaceId, '第二讲 讲练', lessonMarkdown, '2026-11-27T08:05:00.000Z');

  const lectureItem = await postJson(
    fixture.app,
    `/api/teacher/courses/${fixture.courseId}/items`,
    fixture.teacherCookie,
    { items: [{ kind: 'lecture', refId: lessonId }], visible: true },
  );
  assert.equal(lectureItem.status, 201);
  const embeddedUnitItem = await postJson(
    fixture.app,
    `/api/teacher/courses/${fixture.courseId}/items`,
    fixture.teacherCookie,
    { items: [{ kind: 'unit', refId: unitId }], visible: false },
  );
  assert.equal(embeddedUnitItem.status, 201);
  return { lessonId, unitId, db };
}

test('lesson course run delivers lecture slices, pre-submit progressive hints, per-question instant lock+feedback, and resultCounts', async () => {
  const fixture = await setupFixture();
  try {
    const lesson = await addLessonFixture(fixture);
    const start = await postJson(
      fixture.app,
      `/api/student/lectures/${lesson.lessonId}/lesson/attempt?courseId=${fixture.courseId}`,
      fixture.studentCookie,
      {},
      { 'x-portal': 'student' },
    );
    const startText = await start.text();
    assert.equal(start.status, 200, startText);
    const startBody = JSON.parse(startText);
    assert.equal(startBody.data.feedbackMode, 'per_question');
    assert.equal(startBody.data.allowPerQuestionFeedback, true);
    assert.equal(startBody.data.submittedAt, null);
    assert.equal(startBody.data.allowedActions.submit, false);
    const runId = startBody.data.runId;

    assert.deepEqual(
      lesson.db.prepare(
        `SELECT source_type, assignment_id, course_id, unit_id, submitted_at, attempt_no, feedback_mode
         FROM host_learning_attempts WHERE run_id = ?`,
      ).get(runId),
      {
        source_type: 'course',
        assignment_id: null,
        course_id: fixture.courseId,
        unit_id: lesson.unitId,
        submitted_at: null,
        attempt_no: 1,
        feedback_mode: 'per_question',
      },
    );

    const earlySubmit = await postJson(
      fixture.app,
      `/api/student/lectures/${lesson.lessonId}/lesson/submit?courseId=${fixture.courseId}`,
      fixture.studentCookie,
      { runId },
      { 'x-portal': 'student' },
    );
    assert.equal(earlySubmit.status, 409);

    const bootstrap = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/bootstrap`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal(bootstrap.status, 200);
    const bootstrapBody = await bootstrap.json();
    assert.equal(bootstrapBody.value.spec.nodes.length, 1);
    const nodeId = bootstrapBody.value.spec.nodes[0].nodeId;
    const lectureItems = bootstrapBody.value.publicItems.filter((item) => item.kind === 'ownclass.lecture');
    assert.equal(lectureItems.length, 2, 'expected before and after lecture slices');
    assert.equal(bootstrapBody.value.initialView.nodes[nodeId].feedback, undefined, 'no feedback or hints before action');

    // Pre-submit hint unlock: exposes ONLY hint_1 (never hint_2, answer, or solution) across /commands, /view, and /bootstrap
    const hintCmd = await postJson(
      fixture.app,
      `/api/kernel/runs/${runId}/commands`,
      fixture.studentCookie,
      {
        kind: 'record_observation',
        operationId: 'op_course_lesson_hint_1',
        runId,
        nodeId,
        observationType: 'hint',
        meta: { source: 'student_workspace' },
      },
      { 'x-portal': 'student' },
    );
    assert.equal(hintCmd.status, 200, await hintCmd.clone().text());
    const hintCmdBody = await hintCmd.json();
    assert.deepEqual(hintCmdBody.value.view.nodes[nodeId].feedback, {
      assets: { hint_1: '提示1：把两个 2 相加。' },
    });

    const hintView = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/view`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.deepEqual((await hintView.json()).value.nodes[nodeId].feedback, {
      assets: { hint_1: '提示1：把两个 2 相加。' },
    });

    const hintBoot = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/bootstrap`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.deepEqual((await hintBoot.json()).value.initialView.nodes[nodeId].feedback, {
      assets: { hint_1: '提示1：把两个 2 相加。' },
    });

    // Single-submit per question immediately locks node and reveals verdict + answer + solution + unlocked hint_1
    const delivery = await postJson(
      fixture.app,
      `/api/kernel/runs/${runId}/commands`,
      fixture.studentCookie,
      {
        kind: 'submit_delivery',
        operationId: 'op_course_lesson_delivery',
        runId,
        nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }],
      },
      { 'x-portal': 'student' },
    );
    assert.equal(delivery.status, 200, await delivery.clone().text());
    const deliveryBody = await delivery.json();
    const postDeliveryNode = deliveryBody.value.view.nodes[nodeId];
    assert.equal(postDeliveryNode.allowedCommands.includes('submit_delivery'), false, 'maxAttempts=1 must lock node on first submit');
    assert.equal(postDeliveryNode.feedback.verdictFields.outcome, 'correct');
    assert.ok(postDeliveryNode.feedback.assets.answer !== undefined);
    assert.equal(postDeliveryNode.feedback.assets.solution, '因为 $2+2=4$。');
    assert.equal(postDeliveryNode.feedback.assets.hint_1, '提示1：把两个 2 相加。');
    assert.equal(postDeliveryNode.feedback.assets.hint_2, undefined);
    assert.equal(deliveryBody.value.view.summary.numerator, 1);

    // Whole-lesson settlement remains gated until explicit POST /lesson/submit
    const submitted = await postJson(
      fixture.app,
      `/api/student/lectures/${lesson.lessonId}/lesson/submit?courseId=${fixture.courseId}`,
      fixture.studentCookie,
      { runId },
      { 'x-portal': 'student' },
    );
    const submittedBody = await submitted.json();
    assert.equal(submitted.status, 200, JSON.stringify(submittedBody));
    assert.equal(typeof submittedBody.data.submittedAt, 'string');
    assert.equal(submittedBody.data.allowedActions.submit, false);
    assert.equal(submittedBody.data.allowedActions.redo, true);

    const landingRes = await fixture.app.request(
      `http://localhost/api/student/lectures/${lesson.lessonId}/lesson/landing?courseId=${fixture.courseId}`,
      { headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' } },
    );
    assert.equal(landingRes.status, 200);
    const landing = lessonLandingDataSchema.parse((await landingRes.json()).data);
    assert.deepEqual(landing.attempts[0].resultCounts, {
      correctCount: 1,
      totalCount: 1,
      pendingCount: 0,
      pendingSelfReviewCount: 0,
      wrongCount: 0,
      unansweredCount: 0,
    });
    assert.deepEqual(landing.summary?.latestResultCounts, {
      correctCount: 1,
      totalCount: 1,
      pendingCount: 0,
      pendingSelfReviewCount: 0,
      wrongCount: 0,
      unansweredCount: 0,
    });

    const persisted = lesson.db.prepare(
      'SELECT submitted_at FROM host_learning_attempts WHERE run_id = ?',
    ).get(runId);
    assert.equal(persisted.submitted_at, submittedBody.data.submittedAt);

    const releasedView = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/view`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal(releasedView.status, 200);
    assert.ok((await releasedView.json()).value.summary);

    const reopened = await postJson(
      fixture.app,
      `/api/student/lectures/${lesson.lessonId}/lesson/attempt?courseId=${fixture.courseId}`,
      fixture.studentCookie,
      {},
      { 'x-portal': 'student' },
    );
    assert.equal(reopened.status, 200);
    assert.equal((await reopened.json()).data.runId, runId, 'refresh must not consume another attempt number');

    const redo = await postJson(
      fixture.app,
      `/api/student/lectures/${lesson.lessonId}/lesson/redo?courseId=${fixture.courseId}`,
      fixture.studentCookie,
      { runId },
      { 'x-portal': 'student' },
    );
    const redoText = await redo.text();
    assert.equal(redo.status, 200, redoText);
    const redoAttempt = JSON.parse(redoText).data;
    assert.notEqual(redoAttempt.runId, runId, 'redo must create a distinct Kernel run');
    assert.equal(redoAttempt.attemptNo, 2);
    assert.equal(redoAttempt.submittedAt, null);
    const latest = await postJson(
      fixture.app,
      `/api/student/lectures/${lesson.lessonId}/lesson/attempt?courseId=${fixture.courseId}`,
      fixture.studentCookie,
      {},
      { 'x-portal': 'student' },
    );
    assert.equal((await latest.json()).data.runId, redoAttempt.runId, 'refresh must recover the new draft');
    const replayedRedo = await postJson(
      fixture.app,
      `/api/student/lectures/${lesson.lessonId}/lesson/redo?courseId=${fixture.courseId}`,
      fixture.studentCookie,
      { runId },
      { 'x-portal': 'student' },
    );
    assert.equal(replayedRedo.status, 200);
    assert.equal((await replayedRedo.json()).data.runId, redoAttempt.runId, 'redo request replay must be idempotent');
    const oldView = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/view`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal(oldView.status, 200, 'redo must not revoke the submitted historical run');
    assert.ok((await oldView.json()).value.summary);

    lesson.db.prepare(
      'DELETE FROM host_course_members WHERE namespace_id = ? AND course_id = ? AND student_id = ?',
    ).run(fixture.namespaceId, fixture.courseId, fixture.studentId);
    const revokedReplay = await postJson(
      fixture.app,
      `/api/student/lectures/${lesson.lessonId}/lesson/redo?courseId=${fixture.courseId}`,
      fixture.studentCookie,
      { runId },
      { 'x-portal': 'student' },
    );
    assert.equal(revokedReplay.status, 403, 'redo replay must re-check current course authorization');
    const revokedDraftView = await fixture.app.request(
      `http://localhost/api/kernel/runs/${redoAttempt.runId}/view`,
      { headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' } },
    );
    assert.equal(revokedDraftView.status, 403, 'the new draft is not historical until submitted');
    const revokedOldView = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/view`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal(revokedOldView.status, 200, 'the first submitted round remains readable after redo and revocation');
  } finally {
    cleanupFixture(fixture);
  }
});

test('visible ordinary course unit stays strictly blind against hint observations before submit, and populates courseDetail latestResultCounts after submit', async () => {
  const fixture = await setupFixture();
  try {
    const db = fixture.server.handle.app.kernel.store.db;
    const outsider = await addStudent(fixture, 'unit_outsider');
    const attemptPath = `/api/student/courses/${fixture.courseId}/units/${fixture.unitId}/attempt`;
    const open = (cookie) => postJson(
      fixture.app,
      attemptPath,
      cookie,
      {},
      { 'x-portal': 'student' },
    );

    assert.equal((await open(outsider.cookie)).status, 403, 'non-member must not open an ordinary unit');
    db.prepare(
      'UPDATE host_course_items SET visible = 0 WHERE namespace_id = ? AND course_id = ? AND ref_id = ?',
    ).run(fixture.namespaceId, fixture.courseId, fixture.unitId);
    assert.equal((await open(fixture.studentCookie)).status, 404, 'hidden unit must be zero-information');
    db.prepare(
      'UPDATE host_course_items SET visible = 1 WHERE namespace_id = ? AND course_id = ? AND ref_id = ?',
    ).run(fixture.namespaceId, fixture.courseId, fixture.unitId);

    const start = await open(fixture.studentCookie);
    const startText = await start.text();
    assert.equal(start.status, 200, startText);
    const attempt = JSON.parse(startText).data;
    assert.equal(attempt.attemptNo, 1);
    assert.equal(attempt.submittedAt, null);
    assert.equal(attempt.feedbackMode, 'after_attempt');
    const runId = attempt.runId;
    assert.deepEqual(
      db.prepare(
        `SELECT source_type, assignment_id, course_id, unit_id, submitted_at, attempt_no, feedback_mode
         FROM host_learning_attempts WHERE run_id = ?`,
      ).get(runId),
      {
        source_type: 'course',
        assignment_id: null,
        course_id: fixture.courseId,
        unit_id: fixture.unitId,
        submitted_at: null,
        attempt_no: 1,
        feedback_mode: 'after_attempt',
      },
    );

    const bootstrap = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/bootstrap`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal(bootstrap.status, 200);
    const bootstrapBody = await bootstrap.json();
    const node = bootstrapBody.value.spec.nodes[0];
    assert.equal(bootstrapBody.value.initialView.summary, undefined);

    // Blind anti-leak check: recording a hint observation on a blind timed_exam unit MUST NOT disclose any assets
    const blindHint = await postJson(
      fixture.app,
      `/api/kernel/runs/${runId}/commands`,
      fixture.studentCookie,
      {
        kind: 'record_observation',
        operationId: 'op_blind_unit_hint_probe',
        runId,
        nodeId: node.nodeId,
        observationType: 'hint',
        meta: { source: 'probe' },
      },
      { 'x-portal': 'student' },
    );
    if (blindHint.status === 200) {
      const blindHintBody = await blindHint.json();
      assert.equal(blindHintBody.value.view.nodes[node.nodeId].feedback, undefined, 'blind unit must never leak pre-submit hints');
    }
    const blindViewPre = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/view`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal((await blindViewPre.json()).value.nodes[node.nodeId].feedback, undefined);

    const delivery = await postJson(
      fixture.app,
      `/api/kernel/runs/${runId}/commands`,
      fixture.studentCookie,
      {
        kind: 'submit_delivery',
        operationId: 'op_course_unit_delivery',
        runId,
        nodeId: node.nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
      },
      { 'x-portal': 'student' },
    );
    assert.equal(delivery.status, 200, await delivery.text());
    const beforeSubmit = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/view`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    const beforeSubmitBody = await beforeSubmit.json();
    assert.equal(beforeSubmitBody.value.summary, undefined);
    assert.equal(beforeSubmitBody.value.nodes[node.nodeId].feedback, undefined, 'blind unit must stay sealed even when runCompleted===true before reviewReleased');

    const submitted = await postJson(
      fixture.app,
      `/api/student/courses/${fixture.courseId}/units/${fixture.unitId}/submit`,
      fixture.studentCookie,
      { runId },
      { 'x-portal': 'student' },
    );
    const submittedText = await submitted.text();
    assert.equal(submitted.status, 200, submittedText);
    const submittedAttempt = JSON.parse(submittedText).data;
    assert.equal(typeof submittedAttempt.submittedAt, 'string');
    assert.equal(submittedAttempt.allowedActions.redo, true);

    const detailAfterSubmit = await fixture.app.request(
      `http://localhost/api/student/courses/${fixture.courseId}`,
      { headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' } },
    );
    assert.equal(detailAfterSubmit.status, 200);
    const parsedDetail = studentCourseDetailDataSchema.parse((await detailAfterSubmit.json()).data);
    assert.deepEqual(parsedDetail.items[2].attempt?.latestResultCounts, {
      correctCount: 1,
      totalCount: 1,
      pendingCount: 0,
      pendingSelfReviewCount: 0,
      wrongCount: 0,
      unansweredCount: 0,
    });

    const reopened = await open(fixture.studentCookie);
    assert.equal(reopened.status, 200);
    assert.equal((await reopened.json()).data.runId, runId);
    const redo = await postJson(
      fixture.app,
      `/api/student/courses/${fixture.courseId}/units/${fixture.unitId}/redo`,
      fixture.studentCookie,
      { runId },
      { 'x-portal': 'student' },
    );
    const redoText = await redo.text();
    assert.equal(redo.status, 200, redoText);
    const redoAttempt = JSON.parse(redoText).data;
    assert.notEqual(redoAttempt.runId, runId);
    assert.equal(redoAttempt.attemptNo, 2);
    const replayed = await postJson(
      fixture.app,
      `/api/student/courses/${fixture.courseId}/units/${fixture.unitId}/redo`,
      fixture.studentCookie,
      { runId },
      { 'x-portal': 'student' },
    );
    assert.equal(replayed.status, 200);
    assert.equal((await replayed.json()).data.runId, redoAttempt.runId);

    db.prepare(
      'DELETE FROM host_course_members WHERE namespace_id = ? AND course_id = ? AND student_id = ?',
    ).run(fixture.namespaceId, fixture.courseId, fixture.studentId);
    const revokedReplay = await postJson(
      fixture.app,
      `/api/student/courses/${fixture.courseId}/units/${fixture.unitId}/redo`,
      fixture.studentCookie,
      { runId },
      { 'x-portal': 'student' },
    );
    assert.equal(revokedReplay.status, 403, 'redo replay must re-check current unit authorization');
    const draftView = await fixture.app.request(`http://localhost/api/kernel/runs/${redoAttempt.runId}/view`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal(draftView.status, 403, 'unit draft must require current membership');
    const historyView = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/view`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal(historyView.status, 200, 'submitted unit history remains readable after membership removal');
    const historicalWrite = await postJson(
      fixture.app,
      `/api/kernel/runs/${runId}/commands`,
      fixture.studentCookie,
      {
        kind: 'submit_delivery',
        operationId: 'op_course_unit_historical_write',
        runId,
        nodeId: node.nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 1 },
        entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }],
      },
      { 'x-portal': 'student' },
    );
    assert.equal(historicalWrite.status, 409, 'submitted unit history must stay read-only');
  } finally {
    cleanupFixture(fixture);
  }
});

async function addStudent(fixture, loginName) {
  const response = await postJson(fixture.app, '/api/teacher/students', fixture.teacherCookie, {
    displayName: loginName,
    loginName,
  });
  assert.equal(response.status, 201);
  const data = (await response.json()).data;
  const login = await fixture.app.request(
    `http://localhost/api/public/s/${encodeURIComponent(data.linkToken)}`,
  );
  assert.equal(login.status, 200);
  return { studentId: data.student.id, cookie: cookiePair(login) };
}

function setPreference(db, namespaceId, scopeId, key, value) {
  db.prepare(
    `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(namespace_id, scope_id, pref_key)
     DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(namespaceId, scopeId, key, JSON.stringify(value), '2026-11-27T09:00:00.000Z');
}

test('course lesson drafts enforce membership, archival, visibility, deletion, and namespace isolation', async () => {
  const fixture = await setupFixture();
  try {
    const lesson = await addLessonFixture(fixture);
    const outsider = await addStudent(fixture, 'course_outsider');
    const attemptPath = `/api/student/lectures/${lesson.lessonId}/lesson/attempt?courseId=${fixture.courseId}`;
    const attempt = (cookie) => postJson(
      fixture.app,
      attemptPath,
      cookie,
      {},
      { 'x-portal': 'student' },
    );

    assert.equal((await attempt(outsider.cookie)).status, 403, 'non-member must not open the lesson');

    lesson.db.prepare(
      'UPDATE host_course_items SET visible = 0 WHERE namespace_id = ? AND course_id = ? AND ref_id = ?',
    ).run(fixture.namespaceId, fixture.courseId, lesson.lessonId);
    assert.equal((await attempt(fixture.studentCookie)).status, 404, 'hidden lecture item must be zero-information');
    lesson.db.prepare(
      'UPDATE host_course_items SET visible = 1 WHERE namespace_id = ? AND course_id = ? AND ref_id = ?',
    ).run(fixture.namespaceId, fixture.courseId, lesson.lessonId);

    lesson.db.prepare('UPDATE host_library_lectures SET deleted_at = ? WHERE id = ?').run(
      '2026-11-27T09:01:00.000Z',
      lesson.lessonId,
    );
    assert.equal((await attempt(fixture.studentCookie)).status, 404, 'deleted lecture must be unavailable');
    lesson.db.prepare('UPDATE host_library_lectures SET deleted_at = NULL WHERE id = ?').run(lesson.lessonId);

    lesson.db.prepare('UPDATE host_library_units SET deleted_at = ? WHERE id = ?').run(
      '2026-11-27T09:02:00.000Z',
      lesson.unitId,
    );
    assert.equal((await attempt(fixture.studentCookie)).status, 404, 'deleted embedded unit must be unavailable');
    lesson.db.prepare('UPDATE host_library_units SET deleted_at = NULL WHERE id = ?').run(lesson.unitId);

    setPreference(lesson.db, fixture.namespaceId, fixture.courseId, 'course_meta', {
      archivedAt: '2026-11-27T09:03:00.000Z',
    });
    assert.equal((await attempt(fixture.studentCookie)).status, 403, 'archived course must reject a draft');
    lesson.db.prepare(
      'DELETE FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?',
    ).run(fixture.namespaceId, fixture.courseId, 'course_meta');

    setPreference(lesson.db, fixture.namespaceId, fixture.studentId, 'student_meta', { archived: true });
    assert.equal((await attempt(fixture.studentCookie)).status, 401, 'an archived student session cannot open a draft');
    lesson.db.prepare(
      'DELETE FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?',
    ).run(fixture.namespaceId, fixture.studentId, 'student_meta');

    const foreignNamespace = '55555555-5555-4555-a555-555555555555';
    const foreignCourse = '66666666-6666-4666-a666-666666666666';
    const foreignLecture = '77777777-7777-4777-a777-777777777777';
    lesson.db.prepare(
      'INSERT INTO host_courses (course_id, namespace_id, title, description, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(foreignCourse, foreignNamespace, '其他命名空间课程', '', '2026-11-27T09:04:00.000Z');
    lesson.db.prepare(
      `INSERT INTO host_library_lectures
        (id, namespace_id, folder_id, kind, title, markdown, deleted_at, updated_at)
       VALUES (?, ?, NULL, 'lesson', ?, ?, NULL, ?)`,
    ).run(
      foreignLecture,
      foreignNamespace,
      '其他命名空间讲练',
      '# 其他命名空间讲练',
      '2026-11-27T09:04:00.000Z',
    );
    const foreign = await postJson(
      fixture.app,
      `/api/student/lectures/${foreignLecture}/lesson/attempt?courseId=${foreignCourse}`,
      fixture.studentCookie,
      {},
      { 'x-portal': 'student' },
    );
    assert.equal(foreign.status, 404, 'foreign namespace resources must be indistinguishable from missing');

    const draft = await attempt(fixture.studentCookie);
    assert.equal(draft.status, 200);
    const draftBody = await draft.json();
    const runId = draftBody.data.runId;
    const draftBootstrap = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/bootstrap`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal(draftBootstrap.status, 200);
    const draftBootstrapBody = await draftBootstrap.json();
    const draftNodeId = draftBootstrapBody.value.spec.nodes[0].nodeId;
    const policyBypass = await postJson(
      fixture.app,
      `/api/kernel/runs/${runId}/commands`,
      fixture.studentCookie,
      {
        kind: 'update_runtime_override',
        operationId: 'op_course_policy_bypass',
        runId,
        expectedPolicyRevision: draftBootstrapBody.value.initialView.policyRevision,
        patch: { reviewReleased: true },
      },
      { 'x-portal': 'student' },
    );
    assert.equal(policyBypass.status, 403, 'course feedback release is host-controlled');

    lesson.db.prepare(
      'DELETE FROM host_course_members WHERE namespace_id = ? AND course_id = ? AND student_id = ?',
    ).run(fixture.namespaceId, fixture.courseId, fixture.studentId);
    const revokedView = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/view`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal(revokedView.status, 403, 'an unsubmitted draft requires current membership');
    const revokedWrite = await postJson(
      fixture.app,
      `/api/kernel/runs/${runId}/commands`,
      fixture.studentCookie,
      {
        kind: 'submit_delivery',
        operationId: 'op_course_revoked_delivery',
        runId,
        nodeId: draftNodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }],
      },
      { 'x-portal': 'student' },
    );
    assert.equal(revokedWrite.status, 403, 'a revoked draft rejects Kernel writes');
  } finally {
    cleanupFixture(fixture);
  }
});

test('submitted course lesson history stays readable but rejects every later write', async () => {
  const fixture = await setupFixture();
  try {
    const lesson = await addLessonFixture(fixture);
    const start = await postJson(
      fixture.app,
      `/api/student/lectures/${lesson.lessonId}/lesson/attempt?courseId=${fixture.courseId}`,
      fixture.studentCookie,
      {},
      { 'x-portal': 'student' },
    );
    assert.equal(start.status, 200);
    const runId = (await start.json()).data.runId;
    const bootstrap = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/bootstrap`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal(bootstrap.status, 200);
    const nodeId = (await bootstrap.json()).value.spec.nodes[0].nodeId;
    const delivery = await postJson(
      fixture.app,
      `/api/kernel/runs/${runId}/commands`,
      fixture.studentCookie,
      {
        kind: 'submit_delivery',
        operationId: 'op_course_history_delivery',
        runId,
        nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }],
      },
      { 'x-portal': 'student' },
    );
    assert.equal(delivery.status, 200, await delivery.text());
    const submit = await postJson(
      fixture.app,
      `/api/student/lectures/${lesson.lessonId}/lesson/submit?courseId=${fixture.courseId}`,
      fixture.studentCookie,
      { runId },
      { 'x-portal': 'student' },
    );
    assert.equal(submit.status, 200);

    lesson.db.prepare(
      'DELETE FROM host_course_members WHERE namespace_id = ? AND course_id = ? AND student_id = ?',
    ).run(fixture.namespaceId, fixture.courseId, fixture.studentId);
    lesson.db.prepare(
      'UPDATE host_course_items SET visible = 0 WHERE namespace_id = ? AND course_id = ? AND ref_id IN (?, ?)',
    ).run(fixture.namespaceId, fixture.courseId, lesson.lessonId, lesson.unitId);
    lesson.db.prepare('UPDATE host_library_lectures SET deleted_at = ? WHERE id = ?').run(
      '2026-11-27T09:10:00.000Z',
      lesson.lessonId,
    );
    lesson.db.prepare('UPDATE host_library_units SET deleted_at = ? WHERE id = ?').run(
      '2026-11-27T09:10:00.000Z',
      lesson.unitId,
    );
    setPreference(lesson.db, fixture.namespaceId, fixture.courseId, 'course_meta', {
      archivedAt: '2026-11-27T09:10:00.000Z',
    });
    const historicalView = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/view`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal(historicalView.status, 200, 'submitted owner history remains readable');
    assert.ok((await historicalView.json()).value.summary);

    const historicalBootstrap = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/bootstrap`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal(historicalBootstrap.status, 200, 'submitted owner bootstrap remains readable');

    const reopened = await postJson(
      fixture.app,
      `/api/student/lectures/${lesson.lessonId}/lesson/attempt?courseId=${fixture.courseId}`,
      fixture.studentCookie,
      {},
      { 'x-portal': 'student' },
    );
    assert.equal(reopened.status, 200, 'submitted lesson route remains recoverable');
    const reopenedBody = await reopened.json();
    assert.equal(reopenedBody.data.runId, runId);
    assert.equal(reopenedBody.data.allowedActions.redo, false, 'revoked history must not offer redo');

    const rejectedWrite = await postJson(
      fixture.app,
      `/api/kernel/runs/${runId}/commands`,
      fixture.studentCookie,
      {
        kind: 'submit_delivery',
        operationId: 'op_course_history_rejected_write',
        runId,
        nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 1 },
        entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
      },
      { 'x-portal': 'student' },
    );
    assert.equal(rejectedWrite.status, 409, 'submitted course attempts are immutable');
    assert.equal((await rejectedWrite.json()).error, 'ALREADY_SUBMITTED');

    const outsider = await addStudent(fixture, 'history_outsider');
    const outsiderView = await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/view`, {
      headers: { Cookie: outsider.cookie, 'x-portal': 'student' },
    });
    assert.equal(outsiderView.status, 403, 'history remains owner-only');

    const count = lesson.db.prepare(
      'SELECT COUNT(*) AS count FROM host_learning_attempts WHERE run_id = ?',
    ).get(runId).count;
    assert.equal(count, 1, 'historical reopen must not create another host attempt');

    const archive = async archived => fixture.app.request(`http://localhost/api/teacher/students/${fixture.studentId}`, {
      method: 'PATCH', headers: { Cookie: fixture.teacherCookie, 'Content-Type': 'application/json', 'x-portal': 'teacher' },
      body: JSON.stringify({ archived }),
    });
    assert.equal((await archive(true)).status, 200);
    const history = async (cookie, portal) => fixture.app.request(`http://localhost/api/kernel/runs/${runId}/view`, {
      headers: { Cookie: cookie, 'x-portal': portal },
    });
    assert.equal((await history(fixture.studentCookie, 'student')).status, 401);
    assert.equal((await history(fixture.teacherCookie, 'teacher')).status, 200, 'archiving a student preserves submitted history');
    assert.equal((await archive(false)).status, 200);
    assert.equal((await history(fixture.studentCookie, 'student')).status, 401, 'unarchiving does not revive revoked sessions');
  } finally {
    cleanupFixture(fixture);
  }
});

test('lesson supports wrong-answer submit + wrong-practice lecture-slice stripping + ordering reference_self review', async () => {
  const fixture = await setupFixture();
  try {
    // Enable ordering self-review in teacher settings
    const enableRes = await fixture.app.request('http://localhost/api/teacher/settings/practice-feedback', {
      method: 'PUT',
      headers: { Cookie: fixture.teacherCookie, 'Content-Type': 'application/json', 'x-portal': 'teacher' },
      body: JSON.stringify({ practiceFeedbackPolicy: null, studentSelfReviewEnabled: true }),
    });
    assert.equal(enableRes.status, 200, await enableRes.text());

    const md = `---
kind: lesson
unit: lesson_ord_unit
title: 第三讲 排序与错题
---

# 第三讲 排序与错题

先看解析思路，再完成下面两题。

::::question{id=q_les_wrong type=choice difficulty=1}
$3 + 3 = ?$
- [ ] 5
- [x] 6
::::

:::::question{id=q_les_ord type=ordering difficulty=2}
按从小到大排列：

:::item{id=s1}
第一句
:::

:::item{id=s2}
第二句
:::

:::item{id=s3}
第三句
:::

:::answer
s1
s2
s3
:::
:::::

课后总结勿带入错题卷。
`;
    const imported = await postJson(fixture.app, '/api/teacher/import/commit', fixture.teacherCookie, {
      markdown: md,
      filename: 'lesson-ord.md',
    });
    assert.equal(imported.status, 200);
    const unitId = (await imported.json()).data.unitId;
    const lessonId = '88888888-8888-4888-a888-888888888888';
    const db = fixture.server.handle.app.kernel.store.db;
    db.prepare(
      `INSERT INTO host_library_lectures (id, namespace_id, folder_id, kind, title, markdown, deleted_at, updated_at)
       VALUES (?, ?, NULL, 'lesson', ?, ?, NULL, ?)`,
    ).run(lessonId, fixture.namespaceId, '第三讲 排序与错题', md, '2026-11-27T08:10:00.000Z');
    await postJson(fixture.app, `/api/teacher/courses/${fixture.courseId}/items`, fixture.teacherCookie, {
      items: [{ kind: 'lecture', refId: lessonId }],
      visible: true,
    });
    await postJson(fixture.app, `/api/teacher/courses/${fixture.courseId}/items`, fixture.teacherCookie, {
      items: [{ kind: 'unit', refId: unitId }],
      visible: false,
    });

    const start = await postJson(
      fixture.app,
      `/api/student/lectures/${lessonId}/lesson/attempt?courseId=${fixture.courseId}`,
      fixture.studentCookie,
      {},
      { 'x-portal': 'student' },
    );
    assert.equal(start.status, 200);
    const { runId } = (await start.json()).data;
    const boot = await (await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/bootstrap`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    })).json();
    const [wrongNode, ordNode] = boot.value.spec.nodes;

    // Submit WRONG answer on choice question
    const subWrong = await postJson(fixture.app, `/api/kernel/runs/${runId}/commands`, fixture.studentCookie, {
      kind: 'submit_delivery',
      operationId: 'op_les_wrong_1',
      runId,
      nodeId: wrongNode.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
    }, { 'x-portal': 'student' });
    assert.equal(subWrong.status, 200);
    const subWrongBody = await subWrong.json();
    assert.equal(subWrongBody.value.view.nodes[wrongNode.nodeId].feedback.verdictFields.outcome, 'incorrect');
    assert.ok(subWrongBody.value.view.nodes[wrongNode.nodeId].feedback.assets.answer !== undefined);

    // Submit ordering answer
    const subOrd = await postJson(fixture.app, `/api/kernel/runs/${runId}/commands`, fixture.studentCookie, {
      kind: 'submit_delivery',
      operationId: 'op_les_ord_1',
      runId,
      nodeId: ordNode.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'scalar', value: ['s1', 's2', 's3'] } }],
    }, { 'x-portal': 'student' });
    assert.equal(subOrd.status, 200);

    // Whole-lesson submit succeeds even with wrong choice answer
    const submitLesson = await postJson(
      fixture.app,
      `/api/student/lectures/${lessonId}/lesson/submit?courseId=${fixture.courseId}`,
      fixture.studentCookie,
      { runId },
      { 'x-portal': 'student' },
    );
    assert.equal(submitLesson.status, 200, await submitLesson.clone().text());

    // Ordering self-review must be enabled in bootstrap after lesson submit
    const bootAfterOrd = await (await fixture.app.request(`http://localhost/api/kernel/runs/${runId}/bootstrap`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    })).json();
    assert.equal(bootAfterOrd.value.historicalReview?.[ordNode.nodeId]?.selfReviewAllowed, true);
    assert.ok(bootAfterOrd.value.orderingReferences?.[ordNode.nodeId], 'ordering reference must be disclosed');

    // Wrong-practice created from the wrong lesson question strips ownclass.lecture slices
    const wrongListRes = await fixture.app.request('http://localhost/api/student/wrong-questions', {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    });
    assert.equal(wrongListRes.status, 200);
    const wrongQuestions = (await wrongListRes.json()).data.questions;
    assert.equal(wrongQuestions.length, 1);

    const createWrong = await postJson(fixture.app, '/api/student/wrong-practice', fixture.studentCookie, {
      operationId: '99999999-9999-4999-a999-999999999999',
      questionIds: [wrongQuestions[0].questionId],
      workflowVersion: 1,
      feedbackMode: 'per_question',
    }, { 'x-portal': 'student' });
    assert.equal(createWrong.status, 201, await createWrong.clone().text());
    const wrongRunId = (await createWrong.json()).data.runId;
    const wrongBoot = await (await fixture.app.request(`http://localhost/api/kernel/runs/${wrongRunId}/bootstrap`, {
      headers: { Cookie: fixture.studentCookie, 'x-portal': 'student' },
    })).json();
    assert.equal(
      wrongBoot.value.publicItems.some((it) => it.kind === 'ownclass.lecture'),
      false,
      'wrong-practice must strip ownclass.lecture items from frozen lesson question materialRefs',
    );
  } finally {
    cleanupFixture(fixture);
  }
});
