/**
 * Pure 4A-1 Stateless Retrieval-Context Classifier (ownclass_v2.2.md §4A)
 *
 * Guarded by dual-stack `check-purity` (ZERO I/O, ZERO bare clock/random).
 * Classifies a verification evaluation into:
 * - `assisted`: hints/answers exposed or AI assistance active in run -> does NOT clear a mistake gap.
 * - `warm_follow_up` (趁热顺拐): inline lecture drill or repeated within warm window -> does NOT clear a mistake gap.
 * - `independent_practice` (常规独立): unassisted non-warm independent construction -> clears a mistake gap.
 * - `cold_transfer` (跨周期冷迁移): unassisted verification after >= coldGapMs (or distinct assessment) -> clears a mistake gap.
 */

export const DEFAULT_WARM_WINDOW_MS = 30 * 60 * 1000;
export const DEFAULT_COLD_GAP_MS = 24 * 60 * 60 * 1000;

export function classifyRetrievalContext({
  occurredAtMs,
  lastContactAtMs = null,
  exposureWatermark = 0,
  aiLevel = 0,
  containerKind = 'assignment',
  warmWindowMs = DEFAULT_WARM_WINDOW_MS,
  coldGapMs = DEFAULT_COLD_GAP_MS,
}) {
  if (!Number.isFinite(occurredAtMs)) {
    throw new Error('INVALID_OCCURRED_AT');
  }
  if (exposureWatermark > 0 || aiLevel > 0) {
    return Object.freeze({
      context: 'assisted',
      clearsGap: false,
      reason: exposureWatermark > 0 ? 'aid_or_answer_exposed_in_run' : 'ai_scaffolding_active_in_run',
    });
  }
  if (containerKind === 'inline_lecture') {
    return Object.freeze({
      context: 'warm_follow_up',
      clearsGap: false,
      reason: 'inline_lecture_immediate_drill',
    });
  }
  if (lastContactAtMs !== null && Number.isFinite(lastContactAtMs)) {
    const elapsedMs = occurredAtMs - lastContactAtMs;
    if (elapsedMs >= 0 && elapsedMs < warmWindowMs) {
      return Object.freeze({
        context: 'warm_follow_up',
        clearsGap: false,
        reason: 'within_warm_recency_window',
      });
    }
    if (elapsedMs >= coldGapMs) {
      return Object.freeze({
        context: 'cold_transfer',
        clearsGap: true,
        reason: 'unassisted_cross_cycle_cold_transfer',
      });
    }
  }
  return Object.freeze({
    context: 'independent_practice',
    clearsGap: true,
    reason: 'unassisted_independent_construction',
  });
}
