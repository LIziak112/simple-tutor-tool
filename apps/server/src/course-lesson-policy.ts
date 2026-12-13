/**
 * Host Lesson & Course Unit Presets, 5-Gate Pre-Submit Hint / Lesson Post-Submit Asset Projection & Course Attempt Metrics
 *
 * Isolates interactive lesson (`kind: lesson`) policy semantics from ordinary course
 * practice units (`host.course_unit_blind` / `host.course_unit_instant`), projects
 * unlocked `:::hint` scaffolds safely before first delivery and post-submit reference
 * `answer` / `solution` assets on locked unscored interactive lesson nodes (`D-D2`)
 * without touching locked kernel files, upgrades legacy cached specs, and delegates
 * submitted attempt metrics to `learning-attempt-projector.ts`.
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';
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
  type SpecId,
} from '@learning-kernel/core';
import type { RestartableOwnClassKernel, SpecPreset } from '@ownclass/plugins';
import type {
  AttemptResultCounts,
  PracticeFeedbackMode,
  StudentUnitAttemptSummary,
} from '@tutor/contract';
import { extractFrontmatterFast } from './dsl-cache.js';
import { runIdToUuid } from './host-crypto-primitives.js';
import { projectRunForActor } from './learning-attempt-projector.js';
import {
  readPracticeFeedbackSettings,
  resolvePracticeFeedbackMode,
} from './ordering-review-policy.js';

export const HOST_LESSON_PRESET_ID = 'host.lesson';
export const HOST_COURSE_UNIT_BLIND_PRESET_ID = 'host.course_unit_blind';
export const HOST_COURSE_UNIT_INSTANT_PRESET_ID = 'host.course_unit_instant';

export const HOST_PROGRESSIVE_HINT_ASSET_KEYS: readonly string[] = Array.from(
  { length: 20 },
  (_, idx) => `hint_${idx + 1}`,
);

const VALID_HOST_HINT_KEY_SET = new Set<string>(HOST_PROGRESSIVE_HINT_ASSET_KEYS);
const STRICT_HINT_KEY_RE = /^hint_\d+$/;

const storedHintCapableSpecSchema = z.object({
  resolvedMaxDisclosableAssetKeys: z.array(z.string()).optional(),
  defaultPolicies: z
    .object({
      reveal: z
        .object({
          allowHintBeforeSubmit: z.boolean().optional(),
          allowedScaffolds: z.array(z.string()).optional(),
        })
        .optional(),
      feedback: z
        .object({
          onWrongOrIncomplete: z
            .object({
              assetKeys: z.array(z.string()).optional(),
            })
            .optional(),
          progressiveHintAssetKeys: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
});

const storedSpecJsonRowSchema = z
  .object({
    spec_json: z.string(),
  })
  .optional();

export function compiledSpecSupportsPreSubmitHints(rawSpec: unknown): boolean {
  const parsed = storedHintCapableSpecSchema.safeParse(rawSpec);
  if (!parsed.success) return false;
  const reveal = parsed.data.defaultPolicies?.reveal;
  const feedback = parsed.data.defaultPolicies?.feedback;
  return Boolean(
    reveal?.allowHintBeforeSubmit === true &&
      reveal.allowedScaffolds?.includes('hint') &&
      Array.isArray(feedback?.progressiveHintAssetKeys) &&
      feedback.progressiveHintAssetKeys.length > 0,
  );
}

export function compiledSpecSupportsLessonCapabilities(rawSpec: unknown): boolean {
  if (!compiledSpecSupportsPreSubmitHints(rawSpec)) return false;
  const parsed = storedHintCapableSpecSchema.safeParse(rawSpec);
  if (!parsed.success) return false;
  const maxKeys = parsed.data.resolvedMaxDisclosableAssetKeys ?? [];
  const wrongKeys = parsed.data.defaultPolicies?.feedback?.onWrongOrIncomplete?.assetKeys ?? [];
  return (
    maxKeys.includes('answer') &&
    maxKeys.includes('solution') &&
    wrongKeys.includes('answer') &&
    wrongKeys.includes('solution')
  );
}

function readStoredCourseSpecCapability(
  db: Database.Database,
  handle: RestartableOwnClassKernel,
  namespaceId: string,
  specId: SpecId,
  specVersion: string,
  isLesson: boolean,
): { readonly exists: boolean; readonly supportsRequiredCapabilities: boolean } {
  const check = isLesson
    ? compiledSpecSupportsLessonCapabilities
    : compiledSpecSupportsPreSubmitHints;
  const dbRow = storedSpecJsonRowSchema.parse(
    db
      .prepare(
        'SELECT spec_json FROM compiled_specs WHERE namespace_id = ? AND spec_id = ? AND version = ?',
      )
      .get(namespaceId, specId, specVersion),
  );
  if (dbRow) {
    try {
      const parsedJson: unknown = JSON.parse(dbRow.spec_json);
      return {
        exists: true,
        supportsRequiredCapabilities: check(parsedJson),
      };
    } catch {
      return { exists: true, supportsRequiredCapabilities: false };
    }
  }
  const snapshotSpec = handle.app.kernel.engine
    .exportPersistenceSnapshot()
    .compiledSpecs.find(
      (spec) =>
        spec.namespaceId === namespaceId &&
        spec.specId === specId &&
        spec.version === specVersion,
    );
  if (!snapshotSpec) {
    return { exists: false, supportsRequiredCapabilities: false };
  }
  return {
    exists: true,
    supportsRequiredCapabilities: check(snapshotSpec),
  };
}

export async function ensureHintCapableCourseSpec(input: {
  readonly db: Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly namespaceId: string;
  readonly baseSpecId: SpecId;
  readonly upgradedSpecId: SpecId;
  readonly specVersion: string;
  readonly markdown: string;
  readonly isLesson: boolean;
  readonly perQuestion: boolean;
  readonly resolveAuthorActor: () => ActorContext;
}): Promise<SpecId> {
  const {
    db,
    handle,
    namespaceId,
    baseSpecId,
    upgradedSpecId,
    specVersion,
    markdown,
    isLesson,
    perQuestion,
    resolveAuthorActor,
  } = input;

  handle.app.presets.register(
    isLesson ? buildHostLessonPreset() : buildHostCourseUnitPreset(perQuestion),
  );

  const requiresCapabilities = isLesson || perQuestion;
  const baseState = readStoredCourseSpecCapability(
    db,
    handle,
    namespaceId,
    baseSpecId,
    specVersion,
    isLesson,
  );
  let targetSpecId = baseSpecId;

  if (baseState.exists) {
    if (!requiresCapabilities || baseState.supportsRequiredCapabilities) {
      return baseSpecId;
    }
    targetSpecId = upgradedSpecId;
    const upgradedState = readStoredCourseSpecCapability(
      db,
      handle,
      namespaceId,
      targetSpecId,
      specVersion,
      isLesson,
    );
    if (upgradedState.exists && upgradedState.supportsRequiredCapabilities) {
      return targetSpecId;
    }
  }

  const presetId = isLesson
    ? HOST_LESSON_PRESET_ID
    : perQuestion
      ? HOST_COURSE_UNIT_INSTANT_PRESET_ID
      : HOST_COURSE_UNIT_BLIND_PRESET_ID;

  const published = await handle.app.compileAndPublish(resolveAuthorActor(), {
    documentKind: 'ownclass.md-dsl',
    specId: targetSpecId,
    specVersion,
    presetId,
    source: markdown,
  });
  if (!published.ok) throw new Error(published.error.message);
  return targetSpecId;
}

export function resolveProgressiveHintAssetKeys(
  explicitKeys: readonly string[] | undefined,
  fallbackAllWhenUnset: boolean,
): string[] {
  if (explicitKeys !== undefined) {
    return explicitKeys.filter((k) => VALID_HOST_HINT_KEY_SET.has(k));
  }
  return fallbackAllWhenUnset ? [...HOST_PROGRESSIVE_HINT_ASSET_KEYS] : [];
}

export function buildHostLessonPreset(): SpecPreset {
  return {
    presetId: HOST_LESSON_PRESET_ID,
    description: 'Host-owned interactive lesson: pre-submit hints, single-submit per-question lock & immediate feedback',
    lockedPolicyKeys: ['retry', 'reveal', 'feedback', 'rollup'],
    startRunOverridableKeys: ['timing'],
    maxDisclosableAssetKeys: [...HOST_PROGRESSIVE_HINT_ASSET_KEYS, 'answer', 'solution'],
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
        progressiveHintAssetKeys: resolveProgressiveHintAssetKeys(
          opts?.progressiveHintAssetKeys,
          true,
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
    maxDisclosableAssetKeys: perQuestion
      ? [...HOST_PROGRESSIVE_HINT_ASSET_KEYS, 'answer', 'solution']
      : ['answer', 'solution'],
    buildPolicies: (opts) => ({
      retry: {
        maxAttempts: 1,
        lockOn: ['any_submit'],
        allowAmendOnIncomplete: false,
        maxAmendmentsPerAttempt: 0,
        allowPostRevealPractice: false,
      },
      reveal: {
        allowWhen: 'never',
        allowHintBeforeSubmit: perQuestion,
        allowedScaffolds: perQuestion ? ['hint'] : [],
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
        ...(perQuestion
          ? {
              progressiveHintAssetKeys: resolveProgressiveHintAssetKeys(
                opts?.progressiveHintAssetKeys,
                true,
              ),
            }
          : {}),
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
  const recommended = extractFrontmatterFast(unitMarkdown)?.practice?.feedback;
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

function isInteractiveLessonRun(
  handle: RestartableOwnClassKernel,
  namespaceId: string,
  runId: RunId,
  specId: SpecId,
): boolean {
  if (specId.startsWith('course_lesson_')) return true;
  try {
    const db = handle.app.kernel.store.db;
    const hasTable = db
      .prepare(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'host_course_attempt_sources' LIMIT 1",
      )
      .get();
    if (!hasTable) return false;
    return Boolean(
      db
        .prepare(
          'SELECT 1 AS ok FROM host_course_attempt_sources WHERE namespace_id = ? AND run_id = ? LIMIT 1',
        )
        .get(namespaceId, runId),
    );
  } catch {
    return false;
  }
}

/**
 * 5-gate blind-safe pre-submit hint & interactive-lesson post-submit asset projector.
 *
 * - Never leaks any assets under `timed_exam` / `after_due` / `manual_release` blind policies
 *   (even if a learner records a `hint` observation or completes all questions prior to host release).
 * - Before submit, exposes strictly unlocked `hint_1..hint_k` scaffolds on `allowHintBeforeSubmit` nodes.
 * - On interactive lesson (`kind: lesson`) nodes that have already recorded a delivery and locked
 *   without an objective auto-verdict (e.g. `explicit_blank`「显示答案」or rubric/manual types
 *   `fill`, `solve`, `apply`, `find-error`, `response`, `matching`, `ordering`), projects the
 *   policy-permitted `answer` and `solution` assets alongside any unlocked `hint_1..hint_k`.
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
  const hasNodeWithoutFeedback = Object.values(view.nodes).some(
    (nv) => nv.feedback === undefined,
  );
  if (!hasNodeWithoutFeedback) return view;

  if (isBlindFeedbackPolicy(anchor.frozenPolicies)) return view;

  const isLessonRun = isInteractiveLessonRun(
    handle,
    anchor.namespaceId,
    runId,
    anchor.specId,
  );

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
    if (!nv || nv.feedback !== undefined) continue;

    const nodePolicy = mergePolicyBundle(anchor.frozenPolicies, node.policyOverrides);
    if (
      isBlindFeedbackPolicy(nodePolicy) ||
      !isFeedbackReleased(nodePolicy, view.runCompleted, anchor.runtimeOverrides.reviewReleased)
    ) {
      continue;
    }

    const sysAssets = boot.value.view.nodes?.[node.nodeId]?.feedback?.assets;
    if (!sysAssets) continue;

    const hasSubmittedDelivery =
      nv.attemptCount > 0 ||
      Boolean(nv.attempts?.some((att) => att.deliveries.length > 0));
    const canProjectLessonPostSubmitAssets =
      isLessonRun &&
      hasSubmittedDelivery &&
      !nv.hasPendingEval &&
      !nv.allowedCommands.includes('submit_delivery') &&
      !nv.allowedCommands.includes('amend_delivery');
    const canProjectHints =
      nodePolicy.reveal.allowHintBeforeSubmit &&
      nodePolicy.reveal.allowedScaffolds.includes('hint');

    if (!canProjectHints && !canProjectLessonPostSubmitAssets) continue;

    const progressiveSet = new Set(nodePolicy.feedback.progressiveHintAssetKeys ?? []);
    const postSubmitRuleKeys = canProjectLessonPostSubmitAssets
      ? new Set<string>(
          nodePolicy.feedback.onWrongOrIncomplete.assetKeys.filter(
            (k) => k === 'answer' || k === 'solution',
          ),
        )
      : undefined;

    const projectedAssets: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(sysAssets)) {
      if (!maxAllowed.has(key)) continue;
      if (canProjectHints && STRICT_HINT_KEY_RE.test(key) && progressiveSet.has(key)) {
        projectedAssets[key] = val;
      } else if (postSubmitRuleKeys?.has(key)) {
        projectedAssets[key] = val;
      }
    }
    if (Object.keys(projectedAssets).length > 0) {
      nextNodes[node.nodeId] = { ...nv, feedback: { assets: projectedAssets } };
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
  const projected = await projectRunForActor(handle, actor, runId, {
    settled: true,
    perspective: actor.hostMeta?.['role'] === 'teacher' ? 'teacher' : 'student',
  });
  return {
    status: projected.status === 'graded' ? 'graded' : 'submitted',
    score: projected.score,
    pending: projected.pendingCount,
    resultCounts: projected.resultCounts,
  };
}

export interface CourseLandingAttemptRowInput {
  readonly run_id: RunId;
  readonly attempt_no: number;
  readonly started_at: string;
  readonly submitted_at: string | null;
}

export async function collectCourseLandingAttemptHistory<T extends CourseLandingAttemptRowInput>(
  handle: RestartableOwnClassKernel,
  actor: ActorContext,
  attemptRows: readonly T[],
  releaseFeedback: (row: T) => Promise<void>,
) {
  const attempts = [];
  const submittedEntries: Array<{ attemptNo: number; metrics: SubmittedCourseAttemptMetrics }> = [];
  for (const row of attemptRows) {
    if (row.submitted_at === null) {
      attempts.push({
        attemptId: runIdToUuid(row.run_id),
        attemptNo: row.attempt_no,
        status: 'draft' as const,
        score: null,
        startedAt: row.started_at,
        submittedAt: null,
      });
      continue;
    }
    await releaseFeedback(row);
    const metrics = await projectSubmittedCourseAttemptMetrics(handle, actor, row.run_id);
    attempts.push({
      attemptId: runIdToUuid(row.run_id),
      attemptNo: row.attempt_no,
      status: metrics.status,
      score: metrics.score,
      ...(metrics.resultCounts ? { resultCounts: metrics.resultCounts } : {}),
      startedAt: row.started_at,
      submittedAt: row.submitted_at,
    });
    submittedEntries.push({ attemptNo: row.attempt_no, metrics });
  }
  const chronologicalSubmitted = [...submittedEntries]
    .sort((a, b) => a.attemptNo - b.attemptNo)
    .map((entry) => entry.metrics);
  const summary =
    attemptRows.length === 0
      ? null
      : buildCourseAttemptSummary(
          attemptRows.length,
          attemptRows.some((row) => row.submitted_at === null),
          chronologicalSubmitted,
        );
  return { attempts, summary };
}
