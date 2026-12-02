import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { isValidOutboxEnvelopeV2 } from '@learning-kernel/runtime';
import {
  ScopeKeySchema,
  evaluateProjectionAcceptance,
  selectSubmissionPlan,
} from '@ownclass/workspace-shell/core';

test('kernel preparation failure does not reuse a rollback image left by earlier cleanup failure', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-kernel-rollback-state-'));
  const databasePath = path.join(dir, 'ownclass.db');
  const srv = createOwnClassV3Server({
    databasePath, blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups'),
    adminPrincipalIds: ['teacher_admin'], clock: { nowIso: () => '2026-11-27T00:00:00.000Z' },
  });
  t.after(() => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const session = srv.sessionStore.createSession({ subjectType: 'teacher', subjectId: 'teacher_admin', namespaceId: 'default', nowIso: '2026-11-27T00:00:00.000Z' });
  const headers = { cookie: `tutor_session=${session.token}`, 'content-type': 'application/json', 'x-portal': 'teacher' };
  const call = endpoint => srv.app.request(`/api/admin/${endpoint}`, { method: 'POST', headers, body: JSON.stringify({ filename: 'snapshot.db' }) });
  const setLabel = label => srv.handle.app.kernel.store.db.prepare('UPDATE rollback_fixture SET label=?').run(label);
  srv.handle.app.kernel.store.db.exec("CREATE TABLE rollback_fixture(label TEXT); INSERT INTO rollback_fixture VALUES ('snapshot')");
  assert.equal((await call('backup')).status, 200);
  setLabel('before-first-restore');
  const rollback = `${databasePath}.coord-pre-restore.bak`;
  const originalRm = fs.rmSync;
  const cleanupFailure = t.mock.method(fs, 'rmSync', (target, options) => {
    if (target === rollback) throw new Error('rollback snapshot cleanup unavailable');
    return originalRm(target, options);
  });
  assert.equal((await call('restore')).status, 400);
  cleanupFailure.mock.restore();
  setLabel('current');
  const originalBackup = srv.handle.backupToFile.bind(srv.handle);
  const preparationFailure = t.mock.method(srv.handle, 'backupToFile', target => {
    if (target === rollback) throw new Error('snapshot creation unavailable');
    return originalBackup(target);
  });

  assert.equal((await call('restore')).status, 400);
  assert.equal(srv.handle.app.kernel.store.db.prepare('SELECT label FROM rollback_fixture').get().label, 'current');
  assert.equal(srv.recoveryCoordinator.isWritesPaused(), false);
  preparationFailure.mock.restore();
  srv.recoveryCoordinator.registerAuthoritativeStore({
    storeId: 'missing-kernel-rollback-image',
    restoreFromBackup() { fs.unlinkSync(rollback); throw new Error('late restore failure'); },
    rollbackRestore() {}, forceApplyErasure() {},
  });
  assert.equal((await call('restore')).status, 503);
  assert.equal(srv.recoveryCoordinator.isWritesPaused(), true);
});

test('Full-stack Host Wiring E2E: server mounts 4 DBs, emits ProjectedView.projectionVersion, annotation CAS, Outbox v2, At-Most-Once tools & forced-erasure restore', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-host-e2e-'));
  const srv = createOwnClassV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    clock: { nowIso: () => '2026-11-26T00:00:00.000Z' },
    adminPrincipalIds: ['teacher_admin'],
  });

  try {
    // Seed real persisted teacher + student sessions
    const tSess = srv.sessionStore.createSession({
      subjectType: 'teacher',
      subjectId: 'teacher_admin',
      namespaceId: 'default',
      nowIso: '2026-11-26T00:00:00.000Z',
    });
    const sSess = srv.sessionStore.createSession({
      subjectType: 'student',
      subjectId: 'student_1',
      namespaceId: 'default',
      nowIso: '2026-11-26T00:00:00.000Z',
    });
    const teacherToken = tSess.token;
    const studentToken = sSess.token;

    const teacherHeaders = {
      cookie: `tutor_session=${teacherToken}`,
      'content-type': 'application/json',
      'x-portal': 'teacher',
    };
    const studentHeaders = {
      cookie: `tutor_student_session=${studentToken}`,
      'content-type': 'application/json',
      'x-portal': 'student',
    };

    // 1. Register spec & start run -> verify ProjectedView carries real server-issued projectionVersion!
    const specDoc = {
      schemaVersion: 1,
      namespaceId: 'default',
      specId: 'spec_host',
      version: '1.0.0',
      ephemeral: false,
      nodes: [
        {
          nodeId: 'n1',
          materialRefs: [],
          slots: [{ slotId: 's1', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['o1'] }],
          submissionMode: 'atomic_all_slots',
          dependsOn: [],
          completionRole: 'required',
        },
      ],
      defaultPolicies: {
        retry: { maxAttempts: 2, lockOn: ['correct'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
        reveal: { allowWhen: 'never', allowHintBeforeSubmit: false, allowedScaffolds: [] },
        feedback: { mode: 'immediate_full', onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] }, onCorrectOrRevealed: { verdictFields: ['outcome'], assetKeys: [] }, allowPerNodeBreakdown: true },
        rollup: { lanePrecedence: ['auto', 'self'], objectiveLanes: ['auto'], excludeSelfAuthoredFromObjective: true, fallbackToSelfAuthoredOnRevoke: false, unitAggregation: 'all_correct', attemptAggregation: 'latest_attempt', summaryBasis: 'objective_only' },
        timing: { mode: 'none' },
      },
      lockedPolicyKeys: [],
    };
    const regRes = await srv.handle.app.kernel.registerSpec(
      { namespaceId: 'default', principalId: 'teacher_admin', principalKind: 'human', auditPurpose: 'e2e', hostMeta: { role: 'teacher' } },
      specDoc
    );
    assert.equal(regRes.ok, true);

    const startRes = await srv.app.request('/api/kernel/runs', {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({
        operationId: 'op_host_start_1',
        spec: { kind: 'registered', specId: 'spec_host', specVersion: '1.0.0' },
      }),
    });
    assert.equal(startRes.status, 200);
    const startJson = await startRes.json();
    const runId = startJson.value.run.runId;
    const learnerOpaqueId = startJson.value.run.learnerOpaqueId;
    assert.ok(startJson.value.view.projectionVersion);
    assert.equal(startJson.value.view.projectionVersion.restoreIncarnation, 1);

    // 2. Submit delivery & verify Outbox v2 endpoint returns valid OutboxEnvelopeV2!
    const cmdRes = await srv.app.request(`/api/kernel/runs/${runId}/commands`, {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({
        kind: 'submit_delivery',
        operationId: 'op_host_del_1',
        runId,
        nodeId: 'n1',
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: 's1', payload: { kind: 'scalar', value: '42' } }],
      }),
    });
    assert.equal(cmdRes.status, 200);
    const cmdJson = await cmdRes.json();
    assert.equal(cmdJson.value.view.projectionVersion.runSeq, 1);

    const obRes = await srv.app.request('/api/v3/outbox/v2', { method: 'GET', headers: teacherHeaders });
    assert.equal(obRes.status, 200);
    const obJson = await obRes.json();
    assert.equal(obJson.value.outboxVersion, 2);
    assert.ok(obJson.value.entries.length >= 1);
    assert.equal(isValidOutboxEnvelopeV2(obJson.value.entries[0]), true);

    // 3. Independent annotation.db routes: A/A replayed, A/B/A revision_conflict
    const annA1 = await srv.app.request(`/api/v3/annotations/${runId}/n1`, {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ expectedRevision: 0, mutationId: 'mA', originErasureSeq: 1, draft: { strokes: [1] } }),
    });
    assert.equal(annA1.status, 200);
    assert.deepEqual((await annA1.json()).value, { status: 'saved', newRevision: 1, replayed: false });

    const annA2 = await srv.app.request(`/api/v3/annotations/${runId}/n1`, {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ expectedRevision: 0, mutationId: 'mA', originErasureSeq: 1, draft: { strokes: [1] } }),
    });
    assert.equal(annA2.status, 200);
    assert.deepEqual((await annA2.json()).value, { status: 'saved', newRevision: 1, replayed: true });

    const annB = await srv.app.request(`/api/v3/annotations/${runId}/n1`, {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ expectedRevision: 1, mutationId: 'mB', originErasureSeq: 1, draft: { strokes: [1, 2] } }),
    });
    assert.equal(annB.status, 200);

    const annABA = await srv.app.request(`/api/v3/annotations/${runId}/n1`, {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ expectedRevision: 0, mutationId: 'mA', originErasureSeq: 1, draft: { strokes: [1] } }),
    });
    assert.equal(annABA.status, 409);
    assert.deepEqual((await annABA.json()).value, { status: 'revision_conflict', latestRevision: 2 });

    // 4. Backup (including companion stores), erase student_1 via authority, then restore old backup -> NO resurrection & incarnation advances!
    const bkRes = await srv.app.request('/api/admin/backup', {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({ filename: 'snap1.db' }),
    });
    assert.equal(bkRes.status, 200);

    // Prepare & execute At-Most-Once tool before restore
    const prepTool = await srv.app.request('/api/v3/cognitive/tools/prepare', {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({ invocationId: 'inv_host_1', exactToolId: 'tool.notify', exactVersion: '1.0.0', args: { to: 's1' } }),
    });
    assert.equal(prepTool.status, 200);
    const execTool1 = await srv.app.request('/api/v3/cognitive/tools/execute', {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({ invocationId: 'inv_host_1', exactToolId: 'tool.notify', exactVersion: '1.0.0', args: { to: 's1' } }),
    });
    assert.equal(execTool1.status, 200);

    // Erase student_1
    const eraseRes = await srv.app.request('/api/v3/authority/erasure', {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({
        eraseOpId: 'op_host_erase_s1',
        scope: { scope: 'subject', learnerOpaqueId, erasedThroughSeq: 10 },
      }),
    });
    assert.equal(eraseRes.status, 200);

    // Restore snap1.db (which contained student_1's annotation!)
    const restRes = await srv.app.request('/api/admin/restore', {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({ filename: 'snap1.db' }),
    });
    assert.equal(restRes.status, 200);
    const restJson = await restRes.json();
    assert.equal(restJson.value.restoreIncarnation, 2);
    assert.equal(restJson.value.replayedErasureCount, 1);

    // Both the erased Run in kernel.db AND the annotation in annotation.db MUST NOT resurrect after restore!
    const annAfter = await srv.app.request(`/api/v3/annotations/${runId}/n1`, { method: 'GET', headers: studentHeaders });
    assert.equal(annAfter.status, 404);
    assert.equal(srv.annotationStore.getAnnotation(`default|${learnerOpaqueId}|${runId}|n1`), undefined);

    // Tool replay after restore MUST be blocked (`already_consumed`)!
    const execToolReplay = await srv.app.request('/api/v3/cognitive/tools/execute', {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({ invocationId: 'inv_host_1', exactToolId: 'tool.notify', exactVersion: '1.0.0', args: { to: 's1' } }),
    });
    assert.equal(execToolReplay.status, 409);
    assert.equal((await execToolReplay.json()).value.status, 'already_consumed');


    // Start a fresh live run for student_1 so P0-1 IDOR test probes an active (non-erased) run
    const liveRunRes = await srv.app.request('/api/kernel/runs', {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ operationId: 'op_host_start_idor_live', spec: { kind: 'registered', specId: 'spec_host', specVersion: '1.0.0' } }),
    });
    assert.equal(liveRunRes.status, 200);
    const liveRunId = (await liveRunRes.json()).value.run.runId;

    // P0-1 IDOR regression: another student CANNOT read or write student_1's annotation
    const s2Sess = srv.sessionStore.createSession({
      subjectType: 'student',
      subjectId: 'student_2',
      namespaceId: 'default',
      nowIso: '2026-11-26T00:00:00.000Z',
    });
    const student2Headers = {
      cookie: `tutor_student_session=${s2Sess.token}`,
      'content-type': 'application/json',
      'x-portal': 'student',
    };
    const idorRead = await srv.app.request(`/api/v3/annotations/${liveRunId}/n1`, { method: 'GET', headers: student2Headers });
    assert.equal(idorRead.status, 403);
    const idorWrite = await srv.app.request(`/api/v3/annotations/${liveRunId}/n1`, {
      method: 'POST',
      headers: student2Headers,
      body: JSON.stringify({ expectedRevision: 0, mutationId: 'mEvil', draft: { evil: true } }),
    });
    assert.equal(idorWrite.status, 403);

    // P0-2 RBAC regression: student CANNOT call replica-grant or read ITT experiment metrics
    const badReplica = await srv.app.request('/api/v3/authority/replica-grant', {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ learnerOpaqueId, participantId: 'fake_dev', generationSeq: 1 }),
    });
    assert.equal(badReplica.status, 403);
    const badItt = await srv.app.request('/api/v3/cognitive/experiments/exp_1/itt', { method: 'GET', headers: studentHeaders });
    assert.equal(badItt.status, 403);

    // P0-2 duplicate invocationId returns 409 instead of 500
    const dupTool = await srv.app.request('/api/v3/cognitive/tools/prepare', {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({ invocationId: 'inv_host_1', exactToolId: 'tool.notify', exactVersion: '1.0.0', args: { to: 's1' } }),
    });
    assert.equal(dupTool.status, 409);

    // P1-4 protocol alignment: record_observation(hint) is accepted by kernelCommandEnvelopeSchema
    const hintRes = await srv.app.request(`/api/kernel/runs/${liveRunId}/commands`, {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({
        kind: 'record_observation',
        operationId: 'op_hint_check_1',
        runId: liveRunId,
        nodeId: 'n1',
        observationType: 'hint',
        meta: { source: 'test' },
      }),
    });
    assert.notEqual(hintRes.status, 400);

    // Verify cross-restore projectionVersion acceptance (inc=1, runSeq=100 -> inc=2, runSeq=1 accepted)
    const acceptRestored = evaluateProjectionAcceptance(
      { restoreIncarnation: 1, runSeq: 100, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
      { restoreIncarnation: 2, runSeq: 1, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 }
    );
    assert.equal(acceptRestored.accept, true);

    // Verify frozen submission plan replays exact original operationId & ArtifactRef without re-freezing
    const plan = selectSubmissionPlan({
      scopeKey: ScopeKeySchema.parse('submit:n1'),
      operationId: 'op_orig',
      frozenArtifactRef: {
        schemaVersion: 1,
        artifactId: 'art_orig',
        revision: 1,
        driverId: 'ownclass.ink',
        driverVersion: '1.0.0',
        contentHash: 'sha256:jcs-v1:orig',
        mimeType: 'application/json',
      },
      command: {
        kind: 'submit_delivery',
        operationId: 'op_orig',
        runId,
        nodeId: 'n1',
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [],
      },
      createdAtMs: 1000,
    });
    assert.equal(plan.mode, 'replay_existing_frozen');
    assert.equal(plan.record.frozenArtifactRef.artifactId, 'art_orig');

    // A later participant fails after the kernel has been replaced. Rollback must
    // preserve current runs while keeping subsequent reads/writes in the new authority incarnation.
    srv.recoveryCoordinator.registerAuthoritativeStore({
      storeId: 'injected-late-failure',
      restoreFromBackup() { throw new Error('late participant unavailable'); },
      rollbackRestore() {},
      forceApplyErasure() {},
    });
    const failedRestore = await srv.app.request('/api/admin/restore', {
      method: 'POST', headers: teacherHeaders, body: JSON.stringify({ filename: 'snap1.db' }),
    });
    assert.equal(failedRestore.status, 400);
    assert.equal(srv.recoveryCoordinator.isWritesPaused(), false);
    const rollbackIncarnation = srv.authorityStore.getCurrentIncarnation();
    assert.equal(rollbackIncarnation, 3);
    const retainedView = await srv.app.request(`/api/kernel/runs/${liveRunId}/view`, { headers: studentHeaders });
    assert.equal(retainedView.status, 200);
    assert.equal((await retainedView.json()).value.projectionVersion.restoreIncarnation, rollbackIncarnation);
    const subsequentRun = await srv.app.request('/api/kernel/runs', {
      method: 'POST', headers: studentHeaders,
      body: JSON.stringify({ operationId: 'op_after_failed_restore', spec: { kind: 'registered', specId: 'spec_host', specVersion: '1.0.0' } }),
    });
    assert.equal(subsequentRun.status, 200);
    const subsequent = await subsequentRun.json();
    assert.match(subsequent.value.run.runId, /^i3:run_/);
    assert.equal(subsequent.value.view.projectionVersion.restoreIncarnation, rollbackIncarnation);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
