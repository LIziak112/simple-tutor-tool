import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  batchLoadByIds,
  batchLoadCompletedCourseUnits,
  batchLoadCourseArchivedStates,
  batchLoadCourseItemHierarchies,
  batchLoadCourseItems,
  batchLoadCoursePublishAtStates,
  batchLoadLessonUnitLinks,
} from './course-catalog-batch-queries.js';
import { cachedParseDocument } from './dsl-cache.js';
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

export type CourseRow = z.infer<typeof courseRowSchema>;
export type LectureRow = z.infer<typeof lectureRowSchema>;
export type UnitRow = z.infer<typeof unitRowSchema>;
export type AttemptRow = z.infer<typeof attemptRowSchema>;
export type CourseUnitContext = { readonly course: CourseRow; readonly unit: UnitRow };
export type LessonContext = CourseUnitContext & { readonly lecture: LectureRow };

type ResolvedCatalogItem = {
  readonly raw: z.infer<typeof courseItemRowSchema>;
  readonly lecture: LectureRow | undefined;
  readonly unit: UnitRow | undefined;
  readonly resource: LectureRow | UnitRow | undefined;
  readonly publishAt: string | null;
  readonly corruptUnreleased: boolean;
  readonly isUnreleasedBySchedule: boolean;
  readonly status: 'deleted' | 'no-questions' | 'hidden' | 'scheduled' | 'visible';
};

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

  private resolveItemStatesBatch(
    namespaceId: string,
    rows: readonly z.infer<typeof courseItemRowSchema>[],
  ): Map<string, ResolvedCatalogItem> {
    const db = this.getDb();
    const lectures = batchLoadByIds(
      db,
      namespaceId,
      rows.filter((r) => r.item_type === 'lecture').map((r) => r.ref_id),
      'SELECT id, kind, title, markdown, deleted_at, updated_at FROM host_library_lectures WHERE namespace_id = ? AND id IN',
      lectureRowSchema,
    );
    const units = batchLoadByIds(
      db,
      namespaceId,
      rows.filter((r) => r.item_type === 'unit').map((r) => r.ref_id),
      'SELECT id, spec_id, spec_version, title, topic, question_count, markdown, deleted_at, updated_at FROM host_library_units WHERE namespace_id = ? AND id IN',
      unitRowSchema,
    );
    const publishStates = batchLoadCoursePublishAtStates(db, namespaceId, rows.map((r) => r.id));
    const activeLessonIds = [...lectures.values()]
      .filter((l) => l.kind === 'lesson' && l.deleted_at === null)
      .map((l) => l.id);
    const lessonUnitIdsMap = hasCachedSqliteTable(db, 'host_content_lesson_units')
      ? batchLoadLessonUnitLinks(db, namespaceId, activeLessonIds)
      : new Map<string, string[]>();
    const missingUnitIds = [...lessonUnitIdsMap.values()]
      .filter((arr) => arr.length === 1)
      .map((arr) => arr[0]!)
      .filter((uid) => !units.has(uid));
    if (missingUnitIds.length > 0) {
      const extraUnits = batchLoadByIds(
        db,
        namespaceId,
        missingUnitIds,
        'SELECT id, spec_id, spec_version, title, topic, question_count, markdown, deleted_at, updated_at FROM host_library_units WHERE namespace_id = ? AND id IN',
        unitRowSchema,
      );
      for (const [id, u] of extraUnits) units.set(id, u);
    }

    const nowMs = Date.parse(this.clock.nowIso());
    const out = new Map<string, ResolvedCatalogItem>();
    for (const raw of rows) {
      const lecture = raw.item_type === 'lecture' ? lectures.get(raw.ref_id) : undefined;
      const unit = raw.item_type === 'unit' ? units.get(raw.ref_id) : undefined;
      const { publishAt, corruptUnreleased } = publishStates.get(raw.id) ?? { publishAt: null, corruptUnreleased: false };
      const isUnreleasedBySchedule =
        corruptUnreleased || (publishAt !== null && Date.parse(publishAt) > nowMs);
      const resource = lecture ?? unit;
      let lessonEmbed: 'ok' | 'deleted' | 'no-questions' = 'ok';
      if (lecture?.kind === 'lesson' && lecture.deleted_at === null) {
        const linkedIds = lessonUnitIdsMap.get(lecture.id);
        if (linkedIds && linkedIds.length > 1) {
          lessonEmbed = 'no-questions';
        } else if (linkedIds && linkedIds.length === 1) {
          const linkedUnit = units.get(linkedIds[0]!);
          lessonEmbed = !linkedUnit || linkedUnit.deleted_at !== null
            ? 'deleted'
            : linkedUnit.question_count === 0
              ? 'no-questions'
              : 'ok';
        } else {
          lessonEmbed = this.lessonUnitState(namespaceId, lecture);
        }
      }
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
      out.set(raw.id, { raw, lecture, unit, resource, publishAt, corruptUnreleased, isUnreleasedBySchedule, status });
    }
    return out;
  }

  private filterVisible(
    items: Map<string, ResolvedCatalogItem>,
    hierarchy: ReturnType<CourseCatalogProjection['parentHierarchy']>,
  ): VisibleItem[] {
    if (hierarchy.wholeInvalid) return [];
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

  visibleItems(namespaceId: string, courseId: string): VisibleItem[] {
    const rows = this.catalogRows(namespaceId, courseId);
    const hierarchy = this.parentHierarchy(namespaceId, courseId, rows);
    if (hierarchy.wholeInvalid) return [];
    return this.filterVisible(this.resolveItemStatesBatch(namespaceId, rows), hierarchy);
  }

  private visibleItemsByCourse(namespaceId: string, courseIds: readonly string[]): Map<string, VisibleItem[]> {
    const result = new Map<string, VisibleItem[]>();
    if (courseIds.length === 0) return result;
    const db = this.getDb();
    const allRows = batchLoadCourseItems(db, namespaceId, courseIds, courseItemRowSchema.extend({ course_id: z.string() }));
    const validSectionsByCourse = new Map<string, Set<string>>();
    for (const cid of courseIds) validSectionsByCourse.set(cid, new Set());
    for (const row of allRows) {
      if (row.item_type === 'section') validSectionsByCourse.get(row.course_id)?.add(row.id);
    }
    const hierarchies = batchLoadCourseItemHierarchies(db, namespaceId, courseIds, validSectionsByCourse);
    const allStates = this.resolveItemStatesBatch(namespaceId, allRows);
    const byCourse = new Map<string, Map<string, ResolvedCatalogItem>>();
    for (const cid of courseIds) byCourse.set(cid, new Map());
    for (const row of allRows) {
      const st = allStates.get(row.id);
      if (st) byCourse.get(row.course_id)?.set(row.id, st);
    }
    for (const cid of courseIds) {
      const hierarchy = hierarchies.get(cid) ?? { wholeInvalid: false, teacherParents: {}, isolatedChildIds: new Set<string>() };
      result.set(cid, this.filterVisible(byCourse.get(cid)!, hierarchy));
    }
    return result;
  }

  draftAccessibleLecture(
    namespaceId: string,
    courseId: string,
    lectureId: string,
  ): LectureRow | undefined {
    const rows = this.catalogRows(namespaceId, courseId);
    const hierarchy = this.parentHierarchy(namespaceId, courseId, rows);
    if (hierarchy.wholeInvalid) return undefined;
    const items = this.resolveItemStatesBatch(namespaceId, rows);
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
      if (!ancestor || ancestor.status !== 'visible' || hierarchy.isolatedChildIds.has(ancestor.raw.id)) {
        return undefined;
      }
      parent = hierarchy.teacherParents[ancestor.raw.id];
    }
    return target.lecture;
  }

  teacherCatalog(namespaceId: string, courseId: string) {
    const rows = this.catalogRows(namespaceId, courseId);
    const parents = this.parentMap(namespaceId, courseId, rows);
    const states = this.resolveItemStatesBatch(namespaceId, rows);
    return rows.map((raw) => {
      const { unit, resource, publishAt, status } = states.get(raw.id)!;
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
    const parsed = cachedParseDocument(unit.markdown);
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
    parents: Readonly<Record<string, string | null>>,
  ): Promise<StudentCourseItem> {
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
    const db = this.getDb();
    const archivedByCourse = batchLoadCourseArchivedStates(db, actor.namespaceId, rows.map((r) => r.course_id));
    const activeCourses = rows.filter((course) => !archivedByCourse.get(course.course_id));
    const activeCourseIds = activeCourses.map((c) => c.course_id);
    const visibleByCourse = this.visibleItemsByCourse(actor.namespaceId, activeCourseIds);
    const completedByCourse = batchLoadCompletedCourseUnits(db, actor.namespaceId, actor.principalId, activeCourseIds);
    const courses = activeCourses.map((course) => {
      const items = visibleByCourse.get(course.course_id) ?? [];
      const visibleUnits = items.filter((item) => item.raw.item_type === 'unit' && item.unit);
      const completed = completedByCourse.get(course.course_id);
      return {
        id: course.course_id,
        name: course.title,
        description: course.description || null,
        visibleLectureCount: items.filter((item) => item.raw.item_type === 'lecture').length,
        visibleUnitCount: visibleUnits.length,
        completedUnitCount: completed
          ? visibleUnits.filter((item) => item.unit && completed.has(item.unit.id)).length
          : 0,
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
    const rows = this.catalogRows(actor.namespaceId, courseId);
    const hierarchy = this.parentHierarchy(actor.namespaceId, courseId, rows);
    const visible = hierarchy.wholeInvalid
      ? []
      : this.filterVisible(this.resolveItemStatesBatch(actor.namespaceId, rows), hierarchy);
    const items = await Promise.all(
      visible.map((item) => this.projectCourseItem(actor, courseId, item, releaseFeedback, hierarchy.teacherParents)),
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
    const db = this.getDb();
    const courses = z.array(courseRowSchema).parse(
      db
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
    const archivedByCourse = batchLoadCourseArchivedStates(db, actor.namespaceId, courses.map((c) => c.course_id));
    const active = courses.filter((course) => !archivedByCourse.get(course.course_id));
    const byCourse = this.visibleItemsByCourse(actor.namespaceId, active.map((c) => c.course_id));
    return active.map((course) => ({ course, items: byCourse.get(course.course_id) ?? [] }));
  }

  listLectures(actor: ActorContext) {
    const contexts = this.availableCourseContexts(actor);
    const groups = contexts.flatMap(({ course, items }) => {
      const lectureItems = items.filter(
        (item): item is VisibleItem & { readonly lecture: LectureRow } =>
          item.raw.item_type === 'lecture' && item.lecture !== undefined,
      );
      if (lectureItems.length === 0) return [];
      const unitByLectureTitle = new Map<string, UnitRow>();
      for (const candidate of items) {
        if (!candidate.unit) continue;
        const parsed = cachedParseDocument(candidate.unit.markdown);
        for (const parsedUnit of parsed.units) {
          if (parsedUnit.lectureTitle && !unitByLectureTitle.has(parsedUnit.lectureTitle)) {
            unitByLectureTitle.set(parsedUnit.lectureTitle, candidate.unit);
          }
        }
      }
      const summaries = lectureItems.map((item) => {
        const linkedUnit = unitByLectureTitle.get(item.lecture.title);
        return {
          id: item.lecture.id,
          kind: item.lecture.kind,
          title: item.lecture.title,
          topic: linkedUnit?.topic || null,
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
