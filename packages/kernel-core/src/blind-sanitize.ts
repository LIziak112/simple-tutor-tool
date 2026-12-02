/**
 * Layer 0 Blind-Mode Snapshot Sanitizer (v2.7 A7 / INV-1)
 *
 * Strips hidden verdicts from FactSnapshot before handing it to any CustomPolicyPlugin
 * when blind feedback mode has not reached its release condition.
 */
import type { FactSnapshot, PolicyBundle } from './contracts.js';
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
