import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type Database from 'better-sqlite3';
import { readQuestionLearning } from './host-question-learning.js';
import { submittedInkRefs } from './host-submitted-evidence.js';
import {
  computeJcsDigest,
  DefaultRollupPolicy,
  DefaultTransitionPolicy,
  type ActorContext,
  type ArtifactRef,
  type NamespaceId,
  type FactSnapshot,
  type AttemptAnchor,
  type ProjectedView,
  type PublicContentItem,
} from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  LEARNING_PACK_MAX_BYTES,
  LEARNING_PACK_GOAL_LABELS,
  learningPackAliasOf,
  learningPackJsonSchema,
  learningPackSchema,
  learningPackV2JsonSchema,
  learningPackV2Schema,
  questionPublicSchema,
  questionSchema,
  renderLearningPackPrompt,
  type LearningPackExportRequest,
  type LearningPackPreviewData,
} from '@tutor/contract';
import { z } from 'zod';
import { runIdToUuid, publicStudentId } from './contract-dto-builders.js';
import type { LearningPackZipEntry } from './learning-pack-zip.js';

const studentRowSchema = z.object({
  student_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
  display_name: z.string().min(1),
  created_at: z.string().min(1),
});

const assignmentRowSchema = z.object({
  id: z.string().uuid(),
  course_id: z.string().uuid().nullable(),
  unit_id: z.string().nullable(),
  spec_id: z.string().min(1),
  spec_version: z.string().min(1),
  title: z.string().min(1),
});

const unitRowSchema = z.object({
  id: z.string().min(1),
  spec_id: z.string().min(1),
  spec_version: z.string().min(1),
  title: z.string().min(1),
});

const lectureRowSchema = z.object({
  id: z.string().uuid(),
  title: z.string().min(1),
  markdown: z.string(),
});

const hostLearningAttemptRowSchema = z.object({
  namespace_id: z.string().min(1),
  run_id: z.string().min(1),
  student_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
  source_type: z.enum(['assignment', 'course', 'wrong']),
  assignment_id: z.string().uuid().nullable(),
  course_id: z.string().uuid().nullable(),
  unit_id: z.string().nullable(),
  started_at: z.string().min(1),
  submitted_at: z.string().min(1),
  attempt_no: z.number().int().min(1),
  feedback_mode: z.enum(['per_question', 'after_attempt']),
});

const studentMetaSchema = z.object({ archived: z.boolean().optional() }).passthrough();
const SAFE_ARTIFACT_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const TEACHER_COMMENT_NOTE = '教师评语按原文导出，可能包含学生真实姓名；化名不会改写教师评语中的文字。';

export interface LearningPackFailure {
  readonly status: 400 | 404 | 413;
  readonly code:
    | 'VALIDATION_ERROR'
    | 'STUDENT_NOT_FOUND'
    | 'COURSE_NOT_FOUND'
    | 'ASSIGNMENT_NOT_FOUND'
    | 'LECTURE_NOT_FOUND'
    | 'EXPORT_TOO_LARGE';
  readonly message: string;
}

interface PackFile extends LearningPackZipEntry {
  readonly kind: 'summary' | 'prompt' | 'schema' | 'mapping' | 'ink' | 'evidence';
  readonly refs: readonly string[];
}

export interface PreparedLearningPack {
  readonly generatedAt: string;
  readonly files: readonly LearningPackZipEntry[];
  readonly preview: LearningPackPreviewData;
}

export type LearningPackPreparationResult =
  | { readonly ok: true; readonly value: PreparedLearningPack }
  | { readonly ok: false; readonly error: LearningPackFailure };

type Snapshot = ReturnType<RestartableOwnClassKernel['app']['kernel']['engine']['exportPersistenceSnapshot']>;
type SnapshotRun = Snapshot['runs'][number];
type SnapshotFact = Snapshot['facts'][number];
type SnapshotSpec = Snapshot['compiledSpecs'][number];
type SnapshotNode = SnapshotSpec['nodes'][number];
type DeliveryFact = Extract<SnapshotFact, { readonly kind: 'delivery' }>;
type ObservationFact = Extract<SnapshotFact, { readonly kind: 'observation' }>;
type VerdictFact = Extract<SnapshotFact, { readonly kind: 'verdict' }>;
type ParsedQuestion = z.infer<typeof questionSchema>;
type PublicQuestion = z.infer<typeof questionPublicSchema>;

interface StudentProjection {
  readonly id: string;
  readonly realName: string;
  readonly name: string;
  readonly archived: boolean;
}

interface AssignmentProjection {
  readonly id: string;
  readonly courseId: string | null;
  readonly unitId: string | null;
  readonly specId: string;
  readonly specVersion: string;
  readonly title: string;
}

type HostLearningAttempt = z.infer<typeof hostLearningAttemptRowSchema>;

interface QuestionProjection {
  readonly nodeId: string;
  readonly questionId: string;
  readonly unitId: string | null;
  readonly unitTitle: string | null;
  readonly full: ParsedQuestion;
  readonly public: PublicQuestion;
  readonly snapshotHash: string;
  ref: string;
}

interface ResponseProjection {
  readonly attemptId: string;
  readonly studentId: string;
  readonly deliveryId: string;
  readonly questionId: string;
  readonly no: number;
  readonly answerText: string | null;
  readonly autoCorrect: boolean | null;
  readonly finalCorrect: boolean | null;
  readonly teacherMark: 'correct' | 'wrong' | null;
  readonly teacherComment: string | null;
  readonly question: QuestionProjection;
  readonly activeSec: number | null;
  readonly hintsUsed: number;
  readonly changeCount: number | null;
  readonly time: ReturnType<typeof readQuestionLearning>['time'];
  readonly timeToFirstHintSec: number | null;
  readonly hintDwellSec: number;
  readonly inkEditCount: number;
  readonly fullscreenUsed: boolean;
  readonly offlineShare: number;
  readonly reviewedSolution: boolean | null;
  readonly artifactRef: ArtifactRef | null;
  inkFile?: string;
  evidenceRefs?: string[];
}

interface AttemptProjection {
  readonly run: SnapshotRun;
  readonly attemptId: string;
  readonly studentId: string;
  readonly sourceType: 'assignment' | 'course' | 'wrong';
  readonly assignment: AssignmentProjection | null;
  readonly courseId: string | null;
  readonly courseName: string | null;
  readonly unitId: string | null;
  readonly unitTitle: string | null;
  readonly startedAt: string;
  readonly submittedAt: string;
  readonly status: 'submitted' | 'graded';
  readonly responses: readonly ResponseProjection[];
  readonly scoreAuto: number | null;
  readonly scoreFinal: number | null;
  readonly correctCount: number;
  readonly wrongCount: number;
  readonly pendingCount: number;
  attemptNo: number;
}

function failure(
  status: LearningPackFailure['status'],
  code: LearningPackFailure['code'],
  message: string,
): LearningPackPreparationResult {
  return { ok: false, error: { status, code, message } };
}

function utf8(text: string): Buffer {
  return Buffer.from(text, 'utf8');
}

function jsonFile(value: unknown): Buffer {
  return utf8(`${JSON.stringify(value, null, 2)}\n`);
}

function uniqueInOrder(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function archivedStudentIds(
  db: Database.Database,
  namespaceId: NamespaceId,
): { readonly ok: true; readonly value: ReadonlySet<string> } | { readonly ok: false } {
  const rows = z.array(z.object({ scope_id: z.string(), value_json: z.string() })).parse(
    db.prepare(
      "SELECT scope_id, value_json FROM host_kv_prefs WHERE namespace_id = ? AND pref_key = 'student_meta'",
    ).all(namespaceId),
  );
  const result = new Set<string>();
  for (const row of rows) {
    const meta = studentMetaSchema.safeParse(parseJson(row.value_json));
    if (!meta.success) return { ok: false };
    if (meta.data.archived === true) result.add(row.scope_id);
  }
  return { ok: true, value: result };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

function snapshotHash(question: ParsedQuestion): string {
  return crypto.createHash('sha256').update(canonicalJson(question), 'utf8').digest('hex');
}

function outcomeAsBoolean(outcome: string | undefined): boolean | null {
  if (outcome === 'correct') return true;
  if (outcome === 'incorrect' || outcome === 'partial' || outcome === 'incomplete') return false;
  return null;
}

function answerTextOf(delivery: DeliveryFact): string | null {
  const entry = delivery.entries.find((candidate) => candidate.slotId === 'response') ?? delivery.entries[0];
  if (!entry) return null;
  const payload = entry.payload;
  if (payload.kind === 'explicit_blank') return null;
  if (payload.kind === 'artifact_ref') return '手写作答';
  if (payload.kind === 'reuse_delivery') {
    const frozen = payload.frozenPayload;
    if (!frozen || frozen.kind === 'explicit_blank') return null;
    if (frozen.kind === 'artifact_ref') return '手写作答';
    return Array.isArray(frozen.value) ? frozen.value.join('、') : String(frozen.value);
  }
  return Array.isArray(payload.value) ? payload.value.join('、') : String(payload.value);
}

function artifactRefOf(delivery: DeliveryFact): ArtifactRef | null {
  const payload = delivery.entries.find((entry) => entry.slotId === 'response')?.payload;
  const direct = payload?.kind === 'artifact_ref'
    ? payload.ref
    : payload?.kind === 'reuse_delivery' && payload.frozenPayload?.kind === 'artifact_ref'
      ? payload.frozenPayload.ref
      : undefined;
  return direct ?? null;
}

function historicalEvaluation(
  persisted: Snapshot, run: SnapshotRun, spec: SnapshotSpec, facts: readonly SnapshotFact[], asOfMs: number,
  automaticOnly = false,
) {
  const attemptsByNode: Record<string, AttemptAnchor[]> = {};
  const deliveriesByNode: Record<string, DeliveryFact[]> = {};
  const stateObservationsByNode: Record<string, ObservationFact[]> = {};
  const runStateObservations: ObservationFact[] = [];
  const verdictsByDelivery: Record<string, VerdictFact[]> = {};
  const jointVerdictsByAttempt: Record<string, VerdictFact[]> = {};
  for (const attempt of persisted.attempts) {
    if (attempt.runId === run.anchor.runId && Date.parse(attempt.createdAt) <= asOfMs) {
      (attemptsByNode[attempt.nodeId] ??= []).push(attempt);
    }
  }
  for (const fact of [...facts].sort((a, b) => a.runSeq - b.runSeq)) {
    if (Date.parse(fact.recordedAt) > asOfMs) continue;
    if (fact.kind === 'delivery') (deliveriesByNode[fact.nodeId] ??= []).push(fact);
    else if (fact.kind === 'observation') {
      if (fact.nodeId) (stateObservationsByNode[fact.nodeId] ??= []).push(fact);
      else runStateObservations.push(fact);
    } else if (fact.kind === 'verdict' && (!automaticOnly || fact.lane === 'auto')) {
      if (fact.target.scope === 'slot') (verdictsByDelivery[fact.target.deliveryId] ??= []).push(fact);
      else (jointVerdictsByAttempt[fact.target.attemptId] ??= []).push(fact);
    }
  }
  const publicItems = new Map<string, PublicContentItem>();
  for (const item of persisted.contentItems) {
    if (item.namespaceId !== run.anchor.namespaceId) continue;
    const { restrictedAssets: _restrictedAssets, ...publicItem } = item;
    publicItems.set(`${item.itemId}@${item.version}`, publicItem);
  }
  // Pending-job state is not historical. An absent verdict stays unscored, never a fabricated judgment.
  const snapshot: FactSnapshot = {
    run: run.anchor, attemptsByNode, deliveriesByNode, stateObservationsByNode, runStateObservations,
    verdictsByDelivery, jointVerdictsByAttempt, pendingEvalDeliveryIds: new Set(), now: new Date(asOfMs).toISOString(),
  };
  const input = {
    spec,
    snapshot,
    publicItems,
    actor: {
      namespaceId: run.anchor.namespaceId,
      principalId: run.anchor.learnerId,
      principalKind: 'human' as const,
      auditPurpose: 'learning-pack-historical-rollup',
    },
  };
  return {
    rollup: new DefaultRollupPolicy().evaluateRun(input),
    transition: new DefaultTransitionPolicy().evaluate(input),
  };
}

function hasUnreconstructableJointEvaluation(
  spec: SnapshotSpec,
  facts: readonly SnapshotFact[],
  asOfMs: number,
): boolean {
  const jointNodeIds = new Set(
    spec.nodes.filter((node) => node.nodeEvaluatorDriverId !== undefined).map((node) => node.nodeId),
  );
  if (jointNodeIds.size === 0) return false;

  const factsAtCutoff = facts.filter((fact) => Date.parse(fact.recordedAt) <= asOfMs);
  const deliveriesByAttempt = new Map<string, DeliveryFact[]>();
  for (const fact of factsAtCutoff) {
    if (fact.kind !== 'delivery' || !jointNodeIds.has(fact.nodeId)) continue;
    const deliveries = deliveriesByAttempt.get(fact.attemptId) ?? [];
    deliveries.push(fact);
    deliveriesByAttempt.set(fact.attemptId, deliveries);
  }

  for (const [attemptId, deliveries] of deliveriesByAttempt) {
    const verdicts = factsAtCutoff.filter(
      (fact): fact is VerdictFact =>
        fact.kind === 'verdict' &&
        fact.target.scope === 'attempt_joint' &&
        fact.target.attemptId === attemptId,
    );
    const revokedIds = new Set(
      verdicts.flatMap((verdict) => verdict.action === 'revoke' && verdict.revokedFactId ? [verdict.revokedFactId] : []),
    );
    const latestVerdictWatermark = verdicts.reduce(
      (latest, verdict) =>
        verdict.action === 'assert' && !revokedIds.has(verdict.factId)
          ? Math.max(latest, verdict.target.scope === 'attempt_joint' ? verdict.target.deliveryWatermarkRunSeq : -1)
          : latest,
      -1,
    );
    const latestDeliveryRunSeq = deliveries.reduce((latest, delivery) => Math.max(latest, delivery.runSeq), -1);
    if (latestVerdictWatermark < latestDeliveryRunSeq) return true;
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

function traceOf(
  delivery: DeliveryFact,
  learning: ReturnType<typeof readQuestionLearning>,
  observations: readonly ObservationFact[],
  submittedAt: string,
): Pick<
  ResponseProjection,
  | 'activeSec'
  | 'time'
  | 'hintsUsed'
  | 'changeCount'
  | 'timeToFirstHintSec'
  | 'hintDwellSec'
  | 'inkEditCount'
  | 'fullscreenUsed'
  | 'offlineShare'
  | 'reviewedSolution'
> {
  const hints = observations.filter((fact) => fact.observationType === 'hint');
  const hintIds = new Set(
    hints.map((fact) => {
      const id = fact.meta['scaffoldId'] ?? fact.meta['hintId'];
      return typeof id === 'string' ? id : fact.factId;
    }),
  );
  const hintDwellMs = hints.reduce((sum, fact) => sum + Math.max(0, numberMeta(fact.meta, 'durationMs') ?? 0), 0);
  const inkEditCount = observations.filter((fact) => {
    if (!fact.observationType.startsWith('custom:')) return false;
    const action = fact.meta['action'];
    return action === 'erase' || action === 'undo' || action === 'redo' || action === 'clear';
  }).length;
  const fullscreenUsed = observations.some(
    (fact) => fact.observationType.startsWith('custom:') && booleanMeta(fact.meta, 'fullscreen') === true,
  );
  const offlineDurations = observations
    .map((fact) => ({ duration: numberMeta(fact.meta, 'durationMs'), offline: booleanMeta(fact.meta, 'offline') }))
    .filter((row): row is { duration: number; offline: boolean } => row.duration !== null && row.offline !== null);
  const durationTotal = offlineDurations.reduce((sum, row) => sum + Math.max(0, row.duration), 0);
  const offlineTotal = offlineDurations.reduce(
    (sum, row) => sum + (row.offline ? Math.max(0, row.duration) : 0),
    0,
  );
  const reviewed = observations.some(
    (fact) =>
      fact.observationType === 'review_toggle' &&
      Date.parse(fact.recordedAt) >= Date.parse(submittedAt) &&
      (fact.meta['target'] === 'solution' || fact.meta['solution'] === true),
  );
  return {
    time: learning.time,
    activeSec: learning.time ? learning.time.activeSec : delivery.clientElapsedMs === undefined
      ? null : Math.max(0, Math.round(delivery.clientElapsedMs / 1000)),
    hintsUsed: learning.legacyHintsUsed ?? hintIds.size,
    changeCount: learning.changeCount,
    timeToFirstHintSec: null,
    hintDwellSec: Math.round(hintDwellMs / 1000),
    inkEditCount,
    fullscreenUsed,
    offlineShare: durationTotal > 0 ? Number((offlineTotal / durationTotal).toFixed(4)) : 0,
    reviewedSolution: observations.length === 0 ? null : reviewed,
  };
}

function questionForNode(
  snapshot: Snapshot,
  spec: SnapshotSpec,
  node: SnapshotNode,
  unitBySpec: ReadonlyMap<string, { readonly id: string; readonly title: string }>,
): QuestionProjection | null {
  const itemRef = node.slots.find((slot) => slot.itemRef !== undefined)?.itemRef;
  if (!itemRef) return null;
  const item = snapshot.contentItems.find(
    (candidate) =>
      candidate.namespaceId === spec.namespaceId &&
      candidate.itemId === itemRef.itemId &&
      candidate.version === itemRef.version,
  );
  if (!item) return null;
  const publicResult = questionPublicSchema.safeParse(item.publicPayload);
  const fullResult = questionSchema.safeParse(item.restrictedAssets?.['question']);
  if (!publicResult.success || !fullResult.success) return null;
  const unit = unitBySpec.get(`${spec.specId}@${spec.version}`);
  return {
    nodeId: node.nodeId,
    questionId: fullResult.data.id,
    unitId: unit?.id ?? null,
    unitTitle: unit?.title ?? null,
    full: fullResult.data,
    public: publicResult.data,
    snapshotHash: snapshotHash(fullResult.data),
    ref: '',
  };
}

function projectAttempt(
  db: Database.Database,
  snapshot: Snapshot,
  run: SnapshotRun,
  hostAttempt: HostLearningAttempt,
  spec: SnapshotSpec,
  facts: readonly SnapshotFact[],
  assignment: AssignmentProjection | null,
  courseName: string | null,
  unitBySpec: ReadonlyMap<string, { readonly id: string; readonly title: string }>,
  unitTitleById: ReadonlyMap<string, string>,
  asOfMs: number,
): AttemptProjection | null {
  const deliveries = facts
    .filter((fact): fact is DeliveryFact => fact.kind === 'delivery' && Date.parse(fact.recordedAt) <= asOfMs)
    .sort((left, right) => left.runSeq - right.runSeq);
  const evaluation = historicalEvaluation(snapshot, run, spec, facts, asOfMs);
  const autoRollup = historicalEvaluation(snapshot, run, spec, facts, asOfMs, true).rollup;
  const requiredNodes = spec.nodes.filter(
    (node) =>
      evaluation.transition.nodes[node.nodeId]?.active === true &&
      (node.completionRole === 'required' || node.completionRole === 'conditional_required'),
  );
  const latestByNode = new Map<string, DeliveryFact>();
  for (const delivery of deliveries) latestByNode.set(delivery.nodeId, delivery);
  if (requiredNodes.length === 0 || requiredNodes.some((node) => !latestByNode.has(node.nodeId))) return null;

  const submittedAt = hostAttempt.submitted_at;
  const rollup = evaluation.rollup;
  const responses: ResponseProjection[] = [];
  let autoJudged = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let pendingCount = 0;

  for (const [index, node] of requiredNodes.entries()) {
    const result = rollup.nodes[node.nodeId];
    if (!result) return null;
    const delivery = deliveries.filter(d => d.nodeId === node.nodeId && d.attemptId === result.selectedAttemptId).at(-1);
    if (!delivery) return null;
    const question = questionForNode(snapshot, spec, node, unitBySpec);
    if (!question) return null;
    const manualUnits = result.effective.unitVerdicts.filter(unit => unit.winningLane === 'manual' && !unit.winningIsSelfAuthored);
    const autoCorrect = outcomeAsBoolean(autoRollup.nodes[node.nodeId]?.effective.outcome);
    const finalCorrect = outcomeAsBoolean(result.effective.outcome);
    if (autoCorrect !== null) autoJudged += 1;
    if (finalCorrect === true) correctCount += 1;
    else if (finalCorrect === false) wrongCount += 1;
    else pendingCount += 1;

    const learning = readQuestionLearning(db, { namespaceId: run.anchor.namespaceId, runId: run.anchor.runId, nodeId: node.nodeId });
    const observations = facts.filter(
      (fact): fact is ObservationFact =>
        fact.kind === 'observation' &&
        fact.nodeId === node.nodeId &&
        Date.parse(fact.recordedAt) <= asOfMs,
    );
    const trace = traceOf(delivery, learning, observations, submittedAt);
    const inkRefs = submittedInkRefs(db, { namespaceId: run.anchor.namespaceId, runId: run.anchor.runId, nodeId: node.nodeId }, delivery);
    const directArtifact = artifactRefOf(delivery);
    responses.push({
      attemptId: runIdToUuid(run.anchor.runId),
      studentId: run.anchor.learnerId,
      deliveryId: delivery.factId,
      questionId: question.questionId,
      no: index + 1,
      answerText: answerTextOf(delivery),
      autoCorrect,
      finalCorrect,
      teacherMark: manualUnits.length > 0 && finalCorrect !== null ? finalCorrect ? 'correct' : 'wrong' : null,
      teacherComment: [...new Set(manualUnits.flatMap(unit => unit.rationale ? [unit.rationale] : []))].join('\n') || null,
      question,
      artifactRef: directArtifact && directArtifact.driverId !== 'ownclass.ink' ? directArtifact : inkRefs.length === 1 ? inkRefs[0] ?? null : null,
      ...trace,
    });
  }

  const status = pendingCount === 0 ? 'graded' : 'submitted';
  const unit = unitBySpec.get(`${spec.specId}@${spec.version}`);
  return {
    run,
    attemptId: runIdToUuid(run.anchor.runId),
    studentId: hostAttempt.student_id,
    sourceType: hostAttempt.source_type,
    assignment,
    courseId: hostAttempt.course_id,
    courseName,
    unitId: hostAttempt.unit_id,
    unitTitle: hostAttempt.unit_id === null ? unit?.title ?? null : unitTitleById.get(hostAttempt.unit_id) ?? null,
    startedAt: hostAttempt.started_at,
    submittedAt,
    status,
    responses,
    scoreAuto: autoJudged > 0 && autoRollup.denominator > 0 ? Math.round((autoRollup.numerator / autoRollup.denominator) * 100) : null,
    scoreFinal: status === 'graded' && rollup.denominator > 0 ? Math.round((rollup.numerator / rollup.denominator) * 100) : null,
    correctCount,
    wrongCount,
    pendingCount,
    attemptNo: hostAttempt.attempt_no,
  };
}

function parseLecture(markdown: string): {
  readonly outline: readonly { readonly level: 2 | 3; readonly text: string }[];
  readonly sections: readonly { readonly headingIndex: number; readonly markdown: string }[];
} {
  const lines = markdown.split(/\r?\n/);
  const headings: Array<{ level: 2 | 3; text: string; line: number }> = [];
  for (const [line, value] of lines.entries()) {
    const match = /^(##|###)\s+(.+?)\s*$/.exec(value);
    if (match) headings.push({ level: match[1] === '##' ? 2 : 3, text: match[2]!, line });
  }
  return {
    outline: headings.map(({ level, text }) => ({ level, text })),
    sections: headings.map((heading, index) => ({
      headingIndex: index,
      markdown: lines.slice(heading.line, headings[index + 1]?.line ?? lines.length).join('\n').trimEnd(),
    })),
  };
}

function safeFilenamePart(value: string): string {
  const cleaned = value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return (cleaned || 'item').slice(0, 80);
}

function readInkPng(
  blobDir: string,
  artifactId: string,
  revision: number,
): Buffer | null {
  if (!SAFE_ARTIFACT_ID_RE.test(artifactId) || !Number.isInteger(revision) || revision < 1) return null;
  const root = fs.realpathSync(path.resolve(blobDir));
  const candidate = path.resolve(root, `${artifactId}.r${revision}.png`);
  if (!candidate.startsWith(root + path.sep) || !fs.existsSync(candidate)) return null;
  const stat = fs.lstatSync(candidate);
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  const real = fs.realpathSync(candidate);
  if (!real.startsWith(root + path.sep)) return null;
  return fs.readFileSync(real);
}

function readSafeBlob(blobDir: string, filename: string): Buffer | null {
  const root = fs.realpathSync(path.resolve(blobDir));
  const candidate = path.resolve(root, filename);
  if (!candidate.startsWith(root + path.sep) || !fs.existsSync(candidate)) return null;
  const stat = fs.lstatSync(candidate);
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  const real = fs.realpathSync(candidate);
  if (!real.startsWith(root + path.sep)) return null;
  return fs.readFileSync(real);
}

type InkEvidenceAssetResult =
  | {
      readonly ok: true;
      readonly value: {
        readonly png: Buffer;
        readonly pixelWidth: number;
        readonly pixelHeight: number;
        readonly logicalHeight: number;
      };
    }
  | { readonly ok: false; readonly message: string };

function readInkEvidenceAsset(blobDir: string, ref: ArtifactRef): InkEvidenceAssetResult {
  if (
    ref.driverId !== 'ownclass.ink' ||
    !SAFE_ARTIFACT_ID_RE.test(ref.artifactId) ||
    !Number.isInteger(ref.revision) ||
    ref.revision < 1
  ) {
    return { ok: false, message: '冻结手写 ArtifactRef 无效或驱动不受支持。' };
  }
  const prefix = `${ref.artifactId}.r${ref.revision}`;
  const encoded = readSafeBlob(blobDir, `${prefix}.json.gz`);
  if (!encoded) {
    return { ok: false, message: `冻结手写 Artifact ${ref.artifactId}@r${ref.revision} 不存在。` };
  }
  let payload: unknown;
  try {
    const decoded = zlib.gunzipSync(encoded, { maxOutputLength: 2 * 1024 * 1024 });
    payload = JSON.parse(decoded.toString('utf8')) as unknown;
  } catch {
    return { ok: false, message: `冻结手写 Artifact ${ref.artifactId}@r${ref.revision} 无法校验。` };
  }
  if (computeJcsDigest(payload) !== ref.contentHash) {
    return { ok: false, message: `冻结手写 Artifact ${ref.artifactId}@r${ref.revision} 内容哈希不匹配。` };
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ok: false, message: `冻结手写 Artifact ${ref.artifactId}@r${ref.revision} 内容格式无效。` };
  }
  const expectedPngHash = (payload as Record<string, unknown>)['pngSha256'];
  if (typeof expectedPngHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedPngHash)) {
    return { ok: false, message: `冻结手写 Artifact ${ref.artifactId}@r${ref.revision} 未封存只读 PNG 快照。` };
  }
  const png = readSafeBlob(blobDir, `${prefix}.png`);
  if (!png) {
    return { ok: false, message: `冻结手写 Artifact ${ref.artifactId}@r${ref.revision} 的只读 PNG 快照不存在。` };
  }
  const actualPngHash = crypto.createHash('sha256').update(png).digest('hex');
  if (actualPngHash !== expectedPngHash) {
    return { ok: false, message: `冻结手写 Artifact ${ref.artifactId}@r${ref.revision} 的 PNG 内容哈希不匹配。` };
  }
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (png.byteLength < 24 || !png.subarray(0, pngMagic.byteLength).equals(pngMagic)) {
    return { ok: false, message: `冻结手写 Artifact ${ref.artifactId}@r${ref.revision} 的 PNG 格式无效。` };
  }
  const pixelWidth = png.readUInt32BE(16);
  const pixelHeight = png.readUInt32BE(20);
  if (pixelWidth < 1 || pixelHeight < 1 || pixelWidth > 16_384 || pixelHeight > 16_384) {
    return { ok: false, message: `冻结手写 Artifact ${ref.artifactId}@r${ref.revision} 的 PNG 尺寸无效。` };
  }
  const logicalHeight = Math.max(1, Math.round((pixelHeight * 1000) / pixelWidth));
  if (logicalHeight > 3000) {
    return { ok: false, message: `冻结手写 Artifact ${ref.artifactId}@r${ref.revision} 的 PNG 超出证据纸张范围。` };
  }
  return { ok: true, value: { png, pixelWidth, pixelHeight, logicalHeight } };
}

function projectedDelivery(
  view: ProjectedView,
  nodeId: string,
  deliveryId: string,
): DeliveryFact | null {
  const node = Object.values(view.nodes ?? {}).find((candidate) => candidate.nodeId === nodeId);
  for (const attempt of node?.attempts ?? []) {
    const delivery = attempt.deliveries.find((candidate) => candidate.factId === deliveryId);
    if (delivery) return delivery;
  }
  return null;
}

function renderQuestion(question: QuestionProjection, level: 'stem' | 'answer' | 'solution') {
  const full = question.full;
  const base: Record<string, unknown> = {
    questionId: question.questionId,
    unitId: question.unitId,
    unitTitle: question.unitTitle,
    type: full.type,
    difficulty: full.difficulty,
    knowledge: full.knowledge,
    stemMd: level === 'stem' ? question.public.stemMd : full.stemMd,
  };
  const options = question.public.options;
  if (options !== undefined) base['options'] = options;
  if (level !== 'stem' && full.answers !== undefined) base['answers'] = full.answers;
  if (level === 'solution' && full.solutionMd !== undefined) base['solutionMd'] = full.solutionMd;
  return base;
}

function renderSummaryMarkdown(
  request: LearningPackExportRequest,
  students: readonly StudentProjection[],
  summary: ReturnType<typeof buildSummary>,
  attempts: readonly AttemptProjection[],
  asOf: string,
): string {
  const lines = [
    '# 学情数据包摘要',
    '',
    `- 任务目标：${LEARNING_PACK_GOAL_LABELS[request.goal]}`,
    `- 生成时间：${asOf}`,
    `- 隐私：${request.privacy.anonymize ? '已化名；教师评语仍为原文，可能包含真实姓名' : '包含真实姓名'}`,
    `- 范围内学生：${students.length} 人`,
    '',
  ];
  if (request.modules.questions !== undefined || request.modules.lectures.length > 0) {
    lines.push('## 内容模块', '');
    if (request.modules.questions !== undefined) lines.push(`- 题目层级：${request.modules.questions}`);
    if (request.modules.lectures.length > 0) lines.push(`- 讲义：${request.modules.lectures.length} 篇`);
    lines.push('');
  }
  if (request.modules.responses || request.modules.summaries || request.modules.traces) {
    lines.push(
      '## 作答统计',
      '',
      '| 学生 | 已交卷份数 | 已判题数 | 正确题数 | 待判题数 | 正确率 |',
      '| --- | ---: | ---: | ---: | ---: | ---: |',
    );
    for (const row of summary.students) {
      const safeName = row.name.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
      lines.push(
        `| ${safeName} | ${row.attemptCount} | ${row.judgedCount} | ${row.correctCount} | ${row.pendingCount} | ${row.correctRate === null ? '—' : `${(row.correctRate * 100).toFixed(1)}%`} |`,
      );
    }
    lines.push('', `共 ${attempts.length} 份已交卷作答、${summary.overall.questionCount} 道逐题作答。`, '');
  }
  lines.push(`> ${TEACHER_COMMENT_NOTE}`, '');
  return `${lines.join('\n')}\n`;
}

function buildSummary(students: readonly StudentProjection[], attempts: readonly AttemptProjection[]) {
  const rows = students.map((student) => {
    const own = attempts.filter((attempt) => attempt.studentId === student.id);
    const responses = own.flatMap((attempt) => attempt.responses);
    const judged = responses.filter((response) => response.finalCorrect !== null);
    const correct = judged.filter((response) => response.finalCorrect === true).length;
    const activeSecTotal = responses.reduce((sum, response) => sum + (response.activeSec ?? 0), 0);
    const offlineWeighted = responses.reduce(
      (sum, response) => sum + response.offlineShare * (response.activeSec ?? 0),
      0,
    );
    return {
      studentId: publicStudentId(student.id),
      name: student.name,
      attemptCount: own.length,
      judgedCount: judged.length,
      correctCount: correct,
      pendingCount: responses.length - judged.length,
      selfJudgedCount: 0,
      correctRate: judged.length > 0 ? Number((correct / judged.length).toFixed(4)) : null,
      activeSecTotal,
      offlineShare: activeSecTotal > 0 ? Number((offlineWeighted / activeSecTotal).toFixed(4)) : 0,
    };
  });
  const overallJudged = rows.reduce((sum, row) => sum + row.judgedCount, 0);
  const overallCorrect = rows.reduce((sum, row) => sum + row.correctCount, 0);
  const activeSecTotal = rows.reduce((sum, row) => sum + row.activeSecTotal, 0);
  const offlineWeighted = rows.reduce((sum, row) => sum + row.offlineShare * row.activeSecTotal, 0);
  return {
    students: rows,
    overall: {
      studentCount: students.length,
      attemptCount: attempts.length,
      questionCount: attempts.reduce((sum, attempt) => sum + attempt.responses.length, 0),
      judgedCount: overallJudged,
      correctCount: overallCorrect,
      pendingCount: rows.reduce((sum, row) => sum + row.pendingCount, 0),
      selfJudgedCount: 0,
      correctRate: overallJudged > 0 ? Number((overallCorrect / overallJudged).toFixed(4)) : null,
      activeSecTotal,
      offlineShare: activeSecTotal > 0 ? Number((offlineWeighted / activeSecTotal).toFixed(4)) : 0,
    },
  };
}

function responseJson(response: ResponseProjection): Record<string, unknown> {
  return {
    attemptId: response.attemptId,
    studentId: publicStudentId(response.studentId),
    questionId: response.questionId,
    no: response.no,
    answerText: response.answerText,
    autoCorrect: response.autoCorrect,
    finalCorrect: response.finalCorrect,
    teacherMark: response.teacherMark,
    teacherComment: response.teacherComment,
    ...(response.inkFile === undefined ? {} : { inkFile: response.inkFile }),
  };
}

function summaryJson(attempt: AttemptProjection): Record<string, unknown> {
  return {
    attemptId: attempt.attemptId,
    studentId: publicStudentId(attempt.studentId),
    sourceType: attempt.sourceType,
    assignmentId: attempt.assignment?.id ?? null,
    assignmentTitle: attempt.assignment?.title ?? null,
    courseId: attempt.courseId,
    courseName: attempt.courseName,
    unitId: attempt.unitId,
    unitTitle: attempt.unitTitle,
    attemptNo: attempt.attemptNo,
    isFirst: attempt.attemptNo === 1,
    status: attempt.status,
    startedAt: attempt.startedAt,
    submittedAt: attempt.submittedAt,
    scoreAuto: attempt.scoreAuto,
    scoreFinal: attempt.scoreFinal,
    questionCount: attempt.responses.length,
    correctCount: attempt.correctCount,
    wrongCount: attempt.wrongCount,
    pendingCount: attempt.pendingCount,
    selfJudgedCount: 0,
  };
}

function traceJson(response: ResponseProjection): Record<string, unknown> {
  return {
    attemptId: response.attemptId,
    studentId: publicStudentId(response.studentId),
    questionId: response.questionId,
    activeSec: response.activeSec,
    ...(response.time ? { time: response.time } : {}),
    hintsUsed: response.hintsUsed,
    changeCount: response.changeCount,
    timeToFirstHintSec: response.timeToFirstHintSec,
    hintDwellSec: response.hintDwellSec,
    inkEditCount: response.inkEditCount,
    fullscreenUsed: response.fullscreenUsed,
    offlineShare: response.offlineShare,
    reviewedSolution: response.reviewedSolution,
  };
}

export async function prepareLearningPack(input: {
  readonly handle: RestartableOwnClassKernel;
  readonly db: Database.Database;
  readonly actor: ActorContext;
  readonly namespaceId: NamespaceId;
  readonly request: LearningPackExportRequest;
  readonly generatedAt: string;
  readonly blobDir: string;
}): Promise<LearningPackPreparationResult> {
  const { handle, db, actor, namespaceId, request, generatedAt, blobDir } = input;
  if (
    request.modules.evidence &&
    request.modules.evidencePhases.some((phase) => phase !== 'scratch')
  ) {
    return failure(
      400,
      'VALIDATION_ERROR',
      'Kernel ArtifactRef 证据当前只封存原稿（scratch）；订正与补充稿缺少可验证的历史封存状态，已拒绝导出。',
    );
  }

  const asOf = request.asOf ?? generatedAt;
  const asOfMs = Date.parse(asOf);
  const from = request.scope.days === 'all'
    ? null
    : new Date(asOfMs - request.scope.days * 86_400_000).toISOString();
  const fromMs = from === null ? Number.NEGATIVE_INFINITY : Date.parse(from);

  const allStudents = z.array(studentRowSchema).parse(
    db.prepare(
      'SELECT student_id, display_name, created_at FROM host_students WHERE namespace_id = ? ORDER BY created_at ASC, student_id ASC',
    ).all(namespaceId),
  );
  const studentById = new Map(allStudents.map((row) => [row.student_id, row]));
  const rawIdByPublicId = new Map(allStudents.map(row => [publicStudentId(row.student_id), row.student_id]));
  const requestedStudentIds = request.scope.studentIds === undefined
    ? undefined
    : uniqueInOrder(request.scope.studentIds.map(id => rawIdByPublicId.get(id) ?? id));
  if (requestedStudentIds !== undefined) {
    for (const studentId of requestedStudentIds) {
      if (!studentById.has(studentId)) {
        return failure(404, 'STUDENT_NOT_FOUND', '学生不存在或不属于当前教师。');
      }
    }
  }

  if (request.scope.courseId !== undefined) {
    const course = db.prepare(
      'SELECT 1 FROM host_courses WHERE course_id = ? AND namespace_id = ?',
    ).get(request.scope.courseId, namespaceId);
    if (!course) return failure(404, 'COURSE_NOT_FOUND', '课程不存在或不属于当前教师。');
  }

  const assignmentRows = z.array(assignmentRowSchema).parse(
    db.prepare(
      'SELECT id, course_id, unit_id, spec_id, spec_version, title FROM host_assignments WHERE namespace_id = ?',
    ).all(namespaceId),
  );
  const assignmentById = new Map<string, AssignmentProjection>(
    assignmentRows.map((row) => [
      row.id,
      {
        id: row.id,
        courseId: row.course_id,
        unitId: row.unit_id,
        specId: row.spec_id,
        specVersion: row.spec_version,
        title: row.title,
      },
    ]),
  );
  if (request.scope.assignmentId !== undefined && !assignmentById.has(request.scope.assignmentId)) {
    return failure(404, 'ASSIGNMENT_NOT_FOUND', '作业不存在或不属于当前教师。');
  }

  const hostAttemptRows = z.array(hostLearningAttemptRowSchema).parse(
    db.prepare(
      `SELECT namespace_id, run_id, student_id, source_type, assignment_id, course_id,
              unit_id, started_at, submitted_at, attempt_no, feedback_mode
       FROM host_learning_attempts
       WHERE namespace_id = ? AND submitted_at IS NOT NULL
       ORDER BY submitted_at ASC, run_id ASC`,
    ).all(namespaceId),
  );

  let selectedIds = requestedStudentIds ?? allStudents.map((row) => row.student_id);
  if (request.scope.assignmentId !== undefined) {
    const rosterRows = z.array(z.object({ student_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/) })).parse(
      db.prepare(
        'SELECT student_id FROM host_assignment_students WHERE namespace_id = ? AND assignment_id = ? ORDER BY added_at ASC, student_id ASC',
      ).all(namespaceId, request.scope.assignmentId),
    );
    const roster = new Set(rosterRows.map((row) => row.student_id));
    selectedIds = selectedIds.filter((studentId) => roster.has(studentId));
  }
  const scopedCourseId = request.scope.courseId ?? assignmentById.get(request.scope.assignmentId ?? '')?.courseId;
  if (scopedCourseId !== undefined && scopedCourseId !== null) {
    const memberRows = z.array(z.object({ student_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/) })).parse(
      db.prepare(
        'SELECT student_id FROM host_course_members WHERE course_id = ? AND namespace_id = ?',
      ).all(scopedCourseId, namespaceId),
    );
    const members = new Set(memberRows.map((row) => row.student_id));
    selectedIds = selectedIds.filter((studentId) => members.has(studentId));
  }
  const archivedResult = archivedStudentIds(db, namespaceId);
  if (!archivedResult.ok) {
    return failure(
      400,
      'VALIDATION_ERROR',
      '学生归档元数据 student_meta 格式损坏，无法可靠生成学情数据包。',
    );
  }
  const selectedStudents: StudentProjection[] = selectedIds.map((studentId, index) => {
    const row = studentById.get(studentId)!;
    return {
      id: row.student_id,
      realName: row.display_name,
      name: request.privacy.anonymize ? learningPackAliasOf(index) : row.display_name,
      archived: archivedResult.value.has(row.student_id),
    };
  });
  const selectedStudentSet = new Set(selectedStudents.map((student) => student.id));
  const studentNameById = new Map(selectedStudents.map((student) => [student.id, student.name]));

  const unitRows = z.array(unitRowSchema).parse(
    db.prepare(
      'SELECT id, spec_id, spec_version, title FROM host_library_units WHERE namespace_id = ?',
    ).all(namespaceId),
  );
  const unitBySpec = new Map(
    unitRows.map((row) => [`${row.spec_id}@${row.spec_version}`, { id: row.id, title: row.title }]),
  );
  const unitTitleById = new Map(unitRows.map((row) => [row.id, row.title]));
  const courseRows = z.array(z.object({ course_id: z.string().uuid(), title: z.string().min(1) })).parse(
    db.prepare('SELECT course_id, title FROM host_courses WHERE namespace_id = ?').all(namespaceId),
  );
  const courseNameById = new Map(courseRows.map((row) => [row.course_id, row.title]));

  const { engine } = handle.app.kernel;
  const snapshot = await engine._withWriteLock('__learning_export__', () => engine.exportPersistenceSnapshot());
  const factsByRun = new Map<string, SnapshotFact[]>();
  for (const fact of snapshot.facts) {
    const facts = factsByRun.get(fact.runId) ?? [];
    facts.push(fact);
    factsByRun.set(fact.runId, facts);
  }
  const specByKey = new Map(
    snapshot.compiledSpecs
      .filter((spec) => spec.namespaceId === namespaceId)
      .map((spec) => [`${spec.specId}@${spec.version}`, spec]),
  );

  const runById = new Map<string, SnapshotRun>(
    snapshot.runs
      .filter((run) => run.anchor.namespaceId === namespaceId)
      .map((run) => [run.anchor.runId, run]),
  );
  const attempts: AttemptProjection[] = [];
  for (const hostAttempt of hostAttemptRows) {
    if (!selectedStudentSet.has(hostAttempt.student_id)) continue;
    if (request.scope.assignmentId !== undefined && hostAttempt.assignment_id !== request.scope.assignmentId) continue;
    if (request.scope.courseId !== undefined && hostAttempt.course_id !== request.scope.courseId) continue;
    const submittedMs = Date.parse(hostAttempt.submitted_at);
    if (!Number.isFinite(submittedMs) || submittedMs < fromMs || submittedMs > asOfMs) continue;

    const assignment = hostAttempt.assignment_id === null
      ? null
      : assignmentById.get(hostAttempt.assignment_id) ?? null;
    if (hostAttempt.source_type === 'assignment' && assignment === null) {
      return failure(
        400,
        'VALIDATION_ERROR',
        `作答映射 ${hostAttempt.run_id} 引用的作业不存在于当前教师域，已拒绝导出。`,
      );
    }
    const run = runById.get(hostAttempt.run_id);
    if (!run || run.anchor.learnerId !== hostAttempt.student_id) {
      return failure(
        400,
        'VALIDATION_ERROR',
        `作答映射 ${hostAttempt.run_id} 与 Kernel 运行记录不一致，已拒绝导出。`,
      );
    }
    const spec = specByKey.get(`${run.anchor.specId}@${run.anchor.specVersion}`);
    if (!spec) {
      return failure(
        400,
        'VALIDATION_ERROR',
        `作答 ${hostAttempt.run_id} 的题目快照不可用，已拒绝导出。`,
      );
    }
    const runFacts = factsByRun.get(run.anchor.runId) ?? [];
    if (hasUnreconstructableJointEvaluation(spec, runFacts, asOfMs)) {
      return failure(
        400,
        'VALIDATION_ERROR',
        `作答 ${hostAttempt.run_id} 的历史联合评测 pending 状态未持久化，无法可靠重建最新 delivery watermark；已拒绝导出。`,
      );
    }
    const attempt = projectAttempt(
      db,
      snapshot,
      run,
      hostAttempt,
      spec,
      runFacts,
      assignment,
      hostAttempt.course_id === null ? null : courseNameById.get(hostAttempt.course_id) ?? null,
      unitBySpec,
      unitTitleById,
      asOfMs,
    );
    if (!attempt) {
      return failure(
        400,
        'VALIDATION_ERROR',
        `已交卷作答 ${hostAttempt.run_id} 缺少完整逐题快照或 delivery，已拒绝导出。`,
      );
    }
    attempts.push(attempt);
  }
  attempts.sort((left, right) =>
    left.submittedAt.localeCompare(right.submittedAt) || left.attemptId.localeCompare(right.attemptId),
  );

  const questionsByHash = new Map<string, QuestionProjection>();
  for (const response of attempts.flatMap((attempt) => attempt.responses)) {
    const existing = questionsByHash.get(response.question.snapshotHash);
    if (!existing) questionsByHash.set(response.question.snapshotHash, response.question);
  }
  const questions = [...questionsByHash.values()];
  questions.forEach((question, index) => {
    question.ref = `q${String(index + 1).padStart(3, '0')}`;
  });
  const questionRefByHash = new Map(questions.map((question) => [question.snapshotHash, question.ref]));
  for (const response of attempts.flatMap((attempt) => attempt.responses)) {
    response.question.ref = questionRefByHash.get(response.question.snapshotHash) ?? '';
  }

  const evidenceItems: Array<Record<string, unknown>> = [];
  const evidenceImages: LearningPackPreviewData['evidenceImages'] = [];
  const extraFiles: PackFile[] = [];
  if (request.modules.ink) {
    for (const attempt of attempts) {
      for (const response of attempt.responses) {
        if (!response.artifactRef || response.artifactRef.driverId !== 'ownclass.ink') continue;
        const png = readInkPng(blobDir, response.artifactRef.artifactId, response.artifactRef.revision);
        if (!png) {
          return failure(
            400,
            'VALIDATION_ERROR',
            `题目 ${response.questionId} 勾选了手写 PNG，但对应的只读 PNG 快照不存在；已拒绝导出，未静默丢弃。`,
          );
        }
        const studentName = studentNameById.get(response.studentId) ?? '学生';
        const filePath = `ink/${safeFilenamePart(studentName)}-${safeFilenamePart(response.questionId)}-${attempt.attemptNo}.png`;
        response.inkFile = filePath;
        extraFiles.push({ path: filePath, bytes: png, kind: 'ink', refs: [response.question.ref] });
      }
    }
  }

  if (request.modules.evidence) {
    let evidenceIndex = 0;
    for (const attempt of attempts) {
      const bootstrap = await handle.app.kernel.engine.getAuthorizedRunBootstrap(
        actor,
        attempt.run.anchor.runId,
      );
      if (!bootstrap.ok) {
        return failure(
          400,
          'VALIDATION_ERROR',
          `作答 ${attempt.run.anchor.runId} 不在当前教师的授权投影中，无法导出 evidence。`,
        );
      }
      for (const response of attempt.responses) {
        evidenceIndex += 1;
        const evidenceRef = `e${String(evidenceIndex).padStart(3, '0')}`;
        response.evidenceRefs = [evidenceRef];
        const delivery = projectedDelivery(
          bootstrap.value.view,
          response.question.nodeId,
          response.deliveryId,
        );
        if (!delivery) {
          return failure(
            400,
            'VALIDATION_ERROR',
            `作答 ${attempt.run.anchor.runId} 的历史 delivery ${response.deliveryId} 不在授权 ProjectedView 中，已拒绝导出 evidence。`,
          );
        }
        const projectedRef = artifactRefOf(delivery);
        if (projectedRef === null) {
          if (response.artifactRef !== null) {
            return failure(
              400,
              'VALIDATION_ERROR',
              `作答 ${attempt.run.anchor.runId} 的历史 ArtifactRef 无法从授权投影重建，已拒绝导出 evidence。`,
            );
          }
          evidenceItems.push({
            ref: evidenceRef,
            attemptId: response.attemptId,
            studentId: publicStudentId(response.studentId),
            questionId: response.questionId,
            questionRef: response.question.ref,
            no: response.no,
            phase: 'scratch',
            state: 'not_collected',
            images: [],
          });
          continue;
        }
        if (
          response.artifactRef === null ||
          projectedRef.driverId !== response.artifactRef.driverId ||
          projectedRef.artifactId !== response.artifactRef.artifactId ||
          projectedRef.revision !== response.artifactRef.revision ||
          projectedRef.contentHash !== response.artifactRef.contentHash
        ) {
          return failure(
            400,
            'VALIDATION_ERROR',
            `作答 ${attempt.run.anchor.runId} 的历史 ArtifactRef 与授权投影不一致，已拒绝导出 evidence。`,
          );
        }
        const asset = readInkEvidenceAsset(blobDir, projectedRef);
        if (!asset.ok) return failure(400, 'VALIDATION_ERROR', asset.message);
        const filePath = `evidence/${evidenceRef}-original-0.png`;
        const artifactIdentity = {
          schemaVersion: projectedRef.schemaVersion,
          artifactId: projectedRef.artifactId,
          revision: projectedRef.revision,
          driverId: projectedRef.driverId,
          driverVersion: projectedRef.driverVersion,
          contentHash: projectedRef.contentHash,
          mimeType: projectedRef.mimeType,
        };
        evidenceItems.push({
          ref: evidenceRef,
          attemptId: response.attemptId,
          studentId: publicStudentId(response.studentId),
          questionId: response.questionId,
          questionRef: response.question.ref,
          no: response.no,
          phase: 'scratch',
          state: 'frozen',
          artifactRef: artifactIdentity,
          images: [
            {
              file: filePath,
              spec: 'analysis',
              pageIndex: 0,
              crop: { x: 0, y: 0, width: 1000, height: asset.value.logicalHeight },
              pixelWidth: asset.value.pixelWidth,
              pixelHeight: asset.value.pixelHeight,
              state: 'ready',
            },
          ],
        });
        evidenceImages.push({
          file: filePath,
          ref: evidenceRef,
          phase: 'scratch',
          pageIndex: 0,
          state: 'ready',
          bytes: asset.value.png.byteLength,
        });
        extraFiles.push({
          path: filePath,
          bytes: asset.value.png,
          kind: 'evidence',
          refs: [evidenceRef, response.question.ref],
        });
      }
    }
  }

  const lectureItems: Array<Record<string, unknown>> = [];
  for (const pick of request.modules.lectures) {
    const rowResult = lectureRowSchema.safeParse(
      db.prepare(
        'SELECT id, title, markdown FROM host_library_lectures WHERE id = ? AND namespace_id = ? AND deleted_at IS NULL',
      ).get(pick.lectureId, namespaceId),
    );
    if (!rowResult.success) {
      return failure(404, 'LECTURE_NOT_FOUND', '讲义不存在、已删除或不属于当前教师。');
    }
    const parsed = parseLecture(rowResult.data.markdown);
    const selectedIndexes = new Set(uniqueInOrder(pick.sectionIndexes.map(String)).map(Number));
    lectureItems.push({
      lectureId: rowResult.data.id,
      title: rowResult.data.title,
      outline: parsed.outline,
      sections: parsed.sections.filter((section) => selectedIndexes.has(section.headingIndex)),
    });
  }

  const summary = buildSummary(selectedStudents, attempts);
  const metaModules = {
    lectures: request.modules.lectures.length > 0,
    questions: request.modules.questions ?? null,
    responses: request.modules.responses,
    summaries: request.modules.summaries,
    ink: request.modules.ink,
    traces: request.modules.traces,
  };
  const metaBase = {
    generatedAt,
    goal: request.goal,
    days: request.scope.days,
    from,
    to: asOf,
    anonymized: request.privacy.anonymize,
    modules: metaModules,
    note: TEACHER_COMMENT_NOTE,
  };
  const content =
    request.modules.lectures.length > 0 || request.modules.questions !== undefined
      ? {
          ...(request.modules.lectures.length > 0 ? { lectures: lectureItems } : {}),
          ...(request.modules.questions === undefined
            ? {}
            : { questions: questions.map((question) => renderQuestion(question, request.modules.questions!)) }),
        }
      : undefined;
  const attemptSection =
    request.modules.responses || request.modules.summaries
      ? {
          ...(request.modules.responses
            ? { responses: attempts.flatMap((attempt) => attempt.responses.map(responseJson)) }
            : {}),
          ...(request.modules.summaries ? { summaries: attempts.map(summaryJson) } : {}),
        }
      : undefined;
  const traces = request.modules.traces
    ? { questions: attempts.flatMap((attempt) => attempt.responses.map(traceJson)) }
    : undefined;
  const summarySection = request.modules.responses || request.modules.summaries || request.modules.traces
    ? summary
    : undefined;

  const prompt = renderLearningPackPrompt({
    goal: request.goal,
    lectures: request.modules.lectures.length > 0,
    questionLevel: request.modules.questions ?? null,
    responses: request.modules.responses,
    summaries: request.modules.summaries,
    ink: request.modules.ink,
    traces: request.modules.traces,
    evidence: request.modules.evidence,
    evidencePhases: request.modules.evidencePhases,
    anonymized: request.privacy.anonymize,
    ...(request.customPrompt === undefined ? {} : { customPrompt: request.customPrompt }),
  });
  const summaryMarkdown = renderSummaryMarkdown(request, selectedStudents, summary, attempts, asOf);
  const mapping = request.privacy.anonymize
    ? `${selectedStudents.map((student) => `${student.name} ↔ ${student.realName}`).join('\n')}\n`
    : null;

  const commonFiles: PackFile[] = [
    { path: 'summary.md', bytes: utf8(summaryMarkdown), kind: 'summary', refs: [] },
    { path: 'prompt.md', bytes: utf8(prompt), kind: 'prompt', refs: [] },
    {
      path: 'schema.json',
      bytes: jsonFile(request.packVersion === 2 ? learningPackV2JsonSchema() : learningPackJsonSchema()),
      kind: 'schema',
      refs: [],
    },
    ...(mapping === null
      ? []
      : [{ path: '映射.txt', bytes: utf8(mapping), kind: 'mapping' as const, refs: [] }]),
    ...extraFiles,
  ];

  let pack: unknown;
  if (request.packVersion === 2) {
    const manifestFiles = commonFiles.map((file) => ({
      path: file.path,
      kind: file.kind,
      bytes: file.bytes.byteLength,
      refs: [...file.refs],
    }));
    const v2Responses = attempts.flatMap((attempt) =>
      attempt.responses.map((response) => ({
        ...responseJson(response),
        questionRef: response.question.ref,
        snapshotHash: response.question.snapshotHash,
        ...(response.evidenceRefs === undefined ? {} : { evidenceRefs: [...response.evidenceRefs] }),
      })),
    );
    const v2Content = content === undefined
      ? undefined
      : {
          ...(request.modules.lectures.length > 0 ? { lectures: lectureItems } : {}),
          ...(request.modules.questions === undefined
            ? {}
            : {
                questions: questions.map((question) => ({
                  ...renderQuestion(question, request.modules.questions!),
                  ref: question.ref,
                  present: true,
                  snapshotHash: question.snapshotHash,
                  media: [],
                })),
              }),
        };
    pack = learningPackV2Schema.parse({
      meta: {
        ...metaBase,
        version: 2,
        modules: {
          ...metaModules,
          evidence: request.modules.evidence,
          evidencePhases: request.modules.evidencePhases,
        },
      },
      students: selectedStudents.map((student) => ({
        id: publicStudentId(student.id),
        name: student.name,
        archived: student.archived,
      })),
      ...(v2Content === undefined ? {} : { content: v2Content }),
      ...(attemptSection === undefined
        ? {}
        : {
            attempts: {
              ...(request.modules.responses ? { responses: v2Responses } : {}),
              ...(request.modules.summaries ? { summaries: attempts.map(summaryJson) } : {}),
            },
          }),
      ...(request.modules.evidence ? { evidence: evidenceItems } : {}),
      manifest: {
        files: manifestFiles,
        missing: [],
        contextNotes:
          request.modules.questions === undefined && request.modules.responses
            ? ['题目内容模块未勾选：逐题作答仅携带快照身份，题目上下文未提供。']
            : [],
      },
      ...(traces === undefined ? {} : { traces }),
      ...(summarySection === undefined ? {} : { summary: summarySection }),
    });
  } else {
    pack = learningPackSchema.parse({
      meta: { ...metaBase, version: 1 },
      students: selectedStudents.map((student) => ({
        id: publicStudentId(student.id),
        name: student.name,
        archived: student.archived,
      })),
      ...(content === undefined ? {} : { content }),
      ...(attemptSection === undefined ? {} : { attempts: attemptSection }),
      ...(traces === undefined ? {} : { traces }),
      ...(summarySection === undefined ? {} : { summary: summarySection }),
    });
  }

  const files: LearningPackZipEntry[] = [
    { path: 'pack.json', bytes: jsonFile(pack) },
    ...commonFiles.map(({ path: filePath, bytes }) => ({ path: filePath, bytes })),
  ];
  const previewFiles = files.map((file) => ({ path: file.path, estimatedBytes: file.bytes.byteLength }));
  const totalEstimatedBytes = previewFiles.reduce((sum, file) => sum + file.estimatedBytes, 0);
  const overLimit = totalEstimatedBytes > LEARNING_PACK_MAX_BYTES;
  const preview = {
    files: previewFiles,
    totalEstimatedBytes,
    limitBytes: LEARNING_PACK_MAX_BYTES,
    overLimit,
    hint: overLimit ? '请减少学生数量、取消手写 PNG，或缩短时间范围后重试。' : null,
    asOf,
    evidenceImages,
  } satisfies LearningPackPreviewData;
  return { ok: true, value: { generatedAt, files, preview } };
}
