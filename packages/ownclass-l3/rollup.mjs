/**
 * Pure L3.3 Multi-Attempt Rollup & Channel-Separated Evaluation Policy (`P1-1` / `G5` Old-Exam Equivalence).
 *
 * Pure deterministic module (zero I/O, zero wall-clock or random calls):
 * - Separates objective `scoreAuto` (`null` preserved when ungraded by deterministic engine — NEVER coerced to `0`),
 *   learner self-review `scoreSelf` (e.g. fixed-item ordering self-review, never counted as objective auto correct),
 *   and teacher manual rubric `scoreManual` (`weight = 9`, `stale_epoch -> needsHumanRecheck`).
 * - Supports all 4 rollup policies: `'first_attempt' | 'latest_attempt' | 'best_attempt' | 'first_pre_reveal'`.
 * - Tracks `hadPostRevealOnly` (`true` when attempts exist, zero attempts occurred before reference reveal
 *   `exposureWatermark < 2`, and at least one attempt occurred post-reveal `exposureWatermark >= 2`).
 */

export const SUPPORTED_ROLLUP_POLICIES = Object.freeze([
  'first_attempt',
  'latest_attempt',
  'best_attempt',
  'first_pre_reveal',
]);

function assertInvariant(cond, code) {
  if (!cond) throw new Error(code);
}

/**
 * Resolves channel-separated scores for a single attempt from unordered evaluation events.
 */
export function resolveAttemptChannels(attempt, evaluations, currentSlotEpoch, minValidAutoEpoch = attempt?.epoch ?? 0) {
  assertInvariant(
    attempt && Number.isSafeInteger(attempt.seq) && attempt.seq > 0,
    'INVALID_ATTEMPT_SEQ',
  );
  const matching = evaluations
    .filter((ev) => ev.attemptSeq === attempt.seq)
    .slice()
    .sort((a, b) => a.seq - b.seq);

  let autoWin = null;
  let selfWin = null;
  let humanWin = null;

  for (const ev of matching) {
    assertInvariant(
      Number.isSafeInteger(ev.seq) &&
        ev.seq > attempt.seq &&
        Number.isInteger(ev.bp) &&
        ev.bp >= 0 &&
        ev.bp <= 10000 &&
        Number.isInteger(ev.epoch) &&
        ev.epoch >= 0 &&
        ev.epoch <= currentSlotEpoch,
      'INVALID_EVAL_EVENT',
    );
    if (ev.channel === 'auto') {
      if (ev.epoch >= minValidAutoEpoch) {
        autoWin = ev;
      }
    } else if (ev.channel === 'self') {
      selfWin = ev;
    } else if (ev.channel === 'human') {
      humanWin = ev;
    } else {
      throw new Error('UNKNOWN_EVAL_CHANNEL');
    }
  }

  // `scoreAuto` MUST stay `null` when no deterministic auto evaluation exists for the valid epoch!
  const scoreAuto = autoWin ? autoWin.bp : null;
  const scoreSelf = selfWin ? selfWin.bp : null;
  const scoreManual = humanWin ? humanWin.bp : null;

  let winningChannel = null;
  let effectiveBp = null;
  let needsHumanRecheck = false;

  if (humanWin) {
    winningChannel = 'human';
    effectiveBp = humanWin.bp;
    needsHumanRecheck = humanWin.epoch < minValidAutoEpoch || humanWin.epoch < currentSlotEpoch;
  } else if (autoWin) {
    winningChannel = 'auto';
    effectiveBp = autoWin.bp;
  } else if (selfWin) {
    winningChannel = 'self';
    effectiveBp = selfWin.bp;
  }

  return {
    attemptSeq: attempt.seq,
    attemptEpoch: attempt.epoch ?? 0,
    exposureWatermark: attempt.exposureWatermark ?? 0,
    isPreReveal: (attempt.exposureWatermark ?? 0) < 2,
    scoreAuto,
    scoreSelf,
    scoreManual,
    winningChannel,
    effectiveBp,
    isSelfAuthoredWin: winningChannel === 'self',
    needsHumanRecheck,
  };
}

/**
 * Evaluates a slot's multi-attempt history under the configured rollup policy.
 */
export function evaluateSlotRollupPolicy({
  policy = 'latest_attempt',
  currentSlotEpoch = 0,
  attempts = [],
  evaluations = [],
}) {
  assertInvariant(
    SUPPORTED_ROLLUP_POLICIES.includes(policy),
    'UNSUPPORTED_ROLLUP_POLICY',
  );
  const sortedRawAttempts = attempts.slice().sort((a, b) => a.seq - b.seq);

  if (sortedRawAttempts.length === 0) {
    return {
      policy,
      attemptCount: 0,
      hadPostRevealOnly: false,
      winningAttemptSeq: null,
      scoreAuto: null,
      scoreSelf: null,
      scoreManual: null,
      effectiveBp: null,
      winningChannel: null,
      isSelfAuthoredWin: false,
      needsHumanRecheck: false,
      postRevealLatestBp: null,
    };
  }

  const latestAttemptEpoch = sortedRawAttempts.at(-1).epoch ?? (sortedRawAttempts.length - 1);
  const errataOccurred = currentSlotEpoch > latestAttemptEpoch;
  const orderedAttempts = sortedRawAttempts.map((att, idx) => {
    const attEpoch = att.epoch ?? idx;
    const minValidAutoEpoch = errataOccurred ? currentSlotEpoch : attEpoch;
    return resolveAttemptChannels({ ...att, epoch: attEpoch }, evaluations, currentSlotEpoch, minValidAutoEpoch);
  });

  const preRevealAttempts = orderedAttempts.filter((a) => a.isPreReveal);
  const hadPostRevealOnly = preRevealAttempts.length === 0;
  const latestResolved = orderedAttempts.at(-1);

  if (policy === 'first_pre_reveal' && hadPostRevealOnly) {
    return {
      policy,
      attemptCount: orderedAttempts.length,
      hadPostRevealOnly: true,
      winningAttemptSeq: null,
      scoreAuto: latestResolved.scoreAuto,
      scoreSelf: latestResolved.scoreSelf,
      scoreManual: latestResolved.scoreManual,
      effectiveBp: latestResolved.effectiveBp !== null ? 0 : null,
      winningChannel: latestResolved.winningChannel,
      isSelfAuthoredWin: latestResolved.isSelfAuthoredWin,
      needsHumanRecheck: latestResolved.needsHumanRecheck,
      postRevealLatestBp: latestResolved.effectiveBp,
    };
  }

  let selected;
  if (policy === 'first_attempt') {
    selected = orderedAttempts[0];
  } else if (policy === 'first_pre_reveal') {
    selected = preRevealAttempts[0];
  } else if (policy === 'best_attempt') {
    selected = orderedAttempts.reduce((best, cur) => {
      if (best.effectiveBp === null) return cur;
      if (cur.effectiveBp === null) return best;
      return cur.effectiveBp > best.effectiveBp ? cur : best;
    }, orderedAttempts[0]);
  } else {
    selected = latestResolved;
  }

  return {
    policy,
    attemptCount: orderedAttempts.length,
    hadPostRevealOnly,
    winningAttemptSeq: selected.attemptSeq,
    scoreAuto: selected.scoreAuto,
    scoreSelf: selected.scoreSelf,
    scoreManual: selected.scoreManual,
    effectiveBp: selected.effectiveBp,
    winningChannel: selected.winningChannel,
    isSelfAuthoredWin: selected.isSelfAuthoredWin,
    needsHumanRecheck: selected.needsHumanRecheck,
    postRevealLatestBp: hadPostRevealOnly ? latestResolved.effectiveBp : null,
  };
}
