import type { ActorContext } from '@learning-kernel/core';
import { attemptQuestionPublicSchema } from '@tutor/contract';
import { z } from 'zod';
import { qualifyingAttempts, questionStatistics } from './contract-dto-builders.js';
import { publicStudentId, runIdToUuid } from './portal-primitives.js';
import { projectNamespaceRuns, type ProjectedAttemptRow } from './kernel-read-projections.js';
import type { McpContentDeps } from './mcp-content-types.js';

const page = { limit: z.number().int().min(1).max(100).default(30), offset: z.number().int().min(0).max(100000).default(0) };
const questionIdSchema = z.string().min(1).max(512);
export const teacherQuestionRecordInputSchema = z.object({ studentId: z.uuid(), questionId: questionIdSchema, ...page }).strict();
export const teacherQuestionStatsInputSchema = z.object({
  studentId: z.uuid().optional(), questionId: questionIdSchema.optional(),
  days: z.union([z.number().int().min(1).max(365), z.literal('all')]).default(30), ...page,
}).strict();
const studentSchema = z.object({ student_id: z.string().min(1), display_name: z.string() });

export class McpTeacherLearningError extends Error {}

function sourceKey(attempts: readonly ProjectedAttemptRow[], requested: string): string {
  const questions = attempts.flatMap(attempt => attempt.questions);
  const canonical = questions.find(question => question.questionKey === requested);
  if (canonical) return canonical.questionKey;
  const keys = new Set(questions.filter(question => question.nodeId === requested).map(question => question.questionKey));
  const key = keys.size === 1 ? keys.values().next().value : undefined;
  if (key === undefined) throw new McpTeacherLearningError('QUESTION_NOT_FOUND: 题目不存在、无权访问或定位不唯一；请使用已授权查询返回的 questionId。');
  return key;
}

export class McpTeacherLearningReads {
  constructor(private readonly deps: Pick<McpContentDeps, 'getDb' | 'handle' | 'clock'>) {}

  private async attempts(actor: ActorContext, requestedStudent?: string) {
    if (actor.hostMeta?.['role'] !== 'teacher') throw new McpTeacherLearningError('FORBIDDEN');
    const db = this.deps.getDb();
    const students = z.array(studentSchema).parse(db.prepare('SELECT student_id,display_name FROM host_students WHERE namespace_id=?').all(actor.namespaceId));
    const student = requestedStudent === undefined ? undefined : students.find(row => publicStudentId(row.student_id) === requestedStudent);
    if (requestedStudent !== undefined && !student) throw new McpTeacherLearningError('STUDENT_NOT_FOUND');
    const owned = new Set(students.map(row => row.student_id));
    const projection = await projectNamespaceRuns(this.deps.handle, db, actor, student?.student_id);
    return projection.attempts.filter(attempt => owned.has(attempt.studentId) && attempt.submittedAt !== null);
  }

  async record(actor: ActorContext, raw: unknown) {
    const input = teacherQuestionRecordInputSchema.parse(raw);
    const attempts = await this.attempts(actor, input.studentId);
    const questionId = sourceKey(attempts, input.questionId);
    const matches = attempts.flatMap(attempt => attempt.questions.filter(question => question.questionKey === questionId).map(question => ({ attempt, question })))
      .sort((a, b) => (a.attempt.submittedAt ?? '').localeCompare(b.attempt.submittedAt ?? '') || a.attempt.runId.localeCompare(b.attempt.runId) || a.question.nodeId.localeCompare(b.question.nodeId));
    const rounds = matches.slice(input.offset, input.offset + input.limit).map(({ attempt, question }, index) => ({
      roundOrdinal: input.offset + index + 1,
      studentId: publicStudentId(attempt.studentId), attemptId: runIdToUuid(attempt.runId), runId: attempt.runId, nodeId: question.nodeId,
      source: attempt.source, sourceRevision: question.questionOrigin?.revision ?? null,
      startedAt: attempt.createdAt, submittedAt: attempt.submittedAt, status: attempt.status,
      question: question.question && question.questionRevisionId
        ? attemptQuestionPublicSchema.parse({ ...question.question, questionRevisionId: question.questionRevisionId }) : null,
      deliveries: question.view.attempts?.flatMap(attempt => attempt.deliveries) ?? [],
      feedback: question.view.feedback ?? null, outcome: question.outcome ?? null, activeSec: question.activeSec,
    }));
    return { role: 'teacher', studentId: input.studentId, questionId, total: matches.length,
      nextOffset: input.offset + input.limit < matches.length ? input.offset + input.limit : null, rounds };
  }

  async stats(actor: ActorContext, raw: unknown) {
    const input = teacherQuestionStatsInputSchema.parse(raw);
    const attempts = await this.attempts(actor, input.studentId);
    const questionId = input.questionId === undefined ? undefined : sourceKey(attempts, input.questionId);
    const to = this.deps.clock.nowIso();
    const range = { days: input.days, from: input.days === 'all' ? null : new Date(Date.parse(to) - input.days * 86_400_000).toISOString(), to };
    const statistics = questionStatistics(qualifyingAttempts(attempts, range))
      .filter(row => questionId === undefined || row.questionId === questionId)
      .sort((a, b) => a.questionId.localeCompare(b.questionId));
    const questions = statistics.slice(input.offset, input.offset + input.limit).map(row => {
      const judgedCount = row.correctCount + row.wrongCount;
      const times = [...row.times].sort((a, b) => a - b); const middle = Math.floor(times.length / 2);
      const medianSec = times.length === 0 ? null : times.length % 2 ? times[middle] ?? null : ((times[middle - 1] ?? 0) + (times[middle] ?? 0)) / 2;
      return { questionId: row.questionId, unitId: row.sample.questionOrigin?.unitId ?? null, unitTitle: row.sample.questionOrigin?.unitTitle ?? null,
        question: row.sample.question, submittedCount: row.submittedCount, judgedCount, correctCount: row.correctCount, wrongCount: row.wrongCount,
        pendingCount: row.pendingCount, correctRate: judgedCount > 0 ? Number((row.correctCount / judgedCount).toFixed(4)) : null,
        avgSec: times.length ? times.reduce((sum, value) => sum + value, 0) / times.length : null, medianSec, lastSubmittedAt: row.attempt.submittedAt };
    });
    return { range, studentId: input.studentId ?? null, total: statistics.length,
      nextOffset: input.offset + input.limit < statistics.length ? input.offset + input.limit : null, questions };
  }
}
