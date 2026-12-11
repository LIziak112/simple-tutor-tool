import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { DefaultGuard, TransactionalKernelEngine } from '../../packages/kernel-runtime/dist/index.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);

function parseSetCookies(res) {
  return res.headers.getSetCookie().map((raw) => {
    const parts = raw.split(';').map((p) => p.trim());
    const [nv] = parts;
    const eq = nv.indexOf('=');
    const name = nv.slice(0, eq);
    const value = nv.slice(eq + 1);
    const maxAgePart = parts.find((p) => p.toLowerCase().startsWith('max-age='));
    const maxAge = maxAgePart ? Number(maxAgePart.split('=')[1]) : undefined;
    return { raw, name, value, pair: `${name}=${value}`, maxAge };
  });
}

function createServerFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-pr5-'));
  let now = '2026-12-10T10:00:00.000Z';
  const dbPath = path.join(dir, 'ownclass.db');
  const blobDir = path.join(dir, 'blobs');
  const backupDir = path.join(dir, 'backups');
  const sharedDir = path.join(dir, 'shared');
  fs.mkdirSync(sharedDir, { recursive: true });
  const clock = {
    nowIso: () => now,
    monotonicMs: () => Date.parse(now),
  };
  let server = createOwnClassV3Server({
    databasePath: dbPath,
    blobDir,
    backupDir,
    sharedDir,
    clock,
    adminPrincipalIds: [],
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const req = async (route, { method = 'GET', cookie = '', portal, body, headers = {} } = {}) => {
    const hdrs = {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(portal ? { 'x-portal': portal } : {}),
      ...(body !== undefined && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    };
    return server.app.request('http://localhost' + route, {
      method,
      headers: hdrs,
      ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
    });
  };

  return {
    dir,
    dbPath,
    blobDir,
    backupDir,
    sharedDir,
    clock,
    get server() {
      return server;
    },
    advanceMs(ms) {
      now = new Date(Date.parse(now) + ms).toISOString();
    },
    reopen() {
      server.close();
      server = createOwnClassV3Server({
        databasePath: dbPath,
        blobDir,
        backupDir,
        sharedDir,
        clock,
        adminPrincipalIds: [],
      });
    },
    req,
  };
}

test('PR-5 (1): Zero-admin 409 guard, paired session_group_id lifecycle, admin reset-password revocation, opposite-cookie clear, roster guard, and startup session prune', async (t) => {
  const fx = createServerFixture(t);

  // 1) Zero teachers -> POST /api/public/teacher/register MUST fail closed with 409 (prevents zero-admin lockout)
  const prematureReg = await fx.req('/api/public/teacher/register', {
    method: 'POST',
    body: { loginName: 'premature_teacher', password: 'Synthetic-Password-123!' },
  });
  assert.equal(prematureReg.status, 409);
  assert.equal((await prematureReg.json()).error, 'TEACHER_NOT_EXISTS');

  // Initialize first admin via /api/public/teacher/setup
  const setupRes = await fx.req('/api/public/teacher/setup', {
    method: 'POST',
    body: { loginName: 'root_admin', password: 'Synthetic-Password-123!' },
  });
  assert.equal(setupRes.status, 201);
  const setupCookies = parseSetCookies(setupRes);
  const adminCookie = setupCookies.find((c) => c.name === 'tutor_session').pair;
  // Setup also clears opposite student cookie
  assert.equal(setupCookies.find((c) => c.name === 'tutor_student_session')?.maxAge, 0);

  // Enable personal invite code
  const inviteCode = 'PR5-INVITE-CODE';
  const patchSet = await fx.req('/api/admin/settings', {
    method: 'PATCH',
    cookie: adminCookie,
    portal: 'teacher',
    body: { allowRegistration: true, personalInviteCode: inviteCode },
  });
  assert.equal(patchSet.status, 200);

  // 2) Register personal account -> paired teacher + student sessions share non-null session_group_id
  const pReg = await fx.req('/api/public/personal/register', {
    method: 'POST',
    body: { loginName: 'personal_learner_1', password: 'Personal-Password-123!', inviteCode },
  });
  assert.equal(pReg.status, 201);
  const pRegData = (await pReg.json()).data;
  const pRegCookies = parseSetCookies(pReg);
  const pTeacherPair1 = pRegCookies.find((c) => c.name === 'tutor_session').pair;
  const pStudentPair1 = pRegCookies.find((c) => c.name === 'tutor_student_session').pair;
  const pDualCookie1 = `${pTeacherPair1}; ${pStudentPair1}`;

  const db = fx.server.handle.app.kernel.store.db;
  const idxRow = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_host_sessions_group'")
    .get();
  assert.ok(idxRow, 'idx_host_sessions_group index must exist');
  const groupRows = db
    .prepare('SELECT subject_type, session_group_id FROM host_sessions WHERE is_personal_account = 1')
    .all();
  assert.equal(groupRows.length, 2);
  assert.ok(groupRows[0].session_group_id);
  assert.equal(groupRows[0].session_group_id, groupRows[1].session_group_id);

  // /api/public/personal/session/check requires BOTH paired cookies; single-sided orphan cookie returns null
  const checkPairedOk = await (
    await fx.req('/api/public/personal/session/check', {
      method: 'POST',
      cookie: pDualCookie1,
      body: { role: 'student' },
    })
  ).json();
  assert.equal(checkPairedOk.data.teacher.loginName, 'personal_learner_1');

  const checkOrphanTeacher = await (
    await fx.req('/api/public/personal/session/check', {
      method: 'POST',
      cookie: pTeacherPair1,
      body: { role: 'teacher' },
    })
  ).json();
  assert.equal(checkOrphanTeacher.data, null, 'single-sided teacher cookie must not forge dual active status');

  const checkOrphanStudent = await (
    await fx.req('/api/public/personal/session/check', {
      method: 'POST',
      cookie: pStudentPair1,
      body: { role: 'student' },
    })
  ).json();
  assert.equal(checkOrphanStudent.data, null, 'single-sided student cookie must not forge dual active status');

  // Mismatched session_group_id across two logins of the SAME personal user must fail session/check & personal portal
  const pLogin2 = await fx.req('/api/public/personal/login', {
    method: 'POST',
    body: { loginName: 'personal_learner_1', password: 'Personal-Password-123!' },
  });
  assert.equal(pLogin2.status, 200);
  const pCookies2 = parseSetCookies(pLogin2);
  const pTeacherPair2 = pCookies2.find((c) => c.name === 'tutor_session').pair;
  const pStudentPair2 = pCookies2.find((c) => c.name === 'tutor_student_session').pair;
  const crossPairCookie = `${pTeacherPair1}; ${pStudentPair2}`;
  const checkCrossPair = await (
    await fx.req('/api/public/personal/session/check', {
      method: 'POST',
      cookie: crossPairCookie,
      body: { role: 'student' },
    })
  ).json();
  assert.equal(checkCrossPair.data, null, 'mismatched session_group_id cookies must return null');

  // 3) Personal account roster write endpoints are blocked with 403 PERSONAL_ACCOUNT_RESTRICTED, while /p/manage course works
  const pStudentsRes = await fx.req('/api/teacher/students', {
    cookie: pTeacherPair2,
    portal: 'teacher',
  });
  assert.equal(pStudentsRes.status, 200);
  const personalStuId = (await pStudentsRes.json()).data.students[0].id;

  for (const [method, url, payload] of [
    ['PATCH', `/api/teacher/students/${personalStuId}`, { archived: true }],
    ['POST', `/api/teacher/students/${personalStuId}/reset-link`, undefined],
    ['POST', `/api/teacher/students/${personalStuId}/reset-password`, { password: 'NewStudentPassword123!' }],
  ]) {
    const blocked = await fx.req(url, {
      method,
      cookie: pTeacherPair2,
      portal: 'teacher',
      ...(payload !== undefined ? { body: payload } : {}),
    });
    assert.equal(blocked.status, 403, `${method} ${url} must reject personal account`);
    assert.equal((await blocked.json()).error, 'PERSONAL_ACCOUNT_RESTRICTED');
  }
  const pCourse = await fx.req('/api/teacher/courses', {
    method: 'POST',
    cookie: pTeacherPair2,
    portal: 'teacher',
    body: { name: '个人自建数学课' },
  });
  assert.equal(pCourse.status, 201);

  // 4) Single-sided logout (/api/teacher/logout on pair 1) atomically revokes paired student session & clears BOTH cookies
  const tLogout = await fx.req('/api/teacher/logout', {
    method: 'POST',
    cookie: pTeacherPair1,
    portal: 'teacher',
  });
  assert.equal(tLogout.status, 200);
  const tLogoutCookies = parseSetCookies(tLogout);
  assert.equal(tLogoutCookies.find((c) => c.name === 'tutor_session')?.maxAge, 0);
  assert.equal(tLogoutCookies.find((c) => c.name === 'tutor_student_session')?.maxAge, 0);
  assert.equal((await fx.req('/api/student/me', { cookie: pStudentPair1, portal: 'student' })).status, 401);
  // Pair 2 (different device/login) remains alive until its own logout
  assert.equal((await fx.req('/api/student/me', { cookie: pStudentPair2, portal: 'student' })).status, 200);

  // Single-sided /api/student/logout on pair 2 atomically revokes paired teacher session & clears BOTH cookies
  const sLogout = await fx.req('/api/student/logout', {
    method: 'POST',
    cookie: pStudentPair2,
    portal: 'student',
  });
  assert.equal(sLogout.status, 200);
  const sLogoutCookies = parseSetCookies(sLogout);
  assert.equal(sLogoutCookies.find((c) => c.name === 'tutor_student_session')?.maxAge, 0);
  assert.equal(sLogoutCookies.find((c) => c.name === 'tutor_session')?.maxAge, 0);
  assert.equal((await fx.req('/api/teacher/me', { cookie: pTeacherPair2, portal: 'teacher' })).status, 401);

  // /api/public/personal/session/logout with single-sided cookie also revokes paired sibling & clears both cookies
  const pLogin2b = await fx.req('/api/public/personal/login', {
    method: 'POST',
    body: { loginName: 'personal_learner_1', password: 'Personal-Password-123!' },
  });
  assert.equal(pLogin2b.status, 200);
  const pCookies2b = parseSetCookies(pLogin2b);
  const pTeacherPair2b = pCookies2b.find((c) => c.name === 'tutor_session').pair;
  const pStudentPair2b = pCookies2b.find((c) => c.name === 'tutor_student_session').pair;
  const pLogoutRes = await fx.req('/api/public/personal/session/logout', {
    method: 'POST',
    cookie: pTeacherPair2b,
    body: { role: 'teacher' },
  });
  assert.equal(pLogoutRes.status, 200);
  assert.equal((await pLogoutRes.json()).data.paired, true);
  assert.equal((await fx.req('/api/student/me', { cookie: pStudentPair2b, portal: 'student' })).status, 401);

  // 5) Admin resetting personal teacher password immediately revokes old-device student session (401)
  const pLogin3 = await fx.req('/api/public/personal/login', {
    method: 'POST',
    body: { loginName: 'personal_learner_1', password: 'Personal-Password-123!' },
  });
  assert.equal(pLogin3.status, 200);
  const pCookies3 = parseSetCookies(pLogin3);
  const pTeacherPair3 = pCookies3.find((c) => c.name === 'tutor_session').pair;
  const pStudentPair3 = pCookies3.find((c) => c.name === 'tutor_student_session').pair;
  assert.equal((await fx.req('/api/student/me', { cookie: pStudentPair3, portal: 'student' })).status, 200);

  const adminReset = await fx.req(`/api/admin/teachers/${pRegData.teacher.id}/reset-password`, {
    method: 'POST',
    cookie: adminCookie,
    portal: 'teacher',
    body: { password: 'Admin-Reset-Password-456!' },
  });
  assert.equal(adminReset.status, 200);
  assert.equal((await fx.req('/api/teacher/me', { cookie: pTeacherPair3, portal: 'teacher' })).status, 401);
  assert.equal(
    (await fx.req('/api/student/me', { cookie: pStudentPair3, portal: 'student' })).status,
    401,
    'old-device personal student cookie must immediately return 401 after admin password reset',
  );

  // 6) Class portal logins actively clear opposite portal cookie
  const stuCreate = await fx.req('/api/teacher/students', {
    method: 'POST',
    cookie: adminCookie,
    portal: 'teacher',
    body: { displayName: '班级学生甲', loginName: 'class_stu_1', password: 'ClassStu-Password-123!' },
  });
  assert.equal(stuCreate.status, 201);
  const stuCreatedData = (await stuCreate.json()).data;

  const classTeacherLogin = await fx.req('/api/public/teacher/login', {
    method: 'POST',
    body: { loginName: 'root_admin', password: 'Synthetic-Password-123!' },
  });
  assert.equal(classTeacherLogin.status, 200);
  assert.equal(parseSetCookies(classTeacherLogin).find((c) => c.name === 'tutor_student_session')?.maxAge, 0);

  const classStuPwLogin = await fx.req('/api/public/student/login', {
    method: 'POST',
    body: { loginName: 'class_stu_1', password: 'ClassStu-Password-123!' },
  });
  assert.equal(classStuPwLogin.status, 200);
  assert.equal(parseSetCookies(classStuPwLogin).find((c) => c.name === 'tutor_session')?.maxAge, 0);

  const classStuLinkLogin = await fx.req(`/api/public/s/${encodeURIComponent(stuCreatedData.linkToken)}`);
  assert.equal(classStuLinkLogin.status, 200);
  assert.equal(parseSetCookies(classStuLinkLogin).find((c) => c.name === 'tutor_session')?.maxAge, 0);

  // 7) Startup sessionStore.pruneExpired purges expired rows from host_sessions
  fx.server.sessionStore.createSession({
    subjectType: 'student',
    subjectId: 'expired_dummy',
    namespaceId: 'default',
    nowIso: '2026-01-01T00:00:00.000Z',
    ttlMs: 1000,
  });
  const expiredBefore = fx.server.handle.app.kernel.store.db
    .prepare("SELECT COUNT(1) AS c FROM host_sessions WHERE subject_id = 'expired_dummy'")
    .get().c;
  assert.equal(expiredBefore, 1);
  fx.reopen();
  const expiredAfter = fx.server.handle.app.kernel.store.db
    .prepare("SELECT COUNT(1) AS c FROM host_sessions WHERE subject_id = 'expired_dummy'")
    .get().c;
  assert.equal(expiredAfter, 0, 'expired sessions must be pruned on startup');
});

test('PR-5 (2 & 3): M2-06 blind assignment summary-only sanitization, M2-01 hint/reveal & M2-08 guards, unit_* direct-start block, ink freeze scoping, and 3 IDOR closures', async (t) => {
  const fx = createServerFixture(t);

  // Setup Teacher A & register Teacher B (distinct tenant)
  const setupA = await fx.req('/api/public/teacher/setup', {
    method: 'POST',
    body: { loginName: 'teacher_a', password: 'Synthetic-Password-123!' },
  });
  const teacherACookie = parseSetCookies(setupA).find((c) => c.name === 'tutor_session').pair;

  const regB = await fx.req('/api/public/teacher/register', {
    method: 'POST',
    body: { loginName: 'teacher_b', password: 'Synthetic-Password-123!' },
  });
  assert.equal(regB.status, 201);
  const teacherBCookie = parseSetCookies(regB).find((c) => c.name === 'tutor_session').pair;

  // Create Student A1, Student A2 (same tenant A), and Student B1 (tenant B)
  const mkStu = async (tCookie, name) => {
    const cr = await (
      await fx.req('/api/teacher/students', {
        method: 'POST',
        cookie: tCookie,
        portal: 'teacher',
        body: { displayName: name },
      })
    ).json();
    const lg = await fx.req(`/api/public/s/${encodeURIComponent(cr.data.linkToken)}`);
    return {
      id: cr.data.student.id,
      cookie: parseSetCookies(lg).find((c) => c.name === 'tutor_student_session').pair,
    };
  };
  const stuA1 = await mkStu(teacherACookie, 'Student A1');
  const stuA2 = await mkStu(teacherACookie, 'Student A2');
  const stuB1 = await mkStu(teacherBCookie, 'Student B1');

  // Import practice unit with answers & solutions + lesson with progressive hints + private lecture
  const practiceMd = [
    '---',
    'kind: practice',
    'unit: pr5_blind_unit',
    'title: PR5 盲评作业单元',
    '---',
    '',
    '::::question{id=bq1 type=choice difficulty=1}',
    '1 + 1 = ?',
    '- [x] 2',
    '- [ ] 3',
    ':::solution',
    '基础加法解析不应泄露。',
    ':::',
    '::::',
    '',
    '::::question{id=bq2 type=solve difficulty=2}',
    '求 3 + 4 的值。',
    ':::answer',
    '7',
    ':::',
    ':::solution',
    '3 加 4 等于 7 的机密解析。',
    ':::',
    '::::',
    '',
  ].join('\n');

  const unitRes = await fx.req('/api/teacher/import/commit', {
    method: 'POST',
    cookie: teacherACookie,
    portal: 'teacher',
    body: { filename: 'blind.md', markdown: practiceMd },
  });
  assert.equal(unitRes.status, 200);
  const unitData = (await unitRes.json()).data;

  // Pre443 M2-1: Student directly starting library unit_* spec via POST /api/kernel/runs MUST be rejected (403)
  const directUnitStart = await fx.req('/api/kernel/runs', {
    method: 'POST',
    cookie: stuA1.cookie,
    portal: 'student',
    body: {
      operationId: randomUUID(),
      spec: { kind: 'registered', specId: unitData.specId, specVersion: unitData.specVersion },
    },
  });
  assert.equal(directUnitStart.status, 403);

  // M2-06: Teacher A assigns allowPerQuestionFeedback: false + answerRelease: 'on_submit'
  const asgCreate = await fx.req('/api/teacher/assignments', {
    method: 'POST',
    cookie: teacherACookie,
    portal: 'teacher',
    body: {
      operationId: randomUUID(),
      title: '总分公布不泄题测验',
      unitIds: [unitData.unitId],
      studentIds: [stuA1.id, stuA2.id],
      answerRelease: 'on_submit',
      allowPerQuestionFeedback: false,
      allowRedo: false,
    },
  });
  assert.equal(asgCreate.status, 201);
  const assignment = (await asgCreate.json()).data.assignments[0];

  const openA1 = await (
    await fx.req(`/api/student/assignments/${assignment.id}/attempt`, {
      method: 'POST',
      cookie: stuA1.cookie,
      portal: 'student',
      body: {},
    })
  ).json();
  const runIdA1 = openA1.data.runId;
  const bootBefore = (
    await (await fx.req(`/api/kernel/runs/${runIdA1}/bootstrap`, { cookie: stuA1.cookie, portal: 'student' })).json()
  ).value;
  const [node0, node1] = bootBefore.spec.nodes;

  // CR P1-8: Learner freezing ownclass.ink@1.0.0 without runId/nodeId MUST fail with 400; another student's runId MUST fail with 403
  const inkDoc = {
    engine: 'atrament',
    logicalWidth: 1000,
    strokes: [{ id: 's1', tool: 'pen', color: '#111111', weight: 2, points: [{ x: 1, y: 2, p: 0.5, t: 0 }, { x: 8, y: 9, p: 0.5, t: 5 }] }],
    deleted: [],
  };
  const unscopedFreeze = await fx.req('/api/kernel/artifacts/freeze', {
    method: 'POST',
    cookie: stuA1.cookie,
    portal: 'student',
    body: { driverKey: 'ownclass.ink@1.0.0', rawContent: inkDoc },
  });
  assert.equal(unscopedFreeze.status, 400);

  const crossLearnerFreeze = await fx.req('/api/kernel/artifacts/freeze', {
    method: 'POST',
    cookie: stuA2.cookie,
    portal: 'student',
    body: { driverKey: 'ownclass.ink@1.0.0', runId: runIdA1, nodeId: node1.nodeId, rawContent: inkDoc },
  });
  assert.equal(crossLearnerFreeze.status, 403);

  const validFreeze = await fx.req('/api/kernel/artifacts/freeze', {
    method: 'POST',
    cookie: stuA1.cookie,
    portal: 'student',
    body: { driverKey: 'ownclass.ink@1.0.0', runId: runIdA1, nodeId: node1.nodeId, rawContent: inkDoc },
  });
  assert.equal(validFreeze.status, 200);
  const frozenInkRef = (await validFreeze.json()).value;

  // Student A1 answers node0 CORRECT ('A' -> 2) and node1 WRONG ('999' != 7), then submits assignment
  for (const [n, val] of [
    [node0, 'A'],
    [node1, '999'],
  ]) {
    const sub = await fx.req(`/api/kernel/runs/${runIdA1}/commands`, {
      method: 'POST',
      cookie: stuA1.cookie,
      portal: 'student',
      body: {
        kind: 'submit_delivery',
        operationId: randomUUID(),
        runId: runIdA1,
        nodeId: n.nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: n.slots[0].slotId, payload: { kind: 'scalar', value: val } }],
        ...(n.nodeId === node1.nodeId ? { companionInk: frozenInkRef } : {}),
      },
    });
    assert.equal(sub.status, 200);
  }

  const submittedRes = await fx.req(`/api/student/assignments/${assignment.id}/submit`, {
    method: 'POST',
    cookie: stuA1.cookie,
    portal: 'student',
    body: { runId: runIdA1 },
  });
  assert.equal(submittedRes.status, 200);
  const submittedBody = (await submittedRes.json()).data;
  // manual_release + on_submit legitimately releases per-question feedback once reviewReleased=true
  assert.equal(submittedBody.view.summary.numerator, 1);
  assert.equal(submittedBody.view.summary.denominator, 2);
  assert.equal(submittedBody.view.nodes[node0.nodeId].feedback.verdictFields.outcome, 'correct');
  assert.equal(submittedBody.view.nodes[node1.nodeId].feedback.verdictFields.outcome, 'incorrect');

  // CR P1-8: Freezing ink AFTER submission MUST fail with 409
  const postSubmitFreeze = await fx.req('/api/kernel/artifacts/freeze', {
    method: 'POST',
    cookie: stuA1.cookie,
    portal: 'student',
    body: { driverKey: 'ownclass.ink@1.0.0', runId: runIdA1, nodeId: node1.nodeId, rawContent: inkDoc },
  });
  assert.equal(postSubmitFreeze.status, 409);

  // M2-06 & M2-08: Register a spec with mode='run_summary_only' && allowPerNodeBreakdown=false
  const engine = fx.server.handle.app.kernel.engine;
  const db = fx.server.handle.app.kernel.store.db;
  const stuA1InternalId = db
    .prepare("SELECT student_id FROM host_students WHERE display_name = 'Student A1'")
    .pluck()
    .get();
  const teacherRow = db
    .prepare("SELECT account_id, namespace_id FROM host_accounts WHERE username = 'teacher_a'")
    .get();
  const teacherNs = teacherRow.namespace_id;
  const summarySpecId = 'exam_summary_only_pr5';
  const asgnSpecId = db.prepare('SELECT spec_id FROM host_assignments WHERE id = ?').pluck().get(assignment.id);
  const sourceSpec = engine
    .exportPersistenceSnapshot()
    .compiledSpecs.find((s) => s.namespaceId === teacherNs && s.specId === asgnSpecId);
  assert.ok(sourceSpec);
  const regSummarySpec = await fx.server.handle.app.kernel.registerSpec(
    {
      namespaceId: teacherNs,
      principalId: teacherRow.account_id,
      principalKind: 'human',
      auditPurpose: 'pr5-m2-06',
      hostMeta: { role: 'teacher' },
    },
    {
      schemaVersion: 1,
      namespaceId: teacherNs,
      specId: summarySpecId,
      version: '1.0.0',
      ephemeral: false,
      nodes: sourceSpec.nodes.map(({ policyOverrides: _po, ...n }) => n),
      ...(sourceSpec.edges ? { edges: sourceSpec.edges } : {}),
      defaultPolicies: {
        ...sourceSpec.defaultPolicies,
        feedback: {
          ...sourceSpec.defaultPolicies.feedback,
          mode: 'run_summary_only',
          allowPerNodeBreakdown: false,
        },
      },
      lockedPolicyKeys: sourceSpec.lockedPolicyKeys,
      startRunOverridableKeys: sourceSpec.startRunOverridableKeys,
      maxDisclosableAssetKeys: sourceSpec.resolvedMaxDisclosableAssetKeys,
    },
  );
  assert.equal(regSummarySpec.ok, true, regSummarySpec.ok ? '' : JSON.stringify(regSummarySpec.error));

  const summaryStartRes = await fx.req('/api/kernel/runs', {
    method: 'POST',
    cookie: stuA1.cookie,
    portal: 'student',
    body: {
      operationId: randomUUID(),
      spec: { kind: 'registered', specId: summarySpecId, specVersion: '1.0.0' },
    },
  });
  assert.equal(summaryStartRes.status, 200);
  const summaryRunId = (await summaryStartRes.json()).value.run.runId;

  let lastCmdView;
  for (const [n, val] of [
    [node0, 'A'],
    [node1, '999'],
  ]) {
    const sub = await fx.req(`/api/kernel/runs/${summaryRunId}/commands`, {
      method: 'POST',
      cookie: stuA1.cookie,
      portal: 'student',
      body: {
        kind: 'submit_delivery',
        operationId: randomUUID(),
        runId: summaryRunId,
        nodeId: n.nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: n.slots[0].slotId, payload: { kind: 'scalar', value: val } }],
      },
    });
    assert.equal(sub.status, 200);
    lastCmdView = (await sub.json()).value.view;
  }
  assert.equal(lastCmdView.runCompleted, true);
  assert.equal(lastCmdView.summary.numerator, 1);
  assert.equal(lastCmdView.summary.denominator, 2);
  assert.equal(lastCmdView.nodes[node0.nodeId].feedback, undefined);
  assert.equal(lastCmdView.nodes[node1.nodeId].feedback, undefined);

  // M2-06 verification on /view and /bootstrap: Student A1 sees total score summary (1/2) but ZERO per-node feedback/answer/solution
  const stuViewAfter = (
    await (await fx.req(`/api/kernel/runs/${summaryRunId}/view`, { cookie: stuA1.cookie, portal: 'student' })).json()
  ).value;
  assert.equal(stuViewAfter.summary.numerator, 1);
  assert.equal(stuViewAfter.summary.denominator, 2);
  assert.equal(stuViewAfter.nodes[node0.nodeId].feedback, undefined);
  assert.equal(stuViewAfter.nodes[node1.nodeId].feedback, undefined);
  assert.doesNotMatch(JSON.stringify(stuViewAfter), /机密解析|基础加法解析/);

  const stuBootAfter = (
    await (await fx.req(`/api/kernel/runs/${summaryRunId}/bootstrap`, { cookie: stuA1.cookie, portal: 'student' })).json()
  ).value;
  assert.equal(stuBootAfter.initialView.summary.numerator, 1);
  assert.equal(stuBootAfter.initialView.nodes[node0.nodeId].feedback, undefined);
  assert.equal(stuBootAfter.initialView.nodes[node1.nodeId].feedback, undefined);
  assert.equal(stuBootAfter.historicalReview, undefined);
  assert.doesNotMatch(JSON.stringify(stuBootAfter), /机密解析|基础加法解析/);

  // Class teacher A still sees full per-question feedback on /view
  const teacherViewAfter = (
    await (await fx.req(`/api/kernel/runs/${summaryRunId}/view`, { cookie: teacherACookie, portal: 'teacher' })).json()
  ).value;
  assert.equal(teacherViewAfter.nodes[node0.nodeId].feedback.verdictFields.outcome, 'correct');
  assert.equal(teacherViewAfter.nodes[node1.nodeId].feedback.verdictFields.outcome, 'incorrect');

  // M2-08: queryLearnerFacts without read:verdicts_raw filters unreleased/run_summary_only(!allowPerNodeBreakdown) verdicts & skips erasing runs
  const m208Engine = new TransactionalKernelEngine({
    clock: fx.clock,
    guard: new DefaultGuard({
      resolveGrant: async ({ actor }) => ({
        capabilities: new Set(
          actor.hostMeta?.raw
            ? ['read:learner_history', 'read:verdicts_raw']
            : ['read:learner_history', 'read:verdicts_gated'],
        ),
        readableNamespaces: [teacherNs],
      }),
    }),
  });
  m208Engine.hydrateFromPersistenceSnapshot(engine.exportPersistenceSnapshot());

  const gatedHistory = await m208Engine.queryLearnerFacts(
    {
      namespaceId: teacherNs,
      principalId: 'delegated_reader',
      principalKind: 'agent',
      auditPurpose: 'test-m2-08',
      hostMeta: { raw: false },
    },
    { learnerId: stuA1InternalId, limit: 100 },
  );
  assert.equal(gatedHistory.ok, true);
  assert.equal(
    gatedHistory.value.facts.some((f) => f.kind === 'verdict' && f.runId === summaryRunId),
    false,
    'M2-08: queryLearnerFacts without read:verdicts_raw must filter run_summary_only && allowPerNodeBreakdown=false verdicts',
  );
  assert.equal(
    gatedHistory.value.facts.some((f) => f.kind === 'verdict' && f.runId === runIdA1),
    true,
    'released manual_release assignment verdicts remain readable in learner history',
  );

  const rawHistory = await m208Engine.queryLearnerFacts(
    {
      namespaceId: teacherNs,
      principalId: 'raw_reader',
      principalKind: 'human',
      auditPurpose: 'test-m2-08-raw',
      hostMeta: { raw: true },
    },
    { learnerId: stuA1InternalId, limit: 100 },
  );
  assert.equal(rawHistory.ok, true);
  assert.equal(
    rawHistory.value.facts.some((f) => f.kind === 'verdict' && f.runId === summaryRunId),
    true,
    'queryLearnerFacts with read:verdicts_raw sees raw verdicts',
  );

  // M2-01: Interactive lesson allows legitimate 'hint' (200) and blocks 'reveal' (403)
  const lessonMd = [
    '---',
    'kind: lesson',
    'title: PR5 互动讲练课',
    'unit: pr5_lesson_unit',
    '---',
    '',
    '# PR5 互动讲练课',
    '',
    '先阅读概念再练习。',
    '',
    '::::question{id=lq1 type=solve difficulty=1}',
    '计算 5 + 6。',
    ':::hint',
    '凑十法：5 + 5 + 1。',
    ':::',
    ':::answer',
    '11',
    ':::',
    '::::',
    '',
  ].join('\n');
  const lessonImp = await (
    await fx.req('/api/teacher/import/commit', {
      method: 'POST',
      cookie: teacherACookie,
      portal: 'teacher',
      body: { filename: 'lesson.md', markdown: lessonMd },
    })
  ).json();
  const lessonLectureId = db
    .prepare("SELECT id FROM host_library_lectures WHERE namespace_id = ? AND kind = 'lesson' ORDER BY updated_at DESC LIMIT 1")
    .pluck()
    .get(teacherNs);

  // Also import a private unpublished lecture to test learning-context/resolve IDOR
  const secretLectureMd = '---\nkind: lecture\ntitle: 未公开绝密讲义标题\n---\n\n# 未公开绝密讲义标题\n\n机密正文内容。\n';
  await fx.req('/api/teacher/import/commit', {
    method: 'POST',
    cookie: teacherACookie,
    portal: 'teacher',
    body: { filename: 'secret-lec.md', markdown: secretLectureMd },
  });
  const secretLectureId = db
    .prepare("SELECT id FROM host_library_lectures WHERE namespace_id = ? AND title = '未公开绝密讲义标题' LIMIT 1")
    .pluck()
    .get(teacherNs);
  assert.ok(lessonLectureId && secretLectureId && lessonImp.ok);

  const course = (
    await (
      await fx.req('/api/teacher/courses', {
        method: 'POST',
        cookie: teacherACookie,
        portal: 'teacher',
        body: { name: 'PR5 正式课程' },
      })
    ).json()
  ).data;
  await fx.req(`/api/teacher/courses/${course.id}/members`, {
    method: 'POST',
    cookie: teacherACookie,
    portal: 'teacher',
    body: { studentIds: [stuA1.id] },
  });
  await fx.req(`/api/teacher/courses/${course.id}/items`, {
    method: 'POST',
    cookie: teacherACookie,
    portal: 'teacher',
    body: { items: [{ kind: 'lecture', refId: lessonLectureId }], visible: true },
  });
  // Add secretLectureId as HIDDEN (visible: false) in the same course
  await fx.req(`/api/teacher/courses/${course.id}/items`, {
    method: 'POST',
    cookie: teacherACookie,
    portal: 'teacher',
    body: { items: [{ kind: 'lecture', refId: secretLectureId }], visible: false },
  });

  // IDOR #1: Student A1 (course member, but item hidden) and Student A2 (non-member) probing secretLectureId get 404 without title leak
  for (const probeStu of [stuA1, stuA2]) {
    const probeRes = await fx.req('/api/student/learning-context/resolve', {
      method: 'POST',
      cookie: probeStu.cookie,
      portal: 'student',
      body: { kind: 'lecture', lectureId: secretLectureId, courseId: course.id },
    });
    assert.equal(probeRes.status, 404);
    assert.doesNotMatch(await probeRes.text(), /未公开绝密讲义标题/);
  }

  // Visible lesson lecture resolves 200 for enrolled Student A1, and 404 for non-member Student A2
  assert.equal(
    (
      await fx.req('/api/student/learning-context/resolve', {
        method: 'POST',
        cookie: stuA1.cookie,
        portal: 'student',
        body: { kind: 'lecture', lectureId: lessonLectureId },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fx.req('/api/student/learning-context/resolve', {
        method: 'POST',
        cookie: stuA2.cookie,
        portal: 'student',
        body: { kind: 'lecture', lectureId: lessonLectureId },
      })
    ).status,
    404,
  );

  // Start lesson attempt -> hint returns 200, reveal is rejected (403), and attempt learning-context/resolve populates lectureId!
  const lessonOpen = (
    await (
      await fx.req(`/api/student/lectures/${lessonLectureId}/lesson/attempt?courseId=${course.id}`, {
        method: 'POST',
        cookie: stuA1.cookie,
        portal: 'student',
        body: {},
      })
    ).json()
  ).data;
  const lessonBoot = (
    await (await fx.req(`/api/kernel/runs/${lessonOpen.runId}/bootstrap`, { cookie: stuA1.cookie, portal: 'student' })).json()
  ).value;
  const lessonNodeId = lessonBoot.spec.nodes[0].nodeId;

  const hintOk = await fx.req(`/api/kernel/runs/${lessonOpen.runId}/commands`, {
    method: 'POST',
    cookie: stuA1.cookie,
    portal: 'student',
    body: {
      kind: 'record_observation',
      operationId: randomUUID(),
      runId: lessonOpen.runId,
      nodeId: lessonNodeId,
      observationType: 'hint',
      meta: { source: 'student_workspace' },
    },
  });
  assert.equal(hintOk.status, 200);
  assert.match(JSON.stringify((await hintOk.json()).value.view.nodes[lessonNodeId].feedback?.assets), /凑十法/);

  const revealBlocked = await fx.req(`/api/kernel/runs/${lessonOpen.runId}/commands`, {
    method: 'POST',
    cookie: stuA1.cookie,
    portal: 'student',
    body: {
      kind: 'record_observation',
      operationId: randomUUID(),
      runId: lessonOpen.runId,
      nodeId: lessonNodeId,
      observationType: 'reveal',
      meta: {},
    },
  });
  assert.equal(revealBlocked.status, 403);

  const resolvedLessonAttemptCtx = (
    await (
      await fx.req('/api/student/learning-context/resolve', {
        method: 'POST',
        cookie: stuA1.cookie,
        portal: 'student',
        body: { kind: 'question', attemptId: lessonOpen.attemptId, questionId: 'lq1', surface: 'lesson' },
      })
    ).json()
  ).data;
  assert.equal(resolvedLessonAttemptCtx.content.lectureId, lessonLectureId);
  assert.equal(resolvedLessonAttemptCtx.content.titles.lecture, 'PR5 互动讲练课');

  // IDOR #2: GET /blobs/media/:filename enforces tenant namespace isolation (404 across tenants, even if forged in markdown)
  const form = new FormData();
  form.set('file', new File([TINY_PNG], 'secret-diagram.png', { type: 'image/png' }));
  const mediaUp = await fx.req('/api/teacher/media', {
    method: 'POST',
    cookie: teacherACookie,
    portal: 'teacher',
    body: form,
  });
  assert.equal(mediaUp.status, 201);
  const mediaSrc = (await mediaUp.json()).data.src; // blobs/media/<sha256>.png
  assert.equal((await fx.req('/' + mediaSrc, { cookie: teacherACookie })).status, 200);
  assert.equal((await fx.req('/' + mediaSrc, { cookie: stuA1.cookie })).status, 200);
  assert.equal((await fx.req('/' + mediaSrc, { cookie: teacherBCookie })).status, 404);
  assert.equal((await fx.req('/' + mediaSrc, { cookie: stuB1.cookie })).status, 404);

  // Even if Teacher B imports markdown mentioning mediaSrc, Teacher B STILL gets 404!
  await fx.req('/api/teacher/import/commit', {
    method: 'POST',
    cookie: teacherBCookie,
    portal: 'teacher',
    body: { filename: 'forged.md', markdown: `---\nkind: lecture\ntitle: Forged\n---\n\n# Forged\n\n::image{src="${mediaSrc}"}\n` },
  });
  assert.equal((await fx.req('/' + mediaSrc, { cookie: teacherBCookie })).status, 404);

  // IDOR #3: Cognitive trails & media/pin endpoints enforce host authorizeLearningRead/Write & artifact-to-run association
  const openA2 = (
    await (
      await fx.req(`/api/student/assignments/${assignment.id}/attempt`, {
        method: 'POST',
        cookie: stuA2.cookie,
        portal: 'student',
        body: {},
      })
    ).json()
  ).data;
  // Student A2 CANNOT pin Student A1's frozenInkRef to Student A2's run, nor query Student A1's artifact pin count via runA2
  const hijackPin = await fx.req('/api/v3/cognitive/media/pin', {
    method: 'POST',
    cookie: stuA2.cookie,
    portal: 'student',
    body: {
      artifactId: frozenInkRef.artifactId,
      revision: frozenInkRef.revision,
      runId: openA2.runId,
      contentHash: frozenInkRef.contentHash,
    },
  });
  assert.equal(hijackPin.status, 403);

  const hijackPinRead = await fx.req(
    `/api/v3/cognitive/media/pins/${frozenInkRef.artifactId}/${frozenInkRef.revision}?runId=${openA2.runId}`,
    { cookie: stuA2.cookie, portal: 'student' },
  );
  assert.equal(hijackPinRead.status, 403);

  // Remove Student A2 from assignment -> trails PUT and media/pin POST/DELETE on openA2.runId MUST be rejected with 403
  await fx.req(`/api/teacher/assignments/${assignment.id}`, {
    method: 'PATCH',
    cookie: teacherACookie,
    portal: 'teacher',
    body: { removeStudentIds: [stuA2.id], confirmStarted: true },
  });
  const revokedTrail = await fx.req('/api/v3/cognitive/trails/trail_revoked', {
    method: 'PUT',
    cookie: stuA2.cookie,
    portal: 'student',
    body: {
      state: 'RUNNING',
      maxLoopVisitsPerNode: 2,
      entries: [{ runId: openA2.runId, nodeId: node0.nodeId, skillVersion: '1.0.0', checkpointDigest: 'sha256:cp' }],
    },
  });
  assert.equal(revokedTrail.status, 403);

  const revokedPin = await fx.req('/api/v3/cognitive/media/pin', {
    method: 'POST',
    cookie: stuA2.cookie,
    portal: 'student',
    body: {
      artifactId: 'art_after_revoke',
      revision: 1,
      runId: openA2.runId,
      contentHash: 'sha256:jcs-v1:afterrevoke',
    },
  });
  assert.equal(revokedPin.status, 403);

  const revokedUnpin = await fx.req(`/api/v3/cognitive/media/pin/${openA2.runId}`, {
    method: 'DELETE',
    cookie: stuA2.cookie,
    portal: 'student',
  });
  assert.equal(revokedUnpin.status, 403);

  const scaffoldBlocked = await fx.req(`/api/kernel/runs/${lessonOpen.runId}/commands`, {
    method: 'POST',
    cookie: stuA1.cookie,
    portal: 'student',
    body: {
      kind: 'record_observation',
      operationId: randomUUID(),
      runId: lessonOpen.runId,
      nodeId: lessonNodeId,
      observationType: 'scaffold_used',
      meta: { scaffoldId: 'unlisted_scaffold' },
    },
  });
  assert.equal(scaffoldBlocked.status, 403);
});

test('PR-5 (4): ISS-09 Run-level and Subject-level erasure completely purge host_question_rubric_reviews, host_wrong_practice_sources, and host_student_ai_tasks', async (t) => {
  const fx = createServerFixture(t);

  const setup = await fx.req('/api/public/teacher/setup', {
    method: 'POST',
    body: { loginName: 'erasure_admin', password: 'Synthetic-Password-123!' },
  });
  const teacherCookie = parseSetCookies(setup).find((c) => c.name === 'tutor_session').pair;

  const stuCr = (
    await (
      await fx.req('/api/teacher/students', {
        method: 'POST',
        cookie: teacherCookie,
        portal: 'teacher',
        body: { displayName: '待擦除学生' },
      })
    ).json()
  ).data;
  const stuLg = await fx.req(`/api/public/s/${encodeURIComponent(stuCr.linkToken)}`);
  const stuCookie = parseSetCookies(stuLg).find((c) => c.name === 'tutor_student_session').pair;

  const md = [
    '---',
    'kind: practice',
    'unit: pr5_erasure_unit',
    'title: 擦除合规单元',
    '---',
    '',
    '::::question{id=eq1 type=choice difficulty=1}',
    '2 + 2 = ?',
    '- [x] 4',
    '- [ ] 5',
    '::::',
    '',
  ].join('\n');
  const unit = (
    await (
      await fx.req('/api/teacher/import/commit', {
        method: 'POST',
        cookie: teacherCookie,
        portal: 'teacher',
        body: { filename: 'erasure.md', markdown: md },
      })
    ).json()
  ).data;

  // Assignment with allowPerQuestionFeedback: true so wrong question enters wrong-book for wrong-practice creation
  const asg = (
    await (
      await fx.req('/api/teacher/assignments', {
        method: 'POST',
        cookie: teacherCookie,
        portal: 'teacher',
        body: {
          operationId: randomUUID(),
          unitIds: [unit.unitId],
          studentIds: [stuCr.student.id],
          answerRelease: 'on_submit',
          allowPerQuestionFeedback: true,
        },
      })
    ).json()
  ).data.assignments[0];

  const openAsg = (
    await (
      await fx.req(`/api/student/assignments/${asg.id}/attempt`, {
        method: 'POST',
        cookie: stuCookie,
        portal: 'student',
        body: {},
      })
    ).json()
  ).data;
  const asgBoot = (
    await (await fx.req(`/api/kernel/runs/${openAsg.runId}/bootstrap`, { cookie: stuCookie, portal: 'student' })).json()
  ).value;
  const asgNode = asgBoot.spec.nodes[0];

  // Submit wrong answer 'B' & submit assignment
  await fx.req(`/api/kernel/runs/${openAsg.runId}/commands`, {
    method: 'POST',
    cookie: stuCookie,
    portal: 'student',
    body: {
      kind: 'submit_delivery',
      operationId: randomUUID(),
      runId: openAsg.runId,
      nodeId: asgNode.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: asgNode.slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }],
    },
  });
  await fx.req(`/api/student/assignments/${asg.id}/submit`, {
    method: 'POST',
    cookie: stuCookie,
    portal: 'student',
    body: { runId: openAsg.runId },
  });

  // Create two wrong-practice runs (wp1 for run-level erasure, wp2 for subject-level erasure)
  const wrongList = (
    await (await fx.req('/api/student/wrong-questions', { cookie: stuCookie, portal: 'student' })).json()
  ).data.questions;
  assert.equal(wrongList.length, 1);

  const wp1 = (
    await (
      await fx.req('/api/student/wrong-practice', {
        method: 'POST',
        cookie: stuCookie,
        portal: 'student',
        body: { questionIds: [wrongList[0].questionId], operationId: randomUUID() },
      })
    ).json()
  ).data;
  // Submit wp1 so we can open wp2
  const wp1Boot = (
    await (await fx.req(`/api/kernel/runs/${wp1.runId}/bootstrap`, { cookie: stuCookie, portal: 'student' })).json()
  ).value;
  await fx.req(`/api/kernel/runs/${wp1.runId}/commands`, {
    method: 'POST',
    cookie: stuCookie,
    portal: 'student',
    body: {
      kind: 'submit_delivery',
      operationId: randomUUID(),
      runId: wp1.runId,
      nodeId: wp1Boot.spec.nodes[0].nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: wp1Boot.spec.nodes[0].slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }],
    },
  });
  await fx.req(`/api/student/wrong-practice/${wp1.runId}/submit`, {
    method: 'POST',
    cookie: stuCookie,
    portal: 'student',
    body: {},
  });

  const wp2 = (
    await (
      await fx.req('/api/student/wrong-practice', {
        method: 'POST',
        cookie: stuCookie,
        portal: 'student',
        body: { questionIds: [wrongList[0].questionId], operationId: randomUUID() },
      })
    ).json()
  ).data;

  const db = fx.server.handle.app.kernel.store.db;
  const ns = db.prepare("SELECT namespace_id FROM host_accounts WHERE username = 'erasure_admin'").pluck().get();
  const internalStudentId = db.prepare('SELECT student_id FROM host_students WHERE namespace_id = ?').pluck().get(ns);

  // Seed host_question_rubric_reviews (self_json + agent_json) and host_student_ai_tasks for wp1 & wp2
  db.exec(`
    CREATE TABLE IF NOT EXISTS host_student_ai_tasks (
      id TEXT PRIMARY KEY,
      namespace_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      run_id TEXT,
      attempt_id TEXT,
      payload_json TEXT NOT NULL
    )
  `);
  const insertRubric = db.prepare(
    'INSERT INTO host_question_rubric_reviews (namespace_id, run_id, node_id, self_json, agent_json, final_json, pending_task_id, updated_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)',
  );
  insertRubric.run(ns, wp1.runId, wp1Boot.spec.nodes[0].nodeId, '{"items":[]}', '{"opinion":"secret1"}', fx.clock.nowIso());
  insertRubric.run(ns, openAsg.runId, asgNode.nodeId, '{"items":[]}', '{"opinion":"secret2"}', fx.clock.nowIso());

  const insertAiTask = db.prepare('INSERT INTO host_student_ai_tasks VALUES (?, ?, ?, ?, ?, ?)');
  insertAiTask.run('task_wp1', ns, internalStudentId, wp1.runId, wp1.attemptId, '{"prompt":"wp1"}');
  insertAiTask.run('task_subj', ns, internalStudentId, null, openAsg.attemptId, '{"prompt":"subj"}');

  const wp1SpecId = fx.server.handle.app.kernel.engine.getRunAnchor(wp1.runId).specId;
  const wp2SpecId = fx.server.handle.app.kernel.engine.getRunAnchor(wp2.runId).specId;
  const learnerOpaqueId = fx.server.handle.app.kernel.engine.getRunAnchor(openAsg.runId).learnerOpaqueId;
  assert.ok(wp1SpecId.startsWith('wrong_') && wp2SpecId.startsWith('wrong_'));
  assert.equal(
    db.prepare('SELECT COUNT(1) FROM host_wrong_practice_sources WHERE namespace_id = ? AND spec_id = ?').pluck().get(ns, wp1SpecId),
    1,
  );

  // 1) Run-level erasure on wp1.runId -> cleans wp1 rubric review, wp1 wrong_practice_sources, and task_wp1
  const runErase = await fx.req('/api/v3/authority/erasure', {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    body: { eraseOpId: 'pr5_erase_run_wp1', scope: { scope: 'run', runId: wp1.runId } },
  });
  assert.equal(runErase.status, 200);
  assert.equal(
    db.prepare('SELECT COUNT(1) FROM host_question_rubric_reviews WHERE namespace_id = ? AND run_id = ?').pluck().get(ns, wp1.runId),
    0,
  );
  assert.equal(
    db.prepare('SELECT COUNT(1) FROM host_wrong_practice_sources WHERE namespace_id = ? AND spec_id = ?').pluck().get(ns, wp1SpecId),
    0,
  );
  assert.equal(
    db.prepare("SELECT COUNT(1) FROM host_student_ai_tasks WHERE id = 'task_wp1'").pluck().get(),
    0,
  );
  // Other run's rows are still present before subject erasure
  assert.equal(
    db.prepare('SELECT COUNT(1) FROM host_question_rubric_reviews WHERE namespace_id = ? AND run_id = ?').pluck().get(ns, openAsg.runId),
    1,
  );
  assert.equal(
    db.prepare('SELECT COUNT(1) FROM host_wrong_practice_sources WHERE namespace_id = ? AND spec_id = ?').pluck().get(ns, wp2SpecId),
    1,
  );

  // 2) Subject-level erasure -> zero residue across ALL target tables
  const subjErase = await fx.req('/api/v3/authority/erasure', {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    body: { eraseOpId: 'pr5_erase_subject', scope: { scope: 'subject', learnerOpaqueId } },
  });
  assert.equal(subjErase.status, 200);

  for (const table of [
    'host_question_rubric_reviews',
    'host_wrong_practice_sources',
    'host_wrong_practice_operations',
    'host_student_ai_tasks',
  ]) {
    const remaining = db.prepare(`SELECT COUNT(1) FROM ${table} WHERE namespace_id = ?`).pluck().get(ns);
    assert.equal(remaining, 0, `${table} must have zero residue after subject erasure`);
  }
});
