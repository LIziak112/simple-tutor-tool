import type Database from 'better-sqlite3';
import { z } from 'zod';
import { effectiveOrderingQuestion } from './ordering-review-policy.js';
import type { ActorContext, DirectDeliveryPayload, DeliveryPayload, ProjectedNodeView, RunId, VerdictFact } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  attemptQuestionPublicSchema,
  questionPublicSchema,
  questionAnswersSchema,
  studentRecordsDataSchema,
  wrongQuestionsDataSchema,
  studentNotebookDataSchema,
  notebookKernelEvidenceSchema,
  type QuestionPublic,
  type StudentRecordsQuery,
  type WrongQuestionsQuery,
  type StudentQuestionReviewFact,
} from '@tutor/contract';
import { runIdToUuid, toUuidLike } from './host-crypto-primitives.js';
import {
  isGradeableDelivery,
  projectLearningAttempt,
  selectEffectiveNodeDelivery,
} from './learning-attempt-projector.js';
import { frozenQuestionRevision, questionOriginsForRun, readLearningQuestionSources } from './learning-question-origin.js';
import { isClassTeacherActor, isRunSummaryOnlyBlindNode, readAuthorizedReviewEvidence, releasedRunReviewer, sanitizeProjectedViewForActor } from './learning-review-projection.js';
import { readLearningFactsForRuns, readQuestionCorrection } from './host-question-learning.js';
import { backfillLegacyPublicQuestionRubric } from './host-rubric-reviews.js';
import { readSubmittedEvidence } from './host-submitted-evidence.js';
import {
  projectAttemptTime,
  projectResponseTime,
  projectRunTiming,
  readLearningRunOrigins,
} from './kernel-read-projections.js';

export type AuthorizeLearningRead = (actor: ActorContext, runId: RunId) => Promise<boolean>;
const outcomeSchema = z.enum(['correct', 'incorrect', 'partial', 'incomplete', 'uncertain', 'unscorable']).optional();

export async function readStudentLearning(
  handle: RestartableOwnClassKernel,
  db: Database.Database,
  actor: ActorContext,
  authorize: AuthorizeLearningRead,
  attemptRefs?: ReadonlySet<string>,
) {
  const engine = handle.app.kernel.engine;
  const authorized = [];
  for (const anchor of [...engine.readRunAnchors(actor.namespaceId, actor.principalId)]) {
    if (attemptRefs && !attemptRefs.has(anchor.runId) && !attemptRefs.has(runIdToUuid(anchor.runId))) continue;
    if (!(await authorize(actor, anchor.runId))) continue;
    const result = await engine.getAuthorizedRunBootstrap(actor, anchor.runId);
    if (!result.ok) {
      if (result.error.code === 'UNAUTHORIZED' || !engine.getRunAnchor(anchor.runId)) continue;
      throw new Error(result.error.message);
    }
    const sanitizedView = await sanitizeProjectedViewForActor(handle, actor, anchor.runId, result.value.view, result.value.spec);
    authorized.push({ anchor, bootstrap: { ...result.value, view: sanitizedView } });
  }
  if (authorized.length === 0) return [];
  const anchors = authorized.map(({ anchor }) => anchor);
  const origins = readLearningRunOrigins(db, actor.namespaceId, anchors);
  const hostBacked = authorized.filter(({ anchor }) => origins.has(anchor.runId));
  if (hostBacked.length === 0) return [];

  const hostRunIds = hostBacked.map(({ anchor }) => anchor.runId);
  const { runFocus, questionLearning } = readLearningFactsForRuns(db, actor.namespaceId, hostRunIds);
  const telemetry = engine.readRunTelemetry(actor.namespaceId, new Set(hostRunIds));
  const questionSources = readLearningQuestionSources(
    db,
    actor.namespaceId,
    hostBacked.map(({ anchor, bootstrap }) => ({ runId: anchor.runId, spec: bootstrap.spec })),
    origins,
  );
  const kernelDb = handle.app.kernel.store.db;

  const releasedEvidenceRunIds: RunId[] = [];
  const preparedRuns = [];
  for (const { anchor, bootstrap } of hostBacked) {
    if (!engine.getRunAnchor(anchor.runId)) continue;
    const origin = origins.get(anchor.runId);
    if (!origin) continue;
    const { view, spec, publicItems } = bootstrap;
    const questionOrigins = questionOriginsForRun(handle, questionSources, actor, anchor.runId, spec, publicItems, origin);
    const preparsedQuestions = new Map<string, QuestionPublic | null>();
    const nodes = spec.nodes.flatMap(node => {
      const projected = view.nodes?.[node.nodeId];
      if (!projected) return [];
      const ref = node.slots.find(slot => slot.itemRef)?.itemRef;
      const item = ref ? publicItems.find(i => i.itemId === ref.itemId && i.version === ref.version) : undefined;
      const question = item?.kind.startsWith('ownclass.question.')
        ? effectiveOrderingQuestion(
            questionPublicSchema.parse(backfillLegacyPublicQuestionRubric(kernelDb, item)),
            anchor,
          )
        : null;
      preparsedQuestions.set(node.nodeId, question);
      const perNodeFeedbackBlind = !isClassTeacherActor(actor) && isRunSummaryOnlyBlindNode(anchor, node, spec.defaultPolicies);
      const latest = selectEffectiveNodeDelivery(projected);
      const questionOrigin = questionOrigins.get(node.nodeId);
      const required =
        (node.completionRole === 'required' || node.completionRole === 'conditional_required') &&
        projected.active;
      return [{
        nodeId: node.nodeId,
        questionKey: questionOrigin?.questionKey ?? `${anchor.runId}:${node.nodeId}`,
        questionOrigin,
        projected,
        question,
        revision: item ? frozenQuestionRevision(anchor.runId, node.nodeId, item.itemId, item.version) : null,
        latest,
        required,
        materialRefs: node.materialRefs,
        learning: questionLearning(anchor.runId, node.nodeId),
        perNodeFeedbackBlind,
        outcome: perNodeFeedbackBlind ? undefined : outcomeSchema.parse(projected.feedback?.verdictFields?.['outcome']),
      }];
    });
    const hasDisclosableNode = nodes.some(n => !n.perNodeFeedbackBlind);
    const needsVerdictEvidence =
      origin.submitted_at !== null &&
      view.summary !== undefined &&
      hasDisclosableNode &&
      (anchor.specId.startsWith('v2_frozen_') ||
        nodes.some(n => !n.perNodeFeedbackBlind && n.question?.gradingPolicy === 'reference_self' && isGradeableDelivery(n.latest)));
    if (needsVerdictEvidence) releasedEvidenceRunIds.push(anchor.runId);
    preparedRuns.push({ anchor, bootstrap, origin, nodes, preparsedQuestions });
  }

  const verdictsByRun =
    releasedEvidenceRunIds.length > 0
      ? (await readAuthorizedReviewEvidence(handle, releasedRunReviewer(actor), releasedEvidenceRunIds)).verdictsByRun
      : new Map<RunId, readonly VerdictFact[]>();

  const runs = [];
  for (const { anchor, bootstrap, origin, nodes, preparsedQuestions } of preparedRuns) {
    if (!engine.getRunAnchor(anchor.runId)) continue;
    const { view, spec, publicItems } = bootstrap;
    const deliveryTimes = nodes.flatMap(n => n.projected.attempts?.flatMap(a => a.deliveries.map(d => d.recordedAt)) ?? []);
    const lastActivityAt =
      [anchor.createdAt, ...(origin.submitted_at ? [origin.submitted_at] : []), ...deliveryTimes]
        .sort()
        .at(-1) ?? anchor.createdAt;
    const submittedAt = origin.submitted_at;
    const settled = submittedAt !== null;
    const legacyFocus = runFocus.get(anchor.runId);
    const timedQuestions = nodes.map(n => ({
      nodeId: n.nodeId,
      required: n.required,
      delivery: n.latest,
    }));
    const timing = projectRunTiming(
      timedQuestions,
      telemetry.get(anchor.runId) ?? [],
      origin.started_at,
      submittedAt,
    );
    const attemptTime = projectAttemptTime({
      legacyFocus,
      settled,
      timing,
      questions: timedQuestions,
    });
    const enrichedNodes = nodes.map(node => ({
      ...node,
      learning: {
        ...node.learning,
        time: projectResponseTime({
          legacyQuestionTime: node.learning.time,
          hasLegacyRunFocus: legacyFocus !== undefined,
          settled,
          timing,
          nodeId: node.nodeId,
          delivery: node.latest,
        }),
      },
    }));
    const source = {
      sourceType: origin.source_type,
      courseId: origin.course_id,
      courseName: origin.course_name,
      assignmentId: origin.assignment_id,
      assignmentTitle: origin.assignment_title,
      unitId: origin.source_type !== 'course' ? null : (origin.unit_id ?? anchor.specId),
      unitTitle: origin.source_type !== 'course' ? null : (origin.unit_title ?? anchor.specId),
      attemptNo: origin.attempt_no,
    };
    const rollup = projectLearningAttempt({
      spec,
      publicItems,
      view,
      anchor,
      settled,
      perspective: 'student',
      verdicts: (() => {
        const rawVerdicts = verdictsByRun.get(anchor.runId);
        if (!rawVerdicts) return undefined;
        const blindDeliveryIds = new Set(
          enrichedNodes.filter(n => n.perNodeFeedbackBlind).flatMap(n => n.projected.attempts?.flatMap(a => a.deliveries.map(d => d.factId)) ?? []),
        );
        return blindDeliveryIds.size === 0 ? rawVerdicts : rawVerdicts.filter(v => v.target.scope !== 'slot' || !blindDeliveryIds.has(v.target.deliveryId));
      })(),
      preparsedQuestions,
    });
    const record = {
      ...source,
      ...(attemptTime !== undefined ? { time: attemptTime } : {}),
      attemptId: runIdToUuid(anchor.runId),
      runId: anchor.runId,
      status: rollup.status,
      score: rollup.score,
      resultCounts: rollup.resultCounts,
      answerProgress: {
        answeredCount: rollup.submittedNodeCount,
        totalCount:
          view.progress?.totalRequiredNodes ??
          spec.nodes.filter(n => n.completionRole === 'required' || n.completionRole === 'conditional_required').length,
      },
      pendingCount: rollup.studentPendingCount,
      pendingSelfReviewCount: !settled ? 0 : rollup.released ? rollup.selfReviewPendingCount : null,
      wrongCount: !settled ? 0 : rollup.answersReleased ? rollup.wrongCount : null,
      unansweredCount: !settled ? 0 : rollup.answersReleased ? rollup.unansweredCount : null,
      answersReleased: rollup.answersReleased,
      startedAt: origin.started_at,
      submittedAt,
      lastActivityAt,
    };
    runs.push({
      source,
      record,
      nodes: enrichedNodes,
      publicItems,
      released: rollup.released,
      deadlinePassed: view.deadlinePassed,
      time: attemptTime,
    });
  }
  return runs;
}

type StudentLearning = Awaited<ReturnType<typeof readStudentLearning>>;

export function studentQuestionReviewFacts(db: Database.Database, namespaceId: string, run: StudentLearning[number]): StudentQuestionReviewFact[] {
  return run.nodes.filter(node => node.question !== null).flatMap((node, index) => {
    if (!node.question || !node.projected.active) return [];
    const scope = { namespaceId, runId: run.record.runId, nodeId: node.nodeId };
    return [{
      nodeId: node.nodeId, questionKey: node.questionKey, questionNo: index + 1, stemMd: node.question.stemMd,
      studentFlag: node.learning.studentFlag, canFlag: run.record.status === 'draft' && !run.deadlinePassed,
      canCorrect: run.released && !node.perNodeFeedbackBlind && isGradeableDelivery(node.latest), correction: readQuestionCorrection(db, scope),
    }];
  });
}

type LearningNode = StudentLearning[number]['nodes'][number];

export function learningQuestionMatches(node: LearningNode, reference: string): boolean {
  return node.question !== null && [node.nodeId, node.questionKey, node.question.id].includes(reference);
}

/** Accept both the published record UUID and the already-authorized run identifier. */
export function selectLearningQuestion(runs: StudentLearning, attemptRef: string, questionRef: string) {
  const run = runs.find(({ record }) => record.attemptId === attemptRef || record.runId === attemptRef);
  if (!run) return undefined;
  const questions = run.nodes.filter(node => node.question !== null);
  const matching = questions.filter(node => learningQuestionMatches(node, questionRef));
  const node = matching[0];
  if (matching.length !== 1 || !node?.question || !node.revision) return undefined;
  return {
    run,
    node,
    question: node.question,
    revision: node.revision,
    questionNo: questions.indexOf(node) + 1,
    questionCount: questions.length,
  };
}

export function studentRecordRows(runs: StudentLearning, filters: StudentRecordsQuery) {
  const records = runs.map(r => r.record).filter(r =>
    (!filters.status || r.status === filters.status) && (!filters.sourceType || r.sourceType === filters.sourceType)
    && (!filters.courseId || r.courseId === filters.courseId) && (!filters.assignmentId || r.assignmentId === filters.assignmentId)
    && (!filters.from || r.lastActivityAt >= filters.from) && (!filters.to || r.lastActivityAt <= filters.to));
  records.sort((a, b) => filters.sort === 'started_asc' ? a.startedAt.localeCompare(b.startedAt) || a.attemptId.localeCompare(b.attemptId)
    : (filters.sort === 'started_desc' ? b.startedAt.localeCompare(a.startedAt) : b.lastActivityAt.localeCompare(a.lastActivityAt)) || b.attemptId.localeCompare(b.attemptId));
  return studentRecordsDataSchema.parse({ records: records.slice(filters.offset, filters.offset + filters.limit), total: records.length });
}

function releasedAssets(node: ProjectedNodeView) {
  const assets = node.feedback?.assets;
  return {
    answers: assets?.['answer'] === undefined ? null : questionAnswersSchema.parse(assets['answer']),
    solutionMd: assets?.['solution'] === undefined ? null : z.string().parse(assets['solution']),
  };
}

export function studentWrongQuestions(runs: StudentLearning, filters: WrongQuestionsQuery) {
  const grouped = new Map<string, { run: StudentLearning[number]; node: StudentLearning[number]['nodes'][number] }[]>();
  for (const run of runs) {
    if (!run.released) continue;
    for (const node of run.nodes) {
      if (!node.question || !node.projected.active || node.perNodeFeedbackBlind) continue;
      const rows = grouped.get(node.questionKey) ?? [];
      rows.push({ run, node });
      grouped.set(node.questionKey, rows);
    }
  }
  const questions = [...grouped.entries()].flatMap(([questionId, entries]) => {
    const judged = entries
      .filter(e => isGradeableDelivery(e.node.latest) && e.node.outcome !== undefined)
      .sort((a, b) => (a.run.record.submittedAt ?? '').localeCompare(b.run.record.submittedAt ?? '') || a.run.record.attemptId.localeCompare(b.run.record.attemptId));
    const first = judged[0];
    const last = judged.at(-1);
    if (!first || !last || !judged.some(e => e.node.outcome !== 'correct' || e.node.learning.studentFlag === 'unsure')) return [];
    const question = last.node.question;
    if (!question || (!filters.includeResolved && last.node.outcome === 'correct') || (filters.knowledge && !question.knowledge.includes(filters.knowledge))) return [];
    const rounds = judged.map(({ run, node }) => ({
      attemptId: run.record.attemptId,
      sourceType: run.source.sourceType,
      correct: node.outcome === 'correct',
      answered: isGradeableDelivery(node.latest),
      studentFlag: node.learning.studentFlag,
      submittedAt: run.record.submittedAt,
      sourceTitle: run.source.assignmentTitle ?? `${run.source.unitTitle} · 第 ${run.source.attemptNo} 次`,
      courseId: run.source.courseId,
      courseName: run.source.courseName,
    }));
    const payload = last.node.latest?.entries[0]?.payload;
    const scalar = payload?.kind === 'scalar' ? payload.value : undefined;
    return [{
      ...last.run.source,
      questionId,
      ...question,
      ...releasedAssets(last.node.projected),
      answerText: scalar === undefined ? null : typeof scalar === 'string' ? scalar : JSON.stringify(scalar),
      firstCorrect: first.node.outcome === 'correct',
      resolved: last.node.outcome === 'correct',
      firstAt: first.run.record.submittedAt,
      lastAt: last.run.record.submittedAt,
      rounds,
      wrongCount: rounds.filter(r => !r.correct && r.answered).length,
      correctCount: rounds.filter(r => r.correct).length,
      pendingCount: entries.filter(e => isGradeableDelivery(e.node.latest) && e.node.outcome === undefined).length,
      originUnitId: last.node.questionOrigin?.unitId ?? last.run.source.unitId,
      originUnitTitle: last.node.questionOrigin?.unitTitle ?? last.run.source.unitTitle,
    }];
  }).sort((a, b) => (b.lastAt ?? '').localeCompare(a.lastAt ?? '') || a.questionId.localeCompare(b.questionId));
  return wrongQuestionsDataSchema.parse({ questions });
}

function publicDirectEvidence(payload: DirectDeliveryPayload) {
  switch (payload.kind) {
    case 'scalar': return { kind: payload.kind, value: payload.value };
    case 'explicit_blank': return { kind: payload.kind };
    case 'artifact_ref': {
      const { schemaVersion, artifactId, revision, driverId, driverVersion, contentHash, mimeType } = payload.ref;
      return { kind: payload.kind, ref: { schemaVersion, artifactId, revision, driverId, driverVersion, contentHash, mimeType } };
    }
    default: { const _exhaustive: never = payload; return _exhaustive; }
  }
}
function publicEvidence(payload: DeliveryPayload) {
  if (payload.kind !== 'reuse_delivery') return publicDirectEvidence(payload);
  return {
    kind: payload.kind,
    ...(payload.sourceRunId ? { sourceRunId: payload.sourceRunId } : {}),
    sourceDeliveryId: payload.sourceDeliveryId,
    sourceSlotId: payload.sourceSlotId,
    ...(payload.frozenPayload ? { frozenPayload: publicDirectEvidence(payload.frozenPayload) } : {}),
  };
}

export async function studentNotebookQuestion(
  handle: RestartableOwnClassKernel,
  db: Database.Database,
  actor: ActorContext,
  runs: StudentLearning,
  questionId: string,
) {
  const submitted = runs.filter(r => r.record.submittedAt !== null);
  const keys = new Set(submitted.flatMap(run => run.nodes.filter(n => n.questionKey === questionId || n.nodeId === questionId || learningQuestionMatches(n, questionId)).map(n => n.questionKey)));
  // A legacy node-only URL can be ambiguous across source units; never merge or reveal a guessed source.
  const key = keys.size === 1 ? [...keys][0] : undefined;
  const matches = submitted.flatMap(run => run.nodes.filter(n => key !== undefined && n.questionKey === key).map(node => ({ run, node })))
    .sort((a, b) => (a.run.record.submittedAt ?? '').localeCompare(b.run.record.submittedAt ?? '') || a.run.record.attemptId.localeCompare(b.run.record.attemptId));
  const rounds = await Promise.all(matches.map(async ({ run, node }, i) => {
    const scope = { namespaceId: actor.namespaceId, runId: run.record.runId, nodeId: node.nodeId };
    const submittedEvidence = await readSubmittedEvidence(handle, db, scope, node.latest);
    const rawNote = readQuestionCorrection(db, scope);
    const correctionNote = rawNote && rawNote.text.trim().length > 0 ? rawNote : null;
    const reflections = node.learning.legacyMetadata?.reflections ?? [];
    const fallbackQuestionId = node.question?.id ?? node.nodeId;
    const fallbackRevisionId = node.revision ?? `${run.record.runId}:${node.nodeId}`;
    const corrections = reflections.filter(r => r.phase === 'correction').map(r => ({
      noteId: toUuidLike(r.noteId),
      attemptId: run.record.attemptId,
      questionId: fallbackQuestionId,
      questionRevisionId: fallbackRevisionId,
      phase: 'correction' as const,
      revision: r.revision,
      currentVersionId: r.revision > 0 ? toUuidLike(`${r.noteId}:v${r.revision}`) : null,
      serverSavedAt: r.revision > 0 ? (r.sealedAt ?? run.record.submittedAt ?? run.record.startedAt) : null,
      sealedAt: r.sealedAt,
      stuckAt: r.stuckAt,
      errorCause: r.errorCause,
    }));
    const supplements = reflections.filter(r => r.phase === 'supplement').map(r => ({
      noteId: toUuidLike(r.noteId),
      attemptId: run.record.attemptId,
      questionId: fallbackQuestionId,
      questionRevisionId: fallbackRevisionId,
      phase: 'supplement' as const,
      revision: r.revision,
      currentVersionId: r.revision > 0 ? toUuidLike(`${r.noteId}:v${r.revision}`) : null,
      serverSavedAt: r.revision > 0 ? (r.sealedAt ?? run.record.submittedAt ?? run.record.startedAt) : null,
      sealedAt: null,
      stuckAt: null,
      errorCause: null,
    }));
    return {
      attemptId: run.record.attemptId, sourceType: run.source.sourceType,
      sourceLabel: run.source.assignmentTitle ?? `${run.source.unitTitle} · 第 ${run.source.attemptNo} 次`, submittedAt: run.record.submittedAt,
      roundOrdinal: i + 1, questionVersion: null,
      question: node.question && node.revision ? attemptQuestionPublicSchema.parse({ ...node.question, questionRevisionId: node.revision }) : null,
      release: run.released && !node.perNodeFeedbackBlind ? releasedAssets(node.projected) : null,
      evidence: null,
      kernelEvidence: notebookKernelEvidenceSchema.parse({
        runId: run.record.runId,
        nodeId: node.nodeId,
        deliveries: node.projected.attempts?.flatMap(attempt => attempt.deliveries.map(delivery => ({
          deliveryId: delivery.factId,
          recordedAt: delivery.recordedAt,
          entries: delivery.entries.map(entry => ({ slotId: entry.slotId, payload: publicEvidence(entry.payload) })),
        }))) ?? [],
      }),
      scratchEvidence: submittedEvidence.scratchEvidence,
      correctionNote,
      corrections,
      supplements,
      context: null,
    };
  }));
  return studentNotebookDataSchema.parse({ questionId, rounds });
}
