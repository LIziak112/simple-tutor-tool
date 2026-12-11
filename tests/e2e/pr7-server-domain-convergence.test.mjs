import { STUDENT_SESSION_COOKIE } from '@ownclass/plugins';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { recoverAnswerDraft, readAnswerDraft } from '../../apps/server/dist/host-answer-drafts.js';

const UNIT_A_MD = `---
kind: practice
unit: unit_alpha
title: 单元甲（单选+排序自评）
---

::::question{id=qa_choice type=choice difficulty=2 knowledge="有理数"}
甲题：$1 + 1 = ?$
- [x] 2
- [ ] 3
::::

::::question{id=qa_order type=ordering difficulty=2 knowledge="步骤排序"}
将解方程步骤按正确顺序排列：

:::item{id=s1}
移项
:::

:::item{id=s2}
合并同类项
:::

:::item{id=s3}
系数化为 1
:::

:::answer
s1
s2
s3
:::
::::
`;

const UNIT_B_MD = `---
kind: practice
unit: unit_beta
title: 单元乙（单选）
---

::::question{id=qb_choice type=choice difficulty=1 knowledge="整式"}
乙题：$3 \\times 2 = ?$
- [ ] 5
- [x] 6
::::
`;

const LESSON_MD = `---
kind: lesson
title: 正负数互动讲练
topic: 正数与负数
---

# 概念引入

温度零上记为正，零下记为负。

::::question{id=les_q1 type=choice difficulty=1 knowledge="正负数"}
零下 3 摄氏度记作？
- [x] -3
- [ ] +3
::::
`;

const LESSON_EXTRA_MD = `---
kind: lesson
title: 数轴随堂讲练
topic: 数轴
---

# 数轴三要素

原点、正方向、单位长度。

::::question{id=les_q2 type=choice difficulty=1 knowledge="数轴"}
数轴上原点表示的数是？
- [x] 0
- [ ] 1
::::
`;

async function createPr7Fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr7-convergence-'));
  let nowMs = Date.parse('2026-12-01T10:00:00.000Z');
  const clock = {
    nowIso: () => new Date(nowMs).toISOString(),
    monotonicMs: () => nowMs,
  };
  let server = null;
  let adminIds = [];
  const openServer = () =>
    createOwnClassV3Server({
      databasePath: path.join(dir, 'ownclass.db'),
      blobDir: path.join(dir, 'blobs'),
      backupDir: path.join(dir, 'backups'),
      clock,
      adminPrincipalIds: adminIds,
    });
  server = openServer();

  t.after(() => {
    server?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function raw(cookie, url, data, method, extraHeaders = {}) {
    const portal =
      extraHeaders['x-portal'] ??
      (cookie.includes(`${STUDENT_SESSION_COOKIE}=`) ? 'student' : 'teacher');
    return server.app.request('http://localhost' + url, {
      method: method ?? (data === undefined ? 'GET' : 'POST'),
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        'x-portal': portal,
        ...extraHeaders,
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
  }

  async function req(cookie, url, data, expectedStatus = 200, method, extraHeaders = {}) {
    const res = await raw(cookie, url, data, method, extraHeaders);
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
      `${method ?? (data === undefined ? 'GET' : 'POST')} ${url} expected ${expectedStatus}, got ${res.status}: ${text}`,
    );
    return parsed.data !== undefined ? parsed.data : parsed.value !== undefined ? parsed.value : parsed;
  }

  const setupRes = await raw('', '/api/public/teacher/setup', {
    loginName: 'pr7_teacher',
    password: 'Synthetic-Pr7-Password-123!',
  });
  assert.equal(setupRes.status, 201);
  let teacherCookie = setupRes.headers.get('set-cookie').split(';')[0];

  const teacherRow = server.handle.app.kernel.store.db
    .prepare("SELECT account_id, namespace_id FROM host_accounts WHERE role = 'teacher' LIMIT 1")
    .get();
  adminIds = [teacherRow.account_id];
  server.close();
  server = openServer();

  const reloginRes = await raw('', '/api/public/teacher/login', {
    loginName: 'pr7_teacher',
    password: 'Synthetic-Pr7-Password-123!',
  });
  assert.equal(reloginRes.status, 200);
  teacherCookie = reloginRes.headers.get('set-cookie').split(';')[0];

  const createdStudent = await req(
    teacherCookie,
    '/api/teacher/students',
    { displayName: 'PR7 Learner' },
    201,
  );
  const studentLoginRes = await raw('', '/api/public/s/' + encodeURIComponent(createdStudent.linkToken));
  assert.equal(studentLoginRes.status, 200);
  const studentCookie = studentLoginRes.headers.get('set-cookie').split(';')[0];
  const rawStudentRow = server.handle.app.kernel.store.db
    .prepare('SELECT student_id FROM host_students WHERE namespace_id = ? LIMIT 1')
    .get(teacherRow.namespace_id);

  return {
    get server() {
      return server;
    },
    get db() {
      return server.handle.app.kernel.store.db;
    },
    namespaceId: teacherRow.namespace_id,
    teacherPrincipalId: teacherRow.account_id,
    studentPublicId: createdStudent.student.id,
    studentPrincipalId: rawStudentRow.student_id,
    get teacherCookie() {
      return teacherCookie;
    },
    studentCookie,
    raw,
    req,
    nowIso: () => clock.nowIso(),
    advanceMs(ms) {
      nowMs += ms;
    },
    setIso(iso) {
      nowMs = Date.parse(iso);
    },
  };
}

test('PR-7 (1): atomic startRun writeCompanion rollback, orphan host run quarantine, lesson vs standalone unit decoupling, and lesson itemState checks', async (t) => {
  const f = await createPr7Fixture(t);
  const unitA = await f.req(f.teacherCookie, '/api/teacher/import/commit', { markdown: UNIT_A_MD });
  const lessonDoc = await f.req(f.teacherCookie, '/api/teacher/import/commit', { markdown: LESSON_MD });
  const lessonExtra = await f.req(f.teacherCookie, '/api/teacher/import/commit', { markdown: LESSON_EXTRA_MD });
  const lessonId = lessonDoc.lectures[0].id;
  const extraLessonId = lessonExtra.lectures[0].id;

  const course = await f.req(f.teacherCookie, '/api/teacher/courses', { name: 'PR7 架构收敛课' }, 201);
  const courseId = course.course?.id ?? course.id;
  await f.req(f.teacherCookie, `/api/teacher/courses/${courseId}/members`, {
    studentIds: [f.studentPublicId],
  });

  // Add both the standalone unit and the lessons; also bind the lesson's embedded unit to test same-unit decoupling
  const embeddedRow = f.db
    .prepare('SELECT unit_id FROM host_content_lesson_units WHERE namespace_id = ? AND lecture_id = ?')
    .get(f.namespaceId, lessonId);
  assert.ok(embeddedRow?.unit_id, 'lesson must link an embedded unit');
  const sharedUnitId = embeddedRow.unit_id;
  await f.req(
    f.teacherCookie,
    `/api/teacher/courses/${courseId}/items`,
    {
      items: [
        { kind: 'unit', refId: sharedUnitId },
        { kind: 'unit', refId: unitA.unitId },
        { kind: 'lecture', refId: lessonId },
        { kind: 'lecture', refId: extraLessonId },
      ],
      visible: true,
    },
    201,
  );

  // 1a) Atomic writeCompanion failure leaves zero orphan run in memory or SQLite
  const unitSpecRow = f.db
    .prepare('SELECT spec_id, spec_version FROM host_library_units WHERE namespace_id = ? AND id = ?')
    .get(f.namespaceId, unitA.unitId);
  const studentActor = {
    namespaceId: f.namespaceId,
    principalId: f.studentPrincipalId,
    principalKind: 'human',
    learnerId: f.studentPrincipalId,
    auditPurpose: 'test-atomic-companion',
    hostMeta: { role: 'student' },
  };
  const runsBefore = f.server.handle.app.kernel.engine.exportPersistenceSnapshot().runs.length;
  const sqlRunsBefore = f.db.prepare('SELECT COUNT(*) AS c FROM runs').get().c;
  await assert.rejects(
    () =>
      f.server.handle.app.startRun(
        {
          actor: studentActor,
          operationId: 'op_injected_companion_crash',
          spec: {
            kind: 'registered',
            specId: unitSpecRow.spec_id,
            specVersion: unitSpecRow.spec_version,
          },
          hostAnchor: { containerType: 'course', containerId: courseId },
        },
        () => {
          throw new Error('INJECTED_COMPANION_FAILURE');
        },
      ),
    /INJECTED_COMPANION_FAILURE/,
  );
  assert.equal(f.server.handle.app.kernel.engine.exportPersistenceSnapshot().runs.length, runsBefore, 'failed writeCompanion must roll back in-memory engine run snapshot');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS c FROM runs').get().c, sqlRunsBefore, 'failed writeCompanion must roll back SQLite runs table atomically');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS c FROM host_run_origins').get().c, 0, 'failed writeCompanion must not leave host_run_origins rows');

  // 1b) Simulated legacy orphan host-domain run without host_learning_attempts row is quarantined
  const orphanRes = await f.server.handle.app.startRun({
    actor: studentActor,
    operationId: 'op_simulated_orphan_host_run',
    spec: {
      kind: 'registered',
      specId: unitSpecRow.spec_id,
      specVersion: unitSpecRow.spec_version,
    },
    hostAnchor: { containerType: 'course', containerId: courseId },
  });
  assert.equal(orphanRes.ok, true);
  assert.deepEqual(
    (await f.req(f.studentCookie, '/api/student/records')).records,
    [],
    'orphan run without host_learning_attempts must never fabricate sourceType=course in student records',
  );
  assert.deepEqual(
    (await f.req(f.teacherCookie, '/api/teacher/attempts?sourceType=course')).attempts,
    [],
    'orphan run without host_learning_attempts must never fabricate sourceType=course in teacher attempts',
  );
  await f.req(
    f.teacherCookie,
    '/api/v3/authority/erasure',
    { eraseOpId: 'erase_orphan_fixture', scope: { scope: 'run', runId: orphanRes.value.run.runId } },
    200,
    'POST',
  );

  // 1c) Embedded lesson attempt does NOT pollute standalone course unit completion or attempt_no on the same unit_id
  const lessonAttempt = await f.req(
    f.studentCookie,
    `/api/student/lectures/${lessonId}/lesson/attempt?courseId=${courseId}`,
    {},
  );
  assert.equal(lessonAttempt.attemptNo, 1);
  const lessonBoot = await f.req(f.studentCookie, `/api/kernel/runs/${lessonAttempt.runId}/bootstrap`);
  const lessonNode = lessonBoot.spec.nodes[0];
  await f.req(f.studentCookie, `/api/kernel/runs/${lessonAttempt.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: lessonAttempt.runId, nodeId: lessonNode.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: lessonNode.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }] });
  await f.req(
    f.studentCookie,
    `/api/student/lectures/${lessonId}/lesson/submit?courseId=${courseId}`,
    { runId: lessonAttempt.runId },
  );

  const coursesAfterLesson = (await f.req(f.studentCookie, '/api/student/courses')).courses;
  assert.equal(coursesAfterLesson[0].completedUnitCount, 0, 'submitting embedded lesson must not mark standalone unit completed');
  const detailAfterLesson = await f.req(f.studentCookie, `/api/student/courses/${courseId}`);
  const standaloneItem = detailAfterLesson.items.find((it) => it.kind === 'unit' && it.refId === sharedUnitId);
  assert.equal(standaloneItem.attempt, null, 'standalone unit summary must remain null after lesson attempt');

  const unitAttempt = await f.req(
    f.studentCookie,
    `/api/student/courses/${courseId}/units/${sharedUnitId}/attempt`,
    {},
  );
  assert.equal(unitAttempt.attemptNo, 1, 'standalone unit on same unit_id must start at attempt_no = 1 independent of lesson attempts');
  assert.notEqual(unitAttempt.runId, lessonAttempt.runId);

  // 1d) course-catalog-projection itemState() validates embeddedUnit question_count === 0 and soft-deletion (CR P2-4)
  const extraEmbedded = f.db
    .prepare('SELECT unit_id FROM host_content_lesson_units WHERE namespace_id = ? AND lecture_id = ?')
    .get(f.namespaceId, extraLessonId).unit_id;
  const readExtraStatus = async () => {
    const items = (await f.req(f.teacherCookie, `/api/teacher/courses/${courseId}`)).items;
    return items.find((it) => it.refId === extraLessonId)?.status;
  };
  assert.equal(await readExtraStatus(), 'visible');

  f.db.prepare('UPDATE host_library_units SET question_count = 0 WHERE namespace_id = ? AND id = ?').run(
    f.namespaceId,
    extraEmbedded,
  );
  assert.equal(await readExtraStatus(), 'no-questions');
  const lecturesWhenZero = (await f.req(f.studentCookie, '/api/student/lectures')).lectures;
  assert.equal(lecturesWhenZero.some((l) => l.id === extraLessonId), false);

  f.db.prepare('UPDATE host_library_units SET question_count = 1, deleted_at = ? WHERE namespace_id = ? AND id = ?').run(
    f.nowIso(),
    f.namespaceId,
    extraEmbedded,
  );
  assert.equal(await readExtraStatus(), 'deleted');
});

test('PR-7 (2): 5-projector status/score parity, explicit_blank single-count & wrong-book exclusion, after_due student list isolation, and multi-unit question origin preservation', async (t) => {
  const f = await createPr7Fixture(t);
  await f.req(f.teacherCookie, '/api/teacher/settings/practice-feedback', { studentSelfReviewEnabled: true }, 200, 'PUT');
  const unitA = await f.req(f.teacherCookie, '/api/teacher/import/commit', { markdown: UNIT_A_MD });
  const unitB = await f.req(f.teacherCookie, '/api/teacher/import/commit', { markdown: UNIT_B_MD });

  const dueAt = '2026-12-01T12:00:00.000Z';
  const [assignment] = (
    await f.req(
      f.teacherCookie,
      '/api/teacher/assignments',
      {
        operationId: randomUUID(),
        title: '多单元盲测收敛作业',
        unitIds: [unitA.unitId, unitB.unitId],
        studentIds: [f.studentPublicId],
        unitGrouping: 'merged',
        answerRelease: 'after_due',
        dueAt,
        allowPerQuestionFeedback: false,
        allowRedo: false,
      },
      201,
    )
  ).assignments;

  const opened = await f.req(f.studentCookie, `/api/student/assignments/${assignment.id}/attempt`, {});
  const boot = await f.req(f.studentCookie, `/api/kernel/runs/${opened.runId}/bootstrap`);
  assert.equal(boot.spec.nodes.length, 3);

  const nodeByQuestionId = new Map();
  for (const node of boot.spec.nodes) {
    const ref = node.slots[0].itemRef;
    const item = boot.publicItems.find((ci) => ci.itemId === ref.itemId && ci.version === ref.version);
    nodeByQuestionId.set(item.publicPayload.id, node);
  }
  const nChoiceA = nodeByQuestionId.get('qa_choice');
  const nOrderA = nodeByQuestionId.get('qa_order');
  const nChoiceB = nodeByQuestionId.get('qb_choice');

  // Q1 (Unit A choice): correct ('A' -> 2)
  await f.req(f.studentCookie, `/api/kernel/runs/${opened.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: opened.runId, nodeId: nChoiceA.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: nChoiceA.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }] });
  // Q2 (Unit A ordering): wrong order ([2, 1, 0])
  await f.req(f.studentCookie, `/api/kernel/runs/${opened.runId}/commands`, {
    kind: 'submit_delivery',
    operationId: randomUUID(),
    runId: opened.runId,
    nodeId: nOrderA.nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [
      {
        slotId: nOrderA.slots[0].slotId,
        payload: { kind: 'scalar', value: JSON.stringify({ kind: 'ordering', sequence: ['s3', 's2', 's1'] }) },
      },
    ],
  });
  // Q3 (Unit B choice): explicit_blank (unanswered)
  await f.req(f.studentCookie, `/api/kernel/runs/${opened.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: opened.runId, nodeId: nChoiceB.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: nChoiceB.slots[0].slotId, payload: { kind: 'explicit_blank' } }] });

  await f.req(f.studentCookie, `/api/student/assignments/${assignment.id}/submit`, {
    runId: opened.runId,
  });

  // Also create an objective-only after_due assignment to prove studentList never leaks 'graded' before dueAt even when 100% auto-graded
  const [objAfterDue] = (
    await f.req(
      f.teacherCookie,
      '/api/teacher/assignments',
      {
        operationId: randomUUID(),
        title: '纯客观未放榜作业',
        unitIds: [unitB.unitId],
        studentIds: [f.studentPublicId],
        unitGrouping: 'merged',
        answerRelease: 'after_due',
        dueAt,
        allowPerQuestionFeedback: false,
        allowRedo: false,
      },
      201,
    )
  ).assignments;
  const openObj = await f.req(f.studentCookie, `/api/student/assignments/${objAfterDue.id}/attempt`, {});
  const bootObj = await f.req(f.studentCookie, `/api/kernel/runs/${openObj.runId}/bootstrap`);
  await f.req(f.studentCookie, `/api/kernel/runs/${openObj.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: openObj.runId, nodeId: bootObj.spec.nodes[0].nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: bootObj.spec.nodes[0].slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }] });
  await f.req(f.studentCookie, `/api/student/assignments/${objAfterDue.id}/submit`, {
    runId: openObj.runId,
  });

  const preDueTeacherDetail = await f.req(f.teacherCookie, `/api/teacher/assignments/${objAfterDue.id}`);
  assert.equal(preDueTeacherDetail.roster[0].status, 'graded', 'teacher sees objective grading immediately');
  const preDueStudentList = (await f.req(f.studentCookie, '/api/student/assignments')).assignments;
  const preDueObjRow = preDueStudentList.find((a) => a.id === objAfterDue.id);
  assert.equal(preDueObjRow.status, 'submitted', 'student assignment list must NEVER escalate to teacherActor or leak graded before after_due release');

  // Advance clock past dueAt and complete self-review on nOrderA
  f.setIso('2026-12-01T12:05:00.000Z');
  const postDueStudentListBeforeSelf = (await f.req(f.studentCookie, '/api/student/assignments')).assignments;
  assert.equal(postDueStudentListBeforeSelf.find((a) => a.id === objAfterDue.id).status, 'graded', 'once dueAt passes, student assignment list transitions to graded');
  assert.equal(postDueStudentListBeforeSelf.find((a) => a.id === assignment.id).status, 'submitted', 'ordering reference_self pending keeps status submitted until self-reviewed');

  const releasedBoot = await f.req(f.studentCookie, `/api/kernel/runs/${opened.runId}/bootstrap`);
  const orderDeliveries = releasedBoot.initialView.nodes[nOrderA.nodeId].attempts[0].deliveries;
  await f.req(f.studentCookie, `/api/kernel/runs/${opened.runId}/commands`, {
    kind: 'record_verdict',
    operationId: randomUUID(),
    runId: opened.runId,
    action: 'assert',
    lane: 'self',
    expectedRevision: 0,
    outcome: 'incorrect',
    target: {
      scope: 'slot',
      deliveryId: orderDeliveries[0].factId,
      slotId: nOrderA.slots[0].slotId,
      unitId: `auto_${nOrderA.slots[0].slotId}`,
    },
  });

  // Phase A: Self-review never promotes status to 'graded' (awaitsAuthority=true across all 5 surfaces), yet enters wrong-question book
  const postSelfStuAsgn = (await f.req(f.studentCookie, '/api/student/assignments')).assignments.find((a) => a.id === assignment.id);
  const postSelfTeaAsgn = await f.req(f.teacherCookie, `/api/teacher/assignments/${assignment.id}`);
  const postSelfStuRec = (await f.req(f.studentCookie, '/api/student/records')).records.find((r) => r.runId === opened.runId);
  const postSelfTeaCard = (await f.req(f.teacherCookie, '/api/teacher/attempts')).attempts.find((r) => r.runId === opened.runId);
  assert.equal(postSelfStuAsgn.status, 'submitted');
  assert.equal(postSelfTeaAsgn.roster[0].status, 'submitted');
  assert.equal(postSelfStuRec.status, 'submitted');
  assert.equal(postSelfTeaCard.status, 'submitted');
  assert.equal(postSelfStuRec.score, null);

  const reviewFacts = (await f.req(f.studentCookie, `/api/student/attempts/${opened.runId}/review-facts`)).questions;
  assert.equal(reviewFacts.find((q) => q.nodeId === nChoiceB.nodeId).canCorrect, false);
  assert.equal(reviewFacts.find((q) => q.nodeId === nChoiceA.nodeId).canCorrect, true);

  const wrongBook = (await f.req(f.studentCookie, '/api/student/wrong-questions')).questions;
  assert.equal(wrongBook.length, 1, 'only the wrong ordering question enters wrong-question book, never explicit_blank');

  // Phase B: Teacher authoritative mark resolves awaitsAuthority -> all 5 projections transition in lockstep to 'graded' & score 33
  await f.req(f.teacherCookie, `/api/kernel/runs/${opened.runId}/commands`, {
    kind: 'record_verdict',
    operationId: randomUUID(),
    runId: opened.runId,
    action: 'assert',
    lane: 'manual',
    expectedRevision: 'append_only',
    outcome: 'incorrect',
    score: 0,
    target: { scope: 'slot', deliveryId: orderDeliveries[0].factId, slotId: nOrderA.slots[0].slotId, unitId: `auto_${nOrderA.slots[0].slotId}` },
  }, 200, 'POST', { 'x-portal': 'teacher' });

  const finalStudentAsgn = (await f.req(f.studentCookie, '/api/student/assignments')).assignments.find((a) => a.id === assignment.id);
  const finalTeacherAsgn = await f.req(f.teacherCookie, `/api/teacher/assignments/${assignment.id}`);
  const finalStudentRecord = (await f.req(f.studentCookie, '/api/student/records')).records.find((r) => r.runId === opened.runId);
  const finalTeacherCard = (await f.req(f.teacherCookie, '/api/teacher/attempts')).attempts.find((r) => r.runId === opened.runId);
  const finalTeacherDetail = await f.req(f.teacherCookie, `/api/teacher/attempts/${finalTeacherCard.attemptId}`);

  assert.equal(finalStudentAsgn.status, 'graded');
  assert.equal(finalTeacherAsgn.roster[0].status, 'graded');
  assert.equal(finalStudentRecord.status, 'graded');
  assert.equal(finalTeacherCard.status, 'graded');
  assert.equal(finalTeacherDetail.status, 'graded');
  assert.equal(finalStudentRecord.score, 33);
  assert.equal(finalTeacherCard.scoreFinal, 33);
  assert.equal(finalTeacherDetail.scoreFinal, 33);
  assert.equal(finalTeacherDetail.correctCount, 1);
  assert.equal(finalTeacherDetail.wrongCount, 1, 'explicit_blank must NEVER be counted in wrongCount');
  assert.equal(finalTeacherDetail.notDoneCount, 1, 'explicit_blank must be counted once in unanswered/notDoneCount');

  const qDetailA = finalTeacherDetail.questions.find((q) => q.questionId === nChoiceA.nodeId);
  const qDetailB = finalTeacherDetail.questions.find((q) => q.questionId === nChoiceB.nodeId);
  assert.equal(qDetailA.unitId, unitA.unitId);
  assert.equal(qDetailA.unitTitle, 'unit_alpha');
  assert.equal(qDetailB.unitId, unitB.unitId);
  assert.equal(qDetailB.unitTitle, 'unit_beta');
  assert.equal(qDetailB.answered, false, 'explicit_blank must report answered: false');

  // Ordering wrong-practice submitted with explicit_blank must NOT stall in 'submitted'
  const wp = await f.req(
    f.studentCookie,
    '/api/student/wrong-practice',
    { operationId: randomUUID(), questionIds: [wrongBook[0].questionId] },
    201,
  );
  const wpBoot = await f.req(f.studentCookie, `/api/kernel/runs/${wp.runId}/bootstrap`);
  const wpNode = wpBoot.spec.nodes[0];
  await f.req(f.studentCookie, `/api/kernel/runs/${wp.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: wp.runId, nodeId: wpNode.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: wpNode.slots[0].slotId, payload: { kind: 'explicit_blank' } }] });
  const wpSubmitted = await f.req(f.studentCookie, `/api/student/wrong-practice/${wp.id}/submit`, {});
  assert.equal(wpSubmitted.status, 'graded', 'explicit_blank ordering in wrong-practice must settle to graded rather than stalling in submitted');

  // Course unit & lesson parity on same 2-question unit (1 correct + 1 explicit_blank -> score 50, graded)
  const course = await f.req(f.teacherCookie, '/api/teacher/courses', { name: '五端同分核对课' }, 201);
  const courseId = course.course?.id ?? course.id;
  await f.req(f.teacherCookie, `/api/teacher/courses/${courseId}/members`, {
    studentIds: [f.studentPublicId],
  });
  await f.req(
    f.teacherCookie,
    `/api/teacher/courses/${courseId}/items`,
    { items: [{ kind: 'unit', refId: unitA.unitId }], visible: true },
    201,
  );
  const cuOpen = await f.req(f.studentCookie, `/api/student/courses/${courseId}/units/${unitA.unitId}/attempt`, {});
  const cuBoot = await f.req(f.studentCookie, `/api/kernel/runs/${cuOpen.runId}/bootstrap`);
  await f.req(f.studentCookie, `/api/kernel/runs/${cuOpen.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: cuOpen.runId, nodeId: cuBoot.spec.nodes[0].nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: cuBoot.spec.nodes[0].slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }] });
  await f.req(f.studentCookie, `/api/kernel/runs/${cuOpen.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: cuOpen.runId, nodeId: cuBoot.spec.nodes[1].nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: cuBoot.spec.nodes[1].slots[0].slotId, payload: { kind: 'explicit_blank' } }] });
  await f.req(f.studentCookie, `/api/student/courses/${courseId}/units/${unitA.unitId}/submit`, {
    runId: cuOpen.runId,
  });

  const cuLanding = await f.req(f.studentCookie, `/api/student/courses/${courseId}/units/${unitA.unitId}/landing`);
  const cuCourseDetail = await f.req(f.studentCookie, `/api/student/courses/${courseId}`);
  const cuStuRec = (await f.req(f.studentCookie, '/api/student/records')).records.find(
    (r) => r.runId === cuOpen.runId,
  );
  const cuTeacherCard = (await f.req(f.teacherCookie, '/api/teacher/attempts')).attempts.find(
    (r) => r.runId === cuOpen.runId,
  );
  assert.equal(cuLanding.attempts[0].status, 'graded');
  assert.equal(cuLanding.attempts[0].score, 50);
  assert.equal(cuCourseDetail.items[0].attempt.latestScore, 50);
  assert.equal(cuStuRec.status, 'graded');
  assert.equal(cuStuRec.score, 50);
  assert.equal(cuTeacherCard.status, 'graded');
  assert.equal(cuTeacherCard.scoreFinal, 50);
});

test('PR-7 (3): host_submission_audit forensics, monotonic on_submit lock, soft-delete guards, post-submit command whitelist, and migrated spec resolution', async (t) => {
  const f = await createPr7Fixture(t);
  const unitB = await f.req(f.teacherCookie, '/api/teacher/import/commit', { markdown: UNIT_B_MD });

  const [asgn] = (
    await f.req(
      f.teacherCookie,
      '/api/teacher/assignments',
      {
        operationId: randomUUID(),
        title: '交卷取证与防撤回作业',
        unitIds: [unitB.unitId],
        studentIds: [f.studentPublicId],
        unitGrouping: 'merged',
        answerRelease: 'on_submit',
        allowPerQuestionFeedback: false,
        allowRedo: false,
      },
      201,
    )
  ).assignments;

  const opened = await f.req(f.studentCookie, `/api/student/assignments/${asgn.id}/attempt`, {});
  const boot = await f.req(f.studentCookie, `/api/kernel/runs/${opened.runId}/bootstrap`);
  const node = boot.spec.nodes[0];
  await f.req(f.studentCookie, `/api/kernel/runs/${opened.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: opened.runId, nodeId: node.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }] });
  const submitRes = await f.req(f.studentCookie, `/api/student/assignments/${asgn.id}/submit`, {
    runId: opened.runId,
  });

  // 3a) host_submission_audit row persisted with exact metadata
  const auditRow = f.db
    .prepare('SELECT * FROM host_submission_audit WHERE namespace_id = ? AND run_id = ?')
    .get(f.namespaceId, opened.runId);
  assert.ok(auditRow, 'submission must persist host_submission_audit row');
  assert.equal(auditRow.student_id, f.studentPrincipalId);
  assert.equal(auditRow.source_type, 'assignment');
  assert.equal(auditRow.submitted_at, submitRes.submittedAt);
  assert.equal(auditRow.answered_count, 1);
  assert.equal(auditRow.required_count, 1);
  assert.equal(auditRow.release_policy, 'on_submit');

  // 3b) Submitted on_submit assignment rejects PATCH changing answerRelease back to after_due (409)
  await f.req(
    f.teacherCookie,
    `/api/teacher/assignments/${asgn.id}`,
    { answerRelease: 'after_due', dueAt: '2026-12-02T00:00:00.000Z' },
    409,
    'PATCH',
  );

  // 3b-2) Submitted after_due assignment allows extending dueAt before expiry (200) but rejects extending dueAt after expiry (409)
  const [afterDueAsgn] = (
    await f.req(
      f.teacherCookie,
      '/api/teacher/assignments',
      {
        operationId: randomUUID(),
        title: '到期防推迟撤回作业',
        unitIds: [unitB.unitId],
        studentIds: [f.studentPublicId],
        unitGrouping: 'merged',
        answerRelease: 'after_due',
        dueAt: '2026-12-01T11:00:00.000Z',
        allowPerQuestionFeedback: false,
        allowRedo: false,
      },
      201,
    )
  ).assignments;
  const adOpen = await f.req(f.studentCookie, `/api/student/assignments/${afterDueAsgn.id}/attempt`, {});
  const adBoot = await f.req(f.studentCookie, `/api/kernel/runs/${adOpen.runId}/bootstrap`);
  await f.req(f.studentCookie, `/api/kernel/runs/${adOpen.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: adOpen.runId, nodeId: adBoot.spec.nodes[0].nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: adBoot.spec.nodes[0].slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }] });
  await f.req(f.studentCookie, `/api/student/assignments/${afterDueAsgn.id}/submit`, { runId: adOpen.runId });
  await f.req(f.teacherCookie, `/api/teacher/assignments/${afterDueAsgn.id}`, { dueAt: '2026-12-01T11:30:00.000Z' }, 200, 'PATCH');
  f.setIso('2026-12-01T11:35:00.000Z');
  await f.req(f.teacherCookie, `/api/teacher/assignments/${afterDueAsgn.id}`, { dueAt: '2026-12-01T13:00:00.000Z' }, 409, 'PATCH');

  // 3c) Post-submit authorizeRun blocks non-verdict writes even from teacher, while permitting teacher manual grading
  await f.req(
    f.teacherCookie,
    `/api/kernel/runs/${opened.runId}/commands`,
    {
      kind: 'record_observation',
      operationId: randomUUID(),
      runId: opened.runId,
      nodeId: node.nodeId,
      observationType: 'hint',
      meta: {},
    },
    409,
    'POST',
    { 'x-portal': 'teacher' },
  );
  const teacherBoot = await f.req(
    f.teacherCookie,
    `/api/kernel/runs/${opened.runId}/bootstrap`,
    undefined,
    200,
    'GET',
    { 'x-portal': 'teacher' },
  );
  const targetVerdict = teacherBoot.initialView.nodes[node.nodeId].feedback.unitVerdicts[0];
  await f.req(
    f.teacherCookie,
    `/api/kernel/runs/${opened.runId}/commands`,
    {
      kind: 'record_verdict',
      operationId: randomUUID(),
      runId: opened.runId,
      action: 'assert',
      lane: 'manual',
      expectedRevision: targetVerdict.latestCasRevision,
      outcome: 'incorrect',
      target: targetVerdict.target,
    },
    200,
    'POST',
    { 'x-portal': 'teacher' },
  );

  // 3d) Migrated assignment whose spec_id is unit_<hash> (no '_blind_') resolves both per_question and after_attempt specs
  const unitSpec = f.db
    .prepare('SELECT spec_id FROM host_library_units WHERE namespace_id = ? AND id = ?')
    .get(f.namespaceId, unitB.unitId).spec_id;
  const [migratedStyle] = (
    await f.req(
      f.teacherCookie,
      '/api/teacher/assignments',
      {
        operationId: randomUUID(),
        title: '迁移风格无后缀作业',
        unitIds: [unitB.unitId],
        studentIds: [f.studentPublicId],
        unitGrouping: 'merged',
        answerRelease: 'on_submit',
        allowPerQuestionFeedback: true,
        allowRedo: true,
      },
      201,
    )
  ).assignments;
  f.db.prepare('DELETE FROM host_assignment_specs WHERE namespace_id = ? AND assignment_id = ?').run(
    f.namespaceId,
    migratedStyle.id,
  );
  f.db.prepare('UPDATE host_assignments SET spec_id = ? WHERE namespace_id = ? AND id = ?').run(
    unitSpec,
    f.namespaceId,
    migratedStyle.id,
  );

  const migBlind = await f.req(
    f.studentCookie,
    `/api/student/assignments/${migratedStyle.id}/attempt`,
    { workflowVersion: 1, feedbackMode: 'after_attempt' },
  );
  assert.equal(
    f.server.handle.app.kernel.engine.getRunAnchor(migBlind.runId).frozenPolicies.feedback.mode,
    'manual_release',
  );
  const migBoot = await f.req(f.studentCookie, `/api/kernel/runs/${migBlind.runId}/bootstrap`);
  await f.req(f.studentCookie, `/api/kernel/runs/${migBlind.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: migBlind.runId, nodeId: migBoot.spec.nodes[0].nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: migBoot.spec.nodes[0].slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }] });
  await f.req(f.studentCookie, `/api/student/assignments/${migratedStyle.id}/submit`, {
    runId: migBlind.runId,
  });

  const migInstant = await f.req(
    f.studentCookie,
    `/api/student/assignments/${migratedStyle.id}/attempt`,
    { redo: true, workflowVersion: 1, feedbackMode: 'per_question' },
  );
  assert.equal(
    f.server.handle.app.kernel.engine.getRunAnchor(migInstant.runId).frozenPolicies.feedback.mode,
    'immediate_full',
  );

  // 3e) Soft-deleted assignment preserves initial deleted_at and rejects PATCH with 404
  f.setIso('2026-12-01T14:00:00.000Z');
  await f.req(f.teacherCookie, `/api/teacher/assignments/${asgn.id}`, undefined, 200, 'DELETE');
  const firstDeletedAt = f.db
    .prepare('SELECT deleted_at FROM host_assignments WHERE namespace_id = ? AND id = ?')
    .get(f.namespaceId, asgn.id).deleted_at;
  assert.equal(firstDeletedAt, '2026-12-01T14:00:00.000Z');

  f.setIso('2026-12-01T15:30:00.000Z');
  await f.req(f.teacherCookie, `/api/teacher/assignments/${asgn.id}`, undefined, 200, 'DELETE');
  const secondDeletedAt = f.db
    .prepare('SELECT deleted_at FROM host_assignments WHERE namespace_id = ? AND id = ?')
    .get(f.namespaceId, asgn.id).deleted_at;
  assert.equal(secondDeletedAt, firstDeletedAt, 'repeat DELETE must preserve original deleted_at');

  await f.req(f.teacherCookie, `/api/teacher/assignments/${asgn.id}`, { title: '已删作业禁止更新' }, 404, 'PATCH');
});

test('PR-7 (4): draft clientMutationId idempotent retry, 409 conflict snapshot forensics, user-cleared draft recovery, and erasure cleanup', async (t) => {
  const f = await createPr7Fixture(t);
  const unitB = await f.req(f.teacherCookie, '/api/teacher/import/commit', { markdown: UNIT_B_MD });
  const [asgn] = (
    await f.req(
      f.teacherCookie,
      '/api/teacher/assignments',
      {
        operationId: randomUUID(),
        title: '草稿幂等与冲突取证测试',
        unitIds: [unitB.unitId],
        studentIds: [f.studentPublicId],
        unitGrouping: 'merged',
      },
      201,
    )
  ).assignments;

  const opened = await f.req(f.studentCookie, `/api/student/assignments/${asgn.id}/attempt`, {});
  const boot = await f.req(f.studentCookie, `/api/kernel/runs/${opened.runId}/bootstrap`);
  const node = boot.spec.nodes[0];
  const slotId = node.slots[0].slotId;
  const draftUrl = `/api/kernel/runs/${opened.runId}/answer-drafts/${node.nodeId}/${slotId}`;

  // 4a) First save + network timeout retry with identical clientMutationId returns 200 idempotently
  const saved1 = await f.req(
    f.studentCookie,
    draftUrl,
    { expectedRevision: 0, value: 'A', clientMutationId: 'cmut-retry-001' },
    200,
    'PUT',
  );
  assert.deepEqual(saved1, { revision: 1, value: 'A' });

  const retried1 = await f.req(
    f.studentCookie,
    draftUrl,
    { expectedRevision: 0, value: 'A', clientMutationId: 'cmut-retry-001' },
    200,
    'PUT',
  );
  assert.deepEqual(retried1, { revision: 1, value: 'A' });
  assert.equal(f.db.prepare('SELECT COUNT(*) AS c FROM host_answer_draft_conflicts WHERE run_id = ?').get(opened.runId).c, 0, 'idempotent clientMutationId retry must not record false conflict rows');

  // 4b) True cross-device stale expectedRevision 409 records forensic conflict snapshot
  const conflictRes = await f.raw(
    f.studentCookie,
    draftUrl,
    { expectedRevision: 0, value: 'B', clientMutationId: 'cmut-other-tab-002' },
    'PUT',
  );
  assert.equal(conflictRes.status, 409);
  const conflicts = f.db
    .prepare('SELECT * FROM host_answer_draft_conflicts WHERE namespace_id = ? AND run_id = ?')
    .all(f.namespaceId, opened.runId);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].student_id, f.studentPrincipalId);
  assert.equal(conflicts[0].stored_revision, 1);
  assert.equal(conflicts[0].stored_value_json, '"A"');
  assert.equal(conflicts[0].stored_client_mutation_id, 'cmut-retry-001');
  assert.equal(conflicts[0].incoming_expected_revision, 0);
  assert.equal(conflicts[0].incoming_value_json, '"B"');
  assert.equal(conflicts[0].incoming_client_mutation_id, 'cmut-other-tab-002');

  // 4c) User actively clears draft (revision > 0 && value === null) and recoverAnswerDraft restores it
  const cleared = await f.req(
    f.studentCookie,
    draftUrl,
    { expectedRevision: 1, value: null, clientMutationId: 'cmut-clear-003' },
    200,
    'PUT',
  );
  assert.deepEqual(cleared, { revision: 2, value: null });

  const recoveryScope = {
    namespaceId: f.namespaceId,
    runId: opened.runId,
    nodeId: node.nodeId,
    slotId: `${slotId}_recovered`,
  };
  recoverAnswerDraft(f.db, recoveryScope, { revision: 2, value: null }, f.nowIso());
  assert.deepEqual(readAnswerDraft(f.db, recoveryScope), { revision: 2, value: null });

  // Submit so host_submission_audit also exists, then run authority erasure and verify all 3 new tables are purged
  await f.req(f.studentCookie, `/api/kernel/runs/${opened.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: opened.runId, nodeId: node.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId, payload: { kind: 'scalar', value: 'B' } }] });
  await f.req(f.studentCookie, `/api/student/assignments/${asgn.id}/submit`, {
    runId: opened.runId,
  });
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS c FROM host_submission_audit WHERE run_id = ?').get(opened.runId).c,
    1,
  );
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS c FROM host_run_origins WHERE run_id = ?').get(opened.runId).c,
    1,
  );

  await f.req(
    f.teacherCookie,
    '/api/v3/authority/erasure',
    { eraseOpId: 'erase_pr7_forensics', scope: { scope: 'run', runId: opened.runId } },
    200,
    'POST',
  );
  for (const table of ['host_answer_draft_conflicts', 'host_submission_audit', 'host_run_origins']) {
    assert.equal(
      f.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE run_id = ?`).get(opened.runId).c,
      0,
      `${table} must be purged on authority erasure`,
    );
  }
});

test('PR-7 (5): clock-skew-safe telemetry duration preserves activeSec and offlineSecTotal when student clientAt is +60s ahead of server recordedAt', async (t) => {
  const f = await createPr7Fixture(t);
  const unitB = await f.req(f.teacherCookie, '/api/teacher/import/commit', { markdown: UNIT_B_MD });
  const [asgn] = (
    await f.req(
      f.teacherCookie,
      '/api/teacher/assignments',
      {
        operationId: randomUUID(),
        title: '时钟偏移遥测测试',
        unitIds: [unitB.unitId],
        studentIds: [f.studentPublicId],
        unitGrouping: 'merged',
      },
      201,
    )
  ).assignments;

  const opened = await f.req(f.studentCookie, `/api/student/assignments/${asgn.id}/attempt`, {});
  const boot = await f.req(f.studentCookie, `/api/kernel/runs/${opened.runId}/bootstrap`);
  const node = boot.spec.nodes[0];

  // Server startedAt=10:00:00Z, advances 25s to recordedAt=10:00:25Z while student's iPad clock is +60s ahead (10:01:00Z..10:01:25Z)
  f.advanceMs(25_000);
  await f.req(f.studentCookie, '/api/kernel/telemetry', {
    events: [
      { runId: opened.runId, nodeId: node.nodeId, eventType: 'question_focus', clientAt: '2026-12-01T10:01:00.000Z', payload: {} },
      { runId: opened.runId, nodeId: node.nodeId, eventType: 'net_offline', clientAt: '2026-12-01T10:01:05.000Z', payload: {} },
      { runId: opened.runId, nodeId: node.nodeId, eventType: 'net_online', clientAt: '2026-12-01T10:01:15.000Z', payload: {} },
      { runId: opened.runId, nodeId: node.nodeId, eventType: 'question_blur', clientAt: '2026-12-01T10:01:25.000Z', payload: {} },
    ],
  });

  await f.req(f.studentCookie, `/api/kernel/runs/${opened.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: opened.runId, nodeId: node.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }] });
  await f.req(f.studentCookie, `/api/student/assignments/${asgn.id}/submit`, {
    runId: opened.runId,
  });

  const detail = await f.req(f.teacherCookie, `/api/teacher/attempts/${opened.attemptId}`);
  assert.equal(detail.activeSec, 25, 'run activeSec must remain 25s instead of dropping to null/0 when client clock is +60s ahead');
  assert.equal(detail.questions[0].activeSec, 25);

  const overview = await f.req(f.teacherCookie, '/api/teacher/analytics/overview?days=all');
  assert.equal(overview.offline.activeSecTotal, 25);
  assert.equal(overview.offline.offlineSecTotal, 10);
});
