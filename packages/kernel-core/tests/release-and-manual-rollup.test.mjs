import test from 'node:test';
import assert from 'node:assert/strict';
import { DefaultRollupPolicy, DefaultTransitionPolicy, DefaultProjectionPolicy } from '../dist/index.js';

const policies = {
  timing: { mode: 'none' },
  retry: { maxAttempts: 1, lockOn: ['any_submit'], allowAmendOnIncomplete: false },
  feedback: { mode: 'immediate_full', allowPerNodeBreakdown: true,
    onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
    onCorrectOrRevealed: { verdictFields: ['outcome'], assetKeys: [] } },
  reveal: { allowWhen: 'never', allowedScaffolds: [] },
  rollup: { lanePrecedence: ['manual', 'auto', 'self'], objectiveLanes: ['manual', 'auto'],
    unitAggregation: 'all_correct', attemptAggregation: 'latest_attempt', summaryBasis: 'objective_only' },
};
const slot = id => ({ slotId: id, evaluatorDriverId: 'grader', evidenceTier: 'primary' });
const node = id => ({ nodeId: id, completionRole: 'required', slots: [slot('a')], dependsOn: [], materialRefs: [] });
const att = { attemptId: 'attempt', nodeId: 'source', sequence: 1 };
const delivery = { factId: 'del', operationId: 'op', attemptId: att.attemptId, runSeq: 1,
  entries: ['a', 'b'].map(slotId => ({ slotId, payload: { kind: 'scalar', value: 'A' } })) };
const manual = { factId: 'override', runSeq: 3, casRevision: 1, lane: 'manual', isSelfAuthored: false,
  action: 'assert', outcome: 'correct', target: { scope: 'slot', slotId: 'a', deliveryId: 'del', unitId: 'a' } };
const rollup = new DefaultRollupPolicy();

for (const condition of [{ kind: 'on_upstream_outcome', outcomes: ['incorrect'] }, { kind: 'on_diagnostic_tag', tags: ['retry'] }]) {
  test('blind source keeps ' + condition.kind + ' out of counts and actions until release', () => {
    const upstream = { ...node('source'), policyOverrides: { feedback: { mode: 'manual_release', allowPerNodeBreakdown: false } } };
    const followup = { ...node('followup'), completionRole: 'conditional_required', activationCondition: { nodeId: 'source', ...condition } };
    const spec = { nodes: [upstream, followup], topologicalOrder: ['source', 'followup'], resolvedMaxDisclosableAssetKeys: [] };
    function project(outcome, released) {
      const snapshot = {
        run: { runId: 'r', frozenPolicies: policies, runtimeOverrides: { reviewReleased: released } },
        deliveriesByNode: { source: [delivery] }, attemptsByNode: { source: [att] }, stateObservationsByNode: {},
        jointVerdictsByAttempt: {}, pendingEvalDeliveryIds: new Set(), verdictsByDelivery: {
          del: [{ ...manual, outcome, diagnosticTags: outcome === 'incorrect' ? ['retry'] : [] }],
        },
      };
      const input = { spec, snapshot, publicItems: new Map() };
      const transition = new DefaultTransitionPolicy().evaluate(input);
      return new DefaultProjectionPolicy().project(input, transition, rollup.evaluateRun(input),
        { capabilities: new Set(['read:run_status', 'read:verdicts_gated']) }, new Map());
    }
    const wrong = project('incorrect', false), right = project('correct', false);
    assert.deepEqual(wrong.nodes, right.nodes);
    assert.deepEqual(wrong.progress, right.progress);
    assert.equal(wrong.nodes.followup.active, false);
    assert.equal(wrong.progress.totalRequiredNodes, 1);
    const opened = project('incorrect', true);
    assert.equal(opened.nodes.followup.active, true);
    assert.equal(opened.nodes.followup.allowedCommands.includes('submit_delivery'), true);
    assert.equal(opened.progress.totalRequiredNodes, 2);
    assert.equal(opened.runCompleted, true);
    assert.equal(project('correct', true).nodes.followup.active, false);
  });
}

test('manual slot corrections recompute a joint result and revocation restores the joint verdict', () => {
  const jointNode = { ...node('source'), nodeEvaluatorDriverId: 'joint', slots: [slot('a'), slot('b')] };
  const joint = { ...manual, factId: 'j', lane: 'auto', outcome: 'incorrect', target: { scope: 'attempt_joint',
    attemptId: 'attempt', triggerDeliveryId: 'del', deliveryWatermarkRunSeq: 1, unitId: 'joint' } };
  function evaluate(overrides, joints = [joint], pending = new Set()) {
    return rollup.evaluateAttempt(jointNode, att, [delivery], undefined, {
      pendingEvalDeliveryIds: pending, verdictsByDelivery: { del: overrides }, jointVerdictsByAttempt: { attempt: joints },
    }, policies.rollup).effective;
  }
  assert.equal(evaluate([manual]).score, 0.5);
  const both = [manual, { ...manual, factId: 'second', target: { ...manual.target, slotId: 'b' } }];
  assert.equal(evaluate(both).outcome, 'correct');
  assert.equal(evaluate(both, []).outcome, 'correct');
  assert.equal(evaluate(both, [], new Set(['del'])).status, 'pending');
  assert.equal(evaluate([manual], []).status, 'unscored');
  const otherUnit = { ...manual, factId: 'auto', lane: 'auto', target: { ...manual.target, unitId: 'other-unit' } };
  assert.equal(evaluate([otherUnit, manual]).score, 0.5);
  assert.equal(evaluate([manual, { ...manual, action: 'revoke', factId: 'rv', revokedFactId: 'override', casRevision: 2 }]).outcome, 'incorrect');
});
