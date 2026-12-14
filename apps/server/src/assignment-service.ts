import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import {
  KERNEL_ID_PATTERN,
  computeJcsDigest,
  type ActorContext,
  type ActorOpaqueId,
  type Clock,
  type OperationId,
  type PrincipalId,
  type RunId,
  type SpecId,
  type SpecVersion,
} from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  ATTEMPT_TIME_UP_GRACE_SEC,
  assignmentCheckDataSchema,
  assignmentCheckRequestSchema,
  assignmentCreateRequestSchema,
  assignmentDetailDataSchema,
  assignmentListQuerySchema,
  assignmentUpdateRequestSchema,
  attemptStartOptionsRequestSchema,
  defaultAssignmentTitle,
  studentAssignmentListDataSchema,
  teacherAssignmentSchema,
  type AssignmentCreateRequest,
  type AssignmentStatus,
  type AssignmentUpdateRequest,
  type PracticeWorkflowStartOptions,
} from '@tutor/contract';
import {
  assignmentPreset,
  publishAssignmentSpecs,
  resolveAssignmentModeSpec,
} from './assignment-spec-publisher.js';
import {
  AttemptSettlementCoordinator,
  countViewDeliveryProgress,
  recordHostRunOrigin,
} from './attempt-settlement-coordinator.js';
import { readHistoricalGraceView } from './host-answer-drafts.js';
import { publicStudentId, runIdToUuid } from './host-crypto-primitives.js';
import { projectRunForActor } from './learning-attempt-projector.js';
import { orderingReviewLocator } from './ordering-review-policy.js';

export { assignmentPreset };

export class AssignmentError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 413 | 415 = 400,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const fail = (
  code: string,
  message: string,
  status: 400 | 403 | 404 | 409 | 413 | 415 = 400,
  extra?: Record<string, unknown>,
): never => {
  throw new AssignmentError(code, message, status, extra);
};

const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const idSchema = z.string().min(1).max(128).regex(KERNEL_ID_PATTERN);
const runIdSchema = idSchema.transform((value) => value as RunId);
const specIdSchema = idSchema.transform((value) => value as SpecId);
const principalIdSchema = idSchema.transform((value) => value as PrincipalId);
const opId = (value: string) => idSchema.transform((v) => v as OperationId).parse(value);
const specVersion = z.string().regex(/^\d+\.\d+\.\d+$/).transform((v) => v as SpecVersion);

const unitSchema = z.object({
  unit_id: z.string(),
  title: z.string(),
  question_count: z.number().int(),
  markdown: z.string(),
  source_spec_id: z.string().optional(),
  source_spec_version: z.string().optional(),
});
const assignmentSchema = z.object({
  id: z.uuid(),
  namespace_id: z.string(),
  course_id: z.string().nullable(),
  unit_id: z.string().nullable(),
  spec_id: specIdSchema,
  spec_version: specVersion,
  title: z.string(),
  due_at: z.string().nullable(),
  deleted_at: z.string().nullable(),
  created_at: z.string(),
  answer_release: z.enum(['on_submit', 'after_due']),
  allow_per_question_feedback: z.number().int().min(0).max(1),
  allow_redo: z.number().int().min(0).max(1),
});
const attemptSchema = z.object({
  run_id: runIdSchema,
  namespace_id: z.string(),
  student_id: principalIdSchema,
  source_type: z.enum(['assignment', 'course', 'wrong']),
  assignment_id: z.string().nullable(),
  course_id: z.string().nullable(),
  unit_id: z.string().nullable(),
  started_at: z.string(),
  submitted_at: z.string().nullable(),
  attempt_no: z.number().int(),
  feedback_mode: z.enum(['per_question', 'after_attempt']),
});

type AssignmentRow = z.infer<typeof assignmentSchema>;
type AttemptRow = z.infer<typeof attemptSchema>;
type UnitRow = z.infer<typeof unitSchema>;

const selectAssignment = `SELECT a.*, p.answer_release, p.allow_per_question_feedback, p.allow_redo
  FROM host_assignments a JOIN host_assignment_policies p ON p.assignment_id=a.id AND p.namespace_id=a.namespace_id`;

export class AssignmentService {
  private readonly settlement: AttemptSettlementCoordinator;

  constructor(
    private readonly getDb: () => Database.Database,
    private readonly handle: RestartableOwnClassKernel,
    private readonly clock: Clock,
    private readonly recordOrigin: (run: {
      runId: RunId;
      namespaceId: ActorContext['namespaceId'];
      learnerOpaqueId: ActorOpaqueId;
      originErasureSeq?: number;
    }) => void,
    private readonly latestErasureSeq: () => number = () => 0,
    settlement?: AttemptSettlementCoordinator | undefined,
  ) {
    this.settlement = settlement ?? new AttemptSettlementCoordinator(getDb, handle, clock);
  }

  exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.handle.app.kernel.engine._withWriteLock(key, fn);
  }

  private assignment(ns: string, id: string): AssignmentRow {
    const raw = this.getDb().prepare(`${selectAssignment} WHERE a.namespace_id=? AND a.id=?`).get(ns, id);
    if (!raw) return fail('ASSIGNMENT_NOT_FOUND', '作业不存在或尚未迁移完整名单。', 404);
    return assignmentSchema.parse(raw);
  }

  private units(ns: string, id: string): UnitRow[] {
    return z.array(unitSchema).parse(
      this.getDb().prepare('SELECT * FROM host_assignment_units WHERE namespace_id=? AND assignment_id=? ORDER BY sort_order').all(ns, id),
    );
  }

  private selectedUnits(ns: string, ids: readonly string[]): UnitRow[] {
    if (new Set(ids).size !== ids.length) return fail('DUPLICATE_UNIT', '同一作业不能重复选择单元。');
    return ids.map((id) => {
      const row = this.getDb()
        .prepare('SELECT id AS unit_id, title, question_count, markdown, spec_id AS source_spec_id, spec_version AS source_spec_version FROM host_library_units WHERE namespace_id=? AND id=? AND deleted_at IS NULL')
        .get(ns, id);
      if (!row) return fail('UNIT_NOT_FOUND', '所选单元不存在。', 404);
      return unitSchema.parse(row);
    });
  }

  private students(ns: string, ids: readonly string[]) {
    const all = z.array(z.object({ student_id: principalIdSchema, display_name: z.string() })).parse(
      this.getDb().prepare('SELECT student_id, display_name FROM host_students WHERE namespace_id=?').all(ns),
    );
    return [...new Set(ids)].map((id) => {
      const found = all.find((s) => s.student_id === id || publicStudentId(s.student_id) === id);
      if (!found) return fail('STUDENT_NOT_FOUND', '所选学生不存在。', 404);
      return found;
    });
  }

  private latest(ns: string, assignment: string, student: string): AttemptRow | undefined {
    const row = this.getDb()
      .prepare('SELECT * FROM host_learning_attempts WHERE namespace_id=? AND assignment_id=? AND student_id=? ORDER BY attempt_no DESC LIMIT 1')
      .get(ns, assignment, student);
    return row ? attemptSchema.parse(row) : undefined;
  }

  private learner(actor: ActorContext, a: AssignmentRow) {
    if (
      a.deleted_at ||
      !this.getDb()
        .prepare('SELECT 1 FROM host_assignment_students WHERE namespace_id=? AND assignment_id=? AND student_id=? AND removed_at IS NULL')
        .get(actor.namespaceId, a.id, actor.principalId)
    ) {
      fail('ASSIGNMENT_NOT_FOUND', '作业不存在或未指派给当前学生。', 404);
    }
  }

  private teacherActor(actor: ActorContext): ActorContext {
    return { ...actor, hostMeta: { role: 'teacher' } };
  }

  private authorActor(actor: ActorContext): ActorContext {
    const row = z.object({ account_id: principalIdSchema }).optional().parse(
      this.getDb().prepare("SELECT account_id FROM host_accounts WHERE namespace_id=? AND role='teacher' ORDER BY created_at ASC LIMIT 1").get(actor.namespaceId),
    );
    if (!row) return this.teacherActor(actor);
    return {
      namespaceId: actor.namespaceId,
      principalId: row.account_id,
      principalKind: 'human',
      auditPurpose: 'assignment-spec-publication',
      hostMeta: { role: 'teacher' },
    };
  }

  private policyActor(actor: ActorContext): ActorContext {
    return {
      namespaceId: actor.namespaceId,
      principalId: principalIdSchema.parse('host.assignment-policy'),
      principalKind: 'system',
      auditPurpose: 'assignment-feedback-release',
      hostMeta: { role: 'assignment-policy' },
    };
  }

  async status(
    actor: ActorContext,
    attempt: AttemptRow | undefined,
    perspective: 'teacher' | 'student' = 'teacher',
  ): Promise<AssignmentStatus> {
    if (!attempt) return 'not_started';
    if (!attempt.submitted_at) return 'in_progress';
    const effectiveActor = perspective === 'teacher' ? this.teacherActor(actor) : actor;
    const rollup = await projectRunForActor(this.handle, effectiveActor, attempt.run_id, {
      settled: true,
      perspective,
    });
    return rollup.assignmentStatus;
  }

  async card(actor: ActorContext, a: AssignmentRow) {
    const db = this.getDb();
    const units = this.units(actor.namespaceId, a.id);
    const students = z.array(z.object({ student_id: z.string(), display_name: z.string(), added_at: z.string() })).parse(
      db.prepare(`SELECT r.student_id, s.display_name, r.added_at FROM host_assignment_students r JOIN host_students s ON s.student_id=r.student_id AND s.namespace_id=r.namespace_id WHERE r.namespace_id=? AND r.assignment_id=? AND r.removed_at IS NULL ORDER BY r.added_at,s.display_name`).all(actor.namespaceId, a.id),
    );
    const roster = await Promise.all(
      students.map(async (s) => {
        const attempt = this.latest(actor.namespaceId, a.id, s.student_id);
        return {
          studentId: publicStudentId(s.student_id),
          displayName: s.display_name,
          addedAt: s.added_at,
          status: await this.status(actor, attempt, 'teacher'),
          attemptId: attempt ? runIdToUuid(attempt.run_id) : null,
          runId: attempt?.run_id ?? null,
        };
      }),
    );
    const course = a.course_id
      ? z.object({ title: z.string() }).optional().parse(db.prepare('SELECT title FROM host_courses WHERE namespace_id=? AND course_id=?').get(actor.namespaceId, a.course_id))
      : undefined;
    const isUnitDeleted = (unitId: string) =>
      Boolean(db.prepare('SELECT 1 FROM host_library_units WHERE namespace_id=? AND id=? AND deleted_at IS NOT NULL').get(actor.namespaceId, unitId));
    const unitSummaries = units.map((u) => ({
      unitId: u.unit_id,
      title: u.title,
      questionCount: u.question_count,
      deleted: isUnitDeleted(u.unit_id),
    }));
    const summary = teacherAssignmentSchema.parse({
      id: a.id,
      courseId: a.course_id,
      courseName: course?.title ?? null,
      title: a.title,
      dueAt: a.due_at,
      answerRelease: a.answer_release,
      allowPerQuestionFeedback: a.allow_per_question_feedback === 1,
      allowRedo: a.allow_redo === 1,
      units: unitSummaries,
      totalQuestionCount: units.reduce((sum, u) => sum + u.question_count, 0),
      containsDeletedUnit: unitSummaries.some((u) => u.deleted),
      locked: Boolean(db.prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND assignment_id=? LIMIT 1').get(actor.namespaceId, a.id)),
      studentCount: roster.length,
      rosterStats: {
        notStarted: roster.filter((s) => s.status === 'not_started').length,
        inProgress: roster.filter((s) => s.status === 'in_progress').length,
        submitted: roster.filter((s) => s.status === 'submitted').length,
        graded: roster.filter((s) => s.status === 'graded').length,
      },
      deleted: a.deleted_at !== null,
      deletedAt: a.deleted_at,
      createdAt: a.created_at,
    });
    return { summary, roster };
  }

  async list(actor: ActorContext, query: { includeDeleted?: boolean | undefined; courseId?: string | undefined }) {
    const rows = z.array(assignmentSchema).parse(
      this.getDb().prepare(`${selectAssignment} WHERE a.namespace_id=? ORDER BY a.created_at DESC,a.rowid DESC`).all(actor.namespaceId),
    );
    const filtered = rows.filter(
      (a) =>
        (query.includeDeleted || !a.deleted_at) &&
        (!query.courseId || (query.courseId === 'none' ? a.course_id === null : a.course_id === query.courseId)),
    );
    return { assignments: await Promise.all(filtered.map(async (a) => (await this.card(actor, a)).summary)) };
  }

  async detail(actor: ActorContext, id: string) {
    const a = this.assignment(actor.namespaceId, id);
    const card = await this.card(actor, a);
    const members = a.course_id
      ? z.array(z.object({ student_id: z.string(), display_name: z.string() })).parse(
          this.getDb().prepare(`SELECT s.student_id,s.display_name FROM host_course_members m JOIN host_students s ON s.student_id=m.student_id AND s.namespace_id=m.namespace_id WHERE m.namespace_id=? AND m.course_id=?`).all(actor.namespaceId, a.course_id),
        )
      : [];
    const result = assignmentDetailDataSchema.parse({
      ...card.summary,
      roster: card.roster,
      startedCount: card.roster.filter((s) => s.attemptId !== null).length,
      courseNewMembers: members
        .filter((m) => !card.roster.some((s) => s.studentId === publicStudentId(m.student_id)))
        .map((m) => ({ studentId: publicStudentId(m.student_id), displayName: m.display_name })),
    });
    return { ...result, roster: result.roster.map((r, i) => ({ ...r, runId: card.roster[i]?.runId ?? null })) };
  }

  private async publishBothModes(actor: ActorContext, assignmentId: string, units: UnitRow[], revision = '1.0.0'): Promise<SpecId> {
    const published = await publishAssignmentSpecs({
      db: this.getDb(),
      handle: this.handle,
      clock: this.clock,
      actor,
      assignmentId,
      units,
      modes: [false, true],
      revision,
      onFail: fail,
    });
    return published.find((entry) => !entry.perQuestion)!.specId;
  }

  private saveUnits(ns: string, id: string, units: UnitRow[]) {
    const db = this.getDb();
    db.prepare('DELETE FROM host_assignment_units WHERE namespace_id=? AND assignment_id=?').run(ns, id);
    units.forEach((u, index) =>
      db.prepare('INSERT INTO host_assignment_units(namespace_id,assignment_id,unit_id,sort_order,title,question_count,markdown) VALUES (?,?,?,?,?,?,?)').run(ns, id, u.unit_id, index, u.title, u.question_count, u.markdown),
    );
  }

  async create(actor: ActorContext, input: AssignmentCreateRequest) {
    return this.exclusive(actor.namespaceId, async () => {
      const db = this.getDb();
      const requestHash = computeJcsDigest(input);
      if (input.operationId) {
        const prev = z.object({ request_hash: z.string(), assignment_ids_json: z.string() }).optional().parse(
          db.prepare('SELECT * FROM host_assignment_batches WHERE namespace_id=? AND operation_id=?').get(actor.namespaceId, input.operationId),
        );
        if (prev) {
          if (prev.request_hash !== requestHash) return fail('IDEMPOTENCY_CONFLICT', '操作标识已用于不同的作业内容。', 409);
          const ids = z.array(z.uuid()).parse(JSON.parse(prev.assignment_ids_json));
          return { assignments: await Promise.all(ids.map(async (id) => (await this.card(actor, this.assignment(actor.namespaceId, id))).summary)) };
        }
      }
      const units = this.selectedUnits(actor.namespaceId, input.unitIds);
      const students = this.students(actor.namespaceId, input.studentIds);
      if (input.answerRelease === 'after_due' && !input.dueAt) return fail('VALIDATION_ERROR', '截止后公布必须设置截止时间。');
      if (input.courseId && !db.prepare('SELECT 1 FROM host_courses WHERE namespace_id=? AND course_id=?').get(actor.namespaceId, input.courseId)) {
        return fail('COURSE_NOT_FOUND', '课程不存在。', 404);
      }
      if (
        input.requireCourseMembership &&
        students.some((s) => !db.prepare('SELECT 1 FROM host_course_members WHERE namespace_id=? AND course_id=? AND student_id=?').get(actor.namespaceId, input.courseId, s.student_id))
      ) {
        return fail('COURSE_ROSTER_CHANGED', '课程名单已变化，请重新确认。', 409);
      }
      const groups = input.unitGrouping === 'separate' ? units.map((u) => [u]) : [units];
      const prepared: { id: string; title: string; spec: SpecId; units: UnitRow[] }[] = [];
      for (const group of groups) {
        const id = crypto.randomUUID();
        const title = input.title
          ? input.unitGrouping === 'separate'
            ? `${input.title} · ${group[0]?.title}`
            : input.title
          : defaultAssignmentTitle(group.map((u) => u.title));
        const spec = await this.publishBothModes(actor, id, group);
        prepared.push({ id, title, spec, units: group });
      }
      const now = this.clock.nowIso();
      db.transaction(() => {
        for (const a of prepared) {
          db.prepare('INSERT INTO host_assignments(id,namespace_id,course_id,unit_id,spec_id,spec_version,title,due_at,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(
            a.id, actor.namespaceId, input.courseId ?? null, a.units[0]?.unit_id ?? null, a.spec, '1.0.0', a.title, input.dueAt ?? null, now,
          );
          db.prepare('INSERT INTO host_assignment_policies VALUES (?,?,?,?,?)').run(
            actor.namespaceId, a.id, input.answerRelease ?? 'on_submit', input.allowPerQuestionFeedback ? 1 : 0, input.allowRedo === false ? 0 : 1,
          );
          this.saveUnits(actor.namespaceId, a.id, a.units);
          for (const student of students) {
            db.prepare('INSERT INTO host_assignment_students VALUES (?,?,?,?,NULL)').run(actor.namespaceId, a.id, student.student_id, now);
          }
        }
        if (input.operationId) {
          db.prepare('INSERT INTO host_assignment_batches VALUES (?,?,?,?)').run(
            actor.namespaceId, input.operationId, requestHash, JSON.stringify(prepared.map((a) => a.id)),
          );
        }
      }).immediate();
      return { assignments: await Promise.all(prepared.map(async (a) => (await this.card(actor, this.assignment(actor.namespaceId, a.id))).summary)) };
    });
  }

  async update(actor: ActorContext, id: string, input: AssignmentUpdateRequest) {
    return this.exclusive(actor.namespaceId, async () => {
      const db = this.getDb();
      const a = this.assignment(actor.namespaceId, id);
      if (a.deleted_at !== null) return fail('ASSIGNMENT_NOT_FOUND', '作业不存在或已删除。', 404);
      const due = input.dueAt === undefined ? a.due_at : input.dueAt;
      const release = input.answerRelease ?? a.answer_release;
      const feedback = input.allowPerQuestionFeedback ?? a.allow_per_question_feedback === 1;
      if (release === 'after_due' && (!due || feedback)) return fail('VALIDATION_ERROR', '截止后公布需要截止时间且不能开启逐题反馈。');
      if (
        (!feedback || release !== a.answer_release) &&
        db.prepare("SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND assignment_id=? AND feedback_mode='per_question' LIMIT 1").get(actor.namespaceId, id)
      ) {
        return fail('ASSIGNMENT_FEEDBACK_LOCKED', '已有学生按逐题反馈开卷，不能追溯收回已公开的反馈；请另布置一份截止后公布的作业。', 409);
      }
      const nowMs = Date.parse(this.clock.nowIso());
      const wasReleased =
        a.answer_release === 'on_submit' ||
        (a.due_at !== null && nowMs >= Date.parse(a.due_at));
      const willBeReleased =
        release === 'on_submit' ||
        (due !== null && nowMs >= Date.parse(due));
      const retractsReleasedFeedback =
        wasReleased &&
        (!willBeReleased || (a.answer_release === 'on_submit' && release === 'after_due'));
      if (
        retractsReleasedFeedback &&
        db.prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND assignment_id=? AND submitted_at IS NOT NULL LIMIT 1').get(actor.namespaceId, id)
      ) {
        return fail('ASSIGNMENT_FEEDBACK_LOCKED', '已有学生交卷并获得反馈，不能撤回已公布的答案或推迟已到期的放榜时间。', 409);
      }
      const add = this.students(actor.namespaceId, input.addStudentIds ?? []);
      const remove = this.students(actor.namespaceId, input.removeStudentIds ?? []);
      if (add.some((s) => remove.some((r) => r.student_id === s.student_id))) return fail('VALIDATION_ERROR', '不能同时添加和移除同一学生。');
      for (const s of remove) {
        if (!db.prepare('SELECT 1 FROM host_assignment_students WHERE namespace_id=? AND assignment_id=? AND student_id=? AND removed_at IS NULL').get(actor.namespaceId, id, s.student_id)) {
          return fail('STUDENT_NOT_FOUND', '学生不在作业名单中。', 404);
        }
      }
      if (!input.confirmStarted) {
        const started = remove.filter((s) => this.latest(actor.namespaceId, id, s.student_id));
        if (started.length > 0) {
          return fail('CONFIRM_REQUIRED', '有学生已开始作答，需要确认后移除。', 409, {
            _students: started.map((s) => ({ studentId: publicStudentId(s.student_id), displayName: s.display_name })),
          });
        }
      }
      let spec = a.spec_id;
      let revision = a.spec_version;
      let units: UnitRow[] | undefined;
      if (input.unitIds) {
        if (db.prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND assignment_id=? LIMIT 1').get(actor.namespaceId, id)) {
          return fail('ASSIGNMENT_CONTENT_LOCKED', '已有学生开始作答，不能修改内容。', 409);
        }
        units = this.selectedUnits(actor.namespaceId, input.unitIds);
        revision = specVersion.parse(`1.0.${Number(a.spec_version.split('.')[2]) + 1}`);
        spec = await this.publishBothModes(actor, id, units, revision);
      }
      db.transaction(() => {
        db.prepare('UPDATE host_assignments SET title=?,due_at=?,spec_id=?,spec_version=?,unit_id=? WHERE namespace_id=? AND id=?').run(
          input.title ?? a.title, due, spec, revision, units?.[0]?.unit_id ?? a.unit_id, actor.namespaceId, id,
        );
        db.prepare('UPDATE host_assignment_policies SET answer_release=?,allow_per_question_feedback=?,allow_redo=? WHERE namespace_id=? AND assignment_id=?').run(
          release, feedback ? 1 : 0, (input.allowRedo ?? a.allow_redo === 1) ? 1 : 0, actor.namespaceId, id,
        );
        if (units) this.saveUnits(actor.namespaceId, id, units);
        for (const s of add) {
          db.prepare('INSERT INTO host_assignment_students VALUES (?,?,?,?,NULL) ON CONFLICT(namespace_id,assignment_id,student_id) DO UPDATE SET added_at=excluded.added_at,removed_at=NULL').run(
            actor.namespaceId, id, s.student_id, this.clock.nowIso(),
          );
        }
        for (const s of remove) {
          db.prepare('UPDATE host_assignment_students SET removed_at=? WHERE namespace_id=? AND assignment_id=? AND student_id=?').run(
            this.clock.nowIso(), actor.namespaceId, id, s.student_id,
          );
        }
      }).immediate();
      return (await this.card(actor, this.assignment(actor.namespaceId, id))).summary;
    });
  }

  async delete(actor: ActorContext, id: string) {
    return this.exclusive(actor.namespaceId, async () => {
      this.assignment(actor.namespaceId, id);
      this.getDb().prepare('UPDATE host_assignments SET deleted_at=? WHERE namespace_id=? AND id=? AND deleted_at IS NULL').run(this.clock.nowIso(), actor.namespaceId, id);
      return null;
    });
  }

  check(actor: ActorContext, input: { unitIds: string[]; studentIds: string[] }) {
    this.selectedUnits(actor.namespaceId, input.unitIds);
    const students = this.students(actor.namespaceId, input.studentIds);
    const rows = z.array(
      z.object({
        student_id: z.string(),
        display_name: z.string(),
        course_id: z.string().nullable(),
        course_name: z.string().nullable(),
        unit_id: z.string(),
        title: z.string(),
        submitted_count: z.number(),
      }),
    ).parse(
      this.getDb().prepare(
        `SELECT h.student_id,s.display_name,h.course_id,c.title AS course_name,h.unit_id,u.title,COUNT(*) AS submitted_count
         FROM host_learning_attempts h
         LEFT JOIN host_course_attempt_sources lcs ON lcs.namespace_id=h.namespace_id AND lcs.run_id=h.run_id
         JOIN host_students s ON s.student_id=h.student_id AND s.namespace_id=h.namespace_id
         JOIN host_library_units u ON u.id=h.unit_id AND u.namespace_id=h.namespace_id
         LEFT JOIN host_courses c ON c.course_id=h.course_id AND c.namespace_id=h.namespace_id
         WHERE h.namespace_id=? AND h.source_type='course' AND h.submitted_at IS NOT NULL AND lcs.run_id IS NULL
         GROUP BY h.student_id,h.course_id,h.unit_id`,
      ).all(actor.namespaceId),
    );
    return assignmentCheckDataSchema.parse({
      hints: rows
        .filter((r) => input.unitIds.includes(r.unit_id) && students.some((s) => s.student_id === r.student_id))
        .map((r) => ({
          studentId: publicStudentId(r.student_id),
          studentName: r.display_name,
          courseId: r.course_id,
          courseName: r.course_name,
          unitId: r.unit_id,
          unitTitle: r.title,
          submittedCount: r.submitted_count,
        })),
    });
  }

  async studentList(actor: ActorContext) {
    const rows = z.array(assignmentSchema).parse(
      this.getDb().prepare(
        `${selectAssignment} JOIN host_assignment_students r ON r.assignment_id=a.id AND r.namespace_id=a.namespace_id
         WHERE a.namespace_id=? AND r.student_id=? AND r.removed_at IS NULL AND a.deleted_at IS NULL ORDER BY a.created_at DESC,a.rowid DESC`,
      ).all(actor.namespaceId, actor.principalId),
    );
    const assignments = await Promise.all(
      rows.map(async (a) => {
        const units = this.units(actor.namespaceId, a.id);
        const attempt = this.latest(actor.namespaceId, a.id, actor.principalId);
        let status: AssignmentStatus = 'not_started';
        let practiceSubmittedCount = 0;
        if (attempt) {
          if (this.needsReleaseSync(a, attempt)) await this.refreshRelease(actor, a, attempt);
          const rollup = await projectRunForActor(this.handle, actor, attempt.run_id, {
            settled: attempt.submitted_at !== null,
            perspective: 'student',
          });
          status = rollup.assignmentStatus;
          practiceSubmittedCount = rollup.submittedNodeCount;
        }
        return {
          id: a.id,
          title: a.title,
          units: units.map((u) => ({ id: u.unit_id, title: u.title })),
          unitCount: units.length,
          questionCount: units.reduce((n, u) => n + u.question_count, 0),
          dueAt: a.due_at,
          createdAt: a.created_at,
          status,
          allowRedo: a.allow_redo === 1,
          practiceSubmittedCount,
        };
      }),
    );
    return studentAssignmentListDataSchema.parse({ assignments });
  }

  async session(actor: ActorContext, id: string) {
    const a = this.assignment(actor.namespaceId, id);
    this.learner(actor, a);
    const latest = this.latest(actor.namespaceId, id, actor.principalId);
    return {
      title: a.title,
      allowedFeedbackModes: a.allow_per_question_feedback === 1 && a.answer_release === 'on_submit' ? ['after_attempt', 'per_question'] : ['after_attempt'],
      attempt: latest ? await this.attemptData(actor, a, latest) : null,
    };
  }

  async open(actor: ActorContext, id: string, input: PracticeWorkflowStartOptions) {
    return this.exclusive(actor.namespaceId, async () => {
      const a = this.assignment(actor.namespaceId, id);
      this.learner(actor, a);
      const latest = this.latest(actor.namespaceId, id, actor.principalId);
      if (latest && (!latest.submitted_at || !input.redo)) return this.attemptData(actor, a, latest);
      if (latest && a.allow_redo === 0) return fail('REDO_NOT_ALLOWED', '教师不允许重做此作业。', 409);
      const mode = input.feedbackMode ?? 'after_attempt';
      if (mode === 'per_question' && (a.allow_per_question_feedback === 0 || a.answer_release === 'after_due')) {
        return fail('FEEDBACK_MODE_NOT_ALLOWED', '教师未授权逐题反馈。', 409);
      }
      const db = this.getDb();
      const number = (latest?.attempt_no ?? 0) + 1;
      const resolvedSpec = await resolveAssignmentModeSpec({
        db,
        handle: this.handle,
        clock: this.clock,
        authorActor: this.authorActor(actor),
        assignment: a,
        storedUnits: this.units(actor.namespaceId, a.id),
        mode,
        onFail: fail,
      });
      const expectedOriginSeq = this.latestErasureSeq() + 1;
      const startedAt = this.clock.nowIso();
      const start = await this.handle.app.startRun(
        {
          actor,
          operationId: opId(`asgn_${hash(`${actor.namespaceId}:${actor.principalId}:${id}:${number}`)}`),
          spec: { kind: 'registered', specId: resolvedSpec.specId, specVersion: resolvedSpec.specVersion },
          ...(input.timeLimitMinutes === undefined
            ? {}
            : {
                policyOverrides: {
                  timing: {
                    mode: 'hard_deadline' as const,
                    limitSeconds: input.timeLimitMinutes * 60,
                    sharedClockScope: 'run' as const,
                    gracePeriodSeconds: ATTEMPT_TIME_UP_GRACE_SEC,
                  },
                },
              }),
          hostAnchor: { containerType: 'assignment', containerId: id, locator: orderingReviewLocator(db, actor.namespaceId) },
        },
        (run) => {
          recordHostRunOrigin(db, run, expectedOriginSeq, Date.parse(run.createdAt) || Date.now());
          db.prepare(
            'INSERT INTO host_learning_attempts(namespace_id,run_id,student_id,source_type,assignment_id,course_id,unit_id,started_at,submitted_at,attempt_no,feedback_mode) VALUES (?,?,?,?,?,?,?,?,NULL,?,?)',
          ).run(actor.namespaceId, run.runId, actor.principalId, 'assignment', id, a.course_id, a.unit_id, startedAt, number, mode);
        },
      );
      if (!start.ok) return fail(start.error.code, start.error.message);
      this.recordOrigin({ ...start.value.run, originErasureSeq: expectedOriginSeq });
      return this.attemptData(
        actor,
        a,
        attemptSchema.parse(db.prepare('SELECT * FROM host_learning_attempts WHERE namespace_id=? AND run_id=?').get(actor.namespaceId, start.value.run.runId)),
      );
    });
  }

  private async attemptData(actor: ActorContext, a: AssignmentRow, attempt: AttemptRow) {
    await this.refreshRelease(actor, a, attempt);
    const view = await readHistoricalGraceView(this.handle, this.getDb(), actor, attempt.run_id);
    if (!view.ok) return fail(view.error.code, view.error.message);
    return {
      attemptId: runIdToUuid(attempt.run_id),
      runId: attempt.run_id,
      attemptNo: attempt.attempt_no,
      submittedAt: attempt.submitted_at,
      feedbackMode: attempt.feedback_mode,
      allowPerQuestionFeedback: a.allow_per_question_feedback === 1,
      allowedActions: { submit: !attempt.submitted_at, redo: Boolean(attempt.submitted_at) && a.allow_redo === 1 },
      view: view.value,
    };
  }

  private expectedRelease(a: AssignmentRow, submittedAt: string | null): boolean {
    return (
      submittedAt !== null &&
      (a.answer_release === 'on_submit' || (a.due_at !== null && Date.parse(this.clock.nowIso()) >= Date.parse(a.due_at)))
    );
  }

  private needsReleaseSync(a: AssignmentRow, attempt: AttemptRow): boolean {
    if (attempt.feedback_mode === 'per_question') return false;
    const anchor = this.handle.app.kernel.engine.getRunAnchor(attempt.run_id);
    if (!anchor) return false;
    return Boolean(anchor.runtimeOverrides.reviewReleased) !== this.expectedRelease(a, attempt.submitted_at);
  }

  private async refreshRelease(actor: ActorContext, a: AssignmentRow, attempt: AttemptRow): Promise<void> {
    if (attempt.feedback_mode === 'per_question') return;
    await this.settlement.syncReviewRelease({
      namespaceId: actor.namespaceId,
      runId: attempt.run_id,
      policyActor: this.policyActor(actor),
      operationPrefix: 'asgn_release',
      expectedRelease: this.expectedRelease(a, attempt.submitted_at),
    });
  }

  async submit(actor: ActorContext, id: string, runId: string) {
    return this.exclusive(actor.namespaceId, async () => {
      const a = this.assignment(actor.namespaceId, id);
      this.learner(actor, a);
      const raw = this.getDb()
        .prepare('SELECT * FROM host_learning_attempts WHERE namespace_id=? AND assignment_id=? AND student_id=? AND run_id=?')
        .get(actor.namespaceId, id, actor.principalId, runId);
      if (!raw) return fail('ATTEMPT_NOT_FOUND', '作答不存在。', 404);
      const attempt = attemptSchema.parse(raw);
      const boot = await this.handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, attempt.run_id);
      if (!boot.ok) return fail(boot.error.code, boot.error.message);
      if (!boot.value.view.runCompleted) return fail('ASSIGNMENT_INCOMPLETE', '请先提交全部题目，再确认交卷。', 409);
      const progress = countViewDeliveryProgress(boot.value.view, boot.value.spec);
      const releasePolicy = attempt.feedback_mode === 'per_question' ? 'per_question' : a.answer_release;
      const settled = await this.settlement.settleAttempt({
        namespaceId: actor.namespaceId,
        runId: attempt.run_id,
        studentId: actor.principalId,
        sourceType: 'assignment',
        releasePolicy,
        answeredCount: progress.answeredCount,
        requiredCount: progress.requiredCount,
        policyActor: this.policyActor(actor),
        operationPrefix: 'asgn_release',
        shouldRelease: (submittedAt) => attempt.feedback_mode !== 'per_question' && this.expectedRelease(a, submittedAt),
      });
      return this.attemptData(actor, a, { ...attempt, submitted_at: settled.submittedAt });
    });
  }

  blocksDirectStart(ns: string, body: { spec: Record<string, unknown>; hostAnchor?: Record<string, unknown> | undefined }) {
    return (
      body.hostAnchor?.['containerType'] === 'assignment' ||
      (typeof body.spec['specId'] === 'string' &&
        (Boolean(this.getDb().prepare('SELECT 1 FROM host_assignment_specs WHERE namespace_id=? AND spec_id=?').get(ns, body.spec['specId'])) ||
          body.spec['specId'].startsWith('assignment_')))
    );
  }

  async authorizeRun(actor: ActorContext, runId: string, commandKind?: string, manualGrade = false) {
    const raw = this.getDb().prepare('SELECT * FROM host_learning_attempts WHERE namespace_id=? AND run_id=?').get(actor.namespaceId, runId);
    if (!raw) return;
    const attempt = attemptSchema.parse(raw);
    if (attempt.source_type !== 'assignment' || !attempt.assignment_id) return;
    if (commandKind === 'update_runtime_override') return fail('UNAUTHORIZED', '作业公布由宿主策略管理。', 403);
    const teacher = actor.hostMeta?.['role'] === 'teacher';
    if (
      attempt.submitted_at !== null &&
      commandKind !== undefined &&
      !(teacher && commandKind === 'record_verdict' && manualGrade)
    ) {
      return fail('ALREADY_SUBMITTED', '已交卷，不能继续修改。', 409);
    }
    const a = this.assignment(actor.namespaceId, attempt.assignment_id);
    if (!teacher) {
      if (attempt.student_id !== actor.principalId) return fail('UNAUTHORIZED', '无权访问该作答。', 403);
      if (!attempt.submitted_at) {
        try {
          this.learner(actor, a);
        } catch (error) {
          if (error instanceof AssignmentError) return fail('UNAUTHORIZED', '作业授权已撤回。', 403);
          throw error;
        }
      }
    }
    if (this.needsReleaseSync(a, attempt)) {
      await this.refreshRelease(actor, a, attempt);
    }
  }
}

export function mountAssignmentRoutes(deps: {
  app: Hono;
  service: AssignmentService;
  resolveActor: (c: Context, portal: 'teacher' | 'student') => ActorContext | null;
  readJsonBounded: (
    req: Request,
  ) => Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: 400 | 413 | 415; message: string }>;
}): void {
  const { app, service } = deps;
  const actor = (c: Context, portal: 'teacher' | 'student') => {
    const resolved = deps.resolveActor(c, portal);
    if (!resolved) throw new AssignmentError('UNAUTHORIZED', '请先登录。', 403);
    return resolved;
  };
  const body = async <T>(c: Context, schema: z.ZodType<T>) => {
    const result = await deps.readJsonBounded(c.req.raw);
    if (!result.ok) throw new AssignmentError('VALIDATION_ERROR', result.message, result.status);
    const parsed = schema.safeParse(result.data);
    if (!parsed.success) throw new AssignmentError('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '请求参数无效。');
    return parsed.data;
  };
  app.get('/api/teacher/assignments', async (c) => {
    const parsed = assignmentListQuerySchema.safeParse(c.req.query());
    if (!parsed.success) throw new AssignmentError('VALIDATION_ERROR', '作业筛选参数无效。');
    return c.json({ ok: true, data: await service.list(actor(c, 'teacher'), parsed.data) });
  });
  app.post('/api/teacher/assignments/check', async (c) =>
    c.json({ ok: true, data: service.check(actor(c, 'teacher'), await body(c, assignmentCheckRequestSchema)) }),
  );
  app.post('/api/teacher/assignments', async (c) =>
    c.json({ ok: true, data: await service.create(actor(c, 'teacher'), await body(c, assignmentCreateRequestSchema)) }, 201),
  );
  app.get('/api/teacher/assignments/:id', async (c) =>
    c.json({ ok: true, data: await service.detail(actor(c, 'teacher'), c.req.param('id')) }),
  );
  app.patch('/api/teacher/assignments/:id', async (c) =>
    c.json({ ok: true, data: await service.update(actor(c, 'teacher'), c.req.param('id'), await body(c, assignmentUpdateRequestSchema)) }),
  );
  app.delete('/api/teacher/assignments/:id', async (c) =>
    c.json({ ok: true, data: await service.delete(actor(c, 'teacher'), c.req.param('id')) }),
  );
  app.get('/api/student/assignments', async (c) =>
    c.json({ ok: true, data: await service.studentList(actor(c, 'student')) }),
  );
  app.get('/api/student/assignments/:id/session', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: await service.session(actor(c, 'student'), c.req.param('id')) });
  });
  app.post('/api/student/assignments/:id/attempt', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: await service.open(actor(c, 'student'), c.req.param('id'), await body(c, attemptStartOptionsRequestSchema)) });
  });
  app.post('/api/student/assignments/:id/submit', async (c) => {
    const input = await body(c, z.object({ runId: z.string().min(1).max(128) }).strict());
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: await service.submit(actor(c, 'student'), c.req.param('id'), input.runId) });
  });
}
