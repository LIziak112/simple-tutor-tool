import type Database from 'better-sqlite3';
import { z } from 'zod';
import { mergePolicyBundle, type ActorContext, type CompiledSpec, type DeliveryFact, type FactId, type NodeId, type NodeSpec, type ObjectiveId, type ObservationFact, type PolicyBundle, type ProjectedNodeView, type ProjectedView, type PublicContentItem, type RunAnchor, type RunId, type SlotId, type VerdictFact, type VerdictOutcome } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import { orderingAnswersSchema, questionPublicSchema, releasedKernelReviewSchema, selfReviewRecordSchema, type QuestionAnswers, type TeacherMark } from '@tutor/contract';
import { effectiveOrderingQuestion, frozenOrderingReview, isOrderingQuestion } from './ordering-review-policy.js';

interface TeacherManualTargetGroup {
  readonly unitId: string;
  readonly objectiveId?: ObjectiveId;
  readonly latestCasRevision: number;
  readonly activeManualFactIds: readonly FactId[];
}

interface TeacherSlotManualState {
  readonly defaultUnitId: string;
  readonly defaultUnitLatestCasRevision: number;
  readonly manualTargets: readonly TeacherManualTargetGroup[];
  readonly outcome: VerdictOutcome | null;
  readonly rationale: string | null;
  readonly hasAutoVerdict: boolean;
}

const hostAttemptSettlementRowSchema = z.object({
  submitted_at: z.string().nullable(),
});

export function isRunSettled(
  db: Database.Database,
  namespaceId: string,
  runId: RunId,
  view: ProjectedView,
): boolean {
  const hostRow = hostAttemptSettlementRowSchema
    .optional()
    .parse(
      db
        .prepare('SELECT submitted_at FROM host_learning_attempts WHERE namespace_id = ? AND run_id = ?')
        .get(namespaceId, runId),
    );
  if (hostRow !== undefined) return hostRow.submitted_at !== null;
  return (
    view.runCompleted === true &&
    view.progress !== undefined &&
    view.progress.totalRequiredNodes > 0 &&
    view.progress.submittedNodes === view.progress.totalRequiredNodes
  );
}

export async function readAuthorizedReviewEvidence(handle: RestartableOwnClassKernel, actor: ActorContext, runIds: readonly RunId[]) {
  const verdictsByRun = new Map<RunId, VerdictFact[]>();
  const hintsByRun = new Map<RunId, ObservationFact[]>();
  const unauthorizedRuns = new Set<RunId>();
  for (const runId of runIds) {
    const evidence = await handle.app.kernel.engine.readRunReviewEvidence(actor, runId);
    if (!evidence.ok) {
      if (evidence.error.code === 'UNAUTHORIZED') {
        unauthorizedRuns.add(runId);
        continue;
      }
      throw new Error(evidence.error.message);
    }
    for (const fact of evidence.value) {
      if (fact.kind === 'verdict') {
        const verdicts = verdictsByRun.get(fact.runId) ?? [];
        verdicts.push(fact);
        verdictsByRun.set(fact.runId, verdicts);
      } else if (fact.kind === 'observation' && fact.observationType === 'hint' && fact.nodeId !== undefined) {
        const hints = hintsByRun.get(fact.runId) ?? [];
        hints.push(fact);
        hintsByRun.set(fact.runId, hints);
      }
    }
  }
  return { verdictsByRun, hintsByRun, unauthorizedRuns };
}

type SlotScopedVerdictFact = VerdictFact & {
  readonly target: Extract<VerdictFact['target'], { readonly scope: 'slot' }>;
};

const DEFINITIVE_NON_CORRECT_OUTCOMES = new Set<VerdictOutcome | undefined>([
  'incorrect',
  'partial',
  'incomplete',
  'unscorable',
]);

function collectLaneWinnersBySlot(
  sortedActive: readonly SlotScopedVerdictFact[],
  lane: string,
  selfAuthored: boolean,
): {
  readonly bySlot: ReadonlyMap<SlotId, readonly SlotScopedVerdictFact[]>;
  readonly orderedWinners: readonly SlotScopedVerdictFact[];
} {
  const seenUnits = new Set<string>();
  const bySlot = new Map<SlotId, SlotScopedVerdictFact[]>();
  const orderedWinners: SlotScopedVerdictFact[] = [];

  for (const fact of sortedActive) {
    if (fact.lane !== lane || fact.isSelfAuthored !== selfAuthored) continue;
    const unitKey = `${fact.target.slotId}\u0000${fact.target.unitId}\u0000${fact.target.objectiveId ?? ''}`;
    if (seenUnits.has(unitKey)) continue;
    seenUnits.add(unitKey);
    orderedWinners.push(fact);
    const list = bySlot.get(fact.target.slotId);
    if (list) list.push(fact);
    else bySlot.set(fact.target.slotId, [fact]);
  }
  return { bySlot, orderedWinners };
}

export function reviewOfDelivery(facts: readonly VerdictFact[], delivery: DeliveryFact | undefined) {
  if (!delivery) {
    return {
      autoCorrect: null,
      teacherMark: null,
      teacherComment: null,
      selfReview: null,
      hasAuthoritativeManualVerdict: false,
      manualOutcome: null as VerdictOutcome | null,
      manualScore: null as number | null,
    };
  }

  const revoked = new Set<FactId>();
  for (const fact of facts) {
    if (fact.action === 'revoke' && fact.revokedFactId) {
      revoked.add(fact.revokedFactId);
    }
  }

  // Sort deterministically by (casRevision DESC, runSeq DESC) rather than relying on input array order
  const active = facts
    .filter(
      (fact): fact is SlotScopedVerdictFact =>
        fact.action === 'assert' &&
        !revoked.has(fact.factId) &&
        fact.target.scope === 'slot' &&
        fact.target.deliveryId === delivery.factId,
    )
    .sort((a, b) => b.casRevision - a.casRevision || b.runSeq - a.runSeq);

  const gradeableSlotIds = [
    ...new Set(
      delivery.entries
        .filter((e) => e.payload.kind !== 'explicit_blank')
        .map((e) => e.slotId),
    ),
  ];
  const allDeliverySlotIds = [...new Set(delivery.entries.map((e) => e.slotId))];
  const activeSlotIds = [...new Set(active.map((f) => f.target.slotId))];
  const targetSlotIds =
    gradeableSlotIds.length > 0
      ? gradeableSlotIds
      : allDeliverySlotIds.length > 0
        ? allDeliverySlotIds
        : activeSlotIds;

  const autoLane = collectLaneWinnersBySlot(active, 'auto', false);
  const manualLane = collectLaneWinnersBySlot(active, 'manual', false);
  const selfLane = collectLaneWinnersBySlot(active, 'self', true);

  const effectiveSlotIds = (bySlot: ReadonlyMap<SlotId, readonly SlotScopedVerdictFact[]>) => {
    const matched = targetSlotIds.filter((s) => bySlot.has(s));
    return matched.length > 0 || bySlot.size === 0 ? targetSlotIds : [...bySlot.keys()];
  };

  // 1. Automatic lane reduction across all target slots
  const autoTargetSlots = effectiveSlotIds(autoLane.bySlot);
  const allAutoCovered =
    autoTargetSlots.length > 0 && autoTargetSlots.every((s) => autoLane.bySlot.has(s));
  const autoScopedWinners = autoTargetSlots.flatMap((s) => autoLane.bySlot.get(s) ?? []);
  const autoCorrect: boolean | null =
    autoScopedWinners.length === 0
      ? null
      : allAutoCovered && autoScopedWinners.every((f) => f.outcome === 'correct')
        ? true
        : autoScopedWinners.some((f) => DEFINITIVE_NON_CORRECT_OUTCOMES.has(f.outcome))
          ? false
          : null;

  // 2. Teacher manual lane reduction (composing per-slot manual override over untouched auto slots)
  const hasAnyManual = manualLane.orderedWinners.length > 0;
  const authTargetSlots =
    hasAnyManual && targetSlotIds.some((s) => manualLane.bySlot.has(s) || autoLane.bySlot.has(s))
      ? targetSlotIds
      : [...manualLane.bySlot.keys()];
  const allAuthoritativeCovered =
    hasAnyManual &&
    authTargetSlots.length > 0 &&
    authTargetSlots.every((s) => manualLane.bySlot.has(s) || autoLane.bySlot.has(s));
  const composedAuthWinners = allAuthoritativeCovered
    ? authTargetSlots.flatMap((s) => manualLane.bySlot.get(s) ?? autoLane.bySlot.get(s) ?? [])
    : [];

  let teacherMark: TeacherMark | null = null;
  let manualOutcome: VerdictOutcome | null = null;
  let manualScore: number | null = null;
  if (allAuthoritativeCovered && composedAuthWinners.length > 0) {
    if (composedAuthWinners.every((f) => f.outcome === 'correct')) {
      teacherMark = 'correct';
      manualOutcome = 'correct';
      manualScore = 1;
    } else if (composedAuthWinners.some((f) => f.outcome === 'incorrect')) {
      teacherMark = 'wrong';
      manualOutcome = 'incorrect';
      manualScore = 0;
    } else if (composedAuthWinners.some((f) => f.outcome === 'partial')) {
      teacherMark = null;
      manualOutcome = 'partial';
      const scored = composedAuthWinners.filter((f) => typeof f.score === 'number');
      manualScore =
        scored.length === composedAuthWinners.length
          ? scored.reduce((acc, f) => acc + (f.score ?? 0), 0) / scored.length
          : null;
    } else if (composedAuthWinners[0]?.outcome !== undefined) {
      teacherMark = null;
      manualOutcome = composedAuthWinners[0].outcome;
    }
  } else if (hasAnyManual && manualLane.orderedWinners.some((f) => f.outcome === 'incorrect')) {
    teacherMark = 'wrong';
    manualOutcome = 'incorrect';
    manualScore = 0;
  }

  const hasAuthoritativeManualVerdict =
    allAuthoritativeCovered && manualOutcome !== null && manualOutcome !== 'uncertain';
  const teacherComment =
    teacherMark !== null || hasAuthoritativeManualVerdict
      ? (manualLane.orderedWinners.find((f) => Boolean(f.rationale))?.rationale ?? null)
      : null;

  // 3. Self-review lane reduction
  const selfTargetSlots = effectiveSlotIds(selfLane.bySlot);
  const allSelfCovered =
    selfTargetSlots.length > 0 && selfTargetSlots.every((s) => selfLane.bySlot.has(s));
  const selfScopedWinners = selfTargetSlots.flatMap((s) => selfLane.bySlot.get(s) ?? []);
  const selfOutcome: boolean | null =
    selfScopedWinners.length === 0
      ? null
      : allSelfCovered && selfScopedWinners.every((f) => f.outcome === 'correct')
        ? true
        : selfScopedWinners.some((f) => f.outcome === 'incorrect')
          ? false
          : null;
  const primarySelf = selfLane.orderedWinners[0];
  const originalRevision = historicalSelfRevision(primarySelf?.grade);
  const selfReview =
    primarySelf && selfOutcome !== null
      ? selfReviewRecordSchema.parse({
          verdict: selfOutcome ? 'correct' : 'wrong',
          at: primarySelf.recordedAt,
          revision: originalRevision ?? primarySelf.casRevision,
        })
      : null;

  return {
    autoCorrect,
    teacherMark,
    teacherComment,
    selfReview,
    hasAuthoritativeManualVerdict,
    manualOutcome,
    manualScore,
  };
}

export function historicalSelfRevision(grade: unknown): number | undefined {
  if (typeof grade !== 'string') return undefined;
  const revision = grade.match(/^legacy-self:(\d+)$/)?.[1];
  const value = Number(revision);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function isClassTeacherActor(actor: ActorContext): boolean {
  return actor.hostMeta?.['role'] === 'teacher' && actor.hostMeta?.['accountKind'] !== 'personal';
}

export function isRunSummaryOnlyBlindNode(
  anchor: Pick<RunAnchor, 'frozenPolicies'> | undefined,
  nodeSpec: Pick<NodeSpec, 'policyOverrides'>,
  fallbackPolicies: PolicyBundle,
): boolean {
  const effective = mergePolicyBundle(anchor?.frozenPolicies ?? fallbackPolicies, nodeSpec.policyOverrides);
  return (
    effective.feedback.mode === 'run_summary_only' &&
    effective.feedback.allowPerNodeBreakdown === false
  );
}

/**
 * M2-06 view sanitizer: when the caller lacks class-teacher raw verdict privileges and a node's
 * effective policy sets `feedback.mode === 'run_summary_only' && feedback.allowPerNodeBreakdown === false`,
 * preserve run-level `summary` while stripping per-node `nodes[nodeId].feedback` (verdictFields, answer, solution).
 */
export async function sanitizeProjectedViewForActor(
  handle: RestartableOwnClassKernel,
  actor: ActorContext,
  runId: RunId,
  view: ProjectedView,
  knownSpec?: CompiledSpec,
): Promise<ProjectedView> {
  if (isClassTeacherActor(actor) || !view.nodes) return view;
  if (!Object.values(view.nodes).some((n) => n.feedback !== undefined)) return view;
  const anchor = handle.app.kernel.engine.getRunAnchor(runId);
  if (!anchor) return view;
  let spec =
    knownSpec ??
    handle.app.kernel.engine.getCompiledSpec(anchor.namespaceId, anchor.specId, anchor.specVersion);
  if (!spec) {
    const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, runId);
    if (!boot.ok) return view;
    spec = boot.value.spec;
  }
  let changed = false;
  const nextNodes: Record<NodeId, ProjectedNodeView> = { ...view.nodes };
  for (const nodeSpec of spec.nodes) {
    const current = nextNodes[nodeSpec.nodeId];
    if (!current || current.feedback === undefined) continue;
    if (isRunSummaryOnlyBlindNode(anchor, nodeSpec, spec.defaultPolicies)) {
      const { feedback: _omitted, ...redacted } = current;
      nextNodes[nodeSpec.nodeId] = redacted;
      changed = true;
    }
  }
  return changed ? { ...view, nodes: nextNodes } : view;
}

export function releasedRunReviewer(learner: ActorContext): ActorContext {
  return {
    namespaceId: learner.namespaceId,
    principalId: 'host.legacy-review' as ActorContext['principalId'],
    principalKind: 'system',
    auditPurpose: 'released historical feedback',
    hostMeta: { role: 'teacher' },
  };
}

export async function readReleasedPracticeGrades(
  handle: RestartableOwnClassKernel,
  learner: ActorContext,
  boot: { spec: CompiledSpec; view: ProjectedView; publicItems: readonly PublicContentItem[] },
) {
  const runId = boot.view.runId;
  const anchor = handle.app.kernel.engine.getRunAnchor(runId);
  const { verdictsByRun } = await readAuthorizedReviewEvidence(handle, releasedRunReviewer(learner), [runId]);
  const verdicts = verdictsByRun.get(runId) ?? [];
  return boot.spec.nodes.flatMap(node => {
    if (!isClassTeacherActor(learner) && isRunSummaryOnlyBlindNode(anchor, node, boot.spec.defaultPolicies)) return [];
    const view = boot.view.nodes?.[node.nodeId];
    if (node.completionRole !== 'required' || !view?.active) return [];
    // Formal wrong practice uses a single delivery attempt. Read its automatic lane separately
    // from any effective manual or self verdict in the learner's feedback.
    const delivery = view.attempts?.flatMap(attempt => attempt.deliveries).at(-1);
    const ref = node.slots.find(slot => slot.itemRef)?.itemRef;
    const isOrdering = ref !== undefined && boot.publicItems.some(item => item.itemId === ref.itemId && item.version === ref.version
      && item.kind === 'ownclass.question.ordering');
    return [{ ...reviewOfDelivery(verdicts, delivery), isOrdering }];
  });
}

export async function readReleasedHistoricalReview(
  handle: RestartableOwnClassKernel,
  learner: ActorContext,
  runId: RunId,
  boot: { spec: CompiledSpec; view: ProjectedView; publicItems: readonly PublicContentItem[] },
) {
  const reviewer = releasedRunReviewer(learner);
  const { verdictsByRun } = await readAuthorizedReviewEvidence(handle, reviewer, [runId]);
  const verdicts = verdictsByRun.get(runId) ?? [];
  const anchor = handle.app.kernel.engine.getRunAnchor(runId);
  const orderingEnabled = frozenOrderingReview(anchor);
  const historical = boot.spec.specId.startsWith('v2_frozen_');
  const outcomes = boot.spec.nodes.flatMap(node => {
    if (!isClassTeacherActor(learner) && isRunSummaryOnlyBlindNode(anchor, node, boot.spec.defaultPolicies)) {
      return [];
    }
    const view = boot.view.nodes?.[node.nodeId];
    const delivery = view?.attempts?.flatMap(a => a.deliveries).at(-1);
    const entry = delivery?.entries.find(e => e.payload.kind !== 'explicit_blank');
    if (!delivery || !entry) return [];
    const review = reviewOfDelivery(verdicts, delivery);
    const ref = node.slots.find(s => s.slotId === entry.slotId)?.itemRef;
    const item = ref && boot.publicItems.find(i => i.itemId === ref.itemId && i.version === ref.version);
    const question = questionPublicSchema.safeParse(item?.publicPayload);
    if (!historical && !(question.success && isOrderingQuestion(question.data)) && review.teacherMark === null && !review.hasAuthoritativeManualVerdict) return [];
    const policy = question.success ? effectiveOrderingQuestion(question.data, anchor).gradingPolicy : undefined;
    const selfReviewAllowed = policy === 'reference_self'
      && !review.hasAuthoritativeManualVerdict && review.teacherMark === null && review.autoCorrect === null;
    const target = { scope: 'slot' as const, deliveryId: delivery.factId, slotId: entry.slotId, unitId: `auto_${entry.slotId}` };
    const related = verdicts.filter(v => v.target.scope === target.scope && v.target.deliveryId === target.deliveryId
      && v.target.slotId === target.slotId && v.target.unitId === target.unitId && v.target.objectiveId === undefined);
    const casRevision = related.reduce((max, fact) => Math.max(max, fact.casRevision), 0);
    return [{ nodeId: node.nodeId, target, casRevision, related, public: {
      teacherMark: review.teacherMark, teacherComment: review.teacherComment, selfReview: review.selfReview, selfReviewAllowed,
    } }];
  });
  const orderingReferences: Record<string, Extract<QuestionAnswers, { kind: 'ordering' }>> = {};
  if (!historical && orderingEnabled && boot.spec.resolvedMaxDisclosableAssetKeys.includes('answer')
    && outcomes.some(row => row.public.selfReviewAllowed || row.public.selfReview !== null)) {
    const referenceView = await handle.app.kernel.engine.getAuthorizedRunBootstrap(reviewer, runId);
    if (referenceView.ok) {
      for (const row of outcomes) {
        if (!row.public.selfReviewAllowed && row.public.selfReview === null) continue;
        const node = boot.spec.nodes.find(candidate => candidate.nodeId === row.nodeId);
        const feedback = node?.policyOverrides?.feedback ?? anchor?.frozenPolicies.feedback;
        if (!feedback?.onWrongOrIncomplete.assetKeys.includes('answer')) continue;
        const reference = orderingAnswersSchema.safeParse(referenceView.value.view.nodes?.[row.nodeId]?.feedback?.assets?.['answer']);
        if (reference.success) orderingReferences[row.nodeId] = reference.data;
      }
    }
  }
  // A learner can self-review only when the frozen reference can actually be disclosed.
  if (!historical) {
    for (const row of outcomes) if (!(row.nodeId in orderingReferences)) row.public.selfReviewAllowed = false;
  }
  return { outcomes, orderingReferences, publicFeedback: releasedKernelReviewSchema.parse(Object.fromEntries(outcomes.map(r => [r.nodeId, r.public]))) };
}

export async function readTeacherManualVerdictState(
  handle: RestartableOwnClassKernel,
  db: Database.Database,
  actor: ActorContext,
  runId: RunId,
  boot: { spec: CompiledSpec; view: ProjectedView; publicItems: readonly PublicContentItem[] },
): Promise<Readonly<Record<string, TeacherSlotManualState>> | undefined> {
  if (actor.hostMeta?.['role'] !== 'teacher') return undefined;
  const anchor = handle.app.kernel.engine.getRunAnchor(runId);
  if (!anchor || anchor.namespaceId !== actor.namespaceId) return undefined;
  if (
    actor.hostMeta?.['accountKind'] === 'personal' &&
    (boot.view.summary === undefined || !isRunSettled(db, actor.namespaceId, runId, boot.view))
  ) {
    return undefined;
  }
  const reviewer = actor.hostMeta?.['accountKind'] === 'personal' ? releasedRunReviewer(actor) : actor;
  const { verdictsByRun } = await readAuthorizedReviewEvidence(handle, reviewer, [runId]);
  const verdicts = verdictsByRun.get(runId) ?? [];
  const out: Record<string, TeacherSlotManualState> = {};

  for (const node of boot.spec.nodes) {
    if (!isClassTeacherActor(actor) && isRunSummaryOnlyBlindNode(anchor, node, boot.spec.defaultPolicies)) continue;
    const projectedNode = boot.view.nodes?.[node.nodeId];
    const deliveries = projectedNode?.attempts?.at(-1)?.deliveries ?? [];
    const latestBySlot = new Map<SlotId, DeliveryFact['factId']>();
    for (let i = deliveries.length - 1; i >= 0; i -= 1) {
      const d = deliveries[i];
      if (!d) continue;
      for (const entry of d.entries) {
        if (entry.payload.kind !== 'explicit_blank' && !latestBySlot.has(entry.slotId)) {
          latestBySlot.set(entry.slotId, d.factId);
        }
      }
    }

    for (const [slotId, deliveryId] of latestBySlot) {
      const slotFacts = verdicts.filter(
        (v): v is VerdictFact & { readonly target: Extract<VerdictFact['target'], { readonly scope: 'slot' }> } =>
          v.target.scope === 'slot' && v.target.deliveryId === deliveryId && v.target.slotId === slotId,
      );
      const groups = new Map<string, {
        readonly unitId: string;
        readonly objectiveId?: ObjectiveId;
        readonly facts: VerdictFact[];
      }>();
      for (const f of slotFacts) {
        const gk = JSON.stringify([f.target.unitId, f.target.objectiveId ?? null]);
        const g = groups.get(gk);
        if (g) g.facts.push(f);
        else groups.set(gk, { unitId: f.target.unitId, ...(f.target.objectiveId ? { objectiveId: f.target.objectiveId } : {}), facts: [f] });
      }

      let hasAutoVerdict = false;
      let autoOrSelfUnitId: string | undefined;
      let anyManualUnitId: string | undefined;
      const manualTargetEntries: { readonly maxRunSeq: number; readonly latestManual: VerdictFact; readonly group: TeacherManualTargetGroup }[] = [];
      const casByGroupKey = new Map<string, number>();

      for (const [gk, g] of groups) {
        const latestCasRevision = g.facts.reduce((m, f) => Math.max(m, f.casRevision), 0);
        casByGroupKey.set(gk, latestCasRevision);
        const revokedIds = new Set(g.facts.flatMap((f) => (f.action === 'revoke' && f.revokedFactId ? [f.revokedFactId] : [])));
        const activeAsserts = [...g.facts]
          .filter((f) => f.action === 'assert' && !revokedIds.has(f.factId))
          .sort((a, b) => a.casRevision - b.casRevision || a.runSeq - b.runSeq);
        if (g.facts.some((f) => f.lane === 'auto' || f.isSelfAuthored)) autoOrSelfUnitId ??= g.unitId;
        if (g.facts.some((f) => f.lane === 'manual' && !f.isSelfAuthored)) anyManualUnitId ??= g.unitId;
        if (activeAsserts.some((f) => f.lane === 'auto' && !f.isSelfAuthored)) hasAutoVerdict = true;
        const activeManual = activeAsserts.filter((f) => f.lane === 'manual' && !f.isSelfAuthored);
        if (activeManual.length > 0) {
          const latestManual = activeManual.at(-1)!;
          manualTargetEntries.push({
            maxRunSeq: latestManual.runSeq,
            latestManual,
            group: {
              unitId: g.unitId,
              ...(g.objectiveId ? { objectiveId: g.objectiveId } : {}),
              latestCasRevision,
              activeManualFactIds: activeManual.map((f) => f.factId),
            },
          });
        }
      }

      manualTargetEntries.sort((a, b) => a.maxRunSeq - b.maxRunSeq);
      const projectedUnitId = projectedNode?.feedback?.unitVerdicts?.find(
        (u) => u.target.scope === 'slot' && u.target.deliveryId === deliveryId && u.target.slotId === slotId,
      )?.target.unitId;
      const defaultUnitId = autoOrSelfUnitId ?? projectedUnitId ?? anyManualUnitId ?? `auto_${slotId}`;
      const defaultUnitLatestCasRevision = casByGroupKey.get(JSON.stringify([defaultUnitId, null])) ?? 0;
      const winningManual = manualTargetEntries.at(-1)?.latestManual;

      out[`${deliveryId}:${slotId}`] = {
        defaultUnitId,
        defaultUnitLatestCasRevision,
        manualTargets: manualTargetEntries.map((e) => e.group),
        outcome: winningManual?.outcome ?? null,
        rationale: winningManual?.rationale ?? null,
        hasAutoVerdict,
      };
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}
