/**
 * Host Lesson & Course Unit Presets, 5-Gate Pre-Submit Hint Projection & Course Attempt Metrics
 *
 * Isolates interactive lesson (`kind: lesson`) policy semantics from ordinary course
 * practice units (`host.course_unit_blind` / `host.course_unit_instant`), projects
 * unlocked `:::hint` scaffolds safely before first delivery without touching locked kernel
 * files, and computes released `resultCounts` / summary metrics for course & lesson surfaces.
 */
import type Database from 'better-sqlite3';
import {
  isBlindFeedbackPolicy,
  isFeedbackReleased,
  mergePolicyBundle,
  type ActorContext,
  type NodeId,
  type PrincipalId,
  type ProjectedNodeView,
  type ProjectedView,
  type RunId,
} from '@learning-kernel/core';
import type { RestartableOwnClassKernel, SpecPreset } from '@ownclass/plugins';
import {
  questionPublicSchema,
  type AttemptResultCounts,
  type PracticeFeedbackMode,
  type StudentUnitAttemptSummary,
} from '@tutor/contract';
import { lintDocument } from '@tutor/md-dsl';
import { readReleasedHistoricalReview } from './learning-review-projection.js';
import {
  effectiveOrderingQuestion,
  isOrderingQuestion,
  readPracticeFeedbackSettings,
  resolvePracticeFeedbackMode,
} from './ordering-review-policy.js';

export const HOST_LESSON_PRESET_ID = 'host.lesson';
export const HOST_COURSE_UNIT_BLIND_PRESET_ID = 'host.course_unit_blind';
export const HOST_COURSE_UNIT_INSTANT_PRESET_ID = 'host.course_unit_instant';

const LESSON_HINT_ASSET_KEYS = [
  'hint_1',
  'hint_2',
  'hint_3',
  'hint_4',
  'hint_5',
  'hint_6',
  'hint_7',
  'hint_8',
  'hint_9',
  'hint_10',
] as const;

const VALID_LESSON_HINT_RE = /^hint_(?:[1-9]|10)$/;
const STRICT_HINT_KEY_RE = /^hint_\d+$/;

export function buildHostLessonPreset(): SpecPreset {
  return {
    presetId: HOST_LESSON_PRESET_ID,
    description: 'Host-owned interactive lesson: pre-submit hints, single-submit per-question lock & immediate feedback',
    lockedPolicyKeys: ['retry', 'reveal', 'feedback', 'rollup'],
    startRunOverridableKeys: ['timing'],
    maxDisclosableAssetKeys: [...LESSON_HINT_ASSET_KEYS, 'answer', 'solution'],
    buildPolicies: (opts) => ({
      retry: {
        maxAttempts: 1,
        lockOn: ['any_submit'],
        allowAmendOnIncomplete: false,
        maxAmendmentsPerAttempt: 0,
        allowPostRevealPractice: false,
      },
      reveal: {
        allowWhen: 'after_any_submit',
        allowHintBeforeSubmit: true,
        allowedScaffolds: ['hint'],
      },
      feedback: {
        mode: 'progressive',
        allowPerNodeBreakdown: true,
        onWrongOrIncomplete: {
          verdictFields: ['outcome', 'score', 'diagnostic_tags'],
          assetKeys: ['answer', 'solution'],
        },
        onCorrectOrRevealed: {
          verdictFields: ['outcome', 'score'],
          assetKeys: ['answer', 'solution'],
        },
        progressiveHintAssetKeys: (opts?.progressiveHintAssetKeys ?? []).filter((k) =>
          VALID_LESSON_HINT_RE.test(k),
        ),
      },
      rollup: {
        lanePrecedence: ['manual', 'ta', 'auto', 'self'],
        objectiveLanes: ['manual', 'ta', 'auto'],
        excludeSelfAuthoredFromObjective: true,
        fallbackToSelfAuthoredOnRevoke: false,
        unitAggregation: 'all_correct',
        attemptAggregation: 'first_attempt',
        summaryBasis: 'objective_only',
        denominatorPolicy: 'all_required_nodes',
      },
      timing: { mode: 'none' },
    }),
  };
}

export function buildHostCourseUnitPreset(perQuestion: boolean): SpecPreset {
  return {
    presetId: perQuestion ? HOST_COURSE_UNIT_INSTANT_PRESET_ID : HOST_COURSE_UNIT_BLIND_PRESET_ID,
    description: 'Host-owned course practice unit with post-release answer/solution and ordering self-review support',
    lockedPolicyKeys: ['retry', 'reveal', 'feedback', 'rollup'],
    startRunOverridableKeys: ['timing'],
    maxDisclosableAssetKeys: ['answer', 'solution'],
    buildPolicies: () => ({
      retry: {
        maxAttempts: 1,
        lockOn: ['any_submit'],
        allowAmendOnIncomplete: false,
        maxAmendmentsPerAttempt: 0,
        allowPostRevealPractice: false,
      },
      reveal: {
        allowWhen: 'never',
        allowHintBeforeSubmit: false,
        allowedScaffolds: [],
      },
      feedback: {
        mode: perQuestion ? 'immediate_full' : 'manual_release',
        allowPerNodeBreakdown: perQuestion,
        onWrongOrIncomplete: {
          verdictFields: ['outcome', 'score'],
          assetKeys: ['answer', 'solution'],
        },
        onCorrectOrRevealed: {
          verdictFields: ['outcome', 'score'],
          assetKeys: ['answer', 'solution'],
        },
      },
      rollup: {
        lanePrecedence: ['manual', 'ta', 'auto', 'self'],
        objectiveLanes: ['manual', 'ta', 'auto'],
        excludeSelfAuthoredFromObjective: true,
        fallbackToSelfAuthoredOnRevoke: false,
        unitAggregation: 'all_correct',
        attemptAggregation: 'first_attempt',
        summaryBasis: 'objective_only',
        denominatorPolicy: 'all_required_nodes',
      },
      timing: { mode: 'none' },
    }),
  };
}

export function resolveCourseUnitAttemptMode(
  db: Database.Database,
  namespaceId: string,
  unitMarkdown: string,
  requestedFeedbackMode?: PracticeFeedbackMode | undefined,
): PracticeFeedbackMode {
  const recommended = lintDocument(unitMarkdown).parsed.frontmatter?.practice?.feedback;
  return resolvePracticeFeedbackMode({
    policy: readPracticeFeedbackSettings(db, namespaceId).practiceFeedbackPolicy,
    studentFeedbackMode: requestedFeedbackMode,
    fallbackMode: recommended ?? 'after_attempt',
  }).feedbackMode;
}

export function isCourseRunSubmittable(view: ProjectedView): boolean {
  return (
    view.runCompleted ||
    (view.progress !== undefined &&
      view.progress.totalRequiredNodes > 0 &&
      view.progress.unansweredNodes === 0)
  );
}

/**
 * 5-gate blind-safe pre-submit hint projector.
 *
 * Never leaks any assets under `timed_exam` / `after_due` blind policies (even if a
 * learner records a `hint` observation or completes all questions prior to host release),
 * and exposes strictly unlocked `hint_1..hint_k` scaffolds on `allowHintBeforeSubmit` nodes.
 */
export async function projectPreSubmitHints(
  handle: RestartableOwnClassKernel,
  actor: ActorContext,
  runId: RunId,
  view: ProjectedView,
): Promise<ProjectedView> {
  const role = actor.hostMeta?.['role'];
  if (role !== 'student' && role !== 'personal') return view;
  if (!view.nodes) return view;
  const anchor = handle.app.kernel.engine.getRunAnchor(runId);
  if (
    !anchor ||
    anchor.namespaceId !== actor.namespaceId ||
    anchor.learnerId !== actor.principalId
  ) {
    return view;
  }
  const hasUnattemptedNodeWithoutFeedback = Object.values(view.nodes).some(
    (nv) => nv.feedback === undefined && (nv.attempts?.length ?? 0) === 0,
  );
  if (!hasUnattemptedNodeWithoutFeedback) return view;

  if (isBlindFeedbackPolicy(anchor.frozenPolicies)) return view;

  const sysReviewer: ActorContext = {
    namespaceId: anchor.namespaceId,
    principalId: 'host.lesson-hints' as PrincipalId,
    principalKind: 'system',
    auditPurpose: 'pre-submit-hints',
    hostMeta: { role: 'teacher' },
  };
  const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(sysReviewer, runId);
  if (!boot.ok) return view;

  const maxAllowed = new Set(boot.value.spec.resolvedMaxDisclosableAssetKeys);
  let mutated = false;
  const nextNodes: Record<NodeId, ProjectedNodeView> = { ...view.nodes };

  for (const node of boot.value.spec.nodes) {
    const nv = view.nodes[node.nodeId];
    if (!nv || nv.feedback !== undefined || (nv.attempts?.length ?? 0) > 0) continue;

    const nodePolicy = mergePolicyBundle(anchor.frozenPolicies, node.policyOverrides);
    if (
      isBlindFeedbackPolicy(nodePolicy) ||
      !isFeedbackReleased(nodePolicy, view.runCompleted, anchor.runtimeOverrides.reviewReleased) ||
      !nodePolicy.reveal.allowHintBeforeSubmit ||
      !nodePolicy.reveal.allowedScaffolds.includes('hint')
    ) {
      continue;
    }

    const progressiveSet = new Set(nodePolicy.feedback.progressiveHintAssetKeys ?? []);
    const sysAssets = boot.value.view.nodes?.[node.nodeId]?.feedback?.assets;
    if (!sysAssets || progressiveSet.size === 0) continue;

    const hintAssets: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(sysAssets)) {
      if (STRICT_HINT_KEY_RE.test(key) && progressiveSet.has(key) && maxAllowed.has(key)) {
        hintAssets[key] = val;
      }
    }
    if (Object.keys(hintAssets).length > 0) {
      nextNodes[node.nodeId] = { ...nv, feedback: { assets: hintAssets } };
      mutated = true;
    }
  }

  return mutated ? { ...view, nodes: nextNodes } : view;
}

export interface SubmittedCourseAttemptMetrics {
  readonly status: 'submitted' | 'graded';
  readonly score: number | null;
  readonly pending: number;
  readonly resultCounts: AttemptResultCounts | null;
}

export function buildCourseAttemptSummary(
  totalCount: number,
  hasDraft: boolean,
  chronological: readonly SubmittedCourseAttemptMetrics[],
): StudentUnitAttemptSummary {
  const first = chronological[0];
  const latest = chronological.at(-1);
  const best = chronological.reduce<SubmittedCourseAttemptMetrics | undefined>(
    (top, entry) =>
      entry.score !== null && (top === undefined || entry.score > (top.score ?? -1)) ? entry : top,
    undefined,
  );
  return {
    count: totalCount,
    submittedCount: chronological.length,
    hasDraft,
    firstScore: first?.score ?? null,
    firstResultCounts: first?.resultCounts ?? null,
    latestScore: latest?.score ?? null,
    latestResultCounts: latest?.resultCounts ?? null,
    bestScore: best?.score ?? null,
    bestResultCounts: best?.resultCounts ?? null,
    pendingCount: chronological.reduce((sum, entry) => sum + entry.pending, 0),
  };
}

export async function projectSubmittedCourseAttemptMetrics(
  handle: RestartableOwnClassKernel,
  actor: ActorContext,
  runId: RunId,
): Promise<SubmittedCourseAttemptMetrics> {
  const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, runId);
  if (!boot.ok) throw new Error(boot.error.message);
  const { spec, publicItems, view } = boot.value;
  const summary = view.summary;
  const anchor = handle.app.kernel.engine.getRunAnchor(runId);

  if (!summary) {
    const pending = Object.values(view.nodes ?? {}).filter((node) => node.hasPendingEval).length;
    return { status: 'submitted', score: null, pending, resultCounts: null };
  }

  const migrated = anchor?.specId.startsWith('v2_frozen_') ?? false;
  const nodes = spec.nodes
    .filter((n) => n.completionRole === 'required' && (view.nodes?.[n.nodeId]?.active ?? false))
    .map((node) => {
      const projected = view.nodes?.[node.nodeId];
      const ref = node.slots.find((slot) => slot.itemRef)?.itemRef;
      const item = ref ? publicItems.find((i) => i.itemId === ref.itemId && i.version === ref.version) : undefined;
      const parsedQ = item?.kind.startsWith('ownclass.question.')
        ? questionPublicSchema.safeParse(item.publicPayload)
        : undefined;
      const question = parsedQ?.success ? effectiveOrderingQuestion(parsedQ.data, anchor) : null;
      const latest = projected?.attempts?.flatMap((a) => a.deliveries).at(-1);
      const outcome = projected?.feedback?.verdictFields?.outcome;
      return { projected, question, latest, outcome };
    });

  const usesFrozenReview =
    migrated || nodes.some((n) => isOrderingQuestion(n.question) && n.question.gradingPolicy !== undefined);
  const unresolved = nodes.filter(
    (n) => n.latest?.entries.some((e) => e.payload.kind !== 'explicit_blank') && n.outcome === undefined,
  );
  const selfPending = unresolved.filter((n) => n.question?.gradingPolicy === 'reference_self').length;
  const teacherPending = unresolved.filter((n) => n.question?.gradingPolicy !== 'reference_self').length;
  const waitingForTeacher =
    !migrated &&
    unresolved.length === 0 &&
    nodes.some((n) => isOrderingQuestion(n.question) && n.question.gradingPolicy === 'reference_self') &&
    (await readReleasedHistoricalReview(handle, actor, runId, boot.value)).outcomes.some(
      (row) => row.public.selfReview !== null && row.public.teacherMark === null,
    );
  const hasFinal = usesFrozenReview
    ? unresolved.length === 0 && !waitingForTeacher
    : nodes.every((n) => n.outcome !== undefined && !(n.projected?.hasPendingEval ?? false));

  const objective = summary.breakdown.objectiveCorrect ?? 0;
  const selfCorrect = summary.breakdown.selfAuthoredPassed ?? 0;
  const pendingCount = usesFrozenReview ? teacherPending : summary.breakdown.pendingEval;
  const pendingSelfReviewCount = usesFrozenReview ? selfPending : 0;
  const resultCounts: AttemptResultCounts = {
    correctCount: migrated ? objective + selfCorrect : summary.numerator,
    totalCount: summary.denominator,
    pendingCount,
    pendingSelfReviewCount,
  };
  const score =
    (!usesFrozenReview || hasFinal) && summary.denominator > 0
      ? Math.round((summary.numerator / summary.denominator) * 100)
      : null;

  return {
    status: hasFinal ? 'graded' : 'submitted',
    score,
    pending: pendingCount,
    resultCounts,
  };
}
