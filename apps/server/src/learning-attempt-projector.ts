/**
 * Single authoritative pure verdict, status, and score projector shared across:
 * 1) AssignmentService (teacher cards & student assignment list)
 * 2) CourseLearningService / course-lesson-policy (courseDetail, unitLanding, lessonLanding)
 * 3) projectNamespaceRuns (teacher attempts, pending marks, analytics, MCP)
 * 4) readStudentLearning (student records, wrong-question book, notebook, AI review)
 * 5) WrongPracticeService (wrong-practice attempt detail & submit)
 */
import { z } from 'zod';
import { hasDisclosedAnswerOrVerdict } from '@learning-kernel/core';
import type {
  ActorContext,
  CompiledSpec,
  DeliveryFact,
  DeliveryPayload,
  ProjectedNodeView,
  ProjectedView,
  PublicContentItem,
  RunAnchor,
  RunId,
  VerdictFact,
} from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  isGradeableDelivery as isGradeableDeliveryContract,
  isGradeableDeliveryPayload as isGradeableDeliveryPayloadContract,
  questionPublicSchema,
  selectEffectiveNodeDelivery as selectEffectiveNodeDeliveryContract,
  type AttemptResultCounts,
  type QuestionPublic,
} from '@tutor/contract';
import {
  historicalSelfRevision,
  isRunSummaryOnlyBlindNode,
  readAuthorizedReviewEvidence,
  releasedRunReviewer,
  reviewOfDelivery,
  sanitizeProjectedViewForActor,
} from './learning-review-projection.js';
import { effectiveOrderingQuestion, isOrderingQuestion } from './ordering-review-policy.js';

const outcomeSchema = z
  .enum(['correct', 'incorrect', 'partial', 'incomplete', 'uncertain', 'unscorable'])
  .optional();

export type ProjectedVerdictOutcome = z.infer<typeof outcomeSchema>;
export type DeliveryReviewSummary = ReturnType<typeof reviewOfDelivery>;

export function isGradeableDeliveryPayload(payload: DeliveryPayload): boolean {
  return isGradeableDeliveryPayloadContract(payload);
}

export function isGradeableDelivery(delivery: DeliveryFact | undefined): boolean {
  return isGradeableDeliveryContract(delivery);
}

export function selectEffectiveNodeDelivery(
  projected: ProjectedNodeView | undefined,
): DeliveryFact | undefined {
  return selectEffectiveNodeDeliveryContract(projected);
}

export interface ProjectedAttemptNode {
  readonly nodeId: string;
  readonly projected: ProjectedNodeView;
  readonly question: QuestionPublic | null;
  readonly delivery: DeliveryFact | undefined;
  readonly answered: boolean;
  readonly outcome: ProjectedVerdictOutcome;
  readonly review: DeliveryReviewSummary | undefined;
  readonly perNodeFeedbackBlind?: boolean | undefined;
}

export interface LearningAttemptProjectionInput {
  readonly spec: CompiledSpec;
  readonly publicItems: readonly PublicContentItem[];
  readonly view: ProjectedView;
  readonly anchor: RunAnchor | undefined;
  readonly settled: boolean;
  readonly perspective: 'student' | 'teacher';
  readonly verdicts?: readonly VerdictFact[] | undefined;
  readonly preparsedQuestions?: ReadonlyMap<string, QuestionPublic | null> | undefined;
}

export interface LearningAttemptProjectionResult {
  readonly status: 'draft' | 'submitted' | 'graded';
  readonly assignmentStatus: 'in_progress' | 'submitted' | 'graded';
  readonly released: boolean;
  readonly answersReleased: boolean;
  readonly hasFinal: boolean;
  readonly awaitsAuthority: boolean;
  readonly usesFrozenReview: boolean;
  readonly totalQuestions: number;
  readonly submittedNodeCount: number;
  readonly gradeableAnsweredCount: number;
  readonly correctCount: number;
  readonly wrongCount: number;
  readonly unansweredCount: number;
  readonly pendingCount: number;
  readonly studentPendingCount: number | null;
  readonly selfReviewPendingCount: number;
  readonly score: number | null;
  readonly scoreAuto: number | null;
  readonly resultCounts: AttemptResultCounts | null;
  readonly teacherResultCounts: AttemptResultCounts;
  readonly requiredNodes: readonly ProjectedAttemptNode[];
  readonly needsTeacherNodes: readonly ProjectedAttemptNode[];
}

export function projectLearningAttempt(
  input: LearningAttemptProjectionInput,
): LearningAttemptProjectionResult {
  const { spec, publicItems, view, anchor, settled, perspective, verdicts, preparsedQuestions } = input;
  const summary = view.summary;
  const specId = anchor?.specId ?? spec.specId;
  const migrated = specId.startsWith('v2_frozen_');

  const requiredNodes: ProjectedAttemptNode[] = spec.nodes.flatMap((node) => {
    const rawProjected = view.nodes?.[node.nodeId];
    if ((node.completionRole !== 'required' && node.completionRole !== 'conditional_required') || !rawProjected?.active) return [];
    const perNodeFeedbackBlind =
      perspective === 'student' && isRunSummaryOnlyBlindNode(anchor, node, spec.defaultPolicies);
    const projected: ProjectedNodeView =
      perNodeFeedbackBlind && rawProjected.feedback !== undefined
        ? (() => {
            const { feedback: _omitted, ...redacted } = rawProjected;
            return redacted;
          })()
        : rawProjected;
    let question: QuestionPublic | null;
    if (preparsedQuestions?.has(node.nodeId)) {
      question = preparsedQuestions.get(node.nodeId) ?? null;
    } else {
      const ref = node.slots.find((slot) => slot.itemRef)?.itemRef;
      const item = ref
        ? publicItems.find((candidate) => candidate.itemId === ref.itemId && candidate.version === ref.version)
        : undefined;
      const parsed = item?.kind.startsWith('ownclass.question.')
        ? questionPublicSchema.safeParse(item.publicPayload)
        : undefined;
      question = parsed?.success ? effectiveOrderingQuestion(parsed.data, anchor) : null;
    }
    const delivery = selectEffectiveNodeDelivery(projected);
    const answered = isGradeableDelivery(delivery);
    const outcome = perNodeFeedbackBlind ? undefined : outcomeSchema.parse(projected.feedback?.verdictFields?.['outcome']);
    const review = !perNodeFeedbackBlind && verdicts !== undefined ? reviewOfDelivery(verdicts, delivery) : undefined;
    return [{ nodeId: node.nodeId, projected, question, delivery, answered, outcome, review, perNodeFeedbackBlind }];
  });

  const answeredNodes = requiredNodes.filter((node) => node.answered);
  const unansweredCount = requiredNodes.length - answeredNodes.length;
  const unresolved = answeredNodes.filter((node) => !node.perNodeFeedbackBlind && node.outcome === undefined);
  const blindAnsweredCount = answeredNodes.filter((node) => node.perNodeFeedbackBlind).length;
  const blindPendingCount =
    blindAnsweredCount === 0
      ? 0
      : summary === undefined
        ? blindAnsweredCount
        : Math.max(0, summary.breakdown.pendingEval - unresolved.length);
  const usesFrozenReview =
    migrated ||
    requiredNodes.some((node) => isOrderingQuestion(node.question) && node.question.gradingPolicy !== undefined);
  const needsSelfReview = unresolved.filter((node) => node.question?.gradingPolicy === 'reference_self');
  const needsTeacherNodes = unresolved.filter((node) => node.question?.gradingPolicy !== 'reference_self');

  const awaitsAuthority = answeredNodes.some((node) => {
    if (node.perNodeFeedbackBlind || node.question?.gradingPolicy !== 'reference_self') return false;
    if (node.review !== undefined) {
      return (
        !node.review.hasAuthoritativeManualVerdict &&
        node.review.teacherMark === null &&
        node.review.autoCorrect === null
      );
    }
    return (
      node.outcome === undefined ||
      historicalSelfRevision(node.projected.feedback?.verdictFields?.['grade']) !== undefined
    );
  });

  const hasPendingEval = answeredNodes.some((node) => node.projected.hasPendingEval);
  const totalQuestions = Math.max(
    requiredNodes.length,
    view.progress?.totalRequiredNodes ?? 0,
    summary?.denominator ?? 0,
  );
  const submittedNodeCount = view.progress?.submittedNodes ?? answeredNodes.length;

  const released = settled && summary !== undefined;
  const hasDisclosableNodeBreakdown =
    requiredNodes.length === 0 || requiredNodes.some((node) => !node.perNodeFeedbackBlind);
  const answersReleased =
    hasDisclosableNodeBreakdown &&
    (released ||
      (!settled &&
        summary !== undefined &&
        Object.values(view.nodes ?? {}).some((node) => node.active && hasDisclosedAnswerOrVerdict(node.feedback))));
  const canDiscloseVerdicts = perspective === 'teacher' ? summary !== undefined : released;

  const hasFinal =
    settled &&
    canDiscloseVerdicts &&
    requiredNodes.length > 0 &&
    unresolved.length === 0 &&
    blindPendingCount === 0 &&
    !awaitsAuthority &&
    !hasPendingEval;

  const status: 'draft' | 'submitted' | 'graded' = !settled
    ? 'draft'
    : hasFinal
      ? 'graded'
      : 'submitted';
  const assignmentStatus: 'in_progress' | 'submitted' | 'graded' =
    status === 'draft' ? 'in_progress' : status;

  const selfAuthoredCorrect =
    summary?.summaryBasis === 'objective_only' ? (summary.breakdown.selfAuthoredPassed ?? 0) : 0;
  const effectiveNumerator =
    settled && summary
      ? Math.min(totalQuestions, summary.numerator + selfAuthoredCorrect)
      : 0;
  const correctCount = settled && canDiscloseVerdicts ? effectiveNumerator : 0;
  const wrongCount =
    settled && canDiscloseVerdicts
      ? answeredNodes.filter((node) => node.outcome !== undefined && node.outcome !== 'correct').length
      : 0;
  const pendingCount = settled ? needsTeacherNodes.length + blindPendingCount : 0;
  const selfReviewPendingCount = settled ? needsSelfReview.length : 0;
  const score =
    hasFinal && totalQuestions > 0
      ? Math.round((effectiveNumerator / totalQuestions) * 100)
      : null;

  const autoJudged =
    settled && canDiscloseVerdicts
      ? answeredNodes.filter((node) => node.review !== undefined && node.review.autoCorrect !== null)
      : [];
  const scoreAuto =
    autoJudged.length > 0
      ? Math.round(
          (autoJudged.filter((node) => node.review?.autoCorrect === true).length / autoJudged.length) *
            100,
        )
      : null;

  const teacherResultCounts: AttemptResultCounts = {
    correctCount,
    totalCount: totalQuestions,
    pendingCount,
    pendingSelfReviewCount: selfReviewPendingCount,
    wrongCount,
    unansweredCount: settled ? unansweredCount : 0,
  };
  const resultCounts: AttemptResultCounts | null = released
    ? answersReleased
      ? teacherResultCounts
      : {
          correctCount,
          totalCount: totalQuestions,
          pendingCount,
          pendingSelfReviewCount: selfReviewPendingCount,
        }
    : null;
  const studentPendingCount = !settled ? 0 : released ? pendingCount : null;

  return {
    status,
    assignmentStatus,
    released,
    answersReleased,
    hasFinal,
    awaitsAuthority,
    usesFrozenReview,
    totalQuestions,
    submittedNodeCount,
    gradeableAnsweredCount: answeredNodes.length,
    correctCount,
    wrongCount,
    unansweredCount: settled ? unansweredCount : requiredNodes.length - answeredNodes.length,
    pendingCount,
    studentPendingCount,
    selfReviewPendingCount,
    score,
    scoreAuto,
    resultCounts,
    teacherResultCounts,
    requiredNodes,
    needsTeacherNodes,
  };
}

export async function projectRunForActor(
  handle: RestartableOwnClassKernel,
  actor: ActorContext,
  runId: RunId,
  options: {
    readonly settled: boolean;
    readonly perspective: 'student' | 'teacher';
    readonly includeScoreAuto?: boolean | undefined;
  },
): Promise<LearningAttemptProjectionResult> {
  const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, runId);
  if (!boot.ok) throw new Error(boot.error.message);
  const { spec, publicItems } = boot.value;
  const view =
    options.perspective === 'student'
      ? await sanitizeProjectedViewForActor(handle, actor, runId, boot.value.view, spec)
      : boot.value.view;
  const anchor = handle.app.kernel.engine.getRunAnchor(runId);
  const hasDisclosableStudentNodes =
    options.perspective === 'teacher' ||
    spec.nodes.some((node) => {
      if ((node.completionRole !== 'required' && node.completionRole !== 'conditional_required') || !view.nodes?.[node.nodeId]?.active) return false;
      return !isRunSummaryOnlyBlindNode(anchor, node, spec.defaultPolicies);
    });
  const canReadReleasedVerdicts =
    hasDisclosableStudentNodes &&
    (options.perspective === 'teacher' || (options.settled && view.summary !== undefined));

  const needsVerdictEvidence =
    canReadReleasedVerdicts &&
    (options.includeScoreAuto === true ||
      (anchor?.specId ?? spec.specId).startsWith('v2_frozen_') ||
      spec.nodes.some((node) => {
        if ((node.completionRole !== 'required' && node.completionRole !== 'conditional_required') || !view.nodes?.[node.nodeId]?.active) return false;
        if (options.perspective === 'student' && isRunSummaryOnlyBlindNode(anchor, node, spec.defaultPolicies)) return false;
        const ref = node.slots.find((slot) => slot.itemRef)?.itemRef;
        const item = ref
          ? publicItems.find((candidate) => candidate.itemId === ref.itemId && candidate.version === ref.version)
          : undefined;
        if (!item?.kind.startsWith('ownclass.question.')) return false;
        const parsed = questionPublicSchema.safeParse(item.publicPayload);
        return parsed.success && effectiveOrderingQuestion(parsed.data, anchor).gradingPolicy === 'reference_self';
      }));

  let verdicts: readonly VerdictFact[] | undefined;
  if (needsVerdictEvidence) {
    const reviewer = options.perspective === 'teacher' ? actor : releasedRunReviewer(actor);
    const evidence = await readAuthorizedReviewEvidence(handle, reviewer, [runId]);
    const rawVerdicts = evidence.verdictsByRun.get(runId) ?? [];
    if (options.perspective === 'student') {
      const blindDeliveryIds = new Set(
        spec.nodes
          .filter((node) => isRunSummaryOnlyBlindNode(anchor, node, spec.defaultPolicies))
          .flatMap((node) => view.nodes?.[node.nodeId]?.attempts?.flatMap((a) => a.deliveries.map((d) => d.factId)) ?? []),
      );
      verdicts =
        blindDeliveryIds.size === 0
          ? rawVerdicts
          : rawVerdicts.filter((v) => v.target.scope !== 'slot' || !blindDeliveryIds.has(v.target.deliveryId));
    } else {
      verdicts = rawVerdicts;
    }
  }

  return projectLearningAttempt({
    spec,
    publicItems,
    view,
    anchor,
    settled: options.settled,
    perspective: options.perspective,
    verdicts,
  });
}
