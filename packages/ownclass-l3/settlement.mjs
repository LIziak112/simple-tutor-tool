import { assertEventMatch } from './marks.mjs';
import { canReadFeedback } from './access.mjs';

function resolveSlots(state, weights, decisions, selfReviews) {
  return state.slots.map(({ kind, epoch }, slot) => {
    const { attempt, win, human, auto } = decisions[slot] ?? {};
    return {
      slot, kind, weightBp: weights[slot], epoch,
      submitted: Boolean(attempt),
      explicitBlank: attempt?.explicitBlank ?? false,
      attemptSeq: attempt?.seq ?? null,
      scoreAuto: auto?.bp ?? null,
      scoreManual: human?.bp ?? null,
      scoreSelf: selfReviews.get(attempt?.seq)?.bp ?? null,
      bp: win?.bp ?? null,
      winningChannel: win ? (win.human ? 'human' : 'auto') : null,
      needsHumanRecheck: Boolean(win && win.epoch < epoch),
    };
  });
}

function automaticScore(slots) {
  let weight = 0;
  let earned = 0;
  for (const { scoreAuto, weightBp } of slots) {
    if (scoreAuto === null) continue;
    weight += weightBp;
    earned += scoreAuto * weightBp;
  }
  return weight === 0 ? null : Math.round(earned / weight);
}

function resolveSelfReviews(row, attempts, reviews) {
  const winners = new Map();
  for (const review of reviews) {
    const parent = attempts.get(review.parentSeqs?.[0]);
    assertEventMatch(parent && review.lockId === row.lock && review.parentSeqs.length === 1 &&
      parent.slot === review.slot && review.errataEpoch !== null && review.errataEpoch >= parent.errataEpoch);
    const previous = winners.get(parent.seq);
    if (!previous || review.seq > previous.seq) winners.set(parent.seq, review);
  }
  return winners;
}

export function createSettlementReader(readRunRow, { readRunEvidence }, reduce) {
  function computeRunArbitration(db, row) {
    const state = typeof row.state === 'string' ? JSON.parse(row.state) : row.state;
    const weights = JSON.parse(row.weights);
    assertEventMatch(state.slots.length === weights.length);
    const sealed = state.phase === 'SUBMITTED_FROZEN' || state.phase === 'RELEASED';
    const { marks, attempts, selfReviews } = readRunEvidence(db, row.id);
    const { decisions, ...summary } = reduce(weights, state.slots.map(s => s.epoch), marks, sealed, true);
    const slots = resolveSlots(state, weights, decisions, resolveSelfReviews(row, attempts, selfReviews));
    const attemptAnchor = marks.findLast(m => m.attempt === undefined);
    return { state, summary, slots, attemptAnchor, decisions, marks };
  }

  function readRunSettlement(db, actor, runId) {
    const row = readRunRow(db, actor, runId);
    const teacher = actor.role === 'teacher';
    const { state, slots, summary } = computeRunArbitration(db, row);
    const effectiveReleased = state.phase === 'RELEASED';
    const visible = teacher || effectiveReleased;
    return {
      runId, studentId: row.student, phase: state.phase, effectiveReleased,
      ...(visible ? {
        evaluationStatus: summary.status,
        score: summary.score,
        scoreAuto: automaticScore(slots),
        pendingCount: slots.filter(s => s.submitted && s.bp === null).length,
        needsHumanRecheck: summary.needs_human_recheck,
      } : {}),
      slots: visible ? slots : slots.map(s => {
        const { slot, kind, weightBp, submitted, explicitBlank } = s;
        const feedback = canReadFeedback(row, actor.role, submitted);
        return { slot, kind, weightBp, submitted, explicitBlank, ...(feedback ? { bp: s.bp } : {}) };
      }),
    };
  }

  return { computeRunArbitration, readRunSettlement };
}
