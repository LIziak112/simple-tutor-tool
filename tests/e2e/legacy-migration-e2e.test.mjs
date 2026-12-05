import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import { OutboxWrongBookProjector } from '@ownclass/plugins';
import { evaluateProjectionAcceptance, formatProjectionContextKey } from '@ownclass/workspace-shell/core';

test('Legacy Migration E2E: bootstrap context, KernelAnnotationPanel -> annotation.db CAS (zero Plane 1 pollution), OutboxWrongBookProjector v2, and multi-principal projection gate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-legacy-mig-'));
  const srv = createOwnClassV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    clock: { nowIso: () => '2026-11-26T00:00:00.000Z' },
    adminPrincipalIds: ['teacher_admin'],
  });

  try {
    const tSess = srv.sessionStore.createSession({
      subjectType: 'teacher',
      subjectId: 'teacher_admin',
      namespaceId: 'default',
      nowIso: '2026-11-26T00:00:00.000Z',
    });
    const sSess = srv.sessionStore.createSession({
      subjectType: 'student',
      subjectId: 'student_mig_1',
      namespaceId: 'default',
      nowIso: '2026-11-26T00:00:00.000Z',
    });

    const teacherHeaders = {
      cookie: `tutor_session=${tSess.token}`,
      'content-type': 'application/json',
      'x-portal': 'teacher',
    };
    const studentHeaders = {
      cookie: `tutor_student_session=${sSess.token}`,
      'content-type': 'application/json',
      'x-portal': 'student',
    };

    const studentClient = new OwnClassKernelClient({
      baseUrl: 'http://localhost',
      headers: {
        cookie: `tutor_student_session=${sSess.token}`,
        'x-portal': 'student',
      },
      fetchImpl: (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const reqPath = url.startsWith('http://localhost') ? url.slice('http://localhost'.length) : url;
        return Promise.resolve(srv.app.request(reqPath, init));
      },
    });

    // Register spec with auto-graded exact-match question
    const teacherActor = {
      namespaceId: 'default',
      principalId: 'teacher_admin',
      principalKind: 'human',
      auditPurpose: 'legacy_migration_e2e',
      hostMeta: { role: 'teacher' },
    };

    const itemRes = await srv.handle.app.kernel.putContentItem(teacherActor, {
      schemaVersion: 1,
      namespaceId: 'default',
      itemId: 'q_mig_1',
      version: '1.0.0',
      kind: 'question',
      visibility: 'public_in_namespace',
      publicPayload: {
        title: 'Migration Q1',
        questionType: 'choice',
        stemMd: 'What is 2 + 2?',
        options: ['3', '4'],
      },
      ownerPrincipalId: 'teacher_admin',
      restrictedAssetKeys: ['question'],
      restrictedAssets: {
        question: {
          id: 'q_mig_1',
          type: 'choice',
          stem: 'What is 2 + 2?',
          options: ['3', '4'],
          answers: { kind: 'choice', index: 1 },
        },
      },
      createdAt: '2026-11-26T00:00:00.000Z',
    });
    assert.equal(itemRes.ok, true);

    const specRes = await srv.handle.app.kernel.registerSpec(teacherActor, {
      schemaVersion: 1,
      namespaceId: 'default',
      specId: 'spec_mig',
      version: '1.0.0',
      ephemeral: false,
      nodes: [
        {
          nodeId: 'n1',
          materialRefs: [],
          slots: [
            {
              slotId: 's1',
              itemRef: { itemId: 'q_mig_1', version: '1.0.0' },
              acceptKinds: ['scalar'],
              evidenceTier: 'primary',
              objectiveIds: ['o1'],
              evaluatorDriverId: 'ownclass.objective-grading',
            },
          ],
          submissionMode: 'atomic_all_slots',
          dependsOn: [],
          completionRole: 'required',
        },
      ],
      defaultPolicies: {
        retry: { maxAttempts: 3, lockOn: ['correct'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
        reveal: { allowWhen: 'never', allowHintBeforeSubmit: false, allowedScaffolds: [] },
        feedback: {
          mode: 'immediate_full',
          onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
          onCorrectOrRevealed: { verdictFields: ['outcome'], assetKeys: [] },
          allowPerNodeBreakdown: true,
        },
        rollup: {
          lanePrecedence: ['auto', 'self'],
          objectiveLanes: ['auto'],
          excludeSelfAuthoredFromObjective: true,
          fallbackToSelfAuthoredOnRevoke: false,
          unitAggregation: 'all_correct',
          attemptAggregation: 'latest_attempt',
          summaryBasis: 'objective_only',
        },
        timing: { mode: 'none' },
      },
      lockedPolicyKeys: [],
    });
    assert.equal(specRes.ok, true);

    const startRes = await srv.app.request('/api/kernel/runs', {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ operationId: 'op_mig_start_1', spec: { kind: 'registered', specId: 'spec_mig', specVersion: '1.0.0' } }),
    });
    assert.equal(startRes.status, 200);
    const startJson = await startRes.json();
    assert.equal(startJson.ok, true);
    const runId = startJson.value.run.runId;

    // 1. Verify bootstrap returns real namespaceId & principalId
    const bootRes = await studentClient.getBootstrap(runId);
    assert.equal(bootRes.ok, true);
    assert.equal(bootRes.value.namespaceId, 'default');
    assert.equal(bootRes.value.principalId, 'student_mig_1');
    assert.equal(bootRes.value.runId, runId);

    // 2. Verify migrated KernelAnnotationPanel SDK methods hit annotation.db CAS without touching Plane 1 deliveries
    const initialAnn = await studentClient.getNodeAnnotation(runId, 'n1');
    assert.equal(initialAnn.ok, true);
    assert.equal(initialAnn.value.revision, 0);
    assert.equal(initialAnn.value.draft, null);

    const save1 = await studentClient.saveNodeAnnotation({
      runId,
      nodeId: 'n1',
      expectedRevision: 0,
      mutationId: 'op_ann_mig_1',
      payloadSchemaVersion: 1,
      draft: {
        anchorTargetId: 'n1',
        marks: [{ id: 'm1', kind: 'callout', range: [0, 5], note: 'check' }],
      },
    });
    assert.equal(save1.ok, true);
    assert.equal(save1.value.status, 'saved');
    assert.equal(save1.value.newRevision, 1);
    assert.equal(save1.value.replayed, false);

    // A/A idempotent replay (identical mutationId + identical draft)
    const replay1 = await studentClient.saveNodeAnnotation({
      runId,
      nodeId: 'n1',
      expectedRevision: 0,
      mutationId: 'op_ann_mig_1',
      payloadSchemaVersion: 1,
      draft: {
        anchorTargetId: 'n1',
        marks: [{ id: 'm1', kind: 'callout', range: [0, 5], note: 'check' }],
      },
    });
    assert.equal(replay1.ok, true);
    assert.equal(replay1.value.status, 'saved');
    assert.equal(replay1.value.newRevision, 1);
    assert.equal(replay1.value.replayed, true);

    // Same mutationId + mutated payload -> idempotency_conflict (409)
    const idempConflict = await studentClient.saveNodeAnnotation({
      runId,
      nodeId: 'n1',
      expectedRevision: 0,
      mutationId: 'op_ann_mig_1',
      payloadSchemaVersion: 1,
      draft: { anchorTargetId: 'n1', marks: [] },
    });
    assert.equal(idempConflict.ok, true);
    assert.equal(idempConflict.value.status, 'idempotency_conflict');

    // A/B stale revision conflict (HTTP 409 -> structured revision_conflict)
    const conflict1 = await studentClient.saveNodeAnnotation({
      runId,
      nodeId: 'n1',
      expectedRevision: 0,
      mutationId: 'op_ann_mig_2',
      payloadSchemaVersion: 1,
      draft: { anchorTargetId: 'n1', marks: [] },
    });
    assert.equal(conflict1.ok, true);
    assert.equal(conflict1.value.status, 'revision_conflict');
    assert.equal(conflict1.value.latestRevision, 1);

    // Verify Plane 1 deliveries are completely untouched (0 deliveries)
    const viewBeforeSubmit = await studentClient.getView(runId);
    assert.equal(viewBeforeSubmit.ok, true);
    const deliveriesBefore = viewBeforeSubmit.value.nodes?.['n1']?.attempts?.flatMap((a) => a.deliveries) ?? [];
    assert.equal(deliveriesBefore.length, 0);

    // 3. Submit an incorrect answer and verify OutboxEnvelopeV2 wrong-book projection via /api/v3/outbox/v2
    const submitWrong = await studentClient.executeCommand(runId, {
      kind: 'submit_delivery',
      operationId: 'op_sub_wrong_1',
      runId,
      nodeId: 'n1',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 's1', payload: { kind: 'scalar', value: '0' } }],
    });
    assert.equal(submitWrong.ok, true);

    const obRes = await srv.app.request('/api/v3/outbox/v2', { method: 'GET', headers: teacherHeaders });
    assert.equal(obRes.status, 200);
    const obJson = await obRes.json();
    assert.equal(obJson.ok, true);
    const liveProj = new OutboxWrongBookProjector();
    for (const entry of obJson.value.entries) liveProj.applyEnvelopeV2(entry);
    const wbEntries = liveProj.listWrongEntries();
    assert.equal(wbEntries.length, 1);
    assert.equal(wbEntries[0].runId, runId);
    assert.equal(wbEntries[0].nodeId, 'n1');
    assert.equal((await srv.app.request('/api/wrong-book', { method: 'GET', headers: teacherHeaders })).status, 404);

    // 4. Direct OutboxEnvelopeV2 unit verification on OutboxWrongBookProjector (all 4 branches + erasure watermark)
    const proj = new OutboxWrongBookProjector();
    proj.applyEnvelopeV2({
      outboxVersion: 2,
      cursor: 'seq:1',
      namespaceId: 'default',
      recordedAt: '2026-11-26T00:00:01.000Z',
      kind: 'fact',
      runContext: {
        runId: 'run_v2_a',
        learnerOpaqueId: 'opaque_learner_1',
        authorityErasureSeq: 2,
        specId: 'spec_mig',
        specVersion: '1.0.0',
      },
      fact: {
        schemaVersion: 1,
        factId: 'del_1',
        runId: 'run_v2_a',
        runSeq: 1,
        kind: 'delivery',
        recordedAt: '2026-11-26T00:00:01.000Z',
        actorOpaqueId: 'opaque_learner_1',
        nodeId: 'n1',
        attemptNo: 1,
        revisionNo: 1,
        entries: [],
      },
    });
    proj.applyEnvelopeV2({
      outboxVersion: 2,
      cursor: 'seq:2',
      namespaceId: 'default',
      recordedAt: '2026-11-26T00:00:02.000Z',
      kind: 'fact',
      runContext: {
        runId: 'run_v2_a',
        learnerOpaqueId: 'opaque_learner_1',
        authorityErasureSeq: 2,
        specId: 'spec_mig',
        specVersion: '1.0.0',
      },
      fact: {
        schemaVersion: 1,
        factId: 'ver_1',
        runId: 'run_v2_a',
        runSeq: 2,
        kind: 'verdict',
        recordedAt: '2026-11-26T00:00:02.000Z',
        actorOpaqueId: 'opaque_grader',
        action: 'record',
        lane: 'auto',
        target: { scope: 'slot', deliveryId: 'del_1', slotId: 's1' },
        outcome: 'incorrect',
        diagnosticTags: ['arithmetic'],
      },
    });
    assert.equal(proj.listWrongEntries().length, 1);

    // learner_erased with erasedThroughSeq = 5 purges affectedRunIds AND blocks stale replayed facts (seq <= 5)
    proj.applyEnvelopeV2({
      outboxVersion: 2,
      cursor: 'seq:3',
      namespaceId: 'default',
      recordedAt: '2026-11-26T00:00:03.000Z',
      kind: 'learner_erased',
      learnerOpaqueId: 'opaque_learner_1',
      erasedThroughSeq: 5,
      affectedRunIds: ['run_v2_a'],
    });
    assert.equal(proj.listWrongEntries().length, 0);

    // Replayed stale fact at authorityErasureSeq = 4 MUST be dropped
    proj.applyEnvelopeV2({
      outboxVersion: 2,
      cursor: 'seq:4',
      namespaceId: 'default',
      recordedAt: '2026-11-26T00:00:04.000Z',
      kind: 'fact',
      runContext: {
        runId: 'run_v2_stale',
        learnerOpaqueId: 'opaque_learner_1',
        authorityErasureSeq: 4,
        specId: 'spec_mig',
        specVersion: '1.0.0',
      },
      fact: {
        schemaVersion: 1,
        factId: 'del_stale',
        runId: 'run_v2_stale',
        runSeq: 1,
        kind: 'delivery',
        recordedAt: '2026-11-26T00:00:04.000Z',
        actorOpaqueId: 'opaque_learner_1',
        nodeId: 'n1',
        attemptNo: 1,
        revisionNo: 1,
        entries: [],
      },
    });
    proj.applyEnvelopeV2({
      outboxVersion: 2,
      cursor: 'seq:5',
      namespaceId: 'default',
      recordedAt: '2026-11-26T00:00:05.000Z',
      kind: 'fact',
      runContext: {
        runId: 'run_v2_stale',
        learnerOpaqueId: 'opaque_learner_1',
        authorityErasureSeq: 4,
        specId: 'spec_mig',
        specVersion: '1.0.0',
      },
      fact: {
        schemaVersion: 1,
        factId: 'ver_stale',
        runId: 'run_v2_stale',
        runSeq: 2,
        kind: 'verdict',
        recordedAt: '2026-11-26T00:00:05.000Z',
        actorOpaqueId: 'opaque_grader',
        action: 'record',
        lane: 'auto',
        target: { scope: 'slot', deliveryId: 'del_stale', slotId: 's1' },
        outcome: 'incorrect',
      },
    });
    assert.equal(proj.listWrongEntries().length, 0);

    // actor_tombstoned branch
    proj.applyEnvelopeV2({
      outboxVersion: 2,
      cursor: 'seq:6',
      namespaceId: 'default',
      recordedAt: '2026-11-26T00:00:06.000Z',
      kind: 'actor_tombstoned',
      actorOpaqueId: 'opaque_tomb_1',
    });
    assert.equal(proj.isActorTombstoned('opaque_tomb_1'), true);

    // 5. Verify multi-principal projection context key isolation
    const keyStudent = formatProjectionContextKey({
      namespaceId: bootRes.value.namespaceId,
      runId: bootRes.value.runId,
      principalId: bootRes.value.principalId,
    });
    const keyTeacher = formatProjectionContextKey({
      namespaceId: bootRes.value.namespaceId,
      runId: bootRes.value.runId,
      principalId: 'teacher_admin',
    });
    assert.notEqual(keyStudent, keyTeacher);
    const staleDecision = evaluateProjectionAcceptance(
      { restoreIncarnation: 2, runSeq: 5, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
      { restoreIncarnation: 2, runSeq: 4, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 }
    );
    assert.equal(staleDecision.accept, false);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
