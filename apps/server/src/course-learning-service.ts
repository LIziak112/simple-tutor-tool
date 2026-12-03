import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { lintDocument } from '@tutor/md-dsl';
import {
  KERNEL_ID_PATTERN,
  type ActorContext,
  type ActorOpaqueId,
  type Clock,
  type OperationId,
  type PrincipalId,
  type RunId,
  type SpecId,
  type SpecVersion,
} from '@learning-kernel/core';
import { publicStudentId, runIdToUuid } from './contract-dto-builders.js';
import { projectNamespaceRuns } from './kernel-read-projections.js';
import { orderLearningAttempts, summarizeCourseAttempts } from './learning-analytics-matrix.js';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  courseItemDataSchema,
  courseProgressDataSchema,
  courseStudentViewDataSchema,
  type CourseItemUpdateRequest,
  type LessonRestartRequest,
  studentCourseDetailDataSchema,
  studentCourseListDataSchema,
  studentLectureDetailSchema,
  studentLectureListDataSchema,
  kernelAssignmentAttemptSchema,
  lessonLandingDataSchema,
  type StudentCourseItem,
  type StudentUnitAttemptSummary,
} from '@tutor/contract';

export class CourseLearningError extends Error {
  constructor(
    readonly code:
      | 'COURSE_ACCESS_DENIED'
      | 'NOT_FOUND'
      | 'ATTEMPT_NOT_FOUND'
      | 'COURSE_INCOMPLETE'
      | 'COURSE_NOT_SUBMITTED'
      | 'ALREADY_SUBMITTED'
      | 'LESSON_RESTART_STALE'
      | 'UNAUTHORIZED'
      | 'VALIDATION_ERROR',
    message: string,
    readonly status: 403 | 404 | 409 | 422,
  ) {
    super(message);
  }
}

const fail = (
  code: CourseLearningError['code'],
  message: string,
  status: CourseLearningError['status'],
): never => {
  throw new CourseLearningError(code, message, status);
};

const courseRowSchema = z.object({
  course_id: z.string().uuid(),
  title: z.string().min(1),
  description: z.string(),
  created_at: z.string().min(1),
});

const courseItemRowSchema = z.object({
  id: z.string().uuid(),
  item_type: z.enum(['section', 'lecture', 'unit']),
  ref_id: z.string(),
  title: z.string().min(1),
  sort_order: z.number().int().min(0),
  visible: z.number().int().min(0).max(1),
  created_at: z.string().min(1),
});

const lectureRowSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['lecture', 'lesson']),
  title: z.string().min(1),
  markdown: z.string().min(1),
  deleted_at: z.string().nullable(),
  updated_at: z.string().min(1),
});

const kernelIdSchema = z.string().min(1).max(128).regex(KERNEL_ID_PATTERN);
const runIdSchema = kernelIdSchema.transform((value) => value as RunId);
const specIdSchema = kernelIdSchema.transform((value) => value as SpecId);
const principalIdSchema = kernelIdSchema.transform((value) => value as PrincipalId);
const operationIdSchema = kernelIdSchema.transform((value) => value as OperationId);
const specVersionSchema = z.string().max(64).regex(
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
).transform((value) => value as SpecVersion);

const unitRowSchema = z.object({
  id: z.string().min(1),
  spec_id: specIdSchema,
  spec_version: specVersionSchema,
  title: z.string().min(1),
  topic: z.string(),
  question_count: z.number().int().min(0),
  markdown: z.string().min(1),
  deleted_at: z.string().nullable(),
  updated_at: z.string(),
});

const attemptRowSchema = z.object({
  namespace_id: z.string().min(1),
  run_id: runIdSchema,
  student_id: principalIdSchema,
  source_type: z.literal('course'),
  assignment_id: z.null(),
  course_id: z.string().uuid(),
  unit_id: z.string().min(1),
  attempt_no: z.number().int().min(1),
  feedback_mode: z.enum(['after_attempt', 'per_question']),
  started_at: z.string().min(1),
  submitted_at: z.string().nullable(),
});

export const courseDirectoryOrderSql = 'c.sort_order ASC, c.title COLLATE BINARY ASC, c.course_id ASC';
const courseMetaSchema = z.object({ archivedAt: z.string().nullable().optional() });
const studentMetaSchema = z.object({ archived: z.boolean().optional() });
const parentMapSchema = z.record(z.string().uuid(), z.string().uuid().nullable());
const prefRowSchema = z.object({ value_json: z.string() });

type CourseRow = z.infer<typeof courseRowSchema>;
type LectureRow = z.infer<typeof lectureRowSchema>;
type UnitRow = z.infer<typeof unitRowSchema>;
type AttemptRow = z.infer<typeof attemptRowSchema>;
type CourseUnitContext = {
  readonly course: CourseRow;
  readonly unit: UnitRow;
};
type LessonContext = CourseUnitContext & {
  readonly lecture: LectureRow;
};

interface VisibleItem {
  readonly raw: z.infer<typeof courseItemRowSchema>;
  readonly lecture?: LectureRow | undefined;
  readonly unit?: UnitRow | undefined;
}

function parseStoredJson<T>(raw: string, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(raw) as unknown);
}

function digest(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export class CourseLearningService {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly getDb: () => Database.Database,
    private readonly handle: RestartableOwnClassKernel,
    private readonly clock: Clock,
    private readonly recordOrigin?: ((run: {
      readonly runId: RunId;
      readonly namespaceId: ActorContext['namespaceId'];
      readonly learnerOpaqueId: ActorOpaqueId;
    }) => void) | undefined,
  ) {
    this.ensureSchema();
  }

  ensureSchema(): void {
    this.getDb().exec(`
      CREATE TABLE IF NOT EXISTS host_course_attempt_sources (
        namespace_id TEXT NOT NULL,
        run_id TEXT PRIMARY KEY,
        course_id TEXT NOT NULL,
        unit_id TEXT NOT NULL,
        lecture_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS host_lesson_redo_operations (
        namespace_id TEXT NOT NULL, student_id TEXT NOT NULL, operation_id TEXT NOT NULL,
        previous_run_id TEXT NOT NULL, next_run_id TEXT NOT NULL,
        PRIMARY KEY(namespace_id, student_id, operation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_lesson_redo_previous
        ON host_lesson_redo_operations(namespace_id, student_id, previous_run_id);
      CREATE INDEX IF NOT EXISTS idx_hcas_course_unit
        ON host_course_attempt_sources(namespace_id, course_id, unit_id);
    `);
  }

  private async exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(operation);
    this.locks.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.locks.get(key) === pending) this.locks.delete(key);
    }
  }

  private pref<T>(namespaceId: string, scopeId: string, key: string, schema: z.ZodType<T>, fallback: T): T {
    const raw = this.getDb()
      .prepare('SELECT value_json FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?')
      .get(namespaceId, scopeId, key);
    if (!raw) return fallback;
    const row = prefRowSchema.parse(raw);
    return parseStoredJson(row.value_json, schema);
  }

  private studentArchived(namespaceId: string, studentId: string): boolean {
    return this.pref(namespaceId, studentId, 'student_meta', studentMetaSchema, {}).archived === true;
  }

  private courseArchived(namespaceId: string, courseId: string): boolean {
    const meta = this.pref(namespaceId, courseId, 'course_meta', courseMetaSchema, {});
    return typeof meta.archivedAt === 'string';
  }

  private findCourse(namespaceId: string, courseId: string): CourseRow | undefined {
    const raw = this.getDb()
      .prepare('SELECT course_id, title, description, created_at FROM host_courses WHERE namespace_id = ? AND course_id = ?')
      .get(namespaceId, courseId);
    return raw ? courseRowSchema.parse(raw) : undefined;
  }

  private member(namespaceId: string, courseId: string, studentId: string): boolean {
    return !!this.getDb()
      .prepare('SELECT 1 FROM host_course_members WHERE namespace_id = ? AND course_id = ? AND student_id = ?')
      .get(namespaceId, courseId, studentId);
  }

  private authorizedCourse(actor: ActorContext, courseId: string): CourseRow {
    const course = this.findCourse(actor.namespaceId, courseId);
    if (!course) return fail('NOT_FOUND', '课程不存在。', 404);
    if (this.studentArchived(actor.namespaceId, actor.principalId) || this.courseArchived(actor.namespaceId, courseId) || !this.member(actor.namespaceId, courseId, actor.principalId)) {
      return fail('COURSE_ACCESS_DENIED', '当前学生无权访问该课程。', 403);
    }
    return course;
  }

  private lecture(namespaceId: string, id: string): LectureRow | undefined {
    const raw = this.getDb()
      .prepare('SELECT id, kind, title, markdown, deleted_at, updated_at FROM host_library_lectures WHERE namespace_id = ? AND id = ?')
      .get(namespaceId, id);
    return raw ? lectureRowSchema.parse(raw) : undefined;
  }

  private unit(namespaceId: string, id: string): UnitRow | undefined {
    const raw = this.getDb()
      .prepare('SELECT id, spec_id, spec_version, title, topic, question_count, markdown, deleted_at, updated_at FROM host_library_units WHERE namespace_id = ? AND id = ?')
      .get(namespaceId, id);
    return raw ? unitRowSchema.parse(raw) : undefined;
  }

  private catalogRows(namespaceId: string, courseId: string) {
    return z.array(courseItemRowSchema).parse(this.getDb().prepare(
      `SELECT id,item_type,ref_id,title,sort_order,visible,created_at FROM host_course_items
       WHERE namespace_id=? AND course_id=? ORDER BY sort_order,created_at,id`,
    ).all(namespaceId, courseId));
  }

  private itemState(namespaceId: string, raw: z.infer<typeof courseItemRowSchema>) {
    const lecture = raw.item_type === 'lecture' ? this.lecture(namespaceId, raw.ref_id) : undefined;
    const unit = raw.item_type === 'unit' ? this.unit(namespaceId, raw.ref_id) : undefined;
    const publishAt = this.pref(namespaceId, raw.id, 'course_item_publish_at', z.iso.datetime().nullable(), null);
    const resource = lecture ?? unit;
    const status = raw.item_type !== 'section' && (!resource || resource.deleted_at !== null) ? 'deleted'
      : unit?.question_count === 0 ? 'no-questions'
      : raw.visible !== 1 ? 'hidden'
      : publishAt !== null && Date.parse(publishAt) > Date.parse(this.clock.nowIso()) ? 'scheduled' : 'visible';
    return { lecture, unit, resource, publishAt, status } as const;
  }

  private visibleItems(namespaceId: string, courseId: string): VisibleItem[] {
    const rows = this.catalogRows(namespaceId, courseId);
    const parents = this.parentMap(namespaceId, courseId);
    const items = new Map(rows.map(raw => [raw.id, { raw, ...this.itemState(namespaceId, raw) }]));
    return [...items.values()].filter(item => {
      const seen = new Set<string>();
      let current: typeof item | undefined = item;
      while (current !== undefined && current.status === 'visible' && !seen.has(current.raw.id)) {
        seen.add(current.raw.id);
        const parent = parents[current.raw.id];
        if (parent == null) return true;
        current = items.get(parent);
      }
      return false;
    });
  }

  teacherCatalog(namespaceId: string, courseId: string) {
    const parents = this.parentMap(namespaceId, courseId);
    return this.catalogRows(namespaceId, courseId).map(raw => {
      const { unit, resource, publishAt, status } = this.itemState(namespaceId, raw);
      return courseItemDataSchema.parse({
        id: raw.id, parentId: parents[raw.id] ?? null, kind: raw.item_type, itemType: raw.item_type,
        refId: raw.item_type === 'section' ? null : raw.ref_id, title: raw.title,
        order: raw.sort_order, visible: raw.visible === 1, publishAt, status,
        questionCount: unit?.question_count ?? null, resourceUpdatedAt: resource?.updated_at ?? null,
        createdAt: raw.created_at,
      });
    });
  }

  updateCatalogItem(actor: ActorContext, id: string, input: CourseItemUpdateRequest) {
    const db = this.getDb();
    return db.transaction(() => {
      const target = z.object({ course_id: z.string(), item_type: z.string() }).optional().parse(
        db.prepare('SELECT course_id,item_type FROM host_course_items WHERE namespace_id=? AND id=?').get(actor.namespaceId, id),
      );
      if (!target) return fail('NOT_FOUND', '课程条目不存在。', 404);
      if (input.title !== undefined && target.item_type !== 'section') return fail('VALIDATION_ERROR', '只能修改分节标题。', 422);
      db.prepare('UPDATE host_course_items SET visible=COALESCE(?,visible), title=COALESCE(?,title) WHERE namespace_id=? AND id=?')
        .run(input.visible === undefined ? null : Number(input.visible), input.title ?? null, actor.namespaceId, id);
      if (input.publishAt !== undefined) {
        db.prepare(`INSERT INTO host_kv_prefs(namespace_id,scope_id,pref_key,value_json,updated_at)
          VALUES (?,?,'course_item_publish_at',?,?) ON CONFLICT(namespace_id,scope_id,pref_key)
          DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`)
          .run(actor.namespaceId, id, JSON.stringify(input.publishAt), this.clock.nowIso());
      }
      const receipt = this.teacherCatalog(actor.namespaceId, target.course_id).find(item => item.id === id);
      if (!receipt) throw new Error('课程条目更新后无法读取。');
      return receipt;
    })();
  }

  teacherStudentView(namespaceId: string, courseId: string, studentId: string, studentName: string) {
    if (!this.findCourse(namespaceId, courseId)) return null;
    const courseArchived = this.courseArchived(namespaceId, courseId);
    const studentArchived = this.studentArchived(namespaceId, studentId);
    const isMember = this.member(namespaceId, courseId, studentId);
    const parents = this.parentMap(namespaceId, courseId);
    const visible = courseArchived || studentArchived || !isMember ? [] : this.visibleItems(namespaceId, courseId);
    return courseStudentViewDataSchema.parse({ studentId: publicStudentId(studentId), studentName, courseArchived, studentArchived, isMember,
      items: visible.map(({ raw, unit, lecture }) => ({
        id: raw.id, parentId: parents[raw.id], kind: raw.item_type, refId: raw.item_type === 'section' ? null : raw.ref_id,
        title: unit?.title ?? lecture?.title ?? raw.title, order: raw.sort_order,
      })),
    });
  }

  async teacherProgress(actor: ActorContext, courseId: string, members: readonly { studentId: string; displayName: string; archived: boolean }[]) {
    const units = this.visibleItems(actor.namespaceId, courseId).flatMap(({ unit, raw }) =>
      unit ? [{ unitId: unit.id, title: unit.title, order: raw.sort_order }] : []);
    const { attempts } = await projectNamespaceRuns(this.handle, this.getDb(), actor);
    const course = attempts.filter(row => row.source.sourceType === 'course' && row.source.courseId === courseId);
    const cells = members.flatMap(member => units.flatMap(unit => {
      const rows = course.filter(row => publicStudentId(row.studentId) === member.studentId && row.source.unitId === unit.unitId);
      if (rows.length === 0) return [];
      const { submitted, latest, firstScore, firstResultCounts, latestSubmittedAt } = summarizeCourseAttempts(rows);
      const scoreOf = (row: (typeof rows)[number]) => row.status === 'graded' ? row.score : null;
      const best = submitted.reduce<(typeof rows)[number] | undefined>((top, row) => {
        const score = scoreOf(row);
        return score !== null && (top === undefined || score > (scoreOf(top) ?? -1)) ? row : top;
      }, undefined);
      const resultOf = (row: (typeof rows)[number] | undefined) => row ? {
        correctCount: row.correctCount, totalCount: row.totalQuestions, pendingCount: row.pendingCount,
        pendingSelfReviewCount: row.selfReviewPendingCount,
      } : null;
      return [{
        studentId: member.studentId, unitId: unit.unitId, count: rows.length, submittedCount: submitted.length,
        firstScore, firstResultCounts, latestScore: latest ? scoreOf(latest) : null,
        latestResultCounts: resultOf(latest), bestScore: best ? scoreOf(best) : null, bestResultCounts: resultOf(best),
        pendingCount: submitted.reduce((sum, row) => sum + row.pendingCount, 0), latestSubmittedAt,
        history: orderLearningAttempts(rows).reverse().map(row => ({
          attemptId: runIdToUuid(row.runId), attemptNo: row.source.attemptNo, status: row.status, score: scoreOf(row),
          ...(row.submittedAt !== null ? { resultCounts: resultOf(row) } : {}), submittedAt: row.submittedAt,
        })),
      }];
    }));
    return courseProgressDataSchema.parse({ courseId, members, units, cells });
  }

  private linkedToLecture(unit: UnitRow, lecture: LectureRow): boolean {
    const parsed = lintDocument(unit.markdown).parsed;
    return parsed?.units.some((candidate) => candidate.lectureTitle === lecture.title) === true;
  }

  private parentMap(namespaceId: string, courseId: string): Readonly<Record<string, string | null>> {
    return this.pref(namespaceId, courseId, 'course_item_parents', parentMapSchema, {});
  }

  private attempts(namespaceId: string, studentId: string, courseId: string, unitId: string): AttemptRow[] {
    return z.array(attemptRowSchema).parse(
      this.getDb()
        .prepare(
          `SELECT namespace_id, run_id, student_id, source_type, assignment_id, course_id,
                  unit_id, attempt_no, feedback_mode, started_at, submitted_at
           FROM host_learning_attempts
           WHERE namespace_id = ? AND student_id = ? AND source_type = 'course'
             AND assignment_id IS NULL AND course_id = ? AND unit_id = ?
           ORDER BY attempt_no ASC`,
        )
        .all(namespaceId, studentId, courseId, unitId),
    );
  }

  private async attemptSummary(actor: ActorContext, courseId: string, unitId: string): Promise<StudentUnitAttemptSummary | null> {
    const rows = this.attempts(actor.namespaceId, actor.principalId, courseId, unitId);
    if (rows.length === 0) return null;

    const submitted: Array<{ readonly row: AttemptRow; readonly score: number | null; readonly pending: number }> = [];
    for (const row of rows) {
      if (row.submitted_at === null) continue;
      const projected = await this.handle.app.kernel.engine.getView(actor, row.run_id);
      if (!projected.ok) throw new Error(projected.error.message);
      const summary = projected.value.summary;
      const score = summary && summary.denominator > 0
        ? Math.round((summary.numerator / summary.denominator) * 100)
        : null;
      const pending = summary?.breakdown.pendingEval
        ?? Object.values(projected.value.nodes ?? {}).filter((node) => node.hasPendingEval).length;
      submitted.push({ row, score, pending });
    }
    const scores = submitted.flatMap((entry) => entry.score === null ? [] : [entry.score]);
    return {
      count: rows.length,
      submittedCount: submitted.length,
      hasDraft: rows.some((row) => row.submitted_at === null),
      firstScore: submitted[0]?.score ?? null,
      latestScore: submitted.at(-1)?.score ?? null,
      bestScore: scores.length > 0 ? Math.max(...scores) : null,
      pendingCount: submitted.reduce((sum, entry) => sum + entry.pending, 0),
    };
  }

  private async projectCourseItem(actor: ActorContext, courseId: string, item: VisibleItem): Promise<StudentCourseItem> {
    const parents = this.parentMap(actor.namespaceId, courseId);
    const parentId = parents[item.raw.id];
    if (item.raw.item_type === 'section') {
      return {
        id: item.raw.id,
        ...(parentId !== undefined ? { parentId } : {}),
        kind: 'section',
        docKind: null,
        refId: null,
        title: item.raw.title,
        order: item.raw.sort_order,
        questionCount: null,
        attempt: null,
      };
    }
    if (item.raw.item_type === 'lecture' && item.lecture) {
      return {
        id: item.raw.id,
        ...(parentId !== undefined ? { parentId } : {}),
        kind: 'lecture',
        docKind: item.lecture.kind,
        refId: item.lecture.id,
        title: item.lecture.title,
        order: item.raw.sort_order,
        questionCount: null,
        attempt: null,
      };
    }
    if (item.raw.item_type === 'unit' && item.unit) {
      return {
        id: item.raw.id,
        ...(parentId !== undefined ? { parentId } : {}),
        kind: 'unit',
        docKind: null,
        refId: item.unit.id,
        title: item.unit.title,
        order: item.raw.sort_order,
        questionCount: item.unit.question_count,
        attempt: await this.attemptSummary(actor, courseId, item.unit.id),
      };
    }
    throw new Error('可见课程条目缺少对应资源。');
  }

  async listCourses(actor: ActorContext) {
    if (this.studentArchived(actor.namespaceId, actor.principalId)) return studentCourseListDataSchema.parse({ courses: [] });
    const rows = z.array(courseRowSchema).parse(
      this.getDb()
        .prepare(
          `SELECT c.course_id, c.title, c.description, c.created_at
           FROM host_courses c
           INNER JOIN host_course_members m
             ON m.namespace_id = c.namespace_id AND m.course_id = c.course_id
           WHERE c.namespace_id = ? AND m.student_id = ?
           ORDER BY ${courseDirectoryOrderSql}`,
        )
        .all(actor.namespaceId, actor.principalId),
    );
    const courses = rows
      .filter((course) => !this.courseArchived(actor.namespaceId, course.course_id))
      .map((course) => {
        const items = this.visibleItems(actor.namespaceId, course.course_id);
        const visibleUnits = items.filter((item) => item.raw.item_type === 'unit' && item.unit);
        const completedRows = z.array(z.object({ unit_id: z.string() })).parse(
          this.getDb()
            .prepare(
              `SELECT DISTINCT unit_id FROM host_learning_attempts
               WHERE namespace_id = ? AND student_id = ? AND source_type = 'course'
                 AND assignment_id IS NULL AND course_id = ? AND submitted_at IS NOT NULL`,
            )
            .all(actor.namespaceId, actor.principalId, course.course_id),
        );
        const completed = new Set(completedRows.map((row) => row.unit_id));
        return {
          id: course.course_id,
          name: course.title,
          description: course.description || null,
          visibleLectureCount: items.filter((item) => item.raw.item_type === 'lecture').length,
          visibleUnitCount: visibleUnits.length,
          completedUnitCount: visibleUnits.filter((item) => item.unit && completed.has(item.unit.id)).length,
        };
      });
    return studentCourseListDataSchema.parse({ courses });
  }

  async courseDetail(actor: ActorContext, courseId: string) {
    const course = this.authorizedCourse(actor, courseId);
    const visible = this.visibleItems(actor.namespaceId, courseId);
    const items = await Promise.all(visible.map((item) => this.projectCourseItem(actor, courseId, item)));
    return studentCourseDetailDataSchema.parse({
      id: course.course_id,
      name: course.title,
      description: course.description || null,
      items,
    });
  }

  private availableCourseContexts(actor: ActorContext): Array<{ readonly course: CourseRow; readonly items: VisibleItem[] }> {
    if (this.studentArchived(actor.namespaceId, actor.principalId)) return [];
    const courses = z.array(courseRowSchema).parse(
      this.getDb()
        .prepare(
          `SELECT c.course_id, c.title, c.description, c.created_at
           FROM host_courses c
           INNER JOIN host_course_members m
             ON m.namespace_id = c.namespace_id AND m.course_id = c.course_id
           WHERE c.namespace_id = ? AND m.student_id = ?
           ORDER BY c.created_at ASC, c.course_id ASC`,
        )
        .all(actor.namespaceId, actor.principalId),
    );
    return courses
      .filter((course) => !this.courseArchived(actor.namespaceId, course.course_id))
      .map((course) => ({ course, items: this.visibleItems(actor.namespaceId, course.course_id) }));
  }

  listLectures(actor: ActorContext) {
    const contexts = this.availableCourseContexts(actor);
    const groups = contexts.flatMap(({ course, items }) => {
      const lectureItems = items.filter((item): item is VisibleItem & { readonly lecture: LectureRow } => item.raw.item_type === 'lecture' && item.lecture !== undefined);
      if (lectureItems.length === 0) return [];
      const summaries = lectureItems.map((item) => {
        const linkedUnit = items.find((candidate) => candidate.unit && this.linkedToLecture(candidate.unit, item.lecture));
        return {
          id: item.lecture.id,
          kind: item.lecture.kind,
          title: item.lecture.title,
          topic: linkedUnit?.unit?.topic || null,
          updatedAt: item.lecture.updated_at,
        };
      });
      return [{ courseId: course.course_id, courseName: course.title, lectures: summaries }];
    });
    const union = new Map<string, (typeof groups)[number]['lectures'][number]>();
    for (const group of groups) {
      for (const lecture of group.lectures) {
        if (!union.has(lecture.id)) union.set(lecture.id, lecture);
      }
    }
    return studentLectureListDataSchema.parse({ lectures: [...union.values()], courses: groups });
  }

  lectureDetail(actor: ActorContext, lectureId: string, courseId?: string | undefined) {
    let course: CourseRow;
    let items: VisibleItem[];
    if (courseId !== undefined) {
      course = this.authorizedCourse(actor, courseId);
      items = this.visibleItems(actor.namespaceId, courseId);
    } else {
      const context = this.availableCourseContexts(actor).find(({ items: candidates }) =>
        candidates.some((item) => item.lecture?.id === lectureId),
      );
      if (!context) return fail('NOT_FOUND', '讲义不存在或尚未开放。', 404);
      course = context.course;
      items = context.items;
    }
    const visibleLecture = items.find((item) => item.lecture?.id === lectureId)?.lecture;
    if (!visibleLecture) return fail('NOT_FOUND', '讲义不存在或尚未开放。', 404);
    const companionUnits = visibleLecture.kind === 'lesson'
      ? []
      : items.flatMap((item) => item.unit && this.linkedToLecture(item.unit, visibleLecture)
        ? [{ id: item.unit.id, title: item.unit.title, questionCount: item.unit.question_count }]
        : []);
    return studentLectureDetailSchema.parse({
      id: visibleLecture.id,
      title: visibleLecture.title,
      kind: visibleLecture.kind,
      markdown: visibleLecture.kind === 'lesson' ? null : visibleLecture.markdown,
      updatedAt: visibleLecture.updated_at,
      courseId: course.course_id,
      courseName: course.title,
      companionUnits,
      enabledCapabilities: this.enabledCapabilities(actor.namespaceId),
    });
  }

  private unitContext(actor: ActorContext, courseId: string, unitId: string): CourseUnitContext {
    const course = this.authorizedCourse(actor, courseId);
    const unit = this.visibleItems(actor.namespaceId, courseId)
      .find((item) => item.unit?.id === unitId)?.unit;
    if (!unit) return fail('NOT_FOUND', '课程练习不存在或尚未开放。', 404);
    return { course, unit };
  }

  private visibleLesson(actor: ActorContext, lectureId: string, courseId: string | undefined) {
    const context = courseId === undefined
      ? this.availableCourseContexts(actor).find(({ items }) => items.some(item => item.lecture?.id === lectureId))
      : { course: this.authorizedCourse(actor, courseId), items: this.visibleItems(actor.namespaceId, courseId) };
    const lecture = context?.items.find(item => item.lecture?.id === lectureId)?.lecture;
    if (!context || lecture?.kind !== 'lesson') return fail('NOT_FOUND', '讲练不存在或尚未开放。', 404);
    return { course: context.course, lecture };
  }

  private embeddedUnit(namespaceId: string, lecture: LectureRow): UnitRow | undefined {
    const db = this.getDb();
    const ids = z.array(z.object({ unit_id: z.string() })).parse(db.prepare(
      'SELECT unit_id FROM host_content_lesson_units WHERE namespace_id=? AND lecture_id=?',
    ).all(namespaceId, lecture.id));
    if (ids.length > 1) return undefined;
    const linked = ids[0];
    if (linked) {
      const unit = this.unit(namespaceId, linked.unit_id);
      return unit?.deleted_at === null && unit.question_count > 0 ? unit : undefined;
    }
    // A pre-link import must retain exactly the same source in both resources.
    const candidates = z.array(unitRowSchema).parse(db.prepare(
      `SELECT id,spec_id,spec_version,title,topic,question_count,markdown,deleted_at,updated_at
       FROM host_library_units WHERE namespace_id=? AND markdown=? AND deleted_at IS NULL AND question_count>0 LIMIT 2`,
    ).all(namespaceId, lecture.markdown));
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  private lessonContext(actor: ActorContext, lectureId: string, courseId?: string): LessonContext {
    const { course, lecture } = this.visibleLesson(actor, lectureId, courseId);
    const unit = this.embeddedUnit(actor.namespaceId, lecture);
    if (!unit) return fail('NOT_FOUND', '讲练未关联可用的真实练习单元。', 404);
    return { course, lecture, unit };
  }

  private latestLessonAttempt(
    namespaceId: string,
    studentId: string,
    courseId: string,
    lectureId: string,
  ): AttemptRow | undefined {
    const raw = this.getDb()
      .prepare(
        `SELECT h.namespace_id, h.run_id, h.student_id, h.source_type, h.assignment_id,
                h.course_id, h.unit_id, h.attempt_no, h.feedback_mode, h.started_at, h.submitted_at
         FROM host_learning_attempts h
         INNER JOIN host_course_attempt_sources s
           ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
         WHERE h.namespace_id = ? AND h.student_id = ? AND h.source_type = 'course'
           AND h.assignment_id IS NULL AND h.course_id = ? AND s.lecture_id = ?
         ORDER BY h.attempt_no DESC LIMIT 1`,
      )
      .get(namespaceId, studentId, courseId, lectureId);
    return raw ? attemptRowSchema.parse(raw) : undefined;
  }

  private latestUnitAttempt(
    namespaceId: string,
    studentId: string,
    courseId: string,
    unitId: string,
  ): AttemptRow | undefined {
    const raw = this.getDb()
      .prepare(
        `SELECT h.namespace_id, h.run_id, h.student_id, h.source_type, h.assignment_id,
                h.course_id, h.unit_id, h.attempt_no, h.feedback_mode, h.started_at, h.submitted_at
         FROM host_learning_attempts h
         LEFT JOIN host_course_attempt_sources s
           ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
         WHERE h.namespace_id = ? AND h.student_id = ? AND h.source_type = 'course'
           AND h.assignment_id IS NULL AND h.course_id = ? AND h.unit_id = ?
           AND s.run_id IS NULL
         ORDER BY h.attempt_no DESC LIMIT 1`,
      )
      .get(namespaceId, studentId, courseId, unitId);
    return raw ? attemptRowSchema.parse(raw) : undefined;
  }

  private attemptByRun(namespaceId: string, runId: string): AttemptRow | undefined {
    const raw = this.getDb()
      .prepare(
        `SELECT namespace_id, run_id, student_id, source_type, assignment_id, course_id,
                unit_id, attempt_no, feedback_mode, started_at, submitted_at
         FROM host_learning_attempts
         WHERE namespace_id = ? AND run_id = ? AND source_type = 'course'`,
      )
      .get(namespaceId, runId);
    return raw ? attemptRowSchema.parse(raw) : undefined;
  }

  private authorActor(namespaceId: ActorContext['namespaceId']): ActorContext {
    const row = z.object({ account_id: principalIdSchema }).optional().parse(
      this.getDb()
        .prepare("SELECT account_id FROM host_accounts WHERE namespace_id = ? AND role = 'teacher' ORDER BY created_at ASC LIMIT 1")
        .get(namespaceId),
    );
    if (!row) return fail('UNAUTHORIZED', '课程命名空间缺少可审计的教师内容所有者。', 403);
    return {
      namespaceId,
      principalId: row.account_id,
      principalKind: 'human',
      auditPurpose: 'course-spec-publication',
      hostMeta: { role: 'teacher' },
    };
  }

  private policyActor(actor: ActorContext): ActorContext {
    return {
      namespaceId: actor.namespaceId,
      principalId: principalIdSchema.parse('host.course-policy'),
      principalKind: 'system',
      auditPurpose: 'course-feedback-release',
      hostMeta: { role: 'assignment-policy' },
    };
  }

  private courseSpecId(namespaceId: string, courseId: string, unit: UnitRow): SpecId {
    return specIdSchema.parse(`course_${digest(`${namespaceId}:${courseId}:${unit.id}:${unit.spec_version}`)}`);
  }

  private async ensureCourseSpec(actor: ActorContext, courseId: string, unit: UnitRow): Promise<SpecId> {
    const specId = this.courseSpecId(actor.namespaceId, courseId, unit);
    const existing = this.handle.app.kernel.engine.exportPersistenceSnapshot().compiledSpecs.some(
      (spec) => spec.namespaceId === actor.namespaceId && spec.specId === specId && spec.version === unit.spec_version,
    );
    if (existing) return specId;
    const published = await this.handle.app.compileAndPublish(this.authorActor(actor.namespaceId), {
      documentKind: 'ownclass.md-dsl',
      specId,
      specVersion: unit.spec_version,
      presetId: 'timed_exam',
      source: unit.markdown,
    });
    if (!published.ok) throw new Error(published.error.message);
    return specId;
  }

  private canRedo(actor: ActorContext, attempt: AttemptRow): boolean {
    if (attempt.submitted_at === null) return false;
    const source = z.object({ lecture_id: z.string().uuid() }).optional().parse(
      this.getDb()
        .prepare('SELECT lecture_id FROM host_course_attempt_sources WHERE namespace_id = ? AND run_id = ?')
        .get(actor.namespaceId, attempt.run_id),
    );
    try {
      const current = source
        ? this.lessonContext(actor, source.lecture_id, attempt.course_id)
        : this.unitContext(actor, attempt.course_id, attempt.unit_id);
      return current.unit.id === attempt.unit_id;
    } catch (error) {
      if (error instanceof CourseLearningError) return false;
      throw error;
    }
  }

  private async courseAttemptData(actor: ActorContext, attempt: AttemptRow) {
    const projected = await this.handle.app.kernel.engine.getView(actor, attempt.run_id);
    if (!projected.ok) throw new Error(projected.error.message);
    return kernelAssignmentAttemptSchema.parse({
      attemptId: runIdToUuid(attempt.run_id),
      runId: attempt.run_id,
      attemptNo: attempt.attempt_no,
      submittedAt: attempt.submitted_at,
      feedbackMode: attempt.feedback_mode,
      allowPerQuestionFeedback: false,
      allowedActions: {
        submit: attempt.submitted_at === null && projected.value.runCompleted,
        redo: this.canRedo(actor, attempt),
      },
    });
  }

  private async startCourseAttempt(
    actor: ActorContext,
    context: CourseUnitContext,
    lecture?: LectureRow | undefined,
    redo?: { operationId: string; previousRunId: RunId },
  ) {
    const attemptNoRow = z.object({ next_attempt: z.number().int().min(1) }).parse(
      this.getDb()
        .prepare(
          `SELECT COALESCE(MAX(attempt_no), 0) + 1 AS next_attempt
           FROM host_learning_attempts
           WHERE namespace_id = ? AND student_id = ? AND source_type = 'course'
             AND assignment_id IS NULL AND course_id = ? AND unit_id = ?`,
        )
        .get(actor.namespaceId, actor.principalId, context.course.course_id, context.unit.id),
    );
    const specId = await this.ensureCourseSpec(actor, context.course.course_id, context.unit);
    const operationId = operationIdSchema.parse(
      `course_${digest(`${actor.namespaceId}:${actor.principalId}:${context.course.course_id}:${context.unit.id}:${attemptNoRow.next_attempt}`)}`,
    );
    const started = await this.handle.app.kernel.startRun({
      actor,
      operationId,
      spec: { kind: 'registered', specId, specVersion: context.unit.spec_version },
      // The course's timed_exam preset does not publish references for unjudged answers.
      hostAnchor: { containerType: 'course', containerId: context.course.course_id, locator: { orderingSelfReviewEnabled: false } },
    });
    if (!started.ok) throw new Error(started.error.message);
    this.recordOrigin?.(started.value.run);
    const nowIso = this.clock.nowIso();
    this.getDb().transaction(() => {
      this.getDb()
        .prepare(
          `INSERT INTO host_learning_attempts
            (namespace_id, run_id, student_id, source_type, assignment_id, course_id,
             unit_id, started_at, submitted_at, attempt_no, feedback_mode)
           VALUES (?, ?, ?, 'course', NULL, ?, ?, ?, NULL, ?, 'after_attempt')`,
        )
        .run(
          actor.namespaceId,
          started.value.run.runId,
          actor.principalId,
          context.course.course_id,
          context.unit.id,
          nowIso,
          attemptNoRow.next_attempt,
        );
      if (lecture) {
        this.getDb()
          .prepare(
            `INSERT INTO host_course_attempt_sources
              (namespace_id, run_id, course_id, unit_id, lecture_id)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            actor.namespaceId,
            started.value.run.runId,
            context.course.course_id,
            context.unit.id,
            lecture.id,
          );
      }
      if (redo) this.recordLessonRedo(actor, redo.operationId, redo.previousRunId, started.value.run.runId);
    })();
    const stored = this.attemptByRun(actor.namespaceId, started.value.run.runId);
    if (!stored) throw new Error('课程作答创建后未能读取。');
    return this.courseAttemptData(actor, stored);
  }

  async lessonLanding(
    actor: ActorContext,
    lectureId: string,
    requestedCourseId?: string | undefined,
  ) {
    const { course, lecture } = this.visibleLesson(actor, lectureId, requestedCourseId);
    const matchedUnit = this.embeddedUnit(actor.namespaceId, lecture);
    const lectureTopic = lintDocument(lecture.markdown).parsed.frontmatter?.topic;
    const typeDistribution: Record<string, number> = {};
    if (matchedUnit) {
      const parsedUnit = lintDocument(matchedUnit.markdown).parsed;
      for (const u of parsedUnit?.units ?? []) {
        for (const q of u.questions) {
          typeDistribution[q.type] = (typeDistribution[q.type] ?? 0) + 1;
        }
      }
    }

    const attemptRows = z.array(attemptRowSchema).parse(
      this.getDb()
        .prepare(
          `SELECT h.namespace_id, h.run_id, h.student_id, h.source_type, h.assignment_id,
                  h.course_id, h.unit_id, h.attempt_no, h.feedback_mode, h.started_at, h.submitted_at
           FROM host_learning_attempts h
           INNER JOIN host_course_attempt_sources s
             ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
           WHERE h.namespace_id = ? AND h.student_id = ? AND h.source_type = 'course'
             AND h.assignment_id IS NULL AND h.course_id = ? AND s.lecture_id = ?
           ORDER BY h.attempt_no DESC`,
        )
        .all(actor.namespaceId, actor.principalId, course.course_id, lectureId),
    );

    const attempts = [];
    const submittedScores: Array<{ attemptNo: number; score: number | null; pending: number }> = [];
    for (const row of attemptRows) {
      if (row.submitted_at === null) {
        attempts.push({
          attemptId: runIdToUuid(row.run_id),
          attemptNo: row.attempt_no,
          status: 'draft' as const,
          score: null,
          startedAt: row.started_at,
          submittedAt: null,
        });
        continue;
      }
      const projected = await this.handle.app.kernel.engine.getView(actor, row.run_id);
      if (!projected.ok) throw new Error(projected.error.message);
      const viewSummary = projected.value.summary;
      const score = viewSummary && viewSummary.denominator > 0
        ? Math.round((viewSummary.numerator / viewSummary.denominator) * 100)
        : null;
      const pending = viewSummary?.breakdown.pendingEval
        ?? Object.values(projected.value.nodes ?? {}).filter((node) => node.hasPendingEval).length;
      attempts.push({
        attemptId: runIdToUuid(row.run_id),
        attemptNo: row.attempt_no,
        status: pending > 0 ? ('submitted' as const) : ('graded' as const),
        score,
        startedAt: row.started_at,
        submittedAt: row.submitted_at,
      });
      submittedScores.push({ attemptNo: row.attempt_no, score, pending });
    }

    const chronologicalSubmitted = [...submittedScores].sort((a, b) => a.attemptNo - b.attemptNo);
    const numericScores = chronologicalSubmitted.flatMap((entry) =>
      entry.score === null ? [] : [entry.score],
    );
    const summary = attemptRows.length === 0
      ? null
      : {
          count: attemptRows.length,
          submittedCount: chronologicalSubmitted.length,
          hasDraft: attemptRows.some((row) => row.submitted_at === null),
          firstScore: chronologicalSubmitted[0]?.score ?? null,
          latestScore: chronologicalSubmitted.at(-1)?.score ?? null,
          bestScore: numericScores.length > 0 ? Math.max(...numericScores) : null,
          pendingCount: chronologicalSubmitted.reduce((sum, entry) => sum + entry.pending, 0),
        };

    const fmTopic = typeof lectureTopic === 'string' ? lectureTopic.trim() || null : null;

    return lessonLandingDataSchema.parse({
      lectureId: lecture.id,
      title: lecture.title,
      topic: matchedUnit?.topic || fmTopic,
      courseId: course.course_id,
      courseName: course.title,
      questionCount: matchedUnit?.question_count ?? 0,
      typeDistribution,
      attempts,
      summary,
    });
  }

  private openKey(actor: ActorContext, courseId: string) {
    return JSON.stringify([actor.namespaceId, actor.principalId, courseId, 'open']);
  }

  async openLesson(actor: ActorContext, lectureId: string, courseId: string | undefined) {
    const sourceCourseId = courseId ?? this.visibleLesson(actor, lectureId, undefined).course.course_id;
    return this.exclusive(this.openKey(actor, sourceCourseId), async () => {
      // Keep the owner's settled history readable when current catalog access has changed.
      const previous = this.latestLessonAttempt(actor.namespaceId, actor.principalId, sourceCourseId, lectureId);
      if (previous) {
        if (previous.submitted_at === null) this.lessonDraftContext(actor, previous, lectureId);
        return this.courseAttemptData(actor, previous);
      }
      const context = this.lessonContext(actor, lectureId, sourceCourseId);
      return this.startCourseAttempt(actor, context, context.lecture);
    });
  }

  private recordLessonRedo(actor: ActorContext, operationId: string, previousRunId: RunId, nextRunId: RunId) {
    this.getDb().prepare(
      'INSERT INTO host_lesson_redo_operations(namespace_id,student_id,operation_id,previous_run_id,next_run_id) VALUES (?,?,?,?,?)',
    ).run(actor.namespaceId, actor.principalId, operationId, previousRunId, nextRunId);
  }

  async redoLesson(actor: ActorContext, lectureId: string, course: string | undefined, request: { runId: string } | LessonRestartRequest) {
    const courseId = this.visibleLesson(actor, lectureId, course).course.course_id;
    return this.exclusive(this.openKey(actor, courseId), async () => {
      const db = this.getDb();
      const candidates = z.array(attemptRowSchema).parse(db.prepare(
        `SELECT h.* FROM host_learning_attempts h JOIN host_course_attempt_sources s
         ON s.namespace_id=h.namespace_id AND s.run_id=h.run_id AND s.course_id=h.course_id AND s.unit_id=h.unit_id
         WHERE h.namespace_id=? AND h.student_id=? AND h.course_id=? AND h.source_type='course' AND s.lecture_id=?
         ORDER BY h.attempt_no DESC,h.started_at DESC,h.run_id DESC`,
      ).all(actor.namespaceId, actor.principalId, courseId, lectureId));
      const previous = candidates.find(row => 'runId' in request
        ? row.run_id === request.runId : runIdToUuid(row.run_id) === request.expectedAttemptId);
      if (!previous) return fail('ATTEMPT_NOT_FOUND', '课程作答与当前讲练不匹配。', 404);
      const context = this.lessonContext(actor, lectureId, courseId);
      const operationId = 'operationId' in request ? request.operationId : `from:${previous.run_id}`;
      const operation = z.object({ previous_run_id: runIdSchema, next_run_id: runIdSchema }).optional().parse(db.prepare(
        `SELECT previous_run_id,next_run_id FROM host_lesson_redo_operations
         WHERE namespace_id=? AND student_id=? AND operation_id=?`,
      ).get(actor.namespaceId, actor.principalId, operationId));
      if (operation && operation.previous_run_id !== previous.run_id) {
        return fail('LESSON_RESTART_STALE', '这次操作对应另一轮作答，请刷新后重试。', 409);
      }
      const fromPrevious = z.object({ next_run_id: runIdSchema }).optional().parse(db.prepare(
        `SELECT next_run_id FROM host_lesson_redo_operations
         WHERE namespace_id=? AND student_id=? AND previous_run_id=? LIMIT 1`,
      ).get(actor.namespaceId, actor.principalId, previous.run_id));
      const nextRun = operation?.next_run_id ?? fromPrevious?.next_run_id;
      if (nextRun) {
        const next = candidates.find(row => row.run_id === nextRun);
        if (!next) return fail('ATTEMPT_NOT_FOUND', '重开的课程作答已不可用。', 404);
        if (!operation) this.recordLessonRedo(actor, operationId, previous.run_id, nextRun);
        return this.courseAttemptData(actor, next);
      }
      if (previous.submitted_at === null) {
        return fail('COURSE_NOT_SUBMITTED', '当前作答尚未交卷，不能开始下一次。', 409);
      }
      if (candidates[0]?.run_id !== previous.run_id || context.unit.id !== previous.unit_id) {
        return fail('LESSON_RESTART_STALE', '该讲练或作答已更新，请刷新后重试。', 409);
      }
      return this.startCourseAttempt(actor, context, context.lecture, { operationId, previousRunId: previous.run_id });
    });
  }

  async openUnit(actor: ActorContext, courseId: string, unitId: string) {
    const key = this.openKey(actor, courseId);
    return this.exclusive(key, async () => {
      const previous = this.latestUnitAttempt(actor.namespaceId, actor.principalId, courseId, unitId);
      if (previous?.submitted_at) return this.courseAttemptData(actor, previous);
      const context = this.unitContext(actor, courseId, unitId);
      const latest = this.latestUnitAttempt(actor.namespaceId, actor.principalId, courseId, unitId);
      if (latest) return this.courseAttemptData(actor, latest);
      return this.startCourseAttempt(actor, context);
    });
  }

  async redoUnit(actor: ActorContext, courseId: string, unitId: string, rawRunId: string) {
    const runId = runIdSchema.parse(rawRunId);
    const key = this.openKey(actor, courseId);
    return this.exclusive(key, async () => {
      const attempt = this.attemptByRun(actor.namespaceId, runId);
      if (
        !attempt ||
        attempt.student_id !== actor.principalId ||
        attempt.course_id !== courseId ||
        attempt.unit_id !== unitId
      ) {
        return fail('ATTEMPT_NOT_FOUND', '课程作答与当前练习不匹配。', 404);
      }
      const lessonSource = this.getDb()
        .prepare('SELECT 1 FROM host_course_attempt_sources WHERE namespace_id = ? AND run_id = ?')
        .get(actor.namespaceId, runId);
      if (lessonSource) return fail('ATTEMPT_NOT_FOUND', '课程作答与当前练习不匹配。', 404);
      const context = this.unitContext(actor, courseId, unitId);
      const latest = this.latestUnitAttempt(actor.namespaceId, actor.principalId, courseId, unitId);
      if (latest && latest.run_id !== runId && latest.submitted_at === null) {
        return this.courseAttemptData(actor, latest);
      }
      if (attempt.submitted_at === null) {
        return fail('COURSE_NOT_SUBMITTED', '当前作答尚未交卷，不能开始下一次。', 409);
      }
      if (latest?.run_id !== runId) {
        return fail('ALREADY_SUBMITTED', '该作答已不是最新一次，无法再次重开。', 409);
      }
      return this.startCourseAttempt(actor, context);
    });
  }

  private async releaseCourseFeedback(actor: ActorContext, attempt: AttemptRow): Promise<void> {
    const policy = this.policyActor(actor);
    const bootstrap = await this.handle.app.kernel.engine.getAuthorizedRunBootstrap(policy, attempt.run_id);
    if (!bootstrap.ok) throw new Error(bootstrap.error.message);
    const view = bootstrap.value.view;
    if (view.summary !== undefined) return;
    const released = await this.handle.app.kernel.executeCommand(policy, {
      kind: 'update_runtime_override',
      operationId: operationIdSchema.parse(`course_release_${digest(`${attempt.run_id}:${view.policyRevision}`)}`),
      runId: attempt.run_id,
      expectedPolicyRevision: view.policyRevision,
      patch: { reviewReleased: true },
    });
    if (!released.ok) throw new Error(released.error.message);
  }

  private async submitCourseAttempt(
    actor: ActorContext,
    attempt: AttemptRow,
    context: CourseUnitContext,
  ) {
    if (context.course.course_id !== attempt.course_id || context.unit.id !== attempt.unit_id) {
      return fail('ATTEMPT_NOT_FOUND', '课程作答来源已失效。', 404);
    }
    const projected = await this.handle.app.kernel.engine.getView(actor, attempt.run_id);
    if (!projected.ok) throw new Error(projected.error.message);
    if (!projected.value.runCompleted) {
      return fail('COURSE_INCOMPLETE', '请先提交全部题目，再确认交卷。', 409);
    }
    await this.releaseCourseFeedback(actor, attempt);
    const submittedAt = this.clock.nowIso();
    this.getDb()
      .prepare('UPDATE host_learning_attempts SET submitted_at = ? WHERE run_id = ? AND submitted_at IS NULL')
      .run(submittedAt, attempt.run_id);
    return this.courseAttemptData(actor, { ...attempt, submitted_at: submittedAt });
  }

  async submitLesson(
    actor: ActorContext,
    lectureId: string,
    requestedCourseId: string | undefined,
    rawRunId: string,
  ) {
    const runId = runIdSchema.parse(rawRunId);
    return this.exclusive(`${actor.namespaceId}:${runId}:submit`, async () => {
      const attempt = this.attemptByRun(actor.namespaceId, runId);
      if (!attempt || attempt.student_id !== actor.principalId) {
        return fail('ATTEMPT_NOT_FOUND', '课程作答不存在。', 404);
      }
      const source = z.object({ course_id: z.string().uuid(), unit_id: z.string(), lecture_id: z.string().uuid() }).optional().parse(
        this.getDb()
          .prepare(
            `SELECT course_id, unit_id, lecture_id FROM host_course_attempt_sources
             WHERE namespace_id = ? AND run_id = ?`,
          )
          .get(actor.namespaceId, runId),
      );
      if (!source || source.lecture_id !== lectureId || (requestedCourseId !== undefined && source.course_id !== requestedCourseId)) {
        return fail('ATTEMPT_NOT_FOUND', '课程作答与当前讲练不匹配。', 404);
      }
      if (attempt.submitted_at !== null) {
        await this.releaseCourseFeedback(actor, attempt);
        return this.courseAttemptData(actor, attempt);
      }
      const context = this.lessonDraftContext(actor, attempt, lectureId);
      return this.submitCourseAttempt(actor, attempt, context);
    });
  }

  async submitUnit(actor: ActorContext, courseId: string, unitId: string, rawRunId: string) {
    const runId = runIdSchema.parse(rawRunId);
    return this.exclusive(`${actor.namespaceId}:${runId}:submit`, async () => {
      const attempt = this.attemptByRun(actor.namespaceId, runId);
      if (
        !attempt ||
        attempt.student_id !== actor.principalId ||
        attempt.course_id !== courseId ||
        attempt.unit_id !== unitId
      ) {
        return fail('ATTEMPT_NOT_FOUND', '课程作答与当前练习不匹配。', 404);
      }
      const lessonSource = this.getDb()
        .prepare('SELECT 1 FROM host_course_attempt_sources WHERE namespace_id = ? AND run_id = ?')
        .get(actor.namespaceId, runId);
      if (lessonSource) return fail('ATTEMPT_NOT_FOUND', '课程作答与当前练习不匹配。', 404);
      if (attempt.submitted_at !== null) {
        await this.releaseCourseFeedback(actor, attempt);
        return this.courseAttemptData(actor, attempt);
      }
      const context = this.unitContext(actor, courseId, unitId);
      return this.submitCourseAttempt(actor, attempt, context);
    });
  }

  private lessonDraftContext(actor: ActorContext, attempt: AttemptRow, lectureId: string): CourseUnitContext {
    const source = z.object({ course_id: z.string(), unit_id: z.string(), lecture_id: z.string() }).optional().parse(this.getDb().prepare(
      'SELECT course_id,unit_id,lecture_id FROM host_course_attempt_sources WHERE namespace_id=? AND run_id=?',
    ).get(actor.namespaceId, attempt.run_id));
    if (attempt.student_id !== actor.principalId || !source || source.course_id !== attempt.course_id || source.unit_id !== attempt.unit_id || source.lecture_id !== lectureId) {
      return fail('UNAUTHORIZED', '课程作答来源不匹配。', 403);
    }
    const course = this.authorizedCourse(actor, attempt.course_id);
    const lecture = this.visibleItems(actor.namespaceId, attempt.course_id).find(item => item.lecture?.id === lectureId)?.lecture;
    if (!lecture) return fail('NOT_FOUND', '讲练不存在或尚未开放。', 404);
    const parsed = lecture.kind === 'lesson' ? lintDocument(lecture.markdown).parsed : undefined;
    const emptyLesson = parsed?.frontmatter?.kind === 'lesson' && parsed.units.length === 0 && !parsed.issues.some(issue => issue.level === 'error');
    const current = lecture.kind === 'lesson' && !emptyLesson ? this.lessonContext(actor, lectureId, attempt.course_id) : undefined;
    if (current?.unit.id === attempt.unit_id) return current;
    const historicalUnit = this.unit(actor.namespaceId, attempt.unit_id);
    if (!historicalUnit || !this.getDb().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_content_lesson_supersessions'").get()) {
      return fail('UNAUTHORIZED', '课程作答来源已失效。', 403);
    }
    // Only importer-recorded transitions of this exact lecture may retain an old
    // draft. Membership, archival, current visibility and identity remain required.
    // The context carries the old unit ID only; Kernel still supplies the frozen
    // run's spec/content and never recompiles from the current library Markdown.
    const transitions = z.array(z.object({ old_unit_id: z.string(), new_unit_id: z.string().nullable() })).parse(this.getDb().prepare(
      'SELECT old_unit_id,new_unit_id FROM host_content_lesson_supersessions WHERE namespace_id=? AND lecture_id=?',
    ).all(actor.namespaceId, lectureId));
    const target = current?.unit.id ?? null;
    const queue = [attempt.unit_id]; const visited = new Set<string>();
    for (let i = 0; i < queue.length; i++) {
      const from = queue[i]; if (from === undefined || visited.has(from)) continue;
      visited.add(from);
      for (const edge of transitions.filter(value => value.old_unit_id === from)) {
        if (edge.new_unit_id === target) return { course, unit: historicalUnit };
        if (edge.new_unit_id !== null && !visited.has(edge.new_unit_id)) queue.push(edge.new_unit_id);
      }
    }
    return fail('UNAUTHORIZED', '课程作答来源已失效。', 403);
  }

  private validateDraftAttempt(actor: ActorContext, attempt: AttemptRow): void {
    const source = z.object({ lecture_id: z.string().uuid() }).optional().parse(
      this.getDb()
        .prepare('SELECT lecture_id FROM host_course_attempt_sources WHERE namespace_id = ? AND run_id = ?')
        .get(actor.namespaceId, attempt.run_id),
    );
    const current = source
      ? this.lessonDraftContext(actor, attempt, source.lecture_id)
      : this.unitContext(actor, attempt.course_id, attempt.unit_id);
    if (current.unit.id !== attempt.unit_id) {
      return fail('UNAUTHORIZED', '课程作答来源已失效。', 403);
    }
  }

  async authorizeRun(actor: ActorContext, rawRunId: string, commandKind?: string, manualGrade = false): Promise<void> {
    const parsed = runIdSchema.safeParse(rawRunId);
    if (!parsed.success) return;
    const attempt = this.attemptByRun(actor.namespaceId, parsed.data);
    if (!attempt) return;
    if (commandKind === 'update_runtime_override') {
      return fail('UNAUTHORIZED', '课程反馈公布由宿主策略管理。', 403);
    }
    const teacher = actor.hostMeta?.['role'] === 'teacher';
    if (attempt.submitted_at !== null && commandKind !== undefined
      && !(teacher && commandKind === 'record_verdict' && manualGrade)) {
      return fail('ALREADY_SUBMITTED', '已交卷，不能继续修改。', 409);
    }
    if (teacher) return;
    if (attempt.student_id !== actor.principalId) {
      return fail('UNAUTHORIZED', '无权访问该课程作答。', 403);
    }
    if (attempt.submitted_at !== null) {
      await this.releaseCourseFeedback(actor, attempt);
      return;
    }
    this.validateDraftAttempt(actor, attempt);
  }

  blocksDirectStart(
    namespaceId: string,
    body: { readonly spec: Readonly<Record<string, unknown>>; readonly hostAnchor?: Readonly<Record<string, unknown>> | undefined },
  ): boolean {
    const specId = body.spec['specId'];
    return body.hostAnchor?.['containerType'] === 'course'
      || typeof specId === 'string' && (
        specId.startsWith('course_')
        || this.handle.app.kernel.engine.exportPersistenceSnapshot().compiledSpecs.some(
          (spec) => spec.namespaceId === namespaceId && spec.specId === specId && spec.specId.startsWith('course_'),
        )
      );
  }

  private enabledCapabilities(namespaceId: string): readonly ('steps' | 'ink')[] {
    const schema = z.object({ enabledCapabilities: z.array(z.enum(['steps', 'ink'])) });
    const raw = this.pref<Record<string, unknown>>(namespaceId, '__ns__', 'capability_profile', z.record(z.string(), z.unknown()), {});
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data.enabledCapabilities : ['steps', 'ink'];
  }
}
