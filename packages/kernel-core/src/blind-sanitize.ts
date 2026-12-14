/**
 * Layer 0 Blind-Mode Snapshot Sanitizer & Disclosure Predicate (v2.7 A7 / INV-1)
 *
 * Strips hidden verdicts from FactSnapshot before handing it to any CustomPolicyPlugin
 * when blind feedback mode has not reached its release condition, and distinguishes
 * post-submit answer/verdict disclosure from pre-verdict progressive hint scaffolds.
 */
import type { FactSnapshot, PolicyBundle, ProjectedNodeView } from './contracts.js';
import { isBlindFeedbackPolicy } from './spec-compiler.js';

export function isFeedbackReleased(
  policies: PolicyBundle,
  runCompleted: boolean,
  reviewReleased: boolean
): boolean {
  const { mode, allowPerNodeBreakdown } = policies.feedback;
  if (mode === 'manual_release') {
    return runCompleted && reviewReleased;
  }
  if (mode === 'run_summary_only') {
    return runCompleted;
  }
  return allowPerNodeBreakdown;
}

export function hasDisclosedAnswerOrVerdict(
  feedback: ProjectedNodeView['feedback']
): boolean {
  return (
    feedback !== undefined &&
    ((feedback.verdictFields !== undefined && Object.keys(feedback.verdictFields).length > 0) ||
      feedback.assets?.['answer'] !== undefined ||
      feedback.assets?.['solution'] !== undefined)
  );
}

export function sanitizeSnapshotForPlugin(
  snapshot: FactSnapshot,
  policies: PolicyBundle,
  runCompleted: boolean
): FactSnapshot {
  if (!isBlindFeedbackPolicy(policies)) {
    return snapshot;
  }
  if (isFeedbackReleased(policies, runCompleted, snapshot.run.runtimeOverrides.reviewReleased)) {
    return snapshot;
  }
  return {
    ...snapshot,
    verdictsByDelivery: {},
    jointVerdictsByAttempt: {},
  };
}
