import type { ActorContext, NamespaceId, PrincipalId, RunId } from '@learning-kernel/core';
import { TEACHER_SESSION_COOKIE } from '@ownclass/plugins';
import {
  deriveAiHelpCategoryLabel,
  teacherAttemptAiHelpDataSchema,
  type TeacherAiHelpTaskItem,
  type TeacherAiHelpTurn,
  type TeacherAttemptAiHelpData,
} from '@tutor/contract';
import type { Context } from 'hono';
import { z } from 'zod';
import {
  formalAiTaskRecordSchema,
  resolveFormalAiBlobDir,
  type FormalAiTaskRecord,
} from './formal-ai-task-context.js';
import { readFormalAiTaskMaterialBytes } from './formal-ai-task-materials.js';
import { projectExpiredMcpLease } from './formal-ai-task-quota-lease.js';
import { readCookieValue, runIdToUuid } from './host-crypto-primitives.js';
import { hasCachedSqliteTable } from './host-stagec-kv.js';
import { projectNamespaceRuns, type ProjectedAttemptRow } from './kernel-read-projections.js';
import type { MountStudentPortalDeps } from './student-portal-types.js';

export type TeacherAttemptAiHelpRouteDeps = Pick<
  MountStudentPortalDeps,
  'app' | 'getDb' | 'cognitiveStore'
> &
  Partial<
    Pick<
      MountStudentPortalDeps,
      'handle' | 'authorizeLearningRead' | 'formalAiTasks' | 'clock' | 'sessionStore'
    >
  >;

export function pngBytesResponse(
  pngBytes: Buffer,
  extraHeaders?: Record<string, string>,
): Response {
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

const otherNamespaceRunRowSchema = z.object({
  run_id: z.string(),
});

function existsAttemptInOtherNamespace(
  deps: Required<Pick<TeacherAttemptAiHelpRouteDeps, 'handle' | 'getDb'>>,
  namespaceId: NamespaceId,
  attemptOrRunId: string,
): boolean {
  const directAnchor = deps.handle.app.kernel.engine.getRunAnchor(attemptOrRunId as RunId);
  if (directAnchor && directAnchor.namespaceId !== namespaceId) {
    return true;
  }
  const db = deps.getDb();
  if (!hasCachedSqliteTable(db, 'host_learning_attempts')) {
    return false;
  }
  const directRow = db
    .prepare('SELECT 1 FROM host_learning_attempts WHERE run_id = ? AND namespace_id != ? LIMIT 1')
    .get(attemptOrRunId, namespaceId);
  if (directRow) return true;

  if (!z.uuid().safeParse(attemptOrRunId).success) {
    return false;
  }
  const candidateRows = otherNamespaceRunRowSchema
    .array()
    .parse(
      db
        .prepare('SELECT run_id FROM host_learning_attempts WHERE namespace_id != ? LIMIT 5000')
        .all(namespaceId),
    );
  return candidateRows.some((row) => runIdToUuid(row.run_id) === attemptOrRunId);
}

type TeacherAttemptAuthResult =
  | {
      readonly ok: true;
      readonly nowIso: string;
      readonly namespaceId: NamespaceId;
      readonly teacherActor: ActorContext;
      readonly attempt: ProjectedAttemptRow;
      readonly attemptUuid: string;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 404 | 503;
      readonly error: string;
      readonly message: string;
    };

async function authorizeTeacherAttemptRead(
  c: Context,
  deps: TeacherAttemptAiHelpRouteDeps,
  studentActor: (c: Context) => ActorContext | null,
  attemptOrRunId: string,
): Promise<TeacherAttemptAuthResult> {
  const nowIso = deps.clock?.nowIso?.() ?? new Date().toISOString();
  const token = readCookieValue(c.req.header('cookie'), TEACHER_SESSION_COOKIE);
  const sess = token && deps.sessionStore ? deps.sessionStore.findByToken(token, nowIso) : null;
  if (!sess || sess.subjectType !== 'teacher') {
    if (studentActor(c) !== null) {
      return {
        ok: false,
        status: 403,
        error: 'FORBIDDEN',
        message: '学生账号无权访问教师端 AI 求助记录。',
      };
    }
    return {
      ok: false,
      status: 401,
      error: 'UNAUTHORIZED',
      message: '未登录教师账号。',
    };
  }

  if (!deps.handle) {
    return {
      ok: false,
      status: 503,
      error: 'CAPABILITY_UNAVAILABLE',
      message: '教师端作答投影服务不可用。',
    };
  }

  const namespaceId = sess.namespaceId as NamespaceId;
  const principalId = sess.subjectId as PrincipalId;
  const teacherActor: ActorContext = {
    namespaceId,
    principalId,
    principalKind: 'human',
    auditPurpose: 'instruction',
    hostMeta: {
      role: 'teacher',
      ...(sess.isPersonalAccount ? { accountKind: 'personal' } : {}),
    },
  };
  const db = deps.getDb();
  const proj = await projectNamespaceRuns(deps.handle, db, teacherActor, {
    runIds: new Set([attemptOrRunId]),
  });
  const attempt = proj.attempts.find(
    (row) => row.runId === attemptOrRunId || runIdToUuid(row.runId) === attemptOrRunId,
  );
  if (!attempt) {
    if (existsAttemptInOtherNamespace({ handle: deps.handle, getDb: deps.getDb }, namespaceId, attemptOrRunId)) {
      return {
        ok: false,
        status: 403,
        error: 'FORBIDDEN',
        message: '无权访问其他教师空间下的作答求助记录。',
      };
    }
    return {
      ok: false,
      status: 404,
      error: 'ATTEMPT_NOT_FOUND',
      message: '作答记录不存在。',
    };
  }

  if (deps.authorizeLearningRead) {
    const allowed = await deps.authorizeLearningRead(teacherActor, attempt.runId);
    if (!allowed) {
      return {
        ok: false,
        status: 403,
        error: 'FORBIDDEN',
        message: '无权访问该作答记录的 AI 求助明细。',
      };
    }
  }

  return {
    ok: true,
    nowIso,
    namespaceId,
    teacherActor,
    attempt,
    attemptUuid: runIdToUuid(attempt.runId),
  };
}

function buildTeacherAiHelpTurns(record: FormalAiTaskRecord): TeacherAiHelpTurn[] {
  const { task, contextSnapshot, messages, facts } = record;
  const replyFactTs = facts.filter((f) => f.type === 'reply_received').at(-1)?.serverTs ?? null;
  const rawTurns: Array<{
    studentPromptMd: string;
    createdAt: string;
    replies: string[];
    completedAt: string | null;
  }> = [];

  let current: {
    studentPromptMd: string;
    createdAt: string;
    replies: string[];
    completedAt: string | null;
  } | null = null;

  for (const msg of messages) {
    if (msg.role === 'student') {
      if (current) rawTurns.push(current);
      current = {
        studentPromptMd: msg.contentMd,
        createdAt: msg.createdAt,
        replies: [],
        completedAt: null,
      };
    } else {
      if (!current) {
        current = {
          studentPromptMd: task.question,
          createdAt: task.createdAt,
          replies: [],
          completedAt: null,
        };
      }
      current.replies.push(msg.contentMd);
      current.completedAt = msg.createdAt;
    }
  }
  if (current) rawTurns.push(current);
  if (rawTurns.length === 0) {
    rawTurns.push({
      studentPromptMd: task.question,
      createdAt: task.createdAt,
      replies: [],
      completedAt: null,
    });
  }

  return rawTurns.map((turn, idx) => {
    const aiReplyMd = turn.replies.length > 0 ? turn.replies.join('\n\n') : null;
    const completedAt =
      turn.completedAt ?? (aiReplyMd !== null ? replyFactTs ?? task.updatedAt : null);
    return {
      turnIndex: idx + 1,
      categoryLabel: deriveAiHelpCategoryLabel({
        prompt: turn.studentPromptMd,
        beforeSubmit: task.beforeSubmit,
        purpose: contextSnapshot.purpose,
      }),
      studentPromptMd: turn.studentPromptMd,
      aiReplyMd,
      createdAt: turn.createdAt,
      completedAt,
    };
  });
}

function buildTeacherAiHelpTaskItem(
  record: FormalAiTaskRecord,
  attemptUuid: string,
): TeacherAiHelpTaskItem {
  const { task, facts } = record;
  const turns = buildTeacherAiHelpTurns(record);
  const firstTurn = turns[0]!;
  const lastRepliedTurn = [...turns].reverse().find((t) => t.aiReplyMd !== null) ?? null;
  const replyFactTs = facts.filter((f) => f.type === 'reply_received').at(-1)?.serverTs ?? null;

  return {
    taskId: task.id,
    attemptId: task.attemptId,
    questionId: task.questionId,
    channel: task.channel,
    status: task.status,
    modeAtSend: task.modeAtSend,
    beforeSubmit: task.beforeSubmit,
    categoryLabel: firstTurn.categoryLabel,
    studentPromptMd: task.question,
    aiReplyMd: lastRepliedTurn?.aiReplyMd ?? null,
    errorText: task.errorText,
    createdAt: task.createdAt,
    completedAt:
      lastRepliedTurn?.completedAt ?? (task.hasReply ? replyFactTs ?? task.updatedAt : null),
    replyDeliveredAt: task.replyDeliveredAt,
    materials: task.materials.map((mat) => ({
      id: mat.id,
      kind: mat.kind,
      pageIndex: mat.pageIndex,
      pixelWidth: mat.pixelWidth,
      pixelHeight: mat.pixelHeight,
      byteSize: mat.byteSize,
      state: mat.state,
      missingReason: mat.missingReason,
      imageUrl:
        mat.state === 'ready'
          ? `/api/teacher/attempts/${encodeURIComponent(attemptUuid)}/ai-help/tasks/${encodeURIComponent(task.id)}/materials/${encodeURIComponent(mat.id)}.png`
          : null,
    })),
    turns,
  };
}

export function mountTeacherAttemptAiHelpRoutes(
  deps: TeacherAttemptAiHelpRouteDeps,
  studentActor: (c: Context) => ActorContext | null,
): void {
  const { app } = deps;

  app.get('/api/teacher/attempts/:id/ai-help', async (c) => {
    const attemptParam = (c.req.param('id') ?? '').trim();
    if (!attemptParam) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '缺少作答记录标识。' }, 400);
    }
    const auth = await authorizeTeacherAttemptRead(c, deps, studentActor, attemptParam);
    if (!auth.ok) {
      return c.json({ ok: false, error: auth.error, message: auth.message }, auth.status);
    }
    const rawQuestionId = c.req.query('questionId');
    const questionIdFilter =
      typeof rawQuestionId === 'string' && rawQuestionId.trim().length > 0
        ? rawQuestionId.trim()
        : null;

    const tasks: TeacherAiHelpTaskItem[] = [];
    if (deps.cognitiveStore && deps.handle) {
      const learnerOpaqueId = deps.handle.app.kernel.engine.getPrincipalOpaqueId(
        auth.namespaceId,
        auth.attempt.studentId as PrincipalId,
      );
      if (learnerOpaqueId) {
        const storedRecords = deps.cognitiveStore.listChatTranscriptRecords(
          auth.namespaceId,
          learnerOpaqueId,
          'ai_task_',
        );
        const matchedRecords: FormalAiTaskRecord[] = [];
        for (const stored of storedRecords) {
          const parsed = formalAiTaskRecordSchema.safeParse(stored.content);
          if (!parsed.success) continue;
          const projected = projectExpiredMcpLease(parsed.data, auth.nowIso).record;
          if (projected.task.attemptId !== auth.attemptUuid) continue;
          if (questionIdFilter !== null && projected.task.questionId !== questionIdFilter) continue;
          matchedRecords.push(projected);
        }
        matchedRecords.sort(
          (left, right) =>
            left.task.createdAt.localeCompare(right.task.createdAt) ||
            left.task.id.localeCompare(right.task.id),
        );
        for (const rec of matchedRecords) {
          tasks.push(buildTeacherAiHelpTaskItem(rec, auth.attemptUuid));
        }
      }
    }

    const payload: TeacherAttemptAiHelpData = teacherAttemptAiHelpDataSchema.parse({
      attemptId: auth.attemptUuid,
      runId: auth.attempt.runId,
      questionId: questionIdFilter,
      tasks,
    });
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: payload });
  });

  app.get('/api/teacher/attempts/:id/ai-help/tasks/:taskId/materials/:file', async (c) => {
    const attemptParam = (c.req.param('id') ?? '').trim();
    const parsedTaskId = z.uuid().safeParse(c.req.param('taskId'));
    if (!attemptParam || !parsedTaskId.success) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '任务材料不存在。' }, 404);
    }
    const auth = await authorizeTeacherAttemptRead(c, deps, studentActor, attemptParam);
    if (!auth.ok) {
      return c.json({ ok: false, error: auth.error, message: auth.message }, auth.status);
    }
    if (!deps.cognitiveStore || !deps.handle) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '任务材料不存在。' }, 404);
    }
    const learnerOpaqueId = deps.handle.app.kernel.engine.getPrincipalOpaqueId(
      auth.namespaceId,
      auth.attempt.studentId as PrincipalId,
    );
    if (!learnerOpaqueId) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '任务材料不存在。' }, 404);
    }
    const stored = deps.cognitiveStore.getChatTranscript(
      auth.namespaceId,
      learnerOpaqueId,
      `ai_task_${parsedTaskId.data}`,
    );
    const parsedRecord = formalAiTaskRecordSchema.safeParse(stored?.content);
    if (!parsedRecord.success || parsedRecord.data.task.attemptId !== auth.attemptUuid) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '任务材料不存在。' }, 404);
    }
    let blobDir: string;
    try {
      blobDir = resolveFormalAiBlobDir({ handle: deps.handle });
    } catch {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '任务材料不存在。' }, 404);
    }
    const pngBytes = readFormalAiTaskMaterialBytes({
      blobDir,
      namespaceId: auth.namespaceId,
      taskId: parsedRecord.data.task.id,
      materialIdOrFile: c.req.param('file') ?? '',
      allowedMaterials: parsedRecord.data.task.materials,
    });
    if (!pngBytes) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '任务材料不存在。' }, 404);
    }
    return pngBytesResponse(pngBytes);
  });
}
