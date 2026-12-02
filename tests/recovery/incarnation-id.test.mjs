import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { DefaultGuard, PersistentSqliteKernel, TransactionalKernelEngine } from '@learning-kernel/runtime';
import { SqliteAuthorityStore, ProductRecoveryCoordinator } from '@ownclass/authority-store';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-step1-recovery-'));
}

function makeSimpleSpec(ns = 'default') {
  return {
    schemaVersion: 1,
    namespaceId: ns,
    specId: 'spec_math',
    version: '1.0.0',
    ephemeral: false,
    nodes: [
      {
        nodeId: 'n1',
        materialRefs: [],
        slots: [
          {
            slotId: 's1',
            acceptKinds: ['scalar'],
            evidenceTier: 'primary',
            objectiveIds: ['obj_1'],
          },
        ],
        submissionMode: 'atomic_all_slots',
        dependsOn: [],
        completionRole: 'required',
      },
    ],
    defaultPolicies: {
      retry: {
        maxAttempts: 2,
        lockOn: ['correct'],
        allowAmendOnIncomplete: false,
        maxAmendmentsPerAttempt: 0,
        allowPostRevealPractice: false,
      },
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
  };
}

const ALLOW_ALL_GUARD = new DefaultGuard({
  async resolveGrant({ actor }) {
    return {
      capabilities: new Set([
        'content:write',
        'spec:publish',
        'spec:author_ad_hoc',
        'run:start',
        'delivery:write',
        'observation:write',
        'verdict:assert',
        'verdict:revoke',
        'read:run_status',
        'read:deliveries',
        'read:observations',
        'read:verdicts_gated',
        'read:verdicts_raw',
        'read:learner_history',
        'read:outbox',
      ]),
      readableNamespaces: [actor.namespaceId],
      assertableVerdictLanes: ['auto', 'self'],
      revocableVerdictLanes: ['auto', 'self'],
      allowAssetDisclosure: true,
    };
  },
});

const ACTOR = {
  namespaceId: 'default',
  principalId: 'learner_1',
  principalKind: 'human',
  learnerId: 'learner_1',
  auditPurpose: 'step1-test',
};

test('V-1: restoring the same SQLite backup twice issues disjoint incarnation IDs (i1:* vs i2:*)', async () => {
  const dir = makeTmpDir();
  try {
    const auth = new SqliteAuthorityStore(path.join(dir, 'authority.db'));
    const livePath = path.join(dir, 'kernel.db');
    const backupPath = path.join(dir, 'backup.db');

    const k0 = new PersistentSqliteKernel({
      databasePath: livePath,
      guard: ALLOW_ALL_GUARD,
      clock: { nowIso: () => '2026-11-26T00:00:00.000Z' },
    });
    const reg = await k0.registerSpec(ACTOR, makeSimpleSpec());
    assert.equal(reg.ok, true);
    k0.store.db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
    k0.close();

    // Restore #1 -> incarnation 2
    const inc1 = auth.issueNextIncarnation('bk_001', 1000);
    const r1Path = path.join(dir, 'restore1.db');
    fs.copyFileSync(backupPath, r1Path);
    const k1 = new PersistentSqliteKernel({
      databasePath: r1Path,
      guard: ALLOW_ALL_GUARD,
      clock: { nowIso: () => '2026-11-26T00:01:00.000Z' },
      restoreIncarnation: inc1,
      useIncarnationPrefix: true,
    });
    const run1 = await k1.startRun({
      actor: ACTOR,
      operationId: 'op_open_1',
      spec: { kind: 'registered', specId: 'spec_math', specVersion: '1.0.0' },
    });
    assert.equal(run1.ok, true);
    k1.close();

    // Restore #2 of SAME backup -> incarnation 3
    const inc2 = auth.issueNextIncarnation('bk_001', 2000);
    assert.ok(inc2 > inc1);
    const r2Path = path.join(dir, 'restore2.db');
    fs.copyFileSync(backupPath, r2Path);
    const k2 = new PersistentSqliteKernel({
      databasePath: r2Path,
      guard: ALLOW_ALL_GUARD,
      clock: { nowIso: () => '2026-11-26T00:02:00.000Z' },
      restoreIncarnation: inc2,
      useIncarnationPrefix: true,
    });
    const run2 = await k2.startRun({
      actor: ACTOR,
      operationId: 'op_open_1',
      spec: { kind: 'registered', specId: 'spec_math', specVersion: '1.0.0' },
    });
    assert.equal(run2.ok, true);
    k2.close();

    assert.notEqual(run1.value.run.runId, run2.value.run.runId);
    assert.ok(run1.value.run.runId.startsWith(`i${inc1}:run_`));
    assert.ok(run2.value.run.runId.startsWith(`i${inc2}:run_`));
    auth.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V-2 & V-3: 4-tuple cross-scope replica grant vs subject/run erasure & full PurgeAck convergence', () => {
  const dir = makeTmpDir();
  try {
    const auth = new SqliteAuthorityStore(path.join(dir, 'authority.db'));
    // Device D only obtains child Run A replica for learner L
    const gA = auth.grantReplicaAccess({
      namespaceId: 'default',
      runId: 'run_A',
      learnerOpaqueId: 'opq_L',
      generationSeq: 1,
      participantId: 'device_D',
      nowMs: 100,
    });
    assert.equal(gA.granted, true);

    // Device E holds sibling Run B replica
    const gB = auth.grantReplicaAccess({
      namespaceId: 'default',
      runId: 'run_B',
      learnerOpaqueId: 'opq_L',
      generationSeq: 1,
      participantId: 'device_E',
      nowMs: 101,
    });
    assert.equal(gB.granted, true);

    // Single run_A erasure only includes device_D, never device_E
    const runErase = auth.acceptErasure({
      eraseOpId: 'op_run_A',
      namespaceId: 'default',
      scope: { scope: 'run', runId: 'run_A' },
      baselineParticipants: ['server_kernel'],
      nowMs: 150,
    });
    assert.deepEqual(runErase.requiredParticipants, ['device_D', 'server_kernel']);

    // Subject erasure for L MUST include device_D AND device_E (child run replicas <= erasedThroughSeq)
    const subjErase = auth.acceptErasure({
      eraseOpId: 'op_subj_L',
      namespaceId: 'default',
      scope: { scope: 'subject', learnerOpaqueId: 'opq_L', erasedThroughSeq: 1 },
      baselineParticipants: ['server_kernel', 'server_cognitive'],
      nowMs: 200,
    });
    assert.deepEqual(subjErase.requiredParticipants, ['device_D', 'device_E', 'server_cognitive', 'server_kernel']);

    // New replica grant after subject erasure is DENIED
    const gLate = auth.grantReplicaAccess({
      namespaceId: 'default',
      runId: 'run_C',
      learnerOpaqueId: 'opq_L',
      generationSeq: 1,
      participantId: 'device_F',
      nowMs: 250,
    });
    assert.equal(gLate.granted, false);
    assert.equal(gLate.reason, 'SCOPE_ALREADY_ERASED');

    // Full PurgeAck convergence: Pending until ALL required participants ack
    auth.recordPurgeAck({ eraseOpId: 'op_subj_L', scope: { scope: 'subject', learnerOpaqueId: 'opq_L', erasedThroughSeq: 1 }, participantId: 'server_kernel', purgedAtMs: 210 });
    auth.recordPurgeAck({ eraseOpId: 'op_subj_L', scope: { scope: 'subject', learnerOpaqueId: 'opq_L', erasedThroughSeq: 1 }, participantId: 'server_cognitive', purgedAtMs: 211 });
    auth.recordPurgeAck({ eraseOpId: 'op_subj_L', scope: { scope: 'subject', learnerOpaqueId: 'opq_L', erasedThroughSeq: 1 }, participantId: 'device_E', purgedAtMs: 212 });
    assert.equal(auth.getErasureStatus('op_subj_L').status, 'Pending');
    assert.deepEqual(auth.getErasureStatus('op_subj_L').missingParticipants, ['device_D']);

    auth.recordPurgeAck({ eraseOpId: 'op_subj_L', scope: { scope: 'subject', learnerOpaqueId: 'opq_L', erasedThroughSeq: 1 }, participantId: 'device_D', purgedAtMs: 300 });
    assert.equal(auth.getErasureStatus('op_subj_L').status, 'Purged');

    // Closed authority store fails closed
    auth.close();
    const closedGrant = auth.grantReplicaAccess({
      namespaceId: 'default',
      runId: 'run_Z',
      learnerOpaqueId: 'opq_Z',
      generationSeq: 1,
      participantId: 'device_Z',
      nowMs: 400,
    });
    assert.equal(closedGrant.granted, false);
    assert.equal(closedGrant.reason, 'AUTHORITY_UNAVAILABLE');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V-7: RecoveryCoordinator forces erasure replay even after historical PurgeAck, rolls back mid-restore crash, and fences stale workers', async () => {
  const dir = makeTmpDir();
  try {
    const auth = new SqliteAuthorityStore(path.join(dir, 'authority.db'));
    const coord = new ProductRecoveryCoordinator(auth);

    // Simulate authoritative chat + annotation store containing learner opq_L
    const restoredChat = new Set(['opq_L:chat_1', 'opq_M:chat_2']);
    let liveChat = new Set(['opq_M:chat_2']);
    let rollbackCalled = false;

    // Learner opq_L was ALREADY erased and ALL participants had ACKed
    auth.acceptErasure({
      eraseOpId: 'op_erased_before_restore',
      namespaceId: 'default',
      scope: { scope: 'subject', learnerOpaqueId: 'opq_L', erasedThroughSeq: 1 },
      baselineParticipants: ['chat_store'],
      nowMs: 100,
    });
    auth.recordPurgeAck({
      eraseOpId: 'op_erased_before_restore',
      scope: { scope: 'subject', learnerOpaqueId: 'opq_L', erasedThroughSeq: 1 },
      participantId: 'chat_store',
      purgedAtMs: 110,
    });
    assert.equal(auth.getErasureStatus('op_erased_before_restore').status, 'Purged');

    let preRestoreSnapshot = new Set(liveChat);
    coord.registerAuthoritativeStore({
      storeId: 'chat_store',
      restoreFromBackup() {
        preRestoreSnapshot = new Set(liveChat);
        // Old backup brings back opq_L:chat_1!
        liveChat = new Set(restoredChat);
      },
      rollbackRestore() {
        rollbackCalled = true;
        liveChat = new Set(preRestoreSnapshot);
      },
      forceApplyErasure(rec) {
        if (rec.scope.scope === 'subject') {
          for (const key of Array.from(liveChat)) {
            if (key.startsWith(`${rec.scope.learnerOpaqueId}:`)) liveChat.delete(key);
          }
        }
      },
    });

    let rebuiltIncarnation = 0;
    let shouldFailRebuild = false;
    coord.registerRebuildableProjection({
      projectionId: 'auto_memory',
      async clearAndRebuild({ newIncarnation, frozenSnapshotCursor }) {
        if (shouldFailRebuild) throw new Error('INJECTED_MID_RESTORE_CRASH');
        rebuiltIncarnation = newIncarnation;
        return { reconciled: true, appliedThroughCursor: frozenSnapshotCursor };
      },
    });

    const oldWorkerIncarnation = auth.getCurrentIncarnation();
    const receipt = await coord.restoreFromManifest(
      {
        backupId: 'bk_with_old_chat',
        takenFromFrozenSnapshotCursor: 'seq:10',
        blobLockedRevisions: { ann_1: 2 },
        createdAt: '2026-11-26T00:00:00.000Z',
      },
      500
    );

    // 1. Erased learner opq_L MUST NOT resurrect despite historical PurgeAck
    assert.equal(liveChat.has('opq_L:chat_1'), false);
    assert.equal(liveChat.has('opq_M:chat_2'), true);
    assert.equal(receipt.replayedErasureCount, 1);
    assert.equal(rebuiltIncarnation, receipt.newIncarnation);

    // 2. Old worker from previous incarnation is fenced out
    assert.equal(coord.isIncarnationActive(oldWorkerIncarnation), false);
    assert.equal(coord.isIncarnationActive(receipt.newIncarnation), true);

    // 3. Mid-restore crash rolls back authoritative stores cleanly
    shouldFailRebuild = true;
    await assert.rejects(
      () =>
        coord.restoreFromManifest(
          {
            backupId: 'bk_crash',
            takenFromFrozenSnapshotCursor: 'seq:10',
            blobLockedRevisions: {},
            createdAt: '2026-11-26T00:05:00.000Z',
          },
          600
        ),
      /INJECTED_MID_RESTORE_CRASH/
    );
    assert.equal(rollbackCalled, true);
    assert.equal(liveChat.has('opq_L:chat_1'), false);
    assert.equal(coord.isWritesPaused(), false);
    auth.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V-14: lost ACK on startRun reuses the same operationId without creating a second runId', async () => {
  const engine = new TransactionalKernelEngine({
    guard: ALLOW_ALL_GUARD,
    clock: { nowIso: () => '2026-11-26T00:00:00.000Z' },
  });
  await engine.registerSpec(ACTOR, makeSimpleSpec());
  const first = await engine.startRun({
    actor: ACTOR,
    operationId: 'op_logical_start_1',
    spec: { kind: 'registered', specId: 'spec_math', specVersion: '1.0.0' },
  });
  const retryAfterLostAck = await engine.startRun({
    actor: ACTOR,
    operationId: 'op_logical_start_1',
    spec: { kind: 'registered', specId: 'spec_math', specVersion: '1.0.0' },
  });
  assert.equal(first.ok, true);
  assert.equal(retryAfterLostAck.ok, true);
  assert.equal(first.value.run.runId, retryAfterLostAck.value.run.runId);
});
