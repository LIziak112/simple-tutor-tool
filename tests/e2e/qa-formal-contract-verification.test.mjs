/**
 * Formal Contract Verification Suite for OWNCLASS_BROWSER_QA_2026-11-25.md Remediations.
 *
 * Mechanically verifies every fixed endpoint against the canonical `@tutor/contract`
 * Zod schemas (`apiResponseSchema`, `apiErrSchema`, `aiPromptSettingsDataSchema`,
 * `analyticsOverviewDataSchema`, `analyticsStudentDataSchema`, `analyticsQuestionsDataSchema`,
 * `questionReviewDataSchema`, `courseListDataSchema`, `courseDetailDataSchema`,
 * `courseProgressDataSchema`, `libraryUnitListSchema`, `studentSummarySchema`,
 * `teacherAssignmentListDataSchema`, `inkProfileSchema`, `deviceListDataSchema`,
 * `teacherApiTokenDataSchema`, `adminOverviewDataSchema`, `adminTeacherListDataSchema`,
 * `sharedFileListSchema`, `learningPackPreviewDataSchema`, `studentQuickButtonsDataSchema`,
 * `memoSchema`, `studentNotebookDataSchema`, `personalSessionCheckOkSchema`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  apiErrSchema,
  aiConnectionCreateDataSchema,
  aiPromptSettingsDataSchema,
  aiTaskListDataSchema,
  adminOverviewDataSchema,
  adminTeacherListDataSchema,
  analyticsOverviewDataSchema,
  analyticsStudentDataSchema,
  analyticsQuestionsDataSchema,
  courseListDataSchema,
  courseDetailDataSchema,
  courseProgressDataSchema,
  deviceListDataSchema,
  inkProfileSchema,
  inkProfileListSchema,
  learningPackPreviewDataSchema,
  libraryUnitListSchema,
  memoSchema,
  personalSessionCheckOkSchema,
  questionReviewDataSchema,
  sharedFileListSchema,
  studentNotebookDataSchema,
  studentQuickButtonsDataSchema,
  studentSummarySchema,
  teacherApiTokenDataSchema,
  teacherAssignmentListDataSchema,
} from '../../packages/contract/dist/index.js';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { paginateStudentAiTasks } from '../../apps/server/dist/student-ai-task-routes.js';

const PAGE_ATTEMPT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ATTEMPT_ID = '22222222-2222-4222-8222-222222222222';

function aiTaskFixture(sequence, overrides = {}) {
  const idSuffix = String(sequence).padStart(12, '0');
  const createdAt = `2026-11-25T10:00:0${sequence}.000Z`;
  return {
    id: `aaaaaaaa-aaaa-4aaa-8aaa-${idSuffix}`,
    attemptId: PAGE_ATTEMPT_ID,
    questionId: `question-${sequence}`,
    questionRevisionId: `bbbbbbbb-bbbb-4bbb-8bbb-${idSuffix}`,
    channel: 'inapp',
    status: 'created',
    modeAtSend: 'guided_only',
    question: `第 ${sequence} 个问题`,
    beforeSubmit: true,
    contextVersion: `context-${sequence}`,
    snapshotAt: createdAt,
    hasReply: false,
    replyDeliveredAt: null,
    errorText: null,
    retryCount: 0,
    archivedAt: null,
    allowedActions: ['dispatch', 'share', 'cancel'],
    materials: [],
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

test('AI task pagination returns stable complete pages and preserves filters', () => {
  const tasks = [1, 2, 3, 4, 5].map((sequence) => aiTaskFixture(sequence));
  const first = aiTaskListDataSchema.parse(
    paginateStudentAiTasks(tasks, { limit: 2 }),
  );
  assert.equal(first.tasks.length, 2);
  assert.ok(first.nextCursor);
  const second = aiTaskListDataSchema.parse(
    paginateStudentAiTasks(tasks, { limit: 2, cursor: first.nextCursor }),
  );
  assert.equal(second.tasks.length, 2);
  assert.ok(second.nextCursor);
  const third = aiTaskListDataSchema.parse(
    paginateStudentAiTasks(tasks, { limit: 2, cursor: second.nextCursor }),
  );
  assert.equal(third.tasks.length, 1);
  assert.equal(third.nextCursor, null);
  const pagedIds = [...first.tasks, ...second.tasks, ...third.tasks].map((task) => task.id);
  assert.deepEqual(pagedIds, [...new Set(pagedIds)]);
  assert.deepEqual(pagedIds, [...tasks].sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)
  ).map((task) => task.id));

  const filteredTasks = [
    ...tasks,
    aiTaskFixture(6, { attemptId: OTHER_ATTEMPT_ID }),
    aiTaskFixture(7, { status: 'failed' }),
  ];
  const filtered = aiTaskListDataSchema.parse(
    paginateStudentAiTasks(filteredTasks, {
      attemptId: PAGE_ATTEMPT_ID,
      status: 'failed',
      limit: 10,
    }),
  );
  assert.deepEqual(filtered.tasks.map((task) => task.id), [aiTaskFixture(7).id]);
  assert.equal(filtered.nextCursor, null);
});

function cookiePair(res) {
  const raw = res.headers.get('set-cookie');
  assert.ok(raw, 'Expected Set-Cookie header');
  return raw.split(';')[0];
}

test('Formal Contract Verification: all QA-reported endpoints conform strictly to @tutor/contract Zod schemas', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-qa-formal-'));
  let nowMs = Date.parse('2026-11-25T10:00:00.000Z');
  const clock = { nowIso: () => new Date(nowMs).toISOString(), nowMs: () => nowMs };

  const server = createOwnClassV3Server({
    dbPath: path.join(tmpDir, 'formal.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir: path.join(tmpDir, 'backups'),
    clock,
    adminPrincipalIds: [],
  });

  try {
    const app = server.app;

    // 0. Static checks: samples/ exists for /dev/render & SetupPage.tsx guards against post-setup redirect race
    assert.ok(fs.existsSync(path.resolve('samples/lint/09-unknown-directive.md')), 'samples/lint/09-unknown-directive.md must exist');
    const setupPageSrc = fs.readFileSync(path.resolve('apps/web/src/pages/teacher/SetupPage.tsx'), 'utf8');
    assert.ok(setupPageSrc.includes('!setupMutation.isSuccess'), 'SetupPage must guard Navigate with !setupMutation.isSuccess');

    // 1. Error Envelope formal check (apiErrSchema: { ok: false, error: string, message: string })
    const unauthMe = await app.request('http://localhost/api/teacher/me');
    assert.equal(unauthMe.status, 401);
    apiErrSchema.parse(await unauthMe.json());

    const unauthStu = await app.request('http://localhost/api/student/me');
    assert.equal(unauthStu.status, 401);
    apiErrSchema.parse(await unauthStu.json());

    // 2. Teacher Setup & Auth
    const setupRes = await app.request('http://localhost/api/public/teacher/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'qa_admin', password: 'QaPassword123!' }),
    });
    assert.equal(setupRes.status, 201);
    const tCookie = cookiePair(setupRes);
    const tHdr = { 'Content-Type': 'application/json', Cookie: tCookie };

    const badLogin = await app.request('http://localhost/api/public/teacher/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'qa_admin', password: 'WrongPassword!' }),
    });
    assert.equal(badLogin.status, 401);
    const badLoginJson = apiErrSchema.parse(await badLogin.json());
    assert.equal(badLoginJson.error, 'INVALID_CREDENTIALS');

    // 3. Teacher Settings, Prompts (slots!), Devices, Ink Profiles CRUD, API Token (token: null before gen)
    const promptsJson = await (await app.request('http://localhost/api/teacher/ai/prompts', { headers: { Cookie: tCookie } })).json();
    aiPromptSettingsDataSchema.parse(promptsJson.data);
    assert.ok(promptsJson.data.slots.length >= 6);

    const devicesJson = await (await app.request('http://localhost/api/teacher/devices', { headers: { Cookie: tCookie } })).json();
    deviceListDataSchema.parse(devicesJson.data);

    const tokBefore = await (await app.request('http://localhost/api/teacher/api-token', { headers: { Cookie: tCookie } })).json();
    teacherApiTokenDataSchema.parse(tokBefore.data);
    assert.equal(tokBefore.data.token, null);

    const tokGen = await (await app.request('http://localhost/api/teacher/api-token', { method: 'POST', headers: tHdr, body: '{}' })).json();
    assert.ok(typeof tokGen.data.token === 'string' && tokGen.data.token.startsWith('octok_'));
    const tokAfter = await (await app.request('http://localhost/api/teacher/api-token', { headers: { Cookie: tCookie } })).json();
    teacherApiTokenDataSchema.parse(tokAfter.data);
    assert.equal(tokAfter.data.token, tokGen.data.token);

    const inkCreate = await app.request('http://localhost/api/teacher/ink-profiles', {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({
        name: '钢笔测试',
        config: { renderer: 'atrament', smoothing: 0.4, thinning: 0.35, streamline: 0.2, sizeScale: 1, simulatePressure: false, prediction: false, inputMode: 'pen', color: 'black', size: 'medium' },
      }),
    });
    assert.equal(inkCreate.status, 201);
    const inkProfile = inkProfileSchema.parse((await inkCreate.json()).data);
    const inkList = await (await app.request('http://localhost/api/teacher/ink-profiles', { headers: { Cookie: tCookie } })).json();
    inkProfileListSchema.parse(inkList.data);
    assert.equal(inkList.data.profiles.length, 1);
    const inkDel = await app.request(`http://localhost/api/teacher/ink-profiles/${inkProfile.id}`, { method: 'DELETE', headers: { Cookie: tCookie } });
    assert.equal(inkDel.status, 200);

    // 4. Library Units (knowledge[], typeDistribution{})
    const md = `---
kind: practice
unit: u_1234
title: 全量能力实测
---

::::question{id=q_choice type=choice difficulty=1}
$1 + 1 = ?$
- [x] 2
- [ ] 3
::::

::::question{id=q_solve type=solve difficulty=2}
请证明三角形内角和为 180 度。
::::
`;
    const commitRes = await app.request('http://localhost/api/teacher/import/commit', {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ markdown: md, filename: 'qa.md' }),
    });
    assert.equal(commitRes.status, 200);
    const committed = (await commitRes.json()).data;

    const unitsJson = await (await app.request('http://localhost/api/teacher/library/units', { headers: { Cookie: tCookie } })).json();
    libraryUnitListSchema.parse(unitsJson.data);
    assert.ok(Array.isArray(unitsJson.data.units[0].knowledge));
    assert.equal(typeof unitsJson.data.units[0].typeDistribution, 'object');

    // 5. Courses: POST with `title`, PATCH rename/archive, GET list (`memberIds`), POST catalog, POST batch items, GET progress
    const cCreate = await app.request('http://localhost/api/teacher/courses', {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ title: '初二数学', description: '春季班' }),
    });
    assert.equal(cCreate.status, 201);
    const courseId = (await cCreate.json()).data.id;

    const cPatch = await app.request(`http://localhost/api/teacher/courses/${courseId}`, {
      method: 'PATCH',
      headers: tHdr,
      body: JSON.stringify({ title: '初二数学（进阶）', archived: true }),
    });
    assert.equal(cPatch.status, 200);
    assert.equal((await cPatch.json()).data.archived, true);

    await app.request(`http://localhost/api/teacher/courses/${courseId}`, {
      method: 'PATCH',
      headers: tHdr,
      body: JSON.stringify({ archived: false }),
    });

    const cList = await (await app.request('http://localhost/api/teacher/courses', { headers: { Cookie: tCookie } })).json();
    courseListDataSchema.parse(cList.data);
    assert.ok(Array.isArray(cList.data.courses[0].memberIds));

    const catFolder = await app.request(`http://localhost/api/teacher/courses/${courseId}/catalog`, {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ action: 'createFolder', title: '第一章', parentId: null }),
    });
    assert.equal(catFolder.status, 201);
    const folderId = (await catFolder.json()).data.id;

    const batchItems = await app.request(`http://localhost/api/teacher/courses/${courseId}/items`, {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ items: [{ kind: 'unit', refId: committed.unitId }], parentId: folderId, visible: true }),
    });
    assert.equal(batchItems.status, 201);
    assert.equal((await batchItems.json()).data.added.length, 1);

    const cDetail = await (await app.request(`http://localhost/api/teacher/courses/${courseId}`, { headers: { Cookie: tCookie } })).json();
    courseDetailDataSchema.parse(cDetail.data);
    assert.ok(cDetail.data.items.some((it) => it.kind === 'unit'));

    const cProg = await (await app.request(`http://localhost/api/teacher/courses/${courseId}/progress`, { headers: { Cookie: tCookie } })).json();
    courseProgressDataSchema.parse(cProg.data);

    // 6. Students: create with password + note + loginName, GET (`linkToken`, `hasPassword`, `note`), PATCH, bodyless reset-password
    const sCreate = await app.request('http://localhost/api/teacher/students', {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ displayName: '张小明', loginName: 'xm_qa', password: 'InitPass123!', note: '几何待加强' }),
    });
    assert.equal(sCreate.status, 201);
    const sCreatedData = (await sCreate.json()).data;
    const stuId = sCreatedData.student.id;
    const stuLink = sCreatedData.linkToken;

    const sList = await (await app.request('http://localhost/api/teacher/students', { headers: { Cookie: tCookie } })).json();
    assert.equal(sList.data.students.length, 1);
    const stuSummary = studentSummarySchema.parse(sList.data.students[0]);
    assert.equal(stuSummary.loginName, 'xm_qa');
    assert.equal(stuSummary.hasPassword, true);
    assert.equal(stuSummary.note, '几何待加强');
    assert.equal(stuSummary.linkToken, stuLink);

    const sPatch = await app.request(`http://localhost/api/teacher/students/${stuId}`, {
      method: 'PATCH',
      headers: tHdr,
      body: JSON.stringify({ linkEnabled: false, archived: true }),
    });
    assert.equal(sPatch.status, 200);
    assert.equal((await sPatch.json()).data.archived, true);
    await app.request(`http://localhost/api/teacher/students/${stuId}`, {
      method: 'PATCH',
      headers: tHdr,
      body: JSON.stringify({ linkEnabled: true, archived: false }),
    });

    // Bodyless reset-password (no Content-Type header!) must return 200, not 415
    const bodylessReset = await app.request(`http://localhost/api/teacher/students/${stuId}/reset-password`, {
      method: 'POST',
      headers: { Cookie: tCookie },
    });
    assert.equal(bodylessReset.status, 200);

    // Enroll student into course & create assignment
    await app.request(`http://localhost/api/teacher/courses/${courseId}/members`, {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ studentIds: [stuId] }),
    });
    const asgnRes = await app.request('http://localhost/api/teacher/assignments', {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ title: '阶段测验', courseId, unitIds: [committed.unitId], studentIds: [stuId] }),
    });
    assert.equal(asgnRes.status, 201);
    const asgnList = await (await app.request('http://localhost/api/teacher/assignments', { headers: { Cookie: tCookie } })).json();
    teacherAssignmentListDataSchema.parse(asgnList.data);

    // 7. Student Login + Start 2 Runs at different timestamps for sort/filter verification
    const sLogin = await app.request(`http://localhost/api/public/s/${encodeURIComponent(stuLink)}`);
    assert.equal(sLogin.status, 200);
    const sCookie = cookiePair(sLogin);
    const sHdr = { 'Content-Type': 'application/json', Cookie: sCookie };

    // Run 1 (submitted + graded wrong on q_1, pending on q_2)
    const run1Res = await app.request('http://localhost/api/kernel/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sCookie, 'x-portal': 'student' },
      body: JSON.stringify({ operationId: 'op_qa_r1', spec: { kind: 'registered', specId: committed.specId, specVersion: committed.specVersion } }),
    });
    const run1Id = (await run1Res.json()).value.run.runId;
    const d1 = await app.request(`http://localhost/api/kernel/runs/${run1Id}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sCookie, 'x-portal': 'student' },
      body: JSON.stringify({ kind: 'submit_delivery', runId: run1Id, operationId: 'op_qa_d1', nodeId: 'q_choice', attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }] }),
    });
    assert.equal(d1.status, 200);
    const d2 = await app.request(`http://localhost/api/kernel/runs/${run1Id}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sCookie, 'x-portal': 'student' },
      body: JSON.stringify({ kind: 'submit_delivery', runId: run1Id, operationId: 'op_qa_d2', nodeId: 'q_solve', attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '我的解答' } }] }),
    });
    assert.equal(d2.status, 200);

    // Run 2 (draft, 1 hour later)
    nowMs += 3600_000;
    const run2Res = await app.request('http://localhost/api/kernel/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sCookie, 'x-portal': 'student' },
      body: JSON.stringify({ operationId: 'op_qa_r2', spec: { kind: 'registered', specId: committed.specId, specVersion: committed.specVersion } }),
    });
    const run2Id = (await run2Res.json()).value.run.runId;

    // 8. Teacher Student Detail Analytics, Question Review, Reports (User #2!), Overview, Questions, Preview, Attempts, CSV
    const stuAnalytics = await (await app.request(`http://localhost/api/teacher/analytics/student/${stuId}`, { headers: { Cookie: tCookie } })).json();
    analyticsStudentDataSchema.parse(stuAnalytics.data);
    assert.equal(stuAnalytics.data.studentName, '张小明');

    const stuReview = await (await app.request(`http://localhost/api/teacher/students/${stuId}/question-review`, { headers: { Cookie: tCookie } })).json();
    questionReviewDataSchema.parse(stuReview.data);

    const stuReports = await app.request(`http://localhost/api/teacher/students/${stuId}/reports`, { headers: { Cookie: tCookie } });
    assert.equal(stuReports.status, 200);

    const overview = await (await app.request('http://localhost/api/teacher/analytics/overview', { headers: { Cookie: tCookie } })).json();
    analyticsOverviewDataSchema.parse(overview.data);

    const qAnalytics = await (await app.request('http://localhost/api/teacher/analytics/questions', { headers: { Cookie: tCookie } })).json();
    analyticsQuestionsDataSchema.parse(qAnalytics.data);

    const lpPreview = await (await app.request('http://localhost/api/teacher/export/learning-pack/preview', { method: 'POST', headers: tHdr, body: JSON.stringify({ scope: { days: 30 }, modules: { summaries: true }, goal: 'diagnose-weakness', privacy: { anonymize: true } }) })).json();
    learningPackPreviewDataSchema.parse(lpPreview.data);
    assert.ok(Array.isArray(lpPreview.data.evidenceImages));

    // Teacher attempts filter & detail & CSV
    const attDraft = await (await app.request('http://localhost/api/teacher/attempts?status=draft', { headers: { Cookie: tCookie } })).json();
    assert.equal(attDraft.data.total, 1);
    assert.equal(attDraft.data.attempts[0].runId, run2Id);

    const attDetail = await app.request(`http://localhost/api/teacher/attempts/${run1Id}`, { headers: { Cookie: tCookie } });
    assert.equal(attDetail.status, 200);
    const attDetailData = (await attDetail.json()).data;
    assert.ok(attDetailData.attemptId.length === 36);
    const attDetailByUuid = await app.request(`http://localhost/api/teacher/attempts/${attDetailData.attemptId}`, { headers: { Cookie: tCookie } });
    assert.equal(attDetailByUuid.status, 200);

    const csvGet = await app.request('http://localhost/api/teacher/export/csv', { headers: { Cookie: tCookie } });
    assert.equal(csvGet.status, 200);
    assert.ok((await csvGet.text()).includes(attDetailData.attemptId));

    const pendingJson = await (await app.request('http://localhost/api/teacher/pending-marks', { headers: { Cookie: tCookie } })).json();
    assert.equal(pendingJson.data.marks.length, 1);
    assert.ok(Array.isArray(pendingJson.data.marks[0].knowledge));

    // 9. Student Records (sort asc/desc + status filter + valid attemptId), Wrong Questions, Notebook, Memos, Settings, AI Connections
    const recAsc = await (await app.request('http://localhost/api/student/records?sort=started_asc', { headers: { Cookie: sCookie } })).json();
    const recDesc = await (await app.request('http://localhost/api/student/records?sort=started_desc', { headers: { Cookie: sCookie } })).json();
    assert.equal(recAsc.data.records[0].runId, run1Id);
    assert.equal(recDesc.data.records[0].runId, run2Id);
    const recDraft = await (await app.request('http://localhost/api/student/records?status=draft', { headers: { Cookie: sCookie } })).json();
    assert.equal(recDraft.data.records.length, 1);
    assert.equal(recDraft.data.records[0].runId, run2Id);

    const wrongQ = await (await app.request('http://localhost/api/student/wrong-questions', { headers: { Cookie: sCookie } })).json();
    assert.equal(wrongQ.data.questions.length, 1);
    assert.ok(Array.isArray(wrongQ.data.questions[0].knowledge));

    const notebook = await (await app.request('http://localhost/api/student/notebook/questions/q_choice', { headers: { Cookie: sCookie } })).json();
    studentNotebookDataSchema.parse(notebook.data);

    // Student Memo with frontend payload { clientId, text, tags, anchor, device, recordedAt }
    const memoCreate = await app.request('http://localhost/api/student/memos', {
      method: 'POST',
      headers: sHdr,
      body: JSON.stringify({
        clientId: crypto.randomUUID(),
        text: '易错点复盘',
        tags: ['易错'],
        anchor: { kind: 'none' },
        device: 'desktop',
        recordedAt: clock.nowIso(),
      }),
    });
    assert.equal(memoCreate.status, 201);
    memoSchema.parse((await memoCreate.json()).data);
    const memoList = await (await app.request('http://localhost/api/student/memos', { headers: { Cookie: sCookie } })).json();
    memoSchema.parse(memoList.data.memos[0]);
    assert.equal(memoList.data.memos[0].anchor.kind, 'none');

    // Student Settings: prompts, quick-buttons, devices, ink-profiles POST, AI connection channel='link'
    aiPromptSettingsDataSchema.parse((await (await app.request('http://localhost/api/student/ai/prompts', { headers: { Cookie: sCookie } })).json()).data);
    studentQuickButtonsDataSchema.parse((await (await app.request('http://localhost/api/student/ai/quick-buttons', { headers: { Cookie: sCookie } })).json()).data);
    deviceListDataSchema.parse((await (await app.request('http://localhost/api/student/devices', { headers: { Cookie: sCookie } })).json()).data);

    const sInkCreate = await app.request('http://localhost/api/student/ink-profiles', {
      method: 'POST',
      headers: sHdr,
      body: JSON.stringify({
        name: '学生笔迹',
        config: { renderer: 'atrament', smoothing: 0.35, thinning: 0.35, streamline: 0.15, sizeScale: 1, simulatePressure: false, prediction: false, inputMode: 'pen', color: 'blue', size: 'medium' },
      }),
    });
    assert.equal(sInkCreate.status, 201);
    inkProfileSchema.parse((await sInkCreate.json()).data);

    const linkConn = await app.request('http://localhost/api/student/ai/connections', {
      method: 'POST',
      headers: sHdr,
      body: JSON.stringify({ channel: 'link', defaultValidHours: 1, isDefault: true }),
    });
    assert.equal(linkConn.status, 201);
    aiConnectionCreateDataSchema.parse((await linkConn.json()).data);

    // 10. Admin Console: overview.registrationOpen, teachers.studentCount + ?status=disabled, shared-files
    const adminOv = await (await app.request('http://localhost/api/admin/overview', { headers: { Cookie: tCookie } })).json();
    adminOverviewDataSchema.parse(adminOv.data);
    assert.equal(adminOv.data.registrationOpen, true);

    const adminTeachersAll = await (await app.request('http://localhost/api/admin/teachers', { headers: { Cookie: tCookie } })).json();
    adminTeacherListDataSchema.parse(adminTeachersAll.data);
    assert.equal(adminTeachersAll.data.teachers[0].studentCount, 1);

    const adminTeachersDisabled = await (await app.request('http://localhost/api/admin/teachers?status=disabled', { headers: { Cookie: tCookie } })).json();
    assert.equal(adminTeachersDisabled.data.teachers.length, 0);

    const adminShared = await (await app.request('http://localhost/api/admin/shared-files', { headers: { Cookie: tCookie } })).json();
    sharedFileListSchema.parse(adminShared.data);

    // 11. Personal Learning Auth: class teacher gets 403 ACCOUNT_KIND_MISMATCH, class student session/check returns data: null
    const personalClassLogin = await app.request('http://localhost/api/public/personal/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'qa_admin', password: 'QaPassword123!' }),
    });
    assert.equal(personalClassLogin.status, 403);
    assert.equal(apiErrSchema.parse(await personalClassLogin.json()).error, 'ACCOUNT_KIND_MISMATCH');

    const personalCheck = await (await app.request('http://localhost/api/public/personal/session/check', {
      method: 'POST',
      headers: sHdr,
      body: JSON.stringify({ role: 'student' }),
    })).json();
    personalSessionCheckOkSchema.parse(personalCheck);
    assert.equal(personalCheck.data, null);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
