/** Teacher read models: Kernel-authorized views supply verdict truth; host rows supply workflow origin. */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { effectiveOrderingQuestion } from './ordering-review-policy.js';
import type { ActorContext, DeliveryFact, ProjectedNodeView, RunId } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import { questionPublicSchema, type QuestionPublic, type TeacherAttemptSource } from '@tutor/contract';
import { frozenQuestionRevision, questionOriginsForRun, type LearningQuestionOrigin } from './learning-question-origin.js';
import { readLegacyRunFocus, readQuestionLearning } from './host-question-learning.js';
import { projectRunTiming } from './learning-time-projection.js';
import { readAuthorizedReviewEvidence, reviewOfDelivery } from './learning-review-projection.js';

const studentSchema = z.object({ student_id: z.string(), display_name: z.string() });
const originSchema = z.object({
  source_type: z.enum(['assignment', 'course', 'wrong']), assignment_id: z.string().nullable(), assignment_title: z.string().nullable(),
  assignment_course_id: z.string().nullable(),
  course_id: z.string().nullable(), course_name: z.string().nullable(), unit_id: z.string().nullable(), unit_title: z.string().nullable(),
  attempt_no: z.number().int().positive(), started_at: z.string(), submitted_at: z.string().nullable(), unit_count: z.number().int().nonnegative(),
});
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

export interface ProjectedPendingMark {
  readonly id: string;
  readonly runId: RunId;
  readonly nodeId: string;
  readonly deliveryId: string;
  readonly slotId: string;
  readonly studentId: string;
  readonly studentName: string;
  readonly submittedAt: string;
  readonly attempt: ProjectedAttemptRow;
  readonly question: ProjectedQuestion;
}

export interface ProjectedWrongQuestion {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly specId: string;
  readonly recordedAt: string;
  readonly attempt: ProjectedAttemptRow;
  readonly question: ProjectedQuestion;
}

export async function projectNamespaceRuns(
  handle: RestartableOwnClassKernel,
  db: Database.Database,
  actor: ActorContext,
  filterLearnerId?: string,
): Promise<{
  readonly attempts: readonly ProjectedAttemptRow[];
  readonly pendingMarks: readonly ProjectedPendingMark[];
  readonly wrongQuestions: readonly ProjectedWrongQuestion[];
}> {
  // Snapshot anchors enumerate candidates; telemetry is used only AFTER that run's authorization below.
  // Never replay raw facts or read unapproved spec/item payloads here.
  const { verdictsByRun, hintsByRun } = await readAuthorizedReviewEvidence(handle, actor);
  const snapshot = handle.app.kernel.engine.exportPersistenceSnapshot();
  const candidates = snapshot.runs.filter(r =>
    r.anchor.namespaceId === actor.namespaceId && (filterLearnerId === undefined || r.anchor.learnerId === filterLearnerId));
  const students = z.array(studentSchema).parse(db.prepare('SELECT student_id, display_name FROM host_students WHERE namespace_id = ?').all(actor.namespaceId));
  const names = new Map(students.map(s => [s.student_id, s.display_name]));
  const attempts: ProjectedAttemptRow[] = [];
  const pendingMarks: ProjectedPendingMark[] = [];
  const wrongQuestions: ProjectedWrongQuestion[] = [];

  for (const candidate of candidates) {
    const anchor = candidate.anchor;
    const result = await handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, anchor.runId);
    if (!result.ok) {
      if (result.error.code === 'UNAUTHORIZED') continue;
      throw new Error(result.error.message);
    }
    const { spec, view, publicItems } = result.value;
    const verdicts = verdictsByRun.get(anchor.runId) ?? [];
    const origin = originSchema.optional().parse(db.prepare(`SELECT h.*, a.title AS assignment_title, a.course_id AS assignment_course_id, c.title AS course_name, u.title AS unit_title,
      (SELECT COUNT(*) FROM host_assignment_units au WHERE au.namespace_id=h.namespace_id AND au.assignment_id=h.assignment_id) AS unit_count
      FROM host_learning_attempts h LEFT JOIN host_assignments a ON a.namespace_id=h.namespace_id AND a.id=h.assignment_id
      LEFT JOIN host_courses c ON c.namespace_id=h.namespace_id AND c.course_id=h.course_id
      LEFT JOIN host_library_units u ON u.namespace_id=h.namespace_id AND u.id=h.unit_id
      WHERE h.namespace_id=? AND h.run_id=? AND h.student_id=?`).get(actor.namespaceId, anchor.runId, anchor.learnerId));
    const source: TeacherAttemptSource = {
      sourceType: origin?.source_type ?? 'course', courseId: origin?.course_id ?? null, courseName: origin?.course_name ?? null,
      assignmentId: origin?.assignment_id ?? null, assignmentTitle: origin?.assignment_title ?? null,
      unitId: origin && origin.source_type !== 'course' ? null : origin?.unit_id ?? anchor.specId,
      unitTitle: origin && origin.source_type !== 'course' ? null : origin?.unit_title ?? anchor.specId,
      attemptNo: origin?.attempt_no ?? 1,
    };
    const questionOrigins = questionOriginsForRun(handle, db, actor, anchor.runId, spec, publicItems, origin);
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
        learning: readQuestionLearning(db, { namespaceId: actor.namespaceId, runId: anchor.runId, nodeId: node.nodeId }),
        view: projected, delivery, review: reviewOfDelivery(verdicts, delivery), outcome: outcomeSchema.parse(projected.feedback?.verdictFields?.outcome),
        required: node.completionRole === 'required' && projected.active }];
    });
    const deliveryTimes = questions.flatMap(q => q.view.attempts?.flatMap(a => a.deliveries.map(d => d.recordedAt)) ?? []);
    const lastDeliveryAt = deliveryTimes.sort().at(-1) ?? anchor.createdAt;
    // A standalone Kernel run has no host submit operation; preserve its completion boundary.
    const standaloneSubmitted = view.progress !== undefined && view.progress.totalRequiredNodes > 0 && view.progress.submittedNodes === view.progress.totalRequiredNodes;
    const submittedAt = origin ? origin.submitted_at : standaloneSubmitted ? lastDeliveryAt : null;
    const time = readLegacyRunFocus(db, actor.namespaceId, anchor.runId);
    const timing = projectRunTiming(questions, snapshot.telemetryEvents.filter(event => event.namespaceId === actor.namespaceId && event.runId === anchor.runId), origin?.started_at ?? anchor.createdAt, submittedAt);
    const hintsByNode = new Map<string, number>();
    if (submittedAt !== null) {
      for (const hint of hintsByRun.get(anchor.runId) ?? []) {
        if (!hint.nodeId || hint.actorOpaqueId !== anchor.learnerOpaqueId || hint.recordedAt > submittedAt) continue;
        hintsByNode.set(hint.nodeId, (hintsByNode.get(hint.nodeId) ?? 0) + 1);
      }
    }
    for (const [index, question] of questions.entries()) {
      const activeSec = time ? question.learning.time?.activeSec ?? null : timing.questionSeconds.get(question.nodeId) ?? null;
      const hintsUsed = Math.min(question.question?.hintCount ?? 0, hintsByNode.get(question.nodeId) ?? 0);
      questions[index] = { ...question, activeSec, hintsUsed };
    }
    const required = questions.filter(q => q.required);
    const hasGradeableDelivery = (q: ProjectedQuestion) => q.delivery?.entries.some(e => e.payload.kind !== 'explicit_blank') ?? false;
    const unresolved = required.filter(q => hasGradeableDelivery(q) && q.outcome === undefined);
    const usesFrozenReview = anchor.specId.startsWith('v2_frozen_')
      || required.some(q => q.question?.type === 'ordering' && q.question.gradingPolicy !== undefined);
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
        pendingMarks.push({ id: `${delivery.factId}:${entry.slotId}`, runId: anchor.runId, nodeId: q.nodeId, deliveryId: delivery.factId,
          slotId: entry.slotId, studentId: anchor.learnerId, studentName: attempt.studentName, submittedAt, attempt, question: q });
      }
    }
  }
  attempts.sort((a, b) => (b.submittedAt ?? b.createdAt).localeCompare(a.submittedAt ?? a.createdAt) || b.runId.localeCompare(a.runId));
  pendingMarks.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.id.localeCompare(b.id));
  return { attempts, pendingMarks, wrongQuestions };
}
