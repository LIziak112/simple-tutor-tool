import type { ArtifactRef } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  questionPublicSchema,
  questionSchema,
  type AttemptTime,
  type LearningPackPreviewData,
  type ResponseTime,
} from '@tutor/contract';
import { z } from 'zod';
import type { LearningPackZipEntry } from './learning-pack-zip.js';

const studentIdStringSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);

export const EMPTY_BUFFER = Buffer.alloc(0);
export const OVER_LIMIT_HINT = '请减少学生数量、取消手写 PNG，或缩短时间范围后重试。';

export const studentRowSchema = z.object({
  student_id: studentIdStringSchema,
  display_name: z.string().min(1),
  created_at: z.string().min(1),
});

export const studentIdRowSchema = z.object({ student_id: studentIdStringSchema });

export const assignmentRowSchema = z.object({
  id: z.string().uuid(),
  course_id: z.string().uuid().nullable(),
  unit_id: z.string().nullable(),
  spec_id: z.string().min(1),
  spec_version: z.string().min(1),
  title: z.string().min(1),
});

export const unitRowSchema = z.object({
  id: z.string().min(1),
  spec_id: z.string().min(1),
  spec_version: z.string().min(1),
  title: z.string().min(1),
});

export const courseRowSchema = z.object({ course_id: z.string().uuid(), title: z.string().min(1) });

export const lectureRowSchema = z.object({
  id: z.string().uuid(),
  title: z.string().min(1),
  markdown: z.string(),
});

export const hostLearningAttemptRowSchema = z.object({
  namespace_id: z.string().min(1),
  run_id: z.string().min(1),
  student_id: studentIdStringSchema,
  source_type: z.enum(['assignment', 'course', 'wrong']),
  assignment_id: z.string().uuid().nullable(),
  course_id: z.string().uuid().nullable(),
  unit_id: z.string().nullable(),
  started_at: z.string().min(1),
  submitted_at: z.string().min(1),
  attempt_no: z.number().int().min(1),
  feedback_mode: z.enum(['per_question', 'after_attempt']),
});

export const kvPrefRowSchema = z.object({ scope_id: z.string(), value_json: z.string() });
export const studentMetaSchema = z.object({ archived: z.boolean().optional() }).passthrough();

export const SAFE_ARTIFACT_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
export const TEACHER_COMMENT_NOTE =
  '教师评语按原文导出，可能包含学生真实姓名；化名不会改写教师评语中的文字。';

export type LearningPackBuildMode = 'preview' | 'export';

export interface LearningPackByteBudget {
  usedBytes: number;
  readonly limitBytes: number;
}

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

export interface LearningPackFailureResult {
  readonly ok: false;
  readonly error: LearningPackFailure;
}

export interface PackFile extends LearningPackZipEntry {
  readonly kind: 'summary' | 'prompt' | 'schema' | 'mapping' | 'ink' | 'media' | 'evidence';
  readonly refs: readonly string[];
  readonly estimatedBytes?: number;
}

export interface MissingPackAsset {
  readonly path: string;
  readonly kind: 'media' | 'evidence-image' | 'ink' | 'annotation';
  readonly reason: string;
  readonly refs: readonly string[];
}

export interface PreparedLearningPack {
  readonly generatedAt: string;
  readonly files: readonly LearningPackZipEntry[];
  readonly preview: LearningPackPreviewData;
}

export type LearningPackPreparationResult =
  | { readonly ok: true; readonly value: PreparedLearningPack }
  | LearningPackFailureResult;

export type Snapshot = ReturnType<RestartableOwnClassKernel['app']['kernel']['engine']['exportPersistenceSnapshot']>;
export type SnapshotRun = Snapshot['runs'][number];
export type SnapshotFact = Snapshot['facts'][number];
export type SnapshotSpec = Snapshot['compiledSpecs'][number];
export type SnapshotNode = SnapshotSpec['nodes'][number];
export type DeliveryFact = Extract<SnapshotFact, { readonly kind: 'delivery' }>;
export type ObservationFact = Extract<SnapshotFact, { readonly kind: 'observation' }>;
export type VerdictFact = Extract<SnapshotFact, { readonly kind: 'verdict' }>;
export type ParsedQuestion = z.infer<typeof questionSchema>;
type PublicQuestion = z.infer<typeof questionPublicSchema>;
export type HostLearningAttempt = z.infer<typeof hostLearningAttemptRowSchema>;

export interface UnitSpecSummary {
  readonly id: string;
  readonly title: string;
}

export interface StudentProjection {
  readonly id: string;
  readonly realName: string;
  readonly name: string;
  readonly archived: boolean;
}

export interface AssignmentProjection {
  readonly id: string;
  readonly courseId: string | null;
  readonly unitId: string | null;
  readonly specId: string;
  readonly specVersion: string;
  readonly title: string;
}

export interface QuestionMediaItem {
  readonly src: string;
  readonly present: boolean;
}

export interface QuestionProjection {
  readonly nodeId: string;
  readonly questionId: string;
  readonly unitId: string | null;
  readonly unitTitle: string | null;
  readonly full: ParsedQuestion;
  readonly public: PublicQuestion;
  readonly snapshotHash: string;
  ref: string;
  renderedOverride?: Record<string, unknown>;
  media?: readonly QuestionMediaItem[];
}

export interface ResponseProjection {
  readonly attemptId: string;
  readonly studentId: string;
  readonly deliveryId: string;
  readonly questionId: string;
  readonly no: number;
  readonly answered: boolean;
  readonly answerText: string | null;
  readonly autoCorrect: boolean | null;
  readonly finalCorrect: boolean | null;
  readonly teacherMark: 'correct' | 'wrong' | null;
  readonly teacherComment: string | null;
  readonly question: QuestionProjection;
  readonly activeSec: number | null;
  readonly hintsUsed: number;
  readonly changeCount: number | null;
  readonly time: ResponseTime | undefined;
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

export interface AttemptProjection {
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
  readonly time?: AttemptTime | undefined;
  readonly status: 'submitted' | 'graded';
  readonly responses: readonly ResponseProjection[];
  readonly scoreAuto: number | null;
  readonly scoreFinal: number | null;
  readonly correctCount: number;
  readonly wrongCount: number;
  readonly pendingCount: number;
  attemptNo: number;
}

export function failure(
  status: LearningPackFailure['status'],
  code: LearningPackFailure['code'],
  message: string,
): LearningPackFailureResult {
  return { ok: false, error: { status, code, message } };
}

export function chargeLearningPackBudget(
  budget: LearningPackByteBudget | undefined,
  addBytes: number,
): LearningPackFailureResult | null {
  if (!budget) return null;
  budget.usedBytes += addBytes;
  if (budget.usedBytes > budget.limitBytes) {
    return failure(413, 'EXPORT_TOO_LARGE', `学情数据包超过 50MB 上限，${OVER_LIMIT_HINT}`);
  }
  return null;
}

export function packFileBytes(file: Pick<PackFile, 'bytes' | 'estimatedBytes'>): number {
  return file.estimatedBytes ?? file.bytes.byteLength;
}

export function utf8(text: string): Buffer {
  return Buffer.from(text, 'utf8');
}

export function jsonFile(value: unknown): Buffer {
  return utf8(`${JSON.stringify(value, null, 2)}\n`);
}

export function uniqueInOrder(values: readonly string[]): string[] {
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

export function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function artifactRefOf(delivery: DeliveryFact): ArtifactRef | null {
  const payload = delivery.entries.find((entry) => entry.slotId === 'response')?.payload;
  if (!payload) return null;
  if (payload.kind === 'artifact_ref') return payload.ref;
  if (payload.kind === 'reuse_delivery' && payload.frozenPayload?.kind === 'artifact_ref') {
    return payload.frozenPayload.ref;
  }
  return null;
}
