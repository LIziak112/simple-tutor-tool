import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import zlib from 'node:zlib';
import test from 'node:test';
import {
  AI_PROMPT_SLOTS,
  learningPackGoalPromptSlotKeyOf,
} from '../../packages/contract/dist/index.js';

const LEARNING_PACK_GOALS = AI_PROMPT_SLOTS.filter((s) => s.group === 'learning-pack').map((s) =>
  s.key.replace(/^learning-pack\./, ''),
);
import { loopback, upload } from './fixtures/pr229-b-loopback.mjs';

function unzipEntries(bytes) {
  const buffer = Buffer.from(bytes);
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65_557); offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  assert.notEqual(eocd, -1, 'ZIP end-of-central-directory record must exist');
  const count = buffer.readUInt16LE(eocd + 10);
  let centralOffset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(centralOffset), 0x02014b50);
    const method = buffer.readUInt16LE(centralOffset + 10);
    const compressedSize = buffer.readUInt32LE(centralOffset + 20);
    const nameLength = buffer.readUInt16LE(centralOffset + 28);
    const extraLength = buffer.readUInt16LE(centralOffset + 30);
    const commentLength = buffer.readUInt16LE(centralOffset + 32);
    const localOffset = buffer.readUInt32LE(centralOffset + 42);
    const name = buffer.subarray(centralOffset + 46, centralOffset + 46 + nameLength).toString('utf8');
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);
    entries.set(name, method === 0 ? Buffer.from(compressed) : zlib.inflateRawSync(compressed));
    centralOffset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

const CHOICE_UNIT_MD = `---
kind: practice
unit: P1T3普通单元
---

::::question{id=q_plain_1 type=choice difficulty=1}
$2 + 3 = ?$
- [x] 5
- [ ] 6
::::

::::question{id=q_plain_2 type=choice difficulty=1}
$4 + 4 = ?$
- [x] 8
- [ ] 9
::::
`;

const RECOMMENDED_PER_Q_UNIT_MD = `---
kind: practice
unit: P1T3推荐逐题单元
practice:
  feedback: per_question
---

::::question{id=q_rec_1 type=choice difficulty=1}
$3 + 3 = ?$
- [x] 6
- [ ] 7
::::

::::question{id=q_rec_2 type=choice difficulty=1}
$5 + 5 = ?$
- [x] 10
- [ ] 11
::::
`;

const LESSON_MD = `---
kind: lesson
unit: P1T3互动讲练
---

# P1T3互动讲练

## 第1节 探索

先观察规律再练一题。

::::question{id=q_les_1 type=choice difficulty=1}
$1 + 2 = ?$
- [x] 3
- [ ] 4
:::hint
从 1 往后数两个数。
:::
::::
`;

test('P1-Track 3 A1 + Part B: all 5 learning-pack goal prompt overrides take effect in preview & ZIP and retired student AI routes return 404', async (t) => {
  const app = await loopback(t);
  const { admin } = app;
  const otherTeacher = await app.teacher('other_ns_teacher');
  const student = await app.student(admin);

  // Retired student AI preference endpoints must return 404
  for (const [method, route, body] of [
    ['GET', '/api/student/ai/prompts', undefined],
    ['PUT', '/api/student/ai/prompts', { updates: [] }],
    ['GET', '/api/student/ai/quick-buttons', undefined],
    ['PUT', '/api/student/ai/quick-buttons', { buttons: [] }],
  ]) {
    const res = await student.raw(route, method, body);
    assert.equal(res.status, 404, `${method} ${route} should be retired (404)`);
  }

  // Seed one submitted assignment attempt for admin and one for otherTeacher
  const { unitId } = await upload(admin, CHOICE_UNIT_MD);
  const { assignments: [asgn] } = await admin.data('/api/teacher/assignments', 'POST', {
    unitIds: [unitId],
    studentIds: [student.id],
  });
  const opened = await student.data(`/api/student/assignments/${asgn.id}/attempt`, 'POST', {});
  const boot = await student.data(`/api/kernel/runs/${opened.runId}/bootstrap`);
  for (const node of boot.spec.nodes) {
    await student.data(`/api/kernel/runs/${opened.runId}/commands`, 'POST', {
      kind: 'submit_delivery',
      operationId: randomUUID(),
      runId: opened.runId,
      nodeId: node.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
    });
  }
  await student.data(`/api/student/assignments/${asgn.id}/submit`, 'POST', { runId: opened.runId });

  const otherStudent = await app.student(otherTeacher);
  const { unitId: otherUnitId } = await upload(otherTeacher, CHOICE_UNIT_MD);
  const { assignments: [otherAsgn] } = await otherTeacher.data('/api/teacher/assignments', 'POST', {
    unitIds: [otherUnitId],
    studentIds: [otherStudent.id],
  });
  const otherOpen = await otherStudent.data(`/api/student/assignments/${otherAsgn.id}/attempt`, 'POST', {});
  const otherBoot = await otherStudent.data(`/api/kernel/runs/${otherOpen.runId}/bootstrap`);
  for (const node of otherBoot.spec.nodes) {
    await otherStudent.data(`/api/kernel/runs/${otherOpen.runId}/commands`, 'POST', {
      kind: 'submit_delivery',
      operationId: randomUUID(),
      runId: otherOpen.runId,
      nodeId: node.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
    });
  }
  await otherStudent.data(`/api/student/assignments/${otherAsgn.id}/submit`, 'POST', { runId: otherOpen.runId });

  // Customize all 5 learning-pack goal slots for admin
  const updates = LEARNING_PACK_GOALS.map((goal) => ({
    key: learningPackGoalPromptSlotKeyOf(goal),
    body: `### 自定义目标指令（${goal}）\n请严格按【MARKER_${goal.toUpperCase()}】输出结构化诊断列表。`,
  }));
  const savedPrompts = await admin.data('/api/teacher/ai/prompts', 'PUT', { updates });
  for (const goal of LEARNING_PACK_GOALS) {
    const slotKey = learningPackGoalPromptSlotKeyOf(goal);
    assert.equal(savedPrompts.slots.find((s) => s.key === slotKey)?.isCustom, true);
  }

  for (const goal of LEARNING_PACK_GOALS) {
    const exportReq = {
      ...(goal === 'per-question-review' ? { packVersion: 2 } : {}),
      scope: { studentIds: [student.id], assignmentId: asgn.id, days: 30 },
      modules: { summaries: true, responses: true },
      goal,
      customPrompt: `一次性补充要求：EXTRA_${goal}`,
    };
    const preview = await admin.data('/api/teacher/export/learning-pack/preview', 'POST', exportReq);
    const zipRes = await admin.raw('/api/teacher/export/learning-pack', 'POST', exportReq);
    assert.equal(zipRes.status, 200);
    const zip = unzipEntries(await zipRes.arrayBuffer());
    const promptBuf = zip.get('prompt.md');
    assert.ok(promptBuf, 'prompt.md must exist in exported ZIP');
    const promptMd = promptBuf.toString('utf8');
    assert.match(promptMd, new RegExp(`MARKER_${goal.toUpperCase()}`));
    assert.match(promptMd, new RegExp(`一次性补充要求：EXTRA_${goal}`));
    const previewPromptEntry = preview.files.find((f) => f.path === 'prompt.md');
    assert.equal(previewPromptEntry?.estimatedBytes, promptBuf.byteLength);
  }

  // Namespace isolation: otherTeacher still gets default prompt without admin's custom marker
  const otherZipRes = await otherTeacher.raw('/api/teacher/export/learning-pack', 'POST', {
    scope: { studentIds: [otherStudent.id], assignmentId: otherAsgn.id, days: 30 },
    modules: { summaries: true, responses: true },
    goal: 'diagnose-weakness',
  });
  assert.equal(otherZipRes.status, 200);
  const otherPrompt = unzipEntries(await otherZipRes.arrayBuffer()).get('prompt.md').toString('utf8');
  assert.equal(otherPrompt.includes('MARKER_DIAGNOSE-WEAKNESS'), false);

  // Reset slot to null -> reverts to built-in default body
  await admin.data('/api/teacher/ai/prompts', 'PUT', {
    updates: [{ key: learningPackGoalPromptSlotKeyOf('diagnose-weakness'), body: null }],
  });
  const resetZipRes = await admin.raw('/api/teacher/export/learning-pack', 'POST', {
    scope: { studentIds: [student.id], assignmentId: asgn.id, days: 30 },
    modules: { summaries: true, responses: true },
    goal: 'diagnose-weakness',
  });
  const resetPrompt = unzipEntries(await resetZipRes.arrayBuffer()).get('prompt.md').toString('utf8');
  assert.equal(resetPrompt.includes('MARKER_DIAGNOSE-WEAKNESS'), false);
});

test('P1-Track 3 A2: course unit & wrong-practice honor student_choice, unit recommendation, and after_attempt clamping while keeping lesson per_question invariant', async (t) => {
  const app = await loopback(t);
  const { admin } = app;
  const student = await app.student(admin);

  const { unitId: plainUnitId } = await upload(admin, CHOICE_UNIT_MD);
  const { unitId: recUnitId } = await upload(admin, RECOMMENDED_PER_Q_UNIT_MD);
  await upload(admin, LESSON_MD);
  const { lectures: [lessonRow] } = await admin.data('/api/teacher/library/lectures');
  assert.ok(lessonRow?.id, 'lesson import should create library lecture');
  const lessonLectureId = lessonRow.id;

  const course = await admin.data('/api/teacher/courses', 'POST', { name: '策略联动课' });
  await admin.data(`/api/teacher/courses/${course.id}/members`, 'POST', { studentIds: [student.id] });
  await admin.data(`/api/teacher/courses/${course.id}/items`, 'POST', {
    items: [
      { kind: 'unit', refId: plainUnitId },
      { kind: 'unit', refId: recUnitId },
      { kind: 'lecture', refId: lessonLectureId },
    ],
    visible: true,
  });

  // 1) Default / student_choice: unit with frontmatter practice.feedback=per_question defaults to per_question on {}
  const recAttempt = await student.data(
    `/api/student/courses/${course.id}/units/${recUnitId}/attempt`,
    'POST',
    {},
  );
  assert.equal(recAttempt.feedbackMode, 'per_question');
  assert.equal(recAttempt.allowPerQuestionFeedback, true);

  // Submitting Q1 immediately reveals verdict before whole-unit submit
  const recBoot = await student.data(`/api/kernel/runs/${recAttempt.runId}/bootstrap`);
  const recNode0 = recBoot.spec.nodes[0];
  await student.data(`/api/kernel/runs/${recAttempt.runId}/commands`, 'POST', {
    kind: 'submit_delivery',
    operationId: randomUUID(),
    runId: recAttempt.runId,
    nodeId: recNode0.nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: recNode0.slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }],
  });
  const recMidView = await student.data(`/api/kernel/runs/${recAttempt.runId}/view`);
  assert.equal(recMidView.nodes[recNode0.nodeId].feedback?.verdictFields?.outcome, 'incorrect');

  // 2) Plain unit under student_choice: student requests per_question -> gets per_question; redo with after_attempt -> gets after_attempt (no spec cache collision)
  const plainAttempt1 = await student.data(
    `/api/student/courses/${course.id}/units/${plainUnitId}/attempt`,
    'POST',
    { workflowVersion: 1, feedbackMode: 'per_question' },
  );
  assert.equal(plainAttempt1.feedbackMode, 'per_question');
  assert.equal(plainAttempt1.allowPerQuestionFeedback, true);
  const plainBoot1 = await student.data(`/api/kernel/runs/${plainAttempt1.runId}/bootstrap`);
  for (const node of plainBoot1.spec.nodes) {
    await student.data(`/api/kernel/runs/${plainAttempt1.runId}/commands`, 'POST', {
      kind: 'submit_delivery',
      operationId: randomUUID(),
      runId: plainAttempt1.runId,
      nodeId: node.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }],
    });
  }
  await student.data(`/api/student/courses/${course.id}/units/${plainUnitId}/submit`, 'POST', {
    runId: plainAttempt1.runId,
  });

  // 3) Teacher tightens practiceFeedbackPolicy to 'after_attempt':
  //    - Student sending stale { workflowVersion: 1, feedbackMode: 'per_question' } on course redo is clamped to 'after_attempt' (NOT 409!)
  //    - Wrong-practice start with { workflowVersion: 1, feedbackMode: 'per_question' } is clamped to 'after_attempt' and allowPerQuestionFeedback=false
  //    - Interactive lesson (`kind: lesson`) remains 'per_question' and allowPerQuestionFeedback=true!
  await admin.data('/api/teacher/settings/practice-feedback', 'PUT', {
    practiceFeedbackPolicy: 'after_attempt',
  });

  const plainAttempt2 = await student.data(
    `/api/student/courses/${course.id}/units/${plainUnitId}/redo`,
    'POST',
    { runId: plainAttempt1.runId, workflowVersion: 1, feedbackMode: 'per_question' },
  );
  assert.equal(plainAttempt2.feedbackMode, 'after_attempt');
  assert.equal(plainAttempt2.allowPerQuestionFeedback, false);

  const plainBoot2 = await student.data(`/api/kernel/runs/${plainAttempt2.runId}/bootstrap`);
  const plainNode0 = plainBoot2.spec.nodes[0];
  await student.data(`/api/kernel/runs/${plainAttempt2.runId}/commands`, 'POST', {
    kind: 'submit_delivery',
    operationId: randomUUID(),
    runId: plainAttempt2.runId,
    nodeId: plainNode0.nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: plainNode0.slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }],
  });
  const plainBlindMidView = await student.data(`/api/kernel/runs/${plainAttempt2.runId}/view`);
  assert.equal(plainBlindMidView.nodes[plainNode0.nodeId].feedback, undefined);

  const { questions: wrongQuestions } = await student.data('/api/student/wrong-questions');
  assert.ok(wrongQuestions.length > 0);
  const wpStart = await student.data('/api/student/wrong-practice', 'POST', {
    questionIds: [wrongQuestions[0].questionId],
    operationId: randomUUID(),
    workflowVersion: 1,
    feedbackMode: 'per_question',
  });
  assert.equal(wpStart.feedbackMode, 'after_attempt');
  const wpDetail = await student.data(`/api/student/wrong-practice/${wpStart.runId}`);
  assert.equal(wpDetail.allowPerQuestionFeedback, false);

  const lessonAttempt = await student.data(
    `/api/student/lectures/${lessonLectureId}/lesson/attempt?courseId=${course.id}`,
    'POST',
    {},
  );
  assert.equal(lessonAttempt.feedbackMode, 'per_question');
  assert.equal(lessonAttempt.allowPerQuestionFeedback, true);
});

test('P1-Track 3 A3: teacher, personal, and student login enforce 5-strike 10-minute SQLite lockout with Clock-driven unlock and orthogonal scope isolation', async (t) => {
  const app = await loopback(t);
  const { admin } = app;
  const publicApi = app.session('public');

  await admin.data('/api/admin/settings', 'PATCH', {
    allowRegistration: true,
    personalInviteCode: 'P1T3-INVITE',
  });

  const teacherPw = 'CorrectTeacherPw#1';
  const regTeacher = await publicApi.raw('/api/public/teacher/register', 'POST', {
    loginName: 'lock_teacher',
    password: teacherPw,
  });
  assert.equal(regTeacher.status, 201);

  const otherTeacherPw = 'OtherTeacherPw#1';
  const regOtherTeacher = await publicApi.raw('/api/public/teacher/register', 'POST', {
    loginName: 'other_teacher',
    password: otherTeacherPw,
  });
  assert.equal(regOtherTeacher.status, 201);
  const otherTeacherCookie = regOtherTeacher.headers.getSetCookie().map((p) => p.split(';')[0]).join('; ');
  const otherTeacher = app.session('teacher', otherTeacherCookie);

  const personalLearner = await app.personal('lock_personal', 'P1T3-INVITE');

  const studentPw = 'CorrectStudentPw#1';
  await admin.data('/api/teacher/students', 'POST', {
    displayName: '锁测试生甲',
    loginName: 'lock_student',
    password: studentPw,
  });
  // Create a second student with the same loginName in otherTeacher's class to verify 409 TEACHER_LOGIN_REQUIRED does not count as failure
  await otherTeacher.data('/api/teacher/students', 'POST', {
    displayName: '同名测试生',
    loginName: 'lock_student',
    password: 'SecondClassStudentPw#1',
  });

  // Non-credential errors (400 validation, 403 account kind mismatch, 409 teacher login required) must NOT increment failure counter
  for (let i = 0; i < 6; i += 1) {
    const r400 = await publicApi.raw('/api/public/teacher/login', 'POST', { loginName: '', password: '' });
    assert.equal(r400.status, 400);
    const r403 = await publicApi.raw('/api/public/personal/login', 'POST', {
      loginName: 'lock_teacher',
      password: teacherPw,
    });
    assert.equal(r403.status, 403);
    const r409 = await publicApi.raw('/api/public/student/login', 'POST', {
      loginName: 'lock_student',
      password: 'wrong-password',
    });
    assert.equal(r409.status, 409);
  }

  // Verify 4 failures followed by 1 valid login resets counter, then 5 consecutive failures lock for 10m across all 3 portals
  const portals = [
    {
      name: 'teacher',
      url: '/api/public/teacher/login',
      validBody: { loginName: 'lock_teacher', password: teacherPw },
      wrongBody: { loginName: 'lock_teacher', password: 'WrongPassword#999' },
    },
    {
      name: 'personal',
      url: '/api/public/personal/login',
      validBody: { loginName: 'lock_personal', password: personalLearner.password },
      wrongBody: { loginName: 'lock_personal', password: 'WrongPassword#999' },
    },
    {
      name: 'student',
      url: '/api/public/student/login',
      validBody: { teacherLoginName: 'b_setup_teacher', loginName: 'lock_student', password: studentPw },
      wrongBody: { teacherLoginName: 'b_setup_teacher', loginName: 'lock_student', password: 'WrongPassword#999' },
    },
  ];

  for (const p of portals) {
    // 4 wrong attempts -> 401
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await publicApi.raw(p.url, 'POST', p.wrongBody);
      assert.equal(res.status, 401, `${p.name} attempt ${attempt} should be 401`);
    }
    // 5th attempt with valid password -> 200 & clears counter!
    const okRes = await publicApi.raw(p.url, 'POST', p.validBody);
    assert.equal(okRes.status, 200, `${p.name} valid login after 4 failures should succeed`);

    // Counter was reset: 4 wrong attempts again still return 401, and 5th wrong attempt triggers 429 LOCKED!
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await publicApi.raw(p.url, 'POST', p.wrongBody);
      assert.equal(res.status, 401, `${p.name} post-reset wrong attempt ${attempt} should be 401`);
    }
    const fifth = await publicApi.raw(p.url, 'POST', p.wrongBody);
    assert.equal(fifth.status, 429, `${p.name} 5th consecutive wrong attempt must lock with 429`);
    assert.equal(fifth.headers.get('retry-after'), '600');
    const fifthBody = await fifth.json();
    assert.equal(fifthBody.error, 'LOCKED');
    assert.match(fifthBody.message, /10 分钟/);

    // Even the VALID password must be rejected with 429 while locked!
    const blockedValid = await publicApi.raw(p.url, 'POST', p.validBody);
    assert.equal(blockedValid.status, 429, `${p.name} valid password must still be blocked while locked`);
    assert.equal((await blockedValid.json()).error, 'LOCKED');
  }

  // Orthogonal isolation: another teacher on the same client IP ('local') is NOT locked
  const unaffected = await publicApi.raw('/api/public/teacher/login', 'POST', {
    loginName: 'other_teacher',
    password: otherTeacherPw,
  });
  assert.equal(unaffected.status, 200);

  // Advance virtual clock by 5 minutes (300s) and restart server -> SQLite lockout persists!
  app.tick(300);
  await app.restart();
  for (const p of portals) {
    const stillLocked = await publicApi.raw(p.url, 'POST', p.validBody);
    assert.equal(stillLocked.status, 429, `${p.name} lock must survive server restart at +5m`);
    assert.equal(stillLocked.headers.get('retry-after'), '300');
  }

  // Advance virtual clock past 10 minutes (+301s, total 601s) -> all 3 portals unlock automatically!
  app.tick(301);
  for (const p of portals) {
    const unlocked = await publicApi.raw(p.url, 'POST', p.validBody);
    assert.equal(unlocked.status, 200, `${p.name} should unlock after 10 minutes`);
  }
});
