/** Teacher read models: Kernel-authorized views supply verdict truth; host rows supply workflow origin. */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { ActorContext, DeliveryFact, ProjectedNodeView, RunAnchor, RunId } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  aggregateSealedTime,
  questionPublicSchema,
  type AttemptTime,
  type GradeableDeliveryPayloadLike,
  type QuestionPublic,
  type ResponseTime,
  type TeacherAttemptSource,
} from '@tutor/contract';
import { ensureAssignmentSchema } from './assignment-schema.js';
import { publicStudentId, runIdToUuid } from './host-crypto-primitives.js';
import { readQuestionLearning, readLearningFactsForRuns } from './host-question-learning.js';
import { resolveNamespaceStudentId } from './host-stagec-kv.js';
import {
  isGradeableDelivery,
  isGradeableDeliveryPayload,
  projectLearningAttempt,
  selectEffectiveNodeDelivery,
} from './learning-attempt-projector.js';
import { frozenQuestionRevision, questionOriginsForRun, readLearningQuestionSources, type LearningQuestionOrigin } from './learning-question-origin.js';
import { isClassTeacherActor, isRunSummaryOnlyBlindNode, readAuthorizedReviewEvidence, releasedRunReviewer, reviewOfDelivery, sanitizeProjectedViewForActor } from './learning-review-projection.js';
import { effectiveOrderingQuestion } from './ordering-review-policy.js';

const originSchema = z.object({
  run_id: z.string(),
  student_id: z.string(),
  source_type: z.enum(['assignment', 'course', 'wrong']),
  assignment_id: z.string().nullable(),
  assignment_title: z.string().nullable(),
  assignment_course_id: z.string().nullable(),
  course_id: z.string().nullable(),
  course_name: z.string().nullable(),
  unit_id: z.string().nullable(),
  unit_title: z.string().nullable(),
  lecture_id: z.string().nullable(),
  attempt_no: z.number().int().positive(),
  started_at: z.string(),
  submitted_at: z.string().nullable(),
  unit_count: z.number().int().nonnegative(),
});

export function readLearningRunOrigins(db: Database.Database, namespaceId: string, anchors: readonly RunAnchor[]) {
  ensureAssignmentSchema(db);
  const learnersByRun = new Map<string, string>(anchors.map(anchor => [anchor.runId, anchor.learnerId]));
  const rows = originSchema.array().parse(db.prepare(`SELECT h.*, a.title AS assignment_title, a.course_id AS assignment_course_id,
    c.title AS course_name, u.title AS unit_title, lcs.lecture_id AS lecture_id,
    (SELECT COUNT(*) FROM host_assignment_units au WHERE au.namespace_id=h.namespace_id AND au.assignment_id=h.assignment_id) AS unit_count
    FROM host_learning_attempts h
    LEFT JOIN host_assignments a ON a.namespace_id=h.namespace_id AND a.id=h.assignment_id
    LEFT JOIN host_courses c ON c.namespace_id=h.namespace_id AND c.course_id=h.course_id
    LEFT JOIN host_library_units u ON u.namespace_id=h.namespace_id AND u.id=h.unit_id
    LEFT JOIN host_course_attempt_sources lcs ON lcs.namespace_id=h.namespace_id AND lcs.run_id=h.run_id
    WHERE h.namespace_id=? AND h.run_id IN (SELECT value FROM json_each(?))`)
    .all(namespaceId, JSON.stringify([...learnersByRun.keys()])));
  return new Map(rows.filter(row => row.student_id === learnersByRun.get(row.run_id)).map(row => [row.run_id, row]));
}

function isOrphanHostDomainRun(
  anchor: RunAnchor,
  knownHostSpecIds: ReadonlySet<string>,
): boolean {
  const containerType = anchor.hostAnchor?.containerType;
  if (containerType === 'assignment' || containerType === 'course' || containerType === 'wrong') {
    return true;
  }
  const { specId } = anchor;
  return (
    specId.startsWith('assignment_') ||
    specId.startsWith('course_') ||
    specId.startsWith('wrong_') ||
    specId.startsWith('v2_frozen_') ||
    specId.startsWith('unit_') ||
    knownHostSpecIds.has(specId)
  );
}

function loadKnownHostSpecIds(db: Database.Database, namespaceId: string): Set<string> {
  ensureAssignmentSchema(db);
  const ids = new Set<string>();
  for (const raw of db.prepare('SELECT spec_id FROM host_assignment_specs WHERE namespace_id = ?').pluck().all(namespaceId)) {
    if (typeof raw === 'string') ids.add(raw);
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_library_units'").get()) {
    for (const raw of db.prepare('SELECT spec_id FROM host_library_units WHERE namespace_id = ?').pluck().all(namespaceId)) {
      if (typeof raw === 'string') ids.add(raw);
    }
  }
  return ids;
}

const MAX_TELEMETRY_STEP_MS = 30 * 60 * 1000;
export const POST_SUBMIT_TELEMETRY_GRACE_MS = 60_000;

const telemetryEventSchema = z.object({
  nodeId: z.string().optional(),
  eventType: z.string(),
  clientAt: z.iso.datetime({ offset: true }),
  recordedAt: z.iso.datetime({ offset: true }),
});

export interface TimedQuestionDeliveryLike {
  readonly factId: string;
  readonly clientElapsedMs?: number | undefined;
  readonly entries: readonly {
    readonly slotId: string;
    readonly payload: GradeableDeliveryPayloadLike;
  }[];
}

export interface TimedQuestion {
  readonly nodeId: string;
  readonly required: boolean;
  readonly delivery: TimedQuestionDeliveryLike | undefined;
}

export function projectRunTiming(
  questions: readonly TimedQuestion[],
  telemetry: readonly unknown[],
  startedAt: string,
  submittedAt: string | null,
) {
  const start = Date.parse(startedAt);
  const end = submittedAt ? Date.parse(submittedAt) : Number.POSITIVE_INFINITY;
  const recordedUpper = Number.isFinite(end) ? end + POST_SUBMIT_TELEMETRY_GRACE_MS : Number.POSITIVE_INFINITY;
  const nodeIds = new Set(questions.map(q => q.nodeId));
  const candidateEvents = telemetry.flatMap((raw, order) => {
    const parsed = telemetryEventSchema.safeParse(raw);
    if (!parsed.success) return [];
    const event = parsed.data;
    if (event.nodeId && !nodeIds.has(event.nodeId)) return [];
    const clientAtMs = Date.parse(event.clientAt);
    const recordedAtMs = Date.parse(event.recordedAt);
    if (!Number.isFinite(clientAtMs) || !Number.isFinite(recordedAtMs)) return [];
    if (recordedAtMs < start || recordedAtMs > recordedUpper) return [];
    return [{ ...event, clientAtMs, recordedAtMs, order }];
  });

  let runOffsetMs = 0;
  if (candidateEvents.length > 0) {
    let minSkew = Number.POSITIVE_INFINITY;
    let minClient = Number.POSITIVE_INFINITY;
    for (const ev of candidateEvents) {
      const skew = ev.recordedAtMs - ev.clientAtMs;
      if (skew < minSkew) minSkew = skew;
      if (ev.clientAtMs < minClient) minClient = ev.clientAtMs;
    }
    if (minSkew < 0) {
      runOffsetMs = minSkew;
    } else if (minClient < start) {
      runOffsetMs = Math.min(start - minClient, minSkew);
    }
  }

  const events = candidateEvents
    .map(ev => {
      const upper = Math.min(end, ev.recordedAtMs);
      const at = Math.min(upper, Math.max(start, ev.clientAtMs + runOffsetMs));
      return { ...ev, at };
    })
    .sort((a, b) => a.at - b.at || a.order - b.order);

  const activeMs = new Map<string, number>();
  const offlineMs = new Map<string, number>();
  const measured = new Set<string>();
  let focus: string | undefined;
  let visible = true;
  let offline = false;
  let previous: number | undefined;
  let pendingActive = 0;
  let pendingOffline = 0;
  const closeSpan = () => {
    if (focus) {
      activeMs.set(focus, (activeMs.get(focus) ?? 0) + pendingActive);
      offlineMs.set(focus, (offlineMs.get(focus) ?? 0) + pendingOffline);
      measured.add(focus);
    }
    pendingActive = 0;
    pendingOffline = 0;
  };
  for (const event of events) {
    if (focus && visible && previous !== undefined) {
      const elapsed = Math.min(MAX_TELEMETRY_STEP_MS, Math.max(0, event.at - previous));
      pendingActive += elapsed;
      if (offline) pendingOffline += elapsed;
    }
    switch (event.eventType) {
      case 'question_focus':
        if (event.nodeId && focus !== event.nodeId) { closeSpan(); focus = event.nodeId; }
        break;
      case 'question_blur':
        if (focus && (!event.nodeId || event.nodeId === focus)) { closeSpan(); focus = undefined; }
        break;
      case 'page_hidden': if (visible) closeSpan(); visible = false; break;
      case 'page_visible': visible = true; break;
      case 'submit': closeSpan(); focus = undefined; break;
      case 'net_offline': offline = true; break;
      case 'net_online': offline = false; break;
    }
    previous = event.at;
  }
  const questionSeconds = new Map<string, number | null>();
  let knownActiveSec = 0;
  let offlineSecTotal = 0;
  for (const question of questions) {
    const ms = question.delivery?.clientElapsedMs;
    const elapsed = ms !== undefined && Number.isFinite(ms) && ms >= 0 && ms <= Number.MAX_SAFE_INTEGER ? Math.round(ms / 1000) : null;
    const focused = measured.has(question.nodeId) ? Math.round((activeMs.get(question.nodeId) ?? 0) / 1000) : null;
    const seconds = focused ?? elapsed;
    questionSeconds.set(question.nodeId, seconds);
    if (question.required) {
      knownActiveSec += seconds ?? 0;
      if (focused !== null) offlineSecTotal += Math.min(focused, (offlineMs.get(question.nodeId) ?? 0) / 1000);
    }
  }
  const required = questions.filter(q => q.required);
  return {
    questionSeconds,
    measuredNodeIds: measured as ReadonlySet<string>,
    knownActiveSec,
    offlineSecTotal,
    activeSec: required.length > 0 && required.every(q => questionSeconds.get(q.nodeId) !== null) ? knownActiveSec : null,
  };
}

export type RunTimingProjection = ReturnType<typeof projectRunTiming>;

export function projectResponseTime(input: {
  readonly legacyQuestionTime: ResponseTime | undefined;
  readonly hasLegacyRunFocus: boolean;
  readonly settled: boolean;
  readonly timing: RunTimingProjection;
  readonly nodeId: string;
  readonly delivery: TimedQuestionDeliveryLike | undefined;
}): ResponseTime | undefined {
  if (input.hasLegacyRunFocus || input.legacyQuestionTime !== undefined) {
    return input.legacyQuestionTime;
  }
  if (!input.settled) return undefined;
  const activeSec = input.timing.questionSeconds.get(input.nodeId) ?? null;
  if (activeSec === null) {
    return {
      metric: 'question_activity_sealed',
      version: 1,
      value: {
        state: 'unknown',
        reason: 'no_client_evidence',
        activeSec: null,
        observedSec: null,
      },
    };
  }
  return {
    metric: 'question_activity_sealed',
    version: 1,
    value: {
      state: 'available',
      activeSec,
      observedSec: activeSec,
      actions: isGradeableDeliveryContractCompat(input.delivery) ? 1 : 0,
      viewed: input.timing.measuredNodeIds.has(input.nodeId) || activeSec > 0,
    },
  };
}

function isGradeableDeliveryContractCompat(delivery: TimedQuestionDeliveryLike | undefined): boolean {
  return (
    delivery !== undefined &&
    delivery.entries.length > 0 &&
    delivery.entries.some(entry => isGradeableDeliveryPayloadCompat(entry.payload))
  );
}

function isGradeableDeliveryPayloadCompat(payload: GradeableDeliveryPayloadLike | undefined): boolean {
  if (!payload || payload.kind === 'explicit_blank') return false;
  if (payload.kind === 'reuse_delivery') {
    return payload.frozenPayload !== undefined && isGradeableDeliveryPayloadCompat(payload.frozenPayload);
  }
  if (payload.kind === 'artifact_ref') return true;
  if (payload.value === null || payload.value === undefined) return false;
  return typeof payload.value !== 'string' || payload.value.trim().length > 0;
}

export function projectAttemptTime(input: {
  readonly legacyFocus: AttemptTime | undefined;
  readonly settled: boolean;
  readonly timing: RunTimingProjection;
  readonly questions: readonly TimedQuestion[];
}): AttemptTime | undefined {
  if (input.legacyFocus !== undefined) {
    return input.legacyFocus;
  }
  if (!input.settled) return undefined;
  const required = input.questions.filter(q => q.required);
  if (required.length === 0) return undefined;
  const rows = required.map(q => {
    const activeSec = input.timing.questionSeconds.get(q.nodeId) ?? null;
    if (activeSec === null) {
      return {
        state: 'unknown' as const,
        reason: 'no_client_evidence' as const,
        activeSec: null,
        observedSec: null,
      };
    }
    return {
      state: 'available' as const,
      activeSec,
      observedSec: activeSec,
      actions: isGradeableDeliveryContractCompat(q.delivery) ? 1 : 0,
      viewed: input.timing.measuredNodeIds.has(q.nodeId) || activeSec > 0,
    };
  });
  return aggregateSealedTime(rows);
}

const studentSchema = z.object({ student_id: z.string(), display_name: z.string() });
const outcomeSchema = z.enum(['correct', 'incorrect', 'partial', 'incomplete', 'uncertain', 'unscorable']).optional();

export type ProjectedQuestionLearning = Omit<ReturnType<typeof readQuestionLearning>, 'time'> & {
  readonly time: ResponseTime | undefined;
};

export interface ProjectedQuestion {
  readonly nodeId: string;
  readonly question: QuestionPublic | null;
  readonly questionRevisionId: string | null;
  readonly questionKey: string;
  readonly questionOrigin: LearningQuestionOrigin | undefined;
  readonly activeSec: number | null;
  readonly hintsUsed: number;
  readonly learning: ProjectedQuestionLearning;
  readonly view: ProjectedNodeView;
  readonly delivery: DeliveryFact | undefined;
  readonly review: ReturnType<typeof reviewOfDelivery>;
  readonly outcome: z.infer<typeof outcomeSchema>;
  readonly required: boolean;
}

export interface ProjectedAttemptRow {
  readonly id: RunId;
  readonly runId: RunId;
  readonly studentId: string;
  readonly studentName: string;
  readonly specId: string;
  readonly specVersion: string;
  readonly source: TeacherAttemptSource;
  readonly hostOrigin: { readonly courseId: string | null; readonly lectureId: string | null } | undefined;
  readonly unitCount: number;
  readonly status: 'draft' | 'submitted' | 'graded';
  readonly totalQuestions: number;
  readonly answeredCount: number;
  readonly correctCount: number;
  readonly wrongCount: number;
  readonly pendingCount: number;
  readonly selfReviewPendingCount: number;
  readonly scoreAuto: number | null;
  readonly unansweredCount: number;
  readonly score: number | null;
  readonly createdAt: string;
  readonly submittedAt: string | null;
  readonly activeSec: number | null;
  readonly time: AttemptTime | undefined;
  readonly knownActiveSec: number;
  readonly offlineSecTotal: number;
  readonly questions: readonly ProjectedQuestion[];
}

type ProjectedPendingMark = {
  readonly id: string;
  readonly runId: RunId;
  readonly nodeId: string;
  readonly deliveryId: string;
  readonly slotId: string;
  readonly targetUnitId: string;
  readonly studentId: string;
  readonly studentName: string;
  readonly submittedAt: string;
  readonly attempt: ProjectedAttemptRow;
  readonly question: ProjectedQuestion;
};

type ProjectedWrongQuestion = {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly specId: string;
  readonly recordedAt: string;
  readonly attempt: ProjectedAttemptRow;
  readonly question: ProjectedQuestion;
};

export interface ProjectNamespaceRunsFilter {
  readonly studentId?: string | undefined;
  readonly runIds?: ReadonlySet<string> | undefined;
}

export async function projectNamespaceRuns(
  handle: RestartableOwnClassKernel,
  db: Database.Database,
  actor: ActorContext,
  filterOrLearnerId?: string | ProjectNamespaceRunsFilter,
): Promise<{
  readonly attempts: readonly ProjectedAttemptRow[];
  readonly pendingMarks: readonly ProjectedPendingMark[];
  readonly wrongQuestions: readonly ProjectedWrongQuestion[];
}> {
  const filter: ProjectNamespaceRunsFilter =
    typeof filterOrLearnerId === 'string'
      ? { studentId: filterOrLearnerId }
      : (filterOrLearnerId ?? {});
  if (filter.runIds !== undefined && filter.runIds.size === 0) {
    return { attempts: [], pendingMarks: [], wrongQuestions: [] };
  }
  const resolvedLearnerId =
    filter.studentId === undefined
      ? undefined
      : (resolveNamespaceStudentId(db, actor.namespaceId, filter.studentId) ?? undefined);
  const engine = handle.app.kernel.engine;
  const authorized = [];
  for (const anchor of [...engine.readRunAnchors(actor.namespaceId, resolvedLearnerId)]) {
    if (
      filter.studentId !== undefined &&
      resolvedLearnerId === undefined &&
      anchor.learnerId !== filter.studentId &&
      publicStudentId(anchor.learnerId) !== filter.studentId
    ) {
      continue;
    }
    if (
      filter.runIds !== undefined &&
      !filter.runIds.has(anchor.runId) &&
      !filter.runIds.has(runIdToUuid(anchor.runId))
    ) {
      continue;
    }
    const result = await engine.getAuthorizedRunBootstrap(actor, anchor.runId);
    if (!result.ok) {
      if (result.error.code === 'UNAUTHORIZED' || !engine.getRunAnchor(anchor.runId)) continue;
      throw new Error(result.error.message);
    }
    const sanitizedView = await sanitizeProjectedViewForActor(handle, actor, anchor.runId, result.value.view, result.value.spec);
    authorized.push({ anchor, bootstrap: { ...result.value, view: sanitizedView } });
  }
  if (authorized.length === 0) {
    return { attempts: [], pendingMarks: [], wrongQuestions: [] };
  }
  const rawAnchors = authorized.map(({ anchor }) => anchor);
  const origins = readLearningRunOrigins(db, actor.namespaceId, rawAnchors);
  const knownHostSpecs = loadKnownHostSpecIds(db, actor.namespaceId);
  const filteredAuthorized = authorized.filter(
    ({ anchor }) => origins.has(anchor.runId) || !isOrphanHostDomainRun(anchor, knownHostSpecs),
  );
  if (filteredAuthorized.length === 0) {
    return { attempts: [], pendingMarks: [], wrongQuestions: [] };
  }
  const anchors = filteredAuthorized.map(({ anchor }) => anchor);
  const runIds = anchors.map(anchor => anchor.runId);
  const questionSources = readLearningQuestionSources(
    db,
    actor.namespaceId,
    filteredAuthorized.map(({ anchor, bootstrap }) => ({ runId: anchor.runId, spec: bootstrap.spec })),
    origins,
  );
  const { runFocus, questionLearning } = readLearningFactsForRuns(db, actor.namespaceId, runIds);
  const { verdictsByRun, hintsByRun, unauthorizedRuns } = await readAuthorizedReviewEvidence(handle, actor, runIds);
  const releasedFallbackRunIds = filteredAuthorized
    .filter(({ anchor, bootstrap }) => {
      if (!unauthorizedRuns.has(anchor.runId)) return false;
      const origin = origins.get(anchor.runId);
      if (origin === undefined || origin.submitted_at === null || bootstrap.view.summary === undefined) return false;
      return isClassTeacherActor(actor) || bootstrap.spec.nodes.some(node => !isRunSummaryOnlyBlindNode(anchor, node, bootstrap.spec.defaultPolicies));
    })
    .map(({ anchor }) => anchor.runId);
  if (releasedFallbackRunIds.length > 0) {
    const fallback = await readAuthorizedReviewEvidence(handle, releasedRunReviewer(actor), releasedFallbackRunIds);
    for (const [runId, facts] of fallback.verdictsByRun) verdictsByRun.set(runId, facts);
    for (const [runId, facts] of fallback.hintsByRun) {
      if (!hintsByRun.has(runId)) hintsByRun.set(runId, facts);
    }
  }
  const telemetry = engine.readRunTelemetry(actor.namespaceId, new Set(runIds));
  const students = studentSchema.array().parse(db.prepare(`SELECT student_id, display_name FROM host_students
    WHERE namespace_id=? AND student_id IN (SELECT value FROM json_each(?))`)
    .all(actor.namespaceId, JSON.stringify([...new Set(anchors.map(anchor => anchor.learnerId))])));
  const names = new Map(students.map(s => [s.student_id, s.display_name]));
  const perspective = isClassTeacherActor(actor) ? 'teacher' : 'student';
  const attempts: ProjectedAttemptRow[] = [];
  const pendingMarks: ProjectedPendingMark[] = [];
  const wrongQuestions: ProjectedWrongQuestion[] = [];

  for (const { anchor, bootstrap } of filteredAuthorized) {
    if (!engine.getRunAnchor(anchor.runId)) continue;
    const { spec, view, publicItems } = bootstrap;
    const rawVerdicts = verdictsByRun.get(anchor.runId) ?? [];
    const verdicts = isClassTeacherActor(actor)
      ? rawVerdicts
      : (() => {
          const blindDeliveryIds = new Set(
            spec.nodes
              .filter(node => isRunSummaryOnlyBlindNode(anchor, node, spec.defaultPolicies))
              .flatMap(node => view.nodes?.[node.nodeId]?.attempts?.flatMap(a => a.deliveries.map(d => d.factId)) ?? []),
          );
          return blindDeliveryIds.size === 0
            ? rawVerdicts
            : rawVerdicts.filter(v => v.target.scope !== 'slot' || !blindDeliveryIds.has(v.target.deliveryId));
        })();
    const origin = origins.get(anchor.runId);
    const source: TeacherAttemptSource = origin
      ? {
          sourceType: origin.source_type,
          courseId: origin.course_id,
          courseName: origin.course_name,
          assignmentId: origin.assignment_id,
          assignmentTitle: origin.assignment_title,
          unitId: origin.source_type !== 'course' ? null : (origin.unit_id ?? anchor.specId),
          unitTitle: origin.source_type !== 'course' ? null : (origin.unit_title ?? anchor.specId),
          attemptNo: origin.attempt_no,
        }
      : {
          sourceType: 'course',
          courseId: null,
          courseName: null,
          assignmentId: null,
          assignmentTitle: null,
          unitId: null,
          unitTitle: null,
          attemptNo: 1,
        };
    const questionOrigins = questionOriginsForRun(handle, questionSources, actor, anchor.runId, spec, publicItems, origin);
    const preparsedQuestions = new Map<string, QuestionPublic | null>();
    const questions: ProjectedQuestion[] = spec.nodes.flatMap(node => {
      const projected = view.nodes?.[node.nodeId];
      if (!projected) return [];
      const ref = node.slots.find(slot => slot.itemRef)?.itemRef;
      const item = ref ? publicItems.find(i => i.itemId === ref.itemId && i.version === ref.version) : undefined;
      const question = item?.kind.startsWith('ownclass.question.')
        ? effectiveOrderingQuestion(questionPublicSchema.parse(item.publicPayload), anchor)
        : null;
      preparsedQuestions.set(node.nodeId, question);
      const delivery = selectEffectiveNodeDelivery(projected);
      const questionOrigin = questionOrigins.get(node.nodeId);
      return [{
        nodeId: node.nodeId,
        question,
        questionRevisionId: item ? frozenQuestionRevision(anchor.runId, node.nodeId, item.itemId, item.version) : null,
        questionKey: questionOrigin?.questionKey ?? `${anchor.runId}:${node.nodeId}`,
        questionOrigin,
        activeSec: null,
        hintsUsed: 0,
        learning: questionLearning(anchor.runId, node.nodeId),
        view: projected,
        delivery,
        review: reviewOfDelivery(verdicts, delivery),
        outcome: outcomeSchema.parse(projected.feedback?.verdictFields?.['outcome']),
        required: (node.completionRole === 'required' || node.completionRole === 'conditional_required') && projected.active,
      }];
    });
    const deliveryTimes = questions.flatMap(q => q.view.attempts?.flatMap(a => a.deliveries.map(d => d.recordedAt)) ?? []);
    const lastDeliveryAt = deliveryTimes.sort().at(-1) ?? anchor.createdAt;
    const standaloneSubmitted =
      view.progress !== undefined &&
      view.progress.totalRequiredNodes > 0 &&
      view.progress.submittedNodes === view.progress.totalRequiredNodes;
    const submittedAt = origin ? origin.submitted_at : standaloneSubmitted ? lastDeliveryAt : null;
    const settled = submittedAt !== null;
    const legacyFocus = runFocus.get(anchor.runId);
    const timing = projectRunTiming(questions, telemetry.get(anchor.runId) ?? [], origin?.started_at ?? anchor.createdAt, submittedAt);
    const time = projectAttemptTime({
      legacyFocus,
      settled,
      timing,
      questions,
    });
    const hintsByNode = new Map<string, number>();
    if (submittedAt !== null) {
      for (const hint of hintsByRun.get(anchor.runId) ?? []) {
        if (!hint.nodeId || hint.actorOpaqueId !== anchor.learnerOpaqueId || hint.recordedAt > submittedAt) continue;
        hintsByNode.set(hint.nodeId, (hintsByNode.get(hint.nodeId) ?? 0) + 1);
      }
    }
    for (const [index, question] of questions.entries()) {
      const legacyQuestionSec =
        question.learning.time?.metric === 'legacy_focus'
          ? question.learning.time.activeSec
          : null;
      const activeSec = legacyFocus !== undefined
        ? legacyQuestionSec
        : timing.questionSeconds.get(question.nodeId) ?? null;
      const responseTime = projectResponseTime({
        legacyQuestionTime: question.learning.time,
        hasLegacyRunFocus: legacyFocus !== undefined,
        settled,
        timing,
        nodeId: question.nodeId,
        delivery: question.delivery,
      });
      const hintsUsed = question.learning.legacyHintsUsed ?? Math.min(question.question?.hintCount ?? 0, hintsByNode.get(question.nodeId) ?? 0);
      questions[index] = {
        ...question,
        activeSec,
        hintsUsed,
        learning: { ...question.learning, time: responseTime },
      };
    }
    const rollup = projectLearningAttempt({
      spec,
      publicItems,
      view,
      anchor,
      settled,
      perspective,
      verdicts,
      preparsedQuestions,
    });
    const attempt: ProjectedAttemptRow = {
      id: anchor.runId,
      runId: anchor.runId,
      studentId: anchor.learnerId,
      studentName: names.get(anchor.learnerId) ?? anchor.learnerId,
      specId: anchor.specId,
      specVersion: anchor.specVersion,
      source,
      hostOrigin: origin && {
        courseId: origin.source_type === 'assignment' ? origin.assignment_course_id : origin.course_id,
        lectureId: origin.lecture_id,
      },
      unitCount: source.sourceType === 'assignment' ? origin?.unit_count ?? 0 : (origin ? 1 : 0),
      status: rollup.status,
      totalQuestions: rollup.totalQuestions,
      answeredCount: rollup.submittedNodeCount,
      correctCount: rollup.correctCount,
      wrongCount: rollup.wrongCount,
      pendingCount: rollup.pendingCount,
      selfReviewPendingCount: rollup.selfReviewPendingCount,
      scoreAuto: rollup.scoreAuto,
      unansweredCount: settled ? rollup.unansweredCount : 0,
      score: rollup.score,
      createdAt: origin?.started_at ?? anchor.createdAt,
      submittedAt,
      questions,
      time,
      activeSec: legacyFocus !== undefined ? legacyFocus.activeSec : timing.activeSec,
      knownActiveSec: legacyFocus !== undefined ? 0 : timing.knownActiveSec,
      offlineSecTotal: legacyFocus !== undefined ? 0 : timing.offlineSecTotal,
    };
    attempts.push(attempt);
    if (!origin || !submittedAt) continue;
    const questionByNodeId = new Map(questions.map(q => [q.nodeId, q]));
    for (const q of questions) {
      if (q.required && isGradeableDelivery(q.delivery) && q.outcome !== undefined && q.outcome !== 'correct') {
        wrongQuestions.push({ runId: anchor.runId, nodeId: q.nodeId, specId: anchor.specId, recordedAt: submittedAt, attempt, question: q });
      }
    }
    for (const pendingNode of rollup.needsTeacherNodes) {
      const q = questionByNodeId.get(pendingNode.nodeId);
      const delivery = q?.delivery;
      if (!q || !delivery) continue;
      for (const entry of delivery.entries) {
        if (!isGradeableDeliveryPayload(entry.payload)) continue;
        const units = q.view.feedback?.unitVerdicts?.filter(
          v => v.target.scope === 'slot' && v.target.deliveryId === delivery.factId && v.target.slotId === entry.slotId,
        );
        if (units?.length && units.every(v => v.status === 'resolved')) continue;
        const verdictTargetUnitId = verdicts.find(
          v => v.target.scope === 'slot' && v.target.deliveryId === delivery.factId && v.target.slotId === entry.slotId,
        )?.target.unitId;
        const targetUnitId = units?.[0]?.target.unitId ?? verdictTargetUnitId ?? `auto_${entry.slotId}`;
        pendingMarks.push({
          id: `${delivery.factId}:${entry.slotId}`,
          runId: anchor.runId,
          nodeId: q.nodeId,
          deliveryId: delivery.factId,
          slotId: entry.slotId,
          targetUnitId,
          studentId: anchor.learnerId,
          studentName: attempt.studentName,
          submittedAt,
          attempt,
          question: q,
        });
      }
    }
  }
  attempts.sort((a, b) => (b.submittedAt ?? b.createdAt).localeCompare(a.submittedAt ?? a.createdAt) || b.runId.localeCompare(a.runId));
  pendingMarks.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.id.localeCompare(b.id));
  return { attempts, pendingMarks, wrongQuestions };
}
