import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cloneBlankV3DataDir, openFastV3Server } from '../harness/in-process-v3-server.mjs';
import { captureEnvKey } from './fixtures/expect-compat.mjs';

const ORIGIN = 'http://localhost';
const SECRET_MARKER = 'TOP_SECRET_BLIND_SOLUTION_999';

const BLIND_EXAM_MD = `---
kind: practice
unit: pr11b_rso_unit
title: PR-11b Blind Summary Unit
---

# PR-11b Blind Summary Unit

:::question{id=rso_q1 type=choice}
1 + 1 = ?

- [ ] 1
- [x] 2
- [ ] 3

:::solution
${SECRET_MARKER}_Q1
:::
:::

:::question{id=rso_q2 type=choice}
2 + 2 = ?

- [x] 4
- [ ] 5

:::solution
${SECRET_MARKER}_Q2
:::
:::
`;

function getCookie(setCookies, name) {
  return (setCookies.find((c) => c.startsWith(`${name}=`)) ?? '').split(';')[0] ?? '';
}

test('PR-11b P0-1: run_summary_only (allowPerNodeBreakdown=false) preserves graded run score while sealing wrong-book, notebook, review-facts, grace session view, attempt-review, and AI share', async (t) => {
  const restoreSecret = captureEnvKey('OWNCLASS_SECRET_KEY');
  process.env.OWNCLASS_SECRET_KEY = 'synthetic-pr11b-blind-summary-secret-key';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-pr11b-rso-'));
  cloneBlankV3DataDir(dir, { dbFileName: 'ownclass.db', writeSecretFile: false });

  let now = '2026-12-10T10:00:00.000Z';
  const clock = { nowIso: () => now, monotonicMs: () => Date.parse(now) };
  const server = openFastV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    sharedDir: path.join(dir, 'shared'),
    clock,
    adminPrincipalIds: [],
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    restoreSecret();
  });

  async function req(urlPath, { method = 'GET', cookie = '', portal = '', body } = {}) {
    const headers = { origin: ORIGIN, 'sec-fetch-site': 'same-origin' };
    if (cookie) headers.cookie = cookie;
    if (portal) headers['x-portal'] = portal;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await server.app.request(
      new Request(`${ORIGIN}${urlPath}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, json, cookies: res.headers.getSetCookie?.() ?? [] };
  }

  const setup = await req('/api/public/teacher/setup', {
    method: 'POST',
    body: { loginName: 'pr11b_teacher', password: 'Password123!' },
  });
  assert.equal(setup.status, 201);
  const teacherCookie = getCookie(setup.cookies, 'tutor_session');

  const stuCreate = await req('/api/teacher/students', {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    body: { displayName: 'BlindExamStudent', loginName: 'pr11b_stu', password: 'Password123!' },
  });
  assert.equal(stuCreate.status, 201);
  const studentPublicId = stuCreate.json.data.student.id;

  const stuLogin = await req('/api/public/student/login', {
    method: 'POST',
    body: { loginName: 'pr11b_stu', password: 'Password123!' },
  });
  assert.equal(stuLogin.status, 200);
  const studentCookie = getCookie(stuLogin.cookies, 'tutor_student_session');

  const aiConn = await req('/api/student/ai/connections', {
    method: 'POST',
    cookie: studentCookie,
    portal: 'student',
    body: { channel: 'link', defaultValidHours: 24, isDefault: true },
  });
  assert.equal(aiConn.status, 201);

  const imp = await req('/api/teacher/import/commit', {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    body: { filename: 'pr11b-rso.md', markdown: BLIND_EXAM_MD },
  });
  assert.equal(imp.status, 200);
  const unitId = imp.json.data.unitId;

  const asgnRes = await req('/api/teacher/assignments', {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    body: {
      operationId: randomUUID(),
      title: 'RSO Final Exam',
      unitIds: [unitId],
      studentIds: [studentPublicId],
      answerRelease: 'on_submit',
      allowPerQuestionFeedback: false,
      allowRedo: false,
    },
  });
  assert.equal(asgnRes.status, 201);
  const asgnId = asgnRes.json.data.assignments[0].id;

  const db = server.handle.app.kernel.store.db;
  const engine = server.handle.app.kernel.engine;
  const teacherRow = db.prepare("SELECT account_id, namespace_id FROM host_accounts WHERE role='teacher' LIMIT 1").get();
  const studentRow = db.prepare('SELECT student_id FROM host_students LIMIT 1').get();
  const ns = teacherRow.namespace_id;
  const asgnSpecId = db.prepare('SELECT spec_id FROM host_assignments WHERE id = ?').pluck().get(asgnId);
  const sourceSpec = engine
    .exportPersistenceSnapshot()
    .compiledSpecs.find((s) => s.namespaceId === ns && s.specId === asgnSpecId);

  const rsoSpecId = 'assignment_pr11b_pure_rso';
  const regRes = await server.handle.app.kernel.registerSpec(
    {
      namespaceId: ns,
      principalId: teacherRow.account_id,
      principalKind: 'human',
      auditPurpose: 'pr11b-test',
      hostMeta: { role: 'teacher' },
    },
    {
      schemaVersion: 1,
      namespaceId: ns,
      specId: rsoSpecId,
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
  assert.equal(regRes.ok, true);

  const studentActor = {
    namespaceId: ns,
    principalId: studentRow.student_id,
    learnerId: studentRow.student_id,
    principalKind: 'human',
    auditPurpose: 'pr11b-student',
    hostMeta: { role: 'student' },
  };

  const rsoStart = await server.handle.app.startRun(
    {
      actor: studentActor,
      operationId: `op_rso_${randomUUID().slice(0, 8)}`,
      spec: { kind: 'registered', specId: rsoSpecId, specVersion: '1.0.0' },
      hostAnchor: { containerType: 'assignment', containerId: asgnId },
    },
    (run) => {
      db.prepare(
        `INSERT INTO host_learning_attempts(namespace_id,run_id,student_id,source_type,assignment_id,course_id,unit_id,started_at,submitted_at,attempt_no,feedback_mode)
         VALUES (?,?,?,?,?,?,?,?,NULL,1,'after_attempt')`,
      ).run(ns, run.runId, studentRow.student_id, 'assignment', asgnId, null, unitId, now);
    },
  );
  assert.equal(rsoStart.ok, true);
  const rsoRunId = rsoStart.value.run.runId;
  const [n1, n2] = sourceSpec.nodes;

  // Student answers Q1 wrong ('A') and Q2 right ('A') -> total score = 50, graded!
  await server.handle.app.submitAndAutoGrade(studentActor, {
    kind: 'submit_delivery',
    operationId: randomUUID(),
    runId: rsoRunId,
    nodeId: n1.nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: n1.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
  });
  await server.handle.app.submitAndAutoGrade(studentActor, {
    kind: 'submit_delivery',
    operationId: randomUUID(),
    runId: rsoRunId,
    nodeId: n2.nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: n2.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
  });
  db.prepare('UPDATE host_learning_attempts SET submitted_at = ? WHERE namespace_id = ? AND run_id = ?').run(
    now,
    ns,
    rsoRunId,
  );

  // 1) Student records preserve run-level graded status & total score=50, while answersReleased === false
  const recRes = await req('/api/student/records', { cookie: studentCookie, portal: 'student' });
  assert.equal(recRes.status, 200);
  const rsoRecord = recRes.json.data.records.find((r) => r.runId === rsoRunId);
  assert.ok(rsoRecord, 'RSO attempt must appear in student records');
  assert.equal(rsoRecord.status, 'graded');
  assert.equal(rsoRecord.score, 50);
  assert.equal(rsoRecord.answersReleased, false);

  // 2) Kernel /view, /bootstrap, and host grace session (/assignments/:id/session) strip per-node feedback
  for (const viewEndpoint of [
    `/api/kernel/runs/${rsoRunId}/view`,
    `/api/kernel/runs/${rsoRunId}/bootstrap`,
    `/api/student/assignments/${asgnId}/session`,
  ]) {
    const res = await req(viewEndpoint, { cookie: studentCookie, portal: 'student' });
    assert.equal(res.status, 200, viewEndpoint);
    assert.equal(res.text.includes(SECRET_MARKER), false, `${viewEndpoint} leaked secret solution`);
    const viewObj = res.json?.value?.nodes ?? res.json?.value?.initialView?.nodes ?? res.json?.data?.attempt?.view?.nodes;
    assert.ok(viewObj, `Expected projected nodes on ${viewEndpoint}`);
    assert.equal(viewObj[n1.nodeId]?.feedback, undefined, `${viewEndpoint} n1 feedback must be stripped`);
    assert.equal(viewObj[n2.nodeId]?.feedback, undefined, `${viewEndpoint} n2 feedback must be stripped`);
  }

  // 3) Wrong-question book returns 0 items (neither outcome nor answers/solution leaked)
  const wrongRes = await req('/api/student/wrong-questions', { cookie: studentCookie, portal: 'student' });
  assert.equal(wrongRes.status, 200);
  assert.deepEqual(wrongRes.json.data.questions, []);
  assert.equal(wrongRes.text.includes(SECRET_MARKER), false);

  // 4) review-facts strips outcome & sets canCorrect = false on blind nodes
  const factsRes = await req(`/api/student/attempts/${rsoRecord.attemptId}/review-facts`, {
    cookie: studentCookie,
    portal: 'student',
  });
  assert.equal(factsRes.status, 200);
  assert.equal(factsRes.text.includes(SECRET_MARKER), false);
  const factsList = Array.isArray(factsRes.json.data) ? factsRes.json.data : (factsRes.json.data?.questions ?? []);
  assert.equal(factsList.length, 2);
  for (const nid of [n1.nodeId, n2.nodeId]) {
    assert.equal(factsList.find((q) => q.nodeId === nid)?.canCorrect, false);
  }

  // 5) Direct notebook probe with source key or runId:nodeId never discloses answers/solution
  for (const probeKey of [
    `${rsoRunId}:${n1.nodeId}`,
    ...factsList.map((q) => q.questionKey),
  ]) {
    const nbRes = await req(`/api/student/notebook/${encodeURIComponent(probeKey)}`, {
      cookie: studentCookie,
      portal: 'student',
    });
    assert.equal(nbRes.text.includes(SECRET_MARKER), false, `notebook ${probeKey} leaked solution`);
    if (nbRes.status === 200) {
      assert.equal(nbRes.json?.data?.question?.release ?? null, null);
    }
  }

  // 6) Whole-attempt AI review preview is blocked while answersReleased === false
  const reviewPreview = await req(
    `/api/student/ai/attempt-reviews/preview?attemptId=${encodeURIComponent(rsoRecord.attemptId)}`,
    { cookie: studentCookie, portal: 'student' },
  );
  assert.notEqual(reviewPreview.status, 200);
  assert.equal(reviewPreview.text.includes(SECRET_MARKER), false);

  // 7) Single-question AI task + public share ticket never embeds referenceAnswerMd or solutionMd
  const aiTask = await req('/api/student/ai/tasks', {
    method: 'POST',
    cookie: studentCookie,
    portal: 'student',
    body: {
      attemptId: rsoRecord.attemptId,
      questionId: n1.nodeId,
      channel: 'link',
      question: 'Help me understand the concept',
      materials: { annotation: false, draft: false, formalInk: false },
      mutationId: randomUUID(),
    },
  });
  if (aiTask.status === 201 || aiTask.status === 200) {
    assert.equal(aiTask.text.includes(SECRET_MARKER), false);
    const shareRes = await req(`/api/student/ai/tasks/${aiTask.json.data.id}/share`, {
      method: 'POST',
      cookie: studentCookie,
      portal: 'student',
      body: { validHours: 24 },
    });
    assert.equal(shareRes.text.includes(SECRET_MARKER), false);
    const shareUrl = shareRes.json?.data?.shareUrl ?? shareRes.json?.data?.url ?? '';
    const ticket = shareRes.json?.data?.ticket ?? shareUrl.split('/').at(-1);
    if (ticket) {
      const opened = await req(`/api/public/ai/share/${ticket}`);
      assert.equal(opened.text.includes(SECRET_MARKER), false);
    }
  }

  // 8) Teacher still sees full per-node feedback on /api/kernel/runs/:id/view
  const teacherView = await req(`/api/kernel/runs/${rsoRunId}/view`, {
    cookie: teacherCookie,
    portal: 'teacher',
  });
  assert.equal(teacherView.status, 200);
  assert.notEqual(teacherView.json.value.nodes[n1.nodeId]?.feedback, undefined);

  // 9) Control: manual_release assignment hides wrong-book before release, then populates wrong-book after release (while RSO stays hidden)
  const manualMd = [
    '---',
    'kind: practice',
    'unit: pr11b_manual_control',
    'title: Manual Release Control Unit',
    '---',
    '',
    ':::question{id=man_q1 type=choice}',
    '3 + 3 = ?',
    '',
    '- [x] 6',
    '- [ ] 7',
    '',
    ':::solution',
    'MANUAL_RELEASED_SOLUTION_777',
    ':::',
    ':::',
  ].join('\n');
  const manualImp = await req('/api/teacher/import/commit', {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    body: { filename: 'pr11b-manual.md', markdown: manualMd },
  });
  assert.equal(manualImp.status, 200);

  const manualAsgnRes = await req('/api/teacher/assignments', {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    body: {
      operationId: randomUUID(),
      title: 'Manual Release Control Homework',
      unitIds: [manualImp.json.data.unitId],
      studentIds: [studentPublicId],
      answerRelease: 'after_due',
      dueAt: '2026-12-10T11:00:00.000Z',
      allowPerQuestionFeedback: false,
      allowRedo: false,
    },
  });
  assert.equal(manualAsgnRes.status, 201);
  const manualAsgnId = manualAsgnRes.json.data.assignments[0].id;

  const manualAttempt = await req(`/api/student/assignments/${manualAsgnId}/attempt`, {
    method: 'POST',
    cookie: studentCookie,
    portal: 'student',
    body: {},
  });
  assert.equal(manualAttempt.status, 200);
  const manualRunId = manualAttempt.json.data.runId;
  const manualBoot = await req(`/api/kernel/runs/${manualRunId}/bootstrap`, {
    cookie: studentCookie,
    portal: 'student',
  });
  assert.equal(manualBoot.status, 200);
  for (const mNode of manualBoot.json.value.spec.nodes) {
    const cmdRes = await req(`/api/kernel/runs/${manualRunId}/commands`, {
      method: 'POST',
      cookie: studentCookie,
      portal: 'student',
      body: {
        kind: 'submit_delivery',
        operationId: randomUUID(),
        runId: manualRunId,
        nodeId: mNode.nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: mNode.slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }],
      },
    });
    assert.equal(cmdRes.status, 200);
  }
  const manualSub = await req(`/api/student/assignments/${manualAsgnId}/submit`, {
    method: 'POST',
    cookie: studentCookie,
    portal: 'student',
    body: { runId: manualRunId },
  });
  assert.equal(manualSub.status, 200);

  // Before manual release: wrong-questions remains empty!
  const preReleaseWrong = await req('/api/student/wrong-questions', { cookie: studentCookie, portal: 'student' });
  assert.deepEqual(preReleaseWrong.json.data.questions, []);

  // Clock passes dueAt -> session triggers syncReviewRelease, releasing manual_release wrong question while RSO stays hidden!
  now = '2026-12-10T11:05:00.000Z';
  const relRes = await req(`/api/student/assignments/${manualAsgnId}/session`, {
    cookie: studentCookie,
    portal: 'student',
  });
  assert.equal(relRes.status, 200);

  const postReleaseWrong = await req('/api/student/wrong-questions', { cookie: studentCookie, portal: 'student' });
  assert.equal(postReleaseWrong.status, 200);
  assert.equal(postReleaseWrong.json.data.questions.length, 1);
  assert.match(postReleaseWrong.json.data.questions[0].solutionMd ?? '', /MANUAL_RELEASED_SOLUTION_777/);
  assert.equal(postReleaseWrong.text.includes(SECRET_MARKER), false);
});
