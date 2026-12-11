import crypto from 'node:crypto';
import { orderingReviewLocator } from './ordering-review-policy.js';
import type Database from 'better-sqlite3';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import {
  KERNEL_ID_PATTERN, computeJcsDigest,
  type ActorContext, type Clock, type ContentItem, type ItemId, type NodeId,
  type OperationId, type PrincipalId, type RunId, type SpecDocument, type SpecId, type SpecVersion,
} from '@learning-kernel/core';
import { readHistoricalGraceView } from './host-answer-drafts.js';
import { publicStudentId, runIdToUuid } from './host-crypto-primitives.js';
import type { RestartableOwnClassKernel, SpecPreset } from '@ownclass/plugins';
import {
  assignmentCheckRequestSchema, assignmentCreateRequestSchema, assignmentListQuerySchema,
  assignmentUpdateRequestSchema, attemptStartOptionsRequestSchema,
  assignmentDetailDataSchema, assignmentCheckDataSchema, teacherAssignmentSchema,
  studentAssignmentListDataSchema, defaultAssignmentTitle, questionPublicSchema,
  ATTEMPT_TIME_UP_GRACE_SEC,
  type AssignmentCreateRequest, type AssignmentUpdateRequest, type AssignmentStatus,
  type PracticeWorkflowStartOptions,
} from '@tutor/contract';

export class AssignmentError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 413 | 415 = 400,
    readonly extra?: Record<string, unknown>,
  ) { super(message); }
}
const fail = (code: string, message: string, status: 400 | 403 | 404 | 409 | 413 | 415 = 400, extra?: Record<string, unknown>): never => {
  throw new AssignmentError(code, message, status, extra);
};
const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const idSchema = z.string().min(1).max(128).regex(KERNEL_ID_PATTERN);
const runIdSchema = idSchema.transform(value => value as RunId);
const specIdSchema = idSchema.transform(value => value as SpecId);
const principalIdSchema = idSchema.transform(value => value as PrincipalId);
const opId = (value: string) => idSchema.transform(v => v as OperationId).parse(value);
const itemId = (value: string) => idSchema.transform(v => v as ItemId).parse(value);
const nodeId = (value: string) => idSchema.transform(v => v as NodeId).parse(value);
const specVersion = z.string().regex(/^\d+\.\d+\.\d+$/).transform(v => v as SpecVersion);
const unitSchema = z.object({ unit_id: z.string(), title: z.string(), question_count: z.number().int(), markdown: z.string(),
  source_spec_id: z.string().optional(), source_spec_version: z.string().optional() });
const assignmentSchema = z.object({
  id: z.uuid(), namespace_id: z.string(), course_id: z.string().nullable(), unit_id: z.string().nullable(),
  spec_id: specIdSchema, spec_version: specVersion, title: z.string(), due_at: z.string().nullable(),
  deleted_at: z.string().nullable(), created_at: z.string(), answer_release: z.enum(['on_submit', 'after_due']),
  allow_per_question_feedback: z.number().int().min(0).max(1), allow_redo: z.number().int().min(0).max(1),
});
const attemptSchema = z.object({
  run_id: runIdSchema, namespace_id: z.string(), student_id: principalIdSchema,
  source_type: z.enum(['assignment', 'course', 'wrong']), assignment_id: z.string().nullable(), course_id: z.string().nullable(), unit_id: z.string().nullable(),
  started_at: z.string(), submitted_at: z.string().nullable(), attempt_no: z.number().int(), feedback_mode: z.enum(['per_question', 'after_attempt']),
});
type AssignmentRow = z.infer<typeof assignmentSchema>;
type AttemptRow = z.infer<typeof attemptSchema>;
type UnitRow = z.infer<typeof unitSchema>;
const selectAssignment = `SELECT a.*, p.answer_release, p.allow_per_question_feedback, p.allow_redo
  FROM host_assignments a JOIN host_assignment_policies p ON p.assignment_id=a.id AND p.namespace_id=a.namespace_id`;

export function assignmentPreset(perQuestion: boolean): SpecPreset {
  return {
    presetId: 'host.assignment', description: 'Host-owned assignment submission and feedback',
    lockedPolicyKeys: ['retry', 'reveal', 'feedback', 'rollup'], startRunOverridableKeys: ['timing'], maxDisclosableAssetKeys: ['answer', 'solution'],
    buildPolicies: () => ({
      retry: { maxAttempts: 1, lockOn: ['any_submit'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
      reveal: { allowWhen: 'never', allowHintBeforeSubmit: perQuestion, allowedScaffolds: [] },
      feedback: { mode: perQuestion ? 'immediate_full' : 'manual_release', allowPerNodeBreakdown: perQuestion,
        onWrongOrIncomplete: { verdictFields: ['outcome', 'score'], assetKeys: ['answer', 'solution'] },
        onCorrectOrRevealed: { verdictFields: ['outcome', 'score'], assetKeys: ['answer', 'solution'] } },
      rollup: { lanePrecedence: ['manual', 'ta', 'auto', 'self'], objectiveLanes: ['manual', 'ta', 'auto'], excludeSelfAuthoredFromObjective: true,
        fallbackToSelfAuthoredOnRevoke: false, unitAggregation: 'all_correct', attemptAggregation: 'first_attempt', summaryBasis: 'objective_only', denominatorPolicy: 'all_required_nodes' },
      timing: { mode: 'none' },
    }),
  };
}

export class AssignmentService {
  constructor(private readonly getDb: () => Database.Database, private readonly handle: RestartableOwnClassKernel, private readonly clock: Clock,
    private readonly recordOrigin: (run: { runId: RunId; namespaceId: ActorContext['namespaceId']; learnerOpaqueId: import('@learning-kernel/core').ActorOpaqueId }) => void) {}

  exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.handle.app.kernel.engine._withWriteLock(key, fn);
  }

  private assignment(ns: string, id: string): AssignmentRow {
    const raw = this.getDb().prepare(`${selectAssignment} WHERE a.namespace_id=? AND a.id=?`).get(ns, id);
    if (!raw) return fail('ASSIGNMENT_NOT_FOUND', '作业不存在或尚未迁移完整名单。', 404);
    return assignmentSchema.parse(raw);
  }
  private units(ns: string, id: string): UnitRow[] {
    return z.array(unitSchema).parse(this.getDb().prepare('SELECT * FROM host_assignment_units WHERE namespace_id=? AND assignment_id=? ORDER BY sort_order').all(ns, id));
  }
  private selectedUnits(ns: string, ids: readonly string[]): UnitRow[] {
    if (new Set(ids).size !== ids.length) return fail('DUPLICATE_UNIT', '同一作业不能重复选择单元。');
    return ids.map(id => {
      const row = this.getDb().prepare('SELECT id AS unit_id, title, question_count, markdown, spec_id AS source_spec_id, spec_version AS source_spec_version FROM host_library_units WHERE namespace_id=? AND id=? AND deleted_at IS NULL').get(ns, id);
      if (!row) return fail('UNIT_NOT_FOUND', '所选单元不存在。', 404);
      return unitSchema.parse(row);
    });
  }
  private students(ns: string, ids: readonly string[]) {
    const all = z.array(z.object({ student_id: principalIdSchema, display_name: z.string() })).parse(this.getDb().prepare('SELECT student_id, display_name FROM host_students WHERE namespace_id=?').all(ns));
    return [...new Set(ids)].map(id => {
      const found = all.find(s => s.student_id === id || publicStudentId(s.student_id) === id);
      if (!found) return fail('STUDENT_NOT_FOUND', '所选学生不存在。', 404);
      return found;
    });
  }
  private latest(ns: string, assignment: string, student: string): AttemptRow | undefined {
    const row = this.getDb().prepare('SELECT * FROM host_learning_attempts WHERE namespace_id=? AND assignment_id=? AND student_id=? ORDER BY attempt_no DESC LIMIT 1').get(ns, assignment, student);
    return row ? attemptSchema.parse(row) : undefined;
  }
  private learner(actor: ActorContext, a: AssignmentRow) {
    if (a.deleted_at || !this.getDb().prepare('SELECT 1 FROM host_assignment_students WHERE namespace_id=? AND assignment_id=? AND student_id=? AND removed_at IS NULL').get(actor.namespaceId, a.id, actor.principalId)) {
      fail('ASSIGNMENT_NOT_FOUND', '作业不存在或未指派给当前学生。', 404);
    }
  }
  private teacherActor(actor: ActorContext): ActorContext { return { ...actor, hostMeta: { role: 'teacher' } }; }
  private policyActor(actor: ActorContext): ActorContext {
    return { namespaceId: actor.namespaceId, principalId: principalIdSchema.parse('host.assignment-policy'), principalKind: 'system', auditPurpose: 'assignment-feedback-release', hostMeta: { role: 'assignment-policy' } };
  }

  async status(actor: ActorContext, attempt: AttemptRow | undefined): Promise<AssignmentStatus> {
    if (!attempt) return 'not_started';
    if (!attempt.submitted_at) return 'in_progress';
    const result = await this.handle.app.kernel.engine.getView(this.teacherActor(actor), attempt.run_id);
    if (!result.ok) return fail(result.error.code, result.error.message);
    const nodes = Object.values(result.value.nodes ?? {});
    return nodes.length > 0 && nodes.every(n => !n.hasPendingEval && n.feedback?.verdictFields?.outcome !== undefined) ? 'graded' : 'submitted';
  }
  async card(actor: ActorContext, a: AssignmentRow) {
    const units = this.units(actor.namespaceId, a.id);
    const students = z.array(z.object({ student_id: z.string(), display_name: z.string(), added_at: z.string() })).parse(this.getDb().prepare(`SELECT r.student_id, s.display_name, r.added_at FROM host_assignment_students r JOIN host_students s ON s.student_id=r.student_id AND s.namespace_id=r.namespace_id WHERE r.namespace_id=? AND r.assignment_id=? AND r.removed_at IS NULL ORDER BY r.added_at,s.display_name`).all(actor.namespaceId, a.id));
    const roster = await Promise.all(students.map(async s => {
      const attempt = this.latest(actor.namespaceId, a.id, s.student_id);
      return { studentId: publicStudentId(s.student_id), displayName: s.display_name, addedAt: s.added_at, status: await this.status(actor, attempt), attemptId: attempt ? runIdToUuid(attempt.run_id) : null, runId: attempt?.run_id ?? null };
    }));
    const course = a.course_id ? z.object({ title: z.string() }).optional().parse(this.getDb().prepare('SELECT title FROM host_courses WHERE namespace_id=? AND course_id=?').get(actor.namespaceId, a.course_id)) : undefined;
    const summary = teacherAssignmentSchema.parse({
      id: a.id, courseId: a.course_id, courseName: course?.title ?? null, title: a.title, dueAt: a.due_at,
      answerRelease: a.answer_release, allowPerQuestionFeedback: a.allow_per_question_feedback === 1, allowRedo: a.allow_redo === 1,
      units: units.map(u => ({ unitId: u.unit_id, title: u.title, questionCount: u.question_count,
        deleted: !!this.getDb().prepare('SELECT 1 FROM host_library_units WHERE namespace_id=? AND id=? AND deleted_at IS NOT NULL').get(actor.namespaceId, u.unit_id) })),
      totalQuestionCount: units.reduce((sum, u) => sum + u.question_count, 0),
      containsDeletedUnit: units.some(u => !!this.getDb().prepare('SELECT 1 FROM host_library_units WHERE namespace_id=? AND id=? AND deleted_at IS NOT NULL').get(actor.namespaceId, u.unit_id)),
      locked: !!this.getDb().prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND assignment_id=? LIMIT 1').get(actor.namespaceId, a.id),
      studentCount: roster.length, rosterStats: { notStarted: roster.filter(s => s.status === 'not_started').length, inProgress: roster.filter(s => s.status === 'in_progress').length, submitted: roster.filter(s => s.status === 'submitted').length, graded: roster.filter(s => s.status === 'graded').length },
      deleted: a.deleted_at !== null, deletedAt: a.deleted_at, createdAt: a.created_at,
    });
    return { summary, roster };
  }
  async list(actor: ActorContext, query: { includeDeleted?: boolean | undefined; courseId?: string | undefined }) {
    const rows = z.array(assignmentSchema).parse(this.getDb().prepare(`${selectAssignment} WHERE a.namespace_id=? ORDER BY a.created_at DESC,a.rowid DESC`).all(actor.namespaceId));
    return { assignments: await Promise.all(rows.filter(a => (query.includeDeleted || !a.deleted_at) && (!query.courseId || (query.courseId === 'none' ? a.course_id === null : a.course_id === query.courseId))).map(async a => (await this.card(actor, a)).summary)) };
  }
  async detail(actor: ActorContext, id: string) {
    const a = this.assignment(actor.namespaceId, id); const card = await this.card(actor, a);
    const members = a.course_id ? z.array(z.object({ student_id: z.string(), display_name: z.string() })).parse(this.getDb().prepare(`SELECT s.student_id,s.display_name FROM host_course_members m JOIN host_students s ON s.student_id=m.student_id AND s.namespace_id=m.namespace_id WHERE m.namespace_id=? AND m.course_id=?`).all(actor.namespaceId, a.course_id)) : [];
    const result = assignmentDetailDataSchema.parse({ ...card.summary, roster: card.roster, startedCount: card.roster.filter(s => s.attemptId !== null).length, courseNewMembers: members.filter(m => !card.roster.some(s => s.studentId === publicStudentId(m.student_id))).map(m => ({ studentId: publicStudentId(m.student_id), displayName: m.display_name })) });
    return { ...result, roster: result.roster.map((r, i) => ({ ...r, runId: card.roster[i]?.runId ?? null })) };
  }

  private async publish(actor: ActorContext, assignmentId: string, units: UnitRow[], perQuestion: boolean, revision = '1.0.0') {
    const specId = specIdSchema.parse(`assignment_${assignmentId}_${perQuestion ? 'instant' : 'blind'}_${revision.replaceAll('.', '_')}`);
    const compiler = this.handle.app.compilers.get('ownclass.md-dsl');
    if (!compiler.ok) return fail(compiler.error.code, compiler.error.message);
    const preset = assignmentPreset(perQuestion); const items: ContentItem[] = []; const nodes: SpecDocument['nodes'][number][] = [];
    const origins: { nodeId: string; unit: UnitRow; questionId: string; publicDigest: string }[] = [];
    for (const [index, unit] of units.entries()) {
      const compiled = compiler.value.compile({ namespaceId: actor.namespaceId, ownerPrincipalId: actor.principalId, specId: `${specId}_${index}`, specVersion: revision, source: unit.markdown, preset, nowIso: this.clock.nowIso() });
      if (!compiled.ok) return fail(compiled.error.code, compiled.error.message);
      const renameItem = (id: ItemId) => itemId(`aq_${hash(`${specId}:${index}:${id}`)}`);
      const renameNode = (id: NodeId) => nodeId(`an_${hash(`${specId}:${index}:${id}`)}`);
      for (const item of compiled.value.items) items.push({ ...item, itemId: renameItem(item.itemId) });
      for (const node of compiled.value.spec.nodes) {
        if (node.activationCondition || node.policyOverrides || node.slots.some(s => s.referenceSlot)) return fail('UNSUPPORTED_COMPOSITION', '此单元需要未提供的组合规则。');
        const ref = node.slots.find(slot => slot.itemRef)?.itemRef;
        const item = ref && compiled.value.items.find(item => item.itemId === ref.itemId && item.version === ref.version);
        if (item?.kind.startsWith('ownclass.question.')) {
          const question = questionPublicSchema.parse(item.publicPayload);
          origins.push({ nodeId: renameNode(node.nodeId), unit, questionId: question.id, publicDigest: computeJcsDigest(item.publicPayload) });
        }
        nodes.push({ ...node, nodeId: renameNode(node.nodeId), dependsOn: node.dependsOn.map(renameNode), materialRefs: node.materialRefs.map(r => ({ ...r, itemId: renameItem(r.itemId) })), slots: node.slots.map(s => ({ ...s, ...(s.itemRef ? { itemRef: { ...s.itemRef, itemId: renameItem(s.itemRef.itemId) } } : {}) })) });
      }
    }
    for (const item of items) {
      const put = await this.handle.app.kernel.putContentItem(actor, item);
      if (!put.ok && !put.error.message.includes('already exists')) return fail(put.error.code, put.error.message);
    }
    const registered = await this.handle.app.kernel.registerSpec(actor, {
      schemaVersion: 1, namespaceId: actor.namespaceId, specId, version: specVersion.parse(revision), ephemeral: false, nodes,
      defaultPolicies: preset.buildPolicies(), lockedPolicyKeys: preset.lockedPolicyKeys, startRunOverridableKeys: preset.startRunOverridableKeys, maxDisclosableAssetKeys: preset.maxDisclosableAssetKeys,
    });
    if (!registered.ok) return fail(registered.error.code, registered.error.message);
    this.getDb().transaction(() => {
      this.getDb().prepare('INSERT OR IGNORE INTO host_assignment_specs(namespace_id,spec_id,assignment_id) VALUES (?,?,?)').run(actor.namespaceId, specId, assignmentId);
      const insert = this.getDb().prepare(`INSERT OR IGNORE INTO host_assignment_question_origins
        (namespace_id,spec_id,spec_version,node_id,unit_id,unit_title,question_id,source_spec_id,source_spec_version,source_revision,public_digest)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
      for (const origin of origins) insert.run(actor.namespaceId, specId, revision, origin.nodeId, origin.unit.unit_id, origin.unit.title,
        origin.questionId, origin.unit.source_spec_id ?? null, origin.unit.source_spec_version ?? null, hash(origin.unit.markdown), origin.publicDigest);
    }).immediate();
    return specId;
  }
  private saveUnits(ns: string, id: string, units: UnitRow[]) {
    const db = this.getDb(); db.prepare('DELETE FROM host_assignment_units WHERE namespace_id=? AND assignment_id=?').run(ns, id);
    units.forEach((u, index) => db.prepare('INSERT INTO host_assignment_units(namespace_id,assignment_id,unit_id,sort_order,title,question_count,markdown) VALUES (?,?,?,?,?,?,?)').run(ns, id, u.unit_id, index, u.title, u.question_count, u.markdown));
  }
  async create(actor: ActorContext, input: AssignmentCreateRequest) {
    return this.exclusive(actor.namespaceId, async () => {
      const db = this.getDb(); const requestHash = computeJcsDigest(input);
      if (input.operationId) {
        const prev = z.object({ request_hash: z.string(), assignment_ids_json: z.string() }).optional().parse(db.prepare('SELECT * FROM host_assignment_batches WHERE namespace_id=? AND operation_id=?').get(actor.namespaceId, input.operationId));
        if (prev) {
          if (prev.request_hash !== requestHash) return fail('IDEMPOTENCY_CONFLICT', '操作标识已用于不同的作业内容。', 409);
          const ids = z.array(z.uuid()).parse(JSON.parse(prev.assignment_ids_json));
          return { assignments: await Promise.all(ids.map(async id => (await this.card(actor, this.assignment(actor.namespaceId, id))).summary)) };
        }
      }
      const units = this.selectedUnits(actor.namespaceId, input.unitIds); const students = this.students(actor.namespaceId, input.studentIds);
      if (input.answerRelease === 'after_due' && !input.dueAt) return fail('VALIDATION_ERROR', '截止后公布必须设置截止时间。');
      if (input.courseId && !db.prepare('SELECT 1 FROM host_courses WHERE namespace_id=? AND course_id=?').get(actor.namespaceId, input.courseId)) return fail('COURSE_NOT_FOUND', '课程不存在。', 404);
      if (input.requireCourseMembership && students.some(s => !db.prepare('SELECT 1 FROM host_course_members WHERE namespace_id=? AND course_id=? AND student_id=?').get(actor.namespaceId, input.courseId, s.student_id))) return fail('COURSE_ROSTER_CHANGED', '课程名单已变化，请重新确认。', 409);
      const groups = input.unitGrouping === 'separate' ? units.map(u => [u]) : [units]; const prepared: { id: string; title: string; spec: SpecId; units: UnitRow[] }[] = [];
      for (const group of groups) {
        const id = crypto.randomUUID();
        const title = input.title ? (input.unitGrouping === 'separate' ? `${input.title} · ${group[0]?.title}` : input.title) : defaultAssignmentTitle(group.map(u => u.title));
        const spec = await this.publish(actor, id, group, false); await this.publish(actor, id, group, true);
        prepared.push({ id, title, spec, units: group });
      }
      const now = this.clock.nowIso();
      db.transaction(() => {
        for (const a of prepared) {
          db.prepare('INSERT INTO host_assignments(id,namespace_id,course_id,unit_id,spec_id,spec_version,title,due_at,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(a.id, actor.namespaceId, input.courseId ?? null, a.units[0]?.unit_id ?? null, a.spec, '1.0.0', a.title, input.dueAt ?? null, now);
          db.prepare('INSERT INTO host_assignment_policies VALUES (?,?,?,?,?)').run(actor.namespaceId, a.id, input.answerRelease ?? 'on_submit', input.allowPerQuestionFeedback ? 1 : 0, input.allowRedo === false ? 0 : 1);
          this.saveUnits(actor.namespaceId, a.id, a.units);
          for (const student of students) db.prepare('INSERT INTO host_assignment_students VALUES (?,?,?,?,NULL)').run(actor.namespaceId, a.id, student.student_id, now);
        }
        if (input.operationId) db.prepare('INSERT INTO host_assignment_batches VALUES (?,?,?,?)').run(actor.namespaceId, input.operationId, requestHash, JSON.stringify(prepared.map(a => a.id)));
      }).immediate();
      return { assignments: await Promise.all(prepared.map(async a => (await this.card(actor, this.assignment(actor.namespaceId, a.id))).summary)) };
    });
  }

  async update(actor: ActorContext, id: string, input: AssignmentUpdateRequest) {
    return this.exclusive(actor.namespaceId, async () => {
      const db = this.getDb(); const a = this.assignment(actor.namespaceId, id);
      const due = input.dueAt === undefined ? a.due_at : input.dueAt;
      const release = input.answerRelease ?? a.answer_release; const feedback = input.allowPerQuestionFeedback ?? (a.allow_per_question_feedback === 1);
      if (release === 'after_due' && (!due || feedback)) return fail('VALIDATION_ERROR', '截止后公布需要截止时间且不能开启逐题反馈。');
      if ((!feedback || release !== a.answer_release) && db.prepare("SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND assignment_id=? AND feedback_mode='per_question' LIMIT 1").get(actor.namespaceId, id)) {
        return fail('ASSIGNMENT_FEEDBACK_LOCKED', '已有学生按逐题反馈开卷，不能追溯收回已公开的反馈；请另布置一份截止后公布的作业。', 409);
      }
      const add = this.students(actor.namespaceId, input.addStudentIds ?? []); const remove = this.students(actor.namespaceId, input.removeStudentIds ?? []);
      if (add.some(s => remove.some(r => r.student_id === s.student_id))) return fail('VALIDATION_ERROR', '不能同时添加和移除同一学生。');
      for (const s of remove) {
        if (!db.prepare('SELECT 1 FROM host_assignment_students WHERE namespace_id=? AND assignment_id=? AND student_id=? AND removed_at IS NULL').get(actor.namespaceId, id, s.student_id)) return fail('STUDENT_NOT_FOUND', '学生不在作业名单中。', 404);
      }
      if (!input.confirmStarted) {
        const started = remove.filter(s => this.latest(actor.namespaceId, id, s.student_id));
        if (started.length > 0) {
          return fail('CONFIRM_REQUIRED', '有学生已开始作答，需要确认后移除。', 409, {
            _students: started.map(s => ({ studentId: publicStudentId(s.student_id), displayName: s.display_name })),
          });
        }
      }
      let spec = a.spec_id; let revision = a.spec_version; let units: UnitRow[] | undefined;
      if (input.unitIds) {
        if (db.prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND assignment_id=? LIMIT 1').get(actor.namespaceId, id)) return fail('ASSIGNMENT_CONTENT_LOCKED', '已有学生开始作答，不能修改内容。', 409);
        units = this.selectedUnits(actor.namespaceId, input.unitIds); revision = specVersion.parse(`1.0.${Number(a.spec_version.split('.')[2]) + 1}`);
        spec = await this.publish(actor, id, units, false, revision); await this.publish(actor, id, units, true, revision);
      }
      db.transaction(() => {
        db.prepare('UPDATE host_assignments SET title=?,due_at=?,spec_id=?,spec_version=?,unit_id=? WHERE namespace_id=? AND id=?').run(input.title ?? a.title, due, spec, revision, units?.[0]?.unit_id ?? a.unit_id, actor.namespaceId, id);
        db.prepare('UPDATE host_assignment_policies SET answer_release=?,allow_per_question_feedback=?,allow_redo=? WHERE namespace_id=? AND assignment_id=?').run(release, feedback ? 1 : 0, (input.allowRedo ?? a.allow_redo === 1) ? 1 : 0, actor.namespaceId, id);
        if (units) this.saveUnits(actor.namespaceId, id, units);
        for (const s of add) db.prepare('INSERT INTO host_assignment_students VALUES (?,?,?,?,NULL) ON CONFLICT(namespace_id,assignment_id,student_id) DO UPDATE SET added_at=excluded.added_at,removed_at=NULL').run(actor.namespaceId, id, s.student_id, this.clock.nowIso());
        for (const s of remove) db.prepare('UPDATE host_assignment_students SET removed_at=? WHERE namespace_id=? AND assignment_id=? AND student_id=?').run(this.clock.nowIso(), actor.namespaceId, id, s.student_id);
      }).immediate();
      return (await this.card(actor, this.assignment(actor.namespaceId, id))).summary;
    });
  }
  async delete(actor: ActorContext, id: string) {
    return this.exclusive(actor.namespaceId, async () => { this.assignment(actor.namespaceId, id); this.getDb().prepare('UPDATE host_assignments SET deleted_at=? WHERE namespace_id=? AND id=?').run(this.clock.nowIso(), actor.namespaceId, id); return null; });
  }
  check(actor: ActorContext, input: { unitIds: string[]; studentIds: string[] }) {
    this.selectedUnits(actor.namespaceId, input.unitIds); const students = this.students(actor.namespaceId, input.studentIds);
    const rows = z.array(z.object({ student_id: z.string(), display_name: z.string(), course_id: z.string().nullable(), course_name: z.string().nullable(), unit_id: z.string(), title: z.string(), submitted_count: z.number() })).parse(this.getDb().prepare(`SELECT h.student_id,s.display_name,h.course_id,c.title AS course_name,h.unit_id,u.title,COUNT(*) AS submitted_count FROM host_learning_attempts h JOIN host_students s ON s.student_id=h.student_id AND s.namespace_id=h.namespace_id JOIN host_library_units u ON u.id=h.unit_id AND u.namespace_id=h.namespace_id LEFT JOIN host_courses c ON c.course_id=h.course_id AND c.namespace_id=h.namespace_id WHERE h.namespace_id=? AND h.source_type='course' AND h.submitted_at IS NOT NULL GROUP BY h.student_id,h.course_id,h.unit_id`).all(actor.namespaceId));
    return assignmentCheckDataSchema.parse({ hints: rows.filter(r => input.unitIds.includes(r.unit_id) && students.some(s => s.student_id === r.student_id)).map(r => ({ studentId: publicStudentId(r.student_id), studentName: r.display_name, courseId: r.course_id, courseName: r.course_name, unitId: r.unit_id, unitTitle: r.title, submittedCount: r.submitted_count })) });
  }
  async studentList(actor: ActorContext) {
    const rows = z.array(assignmentSchema).parse(this.getDb().prepare(`${selectAssignment} JOIN host_assignment_students r ON r.assignment_id=a.id AND r.namespace_id=a.namespace_id WHERE a.namespace_id=? AND r.student_id=? AND r.removed_at IS NULL AND a.deleted_at IS NULL ORDER BY a.created_at DESC,a.rowid DESC`).all(actor.namespaceId, actor.principalId));
    const assignments = await Promise.all(rows.map(async a => {
      const units = this.units(actor.namespaceId, a.id); const attempt = this.latest(actor.namespaceId, a.id, actor.principalId);
      const view = attempt ? await this.handle.app.kernel.engine.getView(actor, attempt.run_id) : undefined;
      if (view && !view.ok) return fail(view.error.code, view.error.message);
      return { id: a.id, title: a.title, units: units.map(u => ({ id: u.unit_id, title: u.title })), unitCount: units.length, questionCount: units.reduce((n, u) => n + u.question_count, 0), dueAt: a.due_at, createdAt: a.created_at, status: await this.status(actor, attempt), allowRedo: a.allow_redo === 1, practiceSubmittedCount: view?.ok ? view.value.progress?.submittedNodes ?? 0 : 0 };
    }));
    return studentAssignmentListDataSchema.parse({ assignments });
  }
  async session(actor: ActorContext, id: string) {
    const a = this.assignment(actor.namespaceId, id); this.learner(actor, a);
    const latest = this.latest(actor.namespaceId, id, actor.principalId);
    return {
      title: a.title,
      allowedFeedbackModes: a.allow_per_question_feedback === 1 && a.answer_release === 'on_submit' ? ['after_attempt', 'per_question'] : ['after_attempt'],
      attempt: latest ? await this.attemptData(actor, a, latest) : null,
    };
  }
  async open(actor: ActorContext, id: string, input: PracticeWorkflowStartOptions) {
    return this.exclusive(actor.namespaceId, async () => {
      const a = this.assignment(actor.namespaceId, id); this.learner(actor, a);
      const latest = this.latest(actor.namespaceId, id, actor.principalId);
      if (latest && (!latest.submitted_at || !input.redo)) return this.attemptData(actor, a, latest);
      if (latest && a.allow_redo === 0) return fail('REDO_NOT_ALLOWED', '教师不允许重做此作业。', 409);
      const mode = input.feedbackMode ?? 'after_attempt';
      if (mode === 'per_question' && (a.allow_per_question_feedback === 0 || a.answer_release === 'after_due')) return fail('FEEDBACK_MODE_NOT_ALLOWED', '教师未授权逐题反馈。', 409);
      const number = (latest?.attempt_no ?? 0) + 1;
      const specId = mode === 'per_question' ? specIdSchema.parse(a.spec_id.replace('_blind_', '_instant_')) : a.spec_id;
      const start = await this.handle.app.kernel.startRun({
        actor,
        operationId: opId(`asgn_${hash(`${actor.namespaceId}:${actor.principalId}:${id}:${number}`)}`),
        spec: { kind: 'registered', specId, specVersion: a.spec_version },
        ...(input.timeLimitMinutes === undefined ? {} : {
          policyOverrides: {
            timing: {
              mode: 'hard_deadline' as const,
              limitSeconds: input.timeLimitMinutes * 60,
              sharedClockScope: 'run' as const,
              gracePeriodSeconds: ATTEMPT_TIME_UP_GRACE_SEC,
            },
          },
        }),
        hostAnchor: { containerType: 'assignment', containerId: id, locator: orderingReviewLocator(this.getDb(), actor.namespaceId) },
      });
      if (!start.ok) return fail(start.error.code, start.error.message);
      this.recordOrigin(start.value.run);
      this.getDb().prepare('INSERT INTO host_learning_attempts(namespace_id,run_id,student_id,source_type,assignment_id,course_id,unit_id,started_at,submitted_at,attempt_no,feedback_mode) VALUES (?,?,?,?,?,?,?,?,NULL,?,?)').run(actor.namespaceId, start.value.run.runId, actor.principalId, 'assignment', id, a.course_id, a.unit_id, this.clock.nowIso(), number, mode);
      return this.attemptData(actor, a, attemptSchema.parse(this.getDb().prepare('SELECT * FROM host_learning_attempts WHERE run_id=?').get(start.value.run.runId)));
    });
  }
  private async attemptData(actor: ActorContext, a: AssignmentRow, attempt: AttemptRow) {
    await this.refreshRelease(actor, a, attempt);
    const view = await readHistoricalGraceView(this.handle, this.getDb(), actor, attempt.run_id);
    if (!view.ok) return fail(view.error.code, view.error.message);
    return { attemptId: runIdToUuid(attempt.run_id), runId: attempt.run_id, attemptNo: attempt.attempt_no, submittedAt: attempt.submitted_at,
      feedbackMode: attempt.feedback_mode, allowPerQuestionFeedback: a.allow_per_question_feedback === 1,
      allowedActions: { submit: !attempt.submitted_at, redo: !!attempt.submitted_at && a.allow_redo === 1 }, view: view.value };
  }
  private expectedRelease(a: AssignmentRow, attempt: AttemptRow): boolean {
    return !!attempt.submitted_at && (a.answer_release === 'on_submit' || !!a.due_at && Date.parse(this.clock.nowIso()) >= Date.parse(a.due_at));
  }
  private needsReleaseSync(a: AssignmentRow, attempt: AttemptRow): boolean {
    if (attempt.feedback_mode === 'per_question') return false;
    const anchor = this.handle.app.kernel.engine.getRunAnchor(attempt.run_id);
    return !anchor || anchor.runtimeOverrides.reviewReleased !== this.expectedRelease(a, attempt);
  }
  private async refreshRelease(actor: ActorContext, a: AssignmentRow, attempt: AttemptRow) {
    if (attempt.feedback_mode === 'per_question') return;
    const release = this.expectedRelease(a, attempt);
    const system = this.policyActor(actor);
    const boot = await this.handle.app.kernel.engine.getAuthorizedRunBootstrap(system, attempt.run_id);
    if (!boot.ok) return fail(boot.error.code, boot.error.message);
    // Reconciliation uses the kernel revision as its compare-and-swap boundary, including after restore.
    const current = boot.value.view;
    if ((current.summary !== undefined) === release) return;
    const changed = await this.handle.app.kernel.executeCommand(system, { kind: 'update_runtime_override', operationId: opId(`release_${attempt.run_id}_${current.policyRevision}_${release ? 1 : 0}`), runId: attempt.run_id, expectedPolicyRevision: current.policyRevision, patch: { reviewReleased: release } });
    if (!changed.ok) return fail(changed.error.code, changed.error.message, 409);
  }
  async submit(actor: ActorContext, id: string, runId: string) {
    return this.exclusive(actor.namespaceId, async () => {
      const a = this.assignment(actor.namespaceId, id); this.learner(actor, a);
      const raw = this.getDb().prepare('SELECT * FROM host_learning_attempts WHERE namespace_id=? AND assignment_id=? AND student_id=? AND run_id=?').get(actor.namespaceId, id, actor.principalId, runId);
      if (!raw) return fail('ATTEMPT_NOT_FOUND', '作答不存在。', 404);
      const attempt = attemptSchema.parse(raw);
      const view = await this.handle.app.kernel.engine.getView(actor, attempt.run_id);
      if (!view.ok) return fail(view.error.code, view.error.message);
      if (!view.value.runCompleted) return fail('ASSIGNMENT_INCOMPLETE', '请先提交全部题目，再确认交卷。', 409);
      if (!attempt.submitted_at) this.getDb().prepare('UPDATE host_learning_attempts SET submitted_at=? WHERE run_id=? AND submitted_at IS NULL').run(this.clock.nowIso(), attempt.run_id);
      return this.attemptData(actor, a, { ...attempt, submitted_at: attempt.submitted_at ?? this.clock.nowIso() });
    });
  }
  blocksDirectStart(ns: string, body: { spec: Record<string, unknown>; hostAnchor?: Record<string, unknown> | undefined }) {
    return body.hostAnchor?.['containerType'] === 'assignment'
      || typeof body.spec['specId'] === 'string' && (!!this.getDb().prepare('SELECT 1 FROM host_assignment_specs WHERE namespace_id=? AND spec_id=?').get(ns, body.spec['specId']) || body.spec['specId'].startsWith('assignment_'));
  }
  async authorizeRun(actor: ActorContext, runId: string, commandKind?: string) {
    const raw = this.getDb().prepare('SELECT * FROM host_learning_attempts WHERE namespace_id=? AND run_id=?').get(actor.namespaceId, runId);
    if (!raw) return;
    const attempt = attemptSchema.parse(raw); if (attempt.source_type !== 'assignment' || !attempt.assignment_id) return;
    const a = this.assignment(actor.namespaceId, attempt.assignment_id);
    if (actor.hostMeta?.['role'] !== 'teacher') {
      if (attempt.student_id !== actor.principalId) return fail('UNAUTHORIZED', '无权访问该作答。', 403);
      if (!attempt.submitted_at) {
        try { this.learner(actor, a); } catch (error) { if (error instanceof AssignmentError) return fail('UNAUTHORIZED', '作业授权已撤回。', 403); throw error; }
      }
      if (commandKind && attempt.submitted_at) return fail('ALREADY_SUBMITTED', '已交卷，不能继续修改。', 409);
    }
    if (commandKind === 'update_runtime_override') return fail('UNAUTHORIZED', '作业公布由宿主策略管理。', 403);
    if (this.needsReleaseSync(a, attempt)) {
      await this.exclusive(actor.namespaceId, () => this.refreshRelease(actor, a, attempt));
    }
  }
}


export function mountAssignmentRoutes(deps: {
  app: Hono;
  service: AssignmentService;
  resolveActor: (c: Context, portal: 'teacher' | 'student') => ActorContext | null;
  readJsonBounded: (req: Request) => Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: 400 | 413 | 415; message: string }>;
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
  app.get('/api/teacher/assignments', async c => {
    const parsed = assignmentListQuerySchema.safeParse(c.req.query());
    if (!parsed.success) throw new AssignmentError('VALIDATION_ERROR', '作业筛选参数无效。');
    return c.json({ ok: true, data: await service.list(actor(c, 'teacher'), parsed.data) });
  });
  app.post('/api/teacher/assignments/check', async c => c.json({ ok: true, data: service.check(actor(c, 'teacher'), await body(c, assignmentCheckRequestSchema)) }));
  app.post('/api/teacher/assignments', async c => c.json({ ok: true, data: await service.create(actor(c, 'teacher'), await body(c, assignmentCreateRequestSchema)) }, 201));
  app.get('/api/teacher/assignments/:id', async c => c.json({ ok: true, data: await service.detail(actor(c, 'teacher'), c.req.param('id')) }));
  app.patch('/api/teacher/assignments/:id', async c => c.json({ ok: true, data: await service.update(actor(c, 'teacher'), c.req.param('id'), await body(c, assignmentUpdateRequestSchema)) }));
  app.delete('/api/teacher/assignments/:id', async c => c.json({ ok: true, data: await service.delete(actor(c, 'teacher'), c.req.param('id')) }));
  app.get('/api/student/assignments', async c => c.json({ ok: true, data: await service.studentList(actor(c, 'student')) }));
  app.get('/api/student/assignments/:id/session', async c => {
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: await service.session(actor(c, 'student'), c.req.param('id')) });
  });
  app.post('/api/student/assignments/:id/attempt', async c => {
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: await service.open(actor(c, 'student'), c.req.param('id'), await body(c, attemptStartOptionsRequestSchema)) });
  });
  app.post('/api/student/assignments/:id/submit', async c => {
    const input = await body(c, z.object({ runId: z.string().min(1).max(128) }).strict());
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: await service.submit(actor(c, 'student'), c.req.param('id'), input.runId) });
  });
}
