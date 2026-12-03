/**
 * Layer 0 Deterministic Four-Layer RollupPolicy (v2.7 Phase 3A)
 *
 * Layer 1: Unit & EffectiveVerdict resolution (structured VerdictTarget, revoke, lanePrecedence, isSelfAuthored filter)
 * Layer 2: Attempt rollup (slot amend chains, carry_correct_slots retroactive invalidation, attempt_joint runSeq watermark)
 * Layer 3: Node rollup (first_attempt / latest_attempt / best_attempt / first_pre_reveal + hadPostRevealOnly)
 * Layer 4: Run rollup (RunProgressSummary + RunAggregateSummary + blind-sanitized CustomPolicyPlugin.evaluateRollup)
 */
import type {
  AttemptAnchor,
  AttemptRollupResult,
  CustomPolicyPlugin,
  DeliveryFact,
  DeliveryId,
  EffectiveVerdict,
  FactId,
  FactSnapshot,
  NodeId,
  NodeRollupResult,
  NodeSpec,
  PolicyEvalInput,
  RollupPolicy,
  RollupPolicyConfig,
  RunProgressSummary,
  RunRollupDetail,
  SlotId,
  UnitEffectiveVerdict,
  VerdictFact,
  VerdictOutcome,
  VerdictTarget,
} from './contracts.js';
import { isBlindFeedbackPolicy, mergePolicyBundle } from './spec-compiler.js';
import { isFeedbackReleased, sanitizeSnapshotForPlugin } from './blind-sanitize.js';

export function computeEffectiveDeadline(input: PolicyEvalInput): string | undefined {
  const { run } = input.snapshot;
  if (run.runtimeOverrides.deadlineExtendedTo) {
    return run.runtimeOverrides.deadlineExtendedTo;
  }
  const timing = run.frozenPolicies.timing;
  if (timing.mode === 'none') return undefined;
  if (timing.fixedDeadlineAt) return timing.fixedDeadlineAt;
  if (typeof timing.limitSeconds === 'number' && timing.limitSeconds > 0) {
    const startMs = Date.parse(run.createdAt);
    if (Number.isFinite(startMs)) {
      return new Date(startMs + timing.limitSeconds * 1000).toISOString();
    }
  }
  return undefined;
}

const OUTCOME_SEVERITY: Readonly<Record<VerdictOutcome, number>> = {
  correct: 5,
  partial: 4,
  incomplete: 3,
  uncertain: 2,
  incorrect: 1,
  unscorable: 0,
};

function targetIdentity(t: VerdictTarget): string {
  if (t.scope === 'slot') {
    return JSON.stringify(['slot', t.deliveryId, t.slotId, t.unitId, t.objectiveId ?? null]);
  }
  return JSON.stringify([
    'attempt_joint',
    t.attemptId,
    t.deliveryWatermarkRunSeq,
    t.unitId,
    t.objectiveId ?? null,
  ]);
}

function laneRank(lane: string, precedence: readonly string[]): number {
  const idx = precedence.indexOf(lane);
  return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
}

function outcomeNumericScore(v: EffectiveVerdict): number {
  if (typeof v.score === 'number') return v.score;
  if (v.outcome === 'correct') return 1;
  if (v.outcome === 'partial') return 0.5;
  return 0;
}

export function getLatestLeafDeliveriesBySlot(
  deliveries: readonly DeliveryFact[]
): ReadonlyMap<SlotId, DeliveryFact> {
  const sorted = [...deliveries].sort((a, b) => a.runSeq - b.runSeq);
  const bySlot = new Map<SlotId, DeliveryFact>();
  for (const d of sorted) {
    for (const entry of d.entries) {
      bySlot.set(entry.slotId, d);
    }
  }
  return bySlot;
}

export class DefaultRollupPolicy implements RollupPolicy {
  private readonly plugins: ReadonlyMap<string, CustomPolicyPlugin>;

  constructor(plugins?: ReadonlyMap<string, CustomPolicyPlugin>) {
    this.plugins = plugins ?? new Map();
  }

  resolveEffectiveVerdict(
    verdicts: readonly VerdictFact[],
    hasPendingJob: boolean,
    config: RollupPolicyConfig
  ): EffectiveVerdict {
    if (verdicts.length === 0) {
      return {
        status: hasPendingJob ? 'pending' : 'unscored',
        diagnosticTags: [],
        unitVerdicts: [],
      };
    }

    // Group verdicts by structured target identity
    const grouped = new Map<string, VerdictFact[]>();
    for (const v of verdicts) {
      const id = targetIdentity(v.target);
      const list = grouped.get(id);
      if (list) list.push(v);
      else grouped.set(id, [v]);
    }

    const objectiveLaneSet = new Set(config.objectiveLanes);
    const unitVerdicts: UnitEffectiveVerdict[] = [];

    for (const group of grouped.values()) {
      const sorted = [...group].sort((a, b) => a.casRevision - b.casRevision || a.runSeq - b.runSeq);
      const latestCasRevision = sorted[sorted.length - 1]!.casRevision;
      const target = sorted[0]!.target;

      const revokedIds = new Set<FactId>();
      for (const v of sorted) {
        if (v.action === 'revoke' && v.revokedFactId) {
          revokedIds.add(v.revokedFactId);
        }
      }

      const activeAsserts = sorted.filter((v) => v.action === 'assert' && !revokedIds.has(v.factId));
      if (activeAsserts.length === 0) {
        unitVerdicts.push({
          target,
          status: hasPendingJob ? 'pending' : 'unscored',
          diagnosticTags: [],
          latestCasRevision,
        });
        continue;
      }

      // Separate non-self objective candidates vs self-authored candidates
      const nonSelfCandidates = activeAsserts.filter(
        (v) => !(config.excludeSelfAuthoredFromObjective && objectiveLaneSet.has(v.lane) && v.isSelfAuthored)
      );
      const eligible =
        nonSelfCandidates.length > 0
          ? nonSelfCandidates
          : config.fallbackToSelfAuthoredOnRevoke || config.objectiveLanes.length === 0
            ? activeAsserts
            : [];

      if (eligible.length === 0) {
        // Only self-authored verdicts exist on an objective lane with exclusion enforced
        const selfBest = [...activeAsserts].sort(
          (a, b) => b.casRevision - a.casRevision || b.runSeq - a.runSeq
        )[0]!;
        unitVerdicts.push({
          target,
          status: 'resolved',
          ...(selfBest.outcome !== undefined ? { outcome: selfBest.outcome } : {}),
          ...(selfBest.score !== undefined ? { score: selfBest.score } : {}),
          ...(selfBest.grade !== undefined ? { grade: selfBest.grade } : {}),
          diagnosticTags: [...(selfBest.diagnosticTags ?? [])],
          ...(selfBest.rationale !== undefined ? { rationale: selfBest.rationale } : {}),
          winningLane: selfBest.lane,
          winningIsSelfAuthored: true,
          winningFactId: selfBest.factId,
          latestCasRevision,
        });
        continue;
      }

      // Winner by lanePrecedence, tie-break by highest casRevision then runSeq
      eligible.sort((a, b) => {
        const rDiff = laneRank(a.lane, config.lanePrecedence) - laneRank(b.lane, config.lanePrecedence);
        if (rDiff !== 0) return rDiff;
        if (b.casRevision !== a.casRevision) return b.casRevision - a.casRevision;
        return b.runSeq - a.runSeq;
      });
      const winner = eligible[0]!;
      unitVerdicts.push({
        target,
        status: 'resolved',
        ...(winner.outcome !== undefined ? { outcome: winner.outcome } : {}),
        ...(winner.score !== undefined ? { score: winner.score } : {}),
        ...(winner.grade !== undefined ? { grade: winner.grade } : {}),
        diagnosticTags: [...(winner.diagnosticTags ?? [])],
        ...(winner.rationale !== undefined ? { rationale: winner.rationale } : {}),
        winningLane: winner.lane,
        winningIsSelfAuthored: winner.isSelfAuthored,
        winningFactId: winner.factId,
        latestCasRevision,
      });
    }

    // Aggregate unitVerdicts into EffectiveVerdict
    const resolvedUnits = unitVerdicts.filter((u) => u.status === 'resolved');
    if (resolvedUnits.length === 0) {
      const anyPending = hasPendingJob || unitVerdicts.some((u) => u.status === 'pending');
      return {
        status: anyPending ? 'pending' : 'unscored',
        diagnosticTags: [],
        unitVerdicts,
      };
    }

    const allTags = new Set<string>();
    for (const u of resolvedUnits) {
      for (const t of u.diagnosticTags) allTags.add(t);
    }
    const diagnosticTags = [...allTags].sort();
    const anySelf = resolvedUnits.some((u) => u.winningIsSelfAuthored === true);
    const winningLane = resolvedUnits[0]!.winningLane;

    let aggOutcome: VerdictOutcome;
    let aggScore: number | undefined;

    if (config.unitAggregation === 'mean_score') {
      const scores = resolvedUnits.map((u) =>
        typeof u.score === 'number' ? u.score : u.outcome === 'correct' ? 1 : u.outcome === 'partial' ? 0.5 : 0
      );
      aggScore = scores.reduce((a, b) => a + b, 0) / scores.length;
      aggOutcome = aggScore >= 1 ? 'correct' : aggScore > 0 ? 'partial' : 'incorrect';
    } else if (config.unitAggregation === 'worst_outcome') {
      let worst: VerdictOutcome = 'correct';
      for (const u of resolvedUnits) {
        const o = u.outcome ?? 'unscorable';
        if (OUTCOME_SEVERITY[o] < OUTCOME_SEVERITY[worst]) worst = o;
      }
      aggOutcome = worst;
      const numeric = resolvedUnits.filter((u) => typeof u.score === 'number');
      if (numeric.length === resolvedUnits.length) {
        aggScore = Math.min(...numeric.map((u) => u.score!));
      }
    } else {
      // all_correct
      if (resolvedUnits.every((u) => u.outcome === 'correct')) {
        aggOutcome = 'correct';
      } else if (resolvedUnits.some((u) => u.outcome === 'incomplete')) {
        aggOutcome = 'incomplete';
      } else if (resolvedUnits.some((u) => u.outcome === 'unscorable')) {
        aggOutcome = 'unscorable';
      } else if (resolvedUnits.some((u) => u.outcome === 'uncertain')) {
        aggOutcome = 'uncertain';
      } else if (resolvedUnits.some((u) => u.outcome === 'partial' || u.outcome === 'correct')) {
        aggOutcome = 'partial';
      } else {
        aggOutcome = 'incorrect';
      }
      const numeric = resolvedUnits.filter((u) => typeof u.score === 'number');
      if (numeric.length === resolvedUnits.length) {
        aggScore = numeric.reduce((a, b) => a + b.score!, 0) / numeric.length;
      }
    }

    return {
      status: 'resolved',
      outcome: aggOutcome,
      ...(aggScore !== undefined ? { score: aggScore } : {}),
      ...(resolvedUnits.length === 1 && resolvedUnits[0]!.grade !== undefined ? { grade: resolvedUnits[0]!.grade } : {}),
      diagnosticTags,
      ...(winningLane !== undefined ? { winningLane } : {}),
      winningIsSelfAuthored: anySelf,
      unitVerdicts,
    };
  }

  evaluateAttempt(
    node: NodeSpec,
    attempt: AttemptAnchor,
    allNodeDeliveries: readonly DeliveryFact[],
    priorAttemptResult: AttemptRollupResult | undefined,
    snapshot: FactSnapshot,
    config: RollupPolicyConfig
  ): AttemptRollupResult {
    const attemptDeliveries = allNodeDeliveries.filter((d) => d.attemptId === attempt.attemptId);
    const leafBySlot = getLatestLeafDeliveriesBySlot(attemptDeliveries);
    const slotResults: Record<SlotId, EffectiveVerdict & { readonly carriedOverFromAttemptId?: AttemptAnchor['attemptId'] }> =
      {} as Record<SlotId, EffectiveVerdict & { readonly carriedOverFromAttemptId?: AttemptAnchor['attemptId'] }>;

    for (const slot of node.slots) {
      const leaf = leafBySlot.get(slot.slotId);
      if (leaf) {
        const allVerdicts = (snapshot.verdictsByDelivery[leaf.factId] ?? []).filter(
          (v) => v.target.scope === 'slot' && v.target.slotId === slot.slotId
        );
        const hasPending = snapshot.pendingEvalDeliveryIds.has(leaf.factId);
        slotResults[slot.slotId] = this.resolveEffectiveVerdict(allVerdicts, hasPending, config);
      } else if (
        node.retrySlotCarryOver === 'carry_correct_slots' &&
        priorAttemptResult &&
        priorAttemptResult.slotResults[slot.slotId]?.outcome === 'correct'
      ) {
        // P0-4 retroactive carry-over: only valid while prior slot remains effective 'correct'
        const inherited = priorAttemptResult.slotResults[slot.slotId]!;
        slotResults[slot.slotId] = {
          ...inherited,
          carriedOverFromAttemptId: inherited.carriedOverFromAttemptId ?? priorAttemptResult.attemptId,
        };
      } else {
        slotResults[slot.slotId] = { status: 'unscored', diagnosticTags: [], unitVerdicts: [] };
      }
    }

    // Attempt-level joint evaluation (P0-2 / INV-2): strictly highest deliveryWatermarkRunSeq wins
    if (node.nodeEvaluatorDriverId) {
      const allJoint = snapshot.jointVerdictsByAttempt[attempt.attemptId] ?? [];
      const anyAttemptPending = attemptDeliveries.some((d) => snapshot.pendingEvalDeliveryIds.has(d.factId));

      // Determine highest deliveryWatermarkRunSeq that has at least one non-revoked assert
      const revokedIds = new Set<FactId>();
      for (const v of allJoint) {
        if (v.action === 'revoke' && v.revokedFactId) revokedIds.add(v.revokedFactId);
      }
      let maxWm = -1;
      for (const v of allJoint) {
        if (
          v.target.scope === 'attempt_joint' &&
          v.action === 'assert' &&
          !revokedIds.has(v.factId) &&
          v.target.deliveryWatermarkRunSeq > maxWm
        ) {
          maxWm = v.target.deliveryWatermarkRunSeq;
        }
      }

      const isTeacherOverride = (result: EffectiveVerdict) => result.status === 'resolved' &&
        result.unitVerdicts.some(unit => unit.winningLane === 'manual' && !unit.winningIsSelfAuthored);
      const maxDeliveryRunSeq = attemptDeliveries.reduce((m, d) => Math.max(m, d.runSeq), 0);
      if (maxWm < 0) {
        if (!anyAttemptPending && node.slots.length > 0 && node.slots.every(slot => isTeacherOverride(slotResults[slot.slotId]!))) {
          return this.aggregateSlots(node, attempt, slotResults, node.slots.map(slot => ({ slot, res: slotResults[slot.slotId]! })));
        }
        return {
          attemptId: attempt.attemptId,
          sequence: attempt.sequence,
          effective: {
            status: anyAttemptPending ? 'pending' : 'unscored',
            diagnosticTags: [],
            unitVerdicts: [],
          },
          slotResults,
        };
      }

      // If a newer delivery exists AND is still pending eval, keep pending until newer watermark arrives
      const newerPending =
        maxDeliveryRunSeq > maxWm &&
        attemptDeliveries.some((d) => d.runSeq > maxWm && snapshot.pendingEvalDeliveryIds.has(d.factId));
      if (newerPending) {
        return {
          attemptId: attempt.attemptId,
          sequence: attempt.sequence,
          effective: { status: 'pending', diagnosticTags: [], unitVerdicts: [] },
          slotResults,
        };
      }

      const topWmVerdicts = allJoint.filter(
        (v) => v.target.scope === 'attempt_joint' && v.target.deliveryWatermarkRunSeq === maxWm
      );
      const effective = this.resolveEffectiveVerdict(topWmVerdicts, false, config);
      const manualSlots = node.slots.filter(({ slotId }) => {
        const result = slotResults[slotId]!;
        return isTeacherOverride(result) &&
          laneRank('manual', config.lanePrecedence) <= laneRank(effective.winningLane ?? '', config.lanePrecedence);
      });
      if (manualSlots.length === 0) return { attemptId: attempt.attemptId, sequence: attempt.sequence, effective, slotResults };
      const reviewed = new Set(manualSlots.map(slot => slot.slotId));
      const results = node.slots.map(slot => ({ slot, res: reviewed.has(slot.slotId) ? slotResults[slot.slotId]! : effective }));
      return this.aggregateSlots(node, attempt, slotResults, results);
    }
    return this.aggregateSlots(node, attempt, slotResults, node.slots.map(slot => ({ slot, res: slotResults[slot.slotId]! })));
  }

  private aggregateSlots(node: NodeSpec, attempt: AttemptAnchor, slotResults: AttemptRollupResult['slotResults'],
    slotList: readonly { slot: NodeSpec['slots'][number]; res: EffectiveVerdict }[]): AttemptRollupResult {
    // Slot-aggregated attempt effective verdict
    const anyPending = slotList.some((x) => x.res.status === 'pending');
    const resolvedSlots = slotList.filter((x) => x.res.status === 'resolved');
    if (resolvedSlots.length === 0) {
      return {
        attemptId: attempt.attemptId,
        sequence: attempt.sequence,
        effective: { status: anyPending ? 'pending' : 'unscored', diagnosticTags: [], unitVerdicts: [] },
        slotResults,
      };
    }

    const tags = new Set<string>();
    const allUnits = new Set<UnitEffectiveVerdict>();
    for (const { res } of resolvedSlots) {
      for (const t of res.diagnosticTags) tags.add(t);
      for (const u of res.unitVerdicts) allUnits.add(u);
    }
    const anySelf = resolvedSlots.some((x) => x.res.winningIsSelfAuthored === true);
    const winningLane = resolvedSlots[0]!.res.winningLane;

    const totalWeight = slotList.reduce((acc, x) => acc + (x.slot.weight ?? 1), 0);
    const weightedScore =
      slotList.reduce((acc, x) => acc + outcomeNumericScore(x.res) * (x.slot.weight ?? 1), 0) / totalWeight;

    let outcome: VerdictOutcome;
    const mode = node.slotAggregation ?? 'all_correct_required';
    if (mode === 'pass_threshold') {
      const thr = node.slotPassThreshold ?? 1;
      outcome = weightedScore >= thr ? 'correct' : weightedScore > 0 ? 'partial' : 'incorrect';
    } else if (mode === 'weighted_average') {
      outcome = weightedScore >= 1 ? 'correct' : weightedScore > 0 ? 'partial' : 'incorrect';
    } else {
      if (slotList.every((x) => x.res.outcome === 'correct')) outcome = 'correct';
      else if (slotList.some((x) => x.res.outcome === 'incomplete')) outcome = 'incomplete';
      else if (slotList.some((x) => x.res.outcome === 'unscorable')) outcome = 'unscorable';
      else if (slotList.some((x) => x.res.outcome === 'uncertain')) outcome = 'uncertain';
      else if (slotList.some((x) => x.res.outcome === 'correct' || x.res.outcome === 'partial')) outcome = 'partial';
      else outcome = 'incorrect';
    }

    return {
      attemptId: attempt.attemptId,
      sequence: attempt.sequence,
      effective: {
        status: anyPending ? 'pending' : 'resolved',
        outcome,
        score: weightedScore,
        diagnosticTags: [...tags].sort(),
        ...(winningLane !== undefined ? { winningLane } : {}),
        winningIsSelfAuthored: anySelf,
        unitVerdicts: [...allUnits],
      },
      slotResults,
    };
  }

  evaluateRun(
    input: PolicyEvalInput,
    customBasis?: RollupPolicyConfig['summaryBasis']
  ): RunRollupDetail {
    return this.evaluateWithActivation(input, customBasis).rollup;
  }

  evaluateWithActivation(
    input: PolicyEvalInput,
    customBasis?: RollupPolicyConfig['summaryBasis'],
    releaseCheckpoint = false
  ): { rollup: RunRollupDetail; activeNodes: ReadonlySet<NodeId>; completedNodes: ReadonlySet<NodeId>; runCompleted: boolean } {
    const { spec, snapshot } = input;
    const deadline = computeEffectiveDeadline(input);
    const timing = snapshot.run.frozenPolicies.timing;
    const closedByDeadline = timing.mode === 'hard_deadline' && deadline !== undefined &&
      Date.parse(snapshot.now) >= Date.parse(deadline) + (timing.gracePeriodSeconds ?? 0) * 1000;
    const completedNodes = new Set<NodeId>();
    const latestResolvedTags = new Map<NodeId, readonly string[]>();
    let deferredBranch = false;
    let completedRequired = 0;
    const baseRollupCfg = snapshot.run.frozenPolicies.rollup;
    const summaryBasis = customBasis ?? baseRollupCfg.summaryBasis;
    const objectiveLaneSet = new Set(baseRollupCfg.objectiveLanes);

    const nodeMap = new Map<NodeId, NodeSpec>();
    for (const n of spec.nodes) nodeMap.set(n.nodeId, n);

    const nodes: Record<NodeId, NodeRollupResult> = {} as Record<NodeId, NodeRollupResult>;
    const activeNodes = new Set<NodeId>();

    // Progress counters (purely submission-based, zero correctness leakage)
    let totalRequiredNodes = 0;
    let submittedNodes = 0;
    let explicitBlankNodes = 0;
    let unansweredNodes = 0;

    // Aggregate counters
    let denominator = 0;
    let objectiveCorrect = 0;
    let selfAuthoredPassed = 0;
    let pendingEval = 0;
    let postRevealOnly = 0;
    let explicitBlank = 0;
    let unanswered = 0;

    for (const nodeId of spec.topologicalOrder) {
      const node = nodeMap.get(nodeId)!;
      const nodePolicy = mergePolicyBundle(snapshot.run.frozenPolicies, node.policyOverrides);
      const deliveries = snapshot.deliveriesByNode[nodeId] ?? [];
      const attempts = [...(snapshot.attemptsByNode[nodeId] ?? [])].sort((a, b) => a.sequence - b.sequence);

      // Compute activation (sticky_on_delivery default)
      let isActive = true;
      if (node.activationCondition && node.activationCondition.kind !== 'always') {
        const sticky = (node.activationMode ?? 'sticky_on_delivery') === 'sticky_on_delivery';
        if (sticky && deliveries.length > 0) {
          isActive = true;
        } else {
          const cond = node.activationCondition;
          const upResult = nodes[cond.nodeId];
          const upstream = nodeMap.get(cond.nodeId)!;
          const upstreamPolicy = mergePolicyBundle(snapshot.run.frozenPolicies, upstream.policyOverrides);
          if (cond.kind !== 'on_scaffold_used' &&
              !isFeedbackReleased(upstreamPolicy, releaseCheckpoint, snapshot.run.runtimeOverrides.reviewReleased)) {
            isActive = false;
            if (isFeedbackReleased(upstreamPolicy, true, snapshot.run.runtimeOverrides.reviewReleased)) deferredBranch = true;
          } else if (cond.kind === 'on_upstream_outcome') {
            isActive = Boolean(
              upResult && upResult.effective.outcome && cond.outcomes.includes(upResult.effective.outcome)
            );
          } else if (cond.kind === 'on_diagnostic_tag') {
            const selectedTags = upResult?.effective.diagnosticTags ?? [];
            const upTags = new Set(cond.source === 'rollup_effective' ? selectedTags : latestResolvedTags.get(cond.nodeId) ?? selectedTags);
            const matchMode = cond.matchMode ?? 'any';
            isActive =
              matchMode === 'all'
                ? cond.tags.every((t) => upTags.has(t))
                : cond.tags.some((t) => upTags.has(t));
          } else if (cond.kind === 'on_scaffold_used') {
            const obs = snapshot.stateObservationsByNode[cond.nodeId] ?? [];
            isActive = obs.some(
              (o) => o.observationType === 'scaffold_used' && o.meta?.['scaffoldId'] === cond.scaffoldId
            );
          }
        }
      }
      if (isActive) activeNodes.add(nodeId);

      // Roll up attempts sequentially (enabling carry_correct_slots)
      const attemptResults: AttemptRollupResult[] = [];
      for (const att of attempts) {
        const prior = attemptResults[attemptResults.length - 1];
        const result = this.evaluateAttempt(node, att, deliveries, prior, snapshot, nodePolicy.rollup);
        attemptResults.push(result);
        if (result.effective.status === 'resolved') latestResolvedTags.set(nodeId, result.effective.diagnosticTags);
      }

      // Select winning attempt per attemptAggregation
      const basis = nodePolicy.rollup.attemptAggregation;
      let selected: AttemptRollupResult | undefined;
      let hadPostRevealOnly = false;

      if (attemptResults.length > 0) {
        if (basis === 'first_attempt') {
          selected = attemptResults[0];
        } else if (basis === 'latest_attempt') {
          selected = attemptResults[attemptResults.length - 1];
        } else if (basis === 'best_attempt') {
          selected = [...attemptResults].sort(
            (a, b) => outcomeNumericScore(b.effective) - outcomeNumericScore(a.effective) || a.sequence - b.sequence
          )[0];
        } else if (basis === 'first_pre_reveal') {
          const preRevealAttemptIds = new Set(
            deliveries.filter((d) => !d.isPostReveal).map((d) => d.attemptId)
          );
          const preResults = attemptResults.filter((ar) => preRevealAttemptIds.has(ar.attemptId));
          if (preResults.length > 0) {
            selected = preResults[0];
          } else if (deliveries.length > 0) {
            hadPostRevealOnly = true;
            selected = attemptResults[0];
          }
        }
      }

      const effective: EffectiveVerdict = selected
        ? selected.effective
        : { status: 'unscored', diagnosticTags: [], unitVerdicts: [] };

      const evidenceTiers = [...new Set(node.slots.map((s) => s.evidenceTier))];
      nodes[nodeId] = {
        nodeId,
        basis,
        ...(selected ? { selectedAttemptId: selected.attemptId } : {}),
        effective,
        evidenceTiers,
        attemptHistoryCount: attempts.length,
        hadPostRevealOnly,
      };

      const hasEvaluator = Boolean(node.nodeEvaluatorDriverId) || node.slots.some(s => Boolean(s.evaluatorDriverId));
      const reachedLimit = nodePolicy.retry.maxAttempts !== 'unlimited' && attempts.length >= nodePolicy.retry.maxAttempts;
      const revealedAndLocked = nodePolicy.retry.lockOn.includes('revealed') && !nodePolicy.retry.allowPostRevealPractice &&
        (snapshot.stateObservationsByNode[nodeId] ?? []).some(o => o.observationType === 'reveal');
      if (isActive && deliveries.length > 0 && (isBlindFeedbackPolicy(nodePolicy) || closedByDeadline ||
          nodePolicy.retry.lockOn.includes('any_submit') || reachedLimit || revealedAndLocked || !hasEvaluator ||
          effective.outcome === 'correct')) completedNodes.add(nodeId);

      // Count required / active conditional_required nodes (exclude optional_scaffold)
      const countsTowardRun =
        isActive &&
        (node.completionRole === 'required' || node.completionRole === 'conditional_required');
      if (!countsTowardRun) continue;

      totalRequiredNodes++;
      if (completedNodes.has(nodeId)) completedRequired++;
      const allExplicitBlank =
        deliveries.length > 0 &&
        deliveries.every((d) => d.entries.every((e) => e.payload.kind === 'explicit_blank'));

      if (deliveries.length === 0) {
        unansweredNodes++;
      } else if (allExplicitBlank) {
        explicitBlankNodes++;
      } else {
        submittedNodes++;
      }

      // CCR-001: respect denominatorPolicy ('evaluated_only' default vs 'all_required_nodes')
      const denomPolicy = baseRollupCfg.denominatorPolicy ?? 'evaluated_only';
      if (denomPolicy === 'evaluated_only' && !hasEvaluator && effective.status === 'unscored') {
        continue;
      }

      denominator++;
      if (deliveries.length === 0) {
        unanswered++;
      } else if (allExplicitBlank) {
        explicitBlank++;
      } else if (hadPostRevealOnly) {
        postRevealOnly++;
      } else if (effective.status === 'pending') {
        pendingEval++;
      } else if (effective.status === 'resolved' && effective.outcome === 'correct') {
        const isObj =
          !effective.winningIsSelfAuthored &&
          effective.winningLane !== undefined &&
          objectiveLaneSet.has(effective.winningLane);
        if (isObj) {
          objectiveCorrect++;
        } else if (effective.winningIsSelfAuthored) {
          selfAuthoredPassed++;
        }
      }
    }

    const numerator =
      summaryBasis === 'objective_and_self_combined'
        ? Math.min(denominator, objectiveCorrect + selfAuthoredPassed)
        : Math.min(denominator, objectiveCorrect);

    const progress: RunProgressSummary = {
      totalRequiredNodes,
      submittedNodes,
      explicitBlankNodes,
      unansweredNodes,
    };

    const baseResult: RunRollupDetail = {
      summaryBasis,
      numerator,
      denominator,
      breakdown: {
        objectiveCorrect,
        selfAuthoredPassed,
        pendingEval,
        postRevealOnly,
        explicitBlank,
        unanswered,
      },
      progress,
      nodes,
    };

    // Evaluate release against requirements visible before revealing conditional follow-up work.
    const runCompleted = releaseCheckpoint || closedByDeadline ||
      (totalRequiredNodes > 0 && completedRequired === totalRequiredNodes);
    if (deferredBranch && runCompleted && !releaseCheckpoint) return this.evaluateWithActivation(input, customBasis, true);

    // Optional CustomPolicyPlugin.evaluateRollup (blind-sanitized; can ONLY attach customMetrics)
    const pluginRef = snapshot.run.frozenPolicies.customPlugin;
    if (pluginRef) {
      const plugin = this.plugins.get(`${pluginRef.pluginId}@${pluginRef.version}`);
      if (plugin?.evaluateRollup) {
        const sanitizedInput: PolicyEvalInput = {
          ...input,
          snapshot: sanitizeSnapshotForPlugin(snapshot, snapshot.run.frozenPolicies, runCompleted),
        };
        const patch = plugin.evaluateRollup(sanitizedInput, baseResult);
        if (patch.customMetrics !== undefined) {
          return { rollup: { ...baseResult, customMetrics: patch.customMetrics }, activeNodes, completedNodes, runCompleted };
        }
      }
    }

    return { rollup: baseResult, activeNodes, completedNodes, runCompleted };
  }
}
