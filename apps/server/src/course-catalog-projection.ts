import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { lintDocument } from '@tutor/md-dsl';
import {
  KERNEL_ID_PATTERN,
  type ActorContext,
  type Clock,
  type OperationId,
  type PrincipalId,
  type RunId,
  type SpecId,
  type SpecVersion,
} from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  courseItemDataSchema,
  courseProgressDataSchema,
  courseStudentViewDataSchema,
  studentCourseDetailDataSchema,
  studentCourseListDataSchema,
  studentLectureDetailSchema,
  studentLectureListDataSchema,
  type CourseItemUpdateRequest,
  type StudentCourseItem,
  type StudentUnitAttemptSummary,
} from '@tutor/contract';
import {
  buildCourseAttemptSummary,
  projectSubmittedCourseAttemptMetrics,
  type SubmittedCourseAttemptMetrics,
} from './course-lesson-policy.js';
import {
  getValidatedKvPref,
  hasCachedSqliteTable,
  isStudentArchivedKv,
  readCourseItemParentsKv,
  readCourseMetaKv,
  warnInvalidKvPref,
} from './host-stagec-kv.js';
import { publicStudentId, runIdToUuid } from './host-crypto-primitives.js';
import { projectNamespaceRuns } from './kernel-read-projections.js';
import { orderLearningAttempts, summarizeCourseAttempts } from './learning-analytics-matrix.js';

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

export const fail = (
  code: CourseLearningError['code'],
  message: string,
  status: CourseLearningError['status'],
): never => {
  throw new CourseLearningError(code, message, status);
};

export const courseRowSchema = z.object({
  course_id: z.string().uuid(),
  title: z.string().min(1),
  description: z.string(),
  created_at: z.string().min(1),
});

export const courseItemRowSchema = z.object({
  id: z.string().uuid(),
  item_type: z.enum(['section', 'lecture', 'unit']),
  ref_id: z.string(),
  title: z.string().min(1),
  sort_order: z.number().int().min(0),
  visible: z.number().int().min(0).max(1),
  created_at: z.string().min(1),
});

export const lectureRowSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['lecture', 'lesson']),
  title: z.string().min(1),
  markdown: z.string().min(1),
  deleted_at: z.string().nullable(),
  updated_at: z.string().min(1),
});

const kernelIdSchema = z.string().min(1).max(128).regex(KERNEL_ID_PATTERN);
export const runIdSchema = kernelIdSchema.transform((value) => value as RunId);
export const specIdSchema = kernelIdSchema.transform((value) => value as SpecId);
export const principalIdSchema = kernelIdSchema.transform((value) => value as PrincipalId);
export const operationIdSchema = kernelIdSchema.transform((value) => value as OperationId);
const specVersionSchema = z
  .string()
  .max(64)
  .regex(
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
  )
  .transform((value) => value as SpecVersion);

export const unitRowSchema = z.object({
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

export const attemptRowSchema = z.object({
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

export const courseDirectoryOrderSql =
  'c.sort_order ASC, c.title COLLATE BINARY ASC, c.course_id ASC';
const prefRowSchema = z.object({ value_json: z.string() });

export type CourseRow = z.infer<typeof courseRowSchema>;
export type LectureRow = z.infer<typeof lectureRowSchema>;
export type UnitRow = z.infer<typeof unitRowSchema>;
export type AttemptRow = z.infer<typeof attemptRowSchema>;
export type CourseUnitContext = { readonly course: CourseRow; readonly unit: UnitRow };
export type LessonContext = CourseUnitContext & { readonly lecture: LectureRow };

export interface VisibleItem {
  readonly raw: z.infer<typeof courseItemRowSchema>;
  readonly lecture?: LectureRow | undefined;
  readonly unit?: UnitRow | undefined;
}

export function digest(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export class CourseCatalogProjection {
  constructor(
    private readonly getDb: () => Database.Database,
    private readonly handle: RestartableOwnClassKernel,
    private readonly clock: Clock,
  ) {}

  private studentArchived(namespaceId: string, studentId: string): boolean {
    return isStudentArchivedKv(this.getDb(), namespaceId, studentId);
  }

  private courseArchived(namespaceId: string, courseId: string): boolean {
    return readCourseMetaKv(this.getDb(), namespaceId, courseId).archived;
  }

  private publishAtState(
    namespaceId: string,
    itemId: string,
  ): { readonly publishAt: string | null; readonly corruptUnreleased: boolean } {
    const raw = this.getDb()
      .prepare(
        "SELECT value_json FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = 'course_item_publish_at'",
      )
      .get(namespaceId, itemId);
    if (raw === undefined) {
      return { publishAt: null, corruptUnreleased: false };
    }
    const row = prefRowSchema.safeParse(raw);
    if (!row.success) {
      warnInvalidKvPref({
        namespaceId,
        scopeId: itemId,
        prefKey: 'course_item_publish_at',
        reason: 'invalid_row',
      });
      return { publishAt: null, corruptUnreleased: true };
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(row.data.value_json);
    } catch {
      warnInvalidKvPref({
        namespaceId,
        scopeId: itemId,
        prefKey: 'course_item_publish_at',
        reason: 'invalid_json',
      });
      return { publishAt: null, corruptUnreleased: true };
    }
    const parsed = z.iso.datetime().nullable().safeParse(decoded);
    if (!parsed.success) {
      warnInvalidKvPref({
        namespaceId,
        scopeId: itemId,
        prefKey: 'course_item_publish_at',
        reason: 'schema_mismatch',
      });
      return { publishAt: null, corruptUnreleased: true };
    }
    return { publishAt: parsed.data, corruptUnreleased: false };
  }

  private findCourse(namespaceId: string, courseId: string): CourseRow | undefined {
    const raw = this.getDb()
      .prepare(
        'SELECT course_id, title, description, created_at FROM host_courses WHERE namespace_id = ? AND course_id = ?',
      )
      .get(namespaceId, courseId);
    return raw ? courseRowSchema.parse(raw) : undefined;
  }

  private member(namespaceId: string, courseId: string, studentId: string): boolean {
    return Boolean(
      this.getDb()
        .prepare(
          'SELECT 1 FROM host_course_members WHERE namespace_id = ? AND course_id = ? AND student_id = ?',
        )
        .get(namespaceId, courseId, studentId),
    );
  }

  authorizedCourse(actor: ActorContext, courseId: string): CourseRow {
    const course = this.findCourse(actor.namespaceId, courseId);
    if (!course) return fail('NOT_FOUND', '课程不存在。', 404);
    if (
      this.studentArchived(actor.namespaceId, actor.principalId) ||
      this.courseArchived(actor.namespaceId, courseId) ||
      !this.member(actor.namespaceId, courseId, actor.principalId)
    ) {
      return fail('COURSE_ACCESS_DENIED', '当前学生无权访问该课程。', 403);
    }
    return course;
  }

  private lecture(namespaceId: string, id: string): LectureRow | undefined {
    const raw = this.getDb()
      .prepare(
        'SELECT id, kind, title, markdown, deleted_at, updated_at FROM host_library_lectures WHERE namespace_id = ? AND id = ?',
      )
      .get(namespaceId, id);
    return raw ? lectureRowSchema.parse(raw) : undefined;
  }

  unit(namespaceId: string, id: string): UnitRow | undefined {
    const raw = this.getDb()
      .prepare(
        'SELECT id, spec_id, spec_version, title, topic, question_count, markdown, deleted_at, updated_at FROM host_library_units WHERE namespace_id = ? AND id = ?',
      )
      .get(namespaceId, id);
    return raw ? unitRowSchema.parse(raw) : undefined;
  }

  private catalogRows(namespaceId: string, courseId: string) {
    return z.array(courseItemRowSchema).parse(
      this.getDb()
        .prepare(
          `SELECT id,item_type,ref_id,title,sort_order,visible,created_at FROM host_course_items
           WHERE namespace_id=? AND course_id=? ORDER BY sort_order,created_at,id`,
        )
        .all(namespaceId, courseId),
    );
  }

  private parentHierarchy(
    namespaceId: string,
    courseId: string,
    rows?: readonly z.infer<typeof courseItemRowSchema>[],
  ) {
    const catalog = rows ?? this.catalogRows(namespaceId, courseId);
    const validSectionIds = new Set(
      catalog.filter((row) => row.item_type === 'section').map((row) => row.id),
    );
    return readCourseItemParentsKv(this.getDb(), namespaceId, courseId, validSectionIds);
  }

  private parentMap(
    namespaceId: string,
    courseId: string,
    rows?: readonly z.infer<typeof courseItemRowSchema>[],
  ): Readonly<Record<string, string | null>> {
    return this.parentHierarchy(namespaceId, courseId, rows).teacherParents;
  }

  private lessonUnitState(namespaceId: string, lecture: LectureRow): 'ok' | 'deleted' | 'no-questions' {
    const db = this.getDb();
    if (hasCachedSqliteTable(db, 'host_content_lesson_units')) {
      const ids = z
        .array(z.object({ unit_id: z.string() }))
        .parse(
          db
            .prepare('SELECT unit_id FROM host_content_lesson_units WHERE namespace_id=? AND lecture_id=?')
            .all(namespaceId, lecture.id),
        );
      if (ids.length > 1) return 'no-questions';
      const linked = ids[0];
      if (linked) {
        const unit = this.unit(namespaceId, linked.unit_id);
        if (!unit || unit.deleted_at !== null) return 'deleted';
        return unit.question_count === 0 ? 'no-questions' : 'ok';
      }
    }
    const candidates = z
      .array(unitRowSchema)
      .parse(
        db
          .prepare(
            `SELECT id,spec_id,spec_version,title,topic,question_count,markdown,deleted_at,updated_at
             FROM host_library_units
             WHERE namespace_id=? AND markdown=?
             ORDER BY deleted_at IS NULL DESC
             LIMIT 2`,
          )
          .all(namespaceId, lecture.markdown),
      );
    if (candidates.length === 1) {
      const candidate = candidates[0]!;
      if (candidate.deleted_at !== null) return 'deleted';
      return candidate.question_count === 0 ? 'no-questions' : 'ok';
    }
    return 'no-questions';
  }

  private itemState(namespaceId: string, raw: z.infer<typeof courseItemRowSchema>) {
    const lecture = raw.item_type === 'lecture' ? this.lecture(namespaceId, raw.ref_id) : undefined;
    const unit = raw.item_type === 'unit' ? this.unit(namespaceId, raw.ref_id) : undefined;
    const { publishAt, corruptUnreleased } = this.publishAtState(namespaceId, raw.id);
    const isUnreleasedBySchedule =
      corruptUnreleased || (publishAt !== null && Date.parse(publishAt) > Date.parse(this.clock.nowIso()));
    const resource = lecture ?? unit;
    const lessonEmbed =
      lecture?.kind === 'lesson' && lecture.deleted_at === null
        ? this.lessonUnitState(namespaceId, lecture)
        : 'ok';
    const status =
      raw.item_type !== 'section' && (!resource || resource.deleted_at !== null || lessonEmbed === 'deleted')
        ? 'deleted'
        : unit?.question_count === 0 || lessonEmbed === 'no-questions'
          ? 'no-questions'
          : raw.visible !== 1
            ? 'hidden'
            : isUnreleasedBySchedule
              ? 'scheduled'
              : 'visible';
    return { lecture, unit, resource, publishAt, corruptUnreleased, isUnreleasedBySchedule, status } as const;
  }

  visibleItems(namespaceId: string, courseId: string): VisibleItem[] {
    const rows = this.catalogRows(namespaceId, courseId);
    const hierarchy = this.parentHierarchy(namespaceId, courseId, rows);
    if (hierarchy.wholeInvalid) {
      return [];
    }
    const items = new Map(rows.map((raw) => [raw.id, { raw, ...this.itemState(namespaceId, raw) }]));
    return [...items.values()].filter((item) => {
      const seen = new Set<string>();
      let current: typeof item | undefined = item;
      while (
        current !== undefined &&
        current.status === 'visible' &&
        !hierarchy.isolatedChildIds.has(current.raw.id) &&
        !seen.has(current.raw.id)
      ) {
        seen.add(current.raw.id);
        const parent = hierarchy.teacherParents[current.raw.id];
        if (parent == null) return true;
        current = items.get(parent);
      }
      return false;
    });
  }

  draftAccessibleLecture(
    namespaceId: string,
    courseId: string,
    lectureId: string,
  ): LectureRow | undefined {
    const rows = this.catalogRows(namespaceId, courseId);
    const hierarchy = this.parentHierarchy(namespaceId, courseId, rows);
    if (hierarchy.wholeInvalid) {
      return undefined;
    }
    const items = new Map(rows.map((raw) => [raw.id, { raw, ...this.itemState(namespaceId, raw) }]));
    const target = [...items.values()].find((item) => item.lecture?.id === lectureId);
    if (
      !target ||
      target.isUnreleasedBySchedule ||
      hierarchy.isolatedChildIds.has(target.raw.id) ||
      (target.status !== 'visible' && target.status !== 'no-questions')
    ) {
      return undefined;
    }
    const seen = new Set<string>([target.raw.id]);
    let parent = hierarchy.teacherParents[target.raw.id];
    while (parent != null) {
      if (seen.has(parent)) return undefined;
      seen.add(parent);
      const ancestor = items.get(parent);
      if (
        !ancestor ||
        ancestor.status !== 'visible' ||
        hierarchy.isolatedChildIds.has(ancestor.raw.id)
      ) {
        return undefined;
      }
      parent = hierarchy.teacherParents[ancestor.raw.id];
    }
    return target.lecture;
  }

  teacherCatalog(namespaceId: string, courseId: string) {
    const rows = this.catalogRows(namespaceId, courseId);
    const parents = this.parentMap(namespaceId, courseId, rows);
    return rows.map((raw) => {
      const { unit, resource, publishAt, status } = this.itemState(namespaceId, raw);
      return courseItemDataSchema.parse({
        id: raw.id,
        parentId: parents[raw.id] ?? null,
        kind: raw.item_type,
        itemType: raw.item_type,
        refId: raw.item_type === 'section' ? null : raw.ref_id,
        title: raw.title,
        order: raw.sort_order,
        visible: raw.visible === 1,
        publishAt,
        status,
        questionCount: unit?.question_count ?? null,
        resourceUpdatedAt: resource?.updated_at ?? null,
        createdAt: raw.created_at,
      });
    });
  }

  updateCatalogItem(actor: ActorContext, id: string, input: CourseItemUpdateRequest) {
    const db = this.getDb();
    return db.transaction(() => {
      const target = z
        .object({ course_id: z.string(), item_type: z.string() })
        .optional()
        .parse(
          db
            .prepare('SELECT course_id,item_type FROM host_course_items WHERE namespace_id=? AND id=?')
            .get(actor.namespaceId, id),
        );
      if (!target) return fail('NOT_FOUND', '课程条目不存在。', 404);
      if (input.title !== undefined && target.item_type !== 'section') {
        return fail('VALIDATION_ERROR', '只能修改分节标题。', 422);
      }
      db.prepare(
        'UPDATE host_course_items SET visible=COALESCE(?,visible), title=COALESCE(?,title) WHERE namespace_id=? AND id=?',
      ).run(
        input.visible === undefined ? null : Number(input.visible),
        input.title ?? null,
        actor.namespaceId,
        id,
      );
      if (input.publishAt !== undefined) {
        db.prepare(
          `INSERT INTO host_kv_prefs(namespace_id,scope_id,pref_key,value_json,updated_at)
           VALUES (?,?,'course_item_publish_at',?,?) ON CONFLICT(namespace_id,scope_id,pref_key)
           DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`,
        ).run(actor.namespaceId, id, JSON.stringify(input.publishAt), this.clock.nowIso());
      }
      const receipt = this.teacherCatalog(actor.namespaceId, target.course_id).find(
        (item) => item.id === id,
      );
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
    const visible =
      courseArchived || studentArchived || !isMember ? [] : this.visibleItems(namespaceId, courseId);
    return courseStudentViewDataSchema.parse({
      studentId: publicStudentId(studentId),
      studentName,
      courseArchived,
      studentArchived,
      isMember,
      items: visible.map(({ raw, unit, lecture }) => ({
        id: raw.id,
        parentId: parents[raw.id],
        kind: raw.item_type,
        refId: raw.item_type === 'section' ? null : raw.ref_id,
        title: unit?.title ?? lecture?.title ?? raw.title,
        order: raw.sort_order,
      })),
    });
  }

  async teacherProgress(
    actor: ActorContext,
    courseId: string,
    members: readonly { studentId: string; displayName: string; archived: boolean }[],
  ) {
    const units = this.visibleItems(actor.namespaceId, courseId).flatMap(({ unit, raw }) =>
      unit ? [{ unitId: unit.id, title: unit.title, order: raw.sort_order }] : [],
    );
    const { attempts } = await projectNamespaceRuns(this.handle, this.getDb(), actor);
    const byStudentUnit = new Map<string, (typeof attempts)[number][]>();
    for (const row of attempts) {
      if (
        row.source.sourceType !== 'course' ||
        row.source.courseId !== courseId ||
        row.source.unitId === null ||
        (row.hostOrigin !== undefined && row.hostOrigin.lectureId !== null)
      ) {
        continue;
      }
      const key = `${publicStudentId(row.studentId)}\0${row.source.unitId}`;
      const bucket = byStudentUnit.get(key);
      if (bucket) bucket.push(row);
      else byStudentUnit.set(key, [row]);
    }
    const cells = members.flatMap((member) =>
      units.flatMap((unit) => {
        const rows = byStudentUnit.get(`${member.studentId}\0${unit.unitId}`);
        if (!rows || rows.length === 0) return [];
        const { submitted, latest, firstScore, firstResultCounts, latestSubmittedAt } =
          summarizeCourseAttempts(rows);
        const scoreOf = (row: (typeof rows)[number]) =>
          row.status === 'graded' ? row.score : null;
        const best = submitted.reduce<(typeof rows)[number] | undefined>((top, row) => {
          const score = scoreOf(row);
          return score !== null && (top === undefined || score > (scoreOf(top) ?? -1)) ? row : top;
        }, undefined);
        const resultOf = (row: (typeof rows)[number] | undefined) =>
          row
            ? {
                correctCount: row.correctCount,
                totalCount: row.totalQuestions,
                pendingCount: row.pendingCount,
                pendingSelfReviewCount: row.selfReviewPendingCount,
              }
            : null;
        return [
          {
            studentId: member.studentId,
            unitId: unit.unitId,
            count: rows.length,
            submittedCount: submitted.length,
            firstScore,
            firstResultCounts,
            latestScore: latest ? scoreOf(latest) : null,
            latestResultCounts: resultOf(latest),
            bestScore: best ? scoreOf(best) : null,
            bestResultCounts: resultOf(best),
            pendingCount: submitted.reduce((sum, row) => sum + row.pendingCount, 0),
            latestSubmittedAt,
            history: orderLearningAttempts(rows)
              .reverse()
              .map((row) => ({
                attemptId: runIdToUuid(row.runId),
                attemptNo: row.source.attemptNo,
                status: row.status,
                score: scoreOf(row),
                ...(row.submittedAt !== null ? { resultCounts: resultOf(row) } : {}),
                submittedAt: row.submittedAt,
              })),
          },
        ];
      }),
    );
    return courseProgressDataSchema.parse({ courseId, members, units, cells });
  }

  private linkedToLecture(unit: UnitRow, lecture: LectureRow): boolean {
    const parsed = lintDocument(unit.markdown).parsed;
    return parsed?.units.some((candidate) => candidate.lectureTitle === lecture.title) === true;
  }

  private attempts(
    namespaceId: string,
    studentId: string,
    courseId: string,
    unitId: string,
  ): AttemptRow[] {
    return z.array(attemptRowSchema).parse(
      this.getDb()
        .prepare(
          `SELECT h.namespace_id, h.run_id, h.student_id, h.source_type, h.assignment_id, h.course_id,
                  h.unit_id, h.attempt_no, h.feedback_mode, h.started_at, h.submitted_at
           FROM host_learning_attempts h
           LEFT JOIN host_course_attempt_sources s
             ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
           WHERE h.namespace_id = ? AND h.student_id = ? AND h.source_type = 'course'
             AND h.assignment_id IS NULL AND h.course_id = ? AND h.unit_id = ?
             AND s.run_id IS NULL
           ORDER BY h.attempt_no ASC`,
        )
        .all(namespaceId, studentId, courseId, unitId),
    );
  }

  private async attemptSummary(
    actor: ActorContext,
    courseId: string,
    unitId: string,
    releaseFeedback: (row: AttemptRow) => Promise<void>,
  ): Promise<StudentUnitAttemptSummary | null> {
    const rows = this.attempts(actor.namespaceId, actor.principalId, courseId, unitId);
    if (rows.length === 0) return null;

    const chronological: SubmittedCourseAttemptMetrics[] = [];
    for (const row of rows) {
      if (row.submitted_at === null) continue;
      await releaseFeedback(row);
      chronological.push(await projectSubmittedCourseAttemptMetrics(this.handle, actor, row.run_id));
    }
    return buildCourseAttemptSummary(
      rows.length,
      rows.some((row) => row.submitted_at === null),
      chronological,
    );
  }

  private async projectCourseItem(
    actor: ActorContext,
    courseId: string,
    item: VisibleItem,
    releaseFeedback: (row: AttemptRow) => Promise<void>,
  ): Promise<StudentCourseItem> {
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
        attempt: await this.attemptSummary(actor, courseId, item.unit.id, releaseFeedback),
      };
    }
    throw new Error('可见课程条目缺少对应资源。');
  }

  async listCourses(actor: ActorContext) {
    if (this.studentArchived(actor.namespaceId, actor.principalId)) {
      return studentCourseListDataSchema.parse({ courses: [] });
    }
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
              `SELECT DISTINCT h.unit_id
               FROM host_learning_attempts h
               LEFT JOIN host_course_attempt_sources s
                 ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
               WHERE h.namespace_id = ? AND h.student_id = ? AND h.source_type = 'course'
                 AND h.assignment_id IS NULL AND h.course_id = ? AND h.submitted_at IS NOT NULL
                 AND s.run_id IS NULL`,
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
          completedUnitCount: visibleUnits.filter((item) => item.unit && completed.has(item.unit.id))
            .length,
        };
      });
    return studentCourseListDataSchema.parse({ courses });
  }

  async courseDetail(
    actor: ActorContext,
    courseId: string,
    releaseFeedback: (row: AttemptRow) => Promise<void>,
  ) {
    const course = this.authorizedCourse(actor, courseId);
    const visible = this.visibleItems(actor.namespaceId, courseId);
    const items = await Promise.all(
      visible.map((item) => this.projectCourseItem(actor, courseId, item, releaseFeedback)),
    );
    return studentCourseDetailDataSchema.parse({
      id: course.course_id,
      name: course.title,
      description: course.description || null,
      items,
    });
  }

  private availableCourseContexts(
    actor: ActorContext,
  ): Array<{ readonly course: CourseRow; readonly items: VisibleItem[] }> {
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
      const lectureItems = items.filter(
        (item): item is VisibleItem & { readonly lecture: LectureRow } =>
          item.raw.item_type === 'lecture' && item.lecture !== undefined,
      );
      if (lectureItems.length === 0) return [];
      const summaries = lectureItems.map((item) => {
        const linkedUnit = items.find(
          (candidate) => candidate.unit && this.linkedToLecture(candidate.unit, item.lecture),
        );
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

  private enabledCapabilities(namespaceId: string): readonly ('steps' | 'ink')[] {
    const schema = z.object({ enabledCapabilities: z.array(z.enum(['steps', 'ink'])) });
    const fallback = { enabledCapabilities: ['steps', 'ink'] as ('steps' | 'ink')[] };
    return getValidatedKvPref(
      this.getDb(),
      namespaceId,
      '__ns__',
      'capability_profile',
      schema,
      { missing: fallback, invalid: fallback },
    ).enabledCapabilities;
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
    const companionUnits =
      visibleLecture.kind === 'lesson'
        ? []
        : items.flatMap((item) =>
            item.unit && this.linkedToLecture(item.unit, visibleLecture)
              ? [{ id: item.unit.id, title: item.unit.title, questionCount: item.unit.question_count }]
              : [],
          );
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

  unitContext(actor: ActorContext, courseId: string, unitId: string): CourseUnitContext {
    const course = this.authorizedCourse(actor, courseId);
    const unit = this.visibleItems(actor.namespaceId, courseId).find(
      (item) => item.unit?.id === unitId,
    )?.unit;
    if (!unit) return fail('NOT_FOUND', '课程练习不存在或尚未开放。', 404);
    return { course, unit };
  }

  visibleLesson(actor: ActorContext, lectureId: string, courseId: string | undefined) {
    const context =
      courseId === undefined
        ? this.availableCourseContexts(actor).find(({ items }) =>
            items.some((item) => item.lecture?.id === lectureId),
          )
        : {
            course: this.authorizedCourse(actor, courseId),
            items: this.visibleItems(actor.namespaceId, courseId),
          };
    const lecture = context?.items.find((item) => item.lecture?.id === lectureId)?.lecture;
    if (!context || lecture?.kind !== 'lesson') {
      return fail('NOT_FOUND', '讲练不存在或尚未开放。', 404);
    }
    return { course: context.course, lecture };
  }

  embeddedUnit(namespaceId: string, lecture: LectureRow): UnitRow | undefined {
    const db = this.getDb();
    if (hasCachedSqliteTable(db, 'host_content_lesson_units')) {
      const ids = z
        .array(z.object({ unit_id: z.string() }))
        .parse(
          db
            .prepare('SELECT unit_id FROM host_content_lesson_units WHERE namespace_id=? AND lecture_id=?')
            .all(namespaceId, lecture.id),
        );
      if (ids.length > 1) return undefined;
      const linked = ids[0];
      if (linked) {
        const unit = this.unit(namespaceId, linked.unit_id);
        return unit?.deleted_at === null && unit.question_count > 0 ? unit : undefined;
      }
    }
    const candidates = z
      .array(unitRowSchema)
      .parse(
        db
          .prepare(
            `SELECT id,spec_id,spec_version,title,topic,question_count,markdown,deleted_at,updated_at
             FROM host_library_units WHERE namespace_id=? AND markdown=? AND deleted_at IS NULL AND question_count>0 LIMIT 2`,
          )
          .all(namespaceId, lecture.markdown),
      );
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  lessonContext(actor: ActorContext, lectureId: string, courseId?: string): LessonContext {
    const { course, lecture } = this.visibleLesson(actor, lectureId, courseId);
    const unit = this.embeddedUnit(actor.namespaceId, lecture);
    if (!unit) return fail('NOT_FOUND', '讲练未关联可用的真实练习单元。', 404);
    return { course, lecture, unit };
  }
}
