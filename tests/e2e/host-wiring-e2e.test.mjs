import test from 'node:test';
import { runIdToUuid } from '../../apps/server/dist/host-crypto-primitives.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { hashHostPassword } from '../../apps/server/dist/password-auth.js';

const ADMIN_PW = 'Synthetic-admin-123!';
const ADMIN_SALT = '0123456789abcdef0123456789abcdef';
function seedAdminAccount(db, accountId = 'teacher_admin', namespaceId = 'default') {
  db.prepare(
    "INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at) VALUES (?, ?, 'teacher', ?, ?, ?, ?, '2026-11-26T00:00:00.000Z')"
  ).run(accountId, namespaceId, accountId, ADMIN_SALT, hashHostPassword(ADMIN_PW, ADMIN_SALT), accountId);
}
async function downloadBackupZip(srv, cookie) {
  const res = await srv.app.request('http://localhost/api/teacher/backup/download', {
    headers: { cookie, 'x-portal': 'teacher' },
  });
  assert.equal(res.status, 200);
  return res.arrayBuffer();
}
function restoreBackupZip(srv, cookie, zipBytes) {
  const form = new FormData();
  form.set('password', ADMIN_PW);
  form.set('zip', new File([zipBytes], 'snapshot.zip', { type: 'application/zip' }));
  return srv.app.request('http://localhost/api/teacher/backup/restore', {
    method: 'POST',
    headers: { cookie, 'x-portal': 'teacher' },
    body: form,
  });
}
import { isValidOutboxEnvelopeV2 } from '@learning-kernel/runtime';
import { computeJcsDigest } from '@learning-kernel/core';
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
  seedAdminAccount(srv.handle.app.kernel.store.db);
  const session = srv.sessionStore.createSession({ subjectType: 'teacher', subjectId: 'teacher_admin', namespaceId: 'default', nowIso: '2026-11-27T00:00:00.000Z' });
  let adminCookie = `tutor_session=${session.token}`;
  const setLabel = label => srv.handle.app.kernel.store.db.prepare('UPDATE rollback_fixture SET label=?').run(label);
  srv.handle.app.kernel.store.db.exec("CREATE TABLE rollback_fixture(label TEXT); INSERT INTO rollback_fixture VALUES ('snapshot')");
  const zipBytes = await downloadBackupZip(srv, adminCookie);
  setLabel('before-first-restore');
  const rollback = `${databasePath}.coord-pre-restore.bak`;
  const originalRm = fs.rmSync;
  const cleanupFailure = t.mock.method(fs, 'rmSync', (target, options) => {
    if (target === rollback) throw new Error('rollback snapshot cleanup unavailable');
    return originalRm(target, options);
  });
  assert.equal((await restoreBackupZip(srv, adminCookie, zipBytes)).status, 500);
  cleanupFailure.mock.restore();
  adminCookie = `tutor_session=${srv.sessionStore.createSession({ subjectType: 'teacher', subjectId: 'teacher_admin', namespaceId: 'default', nowIso: '2026-11-27T00:00:00.000Z' }).token}`;
  setLabel('current');
  const originalBackup = srv.handle.backupToFile.bind(srv.handle);
  const preparationFailure = t.mock.method(srv.handle, 'backupToFile', target => {
    if (target === rollback) throw new Error('snapshot creation unavailable');
    return originalBackup(target);
  });

  assert.equal((await restoreBackupZip(srv, adminCookie, zipBytes)).status, 500);
  assert.equal(srv.handle.app.kernel.store.db.prepare('SELECT label FROM rollback_fixture').get().label, 'current');
  assert.equal(srv.recoveryCoordinator.isWritesPaused(), false);
  preparationFailure.mock.restore();
  srv.recoveryCoordinator.registerAuthoritativeStore({
    storeId: 'missing-kernel-rollback-image',
    restoreFromBackup() { fs.unlinkSync(rollback); throw new Error('late restore failure'); },
    rollbackRestore() {}, forceApplyErasure() {},
  });
  assert.equal((await restoreBackupZip(srv, adminCookie, zipBytes)).status, 500);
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
    const seedStudent = (id) => srv.handle.app.kernel.store.db.prepare('INSERT INTO host_students VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, 'default', id, `test_hash_${id}`, '2027-11-26T00:00:00.000Z', '2026-11-26T00:00:00.000Z');
    seedStudent('student_1');
    seedStudent('student_2');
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
        retry: { maxAttempts: 1, lockOn: ['correct'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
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

    const bootstrap = await srv.app.request(`/api/kernel/runs/${runId}/bootstrap`, { headers: studentHeaders });
    assert.equal(bootstrap.status, 200);
    const boot = (await bootstrap.json()).value;
    assert.equal(boot.learnerOpaqueId, learnerOpaqueId);
    assert.equal(boot.originErasureSeq, srv.authorityStore.getRunOriginErasureSeq(runId));

    // 2. Independent annotation.db routes: A/A replayed, A/B/A revision_conflict
    const annotationDraft = (end) => ({
      anchorTargetId: 'n1', strokes: [], marks: [{ id: 'm1', kind: 'highlight', range: [0, end] }],
    });
    const annA1 = await srv.app.request(`/api/v3/annotations/${runId}/n1`, {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ expectedRevision: 0, mutationId: 'mA', originErasureSeq: 1, draft: annotationDraft(1) }),
    });
    assert.equal(annA1.status, 200);
    assert.deepEqual((await annA1.json()).value, { status: 'saved', newRevision: 1, replayed: false });

    const annA2 = await srv.app.request(`/api/v3/annotations/${runId}/n1`, {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ expectedRevision: 0, mutationId: 'mA', originErasureSeq: 1, draft: annotationDraft(1) }),
    });
    assert.equal(annA2.status, 200);
    assert.deepEqual((await annA2.json()).value, { status: 'saved', newRevision: 1, replayed: true });

    const annB = await srv.app.request(`/api/v3/annotations/${runId}/n1`, {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ expectedRevision: 1, mutationId: 'mB', originErasureSeq: 1, draft: annotationDraft(2) }),
    });
    assert.equal(annB.status, 200);
    assert.deepEqual((await annB.json()).value, { status: 'saved', newRevision: 2, replayed: false });

    const annABA = await srv.app.request(`/api/v3/annotations/${runId}/n1`, {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ expectedRevision: 0, mutationId: 'mA', originErasureSeq: 1, draft: annotationDraft(1) }),
    });
    assert.equal(annABA.status, 409);
    assert.deepEqual((await annABA.json()).value, { status: 'revision_conflict', latestRevision: 2 });
    const savedAnnotation = await srv.app.request(`/api/v3/annotations/${runId}/n1`, { headers: studentHeaders });
    assert.equal(savedAnnotation.status, 200);
    assert.deepEqual((await savedAnnotation.json()).value.draft, annotationDraft(2));

    // 3. Submit delivery & verify Outbox v2 endpoint returns valid OutboxEnvelopeV2!
    const db = srv.handle.app.kernel.store.db;
    const command = {
      kind: 'submit_delivery',
      operationId: 'op_host_del_1',
      runId,
      nodeId: 'n1',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 's1', payload: { kind: 'scalar', value: '42' } }],
    };
    const deliver = () => srv.app.request(`/api/kernel/runs/${runId}/commands`, {
      method: 'POST', headers: studentHeaders, body: JSON.stringify(command),
    });
    db.exec("CREATE TRIGGER fail_scratch_seal BEFORE INSERT ON host_native_submission_scratch BEGIN SELECT RAISE(ABORT, 'scratch commit failed'); END");
    assert.equal((await deliver()).status, 500);
    assert.equal(srv.handle.app.kernel.engine.getDiagnostics().factsCount, 0);
    assert.equal(db.prepare('SELECT COUNT(*) FROM host_native_submission_scratch').pluck().get(), 0);
    db.exec('DROP TRIGGER fail_scratch_seal');
    // Older servers could leave a snapshot here even though no delivery committed.
    db.prepare('INSERT INTO host_native_submission_scratch VALUES (?,?,?,?,?,?)')
      .run('default', runId, 'n1', command.operationId, computeJcsDigest(command), JSON.stringify({ state: 'legacy_unverified' }));
    const cmdRes = await deliver();
    assert.equal(cmdRes.status, 200);
    assert.equal(db.prepare('SELECT COUNT(*) FROM host_native_submission_scratch').pluck().get(), 1);
    assert.deepEqual(JSON.parse(db.prepare('SELECT scratch_json FROM host_native_submission_scratch').pluck().get()), { state: 'none' });
    const cmdJson = await cmdRes.json();
    assert.equal(cmdJson.value.view.projectionVersion.runSeq, 1);
    const lockedAnnotation = await srv.app.request(`/api/v3/annotations/${runId}/n1`, {
      method: 'POST', headers: studentHeaders,
      body: JSON.stringify({ expectedRevision: 2, mutationId: 'sealed', draft: { anchorTargetId: 'n1', marks: [] } }),
    });
    assert.equal(lockedAnnotation.status, 409);
    const lockedScratch = await srv.app.request(`/api/v3/scratch-drafts/${runId}/n1`, {
      method: 'PUT', headers: studentHeaders,
      body: JSON.stringify({ expectedRevision: 0, mutationId: 'sealed' }),
    });
    assert.equal(lockedScratch.status, 409);

    const obRes = await srv.app.request('/api/v3/outbox/v2', { method: 'GET', headers: teacherHeaders });
    assert.equal(obRes.status, 200);
    const obJson = await obRes.json();
    assert.equal(obJson.value.outboxVersion, 2);
    assert.ok(obJson.value.entries.length >= 1);
    assert.equal(isValidOutboxEnvelopeV2(obJson.value.entries[0]), true);

    // 4. Backup (including companion stores), erase student_1 via authority, then restore old backup -> NO resurrection & incarnation advances!
    seedAdminAccount(db);
    db.prepare('INSERT INTO host_kv_prefs VALUES (?, ?, ?, ?, ?)').run('default', 'student_1', 'personal_note', '"old note"', '2026-11-26T00:00:00.000Z');
    const snap1Zip = await downloadBackupZip(srv, teacherHeaders.cookie);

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

    // Restore snap1.zip (which contained student_1's annotation!)
    const restRes = await restoreBackupZip(srv, teacherHeaders.cookie, snap1Zip);
    assert.equal(restRes.status, 200);
    assert.equal(srv.authorityStore.getCurrentIncarnation(), 2);
    teacherHeaders.cookie = `tutor_session=${srv.sessionStore.createSession({ subjectType: 'teacher', subjectId: 'teacher_admin', namespaceId: 'default', nowIso: '2026-11-26T00:00:00.000Z' }).token}`;

    // Both the erased Run in kernel.db AND the annotation in annotation.db MUST NOT resurrect after restore!
    const annAfter = await srv.app.request(`/api/v3/annotations/${runId}/n1`, { method: 'GET', headers: studentHeaders });
    assert.equal(annAfter.status, 401);
    assert.equal(srv.annotationStore.getAnnotation(`default|${learnerOpaqueId}|${runId}|n1`), undefined);
    const restoredDb = srv.handle.app.kernel.store.db;
    assert.equal(restoredDb.prepare("SELECT 1 FROM host_students WHERE student_id = 'student_1'").get(), undefined);
    assert.equal(restoredDb.prepare("SELECT 1 FROM host_kv_prefs WHERE scope_id = 'student_1'").get(), undefined);
    assert.ok(restoredDb.prepare("SELECT 1 FROM host_students WHERE student_id = 'student_2'").get());

    // Tool replay after restore MUST be blocked (`already_consumed`)!
    const execToolReplay = await srv.app.request('/api/v3/cognitive/tools/execute', {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({ invocationId: 'inv_host_1', exactToolId: 'tool.notify', exactVersion: '1.0.0', args: { to: 's1' } }),
    });
    assert.equal(execToolReplay.status, 409);
    assert.equal((await execToolReplay.json()).value.status, 'already_consumed');


    // Start a fresh live run for student_1 so P0-1 IDOR test probes an active (non-erased) run
    seedStudent('student_1');
    const newStudentSession = srv.sessionStore.createSession({
      subjectType: 'student', subjectId: 'student_1', namespaceId: 'default', nowIso: '2026-11-26T00:00:00.000Z',
    });
    studentHeaders.cookie = `tutor_student_session=${newStudentSession.token}`;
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
    const liveBlob = path.join(dir, 'blobs', 'retained-after-failed-restore.bin');
    fs.mkdirSync(path.dirname(liveBlob), { recursive: true });
    fs.writeFileSync(liveBlob, 'attachment created after the snapshot');
    const failedRestore = await restoreBackupZip(srv, teacherHeaders.cookie, snap1Zip);
    assert.equal(failedRestore.status, 500);
    assert.equal(fs.readFileSync(liveBlob, 'utf8'), 'attachment created after the snapshot');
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
    const erasedRunId = subsequent.value.run.runId;
    const replacementOpaqueId = subsequent.value.run.learnerOpaqueId;
    srv.cognitiveStore.saveChatTranscript({
      namespaceId: 'default', learnerOpaqueId: replacementOpaqueId,
      transcriptId: 'attempt_review_public_id', originErasureSeq: srv.authorityStore.getRunOriginErasureSeq(erasedRunId),
      content: { task: { attemptId: runIdToUuid(erasedRunId) } }, createdAt: '2026-11-26T00:00:00.000Z',
    });
    const eraseRun = await srv.app.request('/api/v3/authority/erasure', {
      method: 'POST', headers: teacherHeaders,
      body: JSON.stringify({ eraseOpId: 'erase_subsequent_run', scope: { scope: 'run', runId: erasedRunId } }),
    });
    assert.equal(eraseRun.status, 200);
    assert.equal(srv.cognitiveStore.getChatTranscript('default', replacementOpaqueId, 'attempt_review_public_id'), null);
    const erasedBootstrap = await srv.app.request(`/api/kernel/runs/${erasedRunId}/bootstrap`, { headers: studentHeaders });
    assert.equal(erasedBootstrap.status, 404);
    assert.deepEqual((await erasedBootstrap.json()).tombstone, { kind: 'run_erased', runId: erasedRunId });
    assert.equal(subsequent.value.view.projectionVersion.restoreIncarnation, rollbackIncarnation);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
