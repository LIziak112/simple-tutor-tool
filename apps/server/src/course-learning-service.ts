import { sanitizeProjectedViewForActor } from './learning-review-projection.js';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { cachedParseDocument, extractFrontmatterFast } from './dsl-cache.js';
import type { ActorContext, ActorOpaqueId, Clock, RunId, SpecId } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  ATTEMPT_TIME_UP_GRACE_SEC,
  kernelAssignmentAttemptSchema,
  lessonLandingDataSchema,
  practiceRecommendationSchema,
  studentUnitLandingDataSchema,
  type CourseItemUpdateRequest,
  type LessonRestartRequest,
  type PracticeFeedbackMode,
} from '@tutor/contract';
import { ensureAssignmentSchema } from './assignment-schema.js';
import {
  AttemptSettlementCoordinator,
  countViewDeliveryProgress,
  recordHostRunOrigin,
} from './attempt-settlement-coordinator.js';
import {
  attemptRowSchema,
  CourseCatalogProjection,
  courseDirectoryOrderSql,
  CourseLearningError,
  digest,
  fail,
  operationIdSchema,
  principalIdSchema,
  runIdSchema,
  specIdSchema,
  type AttemptRow,
  type CourseUnitContext,
  type LectureRow,
  type UnitRow,
} from './course-catalog-projection.js';
import {
  buildCourseAttemptSummary,
  buildHostCourseUnitPreset,
  buildHostLessonPreset,
  HOST_COURSE_UNIT_BLIND_PRESET_ID,
  HOST_COURSE_UNIT_INSTANT_PRESET_ID,
  HOST_LESSON_PRESET_ID,
  isCourseRunSubmittable,
  projectSubmittedCourseAttemptMetrics,
  resolveCourseUnitAttemptMode,
  type SubmittedCourseAttemptMetrics,
} from './course-lesson-policy.js';
import { runIdToUuid } from './host-crypto-primitives.js';
import { hasCachedSqliteTable, registerInitializedSqliteTables } from './host-stagec-kv.js';
import { orderingReviewLocator, readPracticeFeedbackSettings } from './ordering-review-policy.js';

const courseLearningInitializedDbs = new WeakSet<Database.Database>();

export { CourseLearningError, courseDirectoryOrderSql };

type OriginRecorder = (run: {
  readonly runId: RunId;
  readonly namespaceId: ActorContext['namespaceId'];
  readonly learnerOpaqueId: ActorOpaqueId;
  readonly originErasureSeq?: number;
}) => void;

export class CourseLearningService {
  private readonly catalog: CourseCatalogProjection;
  private readonly settlement: AttemptSettlementCoordinator;

  constructor(
    private readonly getDb: () => Database.Database,
    private readonly handle: RestartableOwnClassKernel,
    private readonly clock: Clock,
    private readonly recordOrigin?: OriginRecorder | undefined,
    private readonly latestErasureSeq: () => number = () => 0,
    settlement?: AttemptSettlementCoordinator | undefined,
  ) {
    this.catalog = new CourseCatalogProjection(this.getDb, this.handle, this.clock);
    this.settlement = settlement ?? new AttemptSettlementCoordinator(this.getDb, this.handle, this.clock);
    this.ensureSchema();
    this.handle?.app?.presets?.register(buildHostLessonPreset());
  }

  ensureSchema(): void {
    const db = this.getDb();
    ensureAssignmentSchema(db);
    if (courseLearningInitializedDbs.has(db)) {
      return;
    }
    db.exec(`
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
    courseLearningInitializedDbs.add(db);
    registerInitializedSqliteTables(db, ['host_course_attempt_sources', 'host_lesson_redo_operations']);
  }

  private exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
    return this.handle.app.kernel.engine._withWriteLock(key, operation);
  }

  teacherCatalog(namespaceId: string, courseId: string) {
    return this.catalog.teacherCatalog(namespaceId, courseId);
  }

  updateCatalogItem(actor: ActorContext, id: string, input: CourseItemUpdateRequest) {
    return this.catalog.updateCatalogItem(actor, id, input);
  }

  teacherStudentView(namespaceId: string, courseId: string, studentId: string, studentName: string) {
    return this.catalog.teacherStudentView(namespaceId, courseId, studentId, studentName);
  }

  teacherProgress(
    actor: ActorContext,
    courseId: string,
    members: readonly { studentId: string; displayName: string; archived: boolean }[],
  ) {
    return this.catalog.teacherProgress(actor, courseId, members);
  }

  listCourses(actor: ActorContext) {
    return this.catalog.listCourses(actor);
  }

  courseDetail(actor: ActorContext, courseId: string) {
    return this.catalog.courseDetail(actor, courseId, (row) => this.releaseCourseFeedback(actor, row));
  }

  listLectures(actor: ActorContext) {
    return this.catalog.listLectures(actor);
  }

  lectureDetail(actor: ActorContext, lectureId: string, courseId?: string | undefined) {
    return this.catalog.lectureDetail(actor, lectureId, courseId);
  }

  private latestLessonAttempt(namespaceId: string, studentId: string, courseId: string, lectureId: string): AttemptRow | undefined {
    const raw = this.getDb()
      .prepare(
        `SELECT h.namespace_id, h.run_id, h.student_id, h.source_type, h.assignment_id,
                h.course_id, h.unit_id, h.attempt_no, h.feedback_mode, h.started_at, h.submitted_at
         FROM host_learning_attempts h
         INNER JOIN host_course_attempt_sources s ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
         WHERE h.namespace_id = ? AND h.student_id = ? AND h.source_type = 'course'
           AND h.assignment_id IS NULL AND h.course_id = ? AND s.lecture_id = ?
         ORDER BY h.attempt_no DESC LIMIT 1`,
      )
      .get(namespaceId, studentId, courseId, lectureId);
    return raw ? attemptRowSchema.parse(raw) : undefined;
  }

  private latestUnitAttempt(namespaceId: string, studentId: string, courseId: string, unitId: string): AttemptRow | undefined {
    const raw = this.getDb()
      .prepare(
        `SELECT h.namespace_id, h.run_id, h.student_id, h.source_type, h.assignment_id,
                h.course_id, h.unit_id, h.attempt_no, h.feedback_mode, h.started_at, h.submitted_at
         FROM host_learning_attempts h
         LEFT JOIN host_course_attempt_sources s ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
         WHERE h.namespace_id = ? AND h.student_id = ? AND h.source_type = 'course'
           AND h.assignment_id IS NULL AND h.course_id = ? AND h.unit_id = ? AND s.run_id IS NULL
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
         FROM host_learning_attempts WHERE namespace_id = ? AND run_id = ? AND source_type = 'course'`,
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

  private courseSpecId(namespaceId: string, courseId: string, unit: UnitRow, isLesson = false, perQuestion = false): SpecId {
    const prefix = isLesson ? 'course_lesson_' : perQuestion ? 'course_instant_' : 'course_';
    return specIdSchema.parse(`${prefix}${digest(`${namespaceId}:${courseId}:${unit.id}:${unit.spec_version}`)}`);
  }

  private async ensureCourseSpec(
    actor: ActorContext,
    courseId: string,
    unit: UnitRow,
    isLesson = false,
    perQuestion = false,
  ): Promise<SpecId> {
    this.handle.app.presets.register(isLesson ? buildHostLessonPreset() : buildHostCourseUnitPreset(perQuestion));
    const specId = this.courseSpecId(actor.namespaceId, courseId, unit, isLesson, perQuestion);
    const existing = this.handle.app.kernel.engine
      .exportPersistenceSnapshot()
      .compiledSpecs.some((spec) => spec.namespaceId === actor.namespaceId && spec.specId === specId && spec.version === unit.spec_version);
    if (existing) return specId;
    const presetId = isLesson
      ? HOST_LESSON_PRESET_ID
      : perQuestion
        ? HOST_COURSE_UNIT_INSTANT_PRESET_ID
        : HOST_COURSE_UNIT_BLIND_PRESET_ID;
    const published = await this.handle.app.compileAndPublish(this.authorActor(actor.namespaceId), {
      documentKind: 'ownclass.md-dsl',
      specId,
      specVersion: unit.spec_version,
      presetId,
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
        ? this.catalog.lessonContext(actor, source.lecture_id, attempt.course_id)
        : this.catalog.unitContext(actor, attempt.course_id, attempt.unit_id);
      return current.unit.id === attempt.unit_id;
    } catch (error) {
      if (error instanceof CourseLearningError) return false;
      throw error;
    }
  }

  private async courseAttemptData(actor: ActorContext, attempt: AttemptRow) {
    const projected = await this.handle.app.kernel.engine.getView(actor, attempt.run_id);
    if (!projected.ok) throw new Error(projected.error.message);
    const sanitizedView = await sanitizeProjectedViewForActor(this.handle, actor, attempt.run_id, projected.value);
    const isLesson = Boolean(
      this.getDb()
        .prepare('SELECT 1 FROM host_course_attempt_sources WHERE namespace_id = ? AND run_id = ?')
        .get(actor.namespaceId, attempt.run_id),
    );
    return {
      ...kernelAssignmentAttemptSchema.parse({
        attemptId: runIdToUuid(attempt.run_id),
        runId: attempt.run_id,
        attemptNo: attempt.attempt_no,
        submittedAt: attempt.submitted_at,
        feedbackMode: attempt.feedback_mode,
        allowPerQuestionFeedback:
          attempt.feedback_mode === 'per_question' ||
          readPracticeFeedbackSettings(this.getDb(), actor.namespaceId).practiceFeedbackPolicy !== 'after_attempt',
        allowedActions: {
          submit: attempt.submitted_at === null && (!isLesson || isCourseRunSubmittable(sanitizedView)),
          redo: this.canRedo(actor, attempt),
        },
      }),
      view: sanitizedView,
    };
  }

  private async startCourseAttempt(
    actor: ActorContext,
    context: CourseUnitContext,
    lecture?: LectureRow | undefined,
    redo?: { operationId: string; previousRunId: RunId },
    requestedFeedbackMode?: PracticeFeedbackMode | undefined,
    timeLimitMinutes?: number | undefined,
  ) {
    this.ensureSchema();
    const db = this.getDb();
    const isLesson = lecture !== undefined;
    const feedbackMode: PracticeFeedbackMode = isLesson
      ? 'per_question'
      : resolveCourseUnitAttemptMode(db, actor.namespaceId, context.unit.markdown, requestedFeedbackMode);
    const attemptNoRow = z.object({ next_attempt: z.number().int().min(1) }).parse(
      lecture
        ? db
            .prepare(
              `SELECT COALESCE(MAX(h.attempt_no), 0) + 1 AS next_attempt
               FROM host_learning_attempts h
               INNER JOIN host_course_attempt_sources s
                 ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
               WHERE h.namespace_id = ? AND h.student_id = ? AND h.source_type = 'course'
                 AND h.assignment_id IS NULL AND h.course_id = ? AND s.lecture_id = ?`,
            )
            .get(actor.namespaceId, actor.principalId, context.course.course_id, lecture.id)
        : db
            .prepare(
              `SELECT COALESCE(MAX(h.attempt_no), 0) + 1 AS next_attempt
               FROM host_learning_attempts h
               LEFT JOIN host_course_attempt_sources s
                 ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
               WHERE h.namespace_id = ? AND h.student_id = ? AND h.source_type = 'course'
                 AND h.assignment_id IS NULL AND h.course_id = ? AND h.unit_id = ?
                 AND s.run_id IS NULL`,
            )
            .get(actor.namespaceId, actor.principalId, context.course.course_id, context.unit.id),
    );
    const specId = await this.ensureCourseSpec(
      actor,
      context.course.course_id,
      context.unit,
      isLesson,
      !isLesson && feedbackMode === 'per_question',
    );
    const scopeKey = lecture ? `lesson:${lecture.id}` : 'unit';
    const operationId = operationIdSchema.parse(
      `course_${digest(`${actor.namespaceId}:${actor.principalId}:${context.course.course_id}:${context.unit.id}:${scopeKey}:${attemptNoRow.next_attempt}`)}`,
    );
    const expectedOriginSeq = this.latestErasureSeq() + 1;
    const nowIso = this.clock.nowIso();
    const started = await this.handle.app.startRun(
      {
        actor,
        operationId,
        spec: { kind: 'registered', specId, specVersion: context.unit.spec_version },
        ...(isLesson || timeLimitMinutes === undefined
          ? {}
          : {
              policyOverrides: {
                timing: {
                  mode: 'hard_deadline' as const,
                  limitSeconds: timeLimitMinutes * 60,
                  sharedClockScope: 'run' as const,
                  gracePeriodSeconds: ATTEMPT_TIME_UP_GRACE_SEC,
                },
              },
            }),
        hostAnchor: {
          containerType: 'course',
          containerId: context.course.course_id,
          locator: orderingReviewLocator(db, actor.namespaceId),
        },
      },
      (run) => {
        recordHostRunOrigin(db, run, expectedOriginSeq, Date.parse(run.createdAt) || Date.now());
        if (lecture) {
          db.prepare(
            'INSERT INTO host_course_attempt_sources (namespace_id, run_id, course_id, unit_id, lecture_id) VALUES (?, ?, ?, ?, ?)',
          ).run(actor.namespaceId, run.runId, context.course.course_id, context.unit.id, lecture.id);
        }
        db.prepare(
          `INSERT INTO host_learning_attempts
            (namespace_id, run_id, student_id, source_type, assignment_id, course_id, unit_id, started_at, submitted_at, attempt_no, feedback_mode)
           VALUES (?, ?, ?, 'course', NULL, ?, ?, ?, NULL, ?, ?)`,
        ).run(
          actor.namespaceId,
          run.runId,
          actor.principalId,
          context.course.course_id,
          context.unit.id,
          nowIso,
          attemptNoRow.next_attempt,
          feedbackMode,
        );
        if (redo) this.recordLessonRedo(actor, redo.operationId, redo.previousRunId, run.runId);
      },
    );
    if (!started.ok) throw new Error(started.error.message);
    this.recordOrigin?.({ ...started.value.run, originErasureSeq: expectedOriginSeq });
    const stored = this.attemptByRun(actor.namespaceId, started.value.run.runId);
    if (!stored) throw new Error('课程作答创建后未能读取。');
    return this.courseAttemptData(actor, stored);
  }

  async lessonLanding(actor: ActorContext, lectureId: string, requestedCourseId?: string | undefined) {
    const { course, lecture } = this.catalog.visibleLesson(actor, lectureId, requestedCourseId);
    const matchedUnit = this.catalog.embeddedUnit(actor.namespaceId, lecture);
    const lectureTopic = extractFrontmatterFast(lecture.markdown)?.topic;
    const typeDistribution: Record<string, number> = {};
    if (matchedUnit) {
      const parsedUnit = cachedParseDocument(matchedUnit.markdown);
      for (const u of parsedUnit?.units ?? []) {
        for (const q of u.questions) typeDistribution[q.type] = (typeDistribution[q.type] ?? 0) + 1;
      }
    }

    const attemptRows = z.array(attemptRowSchema).parse(
      this.getDb()
        .prepare(
          `SELECT h.namespace_id, h.run_id, h.student_id, h.source_type, h.assignment_id,
                  h.course_id, h.unit_id, h.attempt_no, h.feedback_mode, h.started_at, h.submitted_at
           FROM host_learning_attempts h
           INNER JOIN host_course_attempt_sources s ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
           WHERE h.namespace_id = ? AND h.student_id = ? AND h.source_type = 'course'
             AND h.assignment_id IS NULL AND h.course_id = ? AND s.lecture_id = ?
           ORDER BY h.attempt_no DESC`,
        )
        .all(actor.namespaceId, actor.principalId, course.course_id, lectureId),
    );

    const attempts = [];
    const submittedEntries: Array<{ attemptNo: number; metrics: SubmittedCourseAttemptMetrics }> = [];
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
      await this.releaseCourseFeedback(actor, row);
      const metrics = await projectSubmittedCourseAttemptMetrics(this.handle, actor, row.run_id);
      attempts.push({
        attemptId: runIdToUuid(row.run_id),
        attemptNo: row.attempt_no,
        status: metrics.status,
        score: metrics.score,
        ...(metrics.resultCounts ? { resultCounts: metrics.resultCounts } : {}),
        startedAt: row.started_at,
        submittedAt: row.submitted_at,
      });
      submittedEntries.push({ attemptNo: row.attempt_no, metrics });
    }

    const chronologicalSubmitted = [...submittedEntries]
      .sort((a, b) => a.attemptNo - b.attemptNo)
      .map((entry) => entry.metrics);
    const summary =
      attemptRows.length === 0
        ? null
        : buildCourseAttemptSummary(
            attemptRows.length,
            attemptRows.some((row) => row.submitted_at === null),
            chronologicalSubmitted,
          );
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

  async unitLanding(actor: ActorContext, courseId: string, unitId: string) {
    const { course, unit } = this.catalog.unitContext(actor, courseId, unitId);
    const parsedUnit = cachedParseDocument(unit.markdown);
    const typeDistribution: Record<string, number> = {};
    for (const u of parsedUnit.units) {
      for (const q of u.questions) {
        typeDistribution[q.type] = (typeDistribution[q.type] ?? 0) + 1;
      }
    }
    const rawRecommendation = parsedUnit.frontmatter?.practice ?? parsedUnit.units[0]?.practice;
    const checkedRecommendation =
      rawRecommendation !== undefined ? practiceRecommendationSchema.safeParse(rawRecommendation) : undefined;
    const practiceRecommendation = checkedRecommendation?.success ? checkedRecommendation.data : null;

    const attemptRows = z.array(attemptRowSchema).parse(
      this.getDb()
        .prepare(
          `SELECT h.namespace_id, h.run_id, h.student_id, h.source_type, h.assignment_id,
                  h.course_id, h.unit_id, h.attempt_no, h.feedback_mode, h.started_at, h.submitted_at
           FROM host_learning_attempts h
           LEFT JOIN host_course_attempt_sources s ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
           WHERE h.namespace_id = ? AND h.student_id = ? AND h.source_type = 'course'
             AND h.assignment_id IS NULL AND h.course_id = ? AND h.unit_id = ? AND s.run_id IS NULL
           ORDER BY h.attempt_no DESC`,
        )
        .all(actor.namespaceId, actor.principalId, course.course_id, unit.id),
    );

    const attempts = [];
    const submittedEntries: Array<{ attemptNo: number; metrics: SubmittedCourseAttemptMetrics }> = [];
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
      await this.releaseCourseFeedback(actor, row);
      const metrics = await projectSubmittedCourseAttemptMetrics(this.handle, actor, row.run_id);
      attempts.push({
        attemptId: runIdToUuid(row.run_id),
        attemptNo: row.attempt_no,
        status: metrics.status,
        score: metrics.score,
        ...(metrics.resultCounts ? { resultCounts: metrics.resultCounts } : {}),
        startedAt: row.started_at,
        submittedAt: row.submitted_at,
      });
      submittedEntries.push({ attemptNo: row.attempt_no, metrics });
    }

    const chronologicalSubmitted = [...submittedEntries]
      .sort((a, b) => a.attemptNo - b.attemptNo)
      .map((entry) => entry.metrics);
    const summary =
      attemptRows.length === 0
        ? null
        : buildCourseAttemptSummary(
            attemptRows.length,
            attemptRows.some((row) => row.submitted_at === null),
            chronologicalSubmitted,
          );
    const fmTopic =
      typeof parsedUnit.frontmatter?.topic === 'string' ? parsedUnit.frontmatter.topic.trim() : '';
    const topic = unit.topic.trim() || fmTopic || null;

    return studentUnitLandingDataSchema.parse({
      courseId: course.course_id,
      courseName: course.title,
      unitId: unit.id,
      title: unit.title,
      topic,
      questionCount: unit.question_count,
      typeDistribution,
      practiceRecommendation,
      attempts,
      summary,
    });
  }

  private openKey(actor: ActorContext, courseId: string) {
    return JSON.stringify([actor.namespaceId, actor.principalId, courseId, 'open']);
  }

  async openLesson(actor: ActorContext, lectureId: string, courseId: string | undefined) {
    const prevalidated =
      courseId === undefined
        ? this.catalog.visibleLesson(actor, lectureId, undefined).course.course_id
        : courseId;
    return this.exclusive(this.openKey(actor, prevalidated), async () => {
      const previous = this.latestLessonAttempt(actor.namespaceId, actor.principalId, prevalidated, lectureId);
      if (previous) {
        if (previous.submitted_at === null) this.lessonDraftContext(actor, previous, lectureId);
        return this.courseAttemptData(actor, previous);
      }
      const context = this.catalog.lessonContext(actor, lectureId, prevalidated);
      return this.startCourseAttempt(actor, context, context.lecture);
    });
  }

  private recordLessonRedo(actor: ActorContext, operationId: string, previousRunId: RunId, nextRunId: RunId) {
    this.getDb()
      .prepare('INSERT INTO host_lesson_redo_operations(namespace_id,student_id,operation_id,previous_run_id,next_run_id) VALUES (?,?,?,?,?)')
      .run(actor.namespaceId, actor.principalId, operationId, previousRunId, nextRunId);
  }

  async redoLesson(
    actor: ActorContext,
    lectureId: string,
    course: string | undefined,
    request: { runId: string } | LessonRestartRequest,
  ) {
    const courseId = this.catalog.visibleLesson(actor, lectureId, course).course.course_id;
    return this.exclusive(this.openKey(actor, courseId), async () => {
      const db = this.getDb();
      const candidates = z.array(attemptRowSchema).parse(
        db
          .prepare(
            `SELECT h.* FROM host_learning_attempts h JOIN host_course_attempt_sources s
             ON s.namespace_id=h.namespace_id AND s.run_id=h.run_id AND s.course_id=h.course_id AND s.unit_id=h.unit_id
             WHERE h.namespace_id=? AND h.student_id=? AND h.course_id=? AND h.source_type='course' AND s.lecture_id=?
             ORDER BY h.attempt_no DESC,h.started_at DESC,h.run_id DESC`,
          )
          .all(actor.namespaceId, actor.principalId, courseId, lectureId),
      );
      const previous = candidates.find((row) =>
        'runId' in request ? row.run_id === request.runId : runIdToUuid(row.run_id) === request.expectedAttemptId,
      );
      if (!previous) return fail('ATTEMPT_NOT_FOUND', '课程作答与当前讲练不匹配。', 404);
      const context = this.catalog.lessonContext(actor, lectureId, courseId);
      const operationId = 'operationId' in request ? request.operationId : `from:${previous.run_id}`;
      const operation = z.object({ previous_run_id: runIdSchema, next_run_id: runIdSchema }).optional().parse(
        db
          .prepare('SELECT previous_run_id,next_run_id FROM host_lesson_redo_operations WHERE namespace_id=? AND student_id=? AND operation_id=?')
          .get(actor.namespaceId, actor.principalId, operationId),
      );
      if (operation && operation.previous_run_id !== previous.run_id) {
        return fail('LESSON_RESTART_STALE', '这次操作对应另一轮作答，请刷新后重试。', 409);
      }
      const fromPrevious = z.object({ next_run_id: runIdSchema }).optional().parse(
        db
          .prepare('SELECT next_run_id FROM host_lesson_redo_operations WHERE namespace_id=? AND student_id=? AND previous_run_id=? LIMIT 1')
          .get(actor.namespaceId, actor.principalId, previous.run_id),
      );
      const nextRun = operation?.next_run_id ?? fromPrevious?.next_run_id;
      if (nextRun) {
        const next = candidates.find((row) => row.run_id === nextRun);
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

  async openUnit(
    actor: ActorContext,
    courseId: string,
    unitId: string,
    requestedFeedbackMode?: PracticeFeedbackMode | undefined,
    timeLimitMinutes?: number | undefined,
  ) {
    return this.exclusive(this.openKey(actor, courseId), async () => {
      const previous = this.latestUnitAttempt(actor.namespaceId, actor.principalId, courseId, unitId);
      if (previous?.submitted_at) return this.courseAttemptData(actor, previous);
      const context = this.catalog.unitContext(actor, courseId, unitId);
      const latest = this.latestUnitAttempt(actor.namespaceId, actor.principalId, courseId, unitId);
      if (latest) return this.courseAttemptData(actor, latest);
      return this.startCourseAttempt(actor, context, undefined, undefined, requestedFeedbackMode, timeLimitMinutes);
    });
  }

  async redoUnit(
    actor: ActorContext,
    courseId: string,
    unitId: string,
    rawRunId: string,
    requestedFeedbackMode?: PracticeFeedbackMode | undefined,
    timeLimitMinutes?: number | undefined,
  ) {
    const runId = runIdSchema.parse(rawRunId);
    return this.exclusive(this.openKey(actor, courseId), async () => {
      const attempt = this.attemptByRun(actor.namespaceId, runId);
      if (!attempt || attempt.student_id !== actor.principalId || attempt.course_id !== courseId || attempt.unit_id !== unitId) {
        return fail('ATTEMPT_NOT_FOUND', '课程作答与当前练习不匹配。', 404);
      }
      const lessonSource = this.getDb()
        .prepare('SELECT 1 FROM host_course_attempt_sources WHERE namespace_id = ? AND run_id = ?')
        .get(actor.namespaceId, runId);
      if (lessonSource) return fail('ATTEMPT_NOT_FOUND', '课程作答与当前练习不匹配。', 404);
      const context = this.catalog.unitContext(actor, courseId, unitId);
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
      return this.startCourseAttempt(actor, context, undefined, undefined, requestedFeedbackMode, timeLimitMinutes);
    });
  }

  private async releaseCourseFeedback(actor: ActorContext, attempt: AttemptRow): Promise<void> {
    if (attempt.submitted_at === null) return;
    const anchor = this.handle.app.kernel.engine.getRunAnchor(attempt.run_id);
    if (!anchor || anchor.frozenPolicies.feedback.mode !== 'manual_release' || anchor.runtimeOverrides.reviewReleased) {
      return;
    }
    await this.settlement.ensureReviewReleased({
      namespaceId: actor.namespaceId,
      runId: attempt.run_id,
      policyActor: this.policyActor(actor),
      operationPrefix: 'course_release',
    });
  }

  private async submitCourseAttempt(actor: ActorContext, attempt: AttemptRow, context: CourseUnitContext) {
    if (context.course.course_id !== attempt.course_id || context.unit.id !== attempt.unit_id) {
      return fail('ATTEMPT_NOT_FOUND', '课程作答来源已失效。', 404);
    }
    const boot = await this.handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, attempt.run_id);
    if (!boot.ok) throw new Error(boot.error.message);
    if (!isCourseRunSubmittable(boot.value.view)) {
      return fail('COURSE_INCOMPLETE', '请先提交全部题目，再确认交卷。', 409);
    }
    const progress = countViewDeliveryProgress(boot.value.view, boot.value.spec);
    const anchor = this.handle.app.kernel.engine.getRunAnchor(attempt.run_id);
    const settled = await this.settlement.settleAttempt({
      namespaceId: actor.namespaceId,
      runId: attempt.run_id,
      studentId: actor.principalId,
      sourceType: 'course',
      releasePolicy: attempt.feedback_mode,
      answeredCount: progress.answeredCount,
      requiredCount: progress.requiredCount,
      policyActor: this.policyActor(actor),
      operationPrefix: 'course_release',
      shouldRelease: () => anchor?.frozenPolicies.feedback.mode === 'manual_release',
    });
    return this.courseAttemptData(actor, { ...attempt, submitted_at: settled.submittedAt });
  }

  async submitLesson(actor: ActorContext, lectureId: string, requestedCourseId: string | undefined, rawRunId: string) {
    const runId = runIdSchema.parse(rawRunId);
    return this.exclusive(`${actor.namespaceId}:${runId}:submit`, async () => {
      const attempt = this.attemptByRun(actor.namespaceId, runId);
      if (!attempt || attempt.student_id !== actor.principalId) {
        return fail('ATTEMPT_NOT_FOUND', '课程作答不存在。', 404);
      }
      const source = z.object({ course_id: z.string().uuid(), unit_id: z.string(), lecture_id: z.string().uuid() }).optional().parse(
        this.getDb()
          .prepare('SELECT course_id, unit_id, lecture_id FROM host_course_attempt_sources WHERE namespace_id = ? AND run_id = ?')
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
      if (!attempt || attempt.student_id !== actor.principalId || attempt.course_id !== courseId || attempt.unit_id !== unitId) {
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
      const context = this.catalog.unitContext(actor, courseId, unitId);
      return this.submitCourseAttempt(actor, attempt, context);
    });
  }

  private lessonDraftContext(actor: ActorContext, attempt: AttemptRow, lectureId: string): CourseUnitContext {
    const source = z.object({ course_id: z.string(), unit_id: z.string(), lecture_id: z.string() }).optional().parse(
      this.getDb()
        .prepare('SELECT course_id,unit_id,lecture_id FROM host_course_attempt_sources WHERE namespace_id=? AND run_id=?')
        .get(actor.namespaceId, attempt.run_id),
    );
    if (
      attempt.student_id !== actor.principalId ||
      !source ||
      source.course_id !== attempt.course_id ||
      source.unit_id !== attempt.unit_id ||
      source.lecture_id !== lectureId
    ) {
      return fail('UNAUTHORIZED', '课程作答来源不匹配。', 403);
    }
    const course = this.catalog.authorizedCourse(actor, attempt.course_id);
    const lecture = this.catalog.draftAccessibleLecture(actor.namespaceId, attempt.course_id, lectureId);
    if (!lecture) return fail('NOT_FOUND', '讲练不存在或尚未开放。', 404);
    const parsed = lecture.kind === 'lesson' ? cachedParseDocument(lecture.markdown) : undefined;
    const emptyLesson =
      parsed?.frontmatter?.kind === 'lesson' &&
      parsed.units.length === 0 &&
      !parsed.issues.some((issue) => issue.level === 'error');
    const current = lecture.kind === 'lesson' && !emptyLesson ? this.catalog.lessonContext(actor, lectureId, attempt.course_id) : undefined;
    if (current?.unit.id === attempt.unit_id) return current;
    const historicalUnit = this.catalog.unit(actor.namespaceId, attempt.unit_id);
    if (
      !historicalUnit ||
      !hasCachedSqliteTable(this.getDb(), 'host_content_lesson_supersessions')
    ) {
      return fail('UNAUTHORIZED', '课程作答来源已失效。', 403);
    }
    const transitions = z.array(z.object({ old_unit_id: z.string(), new_unit_id: z.string().nullable() })).parse(
      this.getDb()
        .prepare('SELECT old_unit_id,new_unit_id FROM host_content_lesson_supersessions WHERE namespace_id=? AND lecture_id=?')
        .all(actor.namespaceId, lectureId),
    );
    const target = current?.unit.id ?? null;
    const queue = [attempt.unit_id];
    const visited = new Set<string>();
    for (let i = 0; i < queue.length; i++) {
      const from = queue[i];
      if (from === undefined || visited.has(from)) continue;
      visited.add(from);
      for (const edge of transitions.filter((value) => value.old_unit_id === from)) {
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
      : this.catalog.unitContext(actor, attempt.course_id, attempt.unit_id);
    if (current.unit.id !== attempt.unit_id) return fail('UNAUTHORIZED', '课程作答来源已失效。', 403);
  }

  async authorizeRun(actor: ActorContext, rawRunId: string, commandKind?: string, manualGrade = false): Promise<void> {
    const parsed = runIdSchema.safeParse(rawRunId);
    if (!parsed.success) return;
    const attempt = this.attemptByRun(actor.namespaceId, parsed.data);
    if (!attempt) return;
    if (commandKind === 'update_runtime_override') return fail('UNAUTHORIZED', '课程反馈公布由宿主策略管理。', 403);
    const teacher = actor.hostMeta?.['role'] === 'teacher';
    if (attempt.submitted_at !== null && commandKind !== undefined && !(teacher && commandKind === 'record_verdict' && manualGrade)) {
      return fail('ALREADY_SUBMITTED', '已交卷，不能继续修改。', 409);
    }
    if (teacher) return;
    if (attempt.student_id !== actor.principalId) return fail('UNAUTHORIZED', '无权访问该课程作答。', 403);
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
    return (
      body.hostAnchor?.['containerType'] === 'course' ||
      (typeof specId === 'string' &&
        (specId.startsWith('course_') ||
          this.handle.app.kernel.engine
            .exportPersistenceSnapshot()
            .compiledSpecs.some((spec) => spec.namespaceId === namespaceId && spec.specId === specId && spec.specId.startsWith('course_'))))
    );
  }
}
