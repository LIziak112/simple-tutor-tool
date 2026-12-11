import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  DefaultRollupPolicy, DefaultTransitionPolicy,
  type ArtifactRef, type AttemptAnchor, type FactSnapshot, type PublicContentItem,
} from '@learning-kernel/core';
import { isGradeableDelivery, isGradeableDeliveryPayload, questionPublicSchema, questionSchema, type ResponseTime } from '@tutor/contract';
import { runIdToUuid } from './host-crypto-primitives.js';
import { readLegacyRunFocus, readQuestionLearning } from './host-question-learning.js';
import { submittedInkRefs } from './host-submitted-evidence.js';
import {
  projectAttemptTime,
  projectResponseTime,
  projectRunTiming,
  type RunTimingProjection,
} from './kernel-read-projections.js';
import {
  artifactRefOf,
  type AssignmentProjection, type AttemptProjection, type DeliveryFact, type HostLearningAttempt,
  type ObservationFact, type ParsedQuestion, type QuestionProjection, type ResponseProjection,
  type Snapshot, type SnapshotFact, type SnapshotNode, type SnapshotRun, type SnapshotSpec,
  type UnitSpecSummary, type VerdictFact,
} from './learning-pack-types.js';

type HistoricalEvaluationInput = {
  readonly persisted: Snapshot;
  readonly run: SnapshotRun;
  readonly spec: SnapshotSpec;
  readonly facts: readonly SnapshotFact[];
  readonly asOfMs: number;
}

type ProjectAttemptInput = {
  readonly db: Database.Database;
  readonly snapshot: Snapshot;
  readonly run: SnapshotRun;
  readonly hostAttempt: HostLearningAttempt;
  readonly spec: SnapshotSpec;
  readonly facts: readonly SnapshotFact[];
  readonly assignment: AssignmentProjection | null;
  readonly courseName: string | null;
  readonly unitBySpec: ReadonlyMap<string, UnitSpecSummary>;
  readonly unitTitleById: ReadonlyMap<string, string>;
  readonly asOfMs: number;
}

type TraceFields = Pick<
  ResponseProjection,
  | 'activeSec' | 'time' | 'hintsUsed' | 'changeCount' | 'timeToFirstHintSec'
  | 'hintDwellSec' | 'inkEditCount' | 'fullscreenUsed' | 'offlineShare' | 'reviewedSolution'
>;

interface FactBuckets {
  readonly deliveriesByNode: Record<string, DeliveryFact[]>;
  readonly stateObservationsByNode: Record<string, ObservationFact[]>;
  readonly runStateObservations: ObservationFact[];
  readonly verdictsByDelivery: Record<string, VerdictFact[]>;
  readonly jointVerdictsByAttempt: Record<string, VerdictFact[]>;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}

function snapshotHash(question: ParsedQuestion): string {
  return crypto.createHash('sha256').update(canonicalJson(question), 'utf8').digest('hex');
}

function outcomeAsBoolean(outcome: string | undefined): boolean | null {
  if (outcome === 'correct') return true;
  if (
    outcome === 'incorrect' ||
    outcome === 'partial' ||
    outcome === 'incomplete' ||
    outcome === 'uncertain' ||
    outcome === 'unscorable'
  ) {
    return false;
  }
  return null;
}

function answerTextOf(delivery: DeliveryFact): string | null {
  const entry = delivery.entries.find((c) => c.slotId === 'response') ?? delivery.entries[0];
  if (!entry || !isGradeableDeliveryPayload(entry.payload)) return null;
  const effective = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
  if (!effective || effective.kind === 'explicit_blank') return null;
  if (effective.kind === 'artifact_ref') return '手写作答';
  return Array.isArray(effective.value) ? effective.value.join('、') : String(effective.value);
}

function recordHistoricalFact(fact: SnapshotFact, automaticOnly: boolean, buckets: FactBuckets): void {
  if (fact.kind === 'delivery') {
    (buckets.deliveriesByNode[fact.nodeId] ??= []).push(fact);
    return;
  }
  if (fact.kind === 'observation') {
    if (fact.nodeId) (buckets.stateObservationsByNode[fact.nodeId] ??= []).push(fact);
    else buckets.runStateObservations.push(fact);
    return;
  }
  if (automaticOnly && fact.lane !== 'auto') return;
  if (fact.target.scope === 'slot') (buckets.verdictsByDelivery[fact.target.deliveryId] ??= []).push(fact);
  else (buckets.jointVerdictsByAttempt[fact.target.attemptId] ??= []).push(fact);
}

function buildHistoricalFactSnapshot(input: HistoricalEvaluationInput, automaticOnly: boolean): FactSnapshot {
  const { persisted, run, facts, asOfMs } = input;
  const attemptsByNode: Record<string, AttemptAnchor[]> = {};
  for (const attempt of persisted.attempts) {
    if (attempt.runId === run.anchor.runId && Date.parse(attempt.createdAt) <= asOfMs) {
      (attemptsByNode[attempt.nodeId] ??= []).push(attempt);
    }
  }
  const buckets: FactBuckets = {
    deliveriesByNode: {}, stateObservationsByNode: {}, runStateObservations: [],
    verdictsByDelivery: {}, jointVerdictsByAttempt: {},
  };
  for (const fact of [...facts].sort((a, b) => a.runSeq - b.runSeq)) {
    if (Date.parse(fact.recordedAt) <= asOfMs) recordHistoricalFact(fact, automaticOnly, buckets);
  }
  // Pending-job state is not historical. An absent verdict stays unscored, never a fabricated judgment.
  return {
    run: run.anchor, attemptsByNode, ...buckets,
    pendingEvalDeliveryIds: new Set(), now: new Date(asOfMs).toISOString(),
  };
}

function historicalEvaluation(input: HistoricalEvaluationInput, automaticOnly = false) {
  const { persisted, run, spec } = input;
  const publicItems = new Map<string, PublicContentItem>();
  for (const item of persisted.contentItems) {
    if (item.namespaceId !== run.anchor.namespaceId) continue;
    const { restrictedAssets: _restrictedAssets, ...publicItem } = item;
    publicItems.set(`${item.itemId}@${item.version}`, publicItem);
  }
  const evalInput = {
    spec,
    snapshot: buildHistoricalFactSnapshot(input, automaticOnly),
    publicItems,
    actor: {
      namespaceId: run.anchor.namespaceId, principalId: run.anchor.learnerId,
      principalKind: 'human' as const, auditPurpose: 'learning-pack-historical-rollup',
    },
  };
  return {
    rollup: new DefaultRollupPolicy().evaluateRun(evalInput),
    transition: new DefaultTransitionPolicy().evaluate(evalInput),
  };
}

function isAttemptWatermarkStale(attemptId: string, deliveries: readonly DeliveryFact[], factsAtCutoff: readonly SnapshotFact[]): boolean {
  const verdicts = factsAtCutoff.filter(
    (f): f is VerdictFact => f.kind === 'verdict' && f.target.scope === 'attempt_joint' && f.target.attemptId === attemptId,
  );
  const revokedIds = new Set(verdicts.flatMap((v) => (v.action === 'revoke' && v.revokedFactId ? [v.revokedFactId] : [])));
  const latestWatermark = verdicts.reduce((latest, v) => {
    if (v.action !== 'assert' || revokedIds.has(v.factId)) return latest;
    return Math.max(latest, v.target.scope === 'attempt_joint' ? v.target.deliveryWatermarkRunSeq : -1);
  }, -1);
  return latestWatermark < deliveries.reduce((max, d) => Math.max(max, d.runSeq), -1);
}

export function hasUnreconstructableJointEvaluation(spec: SnapshotSpec, facts: readonly SnapshotFact[], asOfMs: number): boolean {
  const jointNodeIds = new Set(spec.nodes.filter((n) => n.nodeEvaluatorDriverId !== undefined).map((n) => n.nodeId));
  if (jointNodeIds.size === 0) return false;
  const factsAtCutoff = facts.filter((f) => Date.parse(f.recordedAt) <= asOfMs);
  const deliveriesByAttempt = new Map<string, DeliveryFact[]>();
  for (const fact of factsAtCutoff) {
    if (fact.kind !== 'delivery' || !jointNodeIds.has(fact.nodeId)) continue;
    const list = deliveriesByAttempt.get(fact.attemptId) ?? [];
    list.push(fact);
    deliveriesByAttempt.set(fact.attemptId, list);
  }
  for (const [attemptId, deliveries] of deliveriesByAttempt) {
    if (isAttemptWatermarkStale(attemptId, deliveries, factsAtCutoff)) return true;
  }
  return false;
}

function numberMeta(meta: Readonly<Record<string, unknown>>, key: string): number | null {
  const value = meta[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function booleanMeta(meta: Readonly<Record<string, unknown>>, key: string): boolean | null {
  const value = meta[key];
  return typeof value === 'boolean' ? value : null;
}

function computeOfflineShare(observations: readonly ObservationFact[]): number {
  const rows = observations
    .map((f) => ({ duration: numberMeta(f.meta, 'durationMs'), offline: booleanMeta(f.meta, 'offline') }))
    .filter((r): r is { duration: number; offline: boolean } => r.duration !== null && r.offline !== null);
  const total = rows.reduce((sum, r) => sum + Math.max(0, r.duration), 0);
  if (total <= 0) return 0;
  const offline = rows.reduce((sum, r) => sum + (r.offline ? Math.max(0, r.duration) : 0), 0);
  return Number((offline / total).toFixed(4));
}

function countInkEdits(observations: readonly ObservationFact[]): number {
  const editActions = new Set<unknown>(['erase', 'undo', 'redo', 'clear']);
  return observations.filter((f) => f.observationType.startsWith('custom:') && editActions.has(f.meta['action'])).length;
}

function traceOf(
  nodeId: string,
  delivery: DeliveryFact,
  learning: ReturnType<typeof readQuestionLearning>,
  hasLegacyRunFocus: boolean,
  timing: RunTimingProjection,
  observations: readonly ObservationFact[],
  submittedAt: string,
): TraceFields {
  const hints = observations.filter((f) => f.observationType === 'hint');
  const hintIds = new Set(hints.map((f) => {
    const id = f.meta['scaffoldId'] ?? f.meta['hintId'];
    return typeof id === 'string' ? id : f.factId;
  }));
  const hintDwellMs = hints.reduce((sum, f) => sum + Math.max(0, numberMeta(f.meta, 'durationMs') ?? 0), 0);
  const fullscreenUsed = observations.some((f) => f.observationType.startsWith('custom:') && booleanMeta(f.meta, 'fullscreen') === true);
  const reviewed = observations.some(
    (f) => f.observationType === 'review_toggle' && Date.parse(f.recordedAt) >= Date.parse(submittedAt) && (f.meta['target'] === 'solution' || f.meta['solution'] === true),
  );
  const responseTime: ResponseTime | undefined = projectResponseTime({
    legacyQuestionTime: learning.time,
    hasLegacyRunFocus,
    settled: true,
    timing,
    nodeId,
    delivery,
  });
  const activeSec = hasLegacyRunFocus || learning.time !== undefined
    ? learning.time?.activeSec ?? null
    : timing.questionSeconds.get(nodeId) ?? null;
  return {
    time: responseTime, activeSec, hintsUsed: learning.legacyHintsUsed ?? hintIds.size,
    changeCount: learning.changeCount, timeToFirstHintSec: null, hintDwellSec: Math.round(hintDwellMs / 1000),
    inkEditCount: countInkEdits(observations), fullscreenUsed,
    offlineShare: computeOfflineShare(observations), reviewedSolution: observations.length === 0 ? null : reviewed,
  };
}

function questionForNode(
  snapshot: Snapshot, spec: SnapshotSpec, node: SnapshotNode, unitBySpec: ReadonlyMap<string, UnitSpecSummary>,
): QuestionProjection | null {
  const itemRef = node.slots.find((slot) => slot.itemRef !== undefined)?.itemRef;
  if (!itemRef) return null;
  const item = snapshot.contentItems.find(
    (c) => c.namespaceId === spec.namespaceId && c.itemId === itemRef.itemId && c.version === itemRef.version,
  );
  if (!item) return null;
  const publicResult = questionPublicSchema.safeParse(item.publicPayload);
  const fullResult = questionSchema.safeParse(item.restrictedAssets?.['question']);
  if (!publicResult.success || !fullResult.success) return null;
  const unit = unitBySpec.get(`${spec.specId}@${spec.version}`);
  return {
    nodeId: node.nodeId, questionId: fullResult.data.id, unitId: unit?.id ?? null, unitTitle: unit?.title ?? null,
    full: fullResult.data, public: publicResult.data, snapshotHash: snapshotHash(fullResult.data), ref: '',
  };
}

export function resolveSubmittedArtifactRef(delivery: DeliveryFact, inkRefs: readonly ArtifactRef[]): ArtifactRef | null {
  const direct = artifactRefOf(delivery);
  if (direct && direct.driverId !== 'ownclass.ink') return direct;
  return inkRefs.length === 1 ? (inkRefs[0] ?? null) : null;
}

function summarizeManualFeedback(
  unitVerdicts: readonly { readonly winningLane?: string; readonly winningIsSelfAuthored?: boolean; readonly rationale?: string }[],
  finalCorrect: boolean | null,
): { readonly teacherMark: 'correct' | 'wrong' | null; readonly teacherComment: string | null } {
  const manual = unitVerdicts.filter((u) => u.winningLane === 'manual' && !u.winningIsSelfAuthored);
  const comments = [...new Set(manual.flatMap((u) => (u.rationale ? [u.rationale] : [])))].join('\n');
  const teacherMark = manual.length === 0 || finalCorrect === null ? null : finalCorrect ? 'correct' : 'wrong';
  return { teacherMark, teacherComment: comments || null };
}

type EvalRollup = ReturnType<typeof historicalEvaluation>['rollup'];

function projectNodeResponse(
  input: ProjectAttemptInput,
  evalCtx: {
    readonly selectedDeliveries: ReadonlyMap<string, DeliveryFact>;
    readonly rollup: EvalRollup;
    readonly autoRollup: EvalRollup;
    readonly hasLegacyRunFocus: boolean;
    readonly timing: RunTimingProjection;
  },
  node: SnapshotNode,
  index: number,
): ResponseProjection | null {
  const { db, snapshot, run, hostAttempt, spec, facts, unitBySpec, asOfMs } = input;
  const result = evalCtx.rollup.nodes[node.nodeId];
  const delivery = evalCtx.selectedDeliveries.get(node.nodeId);
  if (!result || !delivery) return null;
  const question = questionForNode(snapshot, spec, node, unitBySpec);
  if (!question) return null;

  const finalCorrect = outcomeAsBoolean(result.effective.outcome);
  const feedback = summarizeManualFeedback(result.effective.unitVerdicts, finalCorrect);
  const nodeKey = { namespaceId: run.anchor.namespaceId, runId: run.anchor.runId, nodeId: node.nodeId };
  const observations = facts.filter(
    (f): f is ObservationFact => f.kind === 'observation' && f.nodeId === node.nodeId && Date.parse(f.recordedAt) <= asOfMs,
  );
  return {
    attemptId: runIdToUuid(run.anchor.runId), studentId: run.anchor.learnerId, deliveryId: delivery.factId,
    questionId: question.questionId, no: index + 1,
    answered: isGradeableDelivery(delivery),
    answerText: answerTextOf(delivery),
    autoCorrect: outcomeAsBoolean(evalCtx.autoRollup.nodes[node.nodeId]?.effective.outcome),
    finalCorrect, teacherMark: feedback.teacherMark, teacherComment: feedback.teacherComment,
    question, artifactRef: resolveSubmittedArtifactRef(delivery, submittedInkRefs(db, nodeKey, delivery)),
    ...traceOf(
      node.nodeId,
      delivery,
      readQuestionLearning(db, nodeKey),
      evalCtx.hasLegacyRunFocus,
      evalCtx.timing,
      observations,
      hostAttempt.submitted_at,
    ),
  };
}

function computeScorePercent(enabled: boolean, rollup: { readonly numerator: number; readonly denominator: number }): number | null {
  return enabled && rollup.denominator > 0 ? Math.round((rollup.numerator / rollup.denominator) * 100) : null;
}

function selectRequiredActiveNodes(spec: SnapshotSpec, transition: ReturnType<typeof historicalEvaluation>['transition']): SnapshotNode[] {
  return spec.nodes.filter(
    (n) => transition.nodes[n.nodeId]?.active === true && (n.completionRole === 'required' || n.completionRole === 'conditional_required'),
  );
}

export function projectAttempt(input: ProjectAttemptInput): AttemptProjection | null {
  const { db, snapshot, run, hostAttempt, spec, facts, assignment, courseName, unitBySpec, unitTitleById, asOfMs } = input;
  const deliveries = facts
    .filter((f): f is DeliveryFact => f.kind === 'delivery' && Date.parse(f.recordedAt) <= asOfMs)
    .sort((a, b) => a.runSeq - b.runSeq);
  const evalInput: HistoricalEvaluationInput = { persisted: snapshot, run, spec, facts, asOfMs };
  const evaluation = historicalEvaluation(evalInput);
  const autoRollup = historicalEvaluation(evalInput, true).rollup;
  const requiredNodes = selectRequiredActiveNodes(spec, evaluation.transition);
  const deliveredIds = new Set(deliveries.map((d) => d.nodeId));
  if (requiredNodes.length === 0 || requiredNodes.some((n) => !deliveredIds.has(n.nodeId))) return null;

  const selectedDeliveries = new Map<string, DeliveryFact>();
  for (const node of requiredNodes) {
    const result = evaluation.rollup.nodes[node.nodeId];
    const selected = result
      ? deliveries.filter((d) => d.nodeId === node.nodeId && d.attemptId === result.selectedAttemptId).at(-1)
      : undefined;
    if (!selected) return null;
    selectedDeliveries.set(node.nodeId, selected);
  }

  const legacyFocus = readLegacyRunFocus(db, run.anchor.namespaceId, run.anchor.runId);
  const timedQuestions = requiredNodes.map((node) => ({
    nodeId: node.nodeId,
    required: true,
    delivery: selectedDeliveries.get(node.nodeId),
  }));
  const runTelemetry = (snapshot.telemetryEvents ?? []).filter(
    (ev) =>
      ev.namespaceId === run.anchor.namespaceId &&
      ev.runId === run.anchor.runId &&
      Date.parse(ev.recordedAt) <= asOfMs,
  );
  const timing = projectRunTiming(timedQuestions, runTelemetry, hostAttempt.started_at, hostAttempt.submitted_at);
  const attemptTime = projectAttemptTime({
    legacyFocus,
    settled: true,
    timing,
    questions: timedQuestions,
  });

  const responses: ResponseProjection[] = [];
  const evalCtx = {
    selectedDeliveries,
    rollup: evaluation.rollup,
    autoRollup,
    hasLegacyRunFocus: legacyFocus !== undefined,
    timing,
  };
  for (const [index, node] of requiredNodes.entries()) {
    const response = projectNodeResponse(input, evalCtx, node, index);
    if (!response) return null;
    responses.push(response);
  }

  const actionable = (r: ResponseProjection) => r.answered || r.teacherMark !== null;
  const pendingCount = responses.filter((r) => actionable(r) && r.finalCorrect === null).length;
  const status = pendingCount === 0 ? 'graded' : 'submitted';
  const specUnit = unitBySpec.get(`${spec.specId}@${spec.version}`);
  const unitTitle = hostAttempt.unit_id === null ? (specUnit?.title ?? null) : (unitTitleById.get(hostAttempt.unit_id) ?? null);

  return {
    run, attemptId: runIdToUuid(run.anchor.runId), studentId: hostAttempt.student_id,
    sourceType: hostAttempt.source_type, assignment, courseId: hostAttempt.course_id, courseName,
    unitId: hostAttempt.unit_id, unitTitle, startedAt: hostAttempt.started_at, submittedAt: hostAttempt.submitted_at,
    ...(attemptTime ? { time: attemptTime } : {}),
    status, responses,
    scoreAuto: computeScorePercent(responses.some((r) => actionable(r) && r.autoCorrect !== null), autoRollup),
    scoreFinal: computeScorePercent(status === 'graded', evaluation.rollup),
    correctCount: responses.filter((r) => r.finalCorrect === true).length,
    wrongCount: responses.filter((r) => actionable(r) && r.finalCorrect === false).length,
    pendingCount, attemptNo: hostAttempt.attempt_no,
  };
}

export function parseLecture(markdown: string) {
  const lines = markdown.split(/\r?\n/);
  const headings: Array<{ level: 2 | 3; text: string; line: number }> = [];
  for (const [line, value] of lines.entries()) {
    const match = /^(##|###)\s+(.+?)\s*$/.exec(value);
    if (match) headings.push({ level: match[1] === '##' ? 2 : 3, text: match[2]!, line });
  }
  return {
    outline: headings.map(({ level, text }) => ({ level, text })),
    sections: headings.map((h, i) => ({
      headingIndex: i,
      markdown: lines.slice(h.line, headings[i + 1]?.line ?? lines.length).join('\n').trimEnd(),
    })),
  };
}
