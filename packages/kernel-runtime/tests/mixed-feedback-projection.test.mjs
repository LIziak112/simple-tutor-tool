import test from 'node:test';
import assert from 'node:assert/strict';
import { DefaultGuard } from '../dist/guard.js';
import { TransactionalKernelEngine } from '../dist/kernel-engine.js';

const learner = { namespaceId: 'classroom', principalId: 'learner', learnerId: 'learner', principalKind: 'human', auditPurpose: 'learner-view' };
const reviewer = { ...learner, principalId: 'reviewer', auditPurpose: 'review' };
const immediateFeedback = {
  mode: 'immediate_full',
  allowPerNodeBreakdown: true,
  onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
  onCorrectOrRevealed: { verdictFields: ['outcome'], assetKeys: [] },
};
const node = nodeId => ({
  nodeId, completionRole: 'required', submissionMode: 'atomic_all_slots', materialRefs: [], dependsOn: [],
  slots: [{ slotId: 'answer', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: [] }],
});
const spec = {
  schemaVersion: 1, namespaceId: learner.namespaceId, specId: 'mixed-feedback', version: '1.0.0', ephemeral: false,
  nodes: [node('open'), { ...node('sealed'), policyOverrides: { feedback: { ...immediateFeedback, mode: 'manual_release', allowPerNodeBreakdown: false } } }],
  defaultPolicies: {
    retry: { maxAttempts: 1, lockOn: ['any_submit'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
    reveal: { allowWhen: 'never', allowHintBeforeSubmit: false, allowedScaffolds: [] },
    feedback: immediateFeedback,
    rollup: { lanePrecedence: ['manual'], objectiveLanes: ['manual'], unitAggregation: 'all_correct', attemptAggregation: 'latest_attempt',
      summaryBasis: 'objective_only', excludeSelfAuthoredFromObjective: true, fallbackToSelfAuthoredOnRevoke: false },
    timing: { mode: 'none' },
  },
  lockedPolicyKeys: [], startRunOverridableKeys: [], maxDisclosableAssetKeys: [],
};

function value(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.value;
}

async function project(t, sealedOutcome) {
  const engine = new TransactionalKernelEngine({
    clock: { nowIso: () => '2026-12-01T00:00:00.000Z', monotonicMs: () => 0 },
    guard: new DefaultGuard({
      async resolveGrant({ actor }) {
        if (actor.principalId === reviewer.principalId) return {
          capabilities: new Set(['spec:publish', 'verdict:assert', 'run:toggle_review', 'read:run_status', 'read:verdicts_raw']),
          assertableVerdictLanes: ['manual'],
        };
        return { capabilities: new Set(['run:start', 'delivery:write', 'read:run_status', 'read:deliveries', 'read:verdicts_gated']) };
      },
    }),
  });
  t.after(() => engine.close());
  value(await engine.registerSpec(reviewer, spec));
  const { run } = value(await engine.startRun({ actor: learner, operationId: 'start', spec: { kind: 'registered', specId: spec.specId, specVersion: spec.version } }));
  const { runId } = run;
  for (const [nodeId, outcome] of [['open', 'correct'], ['sealed', sealedOutcome]]) {
    const { fact } = value(await engine.executeCommand(learner, {
      kind: 'submit_delivery', operationId: `submit-${nodeId}`, runId, nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'answer', payload: { kind: 'scalar', value: 'submitted work' } }],
    }));
    value(await engine.executeCommand(reviewer, {
      kind: 'record_verdict', action: 'assert', operationId: `review-${nodeId}`, runId, lane: 'manual',
      expectedRevision: 0, target: { scope: 'slot', deliveryId: fact.factId, slotId: 'answer', unitId: 'unit' }, outcome,
    }));
  }
  const blindView = value(await engine.getView(learner, runId));
  const bootstrap = value(await engine.getAuthorizedRunBootstrap(learner, runId));
  const reviewerView = value(await engine.getView(reviewer, runId));
  value(await engine.executeCommand(reviewer, {
    kind: 'update_runtime_override', operationId: 'release', runId, expectedPolicyRevision: 1, patch: { reviewReleased: true },
  }));
  const releasedBootstrap = value(await engine.getAuthorizedRunBootstrap(learner, runId));
  return { blindView, bootstrap, reviewerView, released: releasedBootstrap.view };
}

test('mixed feedback keeps the learner summary private until the sealed node is released', async t => {
  const right = await project(t, 'correct');
  const wrong = await project(t, 'incorrect');
  assert.deepEqual(right.blindView, wrong.blindView);
  assert.deepEqual(right.bootstrap, wrong.bootstrap);
  assert.equal(right.blindView.summary, undefined);
  assert.equal(right.bootstrap.view.summary, undefined);
  assert.equal(right.blindView.nodes.open.feedback.verdictFields.outcome, 'correct');
  assert.equal(right.blindView.nodes.sealed.feedback, undefined);
  assert.equal(right.reviewerView.summary.numerator, 2);
  assert.equal(wrong.reviewerView.summary.numerator, 1);
  assert.equal(right.released.summary.numerator, 2);
  assert.equal(wrong.released.summary.numerator, 1);
  assert.equal(wrong.released.nodes.sealed.feedback.verdictFields.outcome, 'incorrect');
});
