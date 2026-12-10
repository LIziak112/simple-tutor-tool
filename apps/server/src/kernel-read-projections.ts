/** Teacher read models: Kernel-authorized views supply verdict truth; host rows supply workflow origin. */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { effectiveOrderingQuestion, isOrderingQuestion } from './ordering-review-policy.js';
import type { ActorContext, DeliveryFact, ProjectedNodeView, RunAnchor, RunId } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import { questionPublicSchema, type QuestionPublic, type TeacherAttemptSource } from '@tutor/contract';
import { frozenQuestionRevision, questionOriginsForRun, readLearningQuestionSources, type LearningQuestionOrigin } from './learning-question-origin.js';
import { publicStudentId, runIdToUuid } from './host-crypto-primitives.js';
import { readLegacyRunFocus, readQuestionLearning, readLearningFactsForRuns } from './host-question-learning.js';
import { resolveNamespaceStudentId } from './host-stagec-kv.js';
const originSchema = z.object({
  run_id: z.string(), student_id: z.string(),
  source_type: z.enum(['assignment', 'course', 'wrong']), assignment_id: z.string().nullable(), assignment_title: z.string().nullable(),
  assignment_course_id: z.string().nullable(),
  course_id: z.string().nullable(), course_name: z.string().nullable(), unit_id: z.string().nullable(), unit_title: z.string().nullable(),
  attempt_no: z.number().int().positive(), started_at: z.string(), submitted_at: z.string().nullable(), unit_count: z.number().int().nonnegative(),
});

export function readLearningRunOrigins(db: Database.Database, namespaceId: string, anchors: readonly RunAnchor[]) {
  const learnersByRun = new Map<string, string>(anchors.map(anchor => [anchor.runId, anchor.learnerId]));
  const rows = originSchema.array().parse(db.prepare(`SELECT h.*, a.title AS assignment_title, a.course_id AS assignment_course_id,
    c.title AS course_name, u.title AS unit_title,
    (SELECT COUNT(*) FROM host_assignment_units au WHERE au.namespace_id=h.namespace_id AND au.assignment_id=h.assignment_id) AS unit_count
    FROM host_learning_attempts h LEFT JOIN host_assignments a ON a.namespace_id=h.namespace_id AND a.id=h.assignment_id
    LEFT JOIN host_courses c ON c.namespace_id=h.namespace_id AND c.course_id=h.course_id
    LEFT JOIN host_library_units u ON u.namespace_id=h.namespace_id AND u.id=h.unit_id
    WHERE h.namespace_id=? AND h.run_id IN (SELECT value FROM json_each(?))`)
    .all(namespaceId, JSON.stringify([...learnersByRun.keys()])));
  return new Map(rows.filter(row => row.student_id === learnersByRun.get(row.run_id)).map(row => [row.run_id, row]));
}

const telemetryEventSchema = z.object({ nodeId: z.string().optional(), eventType: z.string(), clientAt: z.iso.datetime({ offset: true }), recordedAt: z.iso.datetime({ offset: true }) });
type TimedQuestion = { readonly nodeId: string; readonly required: boolean; readonly delivery: DeliveryFact | undefined };

function projectRunTiming(questions: readonly TimedQuestion[], telemetry: readonly unknown[], startedAt: string, submittedAt: string | null) {
  const start = Date.parse(startedAt); const end = submittedAt ? Date.parse(submittedAt) : Number.POSITIVE_INFINITY;
  const nodeIds = new Set(questions.map(q => q.nodeId));
  const events = telemetry.flatMap(raw => {
    const parsed = telemetryEventSchema.safeParse(raw); if (!parsed.success) return [];
    const event = parsed.data; const at = Date.parse(event.clientAt);
    return at >= start && at <= end && at <= Date.parse(event.recordedAt) && (!event.nodeId || nodeIds.has(event.nodeId)) ? [{ ...event, at }] : [];
  }).sort((a, b) => a.at - b.at);
  const activeMs = new Map<string, number>(); const offlineMs = new Map<string, number>(); const measured = new Set<string>();
  let focus: string | undefined; let visible = true; let offline = false; let previous: number | undefined;
  let pendingActive = 0; let pendingOffline = 0;
  const closeSpan = () => {
    if (focus) {
      activeMs.set(focus, (activeMs.get(focus) ?? 0) + pendingActive);
      offlineMs.set(focus, (offlineMs.get(focus) ?? 0) + pendingOffline);
      measured.add(focus);
    }
    pendingActive = 0; pendingOffline = 0;
  };
  for (const event of events) {
    if (focus && visible && previous !== undefined) {
      const elapsed = event.at - previous;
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
  let knownActiveSec = 0; let offlineSecTotal = 0;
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
  return { questionSeconds, knownActiveSec, offlineSecTotal,
    activeSec: required.length > 0 && required.every(q => questionSeconds.get(q.nodeId) !== null) ? knownActiveSec : null };
}
import { readAuthorizedReviewEvidence, releasedRunReviewer, reviewOfDelivery } from './learning-review-projection.js';

const studentSchema = z.object({ student_id: z.string(), display_name: z.string() });
const outcomeSchema = z.enum(['correct', 'incorrect', 'partial', 'incomplete', 'uncertain', 'unscorable']).optional();

export interface ProjectedQuestion {
  readonly nodeId: string;
  readonly question: QuestionPublic | null;
  readonly questionRevisionId: string | null;
  readonly questionKey: string;
  readonly questionOrigin: LearningQuestionOrigin | undefined;
  readonly activeSec: number | null;
  readonly hintsUsed: number;
  readonly learning: ReturnType<typeof readQuestionLearning>;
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
  readonly hostOrigin: { readonly courseId: string | null } | undefined;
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
  readonly time: ReturnType<typeof readLegacyRunFocus>;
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
}

type ProjectedWrongQuestion = {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly specId: string;
  readonly recordedAt: string;
  readonly attempt: ProjectedAttemptRow;
  readonly question: ProjectedQuestion;
}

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
    authorized.push({ anchor, bootstrap: result.value });
  }
  if (authorized.length === 0) {
    return { attempts: [], pendingMarks: [], wrongQuestions: [] };
  }
  const anchors = authorized.map(({ anchor }) => anchor);
  const runIds = anchors.map(anchor => anchor.runId);
  const origins = readLearningRunOrigins(db, actor.namespaceId, anchors);
  const questionSources = readLearningQuestionSources(db, actor.namespaceId,
    authorized.map(({ anchor, bootstrap }) => ({ runId: anchor.runId, spec: bootstrap.spec })), origins);
  const { runFocus, questionLearning } = readLearningFactsForRuns(db, actor.namespaceId, runIds);
  const { verdictsByRun, hintsByRun, unauthorizedRuns } = await readAuthorizedReviewEvidence(handle, actor, runIds);
  const releasedFallbackRunIds = authorized
    .filter(({ anchor, bootstrap }) => {
      if (!unauthorizedRuns.has(anchor.runId)) return false;
      const origin = origins.get(anchor.runId);
      const standaloneSubmitted =
        bootstrap.view.progress !== undefined &&
        bootstrap.view.progress.totalRequiredNodes > 0 &&
        bootstrap.view.progress.submittedNodes === bootstrap.view.progress.totalRequiredNodes;
      const settled = origin ? origin.submitted_at !== null : standaloneSubmitted;
      return settled && bootstrap.view.summary !== undefined;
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
  const attempts: ProjectedAttemptRow[] = [];
  const pendingMarks: ProjectedPendingMark[] = [];
  const wrongQuestions: ProjectedWrongQuestion[] = [];

  for (const { anchor, bootstrap } of authorized) {
    if (!engine.getRunAnchor(anchor.runId)) continue;
    const { spec, view, publicItems } = bootstrap;
    const verdicts = verdictsByRun.get(anchor.runId) ?? [];
    const origin = origins.get(anchor.runId);
    const source: TeacherAttemptSource = {
      sourceType: origin?.source_type ?? 'course', courseId: origin?.course_id ?? null, courseName: origin?.course_name ?? null,
      assignmentId: origin?.assignment_id ?? null, assignmentTitle: origin?.assignment_title ?? null,
      unitId: origin && origin.source_type !== 'course' ? null : origin?.unit_id ?? anchor.specId,
      unitTitle: origin && origin.source_type !== 'course' ? null : origin?.unit_title ?? anchor.specId,
      attemptNo: origin?.attempt_no ?? 1,
    };
    const questionOrigins = questionOriginsForRun(handle, questionSources, actor, anchor.runId, spec, publicItems, origin);
    const questions: ProjectedQuestion[] = spec.nodes.flatMap(node => {
      const projected = view.nodes?.[node.nodeId];
      if (!projected) return [];
      const ref = node.slots.find(slot => slot.itemRef)?.itemRef;
      const item = ref ? publicItems.find(i => i.itemId === ref.itemId && i.version === ref.version) : undefined;
      const question = item?.kind.startsWith('ownclass.question.')
        ? effectiveOrderingQuestion(questionPublicSchema.parse(item.publicPayload), anchor) : null;
      const deliveries = projected.attempts?.flatMap(a => a.deliveries) ?? [];
      // The effective verdict can select an earlier attempt (e.g. first-success); use its delivery when present.
      const winningTarget = projected.feedback?.unitVerdicts?.find(v => v.status === 'resolved')?.target;
      const delivery = winningTarget?.scope === 'slot' ? deliveries.find(d => d.factId === winningTarget.deliveryId) : deliveries.at(-1);
      const questionOrigin = questionOrigins.get(node.nodeId);
      return [{ nodeId: node.nodeId, question, questionRevisionId: item ? frozenQuestionRevision(anchor.runId, node.nodeId, item.itemId, item.version) : null,
        questionKey: questionOrigin?.questionKey ?? `${anchor.runId}:${node.nodeId}`, questionOrigin, activeSec: null, hintsUsed: 0,
        learning: questionLearning(anchor.runId, node.nodeId),
        view: projected, delivery, review: reviewOfDelivery(verdicts, delivery), outcome: outcomeSchema.parse(projected.feedback?.verdictFields?.outcome),
        required: node.completionRole === 'required' && projected.active }];
    });
    const deliveryTimes = questions.flatMap(q => q.view.attempts?.flatMap(a => a.deliveries.map(d => d.recordedAt)) ?? []);
    const lastDeliveryAt = deliveryTimes.sort().at(-1) ?? anchor.createdAt;
    // A standalone Kernel run has no host submit operation; preserve its completion boundary.
    const standaloneSubmitted = view.progress !== undefined && view.progress.totalRequiredNodes > 0 && view.progress.submittedNodes === view.progress.totalRequiredNodes;
    const submittedAt = origin ? origin.submitted_at : standaloneSubmitted ? lastDeliveryAt : null;
    const time = runFocus.get(anchor.runId);
    const timing = projectRunTiming(questions, telemetry.get(anchor.runId) ?? [], origin?.started_at ?? anchor.createdAt, submittedAt);
    const hintsByNode = new Map<string, number>();
    if (submittedAt !== null) {
      for (const hint of hintsByRun.get(anchor.runId) ?? []) {
        if (!hint.nodeId || hint.actorOpaqueId !== anchor.learnerOpaqueId || hint.recordedAt > submittedAt) continue;
        hintsByNode.set(hint.nodeId, (hintsByNode.get(hint.nodeId) ?? 0) + 1);
      }
    }
    for (const [index, question] of questions.entries()) {
      const activeSec = time ? question.learning.time?.activeSec ?? null : timing.questionSeconds.get(question.nodeId) ?? null;
      const hintsUsed = question.learning.legacyHintsUsed ?? Math.min(question.question?.hintCount ?? 0, hintsByNode.get(question.nodeId) ?? 0);
      questions[index] = { ...question, activeSec, hintsUsed };
    }
    const required = questions.filter(q => q.required);
    const hasGradeableDelivery = (q: ProjectedQuestion) => q.delivery?.entries.some(e => e.payload.kind !== 'explicit_blank') ?? false;
    const unresolved = required.filter(q => hasGradeableDelivery(q) && q.outcome === undefined);
    const usesFrozenReview = anchor.specId.startsWith('v2_frozen_')
      || required.some(q => isOrderingQuestion(q.question) && q.question.gradingPolicy !== undefined);
    const needsTeacher = unresolved.filter(q => q.question?.gradingPolicy !== 'reference_self');
    const needsSelfReview = unresolved.filter(q => q.question?.gradingPolicy === 'reference_self');
    const awaitsAuthority = required.some(q => hasGradeableDelivery(q) && q.question?.gradingPolicy === 'reference_self'
      && q.review.teacherMark === null && q.review.autoCorrect === null);
    const settled = submittedAt !== null;
    const summary = view.summary;
    const officialScore = settled && summary && unresolved.length === 0 && !awaitsAuthority && summary.denominator > 0
      ? Math.round(summary.numerator / summary.denominator * 100) : null;
    const autoJudged = settled ? required.filter(q => q.review.autoCorrect !== null) : [];
    const scoreAuto = autoJudged.length > 0 ? Math.round(autoJudged.filter(q => q.review.autoCorrect === true).length / autoJudged.length * 100) : null;
    const attempt: ProjectedAttemptRow = {
      id: anchor.runId, runId: anchor.runId, studentId: anchor.learnerId, studentName: names.get(anchor.learnerId) ?? anchor.learnerId,
      specId: anchor.specId, specVersion: anchor.specVersion, source,
      hostOrigin: origin && { courseId: origin.source_type === 'assignment' ? origin.assignment_course_id : origin.course_id },
      unitCount: source.sourceType === 'assignment' ? origin?.unit_count ?? 0 : 1,
      status: !settled ? 'draft' : unresolved.length > 0 || awaitsAuthority || summary === undefined ? 'submitted' : 'graded',
      totalQuestions: summary?.denominator ?? view.progress?.totalRequiredNodes ?? required.length,
      answeredCount: view.progress?.submittedNodes ?? 0,
      correctCount: settled ? (summary?.numerator ?? 0) + (anchor.specId.startsWith('v2_frozen_') ? summary?.breakdown.selfAuthoredPassed ?? 0 : 0) : 0,
      wrongCount: settled ? required.filter(q => q.outcome !== undefined && q.outcome !== 'correct').length : 0,
      pendingCount: settled ? needsTeacher.length : 0,
      selfReviewPendingCount: settled ? needsSelfReview.length : 0,
      scoreAuto,
      unansweredCount: settled ? (summary?.breakdown.unanswered ?? 0) + (summary?.breakdown.explicitBlank ?? 0) : 0,
      score: usesFrozenReview ? officialScore : settled && summary && summary.denominator > 0 ? Math.round(summary.numerator / summary.denominator * 100) : null,
      createdAt: origin?.started_at ?? anchor.createdAt, submittedAt, questions,
      time, activeSec: time ? time.activeSec : timing.activeSec,
      // Old focus totals carry no evidence about online/offline shares.
      knownActiveSec: time ? 0 : timing.knownActiveSec, offlineSecTotal: time ? 0 : timing.offlineSecTotal,
    };
    attempts.push(attempt);
    if (!submittedAt) continue;
    for (const q of required) {
      if (q.outcome !== undefined && q.outcome !== 'correct') {
        wrongQuestions.push({ runId: anchor.runId, nodeId: q.nodeId, specId: anchor.specId, recordedAt: submittedAt, attempt, question: q });
      }
    }
    for (const q of needsTeacher) {
      const delivery = q.delivery;
      if (!delivery) continue;
      for (const entry of delivery.entries) {
        const units = q.view.feedback?.unitVerdicts?.filter(v => v.target.scope === 'slot' && v.target.deliveryId === delivery.factId && v.target.slotId === entry.slotId);
        if (units?.length && units.every(v => v.status === 'resolved')) continue;
        const verdictTargetUnitId = verdicts.find(
          v => v.target.scope === 'slot' && v.target.deliveryId === delivery.factId && v.target.slotId === entry.slotId,
        )?.target.unitId;
        const targetUnitId = units?.[0]?.target.unitId ?? verdictTargetUnitId ?? `auto_${entry.slotId}`;
        pendingMarks.push({ id: `${delivery.factId}:${entry.slotId}`, runId: anchor.runId, nodeId: q.nodeId, deliveryId: delivery.factId,
          slotId: entry.slotId, targetUnitId, studentId: anchor.learnerId, studentName: attempt.studentName, submittedAt, attempt, question: q });
      }
    }
  }
  attempts.sort((a, b) => (b.submittedAt ?? b.createdAt).localeCompare(a.submittedAt ?? a.createdAt) || b.runId.localeCompare(a.runId));
  pendingMarks.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.id.localeCompare(b.id));
  return { attempts, pendingMarks, wrongQuestions };
}
