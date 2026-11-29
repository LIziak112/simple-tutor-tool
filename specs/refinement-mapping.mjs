/**
 * Phase 1 Refinement Mapping Layer (Explicit One-Way State Abstraction)
 *
 * Bridges real Layer 0 `FactSnapshot` + `ProjectedView` to the minimal abstract states
 * verified by `INV-1` and `INV-2`. Kept intentionally explicit, narrow, and unit-tested
 * as first-class code rather than a hidden "thin adapter".
 */

/**
 * Projects a real (pluginSanitizedSnapshot, projectedView) pair into the INV-1 abstract state.
 * Two opposite-truth worlds MUST yield deep-equal results whenever blind mode has not released.
 */
export function abstractInv1State({ pluginSnapshot, projectedView }) {
  const pluginDeliveryVerdicts = Object.values(pluginSnapshot.verdictsByDelivery ?? {}).reduce(
    (sum, arr) => sum + arr.length,
    0
  );
  const pluginJointVerdicts = Object.values(pluginSnapshot.jointVerdictsByAttempt ?? {}).reduce(
    (sum, arr) => sum + arr.length,
    0
  );

  const nodes = projectedView.nodes ?? {};
  const nodeEntries = Object.keys(nodes)
    .sort()
    .map((nodeId) => {
      const n = nodes[nodeId];
      return {
        nodeId,
        active: Boolean(n.active),
        unlocked: Boolean(n.unlocked),
        completed: Boolean(n.completed),
        hasPendingEval: Boolean(n.hasPendingEval),
        hasFeedback: n.feedback !== undefined,
      };
    });

  return {
    runCompleted: Boolean(projectedView.runCompleted),
    progress: projectedView.progress ?? null,
    summaryPresent: projectedView.summary !== undefined,
    summarySnapshot: projectedView.summary ?? null,
    nodes: nodeEntries,
    pluginVisibleVerdictCount: pluginDeliveryVerdicts + pluginJointVerdicts,
  };
}

/**
 * Projects a real (snapshot, attemptId, transitionNodeState, attemptRollupResult) tuple
 * into the INV-2 abstract state for Attempt-level joint watermark verification.
 */
export function abstractInv2State({ snapshot, attemptId, nodeTransition, attemptRollup }) {
  const jointVerdicts = snapshot.jointVerdictsByAttempt?.[attemptId] ?? [];
  let maxAutoWatermarkRunSeq = 0;
  for (const v of jointVerdicts) {
    if (v.target?.scope === 'attempt_joint' && v.action === 'assert') {
      if (v.target.deliveryWatermarkRunSeq > maxAutoWatermarkRunSeq) {
        maxAutoWatermarkRunSeq = v.target.deliveryWatermarkRunSeq;
      }
    }
  }

  const amendableSlots = Object.keys(nodeTransition?.activeAmendTargetsBySlot ?? {}).sort();

  return {
    attemptId,
    maxRecordedWatermarkRunSeq: maxAutoWatermarkRunSeq,
    effectiveStatus: attemptRollup?.effective?.status ?? 'unscored',
    effectiveOutcome: attemptRollup?.effective?.outcome ?? null,
    winningLane: attemptRollup?.effective?.winningLane ?? null,
    amendableSlots,
  };
}

/**
 * Direct invariant assertion helper reusable in Phase 3 PBT & Dual-World tests.
 */
export function assertInv1NonInterference(worldA, worldB, { isReleased }) {
  const a = abstractInv1State(worldA);
  const b = abstractInv1State(worldB);
  if (!isReleased) {
    if (a.summaryPresent || b.summaryPresent) {
      throw new Error('INV-1 violation: summary must be undefined before release.');
    }
    if (a.nodes.some((n) => n.hasFeedback) || b.nodes.some((n) => n.hasFeedback)) {
      throw new Error('INV-1 violation: node.feedback must be undefined before release.');
    }
    if (a.pluginVisibleVerdictCount !== 0 || b.pluginVisibleVerdictCount !== 0) {
      throw new Error(
        `INV-1 violation: plugin saw hidden verdicts (${a.pluginVisibleVerdictCount}, ${b.pluginVisibleVerdictCount}).`
      );
    }
    const jsonA = JSON.stringify(a);
    const jsonB = JSON.stringify(b);
    if (jsonA !== jsonB) {
      throw new Error(`INV-1 non-interference mismatch:\nWorldA: ${jsonA}\nWorldB: ${jsonB}`);
    }
  }
  return { a, b };
}
