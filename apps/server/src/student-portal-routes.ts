import { mountStudentAiTaskRoutes } from './student-ai-task-routes.js';
export { paginateStudentAiTasks } from './student-ai-task-reads.js';
import { mountStudentMemoRoutes } from './student-memo-routes.js';
import { findOwnedMemo, readOwnedMemos } from './student-memo-reads.js';
import { mountStudentMemoShareRoutes } from './student-memo-share-routes.js';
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
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { ActorContext, Clock, NamespaceId, OperationId, PrincipalId, SpecId, SpecVersion } from '@learning-kernel/core';
import { STUDENT_SESSION_COOKIE, type RestartableOwnClassKernel } from '@ownclass/plugins';
import { ensureStageCSchema, getKvPref, setKvPref } from './teacher-portal-routes.js';
import {
  inkProfileUpdateSchema,
  learningContextRequestSchema,
  learningContextSchema,
  inkProfileWriteSchema,
  studentAssignmentListDataSchema,
  studentAttemptContextSchema,
  studentLectureDetailQuerySchema,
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
import { listDecryptedStudentAiConnections } from './advanced-portal-routes.js';
import { readStudentLearning, selectLearningQuestion, studentRecordRows, studentWrongQuestions, studentNotebookQuestion, studentQuestionReviewFacts, type AuthorizeLearningRead } from './student-learning-reads.js';
import {
  studentRecordsQuerySchema,
  lessonRestartRequestSchema,
  studentQuestionReviewFactsSchema,
  studentQuestionReviewFactWriteSchema,
  wrongQuestionsQuerySchema,
} from '@tutor/contract';
import type { SqliteSessionStore } from './sqlite-session-store.js';
import { CourseLearningError, CourseLearningService } from './course-learning-service.js';
import type { FormalAiTaskService } from './formal-ai-task-service.js';
import type { HostMemoDurabilityStore } from './host-memo-store.js';
import type { HostMemoService } from './host-memo-service.js';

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

const courseAttemptRequestSchema = z.object({}).strict();
const courseAttemptRunRequestSchema = z.object({
  runId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
}).strict();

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
    authorityStore,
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

  const studentActor = (c: Context) => {
    const auth = requireStudent(c);
    return auth.ok ? auth.actor : null;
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

  mountStudentMemoRoutes(deps, studentActor);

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
    const memos = readOwnedMemos(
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
      const existing = findOwnedMemo(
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

  mountStudentMemoShareRoutes({
    app, getDb, clock, readJsonBounded, studentActor,
    findOwnedMemoId: (db, actor, publicId) =>
      findOwnedMemo(db, actor.namespaceId, actor.principalId, publicId)?.row.memo_id,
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

  mountStudentAiTaskRoutes(deps, studentActor);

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
    studentActor,
  });

  return courseLearning;
}
