import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { resolveActorFromCookies } from '@ownclass/plugins';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { ActorContext, ActorOpaqueId, Clock } from '@learning-kernel/core';
import type { SqliteCognitiveStore } from '@ownclass/cognitive-core';
import type { SqliteAuthorityStore } from '@ownclass/authority-store';
import { reportCreateRequestSchema, reportDetailSchema, reportSummarySchema } from '@tutor/contract';
import { publicStudentId } from './host-crypto-primitives.js';
import { parseStudentArchivedJson } from './host-stagec-kv.js';
import type { SqliteSessionStore } from './sqlite-session-store.js';
import { principalIdSchema } from './mcp-auth.js';

const prefix = 'learning-report:';
const studentSchema = z.object({ student_id: principalIdSchema, display_name: z.string() });
const storedSchema = z.discriminatedUnion('state', [
  z.object({ kind: z.literal('learning-report-v1'), state: z.literal('published'), author: principalIdSchema, report: reportDetailSchema }),
  z.object({ kind: z.literal('learning-report-v1'), state: z.literal('deleted') }),
]);

function warnInvalidReportTranscript(namespaceId: string, transcriptId: string): void {
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'learning_report_record_invalid',
      namespaceId,
      transcriptId,
    }),
  );
}

export class ReportError extends Error {
  constructor(readonly code: 'STUDENT_NOT_FOUND' | 'REPORT_NOT_FOUND' | 'FORBIDDEN', readonly status: 403 | 404) { super(code); }
}
type ReportServiceDeps = {
  readonly getDb: () => Database.Database;
  readonly cognitiveStore: SqliteCognitiveStore;
  readonly authorityStore: SqliteAuthorityStore;
  readonly clock: Clock;
  readonly resolveActorOpaqueId: (actor: ActorContext) => ActorOpaqueId;
}
export class ReportService {
  constructor(private readonly deps: ReportServiceDeps) {}
  students(actor: ActorContext, includeArchived = true) {
    const records = z.array(studentSchema.extend({ value_json: z.string().nullable() })).parse(this.deps.getDb().prepare(`
      SELECT s.student_id,s.display_name,p.value_json FROM host_students s
      LEFT JOIN host_kv_prefs p ON p.namespace_id=s.namespace_id AND p.scope_id=s.student_id AND p.pref_key='student_meta'
      WHERE s.namespace_id=? ORDER BY s.created_at,s.student_id`).all(actor.namespaceId));
    const rows = records.flatMap(row => {
      const archived = parseStudentArchivedJson(row.value_json, {
        namespaceId: actor.namespaceId,
        studentId: row.student_id,
      });
      return !includeArchived && archived ? [] : [studentSchema.parse(row)];
    });
    return actor.hostMeta?.['role'] === 'teacher' ? rows : rows.filter(row => row.student_id === actor.principalId);
  }
  student(actor: ActorContext, requested?: string) {
    const isTeacher = actor.hostMeta?.['role'] === 'teacher';
    const candidates = this.students(actor, isTeacher && requested !== undefined);
    const student = requested ? candidates.find(row => row.student_id === requested || publicStudentId(row.student_id) === requested) : candidates.length === 1 ? candidates[0] : undefined;
    if (!student) throw new ReportError('STUDENT_NOT_FOUND', 404);
    return student;
  }
  private subject(actor: ActorContext, studentId: string) {
    return this.deps.resolveActorOpaqueId({ ...actor, principalId: principalIdSchema.parse(studentId), learnerId: principalIdSchema.parse(studentId) });
  }
  create(actor: ActorContext, raw: unknown) {
    if (actor.hostMeta?.['role'] !== 'teacher') throw new ReportError('FORBIDDEN', 403);
    const input = reportCreateRequestSchema.strict().parse(raw);
    const student = this.student(actor, input.studentId);
    const report = reportDetailSchema.parse({ ...input, studentId: publicStudentId(student.student_id), id: randomUUID(), source: 'mcp', createdAt: this.deps.clock.nowIso() });
    this.deps.cognitiveStore.saveChatTranscript({
      transcriptId: prefix + report.id, namespaceId: actor.namespaceId, learnerOpaqueId: this.subject(actor, student.student_id),
      originErasureSeq: this.deps.authorityStore.getLatestErasureSeq() + 1,
      content: storedSchema.parse({ kind: 'learning-report-v1', state: 'published', author: actor.principalId, report }), createdAt: report.createdAt,
    });
    return reportSummarySchema.parse(report);
  }
  list(actor: ActorContext, studentId?: string) {
    const student = this.student(actor, studentId);
    const records = this.deps.cognitiveStore.listChatTranscriptRecords(actor.namespaceId, this.subject(actor, student.student_id), prefix);
    return {
      reports: records
        .flatMap(record => {
          const parsed = storedSchema.safeParse(record.content);
          if (!parsed.success) {
            warnInvalidReportTranscript(actor.namespaceId, record.transcriptId);
            return [];
          }
          const stored = parsed.data;
          if (stored.state === 'deleted' || (actor.hostMeta?.['role'] === 'teacher' && stored.author !== actor.principalId)) return [];
          const summary = reportSummarySchema.safeParse(stored.report);
          if (!summary.success) {
            warnInvalidReportTranscript(actor.namespaceId, record.transcriptId);
            return [];
          }
          return [summary.data];
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)),
    };
  }
  private find(actor: ActorContext, reportId: string) {
    if (!z.uuid().safeParse(reportId).success) throw new ReportError('REPORT_NOT_FOUND', 404);
    const isTeacher = actor.hostMeta?.['role'] === 'teacher';
    for (const student of this.students(actor, isTeacher)) {
      const opaque = this.subject(actor, student.student_id);
      const record = this.deps.cognitiveStore.getChatTranscript(actor.namespaceId, opaque, prefix + reportId);
      if (!record) continue;
      const parsed = storedSchema.safeParse(record.content);
      if (!parsed.success) {
        warnInvalidReportTranscript(actor.namespaceId, prefix + reportId);
        continue;
      }
      const stored = parsed.data;
      if (stored.state === 'deleted' || (isTeacher && stored.author !== actor.principalId)) continue;
      return { report: stored.report, opaque };
    }
    throw new ReportError('REPORT_NOT_FOUND', 404);
  }
  detail(actor: ActorContext, reportId: string) { return this.find(actor, reportId).report; }
  delete(actor: ActorContext, reportId: string) {
    if (actor.hostMeta?.['role'] !== 'teacher') throw new ReportError('FORBIDDEN', 403);
    const found = this.find(actor, reportId);
    // Replacing the authoritative content removes the body without bypassing recovery or subject erasure.
    this.deps.cognitiveStore.saveChatTranscript({ transcriptId: prefix + reportId, namespaceId: actor.namespaceId, learnerOpaqueId: found.opaque,
      originErasureSeq: this.deps.authorityStore.getLatestErasureSeq() + 1, createdAt: found.report.createdAt,
      content: { kind: 'learning-report-v1', state: 'deleted' },
    });
    return { deleted: true };
  }
}

export function mountReportRoutes(deps: { app: Hono; reports: ReportService; sessionStore: SqliteSessionStore; clock: Clock }): void {
  const { app, reports, sessionStore, clock } = deps;
  function respond(c: Context, portal: 'teacher' | 'student', operation: (actor: NonNullable<ReturnType<typeof resolveActorFromCookies>>) => unknown) {
    const actor = resolveActorFromCookies({ cookieHeader: c.req.header('cookie'), portal, nowIso: clock.nowIso(), sessions: { findByToken: token => sessionStore.findByToken(token, clock.nowIso()) } });
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '需要登录。' }, 401);
    try { return c.json({ ok: true, data: operation(actor) }); }
    catch (error) {
      if (error instanceof ReportError) return c.json({ ok: false, error: error.code, message: error.code === 'STUDENT_NOT_FOUND' ? '学生不存在。' : '报告不存在。' }, error.status);
      throw error;
    }
  }
  app.get('/api/teacher/students/:id/reports', c => respond(c, 'teacher', actor => reports.list(actor, c.req.param('id'))));
  app.get('/api/teacher/reports/:id', c => respond(c, 'teacher', actor => reports.detail(actor, c.req.param('id'))));
  app.delete('/api/teacher/reports/:id', c => respond(c, 'teacher', actor => {
    reports.delete(actor, c.req.param('id'));
    return null;
  }));
  app.get('/api/student/reports', c => respond(c, 'student', actor => reports.list(actor)));
  app.get('/api/student/reports/:id', c => respond(c, 'student', actor => reports.detail(actor, c.req.param('id'))));
}
