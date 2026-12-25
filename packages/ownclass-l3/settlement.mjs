import { assertEventMatch } from './marks.mjs';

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

function resolveSelfReviews(row, marks, reviews) {
  const winners = new Map();
  if (!reviews.length) return winners;
  const attempts = new Map(marks.filter(m => m.attempt === undefined).map(m => [m.seq, m]));
  for (const review of reviews) {
    const parent = attempts.get(review.parentSeqs?.[0]);
    assertEventMatch(parent && review.lockId === row.lock && review.parentSeqs.length === 1 &&
      parent.i === review.slot && review.errataEpoch !== null && review.errataEpoch >= parent.epoch);
    const previous = winners.get(parent.seq);
    if (!previous || review.seq > previous.seq) winners.set(parent.seq, review);
  }
  return winners;
}

export function createSettlementReader(prepare, { readRunEvidence }, reduce) {
  function computeRunArbitration(db, row) {
    const state = JSON.parse(row.state);
    const weights = JSON.parse(row.weights);
    assertEventMatch(state.slots.length === weights.length);
    const sealed = state.phase === 'SUBMITTED_FROZEN' || state.phase === 'RELEASED';
    const { marks, selfReviews } = readRunEvidence(db, row.id);
    const { decisions, ...summary } = reduce(weights, state.slots.map(s => s.epoch), marks, sealed, true);
    const slots = resolveSlots(state, weights, decisions, resolveSelfReviews(row, marks, selfReviews));
    const attemptAnchor = marks.findLast(m => m.attempt === undefined);
    return { state, summary, slots, attemptAnchor };
  }

  function readRunSettlement(db, actor, runId) {
    const teacher = actor?.role === 'teacher';
    if ((!teacher && actor?.role !== 'student') ||
        ![actor.id, actor.space, runId].every(x => typeof x === 'string' && x.length)) {
      throw new Error('INVALID_OR_DENIED');
    }
    const row = prepare(db, `SELECT r.id, r.lock, r.student, r.state, l.weights, c.policy_json
      FROM oc_runs r JOIN snapshot_locks l ON l.lock_id=r.lock AND l.space_id=r.space
      LEFT JOIN cohort_sessions c ON c.cohort_id=r.cohort_id AND c.space_id=r.space
      WHERE r.space=? AND r.id=?`).get(actor.space, runId);
    if (!row || (!teacher && row.student !== actor.id)) throw new Error('INVALID_OR_DENIED');
    const { state, slots, summary } = computeRunArbitration(db, row);
    const policy = JSON.parse(row.policy_json ?? '{}');
    const perQuestion = policy.allowPerQuestionFeedback === true || policy.isLesson === true;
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
        return { slot, kind, weightBp, submitted, explicitBlank, ...(perQuestion && submitted ? { bp: s.bp } : {}) };
      }),
    };
  }

  return { computeRunArbitration, readRunSettlement };
}
