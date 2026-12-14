/**
 * Host Lesson & Course Unit Spec Capability Upgrade & Course Attempt Metrics
 *
 * Delegates preset definitions to `@ownclass/plugins` (`SpecPresetRegistry`),
 * upgrades legacy cached `compiled_specs` rows in-place under the canonical `specId`
 * by incrementing patch `specVersion` (never minting `_h2_` shadow `specId`s or mutating
 * `host_library_units.spec_version`), and delegates submitted attempt metrics to
 * `learning-attempt-projector.ts`.
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type {
  ActorContext,
  ProjectedView,
  RunId,
  SpecId,
  SpecVersion,
} from '@learning-kernel/core';
import {
  buildHostCourseUnitPreset,
  buildHostLessonPreset,
  HOST_COURSE_UNIT_BLIND_PRESET_ID,
  HOST_COURSE_UNIT_DEFERRED_PRESET_ID,
  HOST_COURSE_UNIT_INSTANT_PRESET_ID,
  HOST_LESSON_PRESET_ID,
  type RestartableOwnClassKernel,
} from '@ownclass/plugins';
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

export {
  buildHostCourseUnitPreset,
  buildHostLessonPreset,
  HOST_COURSE_UNIT_BLIND_PRESET_ID,
  HOST_COURSE_UNIT_DEFERRED_PRESET_ID,
  HOST_COURSE_UNIT_INSTANT_PRESET_ID,
  HOST_LESSON_PRESET_ID,
};

const SEMVER_TRIPLET_RE = /^(\d+)\.(\d+)\.(\d+)$/;

export function compareSemVerDesc(a: string, b: string): number {
  const ma = SEMVER_TRIPLET_RE.exec(a);
  const mb = SEMVER_TRIPLET_RE.exec(b);
  if (ma && mb) {
    for (let i = 1; i <= 3; i += 1) {
      const av = BigInt(ma[i]!);
      const bv = BigInt(mb[i]!);
      if (bv !== av) return bv > av ? 1 : -1;
    }
    return 0;
  }
  if (ma) return -1;
  if (mb) return 1;
  return b.localeCompare(a);
}

export function nextAvailablePatchSemVer(
  existingVersions: readonly string[],
  baseVersion: string,
): SpecVersion {
  const used = new Set(existingVersions);
  const baseMatch = SEMVER_TRIPLET_RE.exec(baseVersion);
  const major = baseMatch ? BigInt(baseMatch[1]!) : 1n;
  const minor = baseMatch ? BigInt(baseMatch[2]!) : 0n;
  let patch = baseMatch ? BigInt(baseMatch[3]!) + 1n : 1n;
  for (const v of existingVersions) {
    const m = SEMVER_TRIPLET_RE.exec(v);
    if (m && BigInt(m[1]!) === major && BigInt(m[2]!) === minor) {
      const candidate = BigInt(m[3]!) + 1n;
      if (candidate > patch) patch = candidate;
    }
  }
  while (used.has(`${major}.${minor}.${patch}`)) {
    patch += 1n;
  }
  return `${major}.${minor}.${patch}` as SpecVersion;
}

const storedHintCapableSpecSchema = z.object({
  resolvedMaxDisclosableAssetKeys: z.array(z.string()).optional(),
  defaultPolicies: z
    .object({
      reveal: z
        .object({
          allowWhen: z.string().optional(),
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
          onCorrectOrRevealed: z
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

const storedSpecVersionRowSchema = z.array(
  z.object({
    version: z.string(),
    spec_json: z.string(),
  }),
);

export function compiledSpecSupportsPreSubmitHints(rawSpec: unknown): boolean {
  const parsed = storedHintCapableSpecSchema.safeParse(rawSpec);
  if (!parsed.success) return false;
  const reveal = parsed.data.defaultPolicies?.reveal;
  const feedback = parsed.data.defaultPolicies?.feedback;
  return Boolean(
    reveal?.allowHintBeforeSubmit === true &&
      reveal.allowedScaffolds?.includes('hint') &&
      Array.isArray(feedback?.progressiveHintAssetKeys),
  );
}

export function compiledSpecSupportsLessonCapabilities(rawSpec: unknown): boolean {
  if (!compiledSpecSupportsPreSubmitHints(rawSpec)) return false;
  const parsed = storedHintCapableSpecSchema.safeParse(rawSpec);
  if (!parsed.success) return false;
  const reveal = parsed.data.defaultPolicies?.reveal;
  const maxKeys = parsed.data.resolvedMaxDisclosableAssetKeys ?? [];
  const wrongKeys = parsed.data.defaultPolicies?.feedback?.onWrongOrIncomplete?.assetKeys ?? [];
  const correctKeys = parsed.data.defaultPolicies?.feedback?.onCorrectOrRevealed?.assetKeys ?? [];
  return (
    reveal?.allowWhen === 'after_any_submit' &&
    maxKeys.includes('answer') &&
    maxKeys.includes('solution') &&
    wrongKeys.includes('answer') &&
    wrongKeys.includes('solution') &&
    correctKeys.includes('answer') &&
    correctKeys.includes('solution')
  );
}

function readStoredCourseSpecVersions(
  db: Database.Database,
  handle: RestartableOwnClassKernel,
  namespaceId: ActorContext['namespaceId'],
  specId: SpecId,
  baseVersion: string,
): readonly { readonly version: string; readonly rawSpec: unknown }[] {
  const rows = storedSpecVersionRowSchema.parse(
    db
      .prepare(
        'SELECT version, spec_json FROM compiled_specs WHERE namespace_id = ? AND spec_id = ?',
      )
      .all(namespaceId, specId),
  );
  if (rows.length > 0) {
    return [...rows]
      .sort((a, b) => compareSemVerDesc(a.version, b.version))
      .map((row) => {
        try {
          return { version: row.version, rawSpec: JSON.parse(row.spec_json) as unknown };
        } catch {
          return { version: row.version, rawSpec: null };
        }
      });
  }
  const inMemory = handle.app.kernel.engine.getCompiledSpec(
    namespaceId,
    specId,
    baseVersion as SpecVersion,
  );
  return inMemory ? [{ version: baseVersion, rawSpec: inMemory }] : [];
}

export async function ensureHintCapableCourseSpec(input: {
  readonly db: Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly namespaceId: ActorContext['namespaceId'];
  readonly specId: SpecId;
  readonly specVersion: string;
  readonly markdown: string;
  readonly isLesson: boolean;
  readonly perQuestion: boolean;
  readonly resolveAuthorActor: () => ActorContext;
}): Promise<{ readonly specId: SpecId; readonly specVersion: SpecVersion }> {
  const {
    db,
    handle,
    namespaceId,
    specId,
    specVersion,
    markdown,
    isLesson,
    perQuestion,
    resolveAuthorActor,
  } = input;

  const requiresCapabilities = isLesson || perQuestion;
  const check = isLesson
    ? compiledSpecSupportsLessonCapabilities
    : compiledSpecSupportsPreSubmitHints;
  const stored = readStoredCourseSpecVersions(db, handle, namespaceId, specId, specVersion);

  let targetVersion = specVersion as SpecVersion;
  if (stored.length > 0) {
    if (!requiresCapabilities) {
      const exact = stored.find((entry) => entry.version === specVersion) ?? stored[0]!;
      return { specId, specVersion: exact.version as SpecVersion };
    }
    const capable = stored.find((entry) => check(entry.rawSpec));
    if (capable) {
      return { specId, specVersion: capable.version as SpecVersion };
    }
    targetVersion = nextAvailablePatchSemVer(
      stored.map((entry) => entry.version),
      specVersion,
    );
  }

  const presetId = isLesson
    ? HOST_LESSON_PRESET_ID
    : perQuestion
      ? HOST_COURSE_UNIT_INSTANT_PRESET_ID
      : HOST_COURSE_UNIT_BLIND_PRESET_ID;

  const published = await handle.app.compileAndPublish(resolveAuthorActor(), {
    documentKind: 'ownclass.md-dsl',
    specId,
    specVersion: targetVersion,
    presetId,
    source: markdown,
  });
  if (!published.ok) throw new Error(published.error.message);
  return { specId, specVersion: targetVersion };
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
