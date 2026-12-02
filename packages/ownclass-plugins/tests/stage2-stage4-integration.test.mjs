import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createSessionHostAuthResolver,
  OutboxWrongBookProjector,
  processNextAiEvalJob,
  resolveActorFromCookies,
  RestartableOwnClassKernel,
  STUDENT_SESSION_COOKIE,
  TEACHER_SESSION_COOKIE,
} from '../dist/index.js';

test('Stage 2A: Dual-Cookie Session Bridge enforces teacher/student/personal isolation & expiry fail-closed', async () => {
  const sessions = new Map([
    ['tok_t1', { token: 'tok_t1', subjectType: 'teacher', subjectId: 'teacher_1', namespaceId: 'ns_1', expiresAt: '2026-12-31T00:00:00Z' }],
    ['tok_s1', { token: 'tok_s1', subjectType: 'student', subjectId: 'stu_1', namespaceId: 'ns_1', expiresAt: '2026-12-31T00:00:00Z' }],
    ['tok_exp', { token: 'tok_exp', subjectType: 'student', subjectId: 'stu_2', namespaceId: 'ns_1', expiresAt: '2026-01-01T00:00:00Z' }],
    ['tok_pt', { token: 'tok_pt', subjectType: 'teacher', subjectId: 'p_t1', namespaceId: 'ns_p1', isPersonalAccount: true, expiresAt: '2026-12-31T00:00:00Z' }],
    ['tok_ps', { token: 'tok_ps', subjectType: 'student', subjectId: 'p_s1', namespaceId: 'ns_p1', isPersonalAccount: true, expiresAt: '2026-12-31T00:00:00Z' }],
  ]);
  const store = { findByToken: (t) => sessions.get(t) ?? null };
  const nowIso = '2026-11-24T12:00:00Z';

  // Dual cookies in same browser coexist without overwriting each other
  const dualCookie = `${TEACHER_SESSION_COOKIE}=tok_t1; ${STUDENT_SESSION_COOKIE}=tok_s1`;
  const teacherActor = resolveActorFromCookies({ cookieHeader: dualCookie, portal: 'teacher', sessions: store, nowIso, targetLearnerId: 'stu_1' });
  const studentActor = resolveActorFromCookies({ cookieHeader: dualCookie, portal: 'student', sessions: store, nowIso });
  assert.equal(teacherActor.principalId, 'teacher_1');
  assert.equal(studentActor.principalId, 'stu_1');

  // Expired session -> fail-closed null
  assert.equal(resolveActorFromCookies({ cookieHeader: `${STUDENT_SESSION_COOKIE}=tok_exp`, portal: 'student', sessions: store, nowIso }), null);

  // Personal dual-session requires BOTH valid personal cookies in same namespace
  const personalCookie = `${TEACHER_SESSION_COOKIE}=tok_pt; ${STUDENT_SESSION_COOKIE}=tok_ps`;
  const personalActor = resolveActorFromCookies({ cookieHeader: personalCookie, portal: 'personal', sessions: store, nowIso });
  assert.equal(personalActor.hostMeta.role, 'personal');
  assert.equal(resolveActorFromCookies({ cookieHeader: `${STUDENT_SESSION_COOKIE}=tok_ps`, portal: 'personal', sessions: store, nowIso }), null);

  // Cross-learner grant check denies student accessing another student's run
  const resolver = createSessionHostAuthResolver();
  const deniedGrant = await resolver.resolveGrant({ actor: studentActor, resource: { namespaceId: 'ns_1', learnerId: 'stu_other' } });
  assert.equal(deniedGrant.capabilities.size, 0);
});

test('Stage 2B: RestartableOwnClassKernel supports hot VACUUM INTO backup & in-process restoreFromFile (T4.5)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-backup-'));
  const dbPath = path.join(tmpDir, 'tutor.db');
  const backupPath = path.join(tmpDir, 'backup.db');
  const blobDir = path.join(tmpDir, 'blobs');

  const handle = new RestartableOwnClassKernel({
    databasePath: dbPath,
    blobDir,
    clock: { nowIso: () => '2026-11-24T12:00:00.000Z', monotonicMs: () => 1 },
  });
  const teacher = { namespaceId: 't1', principalId: 't1', principalKind: 'human', learnerId: 's1', auditPurpose: 'bak', hostMeta: { role: 'teacher' } };
  const student = { namespaceId: 't1', principalId: 's1', principalKind: 'human', learnerId: 's1', auditPurpose: 'bak', hostMeta: { role: 'student' } };

  const md = `---
kind: practice
unit: u_bak
title: 备份实测
---

::::question{id=q1 type=choice difficulty=1}
$2+2=?$
- [ ] 3
- [x] 4
::::
`;

  assert.equal((await handle.app.compileAndPublish(teacher, {
    documentKind: 'ownclass.md-dsl', specId: 'spec_bak', specVersion: '1.0.0', presetId: 'instant_practice', source: md,
  })).ok, true);

  const run1 = (await handle.app.kernel.startRun({
    actor: teacher, operationId: 'op-r1', spec: { kind: 'registered', specId: 'spec_bak', specVersion: '1.0.0' },
  })).value.run.runId;

  // Take consistent backup BEFORE run2 is created
  handle.backupToFile(backupPath);
  assert.ok(fs.existsSync(backupPath));

  // Mutate DB after backup (create run2)
  const run2 = (await handle.app.kernel.startRun({
    actor: teacher, operationId: 'op-r2', spec: { kind: 'registered', specId: 'spec_bak', specVersion: '1.0.0' },
  })).value.run.runId;
  assert.equal((await handle.app.kernel.engine.getView(student, run2)).ok, true);

  // Hot-restore in the SAME process (zero process restart!)
  handle.restoreFromFile(backupPath);
  assert.equal(handle.openGeneration, 2);
  assert.equal((await handle.app.kernel.engine.getView(student, run1)).ok, true, 'run1 from backup must survive restore');
  assert.equal((await handle.app.kernel.engine.getView(student, run2)).ok, false, 'run2 created after backup must vanish on restore');

  handle.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Stage 4: AI Async EvalJob Worker (Fencing Token + unscorable fallback) & Outbox WrongBookProjector', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-stage4-'));
  const handle = new RestartableOwnClassKernel({
    databasePath: path.join(tmpDir, 's4.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    clock: { nowIso: () => '2026-11-24T12:00:00.000Z', monotonicMs: () => 1 },
  });
  const teacher = { namespaceId: 't1', principalId: 't1', principalKind: 'human', learnerId: 's1', auditPurpose: 's4', hostMeta: { role: 'teacher' } };
  const student = { namespaceId: 't1', principalId: 's1', principalKind: 'human', learnerId: 's1', auditPurpose: 's4', hostMeta: { role: 'student' } };

  const md = `---
kind: practice
unit: u_ai
title: AI 批改与错题本
---

::::question{id=q_essay type=fill difficulty=3}
简述牛顿第一定律：[[惯性定律]]。
::::
`;

  assert.equal((await handle.app.compileAndPublish(teacher, {
    documentKind: 'ownclass.md-dsl', specId: 'spec_ai', specVersion: '1.0.0', presetId: 'instant_practice', source: md,
  })).ok, true);

  const runId = (await handle.app.kernel.startRun({
    actor: teacher, operationId: 'op-ai-run', spec: { kind: 'registered', specId: 'spec_ai', specVersion: '1.0.0' },
  })).value.run.runId;

  const sub = await handle.app.submitAndAutoGrade(student, {
    kind: 'submit_delivery',
    operationId: 'op-ai-sub',
    runId,
    nodeId: 'q_essay',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '物体会自己停下来' } }],
  });
  assert.equal(sub.ok, true);

  // Enqueue AI subjective grading job & execute via Fencing Token
  const job = handle.app.kernel.enqueueEvalJob({
    runId,
    nodeId: 'q_essay',
    attemptId: sub.value.fact.attemptId,
    triggerDeliveryId: sub.value.fact.factId,
    deliveryWatermarkRunSeq: sub.value.fact.runSeq,
    producesLane: 'auto',
    driverId: 'ownclass.ai-grader',
    driverVersion: '1.0.0',
  });

  const aiRes = await processNextAiEvalJob(
    handle.app,
    job.jobId,
    {
      async gradeSubjective() {
        return { outcome: 'incorrect', score: 0, diagnosticTags: ['misconception_inertia'] };
      },
    },
    { stemMd: '简述牛顿第一定律', studentSummary: '物体会自己停下来' }
  );
  assert.equal(aiRes.ok, true);
  assert.equal(aiRes.value.committed, true);

  // Outbox WrongBookProjector picks up the incorrect verdict incrementally
  const wrongBook = new OutboxWrongBookProjector();
  const sync1 = await wrongBook.sync(handle.app, teacher);
  assert.ok(sync1.processed >= 2);
  assert.equal(wrongBook.listWrongEntries().length, 1);
  assert.deepEqual(wrongBook.listWrongEntries()[0].diagnosticTags, ['misconception_inertia']);

  // Erasing the run emits lifecycle event that automatically removes wrong-book entries
  await handle.app.kernel.eraseRun('t1', runId, 'op-erase-s4');
  await wrongBook.sync(handle.app, teacher);
  assert.equal(wrongBook.listWrongEntries().length, 0);

  handle.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
