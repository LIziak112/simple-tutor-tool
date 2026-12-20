/**
 * Independent Naive Reference Oracle for RollupPolicy (VeriTile-style Reference Equivalence)
 *
 * Written intentionally as simple, unoptimized first-principles code to cross-check
 * DefaultRollupPolicy under thousands of randomized command streams.
 */

export function naiveEvaluateRun(spec, snapshot) {
  const cfg = snapshot.run.frozenPolicies.rollup;
  const objLanes = new Set(cfg.objectiveLanes);

  let denominator = 0;
  let objectiveCorrect = 0;
  let selfAuthoredPassed = 0;
  let pendingEval = 0;
  let postRevealOnly = 0;
  let explicitBlank = 0;
  let unanswered = 0;

  for (const node of spec.nodes) {
    if (node.completionRole === 'optional_scaffold') continue;
    const deliveries = snapshot.deliveriesByNode[node.nodeId] ?? [];
    const attempts = [...(snapshot.attemptsByNode[node.nodeId] ?? [])].sort((a, b) => a.sequence - b.sequence);
    const hasEval = Boolean(node.nodeEvaluatorDriverId) || node.slots.some((s) => Boolean(s.evaluatorDriverId));

    // Resolve each attempt naively (single-slot scalar or joint)
    const perAttempt = attempts.map((att) => {
      const attDelivs = deliveries.filter((d) => d.attemptId === att.attemptId).sort((a, b) => a.runSeq - b.runSeq);
      const lastDeliv = attDelivs[attDelivs.length - 1];
      if (!lastDeliv) return { att, status: 'unscored', outcome: undefined, isSelf: false, lane: undefined };
      const rawVerdicts = snapshot.verdictsByDelivery[lastDeliv.factId] ?? [];
      const revoked = new Set(rawVerdicts.filter((v) => v.action === 'revoke').map((v) => v.revokedFactId));
      const active = rawVerdicts.filter((v) => v.action === 'assert' && !revoked.has(v.factId));
      if (active.length === 0) {
        return {
          att,
          status: snapshot.pendingEvalDeliveryIds.has(lastDeliv.factId) ? 'pending' : 'unscored',
          outcome: undefined,
          isSelf: false,
          lane: undefined,
        };
      }
      const isExcludedSelf = (v) => Boolean(cfg.excludeSelfAuthoredFromObjective && objLanes.has(v.lane) && v.isSelfAuthored);
      const nonSelf = active.filter((v) => !isExcludedSelf(v));
      const hadRevokedNonSelf = rawVerdicts.some((v) => v.action === 'assert' && revoked.has(v.factId) && !isExcludedSelf(v));
      if (nonSelf.length === 0 && hadRevokedNonSelf && !cfg.fallbackToSelfAuthoredOnRevoke && cfg.objectiveLanes.length > 0) {
        return {
          att,
          status: snapshot.pendingEvalDeliveryIds.has(lastDeliv.factId) ? 'pending' : 'unscored',
          outcome: undefined,
          isSelf: false,
          lane: undefined,
        };
      }
      const pool = nonSelf.length > 0 ? nonSelf : [...active];
      pool.sort((a, b) => {
        const ra = cfg.lanePrecedence.indexOf(a.lane);
        const rb = cfg.lanePrecedence.indexOf(b.lane);
        const rA = ra === -1 ? 9999 : ra;
        const rB = rb === -1 ? 9999 : rb;
        if (rA !== rB) return rA - rB;
        return b.casRevision - a.casRevision || b.runSeq - a.runSeq;
      });
      const win = pool[0];
      return { att, status: 'resolved', outcome: win.outcome, isSelf: win.isSelfAuthored, lane: win.lane };
    });

    let chosen;
    let isPostRevealOnly = false;
    if (perAttempt.length > 0) {
      if (cfg.attemptAggregation === 'first_attempt') chosen = perAttempt[0];
      else if (cfg.attemptAggregation === 'latest_attempt') chosen = perAttempt[perAttempt.length - 1];
      else if (cfg.attemptAggregation === 'first_pre_reveal') {
        const preIds = new Set(deliveries.filter((d) => !d.isPostReveal).map((d) => d.attemptId));
        const pre = perAttempt.filter((x) => preIds.has(x.att.attemptId));
        if (pre.length > 0) chosen = pre[0];
        else if (deliveries.length > 0) {
          isPostRevealOnly = true;
          chosen = perAttempt[0];
        }
      } else {
        chosen = [...perAttempt].sort((a, b) => (b.outcome === 'correct' ? 1 : 0) - (a.outcome === 'correct' ? 1 : 0))[0];
      }
    }

    if (!hasEval && (!chosen || chosen.status === 'unscored')) continue;
    denominator++;

    const allBlank = deliveries.length > 0 && deliveries.every((d) => d.entries.every((e) => e.payload.kind === 'explicit_blank'));
    if (deliveries.length === 0) unanswered++;
    else if (allBlank) explicitBlank++;
    else if (isPostRevealOnly) postRevealOnly++;
    else if (chosen?.status === 'pending') pendingEval++;
    else if (chosen?.status === 'resolved' && chosen.outcome === 'correct') {
      if (!chosen.isSelf && objLanes.has(chosen.lane)) objectiveCorrect++;
      else if (chosen.isSelf) selfAuthoredPassed++;
    }
  }

  const numerator =
    cfg.summaryBasis === 'objective_and_self_combined'
      ? Math.min(denominator, objectiveCorrect + selfAuthoredPassed)
      : Math.min(denominator, objectiveCorrect);

  return {
    numerator,
    denominator,
    breakdown: { objectiveCorrect, selfAuthoredPassed, pendingEval, postRevealOnly, explicitBlank, unanswered },
  };
}
