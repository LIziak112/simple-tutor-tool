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
import { DefaultRollupPolicy, computeEffectiveDeadline, getLatestLeafDeliveriesBySlot } from './rollup-policy.js';
import { mergePolicyBundle } from './spec-compiler.js';
import { sanitizeSnapshotForPlugin } from './blind-sanitize.js';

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

    const { rollup: rollupDetail, activeNodes, completedNodes, runCompleted } = this.rollup.evaluateWithActivation(input);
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

      const active = activeNodes.has(nodeId);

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

      nodes[nodeId] = {
        nodeId,
        active,
        unlocked,
        completed: completedNodes.has(nodeId),
        revealed,
        attemptCount,
        allowedCommands,
        ...(currentOpenAttemptId !== undefined ? { currentOpenAttemptId } : {}),
        canStartNewAttempt,
        ...(activeAmendTargetsBySlot !== undefined ? { activeAmendTargetsBySlot } : {}),
      };
    }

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
