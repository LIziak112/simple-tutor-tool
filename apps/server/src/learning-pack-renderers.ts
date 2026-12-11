import {
  LEARNING_PACK_GOAL_LABELS, learningPackSchema, learningPackV2Schema,
  type LearningPackExportRequest,
} from '@tutor/contract';
import { publicStudentId } from './host-crypto-primitives.js';
import {
  packFileBytes, TEACHER_COMMENT_NOTE,
  type AttemptProjection, type MissingPackAsset, type PackFile, type QuestionProjection,
  type ResponseProjection, type StudentProjection,
} from './learning-pack-types.js';

type LearningPackSummary = ReturnType<typeof buildSummary>;

type RenderSummaryMarkdownInput = {
  readonly request: LearningPackExportRequest;
  readonly students: readonly StudentProjection[];
  readonly summary: LearningPackSummary;
  readonly attempts: readonly AttemptProjection[];
  readonly asOf: string;
}

type SerializePackInput = {
  readonly request: LearningPackExportRequest;
  readonly generatedAt: string;
  readonly from: string | null;
  readonly asOf: string;
  readonly students: readonly StudentProjection[];
  readonly attempts: readonly AttemptProjection[];
  readonly questions: readonly QuestionProjection[];
  readonly lectureItems: readonly Record<string, unknown>[];
  readonly evidenceItems: readonly Record<string, unknown>[];
  readonly commonFiles: readonly PackFile[];
  readonly missingAssets?: readonly MissingPackAsset[];
  readonly summary: LearningPackSummary;
}

function definedProps(entries: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));
}

export function renderQuestion(question: QuestionProjection, level: 'stem' | 'answer' | 'solution'): Record<string, unknown> {
  if (question.renderedOverride) return { ...question.renderedOverride };
  const full = question.full;
  const base: Record<string, unknown> = {
    questionId: question.questionId, unitId: question.unitId, unitTitle: question.unitTitle,
    type: full.type, difficulty: full.difficulty, knowledge: full.knowledge,
    stemMd: level === 'stem' ? question.public.stemMd : full.stemMd,
  };
  if (question.public.options !== undefined) base['options'] = question.public.options;
  if (level !== 'stem' && full.answers !== undefined) base['answers'] = full.answers;
  if (level === 'solution' && full.solutionMd !== undefined) base['solutionMd'] = full.solutionMd;
  return base;
}

function buildStudentSummaryRow(student: StudentProjection, attempts: readonly AttemptProjection[]) {
  const own = attempts.filter((attempt) => attempt.studentId === student.id);
  const responses = own.flatMap((attempt) => attempt.responses);
  const actionable = responses.filter((r) => r.answered || r.teacherMark !== null || r.finalCorrect === true);
  const judged = actionable.filter((r) => r.finalCorrect !== null);
  const correct = judged.filter((r) => r.finalCorrect === true).length;
  const activeSecTotal = responses.reduce((sum, r) => sum + (r.activeSec ?? 0), 0);
  const offlineWeighted = responses.reduce((sum, r) => sum + r.offlineShare * (r.activeSec ?? 0), 0);
  return {
    studentId: publicStudentId(student.id), name: student.name, attemptCount: own.length,
    judgedCount: judged.length, correctCount: correct,
    pendingCount: actionable.filter((r) => r.finalCorrect === null).length,
    selfJudgedCount: 0, correctRate: judged.length > 0 ? Number((correct / judged.length).toFixed(4)) : null,
    activeSecTotal, offlineShare: activeSecTotal > 0 ? Number((offlineWeighted / activeSecTotal).toFixed(4)) : 0,
  };
}

export function buildSummary(students: readonly StudentProjection[], attempts: readonly AttemptProjection[]) {
  const rows = students.map((student) => buildStudentSummaryRow(student, attempts));
  const overallJudged = rows.reduce((sum, row) => sum + row.judgedCount, 0);
  const overallCorrect = rows.reduce((sum, row) => sum + row.correctCount, 0);
  const activeSecTotal = rows.reduce((sum, row) => sum + row.activeSecTotal, 0);
  const offlineWeighted = rows.reduce((sum, row) => sum + row.offlineShare * row.activeSecTotal, 0);
  return {
    students: rows,
    overall: {
      studentCount: students.length, attemptCount: attempts.length,
      questionCount: attempts.reduce((sum, a) => sum + a.responses.length, 0),
      judgedCount: overallJudged, correctCount: overallCorrect,
      pendingCount: rows.reduce((sum, row) => sum + row.pendingCount, 0), selfJudgedCount: 0,
      correctRate: overallJudged > 0 ? Number((overallCorrect / overallJudged).toFixed(4)) : null,
      activeSecTotal, offlineShare: activeSecTotal > 0 ? Number((offlineWeighted / activeSecTotal).toFixed(4)) : 0,
    },
  };
}

export function renderSummaryMarkdown(input: RenderSummaryMarkdownInput): string {
  const { request, students, summary, attempts, asOf } = input;
  const privacyDesc = request.privacy.anonymize ? '已化名；教师评语仍为原文，可能包含真实姓名' : '包含真实姓名';
  const lines = [
    '# 学情数据包摘要', '', `- 任务目标：${LEARNING_PACK_GOAL_LABELS[request.goal]}`,
    `- 生成时间：${asOf}`, `- 隐私：${privacyDesc}`, `- 范围内学生：${students.length} 人`, '',
  ];
  if (request.modules.questions !== undefined || request.modules.lectures.length > 0) {
    lines.push('## 内容模块', '');
    if (request.modules.questions !== undefined) lines.push(`- 题目层级：${request.modules.questions}`);
    if (request.modules.lectures.length > 0) lines.push(`- 讲义：${request.modules.lectures.length} 篇`);
    lines.push('');
  }
  if (request.modules.responses || request.modules.summaries || request.modules.traces) {
    lines.push('## 作答统计', '', '| 学生 | 已交卷份数 | 已判题数 | 正确题数 | 待判题数 | 正确率 |', '| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const row of summary.students) {
      const safeName = row.name.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
      const rate = row.correctRate === null ? '—' : `${(row.correctRate * 100).toFixed(1)}%`;
      lines.push(`| ${safeName} | ${row.attemptCount} | ${row.judgedCount} | ${row.correctCount} | ${row.pendingCount} | ${rate} |`);
    }
    lines.push('', `共 ${attempts.length} 份已交卷作答、${summary.overall.questionCount} 道逐题作答。`, '');
  }
  lines.push(`> ${TEACHER_COMMENT_NOTE}`, '');
  return `${lines.join('\n')}\n`;
}

function responseJson(response: ResponseProjection): Record<string, unknown> {
  return {
    ...(response.time ? { time: response.time } : {}),
    attemptId: response.attemptId, studentId: publicStudentId(response.studentId),
    questionId: response.questionId, no: response.no, answerText: response.answerText,
    autoCorrect: response.autoCorrect, finalCorrect: response.finalCorrect,
    teacherMark: response.teacherMark, teacherComment: response.teacherComment,
    ...(response.inkFile === undefined ? {} : { inkFile: response.inkFile }),
  };
}

function summaryJson(attempt: AttemptProjection): Record<string, unknown> {
  return {
    ...(attempt.time ? { time: attempt.time } : {}),
    attemptId: attempt.attemptId, studentId: publicStudentId(attempt.studentId),
    sourceType: attempt.sourceType, assignmentId: attempt.assignment?.id ?? null,
    assignmentTitle: attempt.assignment?.title ?? null, courseId: attempt.courseId,
    courseName: attempt.courseName, unitId: attempt.unitId, unitTitle: attempt.unitTitle,
    attemptNo: attempt.attemptNo, isFirst: attempt.attemptNo === 1, status: attempt.status,
    startedAt: attempt.startedAt, submittedAt: attempt.submittedAt,
    scoreAuto: attempt.scoreAuto, scoreFinal: attempt.scoreFinal,
    questionCount: attempt.responses.length, correctCount: attempt.correctCount,
    wrongCount: attempt.wrongCount, pendingCount: attempt.pendingCount, selfJudgedCount: 0,
  };
}

function traceJson(response: ResponseProjection): Record<string, unknown> {
  return {
    attemptId: response.attemptId, studentId: publicStudentId(response.studentId),
    questionId: response.questionId, activeSec: response.activeSec,
    ...(response.time ? { time: response.time } : {}),
    hintsUsed: response.hintsUsed, changeCount: response.changeCount,
    timeToFirstHintSec: response.timeToFirstHintSec, hintDwellSec: response.hintDwellSec,
    inkEditCount: response.inkEditCount, fullscreenUsed: response.fullscreenUsed,
    offlineShare: response.offlineShare, reviewedSolution: response.reviewedSolution,
  };
}

function serializeQuestionItem(q: QuestionProjection, level: 'stem' | 'answer' | 'solution', isV2: boolean) {
  const rendered = renderQuestion(q, level);
  return isV2
    ? { ...rendered, ref: q.ref, present: true, snapshotHash: q.snapshotHash, media: q.media ? [...q.media] : [] }
    : rendered;
}

function serializeResponseItem(r: ResponseProjection, isV2: boolean): Record<string, unknown> {
  if (!isV2) return responseJson(r);
  return definedProps({
    ...responseJson(r), questionRef: r.question.ref, snapshotHash: r.question.snapshotHash,
    evidenceRefs: r.evidenceRefs ? [...r.evidenceRefs] : undefined,
  });
}

function buildPackContentSection(input: SerializePackInput, isV2: boolean): Record<string, unknown> | undefined {
  const level = input.request.modules.questions;
  const section = definedProps({
    lectures: input.request.modules.lectures.length > 0 ? input.lectureItems : undefined,
    questions: level === undefined ? undefined : input.questions.map((q) => serializeQuestionItem(q, level, isV2)),
  });
  return Object.keys(section).length > 0 ? section : undefined;
}

function buildPackAttemptSection(input: SerializePackInput, isV2: boolean): Record<string, unknown> | undefined {
  const { request, attempts } = input;
  const section = definedProps({
    responses: request.modules.responses ? attempts.flatMap((a) => a.responses.map((r) => serializeResponseItem(r, isV2))) : undefined,
    summaries: request.modules.summaries ? attempts.map(summaryJson) : undefined,
  });
  return Object.keys(section).length > 0 ? section : undefined;
}

function buildV2Manifest(
  request: LearningPackExportRequest,
  commonFiles: readonly PackFile[],
  missingAssets: readonly MissingPackAsset[],
) {
  const missingQuestionContext = request.modules.questions === undefined && request.modules.responses;
  return {
    files: commonFiles.map((f) => ({ path: f.path, kind: f.kind, bytes: packFileBytes(f), refs: [...f.refs] })),
    missing: missingAssets.map((m) => ({ path: m.path, kind: m.kind, reason: m.reason, refs: [...m.refs] })),
    contextNotes: missingQuestionContext ? ['题目内容模块未勾选：逐题作答仅携带快照身份，题目上下文未提供。'] : [],
  };
}

export function serializeLearningPack(input: SerializePackInput): unknown {
  const { request, generatedAt, from, asOf, students, attempts, evidenceItems, commonFiles, missingAssets = [], summary } = input;
  const isV2 = request.packVersion === 2;
  const metaModules = {
    lectures: request.modules.lectures.length > 0, questions: request.modules.questions ?? null,
    responses: request.modules.responses, summaries: request.modules.summaries,
    ink: request.modules.ink, traces: request.modules.traces,
  };
  const metaBase = {
    generatedAt, goal: request.goal, days: request.scope.days, from, to: asOf,
    anonymized: request.privacy.anonymize, modules: metaModules, note: TEACHER_COMMENT_NOTE,
  };
  const hasStats = [request.modules.responses, request.modules.summaries, request.modules.traces].some(Boolean);
  const shared = definedProps({
    students: students.map((s) => ({ id: publicStudentId(s.id), name: s.name, archived: s.archived })),
    content: buildPackContentSection(input, isV2),
    attempts: buildPackAttemptSection(input, isV2),
    traces: request.modules.traces ? { questions: attempts.flatMap((a) => a.responses.map(traceJson)) } : undefined,
    summary: hasStats ? summary : undefined,
  });
  if (!isV2) return learningPackSchema.parse({ meta: { ...metaBase, version: 1 }, ...shared });
  return learningPackV2Schema.parse({
    meta: { ...metaBase, version: 2, modules: { ...metaModules, evidence: request.modules.evidence, evidencePhases: request.modules.evidencePhases } },
    ...shared,
    ...definedProps({ evidence: request.modules.evidence ? evidenceItems : undefined }),
    manifest: buildV2Manifest(request, commonFiles, missingAssets),
  });
}
