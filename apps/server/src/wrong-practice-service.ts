import { sanitizeProjectedViewForActor } from './learning-review-projection.js';
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import {
  KERNEL_ID_PATTERN,
  computeJcsDigest,
  type ActorContext,
  type ActorOpaqueId,
  type Clock,
  type NodeId,
  type OperationId,
  type PrincipalId,
  type RunId,
  type SpecDocument,
  type SpecId,
  type SpecVersion,
} from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  attemptStartDataSchema,
  kernelAssignmentAttemptSchema,
  replayableWrongPracticeRequestSchema,
  wrongPracticeScopeSchema,
  wrongScopeLabelOf,
} from '@tutor/contract';
import { AssignmentError, assignmentPreset } from './assignment-service.js';
import {
  AttemptSettlementCoordinator,
  countViewDeliveryProgress,
  recordHostRunOrigin,
} from './attempt-settlement-coordinator.js';
import { runIdToUuid } from './host-crypto-primitives.js';
import { projectRunForActor } from './learning-attempt-projector.js';
import {
  orderingReviewLocator,
  readPracticeFeedbackSettings,
  resolvePracticeFeedbackMode,
} from './ordering-review-policy.js';
import { readStudentLearning, studentWrongQuestions, type AuthorizeLearningRead } from './student-learning-reads.js';

const id = z.string().min(1).max(128).regex(KERNEL_ID_PATTERN);
const runIdSchema = id.transform(value => value as RunId);
const principalId = id.transform(value => value as PrincipalId);
const specId = id.transform(value => value as SpecId);
const nodeId = id.transform(value => value as NodeId);
const operationId = id.transform(value => value as OperationId);
const version = z.literal('1.0.0').transform(value => value as SpecVersion).parse('1.0.0');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const rowSchema = z.object({
  run_id: runIdSchema,
  student_id: principalId,
  started_at: z.string(),
  submitted_at: z.string().nullable(),
  attempt_no: z.number().int().positive(),
  feedback_mode: z.enum(['per_question', 'after_attempt']),
});
type AttemptRow = z.infer<typeof rowSchema>;
const fail = (code: string, message: string, status: 400 | 403 | 404 | 409 = 400): never => {
  throw new AssignmentError(code, message, status);
};

export const mcpWrongPracticeRequestSchema = z.strictObject({
  questionIds: z.array(z.string().min(1).max(512)).min(1).max(200),
  operationId: z.uuid(),
  label: z.string().trim().min(1).max(120),
  workflowVersion: z.literal(1).optional(),
  feedbackMode: z.enum(['per_question', 'after_attempt']).optional(),
});

export class WrongPracticeService {
  private readonly settlement: AttemptSettlementCoordinator;

  constructor(private readonly deps: {
    getDb: () => Database.Database;
    handle: RestartableOwnClassKernel;
    clock: Clock;
    authorizeLearningRead: AuthorizeLearningRead;
    latestErasureSeq: () => number;
    currentIncarnation: () => number;
    recordOrigin: (run: {
      runId: RunId;
      namespaceId: ActorContext['namespaceId'];
      learnerOpaqueId: ActorOpaqueId;
      originErasureSeq?: number;
    }) => void;
    settlement?: AttemptSettlementCoordinator | undefined;
  }) {
    this.settlement =
      deps.settlement ?? new AttemptSettlementCoordinator(deps.getDb, deps.handle, deps.clock);
  }

  private exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
    return this.deps.handle.app.kernel.engine._withWriteLock(key, operation);
  }

  private policyActor(actor: ActorContext): ActorContext {
    return {
      namespaceId: actor.namespaceId,
      principalId: principalId.parse('host.wrong-policy'),
      principalKind: 'system',
      auditPurpose: 'wrong-practice-feedback-release',
      hostMeta: { role: 'assignment-policy' },
    };
  }

  private owned(actor: ActorContext, reference: string): AttemptRow {
    const rows = z.array(rowSchema).parse(
      this.deps
        .getDb()
        .prepare("SELECT * FROM host_learning_attempts WHERE namespace_id=? AND student_id=? AND source_type='wrong'")
        .all(actor.namespaceId, actor.principalId),
    );
    return rows.find(row => row.run_id === reference || runIdToUuid(row.run_id) === reference)
      ?? fail('ATTEMPT_NOT_FOUND', '错题练习不存在。', 404);
  }

  private author(actor: ActorContext): ActorContext {
    const row = z.object({ account_id: principalId }).optional().parse(
      this.deps
        .getDb()
        .prepare("SELECT account_id FROM host_accounts WHERE namespace_id=? AND role='teacher' ORDER BY created_at LIMIT 1")
        .get(actor.namespaceId),
    );
    if (!row) return fail('UNAUTHORIZED', '缺少可审计的内容所有者。', 403);
    return {
      namespaceId: actor.namespaceId,
      principalId: row.account_id,
      principalKind: 'human',
      auditPurpose: 'wrong-practice-publication',
      hostMeta: { role: 'teacher' },
    };
  }

  create(actor: ActorContext, raw: unknown) {
    return this.start(actor, raw);
  }

  createMcp(actor: ActorContext, raw: unknown) {
    const parsed = mcpWrongPracticeRequestSchema.safeParse(raw);
    if (!parsed.success) return fail('VALIDATION_ERROR', 'MCP 组卷参数无效。');
    const { label, ...input } = parsed.data;
    return this.start(actor, input, label);
  }

  private async start(actor: ActorContext, raw: unknown, aiLabel?: string) {
    const parsed = replayableWrongPracticeRequestSchema.safeParse(raw);
    if (!parsed.success) return fail('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '错题练习参数无效。');
    const input = aiLabel === undefined ? parsed.data : { ...parsed.data, scope: wrongPracticeScopeSchema.parse({ kind: 'ai', label: aiLabel }) };
    if (input.questionIds.length > 200 || input.questionIds.some(value => value.length > 512)) return fail('VALIDATION_ERROR', '一次最多选择 200 道题。');
    const questionIds = [...new Set(input.questionIds)];
    const requestHash = computeJcsDigest({ ...input, questionIds });
    const key = input.operationId ?? randomUUID();
    return this.exclusive(`start:${actor.namespaceId}:${actor.principalId}`, async () => {
      const db = this.deps.getDb();
      const kernel = this.deps.handle.app.kernel;
      const erasureSeq = this.deps.latestErasureSeq();
      const incarnation = this.deps.currentIncarnation();
      const changed = () =>
        db !== this.deps.getDb() ||
        kernel !== this.deps.handle.app.kernel ||
        erasureSeq !== this.deps.latestErasureSeq() ||
        incarnation !== this.deps.currentIncarnation();
      const assertCurrent = () => {
        if (changed()) fail('WRONG_PRACTICE_CONTEXT_CHANGED', '来源已因恢复或永久擦除改变，请刷新后重新选择题目。', 409);
      };
      const previous = z.object({ request_hash: z.string(), run_id: runIdSchema }).optional().parse(
        db.prepare('SELECT * FROM host_wrong_practice_operations WHERE namespace_id=? AND student_id=? AND operation_id=?')
          .get(actor.namespaceId, actor.principalId, key),
      );
      if (previous) {
        if (previous.request_hash !== requestHash) return fail('IDEMPOTENCY_CONFLICT', '操作标识已用于不同的组卷请求。', 409);
        return this.detail(actor, previous.run_id);
      }
      const learning = await readStudentLearning(this.deps.handle, db, actor, this.deps.authorizeLearningRead);
      assertCurrent();
      const available = new Set(studentWrongQuestions(learning, { includeResolved: true }).questions.map(question => question.questionId));
      const selected = questionIds.filter(question => available.has(question));
      if (!selected.length) return fail('WRONG_PRACTICE_EMPTY', '所选题目不属于当前学生可用的错题记录。');
      const spec = specId.parse(`wrong_${hash(`${actor.namespaceId}:${actor.principalId}:${key}`)}`);
      const nodes: SpecDocument['nodes'][number][] = [];
      const origins: { nodeId: NodeId; questionKey: string; unitId: string | null; unitTitle: string | null; revision: string; digest: string }[] = [];
      let maxHintCount = 0;
      const ordered = [...learning]
        .filter(run => run.released)
        .sort((a, b) => (b.record.submittedAt ?? '').localeCompare(a.record.submittedAt ?? '') || b.record.runId.localeCompare(a.record.runId));
      for (const questionKey of selected) {
        const source = ordered.flatMap(run =>
          run.nodes.filter(node => node.questionKey === questionKey && node.question && node.outcome !== undefined).map(node => ({ run, node })),
        )[0];
        if (!source?.node.questionOrigin) return fail('SOURCE_UNAVAILABLE', '题目缺少可验证的冻结来源。', 409);
        const bootstrap = await kernel.engine.getAuthorizedRunBootstrap(actor, source.run.record.runId);
        assertCurrent();
        if (!bootstrap.ok) return fail(bootstrap.error.code, bootstrap.error.message, 403);
        const frozen = bootstrap.value.spec.nodes.find(node => node.nodeId === source.node.nodeId);
        if (!frozen || frozen.activationCondition || frozen.policyOverrides || frozen.slots.some(slot => slot.referenceSlot)) {
          return fail('UNSUPPORTED_COMPOSITION', '所选题目的依赖条件不能安全地拆成独立练习。', 409);
        }
        const ref = frozen.slots.find(slot => slot.itemRef)?.itemRef;
        const item = ref && bootstrap.value.publicItems.find(candidate => candidate.itemId === ref.itemId && candidate.version === ref.version);
        if (!item) return fail('SOURCE_UNAVAILABLE', '冻结题目内容不可用。', 409);
        const rawHintCount =
          typeof item.publicPayload === 'object' && item.publicPayload !== null
            ? Reflect.get(item.publicPayload, 'hintCount')
            : undefined;
        if (typeof rawHintCount === 'number' && Number.isFinite(rawHintCount) && rawHintCount > 0) {
          maxHintCount = Math.max(maxHintCount, Math.floor(rawHintCount));
        }
        const publicKindByRef = new Map(
          bootstrap.value.publicItems.map(pub => [`${pub.itemId}@${pub.version}`, pub.kind] as const),
        );
        const materialRefs = frozen.materialRefs.filter(
          mr => publicKindByRef.get(`${mr.itemId}@${mr.version}`) !== 'ownclass.lecture',
        );
        const mapped = nodeId.parse(`wn_${hash(`${spec}:${questionKey}`)}`);
        nodes.push({ ...frozen, nodeId: mapped, materialRefs, dependsOn: [], completionRole: 'required' });
        const origin = source.node.questionOrigin;
        origins.push({
          nodeId: mapped,
          questionKey,
          unitId: origin.unitId,
          unitTitle: origin.unitTitle,
          revision: origin.revision,
          digest: computeJcsDigest(item.publicPayload),
        });
      }
      const { feedbackMode: mode } = resolvePracticeFeedbackMode({
        policy: readPracticeFeedbackSettings(db, actor.namespaceId).practiceFeedbackPolicy,
        studentFeedbackMode: input.feedbackMode,
        fallbackMode: 'after_attempt',
      });
      const perQuestion = mode === 'per_question';
      const hintKeys = Array.from({ length: maxHintCount }, (_, idx) => `hint_${idx + 1}`);
      const preset = assignmentPreset(perQuestion);
      const published = await this.deps.handle.app.kernel.registerSpec(this.author(actor), {
        schemaVersion: 1,
        namespaceId: actor.namespaceId,
        specId: spec,
        version,
        ephemeral: false,
        nodes,
        defaultPolicies: preset.buildPolicies(perQuestion ? { progressiveHintAssetKeys: hintKeys } : undefined),
        lockedPolicyKeys: preset.lockedPolicyKeys,
        startRunOverridableKeys: preset.startRunOverridableKeys,
        maxDisclosableAssetKeys: perQuestion
          ? [...new Set([...preset.maxDisclosableAssetKeys, ...hintKeys])]
          : preset.maxDisclosableAssetKeys,
      });
      assertCurrent();
      if (!published.ok) return fail(published.error.code, published.error.message);

      const expectedOriginSeq = erasureSeq + 1;
      const scope = input.scope?.kind === 'selection' ? { ...input.scope, questionCount: selected.length } : input.scope;
      const started = await this.deps.handle.app.startRun(
        {
          actor,
          operationId: operationId.parse(`wrong_start_${hash(`${actor.namespaceId}:${actor.principalId}:${key}`)}`),
          spec: { kind: 'registered', specId: spec, specVersion: version },
          hostAnchor: { containerType: 'wrong', containerId: key, locator: orderingReviewLocator(db, actor.namespaceId) },
        },
        (run) => {
          assertCurrent();
          recordHostRunOrigin(db, run, expectedOriginSeq, Date.parse(run.createdAt) || Date.now());
          const number = z.object({ number: z.number().int() }).parse(
            db.prepare("SELECT COALESCE(MAX(attempt_no),0)+1 AS number FROM host_learning_attempts WHERE namespace_id=? AND student_id=? AND source_type='wrong'")
              .get(actor.namespaceId, actor.principalId),
          ).number;
          db.prepare(
            `INSERT INTO host_learning_attempts(namespace_id,run_id,student_id,source_type,assignment_id,course_id,unit_id,started_at,submitted_at,attempt_no,feedback_mode)
             VALUES (?,?,?,'wrong',NULL,NULL,NULL,?,NULL,?,?)`,
          ).run(actor.namespaceId, run.runId, actor.principalId, run.createdAt, number, mode);
          db.prepare('INSERT INTO host_wrong_practice_operations VALUES (?,?,?,?,?,?)')
            .run(actor.namespaceId, actor.principalId, key, requestHash, run.runId, scope ? JSON.stringify(scope) : null);
          const insert = db.prepare('INSERT INTO host_wrong_practice_sources VALUES (?,?,?,?,?,?,?,?)');
          for (const origin of origins) {
            insert.run(actor.namespaceId, spec, origin.nodeId, origin.questionKey, origin.unitId, origin.unitTitle, origin.revision, origin.digest);
          }
        },
      );
      if (!started.ok) return fail(started.error.code, started.error.message);
      this.deps.recordOrigin({ ...started.value.run, originErasureSeq: expectedOriginSeq });
      return this.detail(actor, started.value.run.runId);
    });
  }

  private needsRelease(row: AttemptRow): boolean {
    if (!row.submitted_at || row.feedback_mode === 'per_question') return false;
    const anchor = this.deps.handle.app.kernel.engine.getRunAnchor(row.run_id);
    return !anchor || anchor.runtimeOverrides.reviewReleased !== true;
  }

  private async release(actor: ActorContext, row: AttemptRow): Promise<void> {
    if (!row.submitted_at || row.feedback_mode === 'per_question') return;
    await this.settlement.ensureReviewReleased({
      namespaceId: actor.namespaceId,
      runId: row.run_id,
      policyActor: this.policyActor(actor),
      operationPrefix: 'wrong_release',
    });
  }

  private async data(actor: ActorContext, row: AttemptRow) {
    await this.release(actor, row);
    const projectedBoot = await this.deps.handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, row.run_id);
    if (!projectedBoot.ok) return fail(projectedBoot.error.code, projectedBoot.error.message);
    const view = await sanitizeProjectedViewForActor(this.deps.handle, actor, row.run_id, projectedBoot.value.view, projectedBoot.value.spec);
    const rollup = await projectRunForActor(this.deps.handle, actor, row.run_id, {
      settled: row.submitted_at !== null,
      perspective: 'student',
      includeScoreAuto: row.submitted_at !== null,
    });
    const stored = z.object({ scope_json: z.string().nullable() }).optional().parse(
      this.deps.getDb().prepare('SELECT scope_json FROM host_wrong_practice_operations WHERE namespace_id=? AND run_id=?')
        .get(actor.namespaceId, row.run_id),
    );
    const scope = stored?.scope_json ? wrongPracticeScopeSchema.parse(JSON.parse(stored.scope_json)) : undefined;
    const allowPerQuestionFeedback =
      row.feedback_mode === 'per_question' ||
      readPracticeFeedbackSettings(this.deps.getDb(), actor.namespaceId).practiceFeedbackPolicy !== 'after_attempt';
    return {
      ...attemptStartDataSchema.parse({
        id: runIdToUuid(row.run_id),
        sourceType: 'wrong',
        assignmentId: null,
        courseId: null,
        unitId: null,
        lectureId: null,
        attemptNo: row.attempt_no,
        status: rollup.status,
        startedAt: row.started_at,
        submittedAt: row.submitted_at,
        scoreAuto: rollup.scoreAuto,
        wrongScopeLabel: scope ? wrongScopeLabelOf(scope) : null,
      }),
      ...kernelAssignmentAttemptSchema.parse({
        attemptId: runIdToUuid(row.run_id),
        runId: row.run_id,
        attemptNo: row.attempt_no,
        submittedAt: row.submitted_at,
        feedbackMode: row.feedback_mode,
        allowPerQuestionFeedback,
        allowedActions: { submit: !row.submitted_at, redo: false },
      }),
      view,
    };
  }

  async detail(actor: ActorContext, reference: string) {
    const row = this.owned(actor, reference);
    if (this.needsRelease(row)) {
      await this.release(actor, row);
    }
    return this.data(actor, row);
  }

  async submit(actor: ActorContext, reference: string, requestId?: string) {
    const initial = this.owned(actor, reference);
    return this.exclusive(`wrong_submit:${actor.namespaceId}:${initial.run_id}`, async () => {
      const row = this.owned(actor, initial.run_id);
      const boot = await this.deps.handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, row.run_id);
      if (!boot.ok) return fail(boot.error.code, boot.error.message);
      if (!boot.value.view.runCompleted) return fail('PRACTICE_INCOMPLETE', '请先提交全部题目，再确认交卷。', 409);
      const counts = countViewDeliveryProgress(boot.value.view, boot.value.spec);
      const settled = await this.settlement.settleAttempt({
        namespaceId: actor.namespaceId,
        runId: row.run_id,
        studentId: row.student_id,
        sourceType: 'wrong',
        releasePolicy: row.feedback_mode,
        answeredCount: counts.answeredCount,
        requiredCount: counts.requiredCount,
        policyActor: this.policyActor(actor),
        operationPrefix: 'wrong_release',
        shouldRelease: () => row.feedback_mode !== 'per_question',
        requestId,
      });
      return this.data(actor, { ...row, submitted_at: settled.submittedAt });
    });
  }

  blocksDirectStart(body: { spec: Record<string, unknown>; hostAnchor?: Record<string, unknown> | undefined }): boolean {
    return body.hostAnchor?.['containerType'] === 'wrong'
      || (typeof body.spec['specId'] === 'string' && body.spec['specId'].startsWith('wrong_'));
  }

  async authorizeRun(actor: ActorContext, runId: string, commandKind?: string, manualGrade = false): Promise<void> {
    const row = rowSchema.optional().parse(
      this.deps.getDb().prepare("SELECT * FROM host_learning_attempts WHERE namespace_id=? AND run_id=? AND source_type='wrong'")
        .get(actor.namespaceId, runId),
    );
    if (!row) return;
    if (commandKind === 'update_runtime_override') return fail('UNAUTHORIZED', '反馈公布由宿主策略管理。', 403);
    const teacher = actor.hostMeta?.['role'] === 'teacher';
    if (row.submitted_at !== null && commandKind !== undefined && !(teacher && commandKind === 'record_verdict' && manualGrade)) {
      return fail('ALREADY_SUBMITTED', '已交卷，不能继续修改。', 409);
    }
    if (!teacher && row.student_id !== actor.principalId) {
      return fail('UNAUTHORIZED', '无权访问该练习。', 403);
    }
    if (this.needsRelease(row)) {
      await this.release(actor, row);
    }
  }
}

export function mountWrongPracticeRoutes(deps: {
  app: Hono;
  service: WrongPracticeService;
  resolveActor: (context: Context) => ActorContext | null;
  readJsonBounded: (request: Request) => Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: 400 | 413 | 415; message: string }>;
}): void {
  const actor = (context: Context) => {
    context.header('Cache-Control', 'private, no-store');
    const resolved = deps.resolveActor(context);
    if (!resolved) throw new AssignmentError('UNAUTHORIZED', '请先登录。', 403);
    return resolved;
  };
  deps.app.post('/api/student/wrong-practice', async context => {
    const learner = actor(context);
    const body = await deps.readJsonBounded(context.req.raw);
    if (!body.ok) return context.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    return context.json({ ok: true, data: await deps.service.create(learner, body.data) }, 201);
  });
  deps.app.get('/api/student/wrong-practice/:id', async context =>
    context.json({ ok: true, data: await deps.service.detail(actor(context), context.req.param('id')) }));
  deps.app.post('/api/student/wrong-practice/:id/submit', async context =>
    context.json({ ok: true, data: await deps.service.submit(actor(context), context.req.param('id'), context.req.header('x-request-id')) }));
}
