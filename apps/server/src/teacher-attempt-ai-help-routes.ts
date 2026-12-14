import type { ActorContext, Clock, NamespaceId, PrincipalId, RunAnchor, RunId } from '@learning-kernel/core';
import { resolveActorFromCookies, type RestartableOwnClassKernel } from '@ownclass/plugins';
import type Database from 'better-sqlite3';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { pngBytesResponse } from './formal-ai-task-materials.js';
import type { FormalAiTaskService } from './formal-ai-task-service.js';
import { runIdToUuid } from './host-crypto-primitives.js';
import { hasCachedSqliteTable } from './host-stagec-kv.js';
import { isRunSettled } from './learning-review-projection.js';
import type { SqliteSessionStore } from './sqlite-session-store.js';

export { pngBytesResponse } from './formal-ai-task-materials.js';

export type RequireTeacherFn = (c: {
  req: { header: (name: string) => string | undefined };
}) =>
  | {
      readonly ok: true;
      readonly actor: ActorContext;
      readonly namespaceId: NamespaceId;
      readonly principalId: PrincipalId;
      readonly isPersonalAccount: boolean;
    }
  | { readonly ok: false };

export interface MountTeacherAttemptAiHelpRoutesDeps {
  readonly app: Hono;
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly blobDir?: string | undefined;
  readonly requireTeacher: RequireTeacherFn;
  readonly formalAiTasks?:
    | FormalAiTaskService
    | (() => FormalAiTaskService | undefined)
    | undefined;
  readonly authorizeLearningRead?:
    | ((actor: ActorContext, runId: string) => Promise<boolean>)
    | undefined;
}

interface NamespaceRunUuidCache {
  readonly seenRunIds: Set<RunId>;
  readonly uuidToRunId: Map<string, RunId>;
}

const uuidCacheByEngine = new WeakMap<object, Map<NamespaceId, NamespaceRunUuidCache>>();

function getNamespaceUuidCache(
  engine: RestartableOwnClassKernel['app']['kernel']['engine'],
  namespaceId: NamespaceId,
): NamespaceRunUuidCache {
  let byNs = uuidCacheByEngine.get(engine);
  if (!byNs) {
    byNs = new Map();
    uuidCacheByEngine.set(engine, byNs);
  }
  let cache = byNs.get(namespaceId);
  if (!cache) {
    cache = { seenRunIds: new Set(), uuidToRunId: new Map() };
    byNs.set(namespaceId, cache);
  }
  return cache;
}

function isLiveInNamespace(
  engine: RestartableOwnClassKernel['app']['kernel']['engine'],
  namespaceId: NamespaceId,
  anchor: RunAnchor | undefined,
): anchor is RunAnchor {
  if (!anchor || anchor.namespaceId !== namespaceId) return false;
  for (const candidate of engine.readRunAnchors(namespaceId, anchor.learnerId)) {
    if (candidate.runId === anchor.runId) return true;
  }
  return false;
}

function resolveSingleNamespaceRunAnchor(
  handle: RestartableOwnClassKernel,
  namespaceId: NamespaceId,
  attemptOrRunId: string,
): RunAnchor | undefined {
  const engine = handle.app.kernel.engine;
  const direct = engine.getRunAnchor(attemptOrRunId as RunId);
  if (direct) {
    return isLiveInNamespace(engine, namespaceId, direct) ? direct : undefined;
  }
  if (!z.uuid().safeParse(attemptOrRunId).success) {
    return undefined;
  }
  const cache = getNamespaceUuidCache(engine, namespaceId);
  const cachedRunId = cache.uuidToRunId.get(attemptOrRunId);
  if (cachedRunId !== undefined) {
    const cachedAnchor = engine.getRunAnchor(cachedRunId);
    if (isLiveInNamespace(engine, namespaceId, cachedAnchor)) {
      return cachedAnchor;
    }
    cache.uuidToRunId.delete(attemptOrRunId);
    cache.seenRunIds.delete(cachedRunId);
  }
  for (const anchor of engine.readRunAnchors(namespaceId)) {
    if (cache.seenRunIds.has(anchor.runId)) continue;
    cache.seenRunIds.add(anchor.runId);
    cache.uuidToRunId.set(runIdToUuid(anchor.runId), anchor.runId);
  }
  const matchedRunId = cache.uuidToRunId.get(attemptOrRunId);
  if (matchedRunId === undefined) return undefined;
  const matchedAnchor = engine.getRunAnchor(matchedRunId);
  return isLiveInNamespace(engine, namespaceId, matchedAnchor) ? matchedAnchor : undefined;
}

const hostAttemptRowSchema = z.object({
  student_id: z.string(),
  submitted_at: z.string().nullable(),
});

function isOrphanHostDomainRunSingle(
  db: Database.Database,
  namespaceId: NamespaceId,
  anchor: RunAnchor,
): boolean {
  const containerType = anchor.hostAnchor?.containerType;
  if (containerType === 'assignment' || containerType === 'course' || containerType === 'wrong') {
    return true;
  }
  const { specId } = anchor;
  if (
    specId.startsWith('assignment_') ||
    specId.startsWith('course_') ||
    specId.startsWith('wrong_') ||
    specId.startsWith('v2_frozen_') ||
    specId.startsWith('unit_')
  ) {
    return true;
  }
  if (
    hasCachedSqliteTable(db, 'host_assignment_specs') &&
    db
      .prepare('SELECT 1 FROM host_assignment_specs WHERE namespace_id = ? AND spec_id = ? LIMIT 1')
      .get(namespaceId, specId)
  ) {
    return true;
  }
  if (
    hasCachedSqliteTable(db, 'host_library_units') &&
    db
      .prepare('SELECT 1 FROM host_library_units WHERE namespace_id = ? AND spec_id = ? LIMIT 1')
      .get(namespaceId, specId)
  ) {
    return true;
  }
  return false;
}

type TeacherAttemptAuthResult =
  | {
      readonly ok: true;
      readonly namespaceId: NamespaceId;
      readonly teacherActor: ActorContext;
      readonly anchor: RunAnchor;
      readonly attemptUuid: string;
      readonly service: FormalAiTaskService;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 404 | 503;
      readonly error: string;
      readonly message: string;
    };

function resolveFormalAiService(
  source: MountTeacherAttemptAiHelpRoutesDeps['formalAiTasks'],
): FormalAiTaskService | undefined {
  return typeof source === 'function' ? source() : source;
}

async function authorizeTeacherAttemptRead(
  c: Context,
  deps: MountTeacherAttemptAiHelpRoutesDeps,
  attemptOrRunId: string,
): Promise<TeacherAttemptAuthResult> {
  const auth = deps.requireTeacher(c);
  if (!auth.ok) {
    const nowIso = deps.clock.nowIso();
    const studentActor = resolveActorFromCookies({
      cookieHeader: c.req.header('cookie'),
      portal: 'student',
      nowIso,
      sessions: {
        findByToken: (token) => deps.sessionStore.findByToken(token, nowIso),
      },
    });
    if (studentActor !== null) {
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

  const service = resolveFormalAiService(deps.formalAiTasks);
  if (!service) {
    return {
      ok: false,
      status: 503,
      error: 'CAPABILITY_UNAVAILABLE',
      message: '正式 AI 任务存储不可用。',
    };
  }

  const anchor = resolveSingleNamespaceRunAnchor(deps.handle, auth.namespaceId, attemptOrRunId);
  if (!anchor) {
    return {
      ok: false,
      status: 404,
      error: 'ATTEMPT_NOT_FOUND',
      message: '作答记录不存在。',
    };
  }

  const db = deps.getDb();
  const hostRow = hasCachedSqliteTable(db, 'host_learning_attempts')
    ? hostAttemptRowSchema
        .optional()
        .parse(
          db
            .prepare(
              'SELECT student_id, submitted_at FROM host_learning_attempts WHERE namespace_id = ? AND run_id = ?',
            )
            .get(auth.namespaceId, anchor.runId),
        )
    : undefined;

  if (hostRow !== undefined) {
    if (hostRow.student_id !== anchor.learnerId) {
      return {
        ok: false,
        status: 404,
        error: 'ATTEMPT_NOT_FOUND',
        message: '作答记录不存在。',
      };
    }
  } else if (isOrphanHostDomainRunSingle(db, auth.namespaceId, anchor)) {
    return {
      ok: false,
      status: 404,
      error: 'ATTEMPT_NOT_FOUND',
      message: '作答记录不存在。',
    };
  }

  if (auth.actor.hostMeta?.['accountKind'] === 'personal') {
    if (hostRow !== undefined && hostRow.submitted_at === null) {
      return {
        ok: false,
        status: 403,
        error: 'FORBIDDEN',
        message: '个人账号在交卷结算并公布前不可查看教师端 AI 求助记录。',
      };
    }
    const viewRes = await deps.handle.app.kernel.engine.getView(auth.actor, anchor.runId);
    if (
      !viewRes.ok ||
      viewRes.value.summary === undefined ||
      !isRunSettled(db, auth.namespaceId, anchor.runId, viewRes.value)
    ) {
      return {
        ok: false,
        status: 403,
        error: 'FORBIDDEN',
        message: '个人账号在交卷结算并公布前不可查看教师端 AI 求助记录。',
      };
    }
  }

  if (deps.authorizeLearningRead) {
    const allowed = await deps.authorizeLearningRead(auth.actor, anchor.runId);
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
    namespaceId: auth.namespaceId,
    teacherActor: auth.actor,
    anchor,
    attemptUuid: runIdToUuid(anchor.runId),
    service,
  };
}

export function mountTeacherAttemptAiHelpRoutes(
  deps: MountTeacherAttemptAiHelpRoutesDeps,
): void {
  const { app } = deps;

  app.get('/api/teacher/attempts/:id/ai-help', async (c) => {
    const attemptParam = (c.req.param('id') ?? '').trim();
    if (!attemptParam) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '缺少作答记录标识。' }, 400);
    }
    const auth = await authorizeTeacherAttemptRead(c, deps, attemptParam);
    if (!auth.ok) {
      return c.json({ ok: false, error: auth.error, message: auth.message }, auth.status);
    }
    const rawQuestionId = c.req.query('questionId');
    const questionIdFilter =
      typeof rawQuestionId === 'string' && rawQuestionId.trim().length > 0
        ? rawQuestionId.trim()
        : null;

    const payload = auth.service.listTeacherAttemptAiHelp({
      namespaceId: auth.namespaceId,
      learnerId: auth.anchor.learnerId as PrincipalId,
      runId: auth.anchor.runId,
      attemptId: auth.attemptUuid,
      questionId: questionIdFilter,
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
    const auth = await authorizeTeacherAttemptRead(c, deps, attemptParam);
    if (!auth.ok) {
      return c.json({ ok: false, error: auth.error, message: auth.message }, auth.status);
    }
    const pngBytes = auth.service.readTeacherAttemptTaskMaterialPng({
      namespaceId: auth.namespaceId,
      learnerId: auth.anchor.learnerId as PrincipalId,
      attemptId: auth.attemptUuid,
      taskId: parsedTaskId.data,
      materialIdOrFile: c.req.param('file') ?? '',
      blobDir: deps.blobDir,
    });
    if (!pngBytes) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '任务材料不存在。' }, 404);
    }
    return pngBytesResponse(pngBytes);
  });
}
