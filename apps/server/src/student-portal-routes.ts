import { mountLectureEventRoutes } from './lecture-event-routes.js';
import { saveQuestionCorrection, setQuestionFlag } from './host-question-learning.js';
import { formatSubmittedInk, readSubmittedEvidence } from './host-submitted-evidence.js';
import type { SqliteAuthorityStore } from '@ownclass/authority-store';
import type { ActorOpaqueId } from '@learning-kernel/core';
import type { SqliteCognitiveStore } from '@ownclass/cognitive-core';
/**
 * Stage C: Full Student Portal Business Routes (`/api/student/*`) on Hono v3 + SQLite + Kernel v2.8
 *
 * Powers every original page inside `StudentLayout` with zero 404s:
 * - Home, Assignments (`/s/assignments`), Courses (`/s/courses`), Lectures (`/s/lectures`)
 * - Wrong Questions (`/s/wrong`), Records (`/s/records`), Memos (`/s/memos`)
 * - Ink Profiles, AI Status / Queue Summary / Tasks / Connections, and Telemetry Event Delivery
 */
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { ActorContext, Clock, NamespaceId, OperationId, PrincipalId, SpecId, SpecVersion } from '@learning-kernel/core';
import { STUDENT_SESSION_COOKIE, type RestartableOwnClassKernel } from '@ownclass/plugins';
import { ensureStageCSchema, getKvPref, setKvPref } from './teacher-portal-routes.js';
import {
  AI_TASK_QUEUE_BUCKETS,
  aiTaskShareRequestSchema,
  aiQueueSummaryDataSchema,
  aiStatusQuerySchema,
  aiTaskCreateRequestSchema,
  aiTaskFollowupRequestSchema,
  aiTaskListDataSchema,
  aiTaskListQuerySchema,
  aiTaskPublicSchema,
  aiTaskUpdatePendingRequestSchema,
  inkProfileUpdateSchema,
  learningContextRequestSchema,
  learningContextSchema,
  inkProfileWriteSchema,
  studentAssignmentListDataSchema,
  studentAttemptContextSchema,
  studentLectureDetailQuerySchema,
  type AiTaskListData,
  type AiTaskListQuery,
  type AiTaskPublic,
  type AssignmentStatus,
} from '@tutor/contract';
import {
  runIdToUuid,
  buildDeviceList,
  mergeStoredDevices,
  renameStoredDevice,
  revokeStoredDeviceSessions,
} from './contract-dto-builders.js';
import {
  buildAiPromptSettings,
  buildStudentQuickButtons,
  saveAiPromptSettings,
  saveStudentQuickButtons,
  updateInkProfile,
  writeInkProfileSnapshot,
} from './host-account-preferences.js';
import { ensureAdvancedSchema, listDecryptedStudentAiConnections } from './advanced-portal-routes.js';
import { readStudentLearning, selectLearningQuestion, studentRecordRows, studentWrongQuestions, studentNotebookQuestion, studentQuestionReviewFacts, type AuthorizeLearningRead } from './student-learning-reads.js';
import {
  MEMO_OUTBOX_ACCOUNT_CHANGED,
  MEMO_OUTBOX_ACCOUNT_HEADER,
  memoCreateTextSchema,
  memoListDataSchema,
  memoListQuerySchema,
  memoSchema,
  memoShareInputSchema,
  memoShareStateSchema,
  memoTagsSchema,
  studentRecordsQuerySchema,
  lessonRestartRequestSchema,
  studentQuestionReviewFactsSchema,
  studentQuestionReviewFactWriteSchema,
  wrongQuestionsQuerySchema,
  type Memo,
  type MemoCreateText,
  type MemoListData,
  type MemoListQuery,
} from '@tutor/contract';
import type { SqliteSessionStore } from './sqlite-session-store.js';
import { CourseLearningError, CourseLearningService } from './course-learning-service.js';
import {
  FormalAiTaskError,
  FormalAiTaskService,
  type FormalAiQueueAction,
} from './formal-ai-task-service.js';
import {
  readHostMemoMetadata,
  tombstoneDeletedHostMemo,
  type HostMemoDurabilityStore,
  type HostMemoMetadata,
} from './host-memo-store.js';
import { readHostMemoPresentation } from './memo-media-service.js';
import { HostMemoError, type HostMemoService } from './host-memo-service.js';

function readCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function toUuidLike(id: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return id;
  const h = sha256Hex(id);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const hostMemoRowSchema = z
  .object({
    memo_id: z.string().min(1),
    content: z.string(),
    tags_json: z.string(),
    created_at: z.string().min(1),
    memo_seq: z.number().int().positive(),
    origin_erasure_seq: z.number().int().nonnegative(),
    recorded_at_utc: z.string().min(1),
  })
  .strict();
type HostMemoRow = z.infer<typeof hostMemoRowSchema>;

const memoListCursorSchema = z
  .object({
    recordedAt: z.iso.datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value))),
    seq: z.number().int().positive(),
    id: z.uuid(),
  })
  .strict();
type MemoListCursor = z.infer<typeof memoListCursorSchema>;
const memoTextPatchSchema = z.object({ text: z.string().trim().min(1).max(5000) }).strict();
const legacyMemoCreateTextSchema = z
  .object({
    content: z.string().trim().min(1).max(5000),
    tags: memoTagsSchema.optional(),
  })
  .strict();
const memoTeacherRowSchema = z.object({ account_id: z.string().min(1) }).strict();
const memoShareRowSchema = z.object({ teacher_id: z.string().min(1) }).strict();

function formatMemoRow(row: HostMemoRow, metadata: HostMemoMetadata): Memo {
  return memoSchema.parse({
    id: toUuidLike(row.memo_id),
    seq: row.memo_seq,
    parentMemoSeq: metadata.parentMemoSeq,
    context: metadata.context,
    deviceId: metadata.deviceId,
    ...readHostMemoPresentation(row.tags_json, row.content),
    anchor: metadata.anchor,
    sourceUnavailable: metadata.sourceUnavailable,
    tags: metadata.tags,
    source: metadata.source,
    device: metadata.device,
    createdAt: row.created_at,
    recordedAt: row.recorded_at_utc,
  });
}

interface OwnedTextMemo {
  readonly row: HostMemoRow;
  readonly metadata: HostMemoMetadata;
  readonly memo: Memo;
}

function readOwnedTextMemos(
  db: Database.Database,
  namespaceId: string,
  principalId: string,
): readonly OwnedTextMemo[] {
  const rows = z.array(hostMemoRowSchema).parse(
    db
      .prepare(
        `SELECT memo_id, content, tags_json, created_at, memo_seq,
                origin_erasure_seq, recorded_at_utc
         FROM host_memos
         WHERE namespace_id = ? AND owner_principal_id = ?
         ORDER BY created_at ASC, memo_id ASC`,
      )
      .all(namespaceId, principalId),
  );
  return rows.map((row) => {
    const metadata = readHostMemoMetadata(row.tags_json, row.created_at);
    return { row, metadata, memo: formatMemoRow(row, metadata) };
  });
}

function findOwnedTextMemo(
  db: Database.Database,
  namespaceId: string,
  principalId: string,
  publicId: string,
): OwnedTextMemo | null {
  return (
    readOwnedTextMemos(db, namespaceId, principalId).find(
      (entry) => entry.memo.id === publicId,
    ) ?? null
  );
}

function compareMemoOrder(
  left: Pick<Memo, 'recordedAt' | 'seq' | 'id'>,
  right: MemoListCursor,
): number {
  return (
    Date.parse(right.recordedAt) - Date.parse(left.recordedAt) ||
    (right.seq ?? 0) - (left.seq ?? 0) ||
    right.id.localeCompare(left.id)
  );
}

function encodeMemoListCursor(memo: Memo): string {
  return Buffer.from(
    JSON.stringify({ recordedAt: memo.recordedAt, seq: memo.seq, id: memo.id }),
    'utf8',
  ).toString('base64url');
}

function decodeMemoListCursor(cursor: string): MemoListCursor {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new Error('随笔分页游标无效。');
  }
  const parsed = memoListCursorSchema.safeParse(decoded);
  if (!parsed.success) throw new Error('随笔分页游标无效。');
  return parsed.data;
}

function memoMatchesListQuery(memo: Memo, query: MemoListQuery): boolean {
  const content = memo.context?.content;
  const session = memo.context?.session;
  return (
    (query.seq === undefined || memo.seq === query.seq) &&
    (query.seqFrom === undefined || (memo.seq ?? 0) >= query.seqFrom) &&
    (query.seqTo === undefined || (memo.seq ?? 0) <= query.seqTo) &&
    (query.kind === undefined || memo.kind === query.kind) &&
    (query.tag === undefined || memo.tags.includes(query.tag)) &&
    (query.parentMemoSeq === undefined || memo.parentMemoSeq === query.parentMemoSeq) &&
    (query.courseId === undefined || content?.courseId === query.courseId) &&
    (query.unitId === undefined || content?.unitId === query.unitId) &&
    (query.questionId === undefined ||
      (memo.anchor.kind === 'question'
        ? memo.anchor.questionId === query.questionId
        : content?.questionId === query.questionId)) &&
    (query.attemptId === undefined ||
      (memo.anchor.kind === 'question'
        ? memo.anchor.attemptId === query.attemptId
        : session?.attemptId === query.attemptId)) &&
    (query.lectureId === undefined ||
      (memo.anchor.kind === 'lecture'
        ? memo.anchor.lectureId === query.lectureId
        : content?.lectureId === query.lectureId)) &&
    (query.since === undefined ||
      Date.parse(memo.recordedAt) >= Date.parse(query.since))
  );
}

function paginateOwnedMemos(memos: readonly Memo[], query: MemoListQuery): MemoListData {
  const ordered = memos.filter((memo) => memoMatchesListQuery(memo, query))
    .sort((left, right) =>
      compareMemoOrder(left, {
        recordedAt: right.recordedAt,
        seq: right.seq ?? 1,
        id: right.id,
      }),
    );
  const cursor = query.cursor === undefined ? null : decodeMemoListCursor(query.cursor);
  const remaining =
    cursor === null
      ? ordered
      : ordered.filter((memo) => compareMemoOrder(memo, cursor) > 0);
  const limit = query.limit ?? 30;
  const page = remaining.slice(0, limit);
  const lastMemo = page[page.length - 1];
  return memoListDataSchema.parse({
    memos: page,
    nextCursor:
      remaining.length > limit && lastMemo !== undefined
        ? encodeMemoListCursor(lastMemo)
        : null,
  });
}

function availableMemoTeacherId(
  db: Database.Database,
  namespaceId: string,
): string | null {
  const teachers = z.array(memoTeacherRowSchema).parse(
    db
      .prepare(
        `SELECT account_id
         FROM host_accounts
         WHERE namespace_id = ? AND role = 'teacher'
         ORDER BY created_at ASC, account_id ASC`,
      )
      .all(namespaceId),
  );
  return (
    teachers.find(
      (teacher) =>
        getKvPref<string>(
          db,
          namespaceId,
          teacher.account_id,
          'account_kind',
          'class',
        ) !== 'personal',
    )?.account_id ?? null
  );
}

function memoShareState(
  db: Database.Database,
  namespaceId: string,
  principalId: string,
  memo: OwnedTextMemo,
) {
  const availableTeacherId = availableMemoTeacherId(db, namespaceId);
  const row = memoShareRowSchema.optional().parse(
    db
      .prepare(
        `SELECT teacher_id
         FROM host_memo_shares
         WHERE namespace_id = ? AND owner_principal_id = ? AND memo_id = ?`,
      )
      .get(namespaceId, principalId, memo.row.memo_id),
  );
  return memoShareStateSchema.parse({
    teacherId:
      row !== undefined && row.teacher_id === availableTeacherId
        ? row.teacher_id
        : null,
    availableTeacherId,
  });
}


const courseAttemptRequestSchema = z.object({}).strict();
const formalAiQueueActionSchema = z.enum([
  'cancel',
  'resume',
  'retry',
  'archive',
]);
const courseAttemptRunRequestSchema = z.object({
  runId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
}).strict();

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

const companionAiTaskSqlRowSchema = z.object({
  id: z.string().min(1),
  prompt: z.string(),
  status: z.enum(['queued', 'running', 'completed', 'failed']),
  resultText: z.string(),
  openedAt: z.string().nullable(),
  createdAt: z.string().min(1),
}).strict();

const aiTaskListCursorPayloadSchema = z
  .object({
    createdAt: z.string().min(1),
    id: z.uuid(),
  })
  .strict();
type AiTaskListCursorPayload = z.infer<typeof aiTaskListCursorPayloadSchema>;

function compareAiTaskOrder(
  left: Pick<AiTaskPublic, 'createdAt' | 'id'>,
  right: Pick<AiTaskPublic, 'createdAt' | 'id'>
): number {
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
}

function encodeAiTaskListCursor(task: Pick<AiTaskPublic, 'createdAt' | 'id'>): string {
  return Buffer.from(
    JSON.stringify({ createdAt: task.createdAt, id: task.id }),
    'utf8'
  ).toString('base64url');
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

export function paginateStudentAiTasks(
  tasks: readonly AiTaskPublic[],
  query: AiTaskListQuery
): AiTaskListData {
  const filtered = tasks
    .filter((task) => query.attemptId === undefined || task.attemptId === query.attemptId)
    .filter((task) => query.questionId === undefined || task.questionId === query.questionId)
    .filter((task) => query.status === undefined || task.status === query.status)
    .filter((task) => {
      if (query.archived === 'exclude') return task.archivedAt === null;
      if (query.archived === 'only') return task.archivedAt !== null;
      return true;
    })
    .sort(compareAiTaskOrder);
  const cursor = query.cursor === undefined ? null : decodeAiTaskListCursor(query.cursor);
  const remaining = cursor === null
    ? filtered
    : filtered.filter((task) => compareAiTaskOrder(task, cursor) > 0);
  const page = remaining.slice(0, query.limit);
  const nextCursor = remaining.length > query.limit && page.length > 0
    ? encodeAiTaskListCursor(page[page.length - 1]!)
    : null;
  return aiTaskListDataSchema.parse({ tasks: page, nextCursor });
}

export interface MountStudentPortalDeps {
  readonly authorizeLearningRead: AuthorizeLearningRead;
  readonly app: Hono;
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly readJsonBounded: (
    req: Request
  ) => Promise<{ readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }>;
  readonly cognitiveStore?: SqliteCognitiveStore;
  readonly authorityStore?: SqliteAuthorityStore;
  readonly memoDurability: HostMemoDurabilityStore;
  readonly memos: HostMemoService;
  readonly pruneMemoMedia: () => void;
  readonly resolveActorOpaqueId?: (actor: ActorContext) => ActorOpaqueId;
  readonly formalAiTasks: FormalAiTaskService;
}

export function mountStudentPortalRoutes(deps: MountStudentPortalDeps): CourseLearningService {
  const {
    app,
    getDb,
    handle,
    sessionStore,
    clock,
    readJsonBounded,
    cognitiveStore,
    authorityStore,
    memoDurability,
    resolveActorOpaqueId,
    authorizeLearningRead,
  } = deps;
  const courseLearning = new CourseLearningService(
    getDb,
    handle,
    clock,
    authorityStore
      ? (run) => authorityStore.recordRunOriginErasureSeq({
        ...run,
        nowMs: Date.parse(clock.nowIso()),
      })
      : undefined,
  );
  const { formalAiTasks } = deps;
  const listCognitiveAiTasks = (actor: ActorContext, limit?: number) => {
    if (!cognitiveStore) return null;
    const opq = resolveActorOpaqueId ? resolveActorOpaqueId(actor) : (actor.principalId as unknown as ActorOpaqueId);
    const recs = cognitiveStore.listChatTranscriptRecords(actor.namespaceId, opq, 'ai_task_');
    const out = recs.flatMap((rec) => {
      const parsed = companionAiTaskRecordSchema.safeParse(rec.content);
      if (!parsed.success) return [];
      const task = parsed.data;
      return [{
        id: task.id ?? rec.transcriptId.slice('ai_task_'.length),
        prompt: task.prompt ?? '',
        status: task.status ?? 'queued',
        resultText: task.resultText ?? '',
        openedAt: task.openedAt ?? null,
        createdAt: task.createdAt ?? rec.createdAt,
      }];
    });
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return limit !== undefined ? out.slice(0, limit) : out;
  };
  const listCognitiveAiTaskPublic = (actor: ActorContext): AiTaskPublic[] | null => {
    if (!cognitiveStore) return null;
    const opq = resolveActorOpaqueId
      ? resolveActorOpaqueId(actor)
      : (actor.principalId as unknown as ActorOpaqueId);
    const records = cognitiveStore.listChatTranscriptRecords(
      actor.namespaceId,
      opq,
      'ai_task_'
    );
    const tasks: AiTaskPublic[] = [];
    for (const record of records) {
      const direct = aiTaskPublicSchema.safeParse(record.content);
      if (direct.success) {
        tasks.push(direct.data);
        continue;
      }
      const envelope = z.object({ task: aiTaskPublicSchema }).safeParse(record.content);
      if (envelope.success) tasks.push(envelope.data.task);
    }
    return tasks;
  };
  const summarizeCognitiveAiTasks = (actor: ActorContext) => {
    if (!cognitiveStore) return null;
    const opq = resolveActorOpaqueId
      ? resolveActorOpaqueId(actor)
      : (actor.principalId as unknown as ActorOpaqueId);
    const records = cognitiveStore.listChatTranscriptRecords(
      actor.namespaceId,
      opq,
      'ai_task_'
    );
    let pendingCount = 0;
    let processingCount = 0;
    let unreadReplyCount = 0;
    for (const record of records) {
      const direct = aiTaskPublicSchema.safeParse(record.content);
      const envelope = direct.success
        ? null
        : z.object({ task: aiTaskPublicSchema }).safeParse(record.content);
      const formal = direct.success
        ? direct.data
        : envelope?.success === true
          ? envelope.data.task
          : null;
      if (formal !== null) {
        if (AI_TASK_QUEUE_BUCKETS.pending.includes(formal.status)) pendingCount += 1;
        if (AI_TASK_QUEUE_BUCKETS.processing.includes(formal.status)) processingCount += 1;
        if (formal.status === 'replied' && formal.replyDeliveredAt === null) {
          unreadReplyCount += 1;
        }
        continue;
      }
      const companion = companionAiTaskSummaryRecordSchema.safeParse(record.content);
      if (!companion.success) continue;
      if (companion.data.status === 'queued') pendingCount += 1;
      if (companion.data.status === 'running') processingCount += 1;
      if (companion.data.status === 'completed' && companion.data.openedAt == null) {
        unreadReplyCount += 1;
      }
    }
    return { pendingCount, processingCount, unreadReplyCount };
  };

  const requireStudent = (c: { req: { header: (name: string) => string | undefined } }): {
    readonly ok: true;
    readonly actor: ActorContext;
    readonly namespaceId: NamespaceId;
    readonly principalId: PrincipalId;
    readonly token: string;
  } | { readonly ok: false } => {
    const token = readCookieValue(c.req.header('cookie'), STUDENT_SESSION_COOKIE);
    if (!token) return { ok: false };
    const sess = sessionStore.findByToken(token, clock.nowIso());
    if (!sess || sess.subjectType !== 'student') return { ok: false };
    const namespaceId = sess.namespaceId as NamespaceId;
    const principalId = sess.subjectId as PrincipalId;
    return {
      ok: true,
      namespaceId,
      principalId,
      token,
      actor: {
        namespaceId,
        principalId,
        principalKind: 'human',
        learnerId: principalId,
        auditPurpose: 'instruction',
        hostMeta: { role: 'student' },
      },
    };
  };

  // ---- Courses & Lectures ----
  app.get('/api/student/courses', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    ensureStageCSchema(getDb());
    try {
      return c.json({ ok: true, data: await courseLearning.listCourses(auth.actor) });
    } catch (error) {
      if (error instanceof CourseLearningError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

  app.get('/api/student/courses/:id', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    ensureStageCSchema(getDb());
    try {
      return c.json({ ok: true, data: await courseLearning.courseDetail(auth.actor, c.req.param('id')) });
    } catch (error) {
      if (error instanceof CourseLearningError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

  app.post('/api/student/courses/:courseId/units/:unitId/attempt', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    ensureStageCSchema(getDb());
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = courseAttemptRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '课程练习启动参数无效。' }, 400);
    }
    try {
      return c.json({
        ok: true,
        data: await courseLearning.openUnit(
          auth.actor,
          c.req.param('courseId'),
          c.req.param('unitId'),
        ),
      });
    } catch (error) {
      if (error instanceof CourseLearningError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

  app.post('/api/student/courses/:courseId/units/:unitId/submit', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    ensureStageCSchema(getDb());
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = courseAttemptRunRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '课程练习交卷参数无效。' }, 400);
    }
    try {
      return c.json({
        ok: true,
        data: await courseLearning.submitUnit(
          auth.actor,
          c.req.param('courseId'),
          c.req.param('unitId'),
          parsed.data.runId,
        ),
      });
    } catch (error) {
      if (error instanceof CourseLearningError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

  app.post('/api/student/courses/:courseId/units/:unitId/redo', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    ensureStageCSchema(getDb());
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = courseAttemptRunRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '课程练习重做参数无效。' }, 400);
    }
    try {
      return c.json({
        ok: true,
        data: await courseLearning.redoUnit(
          auth.actor,
          c.req.param('courseId'),
          c.req.param('unitId'),
          parsed.data.runId,
        ),
      });
    } catch (error) {
      if (error instanceof CourseLearningError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

  app.get('/api/student/lectures', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    ensureStageCSchema(getDb());
    try {
      return c.json({ ok: true, data: courseLearning.listLectures(auth.actor) });
    } catch (error) {
      if (error instanceof CourseLearningError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

  app.get('/api/student/lectures/:id', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    ensureStageCSchema(getDb());
    const query = studentLectureDetailQuerySchema.safeParse({ courseId: c.req.query('courseId') });
    if (!query.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: query.error.issues[0]?.message ?? '课程参数无效。' }, 400);
    }
    try {
      return c.json({ ok: true, data: courseLearning.lectureDetail(auth.actor, c.req.param('id'), query.data.courseId) });
    } catch (error) {
      if (error instanceof CourseLearningError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

  app.get('/api/student/lectures/:id/lesson/landing', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    ensureStageCSchema(getDb());
    const query = studentLectureDetailQuerySchema.safeParse({ courseId: c.req.query('courseId') });
    if (!query.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: query.error.issues[0]?.message ?? '课程参数无效。' }, 400);
    }
    try {
      return c.json({ ok: true, data: await courseLearning.lessonLanding(auth.actor, c.req.param('id'), query.data.courseId) });
    } catch (error) {
      if (error instanceof CourseLearningError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

  app.post('/api/student/lectures/:id/lesson/attempt', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    ensureStageCSchema(getDb());
    const query = studentLectureDetailQuerySchema.safeParse({ courseId: c.req.query('courseId') });
    if (!query.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: query.error.issues[0]?.message ?? '课程参数无效。' }, 400);
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = courseAttemptRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '讲练启动参数无效。' }, 400);
    }
    try {
      return c.json({ ok: true, data: await courseLearning.openLesson(auth.actor, c.req.param('id'), query.data.courseId) });
    } catch (error) {
      if (error instanceof CourseLearningError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

  app.post('/api/student/lectures/:id/lesson/submit', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    ensureStageCSchema(getDb());
    const query = studentLectureDetailQuerySchema.safeParse({ courseId: c.req.query('courseId') });
    if (!query.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: query.error.issues[0]?.message ?? '课程参数无效。' }, 400);
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = courseAttemptRunRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '讲练交卷参数无效。' }, 400);
    }
    try {
      return c.json({
        ok: true,
        data: await courseLearning.submitLesson(
          auth.actor,
          c.req.param('id'),
          query.data.courseId,
          parsed.data.runId,
        ),
      });
    } catch (error) {
      if (error instanceof CourseLearningError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

  app.post('/api/student/lectures/:id/lesson/redo', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    ensureStageCSchema(getDb());
    const query = studentLectureDetailQuerySchema.safeParse({ courseId: c.req.query('courseId') });
    if (!query.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: query.error.issues[0]?.message ?? '课程参数无效。' }, 400);
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = z.union([lessonRestartRequestSchema, courseAttemptRunRequestSchema]).safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '讲练重做参数无效。' }, 400);
    }
    try {
      return c.json({
        ok: true,
        data: await courseLearning.redoLesson(
          auth.actor,
          c.req.param('id'),
          query.data.courseId,
          parsed.data,
        ),
      });
    } catch (error) {
      if (error instanceof CourseLearningError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

  // ---- Wrong Questions, Records & Notebook (Real Kernel Projections, Strictly Learner-Isolated) ----
  app.get('/api/student/wrong-questions', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const query = wrongQuestionsQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: query.error.message }, 400);
    const runs = await readStudentLearning(handle, getDb(), auth.actor, deps.authorizeLearningRead);
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: studentWrongQuestions(runs, query.data) });
  });

  app.get('/api/student/records', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const query = studentRecordsQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: query.error.message }, 400);
    const runs = await readStudentLearning(handle, getDb(), auth.actor, deps.authorizeLearningRead);
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: studentRecordRows(runs, query.data) });
  });

  app.get('/api/student/attempts/:id/context', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const reference = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/).safeParse(c.req.param('id'));
    if (!reference.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '作答标识无效。' }, 400);
    const runs = await readStudentLearning(handle, getDb(), auth.actor, deps.authorizeLearningRead);
    const found = runs.find(run => run.record.attemptId === reference.data || run.record.runId === reference.data);
    c.header('Cache-Control', 'private, no-store');
    if (!found) return c.json({ ok: false, error: 'NOT_FOUND', message: '作答不存在或无权访问。' }, 404);
    const db = getDb();
    const questionFacts = [];
    for (const node of found.nodes) {
      if (!node.question || !node.revision) continue;
      const scope = { namespaceId: auth.namespaceId, runId: found.record.runId, nodeId: node.nodeId };
      const evidence = await readSubmittedEvidence(handle, db, scope, node.latest);
      questionFacts.push({ nodeId: node.nodeId, questionId: node.question.id, questionRevisionId: node.revision, ...node.learning,
        ink: formatSubmittedInk(evidence, scope, runIdToUuid), inkState: evidence.inkState, scratchEvidence: evidence.scratchEvidence });
    }
    return c.json({ ok: true, data: studentAttemptContextSchema.parse({ ...found.record, time: found.time, questionFacts }) });
  });

  app.get('/api/student/attempts/:id/review-facts', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const db = getDb();
    const [run] = await readStudentLearning(handle, db, auth.actor, authorizeLearningRead, new Set([c.req.param('id')]));
    if (!run) return c.json({ ok: false, error: 'NOT_FOUND', message: '作答不存在或无权访问。' }, 404);
    c.header('Cache-Control', 'private, no-store');
    const questions = studentQuestionReviewFacts(db, auth.namespaceId, run);
    return c.json({ ok: true, data: studentQuestionReviewFactsSchema.parse({ questions }) });
  });

  app.put('/api/student/attempts/:id/review-facts/:nodeId', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const input = studentQuestionReviewFactWriteSchema.safeParse(body.data);
    if (!input.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '题目复盘参数无效。' }, 400);
    const db = getDb();
    const [run] = await readStudentLearning(handle, db, auth.actor, authorizeLearningRead, new Set([c.req.param('id')]));
    const nodeId = c.req.param('nodeId');
    const question = run && studentQuestionReviewFacts(db, auth.namespaceId, run).find(item => item.nodeId === nodeId);
    if (!run || !question) return c.json({ ok: false, error: 'NOT_FOUND', message: '题目不存在或无权访问。' }, 404);
    const scope = { namespaceId: auth.namespaceId, runId: run.record.runId, nodeId };
    if (input.data.kind === 'flag') {
      if (!question.canFlag) return c.json({ ok: false, error: 'DRAFT_LOCKED', message: '此轮已不可修改标记。' }, 409);
      setQuestionFlag(db, scope, input.data.flag);
    } else {
      if (!question.canCorrect) return c.json({ ok: false, error: 'CORRECTION_UNAVAILABLE', message: '作答公布后可以记录订正。' }, 409);
      if (!saveQuestionCorrection(db, scope, input.data.text, input.data.expectedRevision, clock.nowIso())) {
        return c.json({ ok: false, error: 'REVISION_CONFLICT', message: '笔记已在另一处更新，请刷新后再保存。' }, 409);
      }
    }
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: null });
  });

  app.get('/api/student/notebook/questions/:questionId', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const runs = await readStudentLearning(handle, getDb(), auth.actor, deps.authorizeLearningRead);
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: studentNotebookQuestion(runs, c.req.param('questionId')) });
  });

  // ---- Text memos (formal @tutor/contract DTOs; owner-isolated) ----
  app.get('/api/student/memos', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    const query = memoListQuerySchema.safeParse(c.req.query());
    if (!query.success) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: query.error.message },
        400,
      );
    }
    const db = getDb();
    ensureStageCSchema(db);
    const owned = readOwnedTextMemos(db, auth.namespaceId, auth.principalId).map(entry => entry.memo);
    const visible = await deps.memos.projectOwnedMemos(auth.actor, owned);
    c.header('Cache-Control', 'private, no-store');
    try {
      return c.json({ ok: true, data: paginateOwnedMemos(visible, query.data) });
    } catch (error) {
      return c.json(
        {
          ok: false,
          error: 'VALIDATION_ERROR',
          message:
            error instanceof Error ? error.message : '随笔分页参数无效。',
        },
        400,
      );
    }
  });

  app.post('/api/student/memos', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    const declaredAccount = c.req.header(MEMO_OUTBOX_ACCOUNT_HEADER);
    if (
      declaredAccount !== undefined &&
      declaredAccount !== auth.principalId &&
      declaredAccount !== toUuidLike(auth.principalId)
    ) {
      return c.json(
        {
          ok: false,
          error: MEMO_OUTBOX_ACCOUNT_CHANGED,
          message: '随笔补传账号与当前登录账号不一致。',
        },
        409,
      );
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: body.message },
        body.status,
      );
    }
    const formal = memoCreateTextSchema.safeParse(body.data);
    let input: MemoCreateText;
    if (formal.success) {
      input = formal.data;
    } else {
      const legacy = legacyMemoCreateTextSchema.safeParse(body.data);
      if (!legacy.success) {
        return c.json(
          {
            ok: false,
            error: 'VALIDATION_ERROR',
            message: formal.error.issues[0]?.message ?? '随笔参数无效。',
          },
          400,
        );
      }
      input = memoCreateTextSchema.parse({
        clientId: crypto.randomUUID(),
        text: legacy.data.content,
        tags: legacy.data.tags,
      });
    }
    try {
      const outcome = deps.memos.createText(auth.actor, input);
      const memo = await deps.memos.projectOwnedMemo(auth.actor, outcome.memo);
      return c.json({ ok: true, data: memo }, outcome.created ? 201 : 200);
    } catch (error) {
      if (error instanceof HostMemoError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

  // Legacy route kept bounded for older clients; the current UI only creates and deletes originals.
  app.patch('/api/student/memos/:id', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: body.message },
        body.status,
      );
    }
    const parsed = memoTextPatchSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: parsed.error.message },
        400,
      );
    }
    const db = getDb();
    ensureStageCSchema(db);
    const existing = findOwnedTextMemo(
      db,
      auth.namespaceId,
      auth.principalId,
      c.req.param('id'),
    );
    if (existing === null) {
      return c.json(
        { ok: false, error: 'MEMO_NOT_FOUND', message: '随笔不存在。' },
        404,
      );
    }
    if (existing.memo.kind !== 'text') {
      return c.json({ ok: false, error: 'MEMO_IMMUTABLE', message: '媒体随笔原件不可通过文本编辑修改。' }, 409);
    }
    db.prepare(
      `UPDATE host_memos
       SET content = ?
       WHERE memo_id = ? AND namespace_id = ? AND owner_principal_id = ?`,
    ).run(
      parsed.data.text,
      existing.row.memo_id,
      auth.namespaceId,
      auth.principalId,
    );
    const updated = formatMemoRow({ ...existing.row, content: parsed.data.text }, existing.metadata);
    return c.json({ ok: true, data: await deps.memos.projectOwnedMemo(auth.actor, updated) });
  });

  app.delete('/api/student/memos/:id', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    const db = getDb();
    ensureStageCSchema(db);
    memoDurability.reconcileBusinessDb(db, true);
    const existing = findOwnedTextMemo(
      db,
      auth.namespaceId,
      auth.principalId,
      c.req.param('id'),
    );
    if (existing === null) {
      return c.json(
        { ok: false, error: 'MEMO_NOT_FOUND', message: '随笔不存在。' },
        404,
      );
    }
    memoDurability.tombstoneDeletedMemo(existing.row.memo_id);
    db.transaction(() => {
      tombstoneDeletedHostMemo(db, existing.row.memo_id);
      db.prepare(
        `DELETE FROM host_memo_shares
         WHERE namespace_id = ? AND owner_principal_id = ? AND memo_id = ?`,
      ).run(auth.namespaceId, auth.principalId, existing.row.memo_id);
      db.prepare(
        `DELETE FROM host_memos
         WHERE memo_id = ? AND namespace_id = ? AND owner_principal_id = ?`,
      ).run(
        existing.row.memo_id,
        auth.namespaceId,
        auth.principalId,
      );
    })();
    deps.pruneMemoMedia();
    return c.json({ ok: true, data: { id: existing.memo.id } });
  });

  app.get('/api/student/memos/tags', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    const db = getDb();
    ensureStageCSchema(db);
    const seen = new Set<string>();
    const tags: string[] = [];
    const memos = readOwnedTextMemos(
      db,
      auth.namespaceId,
      auth.principalId,
    )
      .map((entry) => entry.memo)
      .sort((left, right) => right.recordedAt.localeCompare(left.recordedAt));
    for (const memo of memos) {
      for (const tag of memo.tags) {
        if (seen.has(tag)) continue;
        seen.add(tag);
        tags.push(tag);
      }
    }
    return c.json({ ok: true, data: { tags } });
  });

  for (const resource of ['source-target', 'source-question'] as const) {
    app.get(`/api/student/memos/:id/${resource}`, async (c) => {
      const auth = requireStudent(c);
      if (!auth.ok) {
        return c.json(
          { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
          401,
        );
      }
      const db = getDb();
      ensureStageCSchema(db);
      const existing = findOwnedTextMemo(
        db,
        auth.namespaceId,
        auth.principalId,
        c.req.param('id'),
      );
      if (existing === null) {
        return c.json(
          { ok: false, error: 'MEMO_NOT_FOUND', message: '随笔不存在。' },
          404,
        );
      }
      c.header('Cache-Control', 'private, no-store');
      const data = resource === 'source-question'
        ? await deps.memos.readSourceQuestion(auth.actor, existing.memo)
        : await deps.memos.resolveSourceTarget(auth.actor, existing.memo);
      return c.json({ ok: true, data });
    });
  }

  app.get('/api/student/memos/:id/share', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    const db = getDb();
    ensureStageCSchema(db);
    const existing = findOwnedTextMemo(
      db,
      auth.namespaceId,
      auth.principalId,
      c.req.param('id'),
    );
    if (existing === null) {
      return c.json(
        { ok: false, error: 'MEMO_NOT_FOUND', message: '随笔不存在。' },
        404,
      );
    }
    return c.json({
      ok: true,
      data: memoShareState(
        db,
        auth.namespaceId,
        auth.principalId,
        existing,
      ),
    });
  });

  app.put('/api/student/memos/:id/share', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: body.message },
        body.status,
      );
    }
    const parsed = memoShareInputSchema.strict().safeParse(body.data);
    if (!parsed.success) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: parsed.error.message },
        400,
      );
    }
    const db = getDb();
    ensureStageCSchema(db);
    const existing = findOwnedTextMemo(
      db,
      auth.namespaceId,
      auth.principalId,
      c.req.param('id'),
    );
    const availableTeacherId = availableMemoTeacherId(db, auth.namespaceId);
    if (
      existing === null ||
      availableTeacherId === null ||
      parsed.data.teacherId !== availableTeacherId
    ) {
      return c.json(
        {
          ok: false,
          error: 'MEMO_NOT_FOUND',
          message: '随笔或归属教师不存在。',
        },
        404,
      );
    }
    db.prepare(
      `INSERT INTO host_memo_shares
       (namespace_id, owner_principal_id, memo_id, teacher_id, shared_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(namespace_id, owner_principal_id, memo_id)
       DO NOTHING`,
    ).run(
      auth.namespaceId,
      auth.principalId,
      existing.row.memo_id,
      availableTeacherId,
      clock.nowIso(),
    );
    return c.json({
      ok: true,
      data: memoShareState(
        db,
        auth.namespaceId,
        auth.principalId,
        existing,
      ),
    });
  });

  app.delete('/api/student/memos/:id/share', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    const db = getDb();
    ensureStageCSchema(db);
    const existing = findOwnedTextMemo(
      db,
      auth.namespaceId,
      auth.principalId,
      c.req.param('id'),
    );
    if (existing === null) {
      return c.json(
        { ok: false, error: 'MEMO_NOT_FOUND', message: '随笔不存在。' },
        404,
      );
    }
    db.prepare(
      `DELETE FROM host_memo_shares
       WHERE namespace_id = ? AND owner_principal_id = ? AND memo_id = ?`,
    ).run(auth.namespaceId, auth.principalId, existing.row.memo_id);
    return c.json({ ok: true, data: { id: existing.memo.id } });
  });

  // ---- Devices & Ink Profiles CRUD ----
  app.get('/api/student/devices', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    return c.json({ ok: true, data: buildDeviceList(getDb(), auth.namespaceId, auth.principalId, clock.nowIso(), (h) => c.req.header(h), 'student', id => sessionStore.bindDevice(auth.token, id)) });
  });

  app.post('/api/student/devices/register', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    buildDeviceList(getDb(), auth.namespaceId, auth.principalId, clock.nowIso(), (h) => c.req.header(h), 'student', id => sessionStore.bindDevice(auth.token, id));
    return c.json({ ok: true, data: null });
  });

  app.patch('/api/student/devices/:id', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const res = renameStoredDevice(getDb(), auth.namespaceId, auth.principalId, c.req.param('id'), body.data, clock.nowIso());
    if (!res.ok) return c.json({ ok: false, error: res.error, message: res.message }, res.status);
    return c.json({ ok: true, data: res.data });
  });

  app.post('/api/student/devices/:id/merge', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const res = mergeStoredDevices(getDb(), auth.namespaceId, auth.principalId, c.req.param('id'), body.data, clock.nowIso(), 'student');
    if (!res.ok) return c.json({ ok: false, error: res.error, message: res.message }, res.status);
    return c.json({ ok: true, data: res.data });
  });

  app.post('/api/student/devices/:id/revoke-sessions', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const res = revokeStoredDeviceSessions(getDb(), auth.namespaceId, auth.principalId, c.req.param('id'), clock.nowIso(), 'student');
    if (!res.ok) return c.json({ ok: false, error: res.error, message: res.message }, res.status);
    return c.json({ ok: true, data: res.data });
  });

  app.post('/api/student/devices/unassigned-sessions/revoke', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const res = revokeStoredDeviceSessions(getDb(), auth.namespaceId, auth.principalId, null, clock.nowIso(), 'student');
    if (!res.ok) return c.json({ ok: false, error: res.error, message: res.message }, res.status);
    return c.json({ ok: true, data: res.data });
  });

  app.get('/api/student/ink-profiles', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const profiles = getKvPref<unknown[]>(getDb(), auth.namespaceId, auth.principalId, 'student_ink_profiles', []);
    return c.json({ ok: true, data: { profiles } });
  });

  app.post('/api/student/ink-profiles', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = inkProfileWriteSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '笔迹预设参数无效。' }, 400);
    const db = getDb();
    const profile = db.transaction(() => {
      const list = getKvPref<unknown[]>(db, auth.namespaceId, auth.principalId, 'student_ink_profiles', []);
      const nowIso = clock.nowIso();
      const created = { id: crypto.randomUUID(), ...parsed.data, revision: 1, updatedAt: nowIso };
      setKvPref(db, auth.namespaceId, auth.principalId, 'student_ink_profiles', [...list, created], nowIso);
      return created;
    }).immediate();
    return c.json({ ok: true, data: profile }, 201);
  });

  app.put('/api/student/ink-profiles/:id', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = inkProfileUpdateSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '笔迹预设参数无效。' }, 400);
    const db = getDb();
    const updated = updateInkProfile(db, auth.namespaceId, auth.principalId, 'student', c.req.param('id'), parsed.data, clock.nowIso());
    if (updated === 'missing') return c.json({ ok: false, error: 'NOT_FOUND', message: '配置不存在。' }, 404);
    if (updated === 'stale') return c.json({ ok: false, error: 'INK_PROFILE_STALE', message: '配置已在其他页面被修改。' }, 409);
    return c.json({ ok: true, data: updated });
  });

  app.delete('/api/student/ink-profiles/:id', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const db = getDb();
    db.transaction(() => {
      const list = getKvPref<Array<Record<string, unknown>>>(db, auth.namespaceId, auth.principalId, 'student_ink_profiles', []);
      setKvPref(db, auth.namespaceId, auth.principalId, 'student_ink_profiles', list.filter((p) => p?.['id'] !== c.req.param('id')), clock.nowIso());
    }).immediate();
    return c.json({ ok: true, data: null });
  });

  app.put('/api/student/ink-profiles', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const profiles = Array.isArray(body.data['profiles']) ? body.data['profiles'] : [];
    if (!writeInkProfileSnapshot(getDb(), auth.namespaceId, auth.principalId, 'student', profiles, clock.nowIso())) {
      return c.json({ ok: false, error: 'INK_PROFILE_STALE', message: '请重新载入后逐项修改配置。' }, 409);
    }
    return c.json({ ok: true, data: { profiles } });
  });

  // ---- Student AI Status, Queue, Prompts & Quick Buttons ----
  app.get('/api/student/ai/status', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    if (!formalAiTasks) {
      return c.json(
        {
          ok: false,
          error: 'CAPABILITY_UNAVAILABLE',
          message: '正式 AI 任务存储不可用。',
        },
        503,
      );
    }
    const parsed = aiStatusQuerySchema.safeParse(c.req.query());
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? 'AI 状态查询参数无效。',
        },
        400,
      );
    }
    const connections = listDecryptedStudentAiConnections(
      getDb(),
      auth.namespaceId,
      auth.principalId,
    );
    try {
      return c.json({
        ok: true,
        data: await formalAiTasks.getStatus(
          auth.actor,
          parsed.data.attemptId,
          parsed.data.questionId,
          connections,
        ),
      });
    } catch (error) {
      if (error instanceof FormalAiTaskError) {
        return c.json(
          { ok: false, error: error.code, message: error.message },
          error.status,
        );
      }
      throw error;
    }
  });

  app.get('/api/student/ai/queue-summary', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const cognitive = summarizeCognitiveAiTasks(auth.actor);
    const db = getDb();
    ensureAdvancedSchema(db);
    const counts = aiQueueSummaryDataSchema.parse(db.prepare(`SELECT
      COUNT(*) FILTER (WHERE status = 'queued') AS pendingCount,
      COUNT(*) FILTER (WHERE status = 'running') AS processingCount,
      COUNT(*) FILTER (WHERE status = 'completed' AND opened_at IS NULL) AS unreadReplyCount
      FROM host_student_ai_tasks WHERE namespace_id = ? AND student_id = ?`)
      .get(auth.namespaceId, auth.principalId));
    return c.json({ ok: true, data: {
      pendingCount: counts.pendingCount + (cognitive?.pendingCount ?? 0),
      processingCount: counts.processingCount + (cognitive?.processingCount ?? 0),
      unreadReplyCount: counts.unreadReplyCount + (cognitive?.unreadReplyCount ?? 0),
    } });
  });

  app.get('/api/student/ai/companion-tasks', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const cognitiveTasks = listCognitiveAiTasks(auth.actor, 50);
    const db = getDb();
    ensureAdvancedSchema(db);
    const tasks = companionAiTaskSqlRowSchema.array().parse(
      db.prepare(
        `SELECT id, prompt, status, result_text AS resultText,
                opened_at AS openedAt, created_at AS createdAt
         FROM host_student_ai_tasks
         WHERE namespace_id = ? AND student_id = ?
         ORDER BY created_at DESC
         LIMIT 50`
      ).all(auth.namespaceId, auth.principalId)
    );
    return c.json({ ok: true, data: { tasks: [...tasks, ...(cognitiveTasks ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50) } });
  });

  app.post('/api/student/ai/tasks', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    if (!formalAiTasks) {
      return c.json(
        {
          ok: false,
          error: 'CAPABILITY_UNAVAILABLE',
          message: '正式 AI 任务存储不可用。',
        },
        503,
      );
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: body.message },
        body.status,
      );
    }
    const parsed = aiTaskCreateRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? '任务参数无效。',
        },
        400,
      );
    }
    try {
      return c.json(
        { ok: true, data: await formalAiTasks.createTask(auth.actor, parsed.data) },
        201,
      );
    } catch (error) {
      if (error instanceof FormalAiTaskError) {
        return c.json(
          { ok: false, error: error.code, message: error.message },
          error.status,
        );
      }
      throw error;
    }
  });

  app.get('/api/student/ai/tasks', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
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
        400
      );
    }
    try {
      const cognitiveTasks = listCognitiveAiTaskPublic(auth.actor);
      if (cognitiveTasks !== null) {
        return c.json({ ok: true, data: paginateStudentAiTasks(cognitiveTasks, query.data) });
      }
      // The SQLite compatibility table contains companion prompts, not formal
      // attempt/question tasks. Never fabricate authority or snapshot fields.
      ensureAdvancedSchema(getDb());
      return c.json({ ok: true, data: paginateStudentAiTasks([], query.data) });
    } catch (error) {
      if (error instanceof Error && error.message === '分页游标无效。') {
        return c.json({ ok: false, error: 'VALIDATION_ERROR', message: error.message }, 400);
      }
      throw error;
    }
  });

  app.get('/api/student/ai/tasks/:id', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    if (!formalAiTasks) {
      return c.json(
        {
          ok: false,
          error: 'CAPABILITY_UNAVAILABLE',
          message: '正式 AI 任务存储不可用。',
        },
        503,
      );
    }
    const taskId = z.uuid().safeParse(c.req.param('id'));
    if (!taskId.success) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: '任务 ID 无效。' },
        400,
      );
    }
    try {
      return c.json({
        ok: true,
        data: await formalAiTasks.getTaskDetail(auth.actor, taskId.data),
      });
    } catch (error) {
      if (error instanceof FormalAiTaskError) {
        return c.json(
          { ok: false, error: error.code, message: error.message },
          error.status,
        );
      }
      throw error;
    }
  });

  app.post('/api/student/ai/tasks/:id/update-pending', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    if (!formalAiTasks) {
      return c.json(
        {
          ok: false,
          error: 'CAPABILITY_UNAVAILABLE',
          message: '正式 AI 任务存储不可用。',
        },
        503,
      );
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: body.message },
        body.status,
      );
    }
    const parsed = aiTaskUpdatePendingRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: 'VALIDATION_ERROR',
          message:
            parsed.error.issues[0]?.message ?? '待处理任务参数无效。',
        },
        400,
      );
    }
    try {
      return c.json({
        ok: true,
        data: await formalAiTasks.updatePendingTask(
          auth.actor,
          c.req.param('id'),
          parsed.data,
        ),
      });
    } catch (error) {
      if (error instanceof FormalAiTaskError) {
        return c.json(
          { ok: false, error: error.code, message: error.message },
          error.status,
        );
      }
      throw error;
    }
  });

  app.post('/api/student/ai/tasks/:id/followup', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    if (!formalAiTasks) {
      return c.json(
        {
          ok: false,
          error: 'CAPABILITY_UNAVAILABLE',
          message: '正式 AI 任务存储不可用。',
        },
        503,
      );
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: body.message },
        body.status,
      );
    }
    const parsed = aiTaskFollowupRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? '追问参数无效。',
        },
        400,
      );
    }
    try {
      return c.json({
        ok: true,
        data: await formalAiTasks.followupTask(
          auth.actor,
          c.req.param('id'),
          parsed.data,
        ),
      });
    } catch (error) {
      if (error instanceof FormalAiTaskError) {
        return c.json(
          { ok: false, error: error.code, message: error.message },
          error.status,
        );
      }
      throw error;
    }
  });

  app.post('/api/student/ai/tasks/:id/opened', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    if (!formalAiTasks) {
      return c.json(
        {
          ok: false,
          error: 'CAPABILITY_UNAVAILABLE',
          message: '正式 AI 任务存储不可用。',
        },
        503,
      );
    }
    try {
      return c.json({
        ok: true,
        data: await formalAiTasks.markReplyOpened(
          auth.actor,
          c.req.param('id'),
        ),
      });
    } catch (error) {
      if (error instanceof FormalAiTaskError) {
        return c.json(
          { ok: false, error: error.code, message: error.message },
          error.status,
        );
      }
      throw error;
    }
  });

  app.post('/api/student/ai/tasks/:id/share', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const request = aiTaskShareRequestSchema.safeParse(body.data);
    if (!request.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '链接有效期无效。' }, 400);
    const connection = listDecryptedStudentAiConnections(getDb(), auth.namespaceId, auth.principalId).find(conn => conn.channel === 'link');
    if (!connection) return c.json({ ok: false, error: 'AI_CONNECTION_REQUIRED', message: '请先配置链接通道。' }, 409);
    try {
      const origin = process.env['PUBLIC_URL'] ?? new URL(c.req.url).origin;
      const data = await formalAiTasks.createShareTicket(auth.actor, c.req.param('id'), origin, request.data.validHours ?? connection.defaultValidHours);
      c.header('Cache-Control', 'no-store');
      return c.json({ ok: true, data });
    } catch (error) {
      if (error instanceof FormalAiTaskError) return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      throw error;
    }
  });

  app.delete('/api/student/ai/tasks/:id/share', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    try { return c.json({ ok: true, data: formalAiTasks.revokeShareTickets(auth.actor, c.req.param('id')) }); }
    catch (error) {
      if (error instanceof FormalAiTaskError) return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      throw error;
    }
  });

  app.get('/api/student/ai/tasks/:id/share/status', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    try { return c.json({ ok: true, data: formalAiTasks.getShareStatus(auth.actor, c.req.param('id')) }); }
    catch (error) {
      if (error instanceof FormalAiTaskError) return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      throw error;
    }
  });

  app.get('/api/public/ai/share/:ticket', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    try { return c.json({ ok: true, data: await formalAiTasks.openShareTicket(c.req.param('ticket')) }); }
    catch (error) {
      if (error instanceof FormalAiTaskError) return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      throw error;
    }
  });

  app.post('/api/student/ai/tasks/:id/:action', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' },
        401,
      );
    }
    if (!formalAiTasks) {
      return c.json(
        {
          ok: false,
          error: 'CAPABILITY_UNAVAILABLE',
          message: '正式 AI 任务存储不可用。',
        },
        503,
      );
    }
    const parsedAction = formalAiQueueActionSchema.safeParse(
      c.req.param('action'),
    );
    if (!parsedAction.success) {
      return c.json(
        { ok: false, error: 'NOT_FOUND', message: 'AI 任务操作不存在。' },
        404,
      );
    }
    const action: FormalAiQueueAction = parsedAction.data;
    try {
      return c.json({
        ok: true,
        data: await formalAiTasks.applyQueueAction(
          auth.actor,
          c.req.param('id'),
          action,
        ),
      });
    } catch (error) {
      if (error instanceof FormalAiTaskError) {
        return c.json(
          { ok: false, error: error.code, message: error.message },
          error.status,
        );
      }
      throw error;
    }
  });

  app.get('/api/student/ai/connections', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    return c.json({ ok: true, data: { connections: listDecryptedStudentAiConnections(getDb(), auth.namespaceId, auth.principalId) } });
  });

  app.get('/api/student/ai/prompts', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    return c.json({ ok: true, data: buildAiPromptSettings(getDb(), auth.namespaceId, auth.principalId, 'student') });
  });

  app.put('/api/student/ai/prompts', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const result = saveAiPromptSettings(getDb(), auth.namespaceId, auth.principalId, 'student', body.data, clock.nowIso());
    if (result === 'invalid') return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '提示词参数无效。' }, 400);
    if (result === 'stale') return c.json({ ok: false, error: 'AI_SETTINGS_STALE', message: '提示词已在其他页面被修改。' }, 409);
    return c.json({ ok: true, data: result });
  });

  app.get('/api/student/ai/quick-buttons', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    return c.json({ ok: true, data: buildStudentQuickButtons(getDb(), auth.namespaceId, auth.principalId) });
  });

  app.put('/api/student/ai/quick-buttons', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const result = saveStudentQuickButtons(getDb(), auth.namespaceId, auth.principalId, body.data, clock.nowIso());
    if (result === 'invalid') return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '快捷按钮参数无效。' }, 400);
    if (result === 'stale') return c.json({ ok: false, error: 'AI_SETTINGS_STALE', message: '快捷按钮已在其他页面被修改。' }, 409);
    return c.json({ ok: true, data: result });
  });

  app.post('/api/student/learning-context/resolve', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = learningContextRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '学习上下文参数无效。' }, 400);
    }
    const db = getDb();
    const req = parsed.data;
    if (req.kind === 'lecture') {
      const lec = db
        .prepare('SELECT id, title FROM host_library_lectures WHERE id = ? AND namespace_id = ? AND deleted_at IS NULL LIMIT 1')
        .get(req.lectureId, auth.namespaceId) as { id: string; title: string } | undefined;
      if (!lec) {
        return c.json({ ok: false, error: 'NOT_FOUND', message: '讲义不存在或无权访问。' }, 404);
      }
      const courseRow = req.courseId
        ? (db
            .prepare(
              `SELECT c.course_id, c.title FROM host_courses c
               JOIN host_course_members m ON m.course_id = c.course_id AND m.namespace_id = c.namespace_id
               WHERE c.course_id = ? AND c.namespace_id = ? AND m.student_id = ? LIMIT 1`
            )
            .get(req.courseId, auth.namespaceId, auth.principalId) as { course_id: string; title: string } | undefined)
        : (db
            .prepare(
              `SELECT c.course_id, c.title FROM host_course_items ci
               JOIN host_courses c ON c.course_id = ci.course_id AND c.namespace_id = ci.namespace_id
               JOIN host_course_members m ON m.course_id = c.course_id AND m.namespace_id = c.namespace_id
               WHERE ci.ref_id = ? AND ci.item_type = 'lecture' AND ci.visible = 1 AND ci.namespace_id = ? AND m.student_id = ?
               ORDER BY ci.sort_order ASC LIMIT 1`
            )
            .get(req.lectureId, auth.namespaceId, auth.principalId) as { course_id: string; title: string } | undefined);
      const resolved = learningContextSchema.parse({
        schemaVersion: 1,
        content: {
          courseId: courseRow?.course_id ?? null,
          unitId: null,
          lectureId: lec.id,
          sectionId: req.sectionId ?? null,
          questionId: null,
          titles: {
            course: courseRow?.title ?? null,
            unit: null,
            lecture: lec.title,
          },
        },
        session: null,
        view: {
          surface: 'lecture',
          layout: null,
          viewId: `lecture:${lec.id}`,
        },
        deviceId: null,
      });
      return c.json({ ok: true, data: resolved });
    }
    const runs = await readStudentLearning(handle, db, auth.actor, deps.authorizeLearningRead);
    const target = selectLearningQuestion(runs, req.attemptId, req.questionId);
    c.header('Cache-Control', 'private, no-store');
    if (!target) return c.json({ ok: false, error: 'NOT_FOUND', message: '题目来源不存在或无权访问。' }, 404);
    if (req.expectedQuestionRevisionId !== undefined && req.expectedQuestionRevisionId !== target.revision) {
      return c.json({ ok: false, error: 'QUESTION_REVISION_CHANGED', message: '冻结题版本不匹配。' }, 409);
    }
    const { run, node, question, revision, questionNo, questionCount } = target;
    const resolved = learningContextSchema.parse({
      schemaVersion: 1,
      content: {
        courseId: run.source.courseId,
        unitId: node.questionOrigin?.unitId ?? run.source.unitId,
        lectureId: null,
        sectionId: null,
        questionId: question.id,
        titles: {
          course: run.source.courseName,
          unit: node.questionOrigin?.unitTitle ?? run.source.unitTitle,
          lecture: null,
        },
      },
      session: {
        attemptId: run.record.attemptId,
        questionRevisionId: revision,
        questionNo,
        questionCount,
        settlementSeq: null,
      },
      view: { surface: req.surface, layout: null, viewId: `${req.surface}:${run.record.attemptId}` },
      deviceId: null,
    });
    return c.json({ ok: true, data: resolved });
  });

  mountLectureEventRoutes({
    app, getDb, clock, readJsonBounded, courseLearning,
    studentActor: (c) => {
      const auth = requireStudent(c);
      return auth.ok ? auth.actor : null;
    },
  });

  return courseLearning;
}
