import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { restoreLegacyRunFocus, restoreLegacyQuestionLearning } from '../../apps/server/dist/host-question-learning.js';
import { cloneBlankV3DataDir, openFastV3Server } from '../harness/in-process-v3-server.mjs';

const ORIGIN = 'http://localhost';

const MIXED_UNIT_MD = `---
kind: practice
unit: pra_gov_mixed_unit
title: PR-A 投递与用时治理单元
---

::::question{id=pra_q_choice type=choice difficulty=2 knowledge="函数性质"}
$1 + 1 = ?$

- [x] 2
- [ ] 3
::::

::::question{id=pra_q_subj type=response difficulty=3 knowledge="证明推导"}
简述单调性定义。
::::
`;

const LECTURE_ONLY_MD = `---
kind: lesson
unit: pra_gov_zero_q_lesson
title: PR-A 零题纯讲义
---

# 纯讲义导读

本节仅阅读讲义，不含随堂题。
`;

function getCookie(setCookies, name) {
  return (setCookies.find((c) => c.startsWith(`${name}=`)) ?? '').split(';')[0] ?? '';
}

function unzipPackJson(bytes) {
  const buffer = Buffer.from(bytes);
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65_557); offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  assert.notEqual(eocd, -1);
  const count = buffer.readUInt16LE(eocd + 10);
  let centralOffset = buffer.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i += 1) {
    const method = buffer.readUInt16LE(centralOffset + 10);
    const compressedSize = buffer.readUInt32LE(centralOffset + 20);
    const nameLen = buffer.readUInt16LE(centralOffset + 28);
    const extraLen = buffer.readUInt16LE(centralOffset + 30);
    const commentLen = buffer.readUInt16LE(centralOffset + 32);
    const localOffset = buffer.readUInt32LE(centralOffset + 42);
    const name = buffer.subarray(centralOffset + 46, centralOffset + 46 + nameLen).toString('utf8');
    if (name === 'pack.json') {
      const localNameLen = buffer.readUInt16LE(localOffset + 26);
      const localExtraLen = buffer.readUInt16LE(localOffset + 28);
      const dataOffset = localOffset + 30 + localNameLen + localExtraLen;
      const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);
      const raw = method === 0 ? compressed : zlib.inflateRawSync(compressed);
      return JSON.parse(raw.toString('utf8'));
    }
    centralOffset += 46 + nameLen + extraLen + commentLen;
  }
  assert.fail('pack.json not found in zip');
}

test('PR-A [A1/A2/A4]: post-submit flushed telemetry, draft/0-question/legacy_focus AttemptTime parity, and explicit_blank zero wrong/pending pollution across 5 read surfaces + learning-pack', async (t) => {
  const prevSecret = process.env.OWNCLASS_SECRET_KEY;
  process.env.OWNCLASS_SECRET_KEY = 'synthetic-pra-projection-governance-secret';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-pra-gov-'));
  cloneBlankV3DataDir(dir, { dbFileName: 'ownclass.db', writeSecretFile: false });

  let now = '2026-12-11T09:00:00.000Z';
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
    if (prevSecret === undefined) delete process.env.OWNCLASS_SECRET_KEY;
    else process.env.OWNCLASS_SECRET_KEY = prevSecret;
  });

  async function req(urlPath, { method = 'GET', cookie = '', portal = '', body, binary = false } = {}) {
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
    if (binary) {
      return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, text, json, cookies: res.headers.getSetCookie?.() ?? [] };
  }

  const setup = await req('/api/public/teacher/setup', {
    method: 'POST',
    body: { loginName: 'pra_teacher', password: 'Password123!' },
  });
  assert.equal(setup.status, 201);
  const teacherCookie = getCookie(setup.cookies, 'tutor_session');

  const stuCreate = await req('/api/teacher/students', {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    body: { displayName: 'PR-A Student', loginName: 'pra_stu', password: 'Password123!' },
  });
  assert.equal(stuCreate.status, 201);
  const studentPublicId = stuCreate.json.data.student.id;

  const stuLogin = await req('/api/public/student/login', {
    method: 'POST',
    body: { loginName: 'pra_stu', password: 'Password123!' },
  });
  assert.equal(stuLogin.status, 200);
  const studentCookie = getCookie(stuLogin.cookies, 'tutor_student_session');

  const imp = await req('/api/teacher/import/commit', {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    body: { filename: 'pra-mixed.md', markdown: MIXED_UNIT_MD },
  });
  assert.equal(imp.status, 200);
  const unitId = imp.json.data.unitId;

  const asgnRes = await req('/api/teacher/assignments', {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    body: {
      operationId: randomUUID(),
      title: 'PR-A Blank & Late-Flush Exam',
      unitIds: [unitId],
      studentIds: [studentPublicId],
      answerRelease: 'on_submit',
      allowPerQuestionFeedback: true,
      allowRedo: true,
    },
  });
  assert.equal(asgnRes.status, 201);
  const asgnId = asgnRes.json.data.assignments[0].id;

  // Register an amend/retry-enabled clone of the instant assignment spec so we exercise BOTH:
  // (a) multi-attempt clear-to-blank on Q1 ([Attempt1(scalar('B')), Attempt2(explicit_blank)]), and
  // (b) intra-attempt amend-to-blank on Q2 ([Delivery1(scalar('半句草稿')), Delivery2(explicit_blank)]).
  const db = server.handle.app.kernel.store.db;
  const teacherRow = db.prepare("SELECT namespace_id, account_id FROM host_accounts WHERE role='teacher' LIMIT 1").get();
  const teacherActor = {
    namespaceId: teacherRow.namespace_id,
    principalId: teacherRow.account_id,
    principalKind: 'human',
    auditPurpose: 'pra-amend-test',
    hostMeta: { role: 'teacher' },
  };
  const origAsgnRow = db.prepare('SELECT spec_id, spec_version FROM host_assignments WHERE namespace_id=? AND id=?').get(teacherRow.namespace_id, asgnId);
  const persisted = server.handle.app.kernel.engine.exportPersistenceSnapshot();
  const origSpec = persisted.compiledSpecs.find(
    (s) => s.namespaceId === teacherRow.namespace_id && s.specId === origAsgnRow.spec_id && s.version === origAsgnRow.spec_version,
  );
  assert.ok(origSpec);
  const amendSpecId = `assignment_${asgnId}_instant_2_0_0`;
  const amendSpecVersion = '2.0.0';
  const regRes = await server.handle.app.kernel.registerSpec(teacherActor, {
    ...origSpec,
    specId: amendSpecId,
    version: amendSpecVersion,
    defaultPolicies: {
      ...origSpec.defaultPolicies,
      reveal: {
        ...origSpec.defaultPolicies.reveal,
        allowHintBeforeSubmit: true,
        allowedScaffolds: ['hint'],
      },
      feedback: {
        ...origSpec.defaultPolicies.feedback,
        mode: 'progressive',
        allowPerNodeBreakdown: true,
        progressiveHintAssetKeys: [],
        onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
      },
      retry: {
        ...origSpec.defaultPolicies.retry,
        maxAttempts: 2,
        lockOn: ['correct'],
        allowAmendOnIncomplete: true,
        maxAmendmentsPerAttempt: 2,
        allowPostRevealPractice: true,
      },
      rollup: {
        ...origSpec.defaultPolicies.rollup,
        attemptAggregation: 'latest_attempt',
      },
    },
  });
  assert.equal(regRes.ok, true, regRes.ok ? '' : JSON.stringify(regRes.error));
  db.prepare('UPDATE host_assignments SET spec_id=?, spec_version=? WHERE namespace_id=? AND id=?').run(amendSpecId, amendSpecVersion, teacherRow.namespace_id, asgnId);
  db.prepare('DELETE FROM host_assignment_specs WHERE namespace_id=? AND assignment_id=?').run(teacherRow.namespace_id, asgnId);
  db.prepare('INSERT INTO host_assignment_specs(namespace_id, spec_id, assignment_id) VALUES (?, ?, ?)').run(teacherRow.namespace_id, amendSpecId, asgnId);
  db.prepare(
    `INSERT INTO host_assignment_question_origins
       (namespace_id,spec_id,spec_version,node_id,unit_id,unit_title,question_id,source_spec_id,source_spec_version,source_revision,public_digest)
     SELECT namespace_id, ?, ?, node_id, unit_id, unit_title, question_id, source_spec_id, source_spec_version, source_revision, public_digest
       FROM host_assignment_question_origins WHERE namespace_id=? AND spec_id=? AND spec_version=?`,
  ).run(amendSpecId, amendSpecVersion, teacherRow.namespace_id, origAsgnRow.spec_id, origAsgnRow.spec_version);

  // Start attempt at 09:00:00Z
  const started = await req(`/api/student/assignments/${asgnId}/attempt`, {
    method: 'POST',
    cookie: studentCookie,
    portal: 'student',
    body: { workflowVersion: 1, feedbackMode: 'per_question' },
  });
  assert.equal(started.status, 200);
  const runId = started.json.data.runId;
  const boot = await req(`/api/kernel/runs/${runId}/bootstrap`, {
    cookie: studentCookie,
    portal: 'student',
  });
  const [nChoice, nSubj] = boot.json.value.spec.nodes;

  // Draft record must omit time (undefined) so student records card never prints "用时无可用记录"
  const draftRecRes = await req('/api/student/records', { cookie: studentCookie, portal: 'student' });
  const draftRec = draftRecRes.json.data.records.find((r) => r.runId === runId);
  assert.equal(draftRec.status, 'draft');
  assert.equal(draftRec.time, undefined);

  // Q1 (choice): submit wrong answer 'B' on attempt 1, then clear to explicit_blank on attempt 2
  now = '2026-12-11T09:00:08.000Z';
  const sub1 = await req(`/api/kernel/runs/${runId}/commands`, {
    method: 'POST',
    cookie: studentCookie,
    portal: 'student',
    body: {
      kind: 'submit_delivery',
      operationId: randomUUID(),
      runId,
      nodeId: nChoice.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: nChoice.slots[0].slotId, payload: { kind: 'scalar', value: 'B' } }],
    },
  });
  assert.equal(sub1.status, 200);

  const retryBlank = await req(`/api/kernel/runs/${runId}/commands`, {
    method: 'POST',
    cookie: studentCookie,
    portal: 'student',
    body: {
      kind: 'submit_delivery',
      operationId: randomUUID(),
      runId,
      nodeId: nChoice.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 1 },
      entries: [{ slotId: nChoice.slots[0].slotId, payload: { kind: 'explicit_blank' } }],
    },
  });
  assert.equal(retryBlank.status, 200, JSON.stringify({ view: sub1.json.value.view.nodes[nChoice.nodeId], err: retryBlank.json }));

  // Q2 (subjective): submit scalar('草稿半句'), receive auto 'incomplete' so amend opens, then amend to explicit_blank ([scalar, explicit_blank])
  const sub2First = await req(`/api/kernel/runs/${runId}/commands`, {
    method: 'POST',
    cookie: studentCookie,
    portal: 'student',
    body: {
      kind: 'submit_delivery',
      operationId: randomUUID(),
      runId,
      nodeId: nSubj.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: nSubj.slots[0].slotId, payload: { kind: 'scalar', value: '草稿半句' } }],
    },
  });
  assert.equal(sub2First.status, 200, JSON.stringify({ slots: nSubj.slots, err: sub2First.json }));
  const subjAttemptId = sub2First.json.value.fact.attemptId;
  const subjFirstDelivId = sub2First.json.value.fact.factId;
  const incVerdict = await server.handle.app.kernel.executeCommand(teacherActor, {
    kind: 'record_verdict',
    operationId: randomUUID(),
    runId,
    action: 'assert',
    target: {
      scope: 'slot',
      deliveryId: subjFirstDelivId,
      slotId: nSubj.slots[0].slotId,
      unitId: 'rubric-check',
    },
    lane: 'auto',
    expectedRevision: 0,
    outcome: 'incomplete',
  });
  assert.equal(incVerdict.ok, true);

  const sub2 = await req(`/api/kernel/runs/${runId}/commands`, {
    method: 'POST',
    cookie: studentCookie,
    portal: 'student',
    body: {
      kind: 'submit_delivery',
      operationId: randomUUID(),
      runId,
      nodeId: nSubj.nodeId,
      attemptIntent: { mode: 'continue', attemptId: subjAttemptId },
      entries: [
        {
          slotId: nSubj.slots[0].slotId,
          payload: { kind: 'explicit_blank' },
          amendsDeliveryId: subjFirstDelivId,
        },
      ],
    },
  });
  assert.equal(sub2.status, 200);
  assert.equal(
    sub2.json.value.view.nodes[nSubj.nodeId].attempts[0].deliveries.length,
    2,
    'subjective attempt holds intra-attempt [scalar, explicit_blank]',
  );

  // Submit whole assignment at 09:00:25Z
  now = '2026-12-11T09:00:25.000Z';
  const submitRes = await req(`/api/student/assignments/${asgnId}/submit`, {
    method: 'POST',
    cookie: studentCookie,
    portal: 'student',
    body: { runId },
  });
  assert.equal(submitRes.status, 200);

  // Late post-submit telemetry flush arrives 800ms AFTER submittedAt (09:00:25.800Z)!
  // Q1 focused [00s..15s] = 15s, Q2 focused [15s..25s] closed by 'submit' at 25s = 10s -> total 25s!
  now = '2026-12-11T09:00:25.800Z';
  const telRes = await req('/api/kernel/telemetry', {
    method: 'POST',
    cookie: studentCookie,
    portal: 'student',
    body: {
      events: [
        { runId, nodeId: nChoice.nodeId, eventType: 'question_focus', clientAt: '2026-12-11T09:00:00.000Z', payload: {} },
        { runId, nodeId: nChoice.nodeId, eventType: 'question_blur', clientAt: '2026-12-11T09:00:15.000Z', payload: {} },
        { runId, nodeId: nSubj.nodeId, eventType: 'question_focus', clientAt: '2026-12-11T09:00:15.000Z', payload: {} },
        { runId, nodeId: nSubj.nodeId, eventType: 'submit', clientAt: '2026-12-11T09:00:25.000Z', payload: {} },
      ],
    },
  });
  assert.equal(telRes.status, 200);

  // 1) Student records & attempt /context parity
  const recRes = await req('/api/student/records', { cookie: studentCookie, portal: 'student' });
  const settledRec = recRes.json.data.records.find((r) => r.runId === runId);
  assert.equal(settledRec.status, 'graded', 'blank subjective must not demote settled attempt to submitted');
  assert.equal(settledRec.wrongCount, 0);
  assert.equal(settledRec.unansweredCount, 2);
  assert.equal(settledRec.pendingCount, 0);
  assert.equal(settledRec.resultCounts.wrongCount, 0);
  assert.equal(settledRec.resultCounts.unansweredCount, 2);
  assert.deepEqual(settledRec.time, {
    metric: 'question_activity_sealed',
    version: 1,
    memberCount: 2,
    knownCount: 2,
    unknownCount: 0,
    knownActiveSec: 25,
    knownObservedSec: 25,
    activeSec: 25,
    observedSec: 25,
  });

  const ctxRes = await req(`/api/student/attempts/${settledRec.attemptId}/context`, {
    cookie: studentCookie,
    portal: 'student',
  });
  assert.equal(ctxRes.status, 200);
  assert.deepEqual(ctxRes.json.data.time, settledRec.time);
  assert.equal(ctxRes.json.data.questionFacts.length, 2);
  assert.deepEqual(ctxRes.json.data.questionFacts[0].time, {
    metric: 'question_activity_sealed',
    version: 1,
    value: { state: 'available', activeSec: 15, observedSec: 15, actions: 0, viewed: true },
  });
  assert.deepEqual(ctxRes.json.data.questionFacts[1].time, {
    metric: 'question_activity_sealed',
    version: 1,
    value: { state: 'available', activeSec: 10, observedSec: 10, actions: 0, viewed: true },
  });

  // 2) review-facts reports canCorrect: false on both blank items, and wrong-book is empty
  const factsRes = await req(`/api/student/attempts/${settledRec.attemptId}/review-facts`, {
    cookie: studentCookie,
    portal: 'student',
  });
  assert.equal(factsRes.status, 200);
  assert.ok(factsRes.json.data.questions.every((q) => q.canCorrect === false));

  const wrongBookRes = await req('/api/student/wrong-questions?includeResolved=true', {
    cookie: studentCookie,
    portal: 'student',
  });
  assert.deepEqual(wrongBookRes.json.data.questions, []);

  // 3) Teacher attempt list, detail (preserving D4 finalCorrect), analytics, and learning-pack export parity
  const tListRes = await req('/api/teacher/attempts', { cookie: teacherCookie, portal: 'teacher' });
  const tCard = tListRes.json.data.attempts.find((a) => a.runId === runId);
  assert.deepEqual(tCard.time, settledRec.time);
  assert.equal(tCard.wrongCount, 0);
  assert.equal(tCard.pendingCount, 0);

  const tDetailRes = await req(`/api/teacher/attempts/${settledRec.attemptId}`, {
    cookie: teacherCookie,
    portal: 'teacher',
  });
  assert.deepEqual(tDetailRes.json.data.time, settledRec.time);
  assert.equal(tDetailRes.json.data.wrongCount, 0);
  assert.equal(tDetailRes.json.data.notDoneCount, 2);
  assert.equal(tDetailRes.json.data.pendingCount, 0);
  // D4 contract preserved: auto-graded blank choice has finalCorrect === false, unscored blank subjective has finalCorrect === null
  assert.equal(tDetailRes.json.data.questions[0].finalCorrect, false);
  assert.equal(tDetailRes.json.data.questions[0].answered, false);
  assert.equal(tDetailRes.json.data.questions[1].finalCorrect, null);
  assert.equal(tDetailRes.json.data.questions[1].answered, false);

  const analyticsQRes = await req('/api/teacher/analytics/questions?days=all', {
    cookie: teacherCookie,
    portal: 'teacher',
  });
  assert.equal(analyticsQRes.status, 200);
  for (const qRow of analyticsQRes.json.data.questions) {
    assert.equal(qRow.wrongCount, 0, 'blank items must not pollute analytics question wrongCount');
    assert.equal(qRow.pendingCount, 0, 'blank items must not pollute analytics question pendingCount');
  }

  now = '2026-12-11T09:01:00.000Z';
  const packZip = await req('/api/teacher/export/learning-pack', {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    binary: true,
    body: {
      scope: { studentIds: [studentPublicId], assignmentId: asgnId, days: 'all' },
      modules: { summaries: true, responses: true, traces: true },
      goal: 'diagnose-weakness',
    },
  });
  assert.equal(packZip.status, 200);
  const pack = unzipPackJson(packZip.bytes);
  assert.equal(pack.attempts.summaries[0].status, 'graded');
  assert.equal(pack.attempts.summaries[0].wrongCount, 0);
  assert.equal(pack.attempts.summaries[0].pendingCount, 0);
  assert.deepEqual(pack.attempts.summaries[0].time, settledRec.time);
  assert.deepEqual(pack.traces.questions[0].time, ctxRes.json.data.questionFacts[0].time);
  assert.equal(pack.summary.overall.pendingCount, 0);
  assert.equal(pack.summary.overall.judgedCount, 0);

  // 4) V2 legacy_focus run preserves legacy_focus without mixing sealed activity metric
  const ns = teacherRow.namespace_id;
  restoreLegacyRunFocus(db, ns, runId, 42);
  restoreLegacyQuestionLearning(
    db,
    { namespaceId: ns, runId, nodeId: nChoice.nodeId },
    { activeSec: 27, changeCount: 1, studentFlag: null },
  );
  const legacyRecRes = await req('/api/student/records', { cookie: studentCookie, portal: 'student' });
  const legacyRec = legacyRecRes.json.data.records.find((r) => r.runId === runId);
  assert.deepEqual(legacyRec.time, { metric: 'legacy_focus', version: null, activeSec: 42 });
  const legacyCtxRes = await req(`/api/student/attempts/${settledRec.attemptId}/context`, {
    cookie: studentCookie,
    portal: 'student',
  });
  assert.deepEqual(legacyCtxRes.json.data.time, { metric: 'legacy_focus', version: null, activeSec: 42 });
  assert.deepEqual(legacyCtxRes.json.data.questionFacts[0].time, {
    metric: 'legacy_focus',
    version: null,
    activeSec: 27,
  });
  assert.equal(legacyCtxRes.json.data.questionFacts[1].time, undefined);

  // 5) 0-question lesson attempt settles with time === undefined (never 0s vs null mismatch)
  const courseRes = await req('/api/teacher/courses', {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    body: { name: 'PR-A Zero-Q Course' },
  });
  const courseId = courseRes.json.data.id;
  await req(`/api/teacher/courses/${courseId}/members`, {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    body: { studentIds: [studentPublicId] },
  });
  const impLesson = await req('/api/teacher/import/commit', {
    method: 'POST',
    cookie: teacherCookie,
    portal: 'teacher',
    body: { filename: 'pra-zero-q.md', markdown: LECTURE_ONLY_MD },
  });
  if (impLesson.status === 200 && impLesson.json?.data?.unitId) {
    const zUnitId = impLesson.json.data.unitId;
    await req(`/api/teacher/courses/${courseId}/items`, {
      method: 'POST',
      cookie: teacherCookie,
      portal: 'teacher',
      body: { items: [{ kind: 'unit', refId: zUnitId }] },
    });
    const zStart = await req(`/api/student/courses/${courseId}/units/${zUnitId}/attempt`, {
      method: 'POST',
      cookie: studentCookie,
      portal: 'student',
      body: {},
    });
    if (zStart.status === 200) {
      const zRunId = zStart.json.data.runId;
      await req(`/api/student/courses/${courseId}/units/${zUnitId}/submit`, {
        method: 'POST',
        cookie: studentCookie,
        portal: 'student',
        body: { runId: zRunId },
      });
      const zRecs = await req('/api/student/records', { cookie: studentCookie, portal: 'student' });
      const zRec = zRecs.json.data.records.find((r) => r.runId === zRunId);
      assert.ok(zRec);
      assert.equal(zRec.time, undefined);
    }
  }
});
