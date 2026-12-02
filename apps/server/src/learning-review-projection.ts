import type { ActorContext, CompiledSpec, DeliveryFact, ObservationFact, ProjectedView, PublicContentItem, RunId, VerdictFact } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import { questionPublicSchema, releasedKernelReviewSchema, selfReviewRecordSchema, type TeacherMark } from '@tutor/contract';

export async function readAuthorizedReviewEvidence(handle: RestartableOwnClassKernel, actor: ActorContext, onlyRun?: RunId) {
  const verdictsByRun = new Map<RunId, VerdictFact[]>();
  const hintsByRun = new Map<RunId, ObservationFact[]>();
  let cursor: string | undefined;
  do {
    const page = await handle.app.kernel.engine.pollOutboxSince(actor, { ...(cursor ? { cursor } : {}), limit: 500 });
    if (!page.ok) throw new Error(page.error.message);
    if (page.value.entries.length === 0) break;
    for (const entry of page.value.entries) {
      if (entry.kind !== 'fact' || (onlyRun && entry.fact.runId !== onlyRun)) continue;
      const { fact } = entry;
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
    cursor = page.value.nextCursor;
  } while (cursor);
  return { verdictsByRun, hintsByRun };
}

function correctness(fact: VerdictFact | undefined): boolean | null {
  return fact?.outcome === 'correct' ? true : fact?.outcome === 'incorrect' ? false : null;
}

export function reviewOfDelivery(facts: readonly VerdictFact[], delivery: DeliveryFact | undefined) {
  const revoked = new Set(facts.flatMap(fact => fact.action === 'revoke' ? [fact.revokedFactId] : []));
  const active = facts.filter(fact => fact.action === 'assert' && !revoked.has(fact.factId)
    && fact.target.scope === 'slot' && fact.target.deliveryId === delivery?.factId).reverse();
  const latest = (lane: string, selfAuthored: boolean) => active.find(fact => fact.lane === lane && fact.isSelfAuthored === selfAuthored);
  const automatic = latest('auto', false);
  const manual = latest('manual', false);
  const self = latest('self', true);
  const manualCorrect = correctness(manual);
  const teacherMark: TeacherMark | null = manualCorrect === null ? null : manualCorrect ? 'correct' : 'wrong';
  const selfCorrect = correctness(self);
  const originalRevision = historicalSelfRevision(self?.grade);
  const selfReview = self && selfCorrect !== null ? selfReviewRecordSchema.parse({
    verdict: selfCorrect ? 'correct' : 'wrong', at: self.recordedAt,
    revision: originalRevision ?? self.casRevision,
  }) : null;
  return { autoCorrect: correctness(automatic), teacherMark, teacherComment: teacherMark ? manual?.rationale ?? null : null, selfReview };
}

export function historicalSelfRevision(grade: unknown): number | undefined {
  if (typeof grade !== 'string') return undefined;
  const revision = grade.match(/^legacy-self:(\d+)$/)?.[1];
  const value = Number(revision);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export async function readReleasedHistoricalReview(
  handle: RestartableOwnClassKernel,
  learner: ActorContext,
  runId: RunId,
  boot: { spec: CompiledSpec; view: ProjectedView; publicItems: readonly PublicContentItem[] },
) {
  const reviewer: ActorContext = {
    namespaceId: learner.namespaceId,
    principalId: 'host.legacy-review' as ActorContext['principalId'],
    principalKind: 'system',
    auditPurpose: 'released historical feedback',
    hostMeta: { role: 'teacher' },
  };
  const { verdictsByRun } = await readAuthorizedReviewEvidence(handle, reviewer, runId);
  const verdicts = verdictsByRun.get(runId) ?? [];
  const outcomes = boot.spec.nodes.flatMap(node => {
    const view = boot.view.nodes?.[node.nodeId];
    const delivery = view?.attempts?.flatMap(a => a.deliveries).at(-1);
    const entry = delivery?.entries.find(e => e.payload.kind !== 'explicit_blank');
    if (!delivery || !entry) return [];
    const ref = node.slots.find(s => s.slotId === entry.slotId)?.itemRef;
    const item = ref && boot.publicItems.find(i => i.itemId === ref.itemId && i.version === ref.version);
    const question = questionPublicSchema.safeParse(item?.publicPayload);
    if (!question.success) return [];
    const review = reviewOfDelivery(verdicts, delivery);
    const selfReviewAllowed = question.data.gradingPolicy === 'reference_self'
      && review.teacherMark === null && review.autoCorrect === null;
    const target = { scope: 'slot' as const, deliveryId: delivery.factId, slotId: entry.slotId, unitId: `auto_${entry.slotId}` };
    const related = verdicts.filter(v => v.target.scope === target.scope && v.target.deliveryId === target.deliveryId
      && v.target.slotId === target.slotId && v.target.unitId === target.unitId && v.target.objectiveId === undefined);
    const casRevision = related.reduce((max, fact) => Math.max(max, fact.casRevision), 0);
    return [{ nodeId: node.nodeId, target, casRevision, related, public: {
      teacherMark: review.teacherMark, teacherComment: review.teacherComment, selfReview: review.selfReview, selfReviewAllowed,
    } }];
  });
  return { outcomes, publicFeedback: releasedKernelReviewSchema.parse(Object.fromEntries(outcomes.map(r => [r.nodeId, r.public]))) };
}
