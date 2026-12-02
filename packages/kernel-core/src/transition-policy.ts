/**
 * Layer 0 Deterministic TransitionPolicy (v2.7 Phase 3A)
 */
import type {
  AllowedCommandKind,
  CustomPolicyPlugin,
  DeliveryId,
  NodeId,
  NodeSpec,
  NodeTransitionState,
  PolicyEvalInput,
  SlotId,
  TransitionDecision,
  TransitionPolicy,
} from './contracts.js';
import { DefaultRollupPolicy, getLatestLeafDeliveriesBySlot } from './rollup-policy.js';
import { mergePolicyBundle } from './spec-compiler.js';
import { sanitizeSnapshotForPlugin } from './blind-sanitize.js';

function computeEffectiveDeadline(input: PolicyEvalInput): string | undefined {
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

export class DefaultTransitionPolicy implements TransitionPolicy {
  private readonly rollup: DefaultRollupPolicy;
  private readonly plugins: ReadonlyMap<string, CustomPolicyPlugin>;

  constructor(plugins?: ReadonlyMap<string, CustomPolicyPlugin>) {
    this.plugins = plugins ?? new Map();
    this.rollup = new DefaultRollupPolicy(this.plugins);
  }

  evaluate(input: PolicyEvalInput): TransitionDecision {
    const { spec, snapshot } = input;
    const effectiveDeadline = computeEffectiveDeadline(input);
    const nowMs = Date.parse(snapshot.now);
    const deadlineMs = effectiveDeadline !== undefined ? Date.parse(effectiveDeadline) : undefined;
    const graceMs = (snapshot.run.frozenPolicies.timing.gracePeriodSeconds ?? 0) * 1000;
    const deadlinePassed = deadlineMs !== undefined && nowMs >= deadlineMs;
    const hardLockedByDeadline =
      deadlineMs !== undefined &&
      snapshot.run.frozenPolicies.timing.mode === 'hard_deadline' &&
      nowMs >= deadlineMs + graceMs;

    const rollupDetail = this.rollup.evaluateRun(input);
    const nodeMap = new Map<NodeId, NodeSpec>();
    for (const n of spec.nodes) nodeMap.set(n.nodeId, n);

    const nodes: Record<NodeId, NodeTransitionState> = {} as Record<NodeId, NodeTransitionState>;

    for (const nodeId of spec.topologicalOrder) {
      const node = nodeMap.get(nodeId)!;
      const policy = mergePolicyBundle(snapshot.run.frozenPolicies, node.policyOverrides);
      const deliveries = snapshot.deliveriesByNode[nodeId] ?? [];
      const attempts = [...(snapshot.attemptsByNode[nodeId] ?? [])].sort((a, b) => a.sequence - b.sequence);
      const observations = snapshot.stateObservationsByNode[nodeId] ?? [];
      const nodeRollup = rollupDetail.nodes[nodeId]!;

      // 1. Activation (sticky_on_delivery default)
      let active = true;
      if (node.activationCondition && node.activationCondition.kind !== 'always') {
        const sticky = (node.activationMode ?? 'sticky_on_delivery') === 'sticky_on_delivery';
        if (sticky && deliveries.length > 0) {
          active = true;
        } else {
          const cond = node.activationCondition;
          const upRollup = rollupDetail.nodes[cond.nodeId];
          if (cond.kind === 'on_upstream_outcome') {
            active = Boolean(
              upRollup && upRollup.effective.outcome && cond.outcomes.includes(upRollup.effective.outcome)
            );
          } else if (cond.kind === 'on_diagnostic_tag') {
            // SPI-4: default reads latest resolved attempt tags; OR semantics by default
            let tags: readonly string[] = upRollup?.effective.diagnosticTags ?? [];
            if ((cond.source ?? 'latest_resolved_attempt') === 'latest_resolved_attempt') {
              const upNode = nodeMap.get(cond.nodeId);
              const upAttempts = [...(snapshot.attemptsByNode[cond.nodeId] ?? [])].sort((a, b) => a.sequence - b.sequence);
              const upDeliveries = snapshot.deliveriesByNode[cond.nodeId] ?? [];
              if (upNode && upAttempts.length > 0) {
                const upPolicy = mergePolicyBundle(snapshot.run.frozenPolicies, upNode.policyOverrides);
                let prev;
                let latestResolvedTags: readonly string[] | undefined;
                for (const att of upAttempts) {
                  const res = this.rollup.evaluateAttempt(upNode, att, upDeliveries, prev, snapshot, upPolicy.rollup);
                  if (res.effective.status === 'resolved') latestResolvedTags = res.effective.diagnosticTags;
                  prev = res;
                }
                if (latestResolvedTags !== undefined) tags = latestResolvedTags;
              }
            }
            const tagSet = new Set(tags);
            active =
              (cond.matchMode ?? 'any') === 'all'
                ? cond.tags.every((t) => tagSet.has(t))
                : cond.tags.some((t) => tagSet.has(t));
          } else if (cond.kind === 'on_scaffold_used') {
            const upObs = snapshot.stateObservationsByNode[cond.nodeId] ?? [];
            active = upObs.some(
              (o) => o.observationType === 'scaffold_used' && o.meta?.['scaffoldId'] === cond.scaffoldId
            );
          }
        }
      }

      // 2. Unlocked strictly depends on node.dependsOn (SPI-4: activationCondition does NOT block unlock)
      const unlocked = active && node.dependsOn.every((depId) => nodes[depId]?.completed === true);
      const revealed = observations.some((o) => o.observationType === 'reveal');

      // 3. Evaluate latest attempt for lock / amend targets
      const latestAttempt = attempts[attempts.length - 1];
      let latestAttemptResult;
      if (latestAttempt) {
        let prev;
        for (const att of attempts) {
          latestAttemptResult = this.rollup.evaluateAttempt(node, att, deliveries, prev, snapshot, policy.rollup);
          prev = latestAttemptResult;
        }
      }

      const attemptCount = attempts.length;
      const latestDeliveries = latestAttempt
        ? deliveries.filter((d) => d.attemptId === latestAttempt.attemptId)
        : [];
      const latestLeafBySlot = getLatestLeafDeliveriesBySlot(latestDeliveries);

      // Lock checks
      const lockOn = new Set(policy.retry.lockOn);
      const lockedByCorrect =
        lockOn.has('correct') &&
        nodeRollup.effective.status === 'resolved' &&
        nodeRollup.effective.outcome === 'correct';
      const lockedByReveal = lockOn.has('revealed') && revealed && !policy.retry.allowPostRevealPractice;
      const lockedByAnySubmit = lockOn.has('any_submit') && deliveries.length > 0;
      const maxAttemptsReached =
        policy.retry.maxAttempts !== 'unlimited' && attemptCount >= policy.retry.maxAttempts;

      const isLocked = hardLockedByDeadline || lockedByCorrect || lockedByReveal || lockedByAnySubmit;

      // Active amend targets (P0-2: attempt_joint incomplete exposes ALL submitted slots' leaves)
      let activeAmendTargetsBySlot: Record<SlotId, DeliveryId> | undefined;
      const amendBlockedByDeadline =
        deadlinePassed && (policy.timing.blockAmendAfterDeadline ?? policy.timing.mode === 'hard_deadline');
      const amendmentsUsed = latestDeliveries.filter((d) =>
        d.entries.some((e) => e.amendsDeliveryId !== undefined)
      ).length;

      if (
        unlocked &&
        !isLocked &&
        !amendBlockedByDeadline &&
        policy.retry.allowAmendOnIncomplete &&
        latestAttempt &&
        latestAttemptResult &&
        amendmentsUsed < policy.retry.maxAmendmentsPerAttempt
      ) {
        const targets: Record<SlotId, DeliveryId> = {} as Record<SlotId, DeliveryId>;
        const effOut = latestAttemptResult.effective.outcome;
        if (node.nodeEvaluatorDriverId && (effOut === 'incomplete' || effOut === 'uncertain')) {
          for (const [slotId, leaf] of latestLeafBySlot.entries()) {
            targets[slotId] = leaf.factId;
          }
        } else {
          for (const slot of node.slots) {
            const sr = latestAttemptResult.slotResults[slot.slotId];
            const leaf = latestLeafBySlot.get(slot.slotId);
            if (leaf && (sr?.outcome === 'incomplete' || sr?.outcome === 'uncertain')) {
              targets[slot.slotId] = leaf.factId;
            }
          }
        }
        if (Object.keys(targets).length > 0) {
          activeAmendTargetsBySlot = targets;
        }
      }

      const canStartNewAttempt = unlocked && !isLocked && !maxAttemptsReached;
      const currentOpenAttemptId =
        latestAttempt && !isLocked && (activeAmendTargetsBySlot !== undefined || latestLeafBySlot.size < node.slots.length)
          ? latestAttempt.attemptId
          : undefined;

      // Allowed commands
      const allowedCommands: AllowedCommandKind[] = ['record_verdict'];
      if (unlocked && !isLocked) {
        if (canStartNewAttempt || currentOpenAttemptId !== undefined) {
          allowedCommands.push('submit_delivery');
        }
        if (activeAmendTargetsBySlot !== undefined) {
          allowedCommands.push('amend_delivery');
        }
        if (policy.reveal.allowHintBeforeSubmit || deliveries.length > 0) {
          allowedCommands.push('request_hint');
        }
        if (policy.reveal.allowedScaffolds.length > 0) {
          allowedCommands.push('activate_scaffold');
        }
        const canReveal =
          policy.reveal.allowWhen === 'anytime' ||
          (policy.reveal.allowWhen === 'after_any_submit' && deliveries.length > 0) ||
          (policy.reveal.allowWhen === 'after_wrong' &&
            deliveries.length > 0 &&
            nodeRollup.effective.status === 'resolved' &&
            nodeRollup.effective.outcome !== 'correct');
        if (canReveal && !revealed) {
          allowedCommands.push('request_reveal');
        }
      }

      const completed =
        active &&
        (deliveries.length > 0 && (isLocked || maxAttemptsReached || nodeRollup.effective.outcome === 'correct' || !node.slots.some((s) => s.evaluatorDriverId) && !node.nodeEvaluatorDriverId));

      nodes[nodeId] = {
        nodeId,
        active,
        unlocked,
        completed,
        revealed,
        attemptCount,
        allowedCommands,
        ...(currentOpenAttemptId !== undefined ? { currentOpenAttemptId } : {}),
        canStartNewAttempt,
        ...(activeAmendTargetsBySlot !== undefined ? { activeAmendTargetsBySlot } : {}),
      };
    }

    const requiredActiveNodes = spec.nodes.filter(
      (n) =>
        nodes[n.nodeId]?.active &&
        (n.completionRole === 'required' || n.completionRole === 'conditional_required')
    );
    const runCompleted =
      hardLockedByDeadline ||
      (requiredActiveNodes.length > 0 && requiredActiveNodes.every((n) => nodes[n.nodeId]?.completed === true));

    let decision: TransitionDecision = {
      runCompleted,
      runTerminatedEarly: false,
      deadlinePassed,
      ...(effectiveDeadline !== undefined ? { effectiveDeadline } : {}),
      nodes,
    };

    // Optional CustomPolicyPlugin.evaluateTransition (blind-sanitized)
    const pluginRef = snapshot.run.frozenPolicies.customPlugin;
    if (pluginRef) {
      const plugin = this.plugins.get(`${pluginRef.pluginId}@${pluginRef.version}`);
      if (plugin?.evaluateTransition) {
        const sanitizedInput: PolicyEvalInput = {
          ...input,
          snapshot: sanitizeSnapshotForPlugin(snapshot, snapshot.run.frozenPolicies, runCompleted),
        };
        const patch = plugin.evaluateTransition(sanitizedInput, decision);
        const patchedNodes: Record<NodeId, NodeTransitionState> = { ...decision.nodes };
        if (patch.nodeOverrides) {
          for (const [nid, ov] of Object.entries(patch.nodeOverrides) as [NodeId, NonNullable<typeof patch.nodeOverrides[NodeId]>][]) {
            const cur = patchedNodes[nid];
            if (!cur) continue;
            const removeSet = new Set(ov.removeCommands ?? []);
            patchedNodes[nid] = {
              ...cur,
              active: ov.forceActivate ? true : cur.active,
              allowedCommands: cur.allowedCommands.filter((c) => !removeSet.has(c)),
            };
          }
        }
        decision = {
          ...decision,
          nodes: patchedNodes,
          ...(patch.terminateEarly
            ? { runTerminatedEarly: true, runCompleted: true, terminateReason: patch.terminateEarly.reason }
            : {}),
        };
      }
    }

    return decision;
  }
}
