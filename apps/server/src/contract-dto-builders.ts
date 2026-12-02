import { hasQuestionCorrection } from './host-question-learning.js';
import { formatSubmittedInk, readSubmittedEvidence } from './host-submitted-evidence.js';
/**
 * Canonical `@tutor/contract` DTO Builders for OwnClass v3 Original-Shell Compatibility.
 *
 * Bridges Kernel v2.8 read projections + SQLite host tables to the exact Zod contracts
 * consumed by the inherited `TeacherLayout`, `StudentLayout`, and `AdminLayout` pages.
 */
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { ActorContext } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  AI_PROMPT_SLOTS,
  ANALYTICS_WRONG_ANSWER_TOP_N,
  DEFAULT_QUICK_BUTTONS,
  defaultAiPromptBodyOf,
  dispatchBehavior,
  emptyPublicStructure,
  teacherAttemptListDataSchema,
  questionReviewDataSchema,
  effectiveVerdictOf,
  type QuestionReviewQuery,
  type TeacherAttemptListQuery,
  teacherAttemptDetailDataSchema,
  pendingMarkListDataSchema,
  analyticsOverviewDataSchema,
  analyticsStudentDataSchema,
  analyticsQuestionsDataSchema,
  DEVICE_ID_HEADER,
  DEVICE_INFO_HEADER,
  deviceMergeSchema,
  deviceRegisterSchema,
  deviceRenameSchema,
  deviceSchema,
  type AnalyticsAnomalyQuestion,
  type AnalyticsFocusPoint,
  type AnalyticsQuery,
  type AnalyticsRedoRow,
  type AnalyticsWrongQuestionRow,
  type Device,
  questionAnswersSchema,
  studentAnswerFromScalar,
  type StudentAnswer,
  type AiPromptSlotKey,
} from '@tutor/contract';
import { projectNamespaceRuns, type ProjectedAttemptRow, type ProjectedQuestion } from './kernel-read-projections.js';
import { buildLearningMatrix, summarizeCourseAttempts } from './learning-analytics-matrix.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Deterministic RFC-4122 UUID projection for non-UUID kernel runIds (e.g. 'run_1'). */
export function runIdToUuid(runId: string): string {
  if (UUID_RE.test(runId)) return runId;
  const h = crypto.createHash('sha256').update(`ownclass:run:${runId}`, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}


export function buildAiPromptSettings(
  db: Database.Database,
  namespaceId: string,
  scopeId: string,
  audience: 'teacher' | 'student',
  nowIso: string
): {
  slots: Array<{
    key: AiPromptSlotKey;
    title: string;
    description: string;
    group: 'content-ai' | 'learning-pack' | 'review-pack';
    body: string;
    defaultBody: string;
    isCustom: boolean;
    updatedAt: string;
  }>;
  updatedAt: string;
} {
  let overrides: Record<string, { body: string; updatedAt: string }> = {};
  let groupUpdatedAt = nowIso;
  try {
    const row = db
      .prepare('SELECT value_json, updated_at FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?')
      .get(namespaceId, scopeId, 'ai_prompts_slots') as { value_json: string; updated_at: string } | undefined;
    if (row) {
      groupUpdatedAt = row.updated_at || nowIso;
      const parsed = JSON.parse(row.value_json) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === 'object' && typeof (v as Record<string, unknown>)['body'] === 'string') {
            overrides[k] = {
              body: String((v as Record<string, unknown>)['body']),
              updatedAt: typeof (v as Record<string, unknown>)['updatedAt'] === 'string'
                ? String((v as Record<string, unknown>)['updatedAt'])
                : groupUpdatedAt,
            };
          }
        }
      }
    }
  } catch { /* fallback defaults */ }

  const slots = AI_PROMPT_SLOTS.filter((s) => s.audience === audience).map((s) => {
    const defaultBody = defaultAiPromptBodyOf(s.key);
    const ov = overrides[s.key];
    return {
      key: s.key,
      title: s.title,
      description: s.description,
      group: s.group,
      body: ov ? ov.body : defaultBody,
      defaultBody,
      isCustom: Boolean(ov),
      updatedAt: ov ? ov.updatedAt : groupUpdatedAt,
    };
  });

  return { slots, updatedAt: groupUpdatedAt };
}

export function buildStudentQuickButtons(
  db: Database.Database,
  namespaceId: string,
  studentId: string,
  nowIso: string
): { buttons: readonly unknown[]; updatedAt: string } {
  try {
    const row = db
      .prepare('SELECT value_json, updated_at FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?')
      .get(namespaceId, studentId, 'student_ai_quick_buttons') as { value_json: string; updated_at: string } | undefined;
    if (row) {
      const parsed = JSON.parse(row.value_json) as unknown;
      if (Array.isArray(parsed)) {
        return { buttons: parsed, updatedAt: row.updated_at || nowIso };
      }
      if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>)['buttons'])) {
        return { buttons: (parsed as Record<string, unknown>)['buttons'] as unknown[], updatedAt: row.updated_at || nowIso };
      }
    }
  } catch { /* fallback */ }
  return { buttons: DEFAULT_QUICK_BUTTONS, updatedAt: nowIso };
}

function ensureKvTable(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS host_kv_prefs (
    namespace_id TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    pref_key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (namespace_id, scope_id, pref_key)
  );`);
}

function readStoredDevices(db: Database.Database, namespaceId: string, scopeId: string): Device[] {
  try {
    const row = db
      .prepare('SELECT value_json FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?')
      .get(namespaceId, scopeId, 'registered_devices') as { value_json: string } | undefined;
    if (row) {
      const parsed = JSON.parse(row.value_json) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.flatMap((item) => {
          const v = deviceSchema.safeParse(item);
          return v.success ? [v.data] : [];
        });
      }
    }
  } catch { /* empty */ }
  return [];
}

function writeStoredDevices(db: Database.Database, namespaceId: string, scopeId: string, devices: readonly Device[], nowIso: string): void {
  ensureKvTable(db);
  db.prepare(
    `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
     VALUES (?, ?, 'registered_devices', ?, ?)
     ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(namespaceId, scopeId, JSON.stringify(devices), nowIso);
}

export function buildDeviceList(
  db: Database.Database,
  namespaceId: string,
  scopeId: string,
  nowIso?: string,
  headerGetter?: (name: string) => string | undefined
): { devices: Device[]; unassignedSessionCount: number; currentDeviceId: string | null } {
  const ts = nowIso ?? new Date().toISOString();
  let devices = readStoredDevices(db, namespaceId, scopeId);
  const rawId = headerGetter?.(DEVICE_ID_HEADER)?.trim();
  const rawInfo = headerGetter?.(DEVICE_INFO_HEADER);

  if (rawInfo) {
    try {
      const parsedInfo = deviceRegisterSchema.safeParse(JSON.parse(rawInfo));
      if (parsedInfo.success) {
        const info = parsedInfo.data;
        const autoName = [info.os, info.browser].filter(Boolean).join(' · ') || '当前浏览器';
        const idx = devices.findIndex((d) => d.deviceId === info.deviceId);
        if (idx >= 0) {
          const prev = devices[idx]!;
          devices[idx] = {
            ...prev,
            type: info.type,
            os: info.os ?? prev.os,
            browser: info.browser ?? prev.browser,
            standalone: info.standalone ?? prev.standalone,
            automaticName: autoName,
            displayName: prev.name ?? autoName,
            lastSeenAt: ts,
            activeSessionCount: Math.max(1, prev.activeSessionCount),
          };
        } else {
          devices = [
            {
              deviceId: info.deviceId,
              type: info.type,
              os: info.os ?? null,
              browser: info.browser ?? null,
              standalone: Boolean(info.standalone),
              automaticName: autoName,
              name: null,
              displayName: autoName,
              firstSeenAt: ts,
              lastSeenAt: ts,
              activeSessionCount: 1,
            },
            ...devices,
          ];
        }
        writeStoredDevices(db, namespaceId, scopeId, devices, ts);
      }
    } catch { /* ignore malformed header */ }
  }

  const currentDeviceId =
    rawId && devices.some((d) => d.deviceId === rawId)
      ? rawId
      : devices[0]?.deviceId ?? null;

  return {
    devices,
    unassignedSessionCount: devices.length === 0 ? 1 : 0,
    currentDeviceId,
  };
}

export function renameStoredDevice(
  db: Database.Database,
  namespaceId: string,
  scopeId: string,
  deviceId: string,
  rawBody: unknown,
  nowIso: string
): { ok: true; data: Device } | { ok: false; status: 400 | 404; error: string; message: string } {
  const parsed = deviceRenameSchema.safeParse(rawBody);
  if (!parsed.success) return { ok: false, status: 400, error: 'VALIDATION_ERROR', message: '设备名称格式无效。' };
  const devices = readStoredDevices(db, namespaceId, scopeId);
  const idx = devices.findIndex((d) => d.deviceId === deviceId);
  if (idx < 0) return { ok: false, status: 404, error: 'NOT_FOUND', message: '设备记录不存在。' };
  const cur = devices[idx]!;
  const updated: Device = {
    ...cur,
    name: parsed.data.name,
    displayName: parsed.data.name ?? cur.automaticName,
    lastSeenAt: nowIso,
  };
  devices[idx] = updated;
  writeStoredDevices(db, namespaceId, scopeId, devices, nowIso);
  return { ok: true, data: updated };
}

export function mergeStoredDevices(
  db: Database.Database,
  namespaceId: string,
  scopeId: string,
  sourceId: string,
  rawBody: unknown,
  nowIso: string
): { ok: true; data: Device } | { ok: false; status: 400 | 404; error: string; message: string } {
  const parsed = deviceMergeSchema.safeParse(rawBody);
  if (!parsed.success) return { ok: false, status: 400, error: 'VALIDATION_ERROR', message: '设备合并参数无效。' };
  const targetId = parsed.data.targetDeviceId;
  if (sourceId === targetId) return { ok: false, status: 400, error: 'VALIDATION_ERROR', message: '不能将设备合并到自身。' };
  const devices = readStoredDevices(db, namespaceId, scopeId);
  const src = devices.find((d) => d.deviceId === sourceId);
  const dstIdx = devices.findIndex((d) => d.deviceId === targetId);
  if (!src || dstIdx < 0) return { ok: false, status: 404, error: 'NOT_FOUND', message: '待合并的设备记录不存在。' };
  const dst = devices[dstIdx]!;
  const merged: Device = {
    ...dst,
    firstSeenAt: src.firstSeenAt < dst.firstSeenAt ? src.firstSeenAt : dst.firstSeenAt,
    lastSeenAt: src.lastSeenAt > dst.lastSeenAt ? src.lastSeenAt : dst.lastSeenAt,
    activeSessionCount: dst.activeSessionCount + src.activeSessionCount,
  };
  const next = devices.filter((d) => d.deviceId !== sourceId).map((d) => (d.deviceId === targetId ? merged : d));
  writeStoredDevices(db, namespaceId, scopeId, next, nowIso);
  return { ok: true, data: merged };
}

export function revokeStoredDeviceSessions(
  db: Database.Database,
  namespaceId: string,
  scopeId: string,
  deviceId: string,
  nowIso: string
): { ok: true; data: { revoked: number } } | { ok: false; status: 404; error: string; message: string } {
  const devices = readStoredDevices(db, namespaceId, scopeId);
  const target = devices.find((d) => d.deviceId === deviceId);
  if (!target) return { ok: false, status: 404, error: 'NOT_FOUND', message: '设备记录不存在。' };
  const next = devices.filter((d) => d.deviceId !== deviceId);
  writeStoredDevices(db, namespaceId, scopeId, next, nowIso);
  return { ok: true, data: { revoked: target.activeSessionCount } };
}

const DAY_MS = 86_400_000;

function computeRange(days: AnalyticsQuery['days'], nowIso: string) {
  return { days, from: days === 'all' ? null : new Date(Date.parse(nowIso) - days * DAY_MS).toISOString(), to: nowIso };
}

function weekStartBeijing(iso: string): string | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms + 8 * 3600_000);
  const day = d.getUTCDay();
  const diff = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().slice(0, 10);
}

// Same public alias as the original portal's student list; native IDs remain internal.
export function publicStudentId(id: string): string {
  if (UUID_RE.test(id)) return id;
  const h = crypto.createHash('sha256').update(id, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function studentMatches(attempt: ProjectedAttemptRow, studentId: string | undefined) {
  return studentId === undefined || attempt.studentId === studentId || publicStudentId(attempt.studentId) === studentId;
}

function questionMeta(q: ProjectedQuestion) {
  return {
    type: q.question?.type ?? 'response', difficulty: q.question?.difficulty ?? 3,
    knowledge: q.question?.knowledge ?? [], stemMd: q.question?.stemMd ?? `题目 ${q.nodeId}`,
    ...(q.question?.options ? { options: q.question.options } : {}),
  };
}

function answerText(q: ProjectedQuestion): string | null {
  const payload = q.delivery?.entries[0]?.payload;
  if (payload?.kind !== 'scalar') return null;
  if (typeof payload.value === 'boolean') return payload.value ? '对' : '错';
  const str = typeof payload.value === 'string' ? payload.value.trim() : JSON.stringify(payload.value);
  if (str === 'true') return '对';
  if (str === 'false') return '错';
  if (str.startsWith('{') && str.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(str);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec['finalAnswer'] === 'string') return rec['finalAnswer'].trim() || null;
        if (typeof rec['answer'] === 'string') return rec['answer'].trim() || null;
        if (typeof rec['text'] === 'string') return rec['text'].trim() || null;
        if (typeof rec['value'] === 'boolean') return rec['value'] ? '对' : '错';
        if (typeof rec['index'] === 'number') return String.fromCharCode(65 + rec['index']);
        const idxArr = Array.isArray(rec['indices']) ? rec['indices'] : Array.isArray(rec['indexes']) ? rec['indexes'] : null;
        if (idxArr) {
          const letters = idxArr.filter((n): n is number => typeof n === 'number').map((n) => String.fromCharCode(65 + n));
          return letters.length > 0 ? letters.join('') : null;
        }
        if (Array.isArray(rec['values'])) {
          return rec['values'].map((v) => String(v ?? '')).join('；');
        }
      }
    } catch { /* keep str */ }
  }
  return str || null;
}

function studentAnswer(q: ProjectedQuestion): StudentAnswer | null {
  const payload = q.delivery?.entries[0]?.payload;
  return payload?.kind === 'scalar' && q.question ? studentAnswerFromScalar(q.question.type, payload.value) : null;
}

function releasedAssets(q: ProjectedQuestion) {
  const assets = q.view.feedback?.assets;
  return {
    answers: assets?.['answer'] === undefined ? null : questionAnswersSchema.parse(assets['answer']),
    solutionMd: assets?.['solution'] === undefined ? null : z.string().parse(assets['solution']),
  };
}

function resultCounts(a: ProjectedAttemptRow) {
  return {
    correctCount: a.correctCount, totalCount: a.totalQuestions, pendingCount: a.pendingCount, pendingSelfReviewCount: a.selfReviewPendingCount,
  };
}

export function qualifyingAttempts(attempts: readonly ProjectedAttemptRow[], range: ReturnType<typeof computeRange>, courseId?: string) {
  return attempts.filter(a => a.submittedAt !== null && (!range.from || a.submittedAt >= range.from) && a.submittedAt <= range.to
    && (!courseId || a.source.courseId === courseId) && (a.source.sourceType !== 'course' || a.source.attemptNo === 1));
}

export function questionStatistics(attempts: readonly ProjectedAttemptRow[]) {
  const rows = new Map<string, { questionId: string; submittedCount: number; correctCount: number; wrongCount: number; pendingCount: number; times: number[]; sample: ProjectedQuestion; attempt: ProjectedAttemptRow }>();
  for (const attempt of attempts) {
    for (const question of attempt.questions.filter(q => q.required)) {
      const row = rows.get(question.questionKey) ?? { questionId: question.questionKey, submittedCount: 0, correctCount: 0, wrongCount: 0, pendingCount: 0, times: [], sample: question, attempt };
      row.submittedCount += 1;
      if (question.outcome === 'correct') row.correctCount += 1;
      else if (question.outcome !== undefined) row.wrongCount += 1;
      else if (question.delivery?.entries.length) row.pendingCount += 1;
      if (question.activeSec !== null) row.times.push(question.activeSec);
      rows.set(question.questionKey, row);
    }
  }
  return [...rows.values()];
}

async function projectAnalyticsScope(handle: RestartableOwnClassKernel, db: Database.Database, actor: ActorContext, requestedCourse?: string) {
  const students = z.array(z.object({ student_id: z.string(), display_name: z.string() })).parse(
    db.prepare('SELECT student_id, display_name FROM host_students WHERE namespace_id=? ORDER BY display_name, student_id').all(actor.namespaceId));
  const owned = new Set(students.map(s => s.student_id));
  const projection = await projectNamespaceRuns(handle, db, actor);
  const domainAttempts = projection.attempts.filter(a => a.hostOrigin !== undefined && owned.has(a.studentId));
  const courseId = requestedCourse === undefined ? undefined : z.array(z.object({ course_id: z.string() })).parse(
    db.prepare('SELECT course_id FROM host_courses WHERE namespace_id=?').all(actor.namespaceId))
    .find(row => publicStudentId(row.course_id).toLowerCase() === requestedCourse.toLowerCase())?.course_id ?? requestedCourse;
  const attempts = courseId === undefined ? domainAttempts : domainAttempts.filter(a => a.hostOrigin?.courseId === courseId);
  return { students, attempts, domainAttempts, courseId };
}

type SubmittedAnalyticsAttempt = ProjectedAttemptRow & { readonly submittedAt: string };

function submittedWithin(attempt: ProjectedAttemptRow, range: ReturnType<typeof computeRange>): attempt is SubmittedAnalyticsAttempt {
  return attempt.submittedAt !== null && (range.from === null || attempt.submittedAt >= range.from) && attempt.submittedAt <= range.to;
}

function regularAnalyticsAttempts(attempts: readonly ProjectedAttemptRow[], range: ReturnType<typeof computeRange>) {
  return attempts.filter((a): a is SubmittedAnalyticsAttempt => (a.source.sourceType === 'assignment' || (a.source.sourceType === 'course' && a.source.attemptNo === 1))
    && submittedWithin(a, range));
}

function analyticsRedo(attempts: readonly ProjectedAttemptRow[]): AnalyticsRedoRow[] {
  const units = new Map<string, ProjectedAttemptRow[]>();
  for (const attempt of attempts) {
    const { courseId, unitId, sourceType } = attempt.source;
    if (sourceType !== 'course' || unitId === null) continue;
    const key = JSON.stringify([courseId, unitId]);
    const rows = units.get(key) ?? [];
    rows.push(attempt);
    units.set(key, rows);
  }
  const result: AnalyticsRedoRow[] = [];
  for (const rows of units.values()) {
    const source = rows[0]?.source;
    if (!source?.unitId) continue;
    const { attemptCount, redoCount, firstScore, firstResultCounts, latestSubmittedAt } = summarizeCourseAttempts(rows);
    result.push({ courseId: source.courseId === null ? null : publicStudentId(source.courseId), courseName: source.courseName,
      unitId: source.unitId, unitTitle: source.unitTitle ?? source.unitId,
      attemptCount, redoCount, firstScore, firstResultCounts, latestSubmittedAt });
  }
  return result.sort((a, b) => (b.latestSubmittedAt ?? '').localeCompare(a.latestSubmittedAt ?? '')
    || (a.courseId ?? '').localeCompare(b.courseId ?? '') || a.unitId.localeCompare(b.unitId));
}

interface AnalyticsOccurrence {
  readonly attempt: SubmittedAnalyticsAttempt;
  readonly attemptId: string;
  readonly question: ProjectedQuestion;
}

function compareRecent(a: AnalyticsOccurrence, b: AnalyticsOccurrence) {
  return b.attempt.submittedAt.localeCompare(a.attempt.submittedAt) || b.attemptId.localeCompare(a.attemptId)
    || b.question.nodeId.localeCompare(a.question.nodeId);
}

function analyticsOccurrences(attempts: readonly SubmittedAnalyticsAttempt[]): AnalyticsOccurrence[] {
  return attempts.flatMap(attempt => {
    const attemptId = runIdToUuid(attempt.runId);
    return attempt.questions.filter(question => question.required).map(question => ({ attempt, attemptId, question }));
  }).sort(compareRecent);
}

function analyticsVerdict({ question }: AnalyticsOccurrence) {
  const { teacherMark, selfReview } = question.review;
  return teacherMark ?? selfReview?.verdict
    ?? (question.outcome === undefined ? null : question.outcome === 'correct' ? 'correct' : 'wrong');
}

function analyticsTotals(rows: readonly AnalyticsOccurrence[]) {
  let correctCount = 0;
  let wrongCount = 0;
  let pendingCount = 0;
  let selfJudgedCount = 0;
  for (const row of rows) {
    const verdict = analyticsVerdict(row);
    if (verdict === 'correct') correctCount += 1;
    else if (verdict === 'wrong') wrongCount += 1;
    else pendingCount += 1;
    if (row.question.review.teacherMark === null && row.question.review.selfReview !== null) selfJudgedCount += 1;
  }
  const judgedCount = correctCount + wrongCount;
  return { correctCount, wrongCount, pendingCount, judgedCount, selfJudgedCount,
    correctRate: judgedCount > 0 ? Number((correctCount / judgedCount).toFixed(4)) : null };
}

function questionsBySource(rows: readonly AnalyticsOccurrence[]) {
  const grouped = new Map<string, AnalyticsOccurrence[]>();
  for (const row of rows) {
    const key = row.question.questionKey;
    const group = grouped.get(key) ?? [];
    group.push(row);
    grouped.set(key, group);
  }
  return grouped;
}

function analyticsKnowledge(rows: readonly AnalyticsOccurrence[]) {
  const topics = new Map<string, AnalyticsOccurrence[]>();
  for (const row of rows) {
    const tags = row.question.question?.knowledge;
    for (const knowledge of new Set(tags?.length ? tags : ['未标注知识点'])) {
      const group = topics.get(knowledge) ?? [];
      group.push(row);
      topics.set(knowledge, group);
    }
  }
  return [...topics].map(([knowledge, occurrences]) => ({ knowledge, occurrences, totals: analyticsTotals(occurrences) }))
    .sort((a, b) => b.totals.wrongCount - a.totals.wrongCount || a.knowledge.localeCompare(b.knowledge));
}

function analyticsAnswerText(question: ProjectedQuestion) {
  const answer = studentAnswer(question);
  return answer ? dispatchBehavior(answer, 'teacher-queue', emptyPublicStructure) : null;
}

function analyticsQuestionUnit({ attempt, question }: AnalyticsOccurrence) {
  return { unitId: question.questionOrigin?.unitId ?? attempt.source.unitId,
    unitTitle: question.questionOrigin?.unitTitle ?? attempt.source.unitTitle };
}

function analyticsFocus(rows: readonly AnalyticsOccurrence[]): AnalyticsFocusPoint[] {
  const topics = analyticsKnowledge(rows).filter(row => row.totals.wrongCount > 0).slice(0, 3);
  const points: AnalyticsFocusPoint[] = [];
  for (const topic of topics) {
    const wrongBySource = questionsBySource(topic.occurrences.filter(row => analyticsVerdict(row) === 'wrong'));
    const candidates = [...wrongBySource.values()].flatMap(group => {
      const latest = group[0];
      return latest ? [{ latest, frequency: group.length }] : [];
    });
    candidates.sort((a, b) => b.frequency - a.frequency || compareRecent(a.latest, b.latest));
    const representative = candidates[0]?.latest;
    if (!representative) continue;
    const { attempt, attemptId, question } = representative;
    const { wrongCount, judgedCount, selfJudgedCount, correctRate } = topic.totals;
    points.push({ knowledge: topic.knowledge, wrongCount, judgedCount, selfJudgedCount, correctRate,
      representative: { questionId: question.nodeId, sourceQuestionId: question.questionKey, ...questionMeta(question), attemptId,
        studentId: publicStudentId(attempt.studentId), studentName: attempt.studentName,
        answerText: analyticsAnswerText(question), submittedAt: attempt.submittedAt } });
  }
  return points;
}

function analyticsWrongHistory(rows: readonly AnalyticsOccurrence[]): AnalyticsWrongQuestionRow[] {
  const seen = new Set<string>();
  const wrong: AnalyticsWrongQuestionRow[] = [];
  for (const row of rows) {
    const { attempt, attemptId, question } = row;
    if (analyticsVerdict(row) !== 'wrong' || seen.has(question.questionKey)) continue;
    seen.add(question.questionKey);
    wrong.push({ ...analyticsQuestionUnit(row), ...questionMeta(question), questionId: question.nodeId,
      attemptId, submittedAt: attempt.submittedAt, answerText: analyticsAnswerText(question) });
    if (wrong.length === 200) break;
  }
  return wrong;
}

function analyticsWrongAnswers(rows: readonly AnalyticsOccurrence[]) {
  const counts = new Map<string | null, number>();
  for (const row of rows) {
    const type = row.question.question?.type;
    if (analyticsVerdict(row) !== 'wrong' || (type !== 'choice' && type !== 'fill' && type !== 'multi')) continue;
    const answer = studentAnswer(row.question);
    // Only a blank or a readable answer can be represented in the distribution.
    if (!answer && row.question.delivery?.entries.some(e => e.payload.kind !== 'explicit_blank')) continue;
    const text = answer ? dispatchBehavior(answer, 'teacher-queue', emptyPublicStructure) : null;
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return [...counts].map(([answerText, count]) => ({ answerText, count }))
    .sort((a, b) => b.count - a.count || Number(a.answerText === null) - Number(b.answerText === null)
      || (a.answerText ?? '').localeCompare(b.answerText ?? '')).slice(0, ANALYTICS_WRONG_ANSWER_TOP_N);
}

function timeCohort({ attempt, question }: AnalyticsOccurrence) {
  const time = question.learning.time ?? attempt.time;
  return time ? `${time.metric}:${time.version}` : 'native';
}

function analyticsTimes(rows: readonly AnalyticsOccurrence[]) {
  const cohorts = new Map<string, number[]>();
  for (const row of rows) {
    const seconds = row.question.activeSec;
    if (seconds === null) continue;
    const cohort = timeCohort(row);
    const times = cohorts.get(cohort) ?? [];
    times.push(seconds);
    cohorts.set(cohort, times);
  }
  const statistics = new Map<string, { avgSec: number; medianSec: number }>();
  for (const [cohort, times] of cohorts) {
    times.sort((a, b) => a - b);
    const lower = times[Math.floor((times.length - 1) / 2)];
    const upper = times[Math.floor(times.length / 2)];
    if (lower === undefined || upper === undefined) continue;
    statistics.set(cohort, { avgSec: times.reduce((sum, seconds) => sum + seconds, 0) / times.length, medianSec: (lower + upper) / 2 });
  }
  return statistics;
}

function analyticsAnomalies(rows: readonly AnalyticsOccurrence[], domain: readonly ProjectedAttemptRow[], to: string) {
  const range = computeRange('all', to);
  const submitted = domain.filter(attempt => submittedWithin(attempt, range));
  const references = new Map([...questionsBySource(analyticsOccurrences(submitted))].map(([key, samples]) => [key, analyticsTimes(samples)]));
  const anomalies: Array<{ row: AnalyticsOccurrence; medianSec: number | null; reasons: AnalyticsAnomalyQuestion['reasons'] }> = [];
  for (const row of rows) {
    const { question } = row;
    const { activeSec, hintsUsed } = question;
    const medianSec = references.get(question.questionKey)?.get(timeCohort(row))?.medianSec ?? null;
    const reasons: AnalyticsAnomalyQuestion['reasons'] = [];
    if (activeSec !== null && medianSec !== null && activeSec > 2 * medianSec) reasons.push('slow');
    if (hintsUsed >= 2) reasons.push('hints');
    if (reasons.length > 0) anomalies.push({ row, medianSec, reasons });
  }
  return anomalies;
}

function analyticsAnomalyDetails(anomalies: ReturnType<typeof analyticsAnomalies>): AnalyticsAnomalyQuestion[] {
  return anomalies.map(({ row, medianSec, reasons }) => {
    const { attempt, attemptId, question } = row;
    const { activeSec, hintsUsed } = question;
    const multipleOfMedian = activeSec === null || medianSec === null || medianSec === 0 ? null
      : Number((activeSec / medianSec).toFixed(2));
    return { attemptId, questionId: question.nodeId, ...questionMeta(question),
      activeSec, medianSec, multipleOfMedian, hintsUsed, reasons, submittedAt: attempt.submittedAt,
      ...(question.learning.time ? { time: question.learning.time } : {}) };
  });
}

function analyticsOffline(attempts: readonly ProjectedAttemptRow[]) {
  const activeSecTotal = attempts.reduce((sum, attempt) => sum + attempt.knownActiveSec, 0);
  const offlineSecTotal = attempts.reduce((sum, attempt) => sum + attempt.offlineSecTotal, 0);
  return { activeSecTotal, offlineSecTotal, offlineShare: activeSecTotal > 0 ? Math.min(1, offlineSecTotal / activeSecTotal) : 0 };
}

function analyticsTrend(attempts: readonly SubmittedAnalyticsAttempt[]) {
  const weeks = new Map<string, SubmittedAnalyticsAttempt[]>();
  for (const a of attempts) {
    const week = weekStartBeijing(a.submittedAt);
    if (week === null) continue;
    const rows = weeks.get(week) ?? [];
    rows.push(a);
    weeks.set(week, rows);
  }
  const sortedWeeks = [...weeks.keys()].sort();
  const first = sortedWeeks[0];
  const last = sortedWeeks.at(-1);
  if (first === undefined || last === undefined) return [];
  const trend = [];
  for (let ms = Date.parse(first); ms <= Date.parse(last); ms += 7 * DAY_MS) {
    const weekStart = new Date(ms).toISOString().slice(0, 10);
    const rows = weeks.get(weekStart) ?? [];
    const { correctCount, judgedCount, selfJudgedCount, correctRate } = analyticsTotals(analyticsOccurrences(rows));
    trend.push({ weekStart, attemptCount: rows.length, correctCount, judgedCount, selfJudgedCount, correctRate });
  }
  return trend;
}

export async function buildAnalyticsOverview(
  handle: RestartableOwnClassKernel, db: Database.Database, actor: ActorContext, nowIso: string,
  { days, focusDays, courseId: requestedCourse }: AnalyticsQuery,
) {
  const range = computeRange(days, nowIso);
  const focusFrom = new Date(Date.parse(nowIso) - focusDays * DAY_MS).toISOString();
  const projection = await projectAnalyticsScope(handle, db, actor, requestedCourse);
  const { courseId } = projection;
  const members = courseId === undefined ? null : new Set(z.array(z.object({ student_id: z.string() })).parse(
    db.prepare('SELECT student_id FROM host_course_members WHERE namespace_id=? AND course_id=?').all(actor.namespaceId, courseId))
    .map(s => s.student_id));
  const students = members === null ? projection.students : projection.students.filter(s => members.has(s.student_id));
  const attempts = regularAnalyticsAttempts(projection.attempts, range);
  const focused = regularAnalyticsAttempts(projection.attempts, { ...range, from: focusFrom });
  const focusPoints = analyticsFocus(analyticsOccurrences(focused));
  const { correctCount, judgedCount, selfJudgedCount, correctRate } = analyticsTotals(analyticsOccurrences(attempts));
  const data = {
    range, focusDays,
    matrix: buildLearningMatrix(db, actor.namespaceId, students, projection.attempts, courseId),
    trend: analyticsTrend(attempts), focus: { focusDays, from: focusFrom, points: focusPoints },
    pendingMarkCount: projection.attempts.reduce((n, a) => n + a.pendingCount, 0),
    studentCount: students.length, redoCount: projection.attempts.filter(a =>
      a.source.sourceType === 'course' && a.source.attemptNo > 1 && submittedWithin(a, range)).length,
    offline: analyticsOffline(attempts), overall: { correctCount, judgedCount, selfJudgedCount, correctRate },
  };
  analyticsOverviewDataSchema.parse(data);
  return data;
}

export async function buildAnalyticsStudent(
  handle: RestartableOwnClassKernel, db: Database.Database, actor: ActorContext, studentId: string, studentName: string,
  archived: boolean, nowIso: string, { days, courseId }: AnalyticsQuery,
) {
  const range = computeRange(days, nowIso);
  const projection = await projectAnalyticsScope(handle, db, actor, courseId);
  const studentAttempts = projection.attempts.filter(a => studentMatches(a, studentId));
  const attempts = regularAnalyticsAttempts(studentAttempts, range);
  const rows = analyticsOccurrences(attempts);
  const knowledge = analyticsKnowledge(rows).map(({ knowledge, totals }) => ({ knowledge, ...totals }));
  const { correctCount, judgedCount, pendingCount, selfJudgedCount, correctRate } = analyticsTotals(rows);
  const data = { studentId: publicStudentId(studentId), studentName, archived, range, trend: analyticsTrend(attempts), knowledge,
    totals: { correctCount, judgedCount, pendingCount, selfJudgedCount, correctRate },
    anomalies: analyticsAnomalyDetails(analyticsAnomalies(rows, projection.domainAttempts, nowIso)),
    redo: analyticsRedo(studentAttempts), wrongQuestions: analyticsWrongHistory(rows), offline: analyticsOffline(attempts), lectures: [] };
  analyticsStudentDataSchema.parse(data);
  return data;
}

export async function buildAnalyticsQuestions(
  handle: RestartableOwnClassKernel, db: Database.Database, actor: ActorContext, nowIso: string, { days, courseId }: AnalyticsQuery,
) {
  const range = computeRange(days, nowIso);
  const projection = await projectAnalyticsScope(handle, db, actor, courseId);
  const rows = analyticsOccurrences(regularAnalyticsAttempts(projection.attempts, range));
  const anomalyCounts = new Map<string, number>();
  for (const { row } of analyticsAnomalies(rows, projection.domainAttempts, nowIso)) {
    const key = row.question.questionKey;
    anomalyCounts.set(key, (anomalyCounts.get(key) ?? 0) + 1);
  }
  const questions = [...questionsBySource(rows)].flatMap(([questionId, occurrences]) => {
    const latest = occurrences[0];
    if (!latest) return [];
    // The page has one median field. Use the most recent measured cohort in its window.
    const times = analyticsTimes(occurrences).values().next().value;
    return [{ questionId, ...analyticsQuestionUnit(latest), ...questionMeta(latest.question), submittedCount: occurrences.length,
      ...analyticsTotals(occurrences), avgSec: times?.avgSec ?? null, medianSec: times?.medianSec ?? null,
      anomalyCount: anomalyCounts.get(questionId) ?? 0, wrongAnswers: analyticsWrongAnswers(occurrences), lastSubmittedAt: latest.attempt.submittedAt }];
  });
  const data = { range, questions };
  analyticsQuestionsDataSchema.parse(data);
  return data;
}

function inTimeRange(timestamp: string, from: string | undefined, to: string | undefined) {
  const time = Date.parse(timestamp);
  return (from === undefined || time >= Date.parse(from)) && (to === undefined || time <= Date.parse(to));
}

const reviewCursorSchema = z.tuple([z.string(), z.string(), z.string()]);

export async function buildQuestionReview(
  handle: RestartableOwnClassKernel, db: Database.Database, actor: ActorContext, studentId: string, query: QuestionReviewQuery,
) {
  const { kind, courseId, from, to, limit, cursor } = query;
  const scope = crypto.createHash('sha256').update(JSON.stringify([actor.namespaceId, studentId, kind, courseId, from, to])).digest('hex');
  let after: { lastAt: string; key: string } | undefined;
  if (cursor !== undefined) {
    try {
      if (!/^[A-Za-z0-9_-]{1,1024}$/.test(cursor)) return null;
      const [cursorScope, lastAt, key] = reviewCursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
      if (cursorScope !== scope || !z.iso.datetime().safeParse(lastAt).success) return null;
      after = { lastAt, key };
    } catch { return null; }
  }
  const { attempts } = await projectNamespaceRuns(handle, db, actor, studentId);
  const bySource = new Map<string, { key: string; row: z.infer<typeof questionReviewDataSchema>['questions'][number] }>();
  for (const attempt of attempts) {
    if (courseId !== undefined && attempt.hostOrigin?.courseId !== courseId) continue;
    const lastAt = attempt.submittedAt ?? attempt.createdAt;
    for (const q of attempt.questions) {
      if (!q.question || !q.delivery || !inTimeRange(q.delivery.recordedAt, from, to)) continue;
      const { teacherMark, autoCorrect, selfReview } = q.review;
      const finalCorrect = teacherMark === null ? autoCorrect : teacherMark === 'correct';
      const effectiveVerdict = effectiveVerdictOf(q.outcome === undefined ? autoCorrect : q.outcome === 'correct', teacherMark, selfReview);
      const answered = q.delivery.entries.some(e => e.payload.kind !== 'explicit_blank');
      const hasCorrection = hasQuestionCorrection(db, { namespaceId: actor.namespaceId, runId: attempt.runId, nodeId: q.nodeId });
      const studentFlag = q.learning.studentFlag;
      if (kind === 'wrong' && (!(answered || teacherMark !== null || selfReview !== null) || effectiveVerdict?.value !== false)) continue;
      if (kind === 'unsure' && studentFlag !== 'unsure') continue;
      if (kind === 'corrected' && !hasCorrection) continue;
      const prior = bySource.get(q.questionKey);
      if (prior) {
        prior.row.redoCount += 1;
        continue;
      }
      const { type, difficulty, knowledge, stemMd } = q.question;
      bySource.set(q.questionKey, { key: q.questionKey, row: {
        questionId: q.nodeId, attemptId: runIdToUuid(attempt.runId), type, difficulty, knowledge,
        stemMd: [...stemMd].slice(0, 120).join(''), finalCorrect, effectiveVerdict,
        studentFlag, hasCorrection, hasAiHelp: false, redoCount: 0, lastAt,
      } });
    }
  }
  const order = (a: { lastAt: string; key: string }, b: { lastAt: string; key: string }) =>
    Date.parse(b.lastAt) - Date.parse(a.lastAt) || a.key.localeCompare(b.key);
  const rows = [...bySource.values()].map(({ key, row }) => ({ key, lastAt: row.lastAt, row })).sort(order);
  const remaining = after ? rows.filter(row => order(row, after) > 0) : rows;
  const page = remaining.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = last && remaining.length > limit
    ? Buffer.from(JSON.stringify([scope, last.lastAt, last.key])).toString('base64url') : null;
  return questionReviewDataSchema.parse({ total: rows.length, nextCursor, questions: page.map(({ row }) => row) });
}

type AttemptListFilters = Partial<TeacherAttemptListQuery>;

export async function buildTeacherAttemptCards(handle: RestartableOwnClassKernel, db: Database.Database, actor: ActorContext, filters: AttemptListFilters) {
  const proj = await projectNamespaceRuns(handle, db, actor);
  const matches = proj.attempts.filter(a => studentMatches(a, filters.studentId)
    && (!filters.status || a.status === filters.status) && (!filters.sourceType || a.source.sourceType === filters.sourceType)
    && (!filters.courseId || a.hostOrigin?.courseId === filters.courseId) && (!filters.assignmentId || a.source.assignmentId === filters.assignmentId)
    && (!filters.unitId || (a.source.sourceType === 'course' && a.source.courseId !== null && a.source.unitId === filters.unitId))
    && inTimeRange(a.submittedAt ?? a.createdAt, filters.from, filters.to)
    && inTimeRange(a.createdAt, filters.startedFrom, filters.startedTo));
  const offset = filters.offset ?? 0;
  const page = filters.limit === undefined ? matches.slice(offset) : matches.slice(offset, offset + filters.limit);
  const rows = page.map(a => ({ ...a.source, attemptId: runIdToUuid(a.runId), id: a.runId, runId: a.runId, studentId: publicStudentId(a.studentId), studentName: a.studentName,
    unitCount: a.unitCount, questionCount: a.totalQuestions, status: a.status, scoreAuto: a.scoreAuto, scoreFinal: a.status === 'graded' ? a.score : null,
    correctCount: a.correctCount, wrongCount: a.wrongCount, pendingCount: a.pendingCount, submittedCount: a.answeredCount,
    startedAt: a.createdAt, submittedAt: a.submittedAt, activeSec: a.activeSec, time: a.time, resultCounts: resultCounts(a) }));
  const data = { attempts: rows, total: matches.length };
  teacherAttemptListDataSchema.parse(data);
  return data;
}

export async function buildTeacherAttemptDetail(handle: RestartableOwnClassKernel, db: Database.Database, actor: ActorContext, runId: string) {
  const proj = await projectNamespaceRuns(handle, db, actor);
  const a = proj.attempts.find(r => r.runId === runId || runIdToUuid(r.runId) === runId);
  if (!a) return null;
  const questions = await Promise.all(a.questions.map(async (q, index) => {
    const scope = { namespaceId: actor.namespaceId, runId: a.runId, nodeId: q.nodeId };
    const evidence = await readSubmittedEvidence(handle, db, scope, q.delivery);
    const submitted = a.submittedAt !== null;
    const { autoCorrect, teacherMark, teacherComment, selfReview } = q.review;
    const finalCorrect = !submitted ? null : teacherMark !== null ? teacherMark === 'correct'
      : q.question?.gradingPolicy === 'reference_self' ? autoCorrect : q.outcome === undefined ? null : q.outcome === 'correct';
    return { questionId: q.nodeId,
      ...(a.specId.startsWith('v2_frozen_') && q.questionOrigin ? { frozenSourceRevision: q.questionOrigin.revision } : {}),
      responseId: submitted && q.delivery ? runIdToUuid(q.delivery.factId) : null,
      ...(q.question && q.questionRevisionId ? { publicQuestion: { ...q.question, questionRevisionId: q.questionRevisionId } } : {}),
      no: index + 1, unitId: a.source.unitId ?? a.specId, unitTitle: a.source.unitTitle ?? a.specId, ...questionMeta(q),
      answer: studentAnswer(q), autoCorrect: submitted ? autoCorrect : null, finalCorrect,
      answered: q.delivery?.entries.some(e => e.payload.kind !== 'explicit_blank') ?? false, studentFlag: q.learning.studentFlag,
      teacherMark: submitted ? teacherMark : null, teacherComment: submitted ? teacherComment : null,
      ...(submitted && q.question?.gradingPolicy ? { gradingPolicy: q.question.gradingPolicy, selfReview } : {}), ink: formatSubmittedInk(evidence, scope, runIdToUuid), inkState: evidence.inkState,
      scratchEvidence: evidence.scratchEvidence, hasScratch: evidence.scratchEvidence.state === 'frozen',
      materialIds: [], memoSequences: [], activeSec: q.activeSec, time: q.learning.time,
      hintsUsed: q.view.observations?.filter(o => o.observationType === 'hint').length ?? 0,
      changeCount: q.learning.changeCount,
      ...(submitted ? releasedAssets(q) : {}),
    };
  }));
  const data = { ...a.source, attemptId: runIdToUuid(a.runId), studentId: publicStudentId(a.studentId), studentName: a.studentName,
    status: a.status, scoreAuto: a.scoreAuto, scoreFinal: a.status === 'graded' ? a.score : null, correctCount: a.correctCount,
    wrongCount: a.wrongCount, notDoneCount: a.unansweredCount, pendingCount: a.pendingCount, selfReviewPendingCount: a.selfReviewPendingCount,
    startedAt: a.createdAt, submittedAt: a.submittedAt, activeSec: a.activeSec, time: a.time, resultCounts: resultCounts(a), questions };
  teacherAttemptDetailDataSchema.parse(data);
  return data;
}

export async function buildPendingMarkCards(
  handle: RestartableOwnClassKernel, db: Database.Database, actor: ActorContext, filters: { studentId?: string | undefined },
) {
  const proj = await projectNamespaceRuns(handle, db, actor);
  const marks = proj.pendingMarks.filter(m => studentMatches(m.attempt, filters.studentId)).map(m => ({
    ...m.attempt.source, id: m.id, responseId: runIdToUuid(m.deliveryId), attemptId: runIdToUuid(m.runId), runId: m.runId,
    questionId: m.nodeId, nodeId: m.nodeId, deliveryId: m.deliveryId, slotId: m.slotId, studentId: publicStudentId(m.studentId), studentName: m.studentName,
    ...questionMeta(m.question), answers: releasedAssets(m.question).answers, answerText: answerText(m.question), ink: null, activeSec: m.question.activeSec, time: m.question.learning.time,
    submittedAt: m.submittedAt, hasScratch: false, materialIds: [], memoSequences: [],
    hintsUsed: m.question.view.observations?.filter(o => o.observationType === 'hint').length ?? 0,
    changeCount: m.question.learning.changeCount,
  }));
  const data = { marks };
  pendingMarkListDataSchema.parse(data);
  return data;
}
