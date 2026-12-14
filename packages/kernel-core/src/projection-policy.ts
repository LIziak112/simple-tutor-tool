/**
 * Layer 0 Security-Hardened ProjectionPolicy (v2.7 Phase 3A · Never Frozen)
 *
 * Enforces:
 * - A7 / INV-1 blind non-interference (summary & node.feedback === undefined before release)
 * - SPI-1 progressiveHintAssetKeys unlocked strictly by Observation(hint) count & maxDisclosableAssetKeys
 * - Native pre-verdict progressive hint scaffolds & unscored locked-node reference asset reveal
 * - SPI-3 hasPendingEval exposed safely without correctness leakage
 * - Capability-gated projection (read:run_status / deliveries / observations / verdicts_gated / verdicts_raw / restricted_assets)
 */
import type {
  KernelGrant,
  NodeId,
  NodeSpec,
  PolicyEvalInput,
  ProjectedNodeView,
  ProjectedView,
  ProjectionPolicy,
  RunRollupDetail,
  TransitionDecision,
  VerdictField,
} from './contracts.js';
import { mergePolicyBundle } from './spec-compiler.js';
import { isFeedbackReleased } from './blind-sanitize.js';

function collectPermittedAssets(
  node: NodeSpec,
  restrictedAssetsByItem: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  hasRestrictedAssets: boolean,
  wantedKeys: ReadonlySet<string>,
  maxAllowedAssets: ReadonlySet<string>
): Record<string, unknown> {
  const assets: Record<string, unknown> = {};
  const itemRefs = [
    ...node.materialRefs,
    ...node.slots.filter((s) => s.itemRef !== undefined).map((s) => s.itemRef!),
  ];
  for (const ref of itemRefs) {
    const itemAssets = restrictedAssetsByItem.get(`${ref.itemId}@${ref.version}`);
    if (!itemAssets) continue;
    for (const [k, val] of Object.entries(itemAssets)) {
      if (hasRestrictedAssets || (wantedKeys.has(k) && maxAllowedAssets.has(k))) {
        assets[k] = val;
      }
    }
  }
  return assets;
}

export class DefaultProjectionPolicy implements ProjectionPolicy {
  project(
    input: PolicyEvalInput,
    transition: TransitionDecision,
    rollup: RunRollupDetail,
    grant: KernelGrant,
    restrictedAssetsByItem: ReadonlyMap<string, Readonly<Record<string, unknown>>>
  ): ProjectedView {
    const { spec, snapshot } = input;
    const caps = grant.capabilities;
    const hasRawVerdicts = caps.has('read:verdicts_raw');
    const hasGatedVerdicts = caps.has('read:verdicts_gated');
    const hasDeliveries = caps.has('read:deliveries');
    const hasObservations = caps.has('read:observations');
    const hasRestrictedAssets = caps.has('read:restricted_assets');
    const hasRunStatus = caps.has('read:run_status');

    const runReleased = isFeedbackReleased(
      snapshot.run.frozenPolicies,
      transition.runCompleted,
      snapshot.run.runtimeOverrides.reviewReleased
    );

    const canSeeSummary = hasRawVerdicts || (hasGatedVerdicts && runReleased);
    const maxAllowedAssets = new Set(spec.resolvedMaxDisclosableAssetKeys);

    const nodeMap = new Map<NodeId, NodeSpec>();
    for (const n of spec.nodes) nodeMap.set(n.nodeId, n);

    const projectedNodes: Record<NodeId, ProjectedNodeView> = {} as Record<NodeId, ProjectedNodeView>;

    if (hasRunStatus) {
      for (const nodeId of spec.topologicalOrder) {
        const node = nodeMap.get(nodeId)!;
        const tState = transition.nodes[nodeId]!;
        const rState = rollup.nodes[nodeId]!;
        const nodePolicy = mergePolicyBundle(snapshot.run.frozenPolicies, node.policyOverrides);
        const deliveries = snapshot.deliveriesByNode[nodeId] ?? [];
        const attempts = [...(snapshot.attemptsByNode[nodeId] ?? [])].sort((a, b) => a.sequence - b.sequence);
        const observations = snapshot.stateObservationsByNode[nodeId] ?? [];

        const hasPendingEval = deliveries.some((d) => snapshot.pendingEvalDeliveryIds.has(d.factId));

        // Build feedback only when authorized & not gated by blind mode
        const nodeReleased =
          hasRawVerdicts ||
          (hasGatedVerdicts &&
            isFeedbackReleased(nodePolicy, transition.runCompleted, snapshot.run.runtimeOverrides.reviewReleased));

        let feedback: ProjectedNodeView['feedback'];
        if (nodeReleased && (rState.effective.status === 'resolved' || hasRawVerdicts)) {
          const isPositive = rState.effective.outcome === 'correct' || tState.revealed;
          const rule = isPositive
            ? nodePolicy.feedback.onCorrectOrRevealed
            : nodePolicy.feedback.onWrongOrIncomplete;

          const verdictFields: Partial<Record<VerdictField, unknown>> = {};
          const fieldsToExpose: readonly VerdictField[] = hasRawVerdicts
            ? ['outcome', 'score', 'grade', 'diagnostic_tags', 'rationale']
            : rule.verdictFields;

          for (const f of fieldsToExpose) {
            if (f === 'outcome' && rState.effective.outcome !== undefined) verdictFields.outcome = rState.effective.outcome;
            if (f === 'score' && rState.effective.score !== undefined) verdictFields.score = rState.effective.score;
            if (f === 'grade' && rState.effective.grade !== undefined) verdictFields.grade = rState.effective.grade;
            if (f === 'diagnostic_tags') verdictFields.diagnostic_tags = rState.effective.diagnosticTags;
          }

          // Collect permitted restricted assets (rule.assetKeys + SPI-1 progressiveHintAssetKeys)
          const hintCount = observations.filter((o) => o.observationType === 'hint').length;
          const unlockedHintKeys = (nodePolicy.feedback.progressiveHintAssetKeys ?? []).slice(0, hintCount);
          const wantedKeys = new Set<string>([...rule.assetKeys, ...unlockedHintKeys]);
          const assets = collectPermittedAssets(
            node,
            restrictedAssetsByItem,
            hasRestrictedAssets,
            wantedKeys,
            maxAllowedAssets
          );

          feedback = {
            ...(Object.keys(verdictFields).length > 0 ? { verdictFields } : {}),
            ...(Object.keys(assets).length > 0 ? { assets } : {}),
            ...(hasRawVerdicts ? { unitVerdicts: rState.effective.unitVerdicts } : {}),
          };
        } else if (nodeReleased) {
          const hintCount = observations.filter((o) => o.observationType === 'hint').length;
          const unlockedHintKeys = (nodePolicy.feedback.progressiveHintAssetKeys ?? []).slice(0, hintCount);
          const shouldAutoRevealUnscoredLocked =
            tState.revealed ||
            (deliveries.length > 0 &&
              !hasPendingEval &&
              !tState.allowedCommands.includes('submit_delivery') &&
              nodePolicy.reveal.allowWhen === 'after_any_submit' &&
              nodePolicy.retry.lockOn.includes('any_submit'));
          const wantedKeys = new Set<string>(
            shouldAutoRevealUnscoredLocked
              ? [...nodePolicy.feedback.onCorrectOrRevealed.assetKeys, ...unlockedHintKeys]
              : unlockedHintKeys
          );
          const assets = collectPermittedAssets(
            node,
            restrictedAssetsByItem,
            hasRestrictedAssets,
            wantedKeys,
            maxAllowedAssets
          );
          if (Object.keys(assets).length > 0) {
            feedback = { assets };
          }
        }

        projectedNodes[nodeId] = {
          nodeId,
          active: tState.active,
          unlocked: tState.unlocked,
          completed: tState.completed,
          hasPendingEval,
          attemptCount: tState.attemptCount,
          ...(tState.currentOpenAttemptId !== undefined ? { currentOpenAttemptId: tState.currentOpenAttemptId } : {}),
          canStartNewAttempt: tState.canStartNewAttempt,
          ...(tState.activeAmendTargetsBySlot !== undefined
            ? { activeAmendTargetsBySlot: tState.activeAmendTargetsBySlot }
            : {}),
          allowedCommands: tState.allowedCommands,
          ...(hasDeliveries
            ? {
                attempts: attempts.map((att) => ({
                  attemptId: att.attemptId,
                  sequence: att.sequence,
                  deliveries: deliveries.filter((d) => d.attemptId === att.attemptId),
                })),
              }
            : {}),
          ...(hasObservations ? { observations } : {}),
          ...(feedback !== undefined ? { feedback } : {}),
        };
      }
    }

    const summary = canSeeSummary
      ? {
          summaryBasis: rollup.summaryBasis,
          numerator: rollup.numerator,
          denominator: rollup.denominator,
          breakdown: rollup.breakdown,
          ...(rollup.customMetrics !== undefined ? { customMetrics: rollup.customMetrics } : {}),
        }
      : undefined;

    return {
      runId: snapshot.run.runId,
      runCompleted: transition.runCompleted,
      deadlinePassed: transition.deadlinePassed,
      ...(transition.effectiveDeadline !== undefined ? { effectiveDeadline: transition.effectiveDeadline } : {}),
      policyRevision: snapshot.run.policyRevision,
      deadlineRevision: snapshot.run.deadlineRevision,
      ...(hasRunStatus ? { progress: rollup.progress } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(hasRunStatus ? { nodes: projectedNodes } : {}),
    };
  }
}
