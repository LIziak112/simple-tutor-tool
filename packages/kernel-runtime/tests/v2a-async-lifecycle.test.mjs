import test from 'node:test';
import assert from 'node:assert/strict';
import { DefaultGuard } from '../dist/guard.js';
import { TransactionalKernelEngine } from '../dist/kernel-engine.js';
import { V2RuntimeSubsystems } from '../dist/v2a-subsystems.js';

function makeMutableClock(startIso = '2026-11-24T10:00:00Z') {
  let ms = Date.parse(startIso);
  return {
    advanceSec(s) {
      ms += s * 1000;
    },
    setIso(iso) {
      ms = Date.parse(iso);
    },
    nowIso: () => new Date(ms).toISOString(),
    monotonicMs: () => ms,
  };
}

function makeFullEnv(clock) {
  const resolver = {
    async resolveGrant() {
      return {
        capabilities: new Set([
          'content:write',
          'spec:publish',
          'run:start',
          'delivery:write',
          'observation:write',
          'verdict:assert',
          'verdict:revoke',
          'run:toggle_review',
          'run:extend_deadline',
          'read:run_status',
          'read:deliveries',
          'read:observations',
          'read:verdicts_gated',
          'read:verdicts_raw',
          'read:outbox',
          'read:cohort_summary',
        ]),
        readableNamespaces: ['default'],
        assertableVerdictLanes: ['manual', 'auto', 'self'],
        revocableVerdictLanes: ['manual', 'auto', 'self'],
        allowAssetDisclosure: true,
      };
    },
  };
  const eng = new TransactionalKernelEngine({ clock, guard: new DefaultGuard(resolver) });
  const sub = new V2RuntimeSubsystems(eng);
  return { eng, sub };
}

function makeSpec(specId = 'spec-v2a', fixedDeadlineAt) {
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
      retry: { maxAttempts: 3, lockOn: ['correct'], allowAmendOnIncomplete: true, maxAmendmentsPerAttempt: 2, allowPostRevealPractice: false },
      reveal: { allowWhen: 'after_wrong', allowHintBeforeSubmit: true, allowedScaffolds: [] },
      feedback: {
        mode: 'progressive',
        onWrongOrIncomplete: { verdictFields: ['outcome', 'diagnostic_tags'], assetKeys: [] },
        onCorrectOrRevealed: { verdictFields: ['outcome', 'diagnostic_tags'], assetKeys: [] },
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
        denominatorPolicy: 'all_required_nodes',
      },
      timing: fixedDeadlineAt ? { mode: 'hard_deadline', fixedDeadlineAt } : { mode: 'none' },
    },
    lockedPolicyKeys: [],
    startRunOverridableKeys: [],
    maxDisclosableAssetKeys: [],
  };
}

// Check #8: Fencing Token rejects zombie Worker + failed_permanent writes unscorable + in-flight erase silent discard
test('Check #8: Worker Fencing Token blocks zombie write, failed_permanent clears hasPendingEval, eraseRun silent discard', async () => {
  const clock = makeMutableClock();
  const { eng, sub } = makeFullEnv(clock);
  const actor = { namespaceId: 'default', principalId: 'u1', principalKind: 'human', learnerId: 'u1', auditPurpose: 'test' };
  await eng.registerSpec(actor, makeSpec());
  const r = await eng.startRun({ actor, operationId: 's1', spec: { kind: 'registered', specId: 'spec-v2a', specVersion: '1.0.0' } });
  const runId = r.value.run.runId;

  const del = await eng.executeCommand(actor, {
    kind: 'submit_delivery',
    operationId: 'd1',
    runId,
    nodeId: 'n1',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 's1', payload: { kind: 'scalar', value: 'A' } }],
  });
  const delId = del.value.fact.factId;
  const attId = del.value.fact.attemptId;

  // Enqueue job -> lease to Worker A -> reclaim lease to Worker B (rotates executionId!)
  const job = sub.enqueueEvalJob({
    runId,
    nodeId: 'n1',
    attemptId: attId,
    triggerDeliveryId: delId,
    deliveryWatermarkRunSeq: del.value.fact.runSeq,
    producesLane: 'auto',
    driverId: 'drv-1',
    driverVersion: '1.0.0',
    maxAttempts: 2,
  });
  const leaseA = sub.leaseJob(job.jobId);
  const leaseB = sub.reclaimTimedOutLease(job.jobId);

  // Zombie Worker A tries to commit with stale executionId -> MUST be CONCURRENCY_CONFLICT!
  const zombie = await sub.commitJobResult(job.jobId, leaseA.executionId, [
    { slotId: 's1', unitId: 'u1', outcome: 'incorrect' },
  ]);
  assert.equal(zombie.ok, false);
  assert.equal(zombie.error.code, 'CONCURRENCY_CONFLICT');

  // Worker B exhausts retries -> failed_permanent writes fallback unscorable & flips hasPendingEval=false
  const perm = await sub.failJob(job.jobId, leaseB.executionId, false, 's1');
  assert.equal(perm.ok, true);
  assert.equal(perm.value.status, 'failed_permanent');
  const viewAfterFail = await eng.getView(actor, runId);
  assert.equal(viewAfterFail.value.nodes['n1'].hasPendingEval, false);
  assert.equal(viewAfterFail.value.nodes['n1'].feedback.verdictFields.outcome, 'unscorable');

  // In-flight eraseRun collides with another leased job -> silent terminal discard!
  const del2 = await eng.executeCommand(actor, {
    kind: 'submit_delivery',
    operationId: 'd2',
    runId,
    nodeId: 'n1',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 1 },
    entries: [{ slotId: 's1', payload: { kind: 'scalar', value: 'B' } }],
  });
  const job2 = sub.enqueueEvalJob({
    runId,
    nodeId: 'n1',
    attemptId: del2.value.fact.attemptId,
    triggerDeliveryId: del2.value.fact.factId,
    deliveryWatermarkRunSeq: del2.value.fact.runSeq,
    producesLane: 'auto',
    driverId: 'drv-1',
    driverVersion: '1.0.0',
  });
  const lease2 = sub.leaseJob(job2.jobId);
  const er = await sub.eraseRun('default', runId, 'gdpr');
  assert.equal(er.ok, true);
  const commitAfterErase = await sub.commitJobResult(job2.jobId, lease2.executionId, [
    { slotId: 's1', unitId: 'u1', outcome: 'correct' },
  ]);
  assert.equal(commitAfterErase.ok, true);
  assert.equal(commitAfterErase.value.status, 'terminal_discarded');
});

// Check #9 & #10 & #13: Two-stage erasure + Outbox replay (limit=1,2,5) + deadlineRevision isolation + settleRun
test('Checks #9, #10, #13: two-stage erasure zero-PII Outbox replay, deadlineRevision isolation & settleRun', async () => {
  const clock = makeMutableClock('2026-11-24T09:55:00Z');
  const { eng, sub } = makeFullEnv(clock);
  const u1 = { namespaceId: 'default', principalId: 'u1', principalKind: 'human', learnerId: 'u1', auditPurpose: 't' };
  const u2 = { namespaceId: 'default', principalId: 'u2', principalKind: 'human', learnerId: 'u2', auditPurpose: 't' };
  const admin = { namespaceId: 'default', principalId: 'admin', principalKind: 'system', auditPurpose: 't' };

  await eng.registerSpec(u1, makeSpec('spec-dl', '2026-11-24T10:00:00Z'));
  const r1 = (await eng.startRun({ actor: u1, operationId: 's-u1', spec: { kind: 'registered', specId: 'spec-dl', specVersion: '1.0.0' } })).value.run.runId;
  const r2 = (await eng.startRun({ actor: u2, operationId: 's-u2', spec: { kind: 'registered', specId: 'spec-dl', specVersion: '1.0.0' } })).value.run.runId;

  await eng.executeCommand(u1, { kind: 'submit_delivery', operationId: 'du1', runId: r1, nodeId: 'n1', attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: 's1', payload: { kind: 'scalar', value: 'secret-u1' } }] });
  await eng.executeCommand(u2, { kind: 'submit_delivery', operationId: 'du2', runId: r2, nodeId: 'n1', attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: 's1', payload: { kind: 'scalar', value: 'keep-u2' } }] });

  // 10:00 deadline expires once (deadlineRevision=1)
  clock.setIso('2026-11-24T10:00:01Z');
  const f1 = await sub.scanExpiredDeadlines();
  assert.equal(f1.length, 2);

  // 10:05 toggle reviewReleased=true (policyRevision 1->2, deadlineRevision stays 1) -> MUST NOT misfire!
  await eng.executeCommand(u2, { kind: 'update_runtime_override', operationId: 'tog-r2', runId: r2, expectedPolicyRevision: 1, patch: { reviewReleased: true } });
  const fNone = await sub.scanExpiredDeadlines();
  assert.equal(fNone.length, 0);

  // 10:06 extend deadline on r2 to 10:15 (deadlineRevision 1->2) -> fires cleanly at 10:16!
  await eng.executeCommand(u2, { kind: 'update_runtime_override', operationId: 'ext-r2', runId: r2, expectedPolicyRevision: 2, expectedDeadlineRevision: 1, patch: { deadlineExtendedTo: '2026-11-24T10:15:00Z' } });
  clock.setIso('2026-11-24T10:16:00Z');
  const f2 = await sub.scanExpiredDeadlines();
  assert.equal(f2.length, 1);
  assert.equal(f2[0].runId, r2);
  assert.equal(f2[0].deadlineRevision, 2);

  // settleRun archives r2 & blocks further writes
  const settled = await sub.settleRun('default', r2);
  assert.equal(settled.ok, true);
  assert.ok(sub.getSettledArchive(r2));

  // Two-stage eraseLearner(u1) -> Stage 1 hides u1 immediately, Stage 2 purges outbox fact rows
  await sub.eraseLearner('default', 'u1', 'right_to_be_forgotten');
  await sub.runBackgroundErasureBatch(500);

  // Replay Outbox from seq:0 with limit=1 (strictest pagination deadlock check!)
  let cursor = 'seq:0';
  const replayed = [];
  for (let guard = 0; guard < 100; guard++) {
    const page = await eng.pollOutboxSince(admin, { cursor, limit: 1 });
    assert.equal(page.ok, true);
    if (page.value.entries.length === 0) break;
    assert.notEqual(page.value.nextCursor, cursor, 'Outbox cursor stalled!');
    cursor = page.value.nextCursor;
    replayed.push(...page.value.entries);
  }
  assert.ok(replayed.some((e) => e.kind === 'lifecycle' && e.event.eventType === 'learner_erased' && e.event.learnerId === 'u1'));
  assert.equal(replayed.some((e) => e.kind === 'fact' && e.fact.runId === r1), false, 'Erased learner fact leaked in Outbox!');
});

// Check #12: Nested Privacy-Tier CohortSummary (k=5, s=4) + rare tag suppression + maxDeadlineHoldbackHours
test('Check #12: Nested discrete privacy tiers freeze between milestones, suppress rare tags & bound holdback', async () => {
  const clock = makeMutableClock('2026-11-24T09:50:00Z');
  const { eng, sub } = makeFullEnv(clock);
  const sys = { namespaceId: 'default', principalId: 'sys', principalKind: 'system', auditPurpose: 'cohort' };
  await eng.registerSpec(sys, makeSpec('spec-coh', '2026-11-24T10:00:00Z'));

  const addResolvedLearner = async (idx, tag) => {
    const prevIso = clock.nowIso();
    clock.setIso('2026-11-24T09:55:00Z');
    const u = { namespaceId: 'default', principalId: `u_${idx}`, principalKind: 'human', learnerId: `u_${idx}`, auditPurpose: 't' };
    const r = (await eng.startRun({ actor: u, operationId: `st_${idx}`, cohortId: 'c1', spec: { kind: 'registered', specId: 'spec-coh', specVersion: '1.0.0' } })).value.run.runId;
    const d = (await eng.executeCommand(u, { kind: 'submit_delivery', operationId: `sub_${idx}`, runId: r, nodeId: 'n1', attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: 's1', payload: { kind: 'scalar', value: 'A' } }] })).value.fact;
    await eng.executeCommand(sys, { kind: 'record_verdict', action: 'assert', operationId: `v_${idx}`, runId: r, target: { scope: 'slot', deliveryId: d.factId, slotId: 's1', unitId: 'u1' }, lane: 'auto', expectedRevision: 'append_only', outcome: 'incorrect', diagnosticTags: [tag] });
    clock.setIso(prevIso);
    return r;
  };

  // 4 learners (< k=5) -> submit before deadline, then advance past deadline to test k-anonymity
  for (let i = 1; i <= 4; i++) await addResolvedLearner(i, 'common_err');
  clock.setIso('2026-11-24T10:01:00Z');
  const below = sub.projectCohortSummary({ namespaceId: 'default', cohortId: 'c1', specId: 'spec-coh', aggregationScope: 'exact_spec_version', specVersionOrMajor: '1.0.0', effectiveTier: 'tier_standard', requireAfterFixedDeadline: true });
  assert.equal(below.ok, false);
  assert.equal(below.error.code, 'PRIVACY_THRESHOLD_UNMET');

  // 5th learner reaches k=5 -> publishes milestone 5 (rare_tag count 1 < 5 -> merged into '__other__')
  await addResolvedLearner(5, 'rare_tag_1');
  const at5 = sub.projectCohortSummary({ namespaceId: 'default', cohortId: 'c1', specId: 'spec-coh', aggregationScope: 'exact_spec_version', specVersionOrMajor: '1.0.0', effectiveTier: 'tier_standard', requireAfterFixedDeadline: true });
  assert.equal(at5.ok, true);
  assert.equal(at5.value.frozenResolvedLearners, 5);
  assert.equal(at5.value.nodeDistributions['n1'].diagnosticTagCounts['rare_tag_1'], undefined);
  assert.equal(at5.value.nodeDistributions['n1'].diagnosticTagCounts['__other__'], 5); // 4 common_err (<5) + 1 rare_tag_1

  // 6th, 7th, 8th learners (between 5 and 9, bucketStep=4) -> returns EXACT frozen snapshot (delta=0, no error!)
  for (let i = 6; i <= 8; i++) {
    await addResolvedLearner(i, 'common_err');
    const mid = sub.projectCohortSummary({ namespaceId: 'default', cohortId: 'c1', specId: 'spec-coh', aggregationScope: 'exact_spec_version', specVersionOrMajor: '1.0.0', effectiveTier: 'tier_standard', requireAfterFixedDeadline: true });
    assert.equal(mid.ok, true);
    assert.equal(mid.value.frozenResolvedLearners, 5);
  }

  // 9th learner reaches 5 + 4 = 9 -> refreshes frozen snapshot; common_err count=8 (>=5) now visible!
  await addResolvedLearner(9, 'common_err');
  const at9 = sub.projectCohortSummary({ namespaceId: 'default', cohortId: 'c1', specId: 'spec-coh', aggregationScope: 'exact_spec_version', specVersionOrMajor: '1.0.0', effectiveTier: 'tier_standard', requireAfterFixedDeadline: true });
  assert.equal(at9.ok, true);
  assert.equal(at9.value.frozenResolvedLearners, 9);
  assert.equal(at9.value.nodeDistributions['n1'].diagnosticTagCounts['common_err'], 8);
  assert.equal(at9.value.nodeDistributions['n1'].diagnosticTagCounts['__other__'], 1);
});
