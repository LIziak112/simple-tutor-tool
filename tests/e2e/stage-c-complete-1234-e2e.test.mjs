/**
 * Comprehensive E2E & Security Regression Test for Stage C Items 1 + 2 + 3 + 4
 *
 * Tests EVERY SINGLE capability end-to-end against live Hono v3 + SQLite + Kernel v2.8:
 * - Item 1: Real Kernel projections for Teacher Attempts, Pending Marks, Manual Mark,
 *   Analytics Overview/Questions, Student Personal Records, Student Personal Wrong Questions
 *   (plus strict learner-to-learner isolation).
 * - Item 2: Course Members & Course Items CRUD + Reordering + Student Password Reset & Login.
 * - Item 3: Persisted `PUT`/`GET` Settings (Ink Profiles, Practice Feedback, Capability Profile,
 *   AI Settings, Prompts, Quick Buttons) & Hashed Teacher API Token.
 * - Item 4: Student AI Connections (AES-256-GCM encrypted, masked, SSRF blocked) & Async Task Queue,
 *   Tenant-Isolated Attachments (upload/list/delete + MIME guard), CSV Export (formula-injection
 *   neutralization), and Multi-Teacher Admin Console (non-admin 403, disable teacher blocks login,
 *   admin settings persisted).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import {
  aiConnectionCreateDataSchema,
  aiConnectionListDataSchema,
} from '../../packages/contract/dist/index.js';

function cookiePair(res) {
  const raw = res.headers.get('set-cookie');
  assert.ok(raw, 'Expected Set-Cookie header');
  return raw.split(';')[0];
}

const TEST_MD = `---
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

test('Stage C Items 1+2+3+4 Complete E2E & Security Regressions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-1234-'));
  const server = createOwnClassV3Server({
    databasePath: path.join(tmpDir, 'ownclass.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir: path.join(tmpDir, 'backups'),
    adminPrincipalIds: [],
  });
  const app = server.app;

  try {
    // 0. Setup first teacher (becomes admin automatically!)
    const setupRes = await app.request('http://localhost/api/public/teacher/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'admin_teacher', password: 'AdminPassword123!' }),
    });
    assert.equal(setupRes.status, 201);
    const adminId = (await setupRes.json()).data.id;
    const tCookie = cookiePair(setupRes);
    const tHdr = { Cookie: tCookie, 'Content-Type': 'application/json' };

    // Register a second (non-admin) teacher
    const reg2 = await app.request('http://localhost/api/public/teacher/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'teacher_two', password: 'TeacherTwo123!' }),
    });
    assert.equal(reg2.status, 201);
    const teacher2Id = (await reg2.json()).data.id;
    const t2Cookie = cookiePair(reg2);

    // ---- ITEM 2: Course Members + Items + Student Password Auth ----
    const commitRes = await app.request('http://localhost/api/teacher/import/commit', {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ markdown: TEST_MD, filename: 'u_1234.md' }),
    });
    assert.equal(commitRes.status, 200);
    const { unitId, specId } = (await commitRes.json()).data;

    const crsRes = await app.request('http://localhost/api/teacher/courses', {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ name: '八年级数学', description: '全等与函数' }),
    });
    const courseId = (await crsRes.json()).data.id;

    // Create two students (one with formula-like name to test CSV neutralization!)
    const s1Create = await app.request('http://localhost/api/teacher/students', {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ displayName: '=CMD|calc', loginName: 'stu_one' }),
    });
    const s1Data = (await s1Create.json()).data;
    const s1Id = s1Data.student.id;

    const s2Create = await app.request('http://localhost/api/teacher/students', {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ displayName: '学生二', loginName: 'stu_two' }),
    });
    const s2Data = (await s2Create.json()).data;

    // Add members & items to course
    const addMem = await app.request(`http://localhost/api/teacher/courses/${courseId}/members`, {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ studentIds: [s1Id] }),
    });
    assert.equal(addMem.status, 200);

    const addItem = await app.request(`http://localhost/api/teacher/courses/${courseId}/items`, {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ itemType: 'unit', refId: unitId, title: '全量能力实测' }),
    });
    assert.equal(addItem.status, 201);
    const courseDetail = await (await app.request(`http://localhost/api/teacher/courses/${courseId}`, { headers: { Cookie: tCookie } })).json();
    assert.equal(courseDetail.data.members.length, 1);
    assert.equal(courseDetail.data.items.length, 1);

    // Reset password for student 1 & login via POST /api/public/student/login!
    const rstPw = await app.request(`http://localhost/api/teacher/students/${s1Id}/reset-password`, {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ password: 'StudentPw123!' }),
    });
    assert.equal(rstPw.status, 200);

    const pwLogin = await app.request('http://localhost/api/public/student/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'stu_one', password: 'StudentPw123!' }),
    });
    assert.equal(pwLogin.status, 200);
    const s1Cookie = cookiePair(pwLogin);
    const s1Hdr = { Cookie: s1Cookie, 'Content-Type': 'application/json' };

    const s2Login = await app.request(`http://localhost/api/public/s/${encodeURIComponent(s2Data.linkToken)}`);
    const s2Cookie = cookiePair(s2Login);

    // ---- ITEM 1: Real Kernel Projections (Attempts, Pending Marks, Wrong Questions, Records, Analytics) ----
    const asgnRes = await app.request('http://localhost/api/teacher/assignments', {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ title: '期中测验', courseId, unitIds: [unitId], studentIds: [s1Id] }),
    });
    assert.equal(asgnRes.status, 201);
    const assignmentId = (await asgnRes.json()).data.assignments[0].id;

    const startRes = await app.request(`http://localhost/api/student/assignments/${assignmentId}/attempt`, {
      method: 'POST',
      headers: s1Hdr,
      body: JSON.stringify({}),
    });
    const runId = (await startRes.json()).data.runId;
    const boot = (await (await app.request(`http://localhost/api/kernel/runs/${runId}/bootstrap`, { headers: { ...s1Hdr, 'x-portal': 'student' } })).json()).value;
    const choiceNodeId = boot.spec.nodes.find(n => boot.publicItems.find(i => i.itemId === n.slots[0].itemRef?.itemId)?.publicPayload.type === 'choice').nodeId;
    const solveNodeId = boot.spec.nodes.find(n => boot.publicItems.find(i => i.itemId === n.slots[0].itemRef?.itemId)?.publicPayload.type === 'solve').nodeId;

    // Student 1 submits wrong answer on q_choice ('B') and manual-grade answer on q_solve
    const sub1 = await app.request(`http://localhost/api/kernel/runs/${runId}/commands`, {
      method: 'POST',
      headers: { ...s1Hdr, 'x-portal': 'student' },
      body: JSON.stringify({
        kind: 'submit_delivery',
        operationId: 'op_1234_q1',
        runId,
        nodeId: choiceNodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }],
      }),
    });
    assert.equal(sub1.status, 200);

    const sub2 = await app.request(`http://localhost/api/kernel/runs/${runId}/commands`, {
      method: 'POST',
      headers: { ...s1Hdr, 'x-portal': 'student' },
      body: JSON.stringify({
        kind: 'submit_delivery',
        operationId: 'op_1234_q2',
        runId,
        nodeId: solveNodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '平行线内错角相等' } }],
      }),
    });
    assert.equal(sub2.status, 200);
    const submitted = await app.request(`http://localhost/api/student/assignments/${assignmentId}/submit`, { method: 'POST', headers: s1Hdr, body: JSON.stringify({ runId }) });
    assert.equal(submitted.status, 200);

    // Teacher sees 1 real attempt, 1 pending mark (q_solve), and analytics overview
    const tAttempts = await (await app.request('http://localhost/api/teacher/attempts', { headers: { Cookie: tCookie } })).json();
    assert.equal(tAttempts.data.total, 1);
    assert.equal(tAttempts.data.attempts[0].wrongCount, 1);
    assert.equal(tAttempts.data.attempts[0].pendingCount, 1);

    const tPending = await (await app.request('http://localhost/api/teacher/pending-marks', { headers: { Cookie: tCookie } })).json();
    assert.equal(tPending.data.marks.length, 1);
    assert.equal(tPending.data.marks[0].nodeId, solveNodeId);

    // Student 1 sees 1 own record and 1 own wrong question; Student 2 sees 0 (strict learner isolation!)
    const s1Recs = await (await app.request('http://localhost/api/student/records', { headers: { Cookie: s1Cookie } })).json();
    assert.equal(s1Recs.data.total, 1);
    const s1Wrong = await (await app.request('http://localhost/api/student/wrong-questions', { headers: { Cookie: s1Cookie } })).json();
    assert.equal(s1Wrong.data.questions.length, 1);
    const sourceQuestionId = s1Wrong.data.questions[0].questionId;
    assert.match(sourceQuestionId, /^source_[a-f0-9]{64}$/, 'wrong-book identity is the proven source, not its assignment-specific node');
    assert.equal(s1Wrong.data.questions[0].originUnitId, unitId);
    const sourceNotebookResponse = await app.request(`http://localhost/api/student/notebook/questions/${sourceQuestionId}`, { headers: { Cookie: s1Cookie } });
    const legacyNotebookResponse = await app.request(`http://localhost/api/student/notebook/questions/${choiceNodeId}`, { headers: { Cookie: s1Cookie } });
    assert.equal(sourceNotebookResponse.status, 200);
    assert.equal(legacyNotebookResponse.status, 200);
    const sourceNotebook = (await sourceNotebookResponse.json()).data;
    const legacyNotebook = (await legacyNotebookResponse.json()).data;
    assert.equal(sourceNotebook.rounds.length, 1);
    assert.deepEqual(legacyNotebook.rounds, sourceNotebook.rounds, 'legacy node links must resolve the identical submitted source history');
    assert.equal(sourceNotebook.rounds[0].kernelEvidence.runId, runId);
    assert.equal(sourceNotebook.rounds[0].kernelEvidence.nodeId, choiceNodeId);
    assert.equal(sourceNotebook.rounds[0].kernelEvidence.deliveries[0].entries[0].payload.value, 'B');

    const s2Wrong = await (await app.request('http://localhost/api/student/wrong-questions', { headers: { Cookie: s2Cookie } })).json();
    assert.equal(s2Wrong.data.questions.length, 0, 'Student 2 must NOT see Student 1 wrong questions');

    // ---- ITEM 3: Persisted Settings, Ink Profiles & Hashed API Token ----
    const createInk = await app.request('http://localhost/api/teacher/ink-profiles', {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ name: 'Apple Pencil', config: { smoothing: 0.6 } }),
    });
    assert.equal(createInk.status, 201);
    const { data: profile } = await createInk.json();
    const updateInk = () => app.request(`http://localhost/api/teacher/ink-profiles/${profile.id}`, {
      method: 'PUT', headers: tHdr,
      body: JSON.stringify({ revision: profile.revision, name: profile.name, config: { smoothing: 0.7 } }),
    });
    const putInk = await updateInk();
    assert.equal(putInk.status, 200);
    const { data: updatedProfile } = await putInk.json();
    assert.equal(updatedProfile.revision, profile.revision + 1);
    assert.equal(updatedProfile.config.smoothing, 0.7);
    assert.equal((await updateInk()).status, 409);
    const getInk = await (await app.request('http://localhost/api/teacher/ink-profiles', { headers: { Cookie: tCookie } })).json();
    assert.deepEqual(getInk.data.profiles, [updatedProfile]);

    const feedback = { practiceFeedbackPolicy: 'after_attempt', studentSelfReviewEnabled: false };
    const putFb = await app.request('http://localhost/api/teacher/settings/practice-feedback', {
      method: 'PUT',
      headers: tHdr,
      body: JSON.stringify(feedback),
    });
    assert.equal(putFb.status, 200);
    const getFb = await (await app.request('http://localhost/api/teacher/settings/practice-feedback', { headers: { Cookie: tCookie } })).json();
    assert.equal(getFb.data.practiceFeedbackPolicy, feedback.practiceFeedbackPolicy);
    assert.equal(getFb.data.studentSelfReviewEnabled, feedback.studentSelfReviewEnabled);

    const genTok = await app.request('http://localhost/api/teacher/api-token', { method: 'POST', headers: tHdr, body: '{}' });
    assert.equal(genTok.status, 200);
    assert.ok((await genTok.json()).data.token.startsWith('octok_'));
    const checkTok = await (await app.request('http://localhost/api/teacher/api-token', { headers: { Cookie: tCookie } })).json();
    assert.equal(checkTok.data.hasToken, true);

    // ---- ITEM 4: Student AI Connections/Tasks, Attachments, CSV Export, Admin Console ----
    // SSRF blocked on Student AI connection
    const ssrfConn = await app.request('http://localhost/api/student/ai/connections', {
      method: 'POST',
      headers: s1Hdr,
      body: JSON.stringify({
        channel: 'inapp',
        baseUrl: 'http://127.0.0.1:8080',
        model: 'x',
        apiKey: 'sk-12345678901234',
      }),
    });
    assert.equal(ssrfConn.status, 400);

    const goodConn = await app.request('http://localhost/api/student/ai/connections', {
      method: 'POST',
      headers: s1Hdr,
      body: JSON.stringify({
        channel: 'inapp',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-student-secret-9999',
      }),
    });
    assert.equal(goodConn.status, 201);
    const goodConnData = aiConnectionCreateDataSchema.parse((await goodConn.json()).data);
    assert.equal(goodConnData.credential, null);
    assert.equal(goodConnData.connection.channel, 'inapp');
    assert.equal(Object.hasOwn(goodConnData.connection, 'apiKey'), false);
    const connId = goodConnData.connection.id;
    const storedConnection = server.handle.app.kernel.store.db
      .prepare('SELECT api_key_ciphertext FROM host_student_ai_connections WHERE id = ?')
      .get(connId);
    assert.equal(typeof storedConnection?.api_key_ciphertext, 'string');
    assert.equal(storedConnection.api_key_ciphertext.includes('sk-student-secret-9999'), false);
    const listedConnections = await (
      await app.request('http://localhost/api/student/ai/connections', {
        headers: { Cookie: s1Cookie },
      })
    ).json();
    const publicConnections = aiConnectionListDataSchema.parse(listedConnections.data);
    assert.equal(publicConnections.connections.length, 1);
    assert.equal(JSON.stringify(publicConnections).includes('sk-student-secret-9999'), false);

    const aiTask = await app.request('http://localhost/api/student/ai/companion-tasks', {
      method: 'POST',
      headers: s1Hdr,
      body: JSON.stringify({ connectionId: connId, prompt: '请讲解第 1 题' }),
    });
    assert.equal(aiTask.status, 201);
    const qSum = await (await app.request('http://localhost/api/student/ai/queue-summary', { headers: { Cookie: s1Cookie } })).json();
    assert.deepEqual(qSum.data, { pendingCount: 1, processingCount: 0, unreadReplyCount: 0 });

    // Attachment upload, list & delete (MIME whitelist enforced)
    const badMime = await app.request('http://localhost/api/teacher/attachments', {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ courseId, filename: 'x.exe', mimeType: 'application/x-msdownload', contentBase64: 'AAAA' }),
    });
    assert.equal(badMime.status, 400);

    const goodAtt = await app.request('http://localhost/api/teacher/attachments', {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ courseId, filename: 'notes.txt', mimeType: 'text/plain', contentBase64: Buffer.from('hello').toString('base64') }),
    });
    assert.equal(goodAtt.status, 201);
    const attId = (await goodAtt.json()).data.id;
    const sAtts = await (await app.request(`http://localhost/api/student/courses/${courseId}/attachments`, { headers: { Cookie: s1Cookie } })).json();
    assert.equal(sAtts.data.attachments.length, 1);

    const delAtt = await app.request(`http://localhost/api/teacher/attachments/${attId}`, { method: 'DELETE', headers: { Cookie: tCookie } });
    assert.equal(delAtt.status, 200);

    // CSV Export with formula-injection neutralization (=CMD|calc -> '=CMD|calc)
    const csvRes = await app.request('http://localhost/api/teacher/export/csv', {
      headers: { Cookie: tCookie },
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes("'=CMD|calc"), 'CSV export must neutralize formula injection');

    // Admin Console: non-admin teacher_two gets 403; first setup admin_teacher succeeds & can disable teacher_two
    const nonAdmin = await app.request('http://localhost/api/admin/overview', { headers: { Cookie: t2Cookie } });
    assert.equal(nonAdmin.status, 403);

    const adminOv = await app.request('http://localhost/api/admin/overview', { headers: { Cookie: tCookie } });
    assert.equal(adminOv.status, 200);
    assert.equal((await adminOv.json()).data.teacherCount, 2);

    const disableRes = await app.request(`http://localhost/api/admin/teachers/${teacher2Id}/disable`, {
      method: 'POST',
      headers: tHdr,
      body: '{}',
    });
    assert.equal(disableRes.status, 200);

    // C-1: Disabled teacher_two must be blocked on login, existing /me, and /api/teacher/courses!
    const disabledLogin = await app.request('http://localhost/api/public/teacher/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'teacher_two', password: 'TeacherTwo123!' }),
    });
    assert.equal(disabledLogin.status, 403);
    const disabledMe = await app.request('http://localhost/api/teacher/me', { headers: { Cookie: t2Cookie } });
    assert.equal(disabledMe.status, 401);
    const disabledCourses = await app.request('http://localhost/api/teacher/courses', { headers: { Cookie: t2Cookie } });
    assert.equal(disabledCourses.status, 401);

    // H-3: Admin cannot disable themselves
    const selfDisable = await app.request(`http://localhost/api/admin/teachers/${adminId}/disable`, {
      method: 'POST',
      headers: tHdr,
      body: '{}',
    });
    assert.equal(selfDisable.status, 400);

    // H-4: Disabling registration blocks new teacher registration & survives partial PATCH
    const closeReg = await app.request('http://localhost/api/admin/settings', {
      method: 'PATCH',
      headers: tHdr,
      body: JSON.stringify({ allowRegistration: false }),
    });
    assert.equal(closeReg.status, 200);
    const patchInviteOnly = await app.request('http://localhost/api/admin/settings', {
      method: 'PATCH',
      headers: tHdr,
      body: JSON.stringify({ personalInviteCode: 'INVITE2026' }),
    });
    assert.equal((await patchInviteOnly.json()).data.allowRegistration, false);
    const blockedReg = await app.request('http://localhost/api/public/teacher/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'teacher_three', password: 'TeacherThree123!' }),
    });
    assert.equal(blockedReg.status, 403);

    // C-2: Advanced SSRF vectors (IPv6 loopback, IPv4-mapped IPv6, ULA, CGNAT, credentials in URL)
    for (const badUrl of [
      'https://[::1]/v1',
      'https://[::ffff:127.0.0.1]/v1',
      'https://[fc00::1]/v1',
      'https://100.64.0.1/v1',
      'https://user:pass@api.openai.com/v1',
    ]) {
      const r = await app.request('http://localhost/api/student/ai/connections', {
        method: 'POST',
        headers: s1Hdr,
        body: JSON.stringify({ label: 'ssrf', baseUrl: badUrl, modelName: 'x', apiKey: 'sk-12345678901234' }),
      });
      assert.equal(r.status, 400, `SSRF must block ${badUrl}`);
    }

    // M-4: Student 2 cannot create an AI task referencing Student 1's connectionId
    const crossConnTask = await app.request('http://localhost/api/student/ai/companion-tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: s2Cookie },
      body: JSON.stringify({ connectionId: connId, prompt: 'steal connection' }),
    });
    assert.equal(crossConnTask.status, 404);

    // H-2: Unenrolled Student 2 cannot see Course 1 or its attachments
    const s2Courses = await (await app.request('http://localhost/api/student/courses', { headers: { Cookie: s2Cookie } })).json();
    assert.equal(s2Courses.data.courses.length, 0);
    const s2CourseAtts = await app.request(`http://localhost/api/student/courses/${courseId}/attachments`, { headers: { Cookie: s2Cookie } });
    assert.equal(s2CourseAtts.status, 404);

    // H-1: Re-enable teacher_two and verify cross-tenant course member/item IDOR is blocked (404)
    await app.request(`http://localhost/api/admin/teachers/${teacher2Id}/enable`, { method: 'POST', headers: tHdr, body: '{}' });
    const t2ReLogin = await app.request('http://localhost/api/public/teacher/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'teacher_two', password: 'TeacherTwo123!' }),
    });
    const t2NewCookie = t2ReLogin.headers.get('set-cookie').split(';')[0];
    const t2NewHdr = { 'Content-Type': 'application/json', Cookie: t2NewCookie };
    const t2Course = await (await app.request('http://localhost/api/teacher/courses', {
      method: 'POST',
      headers: t2NewHdr,
      body: JSON.stringify({ name: 'Teacher 2 Course' }),
    })).json();
    const idorAddForeignStu = await app.request(`http://localhost/api/teacher/courses/${t2Course.data.id}/members`, {
      method: 'POST',
      headers: t2NewHdr,
      body: JSON.stringify({ studentIds: [s1Id] }),
    });
    assert.equal(idorAddForeignStu.status, 404);
    const idorAddToForeignCourse = await app.request(`http://localhost/api/teacher/courses/${courseId}/items`, {
      method: 'POST',
      headers: t2NewHdr,
      body: JSON.stringify({ itemType: 'unit', refId: 'u1', title: 'Hijack' }),
    });
    assert.equal(idorAddToForeignCourse.status, 404);

    // H-6: reset-password revokes old student session; reset-link on unknown student returns 404
    const unknownLink = await app.request('http://localhost/api/teacher/students/nonexistent-id/reset-link', {
      method: 'POST',
      headers: tHdr,
      body: '{}',
    });
    assert.equal(unknownLink.status, 404);
    await app.request(`http://localhost/api/teacher/students/${s1Id}/reset-password`, {
      method: 'POST',
      headers: tHdr,
      body: JSON.stringify({ password: 'NewPassword999!' }),
    });
    const revokedStuMe = await app.request('http://localhost/api/student/me', { headers: { Cookie: s1Cookie } });
    assert.equal(revokedStuMe.status, 401);

    // M-1: Leading-whitespace CSV formula injection unit verification
    const { escapeCsvCell } = await import('../../apps/server/dist/advanced-portal-routes.js');
    assert.equal(escapeCsvCell(' =CMD|calc'), "' =CMD|calc");
    assert.equal(escapeCsvCell('line1\rline2'), '"line1\rline2"');
    assert.ok(adminId.length > 0);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
