import type { ActorContext, ActorOpaqueId } from '@learning-kernel/core';
import {
  AI_TASK_QUEUE_BUCKETS,
  aiMaterialBatchUploadRequestSchema,
  aiMaterialUploadReceiptDataSchema,
  aiQueueSummaryDataSchema,
  aiStatusQuerySchema,
  aiTaskCreateRequestSchema,
  aiTaskFollowupRequestSchema,
  aiTaskListDataSchema,
  aiTaskListQuerySchema,
  aiTaskOriginSummarySchema,
  aiTaskPublicSchema,
  aiTaskShareRequestSchema,
  aiTaskUpdatePendingRequestSchema,
  type AiTaskListData,
  type AiTaskListQuery,
  type AiTaskOriginSummary,
  type AiTaskPublic,
} from '@tutor/contract';
import type { Context, MiddlewareHandler } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import {
  FormalAiTaskError,
  formalAiTaskRecordSchema,
} from './formal-ai-task-context.js';
import { projectExpiredMcpLease } from './formal-ai-task-quota-lease.js';
import {
  clearPendingRubricAgentTaskByTaskId,
  setPendingRubricAgentTask,
} from './host-rubric-reviews.js';
import { hasCachedSqliteTable } from './host-stagec-kv.js';
import { readJsonBounded, resolveEffectivePublicOrigin } from './http-boundary.js';
import { extractSocketRemoteAddress, isTrustedProxyPeer } from './login-rate-limit.js';
import { extractMcpBearerToken, resolveAnyMcpIdentity } from './mcp-auth.js';
import { ensureStudentAiSchema, listDecryptedStudentAiConnections } from './student-ai-connection-service.js';
import { readStudentLearning } from './student-learning-reads.js';
import type { MountStudentPortalDeps, StudentAiEnv } from './student-portal-types.js';

const AI_MATERIAL_JSON_MAX_BYTES = 12 * 1024 * 1024;

type OptionalOriginDeps = Partial<
  Pick<MountStudentPortalDeps, 'handle' | 'authorizeLearningRead' | 'formalAiTasks' | 'clock'>
>;
type TaskStore = Pick<MountStudentPortalDeps, 'cognitiveStore'> &
  Partial<Pick<MountStudentPortalDeps, 'handle' | 'formalAiTasks' | 'clock'>>;
type QueueDeps = Pick<MountStudentPortalDeps, 'app' | 'getDb' | 'cognitiveStore'> &
  OptionalOriginDeps;
type TaskDeps = Pick<
  MountStudentPortalDeps,
  'app' | 'formalAiTasks' | 'getDb' | 'readJsonBounded' | 'cognitiveStore'
> &
  OptionalOriginDeps;

const queueActionSchema = z.enum(['cancel', 'resume', 'retry', 'archive']);

const companionAiTaskRecordSchema = z.object({
  kind: z.literal('student_ai_task'),
  id: z.string().min(1).optional(),
  prompt: z.string().optional(),
  status: z.enum(['queued', 'running', 'completed', 'failed']).optional(),
  resultText: z.string().optional(),
  openedAt: z.string().nullable().optional(),
  createdAt: z.string().optional(),
});

const companionAiTaskSummaryRecordSchema = z.object({
  status: z.enum(['queued', 'running', 'completed', 'failed']),
  openedAt: z.string().nullable().optional(),
});

const lessonAttemptSourceRowSchema = z.object({
  run_id: z.string(),
  course_id: z.string().nullable(),
  unit_id: z.string().nullable(),
  lecture_id: z.string(),
  lecture_title: z.string().nullable(),
});

const legacyOpaqueId = z.custom<ActorOpaqueId>((value) => typeof value === 'string');
const taskEnvelope = z.object({ task: aiTaskPublicSchema });

function readAiMaterialJsonBounded(req: Request) {
  return readJsonBounded(req, AI_MATERIAL_JSON_MAX_BYTES, {
    tooLargeMessage: '材料请求体超过 12MiB 上限。',
  });
}

function currentNowIso(deps: Partial<Pick<MountStudentPortalDeps, 'clock'>>): string {
  return deps.clock?.nowIso?.() ?? new Date().toISOString();
}

function readTaskRecords(deps: TaskStore, actor: ActorContext) {
  const { cognitiveStore, handle, formalAiTasks } = deps;
  if (!cognitiveStore) return null;
  const owner = handle
    ? handle.app.kernel.engine.getPrincipalOpaqueId(actor.namespaceId, actor.principalId)
    : legacyOpaqueId.parse(actor.principalId);
  if (!owner) return [];
  formalAiTasks?.reconcileExpiredLeases?.(actor);
  return cognitiveStore.listChatTranscriptRecords(actor.namespaceId, owner, 'ai_task_');
}

type TaskRecords = NonNullable<ReturnType<typeof readTaskRecords>>;

function formalTask(content: unknown, nowIso: string): AiTaskPublic | null {
  const fullRecord = formalAiTaskRecordSchema.safeParse(content);
  if (fullRecord.success) {
    return projectExpiredMcpLease(fullRecord.data, nowIso).record.task;
  }
  const direct = aiTaskPublicSchema.safeParse(content);
  if (direct.success) return direct.data;
  const envelope = taskEnvelope.safeParse(content);
  return envelope.success ? envelope.data.task : null;
}

function publicTasks(records: TaskRecords, nowIso: string) {
  return records.flatMap((record) => formalTask(record.content, nowIso) ?? []);
}

function companionTasks(records: TaskRecords) {
  const tasks = records.flatMap((record) => {
    const parsed = companionAiTaskRecordSchema.safeParse(record.content);
    if (!parsed.success) return [];
    const task = parsed.data;
    return [
      {
        id: task.id ?? record.transcriptId.slice('ai_task_'.length),
        prompt: task.prompt ?? '',
        status: task.status ?? 'queued',
        resultText: task.resultText ?? '',
        openedAt: task.openedAt ?? null,
        createdAt: task.createdAt ?? record.createdAt,
      },
    ];
  });
  return tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50);
}

function queueCounts(records: TaskRecords, nowIso: string) {
  let pendingCount = 0;
  let processingCount = 0;
  let unreadReplyCount = 0;
  for (const record of records) {
    const formal = formalTask(record.content, nowIso);
    if (formal !== null) {
      pendingCount += Number(AI_TASK_QUEUE_BUCKETS.pending.includes(formal.status));
      processingCount += Number(AI_TASK_QUEUE_BUCKETS.processing.includes(formal.status));
      unreadReplyCount += Number(formal.status === 'replied' && formal.replyDeliveredAt === null);
      continue;
    }
    const companion = companionAiTaskSummaryRecordSchema.safeParse(record.content);
    if (!companion.success) continue;
    const { status, openedAt } = companion.data;
    pendingCount += Number(status === 'queued');
    processingCount += Number(status === 'running');
    unreadReplyCount += Number(status === 'completed' && openedAt == null);
  }
  return { pendingCount, processingCount, unreadReplyCount };
}

const aiTaskListCursorPayloadSchema = z
  .object({
    createdAt: z.string().min(1),
    id: z.uuid(),
  })
  .strict();
type AiTaskListCursorPayload = z.infer<typeof aiTaskListCursorPayloadSchema>;

function compareAiTaskOrder(
  left: Pick<AiTaskPublic, 'createdAt' | 'id'>,
  right: Pick<AiTaskPublic, 'createdAt' | 'id'>,
): number {
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
}

function encodeAiTaskListCursor(task: Pick<AiTaskPublic, 'createdAt' | 'id'>): string {
  return Buffer.from(JSON.stringify({ createdAt: task.createdAt, id: task.id }), 'utf8').toString('base64url');
}

function decodeAiTaskListCursor(cursor: string): AiTaskListCursorPayload {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new Error('分页游标无效。');
  }
  const parsed = aiTaskListCursorPayloadSchema.safeParse(decoded);
  if (!parsed.success) throw new Error('分页游标无效。');
  return parsed.data;
}

function filteredAiTasks(tasks: readonly AiTaskPublic[], query: AiTaskListQuery) {
  return tasks
    .filter((task) => query.attemptId === undefined || task.attemptId === query.attemptId)
    .filter((task) => query.questionId === undefined || task.questionId === query.questionId)
    .filter((task) => query.status === undefined || task.status === query.status)
    .filter((task) => {
      if (query.archived === 'exclude') return task.archivedAt === null;
      if (query.archived === 'only') return task.archivedAt !== null;
      return true;
    })
    .sort(compareAiTaskOrder);
}

function sliceAiTaskPage(tasks: readonly AiTaskPublic[], query: AiTaskListQuery) {
  const filtered = filteredAiTasks(tasks, query);
  const cursor = query.cursor === undefined ? null : decodeAiTaskListCursor(query.cursor);
  const remaining = cursor === null ? filtered : filtered.filter((task) => compareAiTaskOrder(task, cursor) > 0);
  const page = remaining.slice(0, query.limit);
  const last = page.at(-1);
  const nextCursor = remaining.length > query.limit && last !== undefined ? encodeAiTaskListCursor(last) : null;
  return { page, nextCursor };
}

export function paginateStudentAiTasks(
  tasks: readonly AiTaskPublic[],
  query: AiTaskListQuery,
  origins?: Record<string, AiTaskOriginSummary>,
): AiTaskListData {
  const { page, nextCursor } = sliceAiTaskPage(tasks, query);
  return aiTaskListDataSchema.parse({
    tasks: page,
    nextCursor,
    ...(origins !== undefined ? { origins } : {}),
  });
}

function readLessonAttemptSources(
  db: ReturnType<QueueDeps['getDb']>,
  namespaceId: string,
  runIds: readonly string[],
) {
  if (runIds.length === 0) return new Map<string, z.infer<typeof lessonAttemptSourceRowSchema>>();
  if (!hasCachedSqliteTable(db, 'host_course_attempt_sources')) {
    return new Map<string, z.infer<typeof lessonAttemptSourceRowSchema>>();
  }
  const hasLectures = hasCachedSqliteTable(db, 'host_library_lectures');
  const rows = lessonAttemptSourceRowSchema.array().parse(
    db
      .prepare(
        hasLectures
          ? `SELECT s.run_id, s.course_id, s.unit_id, s.lecture_id, l.title AS lecture_title
             FROM host_course_attempt_sources s
             LEFT JOIN host_library_lectures l
               ON l.namespace_id = s.namespace_id AND l.id = s.lecture_id
             WHERE s.namespace_id = ? AND s.run_id IN (SELECT value FROM json_each(?))`
          : `SELECT s.run_id, s.course_id, s.unit_id, s.lecture_id, NULL AS lecture_title
             FROM host_course_attempt_sources s
             WHERE s.namespace_id = ? AND s.run_id IN (SELECT value FROM json_each(?))`,
      )
      .all(namespaceId, JSON.stringify(runIds)),
  );
  return new Map(rows.map((row) => [row.run_id, row]));
}

async function resolveStudentAiTaskOrigins(
  deps: QueueDeps,
  actor: ActorContext,
  page: readonly AiTaskPublic[],
): Promise<Record<string, AiTaskOriginSummary>> {
  if (page.length === 0 || !deps.handle || !deps.authorizeLearningRead) return {};
  const db = deps.getDb();
  const attemptIds = new Set(page.map((task) => task.attemptId));
  const runs = await readStudentLearning(deps.handle, db, actor, deps.authorizeLearningRead, attemptIds);
  const runByAttemptId = new Map(runs.map((run) => [run.record.attemptId, run]));
  const courseRunIds = runs.filter((run) => run.source.sourceType === 'course').map((run) => run.record.runId);
  const lessonByRunId = readLessonAttemptSources(db, actor.namespaceId, courseRunIds);

  const origins: Record<string, AiTaskOriginSummary> = {};
  for (const task of page) {
    const run = runByAttemptId.get(task.attemptId);
    if (!run) continue;
    const activeQuestions = run.nodes.filter((node) => node.question !== null && node.projected.active);
    const questionIndex = activeQuestions.findIndex((node) => node.nodeId === task.questionId);
    const questionNo = questionIndex >= 0 ? questionIndex + 1 : null;

    if (run.source.sourceType === 'assignment') {
      origins[task.id] = aiTaskOriginSummarySchema.parse({
        sourceType: 'assignment',
        attemptNo: run.source.attemptNo,
        title: run.source.assignmentTitle,
        unitTitle: null,
        assignmentId: run.source.assignmentId,
        courseId: run.source.courseId,
        unitId: null,
        lectureId: null,
        attemptStatus: run.record.status,
        questionNo,
        batch: null,
      });
      continue;
    }
    if (run.source.sourceType === 'wrong') {
      origins[task.id] = aiTaskOriginSummarySchema.parse({
        sourceType: 'wrong',
        attemptNo: run.source.attemptNo,
        title: null,
        unitTitle: null,
        assignmentId: null,
        courseId: null,
        unitId: null,
        lectureId: null,
        attemptStatus: run.record.status,
        questionNo,
        batch: null,
      });
      continue;
    }
    const lesson = lessonByRunId.get(run.record.runId);
    if (lesson) {
      origins[task.id] = aiTaskOriginSummarySchema.parse({
        sourceType: 'lesson',
        attemptNo: run.source.attemptNo,
        title: lesson.lecture_title ?? run.source.courseName ?? run.source.unitTitle,
        unitTitle: null,
        assignmentId: null,
        courseId: lesson.course_id ?? run.source.courseId,
        unitId: lesson.unit_id ?? run.source.unitId,
        lectureId: lesson.lecture_id,
        attemptStatus: run.record.status,
        questionNo,
        batch: null,
      });
      continue;
    }
    origins[task.id] = aiTaskOriginSummarySchema.parse({
      sourceType: 'course',
      attemptNo: run.source.attemptNo,
      title: run.source.courseName,
      unitTitle: run.source.unitTitle,
      assignmentId: null,
      courseId: run.source.courseId,
      unitId: run.source.unitId,
      lectureId: null,
      attemptStatus: run.record.status,
      questionNo,
      batch: null,
    });
  }
  return origins;
}

function safeJsonParseObject(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function resolveFormalTaskFromQueueHeader(
  h: ReturnType<NonNullable<QueueDeps['cognitiveStore']>['listAiTaskQueueHeaders']>[number],
  nowIso: string,
): AiTaskPublic | null {
  if (h.claimedMcpRecordJson !== null) {
    return formalTask(safeJsonParseObject(h.claimedMcpRecordJson), nowIso);
  }
  if (h.taskJson !== null) {
    const parsedTask = aiTaskPublicSchema.safeParse(safeJsonParseObject(h.taskJson));
    if (parsedTask.success) return parsedTask.data;
  }
  if (h.rootTaskJson !== null) {
    const parsedRoot = aiTaskPublicSchema.safeParse(safeJsonParseObject(h.rootTaskJson));
    if (parsedRoot.success) return parsedRoot.data;
  }
  return null;
}

function queueCountsFromHeaders(
  headers: ReturnType<NonNullable<QueueDeps['cognitiveStore']>['listAiTaskQueueHeaders']>,
  nowIso: string,
) {
  let pendingCount = 0;
  let processingCount = 0;
  let unreadReplyCount = 0;
  for (const h of headers) {
    const formal = resolveFormalTaskFromQueueHeader(h, nowIso);
    if (formal !== null) {
      pendingCount += Number(AI_TASK_QUEUE_BUCKETS.pending.includes(formal.status));
      processingCount += Number(AI_TASK_QUEUE_BUCKETS.processing.includes(formal.status));
      unreadReplyCount += Number(formal.status === 'replied' && formal.replyDeliveredAt === null);
      continue;
    }
    if (h.companionStatus === null) continue;
    const candidateCompanion: Record<string, unknown> = { status: h.companionStatus };
    if (h.companionOpenedAtType === 'null') {
      candidateCompanion.openedAt = null;
    } else if (h.companionOpenedAtType === 'text') {
      candidateCompanion.openedAt = h.companionOpenedAt;
    } else if (h.companionOpenedAtType !== null) {
      candidateCompanion.openedAt = 0;
    }
    const companion = companionAiTaskSummaryRecordSchema.safeParse(candidateCompanion);
    if (!companion.success) continue;
    pendingCount += Number(companion.data.status === 'queued');
    processingCount += Number(companion.data.status === 'running');
    unreadReplyCount += Number(companion.data.status === 'completed' && companion.data.openedAt == null);
  }
  return { pendingCount, processingCount, unreadReplyCount };
}

function getQueueSummary(c: Context<StudentAiEnv>, deps: QueueDeps) {
  const { actor } = c.var;
  const nowIso = currentNowIso(deps);
  const { cognitiveStore, handle, formalAiTasks } = deps;
  if (!cognitiveStore) {
    return c.json({ ok: true, data: aiQueueSummaryDataSchema.parse({ pendingCount: 0, processingCount: 0, unreadReplyCount: 0 }) });
  }
  const owner = handle
    ? handle.app.kernel.engine.getPrincipalOpaqueId(actor.namespaceId, actor.principalId)
    : legacyOpaqueId.parse(actor.principalId);
  if (!owner) {
    return c.json({ ok: true, data: aiQueueSummaryDataSchema.parse({ pendingCount: 0, processingCount: 0, unreadReplyCount: 0 }) });
  }
  formalAiTasks?.reconcileExpiredLeases?.(actor);
  const headers = cognitiveStore.listAiTaskQueueHeaders(actor.namespaceId, owner, 'ai_task_');
  const counts = aiQueueSummaryDataSchema.parse(queueCountsFromHeaders(headers, nowIso));
  return c.json({ ok: true, data: counts });
}

function listCompanionTasks(c: Context<StudentAiEnv>, deps: QueueDeps) {
  const { actor } = c.var;
  return c.json({ ok: true, data: { tasks: companionTasks(readTaskRecords(deps, actor) ?? []) } });
}

async function listFormalTasks(c: Context<StudentAiEnv>, deps: QueueDeps) {
  const { actor } = c.var;
  const rawLimit = c.req.query('limit');
  const query = aiTaskListQuerySchema.safeParse({
    attemptId: c.req.query('attemptId'),
    questionId: c.req.query('questionId'),
    status: c.req.query('status'),
    archived: c.req.query('archived'),
    limit: rawLimit === undefined ? undefined : Number(rawLimit),
    cursor: c.req.query('cursor'),
  });
  if (!query.success) {
    return c.json(
      { ok: false, error: 'VALIDATION_ERROR', message: query.error.issues[0]?.message ?? '任务查询参数无效。' },
      400,
    );
  }
  try {
    const nowIso = currentNowIso(deps);
    const records = readTaskRecords(deps, actor);
    if (records !== null) {
      const tasks = publicTasks(records, nowIso);
      const { page, nextCursor } = sliceAiTaskPage(tasks, query.data);
      const origins = await resolveStudentAiTaskOrigins(deps, actor, page);
      return c.json({ ok: true, data: aiTaskListDataSchema.parse({ tasks: page, nextCursor, origins }) });
    }
    return c.json({ ok: true, data: paginateStudentAiTasks([], query.data, {}) });
  } catch (error) {
    if (error instanceof Error && error.message === '分页游标无效。') {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: error.message }, 400);
    }
    throw error;
  }
}

function mountStudentAiQueueRoutes(deps: QueueDeps, requireStudent: MiddlewareHandler<StudentAiEnv>) {
  const { app } = deps;
  app.get('/api/student/ai/queue-summary', requireStudent, (c) => getQueueSummary(c, deps));
  app.get('/api/student/ai/companion-tasks', requireStudent, (c) => listCompanionTasks(c, deps));
  app.get('/api/student/ai/tasks', requireStudent, (c) => listFormalTasks(c, deps));
}

async function taskResponse(c: Context, getData: () => unknown, status: 200 | 201 = 200) {
  try {
    return c.json({ ok: true, data: await getData() }, status);
  } catch (error) {
    if (error instanceof FormalAiTaskError) {
      return c.json({ ok: false, error: error.code, message: error.message }, error.status);
    }
    throw error;
  }
}

async function taskWithBody<T>(
  c: Context,
  readJson: TaskDeps['readJsonBounded'],
  schema: z.ZodType<T>,
  invalidMessage: string,
  apply: (input: T) => unknown,
  status: 200 | 201 = 200,
) {
  const body = await readJson(c.req.raw);
  if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
  const input = schema.safeParse(body.data);
  if (!input.success) {
    return c.json(
      { ok: false, error: 'VALIDATION_ERROR', message: input.error.issues[0]?.message ?? invalidMessage },
      400,
    );
  }
  return taskResponse(c, () => apply(input.data), status);
}

async function uploadTaskMaterials(
  c: Context<StudentAiEnv, '/api/student/ai/tasks/:id/materials'>,
  formalAiTasks: TaskDeps['formalAiTasks'],
) {
  const id = z.uuid().safeParse(c.req.param('id'));
  if (!id.success) {
    return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '任务 ID 无效。' }, 400);
  }
  const body = await readAiMaterialJsonBounded(c.req.raw);
  if (!body.ok) {
    return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
  }
  const input = aiMaterialBatchUploadRequestSchema.safeParse(body.data);
  if (!input.success) {
    return c.json(
      { ok: false, error: 'VALIDATION_ERROR', message: input.error.issues[0]?.message ?? '材料上传参数无效。' },
      400,
    );
  }
  return taskResponse(c, async () =>
    aiMaterialUploadReceiptDataSchema.parse(
      await formalAiTasks.uploadMaterials(c.var.actor, id.data, input.data),
    ),
  );
}

function pngBytesResponse(pngBytes: Buffer, extraHeaders?: Record<string, string>): Response {
  return new Response(new Uint8Array(pngBytes), {
    status: 200,
    headers: {
      'Content-Type': 'image/png',
      'Content-Length': String(pngBytes.byteLength),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

async function getAuthorizedTaskMaterialFile(
  c: Context,
  deps: TaskDeps,
  studentActor: (c: Context) => ActorContext | null,
) {
  const { formalAiTasks } = deps;
  const cookieActor = studentActor(c);
  const shareTicket = c.req.query('ticket') ?? c.req.query('shareTicket');
  const authHeader = c.req.header('authorization');
  const hasBearerFormat = extractMcpBearerToken(authHeader) !== null;

  if (cookieActor !== null) {
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!formalAiTasks || !id.success) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '任务材料不存在。' }, 404);
    }
    const pngBytes = formalAiTasks.readTaskMaterialPng(cookieActor, id.data, c.req.param('file') ?? '');
    if (!pngBytes) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '任务材料不存在。' }, 404);
    }
    return pngBytesResponse(pngBytes);
  }

  if (typeof shareTicket === 'string' && shareTicket.trim().length > 0) {
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!formalAiTasks || !id.success) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '任务材料不存在。' }, 404);
    }
    try {
      const pngBytes = await formalAiTasks.readTaskMaterialPngForShareTicket(
        shareTicket.trim(),
        c.req.param('file') ?? '',
        id.data,
      );
      if (!pngBytes) {
        return c.json({ ok: false, error: 'NOT_FOUND', message: '任务材料不存在。' }, 404);
      }
      return pngBytesResponse(pngBytes, { 'Referrer-Policy': 'no-referrer' });
    } catch (error) {
      if (error instanceof FormalAiTaskError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  }

  if (hasBearerFormat) {
    const identity = resolveAnyMcpIdentity(deps.getDb(), authHeader);
    if (!identity) {
      c.header('WWW-Authenticate', 'Bearer realm="ownclass-mcp"');
      return c.json({ ok: false, error: 'UNAUTHORIZED', message: '无效或已失效的 MCP 凭证。' }, 401);
    }
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!formalAiTasks || !id.success) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '任务材料不存在。' }, 404);
    }
    try {
      const found = await formalAiTasks.readTaskMaterialForMcp(
        identity,
        id.data,
        c.req.param('file') ?? '',
      );
      if (!found) {
        return c.json({ ok: false, error: 'NOT_FOUND', message: '任务材料不存在。' }, 404);
      }
      return pngBytesResponse(found.bytes);
    } catch (error) {
      if (error instanceof FormalAiTaskError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  }

  return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
}

async function getPublicShareMaterialFile(
  c: Context,
  formalAiTasks: TaskDeps['formalAiTasks'] | undefined,
) {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  if (!formalAiTasks) {
    return c.json({ ok: false, error: 'CAPABILITY_UNAVAILABLE', message: '正式 AI 任务存储不可用。' }, 503);
  }
  try {
    const pngBytes = await formalAiTasks.readTaskMaterialPngForShareTicket(
      c.req.param('ticket') ?? '',
      c.req.param('file') ?? '',
    );
    if (!pngBytes) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '分享链接无效或已过期。' }, 404);
    }
    return pngBytesResponse(pngBytes, { 'Referrer-Policy': 'no-referrer' });
  } catch (error) {
    if (error instanceof FormalAiTaskError) {
      return c.json({ ok: false, error: error.code, message: error.message }, error.status);
    }
    throw error;
  }
}

async function createShare(c: Context<StudentAiEnv, '/api/student/ai/tasks/:id/share'>, deps: TaskDeps) {
  const { actor } = c.var;
  const { readJsonBounded: readJson, getDb, formalAiTasks } = deps;
  const body = await readJson(c.req.raw);
  if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
  const input = aiTaskShareRequestSchema.safeParse(body.data);
  if (!input.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '链接有效期无效。' }, 400);
  const connection = listDecryptedStudentAiConnections(getDb(), actor.namespaceId, actor.principalId).find(
    (conn) => conn.channel === 'link',
  );
  if (!connection) return c.json({ ok: false, error: 'AI_CONNECTION_REQUIRED', message: '请先配置链接通道。' }, 409);
  return taskResponse(c, async () => {
    const trustedPeer = isTrustedProxyPeer(extractSocketRemoteAddress(c));
    const origin = resolveEffectivePublicOrigin(c.req.raw, trustedPeer);
    const data = await formalAiTasks.createShareTicket(
      actor,
      c.req.param('id'),
      origin,
      input.data.validHours ?? connection.defaultValidHours,
    );
    c.header('Cache-Control', 'no-store');
    return data;
  });
}

async function getStatus(c: Context<StudentAiEnv>, { getDb, formalAiTasks }: TaskDeps) {
  const input = aiStatusQuerySchema.safeParse(c.req.query());
  if (!input.success) {
    return c.json(
      { ok: false, error: 'VALIDATION_ERROR', message: input.error.issues[0]?.message ?? 'AI 状态查询参数无效。' },
      400,
    );
  }
  const { actor } = c.var;
  const connections = listDecryptedStudentAiConnections(getDb(), actor.namespaceId, actor.principalId);
  return taskResponse(c, () =>
    formalAiTasks.getStatus(actor, input.data.attemptId, input.data.questionId, connections),
  );
}

export function mountStudentAiTaskRoutes(deps: TaskDeps, studentActor: (c: Context) => ActorContext | null) {
  const { app, formalAiTasks, readJsonBounded: readJson } = deps;
  ensureStudentAiSchema(deps.getDb());
  const requireStudent = createMiddleware<StudentAiEnv>(async (c, next) => {
    const actor = studentActor(c);
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    c.set('actor', actor);
    await next();
  });
  const requireFormalTasks = createMiddleware<StudentAiEnv>(async (c, next) => {
    if (!formalAiTasks) {
      return c.json({ ok: false, error: 'CAPABILITY_UNAVAILABLE', message: '正式 AI 任务存储不可用。' }, 503);
    }
    await next();
  });

  app.get('/api/student/ai/status', requireStudent, requireFormalTasks, (c) => getStatus(c, deps));
  mountStudentAiQueueRoutes(deps, requireStudent);
  app.post('/api/student/ai/tasks', requireStudent, requireFormalTasks, (c) =>
    taskWithBody(
      c,
      readJson,
      aiTaskCreateRequestSchema,
      '任务参数无效。',
      async (input) => {
        const created = await formalAiTasks.createTask(c.var.actor, input);
        if (
          input.purpose === 'rubric_opinion' &&
          deps.handle &&
          deps.authorizeLearningRead &&
          created.status !== 'replied' &&
          created.status !== 'failed' &&
          created.status !== 'cancelled'
        ) {
          const runs = await readStudentLearning(
            deps.handle,
            deps.getDb(),
            c.var.actor,
            deps.authorizeLearningRead,
            new Set([input.attemptId]),
          );
          const run = runs.find(
            (candidate) =>
              candidate.record.attemptId === input.attemptId ||
              candidate.record.runId === input.attemptId,
          );
          if (run) {
            setPendingRubricAgentTask(
              deps.getDb(),
              {
                namespaceId: c.var.actor.namespaceId,
                runId: run.record.runId,
                nodeId: created.questionId,
              },
              created.id,
              currentNowIso(deps),
            );
          }
        }
        return created;
      },
      201,
    ),
  );
  app.post('/api/student/ai/tasks/:id/materials', requireStudent, requireFormalTasks, (c) =>
    uploadTaskMaterials(c, formalAiTasks),
  );
  app.get('/api/student/ai/tasks/:id/materials/:file', (c) =>
    getAuthorizedTaskMaterialFile(c, deps, studentActor),
  );
  app.get('/api/student/ai/tasks/:id', requireStudent, requireFormalTasks, (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '任务 ID 无效。' }, 400);
    return taskResponse(c, () => formalAiTasks.getTaskDetail(c.var.actor, id.data));
  });
  app.post('/api/student/ai/tasks/:id/update-pending', requireStudent, requireFormalTasks, (c) =>
    taskWithBody(c, readJson, aiTaskUpdatePendingRequestSchema, '待处理任务参数无效。', (input) =>
      formalAiTasks.updatePendingTask(c.var.actor, c.req.param('id'), input),
    ),
  );
  app.post('/api/student/ai/tasks/:id/followup', requireStudent, requireFormalTasks, (c) =>
    taskWithBody(c, readJson, aiTaskFollowupRequestSchema, '追问参数无效。', (input) =>
      formalAiTasks.followupTask(c.var.actor, c.req.param('id'), input),
    ),
  );
  app.post('/api/student/ai/tasks/:id/opened', requireStudent, requireFormalTasks, (c) =>
    taskResponse(c, () => formalAiTasks.markReplyOpened(c.var.actor, c.req.param('id'))),
  );

  app.post('/api/student/ai/tasks/:id/share', requireStudent, (c) => createShare(c, deps));
  app.delete('/api/student/ai/tasks/:id/share', requireStudent, (c) =>
    taskResponse(c, () => formalAiTasks.revokeShareTickets(c.var.actor, c.req.param('id'))),
  );
  app.get('/api/student/ai/tasks/:id/share/status', requireStudent, (c) =>
    taskResponse(c, () => formalAiTasks.getShareStatus(c.var.actor, c.req.param('id'))),
  );
  app.get('/api/public/ai/share/:ticket/materials/:file', (c) =>
    getPublicShareMaterialFile(c, formalAiTasks),
  );
  app.get('/api/public/ai/share/:ticket', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return taskResponse(c, () => formalAiTasks.openShareTicket(c.req.param('ticket')));
  });

  app.post('/api/student/ai/tasks/:id/:action', requireStudent, requireFormalTasks, (c) => {
    const action = queueActionSchema.safeParse(c.req.param('action'));
    if (!action.success) return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 任务操作不存在。' }, 404);
    return taskResponse(c, async () => {
      const updated = await formalAiTasks.applyQueueAction(c.var.actor, c.req.param('id'), action.data);
      if (action.data === 'cancel' || updated.status === 'cancelled') {
        clearPendingRubricAgentTaskByTaskId(
          deps.getDb(),
          c.var.actor.namespaceId,
          updated.id,
          currentNowIso(deps),
        );
      }
      return updated;
    });
  });
}
