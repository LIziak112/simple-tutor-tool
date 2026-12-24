import assert from 'node:assert/strict';
import test from 'node:test';
import { assertTargetOk } from '../../scripts/mutant-assertion.mjs';
import { DefaultGuard } from '../../packages/kernel-runtime/dist/guard.js';
import { TransactionalKernelEngine } from '../../packages/kernel-runtime/dist/kernel-engine.js';
import { V2RuntimeSubsystems } from '../../packages/kernel-runtime/dist/v2a-subsystems.js';

const actor = {
  namespaceId: 'class-a', principalId: 's', principalKind: 'human', learnerId: 's', auditPurpose: 'test',
};

const spec = {
  schemaVersion: 1, namespaceId: actor.namespaceId, specId: 'p03', version: '1.0.0', ephemeral: false,
  nodes: [{
    nodeId: 'q', materialRefs: [], submissionMode: 'atomic_all_slots', dependsOn: [], completionRole: 'required',
    slots: [{ slotId: 'answer', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['objective'] }],
  }],
  defaultPolicies: {
    retry: {
      maxAttempts: 1, lockOn: ['correct'], allowAmendOnIncomplete: false,
      maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false,
    },
    reveal: { allowWhen: 'after_wrong', allowHintBeforeSubmit: false, allowedScaffolds: [] },
    feedback: {
      mode: 'progressive', allowPerNodeBreakdown: true,
      onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
      onCorrectOrRevealed: { verdictFields: ['outcome'], assetKeys: [] },
    },
    rollup: {
      lanePrecedence: ['auto'], objectiveLanes: ['auto'], excludeSelfAuthoredFromObjective: true,
      fallbackToSelfAuthoredOnRevoke: false, unitAggregation: 'all_correct', attemptAggregation: 'latest_attempt',
      summaryBasis: 'objective_only', denominatorPolicy: 'all_required_nodes',
    },
    timing: { mode: 'none' },
  },
  lockedPolicyKeys: [], startRunOverridableKeys: [], maxDisclosableAssetKeys: [],
};

function value(result) {
  assert.equal(result.ok, true, result.error?.message);
  return result.value;
}

test('M04legacy', async t => {
  const capabilities = new Set([
    'spec:publish', 'run:start', 'delivery:write', 'read:run_status', 'read:deliveries', 'read:verdicts_raw',
  ]);
  const guard = new DefaultGuard({ async resolveGrant() { return { capabilities }; } });
  const clock = { nowIso: () => '2026-01-01T00:00:00.000Z', monotonicMs: () => 0 };
  const engine = new TransactionalKernelEngine({ guard, clock });
  t.after(() => engine.close());
  const jobs = new V2RuntimeSubsystems(engine);
  value(await engine.registerSpec(actor, spec));
  const { run } = value(await engine.startRun({
    actor, operationId: 'start', spec: { kind: 'registered', specId: spec.specId, specVersion: spec.version },
  }));
  const { runId } = run;
  const { fact } = value(await engine.executeCommand(actor, {
    kind: 'submit_delivery', operationId: 'submit', runId, nodeId: 'q',
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'answer', payload: { kind: 'scalar', value: '4' } }],
  }));
  const { jobId } = jobs.enqueueEvalJob({
    runId, nodeId: 'q', attemptId: fact.attemptId, triggerDeliveryId: fact.factId,
    deliveryWatermarkRunSeq: fact.runSeq, producesLane: 'auto', driverId: 'grader', driverVersion: '1.0.0',
    maxAttempts: 1,
  });
  assert.equal(value(await engine.getView(actor, runId)).nodes.q.hasPendingEval, true);
  const { executionId } = jobs.leaseJob(jobId);
  const failed = value(await jobs.failJob(jobId, executionId, false, 'answer'));
  assert.equal(failed.status, 'failed_permanent');
  const node = value(await engine.getView(actor, runId)).nodes.q;
  assert.equal(node.hasPendingEval, false);
  assertTargetOk(t, 'P03-M04legacy', node.feedback.verdictFields.outcome === 'unscorable');
});
