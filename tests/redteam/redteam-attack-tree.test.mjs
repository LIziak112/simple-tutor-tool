import test from 'node:test';
import assert from 'node:assert/strict';
import { DefaultGuard } from '../../packages/kernel-runtime/dist/guard.js';
import { TransactionalKernelEngine } from '../../packages/kernel-runtime/dist/kernel-engine.js';
import { V2RuntimeSubsystems } from '../../packages/kernel-runtime/dist/v2a-subsystems.js';

function makeClock(iso = '2026-11-24T10:00:00Z') {
  let ms = Date.parse(iso);
  return { nowIso: () => new Date(ms).toISOString(), monotonicMs: () => ++ms };
}

function makeSpec(ns = 'ns_a', overrides = {}) {
  return {
    schemaVersion: 1,
    namespaceId: ns,
    specId: 'spec-rt-sec',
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
      retry: { maxAttempts: 1, lockOn: ['any_submit'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
      reveal: { allowWhen: 'never', allowHintBeforeSubmit: false, allowedScaffolds: [] },
      feedback: {
        mode: 'manual_release',
        onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
        onCorrectOrRevealed: { verdictFields: ['outcome'], assetKeys: [] },
        allowPerNodeBreakdown: false,
      },
      rollup: {
        lanePrecedence: ['manual', 'ta', 'auto', 'self'],
        objectiveLanes: ['manual', 'ta', 'auto'],
        excludeSelfAuthoredFromObjective: true,
        fallbackToSelfAuthoredOnRevoke: false,
        unitAggregation: 'all_correct',
        attemptAggregation: 'first_attempt',
        summaryBasis: 'objective_only',
        allowQuerySummaryBasisSwitch: false,
      },
      timing: { mode: 'none' },
    },
    lockedPolicyKeys: ['rollup'],
    startRunOverridableKeys: [],
    maxDisclosableAssetKeys: [],
    ...overrides,
  };
}

test('V2-C Red-Team Attack Tree: all 12 cross-API, namespace, capability & blind-mode attacks are blocked', async () => {
  // ATK-01: Missing HostAuthResolver -> fail-closed
  const failClosedEng = new TransactionalKernelEngine({ clock: makeClock(), guard: new DefaultGuard(undefined) });
  const r01 = await failClosedEng.registerSpec(
    { namespaceId: 'ns_a', principalId: 'admin', principalKind: 'human', auditPurpose: 'atk01' },
    makeSpec('ns_a')
  );
  assert.equal(r01.ok, false);
  assert.equal(r01.error.code, 'UNAUTHORIZED');

  // Setup multi-role, multi-namespace engine
  const resolver = {
    async resolveGrant({ actor }) {
      if (actor.principalId === 'admin_a') {
        return {
          capabilities: new Set(['spec:publish', 'run:start', 'verdict:assert', 'verdict:revoke', 'read:run_status', 'read:verdicts_raw', 'read:outbox']),
          readableNamespaces: ['ns_a'],
          assertableVerdictLanes: ['manual', 'auto'],
          revocableVerdictLanes: ['manual', 'auto'],
        };
      }
      if (actor.principalId === 'ta_a') {
        return {
          capabilities: new Set(['verdict:assert', 'verdict:revoke', 'read:run_status', 'read:verdicts_raw']),
          assertableVerdictLanes: ['ta'],
          revocableVerdictLanes: ['ta'],
        };
      }
      if (actor.principalId === 'learner_a') {
        return {
          capabilities: new Set(['run:start', 'delivery:write', 'verdict:assert', 'read:run_status', 'read:deliveries', 'read:verdicts_gated']),
          assertableVerdictLanes: ['manual', 'self'], // even with manual lane, isSelfAuthored must stay true!
        };
      }
      if (actor.principalId === 'learner_b') {
        return {
          capabilities: new Set(['run:start', 'delivery:write', 'read:run_status']),
        };
      }
      // Cross-namespace tenant admin in ns_b (has spec:publish, read:run_status, read:outbox for ns_b)
      return {
        capabilities: new Set(['spec:publish', 'read:run_status', 'read:outbox']),
        readableNamespaces: ['ns_b'],
      };
    },
  };

  const eng = new TransactionalKernelEngine({ clock: makeClock(), guard: new DefaultGuard(resolver) });
  const sub = new V2RuntimeSubsystems(eng);
  const adminA = { namespaceId: 'ns_a', principalId: 'admin_a', principalKind: 'human', learnerId: 'learner_a', auditPurpose: 'setup' };
  const taA = { namespaceId: 'ns_a', principalId: 'ta_a', principalKind: 'human', auditPurpose: 'ta' };
  const learnerA = { namespaceId: 'ns_a', principalId: 'learner_a', principalKind: 'human', learnerId: 'learner_a', auditPurpose: 'l' };
  const learnerB = { namespaceId: 'ns_a', principalId: 'learner_b', principalKind: 'human', learnerId: 'learner_b', auditPurpose: 'lb' };
  const attackerNsB = { namespaceId: 'ns_b', principalId: 'evil_b', principalKind: 'human', auditPurpose: 'atk' };

  assert.equal((await eng.registerSpec(adminA, makeSpec('ns_a'))).ok, true);
  const runA = (await eng.startRun({ actor: adminA, operationId: 'st-a', spec: { kind: 'registered', specId: 'spec-rt-sec', specVersion: '1.0.0' } })).value.run.runId;
  const runB = (await eng.startRun({ actor: { ...adminA, learnerId: 'learner_b' }, operationId: 'st-b', spec: { kind: 'registered', specId: 'spec-rt-sec', specVersion: '1.0.0' } })).value.run.runId;

  // ATK-02: Cross-namespace getView, registerSpec (non-run resource), & subscribeOutboxWakeup blocked
  assert.equal((await eng.getView(attackerNsB, runA)).error.code, 'UNAUTHORIZED');
  assert.equal((await eng.registerSpec(attackerNsB, { ...makeSpec('ns_a'), specId: 'spec-injected-by-ns-b' })).error.code, 'UNAUTHORIZED');
  assert.equal((await eng.subscribeOutboxWakeup({ ...attackerNsB, namespaceId: 'ns_a' }, () => {})).error.code, 'UNAUTHORIZED');

  // ATK-03: Learner attempts ad_hoc spec injection without spec:author_ad_hoc
  const r03 = await eng.startRun({ actor: learnerA, operationId: 'atk03', spec: { kind: 'ad_hoc', document: makeSpec('ns_a') } });
  assert.equal(r03.error.code, 'UNAUTHORIZED');

  // ATK-04 & ATK-05: startRun locked/non-whitelisted policyOverride blocked
  const r04 = await eng.startRun({
    actor: adminA,
    operationId: 'atk04',
    spec: { kind: 'registered', specId: 'spec-rt-sec', specVersion: '1.0.0' },
    policyOverrides: { rollup: { ...makeSpec('ns_a').defaultPolicies.rollup, excludeSelfAuthoredFromObjective: false } },
  });
  assert.equal(r04.error.code, 'VALIDATION_FAILED');

  // Submit delivery in runA
  const delA = (await eng.executeCommand(learnerA, {
    kind: 'submit_delivery',
    operationId: 'd-a',
    runId: runA,
    nodeId: 'n1',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 's1', payload: { kind: 'scalar', value: 'secret_answer' } }],
  })).value.fact;

  // ATK-06: Learner tries to switch summaryBasis on getView
  const r06 = await eng.getView(learnerA, runA, { summaryBasis: 'objective_and_self_combined' });
  assert.equal(r06.error.code, 'UNAUTHORIZED');

  // ATK-07: Blind mode hides summary & feedback before manual_release
  const viewBlind = (await eng.getView(learnerA, runA)).value;
  assert.equal(viewBlind.summary, undefined);
  assert.equal(viewBlind.nodes['n1'].feedback, undefined);

  // ATK-08: TA tries to revoke admin's 'manual' verdict via revokedFactId
  const adminVerdict = (await eng.executeCommand(adminA, {
    kind: 'record_verdict',
    action: 'assert',
    operationId: 'v-adm',
    runId: runA,
    target: { scope: 'slot', deliveryId: delA.factId, slotId: 's1', unitId: 'u1' },
    lane: 'manual',
    expectedRevision: 'append_only',
    outcome: 'incorrect',
  })).value.fact;
  const r08 = await eng.executeCommand(taA, {
    kind: 'record_verdict',
    action: 'revoke',
    operationId: 'atk08',
    runId: runA,
    revokedFactId: adminVerdict.factId,
    expectedRevision: 1,
  });
  assert.equal(r08.error.code, 'UNAUTHORIZED');

  // ATK-09: Learner writing on 'manual' lane still stamped isSelfAuthored=true
  const r09 = await eng.executeCommand(learnerA, {
    kind: 'record_verdict',
    action: 'assert',
    operationId: 'atk09',
    runId: runA,
    target: { scope: 'slot', deliveryId: delA.factId, slotId: 's1', unitId: 'u2' },
    lane: 'manual',
    expectedRevision: 'append_only',
    outcome: 'correct',
  });
  assert.equal(r09.ok, true);
  assert.equal(r09.value.fact.isSelfAuthored, true);

  // ATK-10: Cross-learner reuse_delivery theft blocked
  const r10 = await eng.executeCommand(learnerB, {
    kind: 'submit_delivery',
    operationId: 'atk10',
    runId: runB,
    nodeId: 'n1',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 's1', payload: { kind: 'reuse_delivery', sourceRunId: runA, sourceDeliveryId: delA.factId, sourceSlotId: 's1' } }],
  });
  assert.equal(r10.error.code, 'UNAUTHORIZED');

  // ATK-11: Stale Fencing Token zombie worker blocked
  const job = sub.enqueueEvalJob({ runId: runA, nodeId: 'n1', attemptId: delA.attemptId, triggerDeliveryId: delA.factId, deliveryWatermarkRunSeq: delA.runSeq, producesLane: 'auto', driverId: 'd', driverVersion: '1' });
  const l1 = sub.leaseJob(job.jobId);
  sub.reclaimTimedOutLease(job.jobId);
  const r11 = await sub.commitJobResult(job.jobId, l1.executionId, [{ slotId: 's1', unitId: 'u1', outcome: 'correct' }]);
  assert.equal(r11.error.code, 'CONCURRENCY_CONFLICT');

  // ATK-12: Post-erasure PII harvesting blocked across getView & Outbox
  await sub.eraseRun('ns_a', runA, 'atk12');
  assert.equal((await eng.getView(adminA, runA)).ok, false);
  const out = (await eng.pollOutboxSince(adminA, { cursor: 'seq:0', limit: 100 })).value.entries;
  assert.equal(out.some((e) => e.kind === 'fact' && e.fact.runId === runA), false);
});
