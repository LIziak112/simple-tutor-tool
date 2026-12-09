import type { Context } from 'hono';
import { z } from 'zod';
import type { ActorContext, NamespaceId, PrincipalId } from '@learning-kernel/core';
import { STUDENT_SESSION_COOKIE } from '@ownclass/plugins';
import {
  attemptTimeLimitMinutesSchema,
  learningContextRequestSchema,
  learningContextSchema,
  lessonRestartRequestSchema,
  practiceWorkflowStartOptionsFields,
  rejectFeedbackModeWithoutVersion,
  rubricReviewSchema,
  studentAttemptContextSchema,
  studentLectureDetailQuerySchema,
  studentQuestionReviewFactsSchema,
  studentQuestionReviewFactWriteSchema,
  studentRecordsQuerySchema,
  wrongQuestionsQuerySchema,
  type Rubric,
} from '@tutor/contract';
import { CourseLearningError } from './course-catalog-projection.js';
import { CourseLearningService } from './course-learning-service.js';
import { readCookieValue, runIdToUuid } from './host-crypto-primitives.js';
import { saveQuestionCorrection, setQuestionFlag } from './host-question-learning.js';
import {
  readRunRubricReviews,
  reconcileRunRubricReviewsFromAiTasks,
  saveFinalRubricReview,
  saveSelfRubricReview,
} from './host-rubric-reviews.js';
import { ensureStageCSchema } from './host-stagec-kv.js';
import { formatSubmittedInk, readSubmittedEvidence } from './host-submitted-evidence.js';
import { mountLectureEventRoutes } from './lecture-event-routes.js';
import { mountPortalDeviceInkRoutes } from './portal-device-ink-routes.js';
import { listDecryptedStudentAiConnections } from './student-ai-connection-service.js';
import { mountStudentAiTaskRoutes } from './student-ai-task-routes.js';
import {
  readStudentLearning,
  selectLearningQuestion,
  studentNotebookQuestion,
  studentQuestionReviewFacts,
  studentRecordRows,
  studentWrongQuestions,
} from './student-learning-reads.js';
import { findOwnedMemo } from './student-memo-reads.js';
import { mountStudentMemoRoutes } from './student-memo-routes.js';
import { mountStudentMemoShareRoutes } from './student-memo-share-routes.js';
import type { MountStudentPortalDeps } from './student-portal-types.js';

const courseAttemptRequestSchema = z.object({}).strict();
const courseAttemptRunRequestSchema = z
  .object({
    runId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
  })
  .strict();
const courseUnitAttemptRequestSchema = z
  .object({
    ...practiceWorkflowStartOptionsFields,
    timeLimitMinutes: attemptTimeLimitMinutesSchema.optional(),
  })
  .strict()
  .superRefine(rejectFeedbackModeWithoutVersion);
const courseUnitRedoRequestSchema = z
  .object({
    runId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
    ...practiceWorkflowStartOptionsFields,
    timeLimitMinutes: attemptTimeLimitMinutesSchema.optional(),
  })
  .strict()
  .superRefine(rejectFeedbackModeWithoutVersion);
const rubricReviewStageSchema = z.enum(['self', 'final']);
const lectureContextRowSchema = z.object({ id: z.string(), title: z.string() });
const courseContextRowSchema = z.object({ course_id: z.string(), title: z.string() });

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
      ? (run) =>
          authorityStore.recordRunOriginErasureSeq({
            ...run,
            nowMs: Date.parse(clock.nowIso()),
          })
      : undefined,
  );
  const requireStudent = (
    c: { req: { header: (name: string) => string | undefined } },
  ):
    | {
        readonly ok: true;
        readonly actor: ActorContext;
        readonly namespaceId: NamespaceId;
        readonly principalId: PrincipalId;
        readonly token: string;
      }
    | { readonly ok: false } => {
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

  app.get('/api/student/courses/:courseId/units/:unitId/landing', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    ensureStageCSchema(getDb());
    c.header('Cache-Control', 'private, no-store');
    try {
      return c.json({
        ok: true,
        data: await courseLearning.unitLanding(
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

  app.post('/api/student/courses/:courseId/units/:unitId/attempt', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    ensureStageCSchema(getDb());
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = courseUnitAttemptRequestSchema.safeParse(body.data);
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
          parsed.data.feedbackMode,
          parsed.data.timeLimitMinutes,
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
    const parsed = courseUnitRedoRequestSchema.safeParse(body.data);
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
          parsed.data.feedbackMode,
          parsed.data.timeLimitMinutes,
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
        data: await courseLearning.submitLesson(auth.actor, c.req.param('id'), query.data.courseId, parsed.data.runId),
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
        data: await courseLearning.redoLesson(auth.actor, c.req.param('id'), query.data.courseId, parsed.data),
      });
    } catch (error) {
      if (error instanceof CourseLearningError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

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
    const found = runs.find((run) => run.record.attemptId === reference.data || run.record.runId === reference.data);
    c.header('Cache-Control', 'private, no-store');
    if (!found) return c.json({ ok: false, error: 'NOT_FOUND', message: '作答不存在或无权访问。' }, 404);
    const db = getDb();
    const questionFacts = [];
    for (const node of found.nodes) {
      if (!node.question || !node.revision) continue;
      const scope = { namespaceId: auth.namespaceId, runId: found.record.runId, nodeId: node.nodeId };
      const evidence = await readSubmittedEvidence(handle, db, scope, node.latest);
      questionFacts.push({
        nodeId: node.nodeId,
        questionId: node.question.id,
        questionKey: node.questionKey,
        questionRevisionId: node.revision,
        ...node.learning,
        ink: formatSubmittedInk(evidence, scope, runIdToUuid),
        inkState: evidence.inkState,
        scratchEvidence: evidence.scratchEvidence,
      });
    }
    const sourceRow =
      found.record.sourceType === 'course'
        ? z
            .object({ lecture_id: z.string().uuid() })
            .optional()
            .parse(
              db
                .prepare('SELECT lecture_id FROM host_course_attempt_sources WHERE namespace_id = ? AND run_id = ?')
                .get(auth.namespaceId, found.record.runId),
            )
        : undefined;
    const lectureId = sourceRow?.lecture_id ?? null;
    return c.json({ ok: true, data: studentAttemptContextSchema.parse({ ...found.record, lectureId, time: found.time, questionFacts }) });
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
    const question = run && studentQuestionReviewFacts(db, auth.namespaceId, run).find((item) => item.nodeId === nodeId);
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

  app.get('/api/student/attempts/:id/rubric', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const db = getDb();
    const [run] = await readStudentLearning(handle, db, auth.actor, authorizeLearningRead, new Set([c.req.param('id')]));
    if (!run) return c.json({ ok: false, error: 'NOT_FOUND', message: '作答不存在或无权访问。' }, 404);
    const rubricByNodeId: Record<string, Rubric> = {};
    for (const node of run.nodes) {
      if (node.projected.active && node.question?.rubric !== undefined) {
        rubricByNodeId[node.nodeId] = node.question.rubric;
      }
    }
    reconcileRunRubricReviewsFromAiTasks({
      db,
      cognitiveStore: deps.cognitiveStore,
      namespaceId: auth.namespaceId,
      learnerOpaqueId: deps.resolveActorOpaqueId?.(auth.actor),
      runId: run.record.runId,
      attemptId: run.record.attemptId,
      rubricByNodeId,
      nowIso: clock.nowIso(),
    });
    const reviews = readRunRubricReviews(db, auth.namespaceId, run.record.runId, rubricByNodeId);
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: z.record(z.string(), rubricReviewSchema).parse(reviews) });
  });

  app.put('/api/student/attempts/:id/rubric/:nodeId', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const { kind: rawStage, ...payload } = body.data;
    const parsedStage = rubricReviewStageSchema.safeParse(rawStage);
    if (!parsedStage.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '量表评定类型无效。' }, 400);
    }
    const db = getDb();
    const [run] = await readStudentLearning(handle, db, auth.actor, authorizeLearningRead, new Set([c.req.param('id')]));
    const nodeId = c.req.param('nodeId');
    const targetNode = run?.nodes.find((item) => item.nodeId === nodeId && item.projected.active && item.question !== null);
    if (!run || !targetNode?.question) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '题目不存在或无权访问。' }, 404);
    }
    const rubric = targetNode.question.rubric;
    if (!rubric) {
      return c.json({ ok: false, error: 'RUBRIC_UNAVAILABLE', message: '该题未配置公开量表。' }, 400);
    }
    if (run.record.submittedAt === null) {
      return c.json({ ok: false, error: 'DRAFT_LOCKED', message: '交卷后方可填写量表评定。' }, 409);
    }
    reconcileRunRubricReviewsFromAiTasks({
      db,
      cognitiveStore: deps.cognitiveStore,
      namespaceId: auth.namespaceId,
      learnerOpaqueId: deps.resolveActorOpaqueId?.(auth.actor),
      runId: run.record.runId,
      attemptId: run.record.attemptId,
      rubricByNodeId: { [nodeId]: rubric },
      nowIso: clock.nowIso(),
    });
    const scope = { namespaceId: auth.namespaceId, runId: run.record.runId, nodeId };
    const saved =
      parsedStage.data === 'self'
        ? saveSelfRubricReview(db, scope, rubric, payload, clock.nowIso())
        : saveFinalRubricReview(db, scope, rubric, payload, clock.nowIso());
    if (!saved.ok) {
      return c.json({ ok: false, error: saved.code, message: saved.message }, saved.status);
    }
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, data: saved.review });
  });

  app.get('/api/student/notebook/questions/:questionId', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const runs = await readStudentLearning(handle, getDb(), auth.actor, deps.authorizeLearningRead);
    c.header('Cache-Control', 'private, no-store');
    const data = await studentNotebookQuestion(handle, getDb(), auth.actor, runs, c.req.param('questionId'));
    return c.json({ ok: true, data });
  });

  mountStudentMemoRoutes(deps, studentActor);
  mountStudentMemoShareRoutes({
    app,
    getDb,
    clock,
    readJsonBounded,
    studentActor,
    findOwnedMemoId: (db, actor, publicId) =>
      findOwnedMemo(db, actor.namespaceId, actor.principalId, publicId)?.row.memo_id,
  });

  mountPortalDeviceInkRoutes({
    app,
    portal: 'student',
    getDb,
    sessionStore,
    clock,
    readJsonBounded,
    requireAuth: requireStudent,
  });

  mountStudentAiTaskRoutes(deps, studentActor);

  app.get('/api/student/ai/connections', (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    return c.json({ ok: true, data: { connections: listDecryptedStudentAiConnections(getDb(), auth.namespaceId, auth.principalId) } });
  });

  app.post('/api/student/learning-context/resolve', async (c) => {
    const auth = requireStudent(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = learningContextRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '学习上下文参数无效。' },
        400,
      );
    }
    const db = getDb();
    const req = parsed.data;
    if (req.kind === 'lecture') {
      const lec = lectureContextRowSchema
        .optional()
        .parse(
          db
            .prepare('SELECT id, title FROM host_library_lectures WHERE id = ? AND namespace_id = ? AND deleted_at IS NULL LIMIT 1')
            .get(req.lectureId, auth.namespaceId),
        );
      if (!lec) {
        return c.json({ ok: false, error: 'NOT_FOUND', message: '讲义不存在或无权访问。' }, 404);
      }
      const courseRow = courseContextRowSchema.optional().parse(
        req.courseId
          ? db
              .prepare(
                `SELECT c.course_id, c.title FROM host_courses c
                 JOIN host_course_members m ON m.course_id = c.course_id AND m.namespace_id = c.namespace_id
                 WHERE c.course_id = ? AND c.namespace_id = ? AND m.student_id = ? LIMIT 1`,
              )
              .get(req.courseId, auth.namespaceId, auth.principalId)
          : db
              .prepare(
                `SELECT c.course_id, c.title FROM host_course_items ci
                 JOIN host_courses c ON c.course_id = ci.course_id AND c.namespace_id = ci.namespace_id
                 JOIN host_course_members m ON m.course_id = c.course_id AND m.namespace_id = c.namespace_id
                 WHERE ci.ref_id = ? AND ci.item_type = 'lecture' AND ci.visible = 1 AND ci.namespace_id = ? AND m.student_id = ?
                 ORDER BY ci.sort_order ASC LIMIT 1`,
              )
              .get(req.lectureId, auth.namespaceId, auth.principalId),
      );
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
    app,
    getDb,
    clock,
    readJsonBounded,
    courseLearning,
    studentActor,
  });

  return courseLearning;
}
