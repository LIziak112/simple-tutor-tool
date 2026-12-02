import test from 'node:test';
import assert from 'node:assert/strict';
import {
  abstractInv1State,
  abstractInv2State,
  assertInv1NonInterference,
} from '../refinement-mapping.mjs';

test('INV-1 mapping: opposite-truth worlds match byte-for-byte before release', () => {
  const baseView = {
    runId: 'run-1',
    runCompleted: false,
    deadlinePassed: false,
    policyRevision: 1,
    deadlineRevision: 1,
    progress: { totalRequiredNodes: 3, submittedNodes: 1, explicitBlankNodes: 0, unansweredNodes: 2 },
    summary: undefined,
    nodes: {
      n1: { nodeId: 'n1', active: true, unlocked: true, completed: true, hasPendingEval: false, feedback: undefined },
      n2: { nodeId: 'n2', active: true, unlocked: true, completed: false, hasPendingEval: true, feedback: undefined },
    },
  };
  const strippedSnapshot = { verdictsByDelivery: {}, jointVerdictsByAttempt: {} };

  const { a, b } = assertInv1NonInterference(
    { pluginSnapshot: strippedSnapshot, projectedView: baseView },
    { pluginSnapshot: strippedSnapshot, projectedView: structuredClone(baseView) },
    { isReleased: false }
  );

  assert.equal(a.summaryPresent, false);
  assert.equal(a.pluginVisibleVerdictCount, 0);
  assert.deepEqual(a, b);
});

test('INV-1 mapping: catches P0-1 summary leak before release', () => {
  const leakyView = {
    runCompleted: false,
    progress: { totalRequiredNodes: 3, submittedNodes: 1, explicitBlankNodes: 0, unansweredNodes: 2 },
    summary: { numerator: 1, denominator: 3 },
    nodes: {},
  };
  const cleanSnapshot = { verdictsByDelivery: {}, jointVerdictsByAttempt: {} };

  assert.throws(
    () =>
      assertInv1NonInterference(
        { pluginSnapshot: cleanSnapshot, projectedView: leakyView },
        { pluginSnapshot: cleanSnapshot, projectedView: leakyView },
        { isReleased: false }
      ),
    /summary must be undefined/
  );
});

test('INV-1 mapping: catches v2.6 unstripped plugin verdict leak', () => {
  const cleanView = { runCompleted: false, progress: { totalRequiredNodes: 1, submittedNodes: 1 }, nodes: {} };
  const leakyPluginSnapshot = {
    verdictsByDelivery: { d1: [{ kind: 'verdict', outcome: 'correct' }] },
    jointVerdictsByAttempt: {},
  };

  assert.throws(
    () =>
      assertInv1NonInterference(
        { pluginSnapshot: leakyPluginSnapshot, projectedView: cleanView },
        { pluginSnapshot: { verdictsByDelivery: {}, jointVerdictsByAttempt: {} }, projectedView: cleanView },
        { isReleased: false }
      ),
    /plugin saw hidden verdicts/
  );
});

test('INV-2 mapping: tracks highest deliveryWatermarkRunSeq & open cross-slot amend targets', () => {
  const state = abstractInv2State({
    snapshot: {
      jointVerdictsByAttempt: {
        att1: [
          { action: 'assert', target: { scope: 'attempt_joint', deliveryWatermarkRunSeq: 3 } },
          { action: 'assert', target: { scope: 'attempt_joint', deliveryWatermarkRunSeq: 2 } },
        ],
      },
    },
    attemptId: 'att1',
    nodeTransition: {
      activeAmendTargetsBySlot: { slotB: 'd2', slotA: 'd1' },
    },
    attemptRollup: {
      effective: { status: 'resolved', outcome: 'correct', winningLane: 'auto' },
    },
  });

  assert.equal(state.maxRecordedWatermarkRunSeq, 3);
  assert.equal(state.effectiveOutcome, 'correct');
  assert.deepEqual(state.amendableSlots, ['slotA', 'slotB']);
});
