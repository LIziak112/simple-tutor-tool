import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DefaultGuard } from '../dist/guard.js';
import { TransactionalKernelEngine } from '../dist/kernel-engine.js';

function makeClock(iso = '2026-11-24T00:00:00Z') {
  let ms = 0;
  return {
    nowIso: () => iso,
    monotonicMs: () => ++ms,
  };
}

function makeHarness(resolverImpl, dbPath) {
  const guard = new DefaultGuard(resolverImpl ? { resolveGrant: resolverImpl } : undefined);
  return new TransactionalKernelEngine({
    clock: makeClock(),
    guard,
    ...(dbPath ? { databasePath: dbPath } : {}),
  });
}

function makeSimpleSpec(specId = 'spec-rt', extra = {}) {
  return {
    schemaVersion: 1,
    namespaceId: 'default',
    specId,
    version: '1.0.0',
    ephemeral: false,
    nodes: [
      {
        nodeId: 'n1',
        materialRefs: [],
        slots: [{ slotId: 's1', acceptKinds: ['scalar', 'reuse_delivery'], evidenceTier: 'primary', objectiveIds: ['obj-1'] }],
        submissionMode: 'atomic_all_slots',
        dependsOn: [],
        completionRole: 'required',
      },
    ],
    defaultPolicies: {
      retry: { maxAttempts: 2, lockOn: ['correct'], allowAmendOnIncomplete: true, maxAmendmentsPerAttempt: 2, allowPostRevealPractice: false },
      reveal: { allowWhen: 'after_wrong', allowHintBeforeSubmit: true, allowedScaffolds: [] },
      feedback: {
        mode: 'progressive',
        onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
        onCorrectOrRevealed: { verdictFields: ['outcome'], assetKeys: [] },
        allowPerNodeBreakdown: true,
      },
      rollup: {
        lanePrecedence: ['manual', 'auto', 'self'],
        objectiveLanes: ['manual', 'auto'],
        excludeSelfAuthoredFromObjective: true,
        fallbackToSelfAuthoredOnRevoke: false,
        unitAggregation: 'all_correct',
        attemptAggregation: 'latest_attempt',
        summaryBasis: 'objective_only',
      },
      timing: { mode: 'hard_deadline', fixedDeadlineAt: '2026-11-24T01:00:00Z' },
    },
    lockedPolicyKeys: ['rollup'],
    startRunOverridableKeys: [],
    maxDisclosableAssetKeys: [],
    ...extra,
  };
}

// 1. Startup Exclusive Lock prevents multi-process SQLite mounting
test('Single-process StartupExclusiveLock rejects second instance on same DB path', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lk-lock-'));
  const dbPath = path.join(tmpDir, 'kernel.sqlite');
  const eng1 = makeHarness(undefined, dbPath);
  try {
    assert.throws(() => makeHarness(undefined, dbPath), /Startup exclusive lock already held/);
  } finally {
    eng1.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 2. 16-way concurrent start_new race + telemetry physical isolation (Check #5)
test('16-way concurrent start_new race: strictly 1 succeeds, 15 CONCURRENCY_CONFLICT; telemetry isolated', async () => {
  const fullGrant = {
    capabilities: new Set([
      'spec:publish',
      'run:start',
      'delivery:write',
      'observation:write',
      'read:run_status',
      'read:deliveries',
    ]),
  };
  const eng = makeHarness(async () => fullGrant);
  const actor = { namespaceId: 'default', principalId: 'u1', principalKind: 'human', learnerId: 'u1', auditPurpose: 'test' };

  const reg = await eng.registerSpec(actor, makeSimpleSpec());
  assert.equal(reg.ok, true);
  const started = await eng.startRun({
    actor,
    operationId: 'op-start-1',
    spec: { kind: 'registered', specId: 'spec-rt', specVersion: '1.0.0' },
  });
  assert.equal(started.ok, true);
  const runId = started.value.run.runId;

  // Fire 16 concurrent start_new(expectedAttemptCount=0)
  const results = await Promise.all(
    Array.from({ length: 16 }, (_, i) =>
      eng.executeCommand(actor, {
        kind: 'submit_delivery',
        operationId: `race_op_${i}`,
        runId,
        nodeId: 'n1',
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: 's1', payload: { kind: 'scalar', value: `ans_${i}` } }],
      })
    )
  );
  const successes = results.filter((r) => r.ok);
  const conflicts = results.filter((r) => !r.ok && r.error.code === 'CONCURRENCY_CONFLICT');
  assert.equal(successes.length, 1);
  assert.equal(conflicts.length, 15);

  // Record 10 telemetry events -> facts & outbox count must stay unchanged!
  const before = eng.getDiagnostics();
  const teleRes = await eng.recordTelemetry(
    actor,
    Array.from({ length: 10 }, (_, i) => ({
      runId,
      nodeId: 'n1',
      eventType: 'pointer_move',
      clientAt: '2026-11-24T00:00:01Z',
      payload: { x: i },
    }))
  );
  assert.equal(teleRes.ok, true);
  assert.equal(teleRes.value.acceptedCount, 10);
  const after = eng.getDiagnostics();
  assert.equal(after.factsCount, before.factsCount);
  assert.equal(after.outboxCount, before.outboxCount);
  assert.equal(after.telemetryCount, before.telemetryCount + 10);
});

// 3. Single-source revoke anti-spoofing, dual-domain idempotency (learnerId), unforgeable isSelfAuthored & deadlineRevision
test('Checks #7, #10, #11: single-source revoke, learnerId idempotency, unforgeable self-authored & deadlineRevision', async () => {
  let learnerCanSeeVerdicts = true;
  const eng = makeHarness(async ({ actor }) => {
    if (actor.principalId === 'ta') {
      return {
        capabilities: new Set(['verdict:assert', 'verdict:revoke', 'read:run_status', 'read:verdicts_raw']),
        assertableVerdictLanes: ['ta'],
        revocableVerdictLanes: ['ta'], // TA CANNOT revoke 'manual'
      };
    }
    if (actor.principalId === 'reviewer') {
      return {
        capabilities: new Set([
          'spec:publish',
          'run:start',
          'verdict:assert',
          'verdict:revoke',
          'run:toggle_review',
          'run:extend_deadline',
          'read:run_status',
          'read:verdicts_raw',
          'read:outbox',
        ]),
        readableNamespaces: ['default'],
        assertableVerdictLanes: ['manual'],
        revocableVerdictLanes: ['manual'],
      };
    }
    // Learner temporarily granted 'manual' assert to test unforgeable isSelfAuthored!
    return {
      capabilities: new Set([
        'run:start',
        'delivery:write',
        'verdict:assert',
        'read:run_status',
        ...(learnerCanSeeVerdicts ? ['read:verdicts_gated'] : []),
      ]),
      assertableVerdictLanes: ['manual', 'self'],
    };
  });

  const reviewer = { namespaceId: 'default', principalId: 'reviewer', principalKind: 'human', learnerId: 'u1', auditPurpose: 'test' };
  const learner = { namespaceId: 'default', principalId: 'u1', principalKind: 'human', learnerId: 'u1', auditPurpose: 'test' };
  const ta = { namespaceId: 'default', principalId: 'ta', principalKind: 'human', auditPurpose: 'test' };

  await eng.registerSpec(reviewer, makeSimpleSpec());
  const r1 = await eng.startRun({
    actor: reviewer,
    operationId: 'same-start-op',
    spec: { kind: 'registered', specId: 'spec-rt', specVersion: '1.0.0' },
  });
  assert.equal(r1.ok, true);

  // Same operationId for a DIFFERENT learnerId MUST return IDEMPOTENCY_CONFLICT!
  const rDiffLearner = await eng.startRun({
    actor: { ...reviewer, learnerId: 'u2' },
    operationId: 'same-start-op',
    spec: { kind: 'registered', specId: 'spec-rt', specVersion: '1.0.0' },
  });
  assert.equal(rDiffLearner.ok, false);
  assert.equal(rDiffLearner.error.code, 'IDEMPOTENCY_CONFLICT');

  const runId = r1.value.run.runId;
  const sub = await eng.executeCommand(learner, {
    kind: 'submit_delivery',
    operationId: 'op-sub-1',
    runId,
    nodeId: 'n1',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 's1', payload: { kind: 'scalar', value: '42' } }],
  });
  assert.equal(sub.ok, true);
  const deliveryId = sub.value.fact.factId;

  // Learner tries to write a 'manual' lane verdict -> kernel MUST stamp isSelfAuthored = true!
  const selfCheat = await eng.executeCommand(learner, {
    kind: 'record_verdict',
    action: 'assert',
    operationId: 'op-self-cheat',
    runId,
    target: { scope: 'slot', deliveryId, slotId: 's1', unitId: 'u1' },
    lane: 'manual',
    expectedRevision: 'append_only',
    outcome: 'correct',
  });
  assert.equal(selfCheat.ok, true);
  assert.equal(selfCheat.value.fact.isSelfAuthored, true);
  assert.equal(selfCheat.value.view.summary.breakdown.objectiveCorrect, 0);

  // Reviewer writes genuine 'manual' verdict -> TA tries to revoke it by revokedFactId -> MUST be UNAUTHORIZED!
  const revAssert = await eng.executeCommand(reviewer, {
    kind: 'record_verdict',
    action: 'assert',
    operationId: 'op-rev-1',
    runId,
    target: { scope: 'slot', deliveryId, slotId: 's1', unitId: 'u1' },
    lane: 'manual',
    expectedRevision: 1,
    outcome: 'correct',
  });
  assert.equal(revAssert.ok, true);

  const taAttack = await eng.executeCommand(ta, {
    kind: 'record_verdict',
    action: 'revoke',
    operationId: 'op-ta-attack',
    runId,
    revokedFactId: revAssert.value.fact.factId,
    expectedRevision: 2,
  });
  assert.equal(taAttack.ok, false);
  assert.equal(taAttack.error.code, 'UNAUTHORIZED');

  // Revoke learner's read:verdicts_gated -> idempotent replay MUST re-project without summary!
  learnerCanSeeVerdicts = false;
  const replayAfterRevoke = await eng.executeCommand(learner, {
    kind: 'submit_delivery',
    operationId: 'op-sub-1',
    runId,
    nodeId: 'n1',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 's1', payload: { kind: 'scalar', value: '42' } }],
  });
  assert.equal(replayAfterRevoke.ok, true);
  assert.equal(replayAfterRevoke.value.view.summary, undefined);

  // Check #10: reviewReleased toggle bumps policyRevision (1->2) ONLY, NOT deadlineRevision (stays 1)
  const tog = await eng.executeCommand(reviewer, {
    kind: 'update_runtime_override',
    operationId: 'op-tog',
    runId,
    expectedPolicyRevision: 1,
    patch: { reviewReleased: true },
  });
  assert.equal(tog.ok, true);
  assert.equal(tog.value.view.policyRevision, 2);
  assert.equal(tog.value.view.deadlineRevision, 1);

  // Extending deadline bumps BOTH policyRevision (2->3) and deadlineRevision (1->2)
  const ext = await eng.executeCommand(reviewer, {
    kind: 'update_runtime_override',
    operationId: 'op-ext',
    runId,
    expectedPolicyRevision: 2,
    expectedDeadlineRevision: 1,
    patch: { deadlineExtendedTo: '2026-11-24T01:30:00Z' },
  });
  assert.equal(ext.ok, true);
  assert.equal(ext.value.view.policyRevision, 3);
  assert.equal(ext.value.view.deadlineRevision, 2);

  // Cross-run reuse_delivery freezes frozenPayload snapshot
  const r2 = await eng.startRun({
    actor: reviewer,
    operationId: 'op-start-run2',
    spec: { kind: 'registered', specId: 'spec-rt', specVersion: '1.0.0' },
  });
  const reuse = await eng.executeCommand(learner, {
    kind: 'submit_delivery',
    operationId: 'op-reuse',
    runId: r2.value.run.runId,
    nodeId: 'n1',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 's1', payload: { kind: 'reuse_delivery', sourceRunId: runId, sourceDeliveryId: deliveryId, sourceSlotId: 's1' } }],
  });
  assert.equal(reuse.ok, true);
  assert.deepEqual(reuse.value.fact.entries[0].payload.frozenPayload, { kind: 'scalar', value: '42' });
});
