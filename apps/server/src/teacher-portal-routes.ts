import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { ActorContext, Clock, NamespaceId, PrincipalId } from '@learning-kernel/core';
import { TEACHER_SESSION_COOKIE, type RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  analyticsQuerySchema,
  capabilityProfileSchema,
  courseDetailDataSchema,
  courseItemUpdateRequestSchema,
  courseOrderSchema,
  courseStudentViewQuerySchema,
  exportCsvQuerySchema,
  learningPackExportRequestSchema,
  pendingMarkListQuerySchema,
  questionReviewQuerySchema,
  teacherAttemptListQuerySchema,
  teacherPracticeFeedbackSettingsSchema,
} from '@tutor/contract';
import { mountAiPolicyRoutes } from './ai-policy-service.js';
import {
  buildAnalyticsOverview,
  buildAnalyticsQuestions,
  buildAnalyticsStudent,
  buildPendingMarkCards,
  buildQuestionReview,
  buildTeacherAttemptCards,
  buildTeacherAttemptDetail,
} from './contract-dto-builders.js';
import { CourseLearningError, type CourseLearningService, courseDirectoryOrderSql } from './course-learning-service.js';
import { buildAiPromptSettings, saveAiPromptSettings } from './host-account-preferences.js';
import { CourseCatalogError, HostCourseCatalogService } from './host-course-catalog-service.js';
import { decryptSecret, encryptSecret, escapeCsvCell, publicStudentId, readCookieValue, toUuidLike } from './host-crypto-primitives.js';
import { HostLibraryService } from './host-library-service.js';
import type { HostMediaService } from './host-media-service.js';
import { ensureStageCSchema, getKvPref, setKvPref } from './host-stagec-kv.js';
import { prepareLearningPack } from './learning-pack-export.js';
import { createLearningPackZip } from './learning-pack-zip.js';
import { mountPortalDeviceInkRoutes } from './portal-device-ink-routes.js';
import { mountTeacherSharedRoutes } from './shared-content-routes.js';
import { ContentImportService, SharedContentService } from './shared-content-service.js';
import type { SqliteSessionStore } from './sqlite-session-store.js';
import { mountTeacherLibraryRoutes } from './teacher-library-routes.js';
import { mountTeacherRosterRoutes } from './teacher-roster-routes.js';

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

const courseCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    title: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(1000).nullable().optional(),
    order: courseOrderSchema.optional(),
  })
  .refine((v) => Boolean(v.name || v.title), '请输入有效的课程名称。');

type MountTeacherPortalDeps = {
  readonly app: Hono;
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly blobDir: string;
  readonly sharedDir?: string;
  readonly imports: ContentImportService;
  readonly media: HostMediaService;
  readonly courseLearning: () => CourseLearningService;
  readonly readJsonBounded: (
    req: Request,
  ) => Promise<
    | { readonly ok: true; readonly data: Record<string, unknown> }
    | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }
  >;
};

export function mountTeacherPortalRoutes(deps: MountTeacherPortalDeps): void {
  const { app, getDb, handle, sessionStore, clock, blobDir, readJsonBounded } = deps;
  ensureStageCSchema(getDb());

  const requireTeacher = (
    c: { req: { header: (name: string) => string | undefined } },
  ):
    | {
        readonly ok: true;
        readonly actor: ActorContext;
        readonly namespaceId: NamespaceId;
        readonly principalId: PrincipalId;
        readonly token: string;
        readonly isPersonalAccount: boolean;
      }
    | { readonly ok: false } => {
    const token = readCookieValue(c.req.header('cookie'), TEACHER_SESSION_COOKIE);
    if (!token) return { ok: false };
    const sess = sessionStore.findByToken(token, clock.nowIso());
    if (!sess || sess.subjectType !== 'teacher') return { ok: false };
    const namespaceId = sess.namespaceId as NamespaceId;
    const principalId = sess.subjectId as PrincipalId;
    return {
      ok: true,
      namespaceId,
      principalId,
      token,
      isPersonalAccount: sess.isPersonalAccount === true,
      actor: {
        namespaceId,
        principalId,
        principalKind: 'human',
        auditPurpose: 'instruction',
        hostMeta: { role: 'teacher', ...(sess.isPersonalAccount ? { accountKind: 'personal' } : {}) },
      },
    };
  };

  const shared = new SharedContentService(getDb, clock, deps.sharedDir);
  const courseCatalog = new HostCourseCatalogService(getDb, clock);
  const resolveTeacher = (c: Context) => {
    const auth = requireTeacher(c);
    return auth.ok ? auth.actor : null;
  };
  mountTeacherLibraryRoutes({
    app,
    library: new HostLibraryService(getDb, clock),
    courses: courseCatalog,
    shared,
    imports: deps.imports,
    media: deps.media,
    clock,
    readJsonBounded,
    resolveTeacher,
  });
  mountTeacherSharedRoutes({ app, shared, imports: deps.imports, readJsonBounded, resolveTeacher });

  app.get('/api/teacher/courses', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const wantArchived = c.req.query('archived') === 'true';
    const rows = db
      .prepare(
        `SELECT course_id, title, description, created_at, sort_order FROM host_courses c WHERE namespace_id = ? ORDER BY ${courseDirectoryOrderSql}`,
      )
      .all(auth.namespaceId) as Array<{
      course_id: string;
      title: string;
      description: string;
      created_at: string;
      sort_order: number;
    }>;
    const courses = rows
      .map((r) => {
        const meta = getKvPref<{ archivedAt?: string | null }>(db, auth.namespaceId, r.course_id, 'course_meta', {});
        const archivedAt = typeof meta.archivedAt === 'string' ? meta.archivedAt : null;
        const memberRows = db
          .prepare('SELECT student_id FROM host_course_members WHERE course_id = ? AND namespace_id = ?')
          .all(r.course_id, auth.namespaceId) as Array<{ student_id: string }>;
        const memberIds = memberRows.map((m) => m.student_id);
        const itemRows = db
          .prepare('SELECT visible FROM host_course_items WHERE course_id = ? AND namespace_id = ?')
          .all(r.course_id, auth.namespaceId) as Array<{ visible: number }>;
        const asgnCnt =
          (
            db
              .prepare('SELECT COUNT(1) AS cnt FROM host_assignments WHERE course_id = ? AND namespace_id = ? AND deleted_at IS NULL')
              .get(r.course_id, auth.namespaceId) as { cnt: number }
          )?.cnt ?? 0;
        return {
          id: toUuidLike(r.course_id),
          courseId: r.course_id,
          name: r.title,
          description: r.description || null,
          archived: archivedAt !== null,
          archivedAt,
          order: r.sort_order,
          examType: null,
          reviewTemplateId: null,
          memberCount: memberIds.length,
          memberIds,
          itemCount: itemRows.length,
          visibleItemCount: itemRows.filter((i) => i.visible === 1).length,
          hasAttempts: asgnCnt > 0,
          createdAt: r.created_at,
        };
      })
      .filter((cItem) => (wantArchived ? cItem.archived : !cItem.archived));
    return c.json({ ok: true, data: { courses } });
  });

  app.post('/api/teacher/courses', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = courseCreateSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '请输入有效的课程名称。' }, 400);
    const courseName = (parsed.data.title ?? parsed.data.name ?? '').trim();
    const db = getDb();
    ensureStageCSchema(db);
    const id = crypto.randomUUID();
    const createdAt = clock.nowIso();
    const order = parsed.data.order ?? 0;
    db.prepare(
      'INSERT INTO host_courses (course_id, namespace_id, title, description, created_at, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, auth.namespaceId, courseName, parsed.data.description ?? '', createdAt, order);
    return c.json(
      {
        ok: true,
        data: {
          id,
          title: courseName,
          name: courseName,
          description: parsed.data.description ?? null,
          archived: false,
          archivedAt: null,
          order,
          memberCount: 0,
          memberIds: [],
          itemCount: 0,
          visibleItemCount: 0,
          hasAttempts: false,
          examType: null,
          reviewTemplateId: null,
          createdAt,
        },
      },
      201,
    );
  });

  app.patch('/api/teacher/courses/:id', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const db = getDb();
    ensureStageCSchema(db);
    const orderInput = courseOrderSchema.optional().safeParse(body.data['order']);
    if (!orderInput.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '课程顺序必须为非负整数。' }, 400);
    const courseId = c.req.param('id');
    const row = db
      .prepare('SELECT course_id, title, description, created_at, sort_order FROM host_courses WHERE course_id = ? AND namespace_id = ?')
      .get(courseId, auth.namespaceId) as
      | { course_id: string; title: string; description: string; created_at: string; sort_order: number }
      | undefined;
    if (!row) return c.json({ ok: false, error: 'COURSE_NOT_FOUND', message: '课程不存在。' }, 404);
    const nextTitle =
      typeof body.data['title'] === 'string' && body.data['title'].trim()
        ? body.data['title'].trim()
        : typeof body.data['name'] === 'string' && body.data['name'].trim()
          ? body.data['name'].trim()
          : row.title;
    const nextDesc =
      body.data['description'] !== undefined
        ? typeof body.data['description'] === 'string'
          ? body.data['description']
          : ''
        : row.description;
    const order = orderInput.data ?? row.sort_order;
    db.prepare('UPDATE host_courses SET title = ?, description = ?, sort_order = ? WHERE course_id = ? AND namespace_id = ?').run(
      nextTitle,
      nextDesc,
      order,
      courseId,
      auth.namespaceId,
    );
    const meta = getKvPref<{ archivedAt?: string | null }>(db, auth.namespaceId, courseId, 'course_meta', {});
    let archivedAt = typeof meta.archivedAt === 'string' ? meta.archivedAt : null;
    if (typeof body.data['archived'] === 'boolean') {
      archivedAt = body.data['archived'] ? clock.nowIso() : null;
      setKvPref(db, auth.namespaceId, courseId, 'course_meta', { ...meta, archivedAt }, clock.nowIso());
    }
    const memberRows = db
      .prepare('SELECT student_id FROM host_course_members WHERE course_id = ? AND namespace_id = ?')
      .all(courseId, auth.namespaceId) as Array<{ student_id: string }>;
    return c.json({
      ok: true,
      data: {
        id: courseId,
        title: nextTitle,
        name: nextTitle,
        description: nextDesc || null,
        archived: archivedAt !== null,
        archivedAt,
        order,
        memberCount: memberRows.length,
        memberIds: memberRows.map((m) => m.student_id),
        itemCount: 0,
        visibleItemCount: 0,
        hasAttempts: false,
        createdAt: row.created_at,
      },
    });
  });

  const courseById = (db: Database.Database, namespaceId: string, courseId: string) =>
    z
      .object({
        course_id: z.uuid(),
        title: z.string(),
        description: z.string(),
        created_at: z.string(),
        sort_order: z.number(),
      })
      .optional()
      .parse(
        db
          .prepare('SELECT course_id,title,description,created_at,sort_order FROM host_courses WHERE namespace_id=? AND course_id=?')
          .get(namespaceId, courseId),
      );
  const courseMembers = (db: Database.Database, namespaceId: string, courseId: string) =>
    z
      .array(z.object({ student_id: z.string(), display_name: z.string(), added_at: z.string() }))
      .parse(
        db
          .prepare(
            `SELECT m.student_id,s.display_name,m.added_at FROM host_course_members m
             JOIN host_students s ON s.namespace_id=m.namespace_id AND s.student_id=m.student_id
             WHERE m.namespace_id=? AND m.course_id=? ORDER BY s.display_name,s.student_id`,
          )
          .all(namespaceId, courseId),
      )
      .map((row) => ({
        studentId: publicStudentId(row.student_id),
        displayName: row.display_name,
        joinedAt: row.added_at,
        archived: getKvPref<{ archived?: boolean }>(db, namespaceId, row.student_id, 'student_meta', {}).archived === true,
      }));
  const hasCourseWork = (db: Database.Database, namespaceId: string, courseId: string) =>
    Boolean(
      db
        .prepare(
          `SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND course_id=? AND source_type='course'
           UNION ALL SELECT 1 FROM host_assignments WHERE namespace_id=? AND course_id=? AND deleted_at IS NULL LIMIT 1`,
        )
        .get(namespaceId, courseId, namespaceId, courseId),
    );

  app.get('/api/teacher/courses/:id', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    const courseId = c.req.param('id');
    const row = courseById(db, auth.namespaceId, courseId);
    if (!row) return c.json({ ok: false, error: 'COURSE_NOT_FOUND', message: '课程不存在。' }, 404);
    const meta = getKvPref<{ archivedAt?: string | null }>(db, auth.namespaceId, courseId, 'course_meta', {});
    const archivedAt = meta.archivedAt ?? null;
    const data = courseDetailDataSchema.parse({
      id: courseId,
      name: row.title,
      description: row.description || null,
      archived: archivedAt !== null,
      archivedAt,
      order: row.sort_order,
      hasAttempts: hasCourseWork(db, auth.namespaceId, courseId),
      items: deps.courseLearning().teacherCatalog(auth.namespaceId, courseId),
      members: courseMembers(db, auth.namespaceId, courseId),
      createdAt: row.created_at,
    });
    return c.json({ ok: true, data });
  });

  app.get('/api/teacher/courses/:id/progress', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    const courseId = c.req.param('id');
    if (!courseById(db, auth.namespaceId, courseId)) {
      return c.json({ ok: false, error: 'COURSE_NOT_FOUND', message: '课程不存在。' }, 404);
    }
    const data = await deps.courseLearning().teacherProgress(auth.actor, courseId, courseMembers(db, auth.namespaceId, courseId));
    return c.json({ ok: true, data });
  });

  app.get('/api/teacher/courses/:id/student-view', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const parsed = courseStudentViewQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '请选择有效的学生。' }, 400);
    const students = z
      .array(z.object({ student_id: z.string(), display_name: z.string() }))
      .parse(getDb().prepare('SELECT student_id,display_name FROM host_students WHERE namespace_id=?').all(auth.namespaceId));
    const student = students.find((row) => publicStudentId(row.student_id) === parsed.data.studentId);
    if (!student) return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' }, 404);
    const data = deps.courseLearning().teacherStudentView(auth.namespaceId, c.req.param('id'), student.student_id, student.display_name);
    if (!data) return c.json({ ok: false, error: 'COURSE_NOT_FOUND', message: '课程不存在。' }, 404);
    return c.json({ ok: true, data });
  });

  app.delete('/api/teacher/courses/:id', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const courseId = c.req.param('id');
    db.transaction(() => {
      db.prepare('DELETE FROM host_course_members WHERE course_id = ? AND namespace_id = ?').run(courseId, auth.namespaceId);
      db.prepare('DELETE FROM host_course_items WHERE course_id = ? AND namespace_id = ?').run(courseId, auth.namespaceId);
      db.prepare('DELETE FROM host_courses WHERE course_id = ? AND namespace_id = ?').run(courseId, auth.namespaceId);
    }).immediate();
    return c.json({ ok: true, data: null });
  });

  app.post('/api/teacher/courses/:id/members', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const ids = Array.isArray(body.data['studentIds'])
      ? body.data['studentIds'].filter((x): x is string => typeof x === 'string')
      : [];
    const db = getDb();
    ensureStageCSchema(db);
    const courseId = c.req.param('id');
    return db
      .transaction(() => {
        const ownsCourse = db.prepare('SELECT 1 FROM host_courses WHERE course_id = ? AND namespace_id = ?').get(courseId, auth.namespaceId);
        if (!ownsCourse) return c.json({ ok: false, error: 'COURSE_NOT_FOUND', message: '课程不存在。' }, 404);
        for (const sid of ids) {
          const ownsStudent = db
            .prepare('SELECT 1 FROM host_students WHERE student_id = ? AND namespace_id = ?')
            .get(sid, auth.namespaceId);
          if (!ownsStudent) return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '包含不存在或非本租户的学生。' }, 404);
        }
        const nowIso = clock.nowIso();
        const stmt = db.prepare('INSERT OR IGNORE INTO host_course_members (course_id, student_id, namespace_id, added_at) VALUES (?, ?, ?, ?)');
        for (const sid of ids) stmt.run(courseId, sid, auth.namespaceId, nowIso);
        return c.json({ ok: true, data: null });
      })
      .immediate();
  });

  app.delete('/api/teacher/courses/:id/members', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const ids = Array.isArray(body.data['studentIds'])
      ? body.data['studentIds'].filter((x): x is string => typeof x === 'string')
      : [];
    const db = getDb();
    const stmt = db.prepare('DELETE FROM host_course_members WHERE course_id = ? AND student_id = ? AND namespace_id = ?');
    for (const sid of ids) stmt.run(c.req.param('id'), sid, auth.namespaceId);
    return c.json({ ok: true, data: null });
  });

  app.post('/api/teacher/courses/:id/items', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const legacy = !Array.isArray(body.data['items']);
    const input = legacy
      ? {
          items: [
            {
              kind: body.data['itemType'],
              refId: body.data['refId'],
              ...(body.data['itemType'] === 'section' ? { title: body.data['title'] } : {}),
            },
          ],
          visible: true,
        }
      : body.data;
    try {
      const result = courseCatalog.add(auth.actor, c.req.param('id'), input);
      if (legacy) {
        const added = result.added[0];
        if (!added) return c.json({ ok: false, error: 'COURSE_ITEM_EXISTS', message: '资源已在本课程。' }, 409);
        return c.json({ ok: true, data: { ...added, itemType: added.kind, createdAt: clock.nowIso() } }, 201);
      }
      return c.json({ ok: true, data: result }, 201);
    } catch (error) {
      if (error instanceof CourseCatalogError) return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      if (error instanceof z.ZodError) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '目录条目参数无效。' }, 400);
      throw error;
    }
  });

  app.post('/api/teacher/courses/:id/catalog', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    try {
      const result = courseCatalog.command(auth.actor, c.req.param('id'), body.data);
      return c.json({ ok: true, data: result }, 'id' in result ? 201 : 200);
    } catch (error) {
      if (error instanceof CourseCatalogError) return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      if (error instanceof z.ZodError) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '目录操作参数无效。' }, 400);
      throw error;
    }
  });

  app.put('/api/teacher/courses/:id/items/order', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = z.array(z.string().min(1)).safeParse(body.data['ids']);
    if (!parsed.success || new Set(parsed.data).size !== parsed.data.length) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '课程目录排序参数无效。' }, 400);
    }
    const db = getDb();
    const courseId = c.req.param('id');
    const applied = db
      .transaction(() => {
        const current = z
          .object({ id: z.string() })
          .array()
          .parse(db.prepare('SELECT id FROM host_course_items WHERE course_id = ? AND namespace_id = ?').all(courseId, auth.namespaceId));
        const valid = new Set(current.map((row) => row.id));
        if (parsed.data.some((id) => !valid.has(id))) return false;
        const stmt = db.prepare('UPDATE host_course_items SET sort_order = ? WHERE id = ? AND course_id = ? AND namespace_id = ?');
        parsed.data.forEach((id, index) => stmt.run(index, id, courseId, auth.namespaceId));
        return true;
      })
      .immediate();
    if (!applied) return c.json({ ok: false, error: 'COURSE_ITEM_NOT_FOUND', message: '目录已更改，请刷新后重试。' }, 409);
    return c.json({ ok: true, data: null });
  });

  app.patch('/api/teacher/course-items/:id', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = courseItemUpdateRequestSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '目录条目参数无效。' }, 400);
    try {
      return c.json({ ok: true, data: deps.courseLearning().updateCatalogItem(auth.actor, c.req.param('id'), parsed.data) });
    } catch (error) {
      if (error instanceof CourseLearningError) return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      throw error;
    }
  });

  app.delete('/api/teacher/course-items/:id', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    getDb().prepare('DELETE FROM host_course_items WHERE id = ? AND namespace_id = ?').run(c.req.param('id'), auth.namespaceId);
    return c.json({ ok: true, data: null });
  });

  mountTeacherRosterRoutes({ app, getDb, sessionStore, clock, readJsonBounded, requireTeacher });

  app.get('/api/teacher/analytics/student/:id', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const query = analyticsQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: query.error.issues[0]?.message }, 400);
    const db = getDb();
    ensureStageCSchema(db);
    const requestedStudentId = c.req.param('id');
    const stu = z
      .array(z.object({ student_id: z.string(), display_name: z.string() }))
      .parse(db.prepare('SELECT student_id, display_name FROM host_students WHERE namespace_id = ?').all(auth.namespaceId))
      .find((s) => s.student_id === requestedStudentId || publicStudentId(s.student_id) === requestedStudentId);
    if (!stu) return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' }, 404);
    const sid = stu.student_id;
    const meta = getKvPref<{ archived?: boolean }>(db, auth.namespaceId, sid, 'student_meta', {});
    const data = await buildAnalyticsStudent(
      handle,
      db,
      auth.actor,
      sid,
      stu.display_name,
      meta.archived === true,
      clock.nowIso(),
      query.data,
    );
    return c.json({ ok: true, data });
  });

  app.get('/api/teacher/students/:id/question-review', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const requestedStudentId = c.req.param('id');
    const stu = z
      .array(z.object({ student_id: z.string() }))
      .parse(db.prepare('SELECT student_id FROM host_students WHERE namespace_id = ?').all(auth.namespaceId))
      .find((s) => s.student_id === requestedStudentId || publicStudentId(s.student_id) === requestedStudentId);
    if (!stu) return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' }, 404);
    const query = questionReviewQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '逐题筛选参数无效。' }, 400);
    const data = await buildQuestionReview(handle, db, auth.actor, stu.student_id, query.data);
    if (data === null) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '请从第一页重新查询。' }, 400);
    return c.json({ ok: true, data });
  });

  app.get('/api/teacher/attempts', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const query = teacherAttemptListQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '逐卷筛选参数无效。' }, 400);
    const data = await buildTeacherAttemptCards(handle, getDb(), auth.actor, query.data);
    return c.json({ ok: true, data });
  });

  app.get('/api/teacher/attempts/:id', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const detail = await buildTeacherAttemptDetail(handle, getDb(), auth.actor, c.req.param('id'));
    if (!detail) return c.json({ ok: false, error: 'ATTEMPT_NOT_FOUND', message: '作答记录不存在。' }, 404);
    return c.json({ ok: true, data: detail });
  });

  app.get('/api/teacher/pending-marks', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const query = pendingMarkListQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '待批筛选参数无效。' }, 400);
    const data = await buildPendingMarkCards(handle, getDb(), auth.actor, query.data);
    return c.json({ ok: true, data });
  });

  app.get('/api/teacher/export/csv', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const query = exportCsvQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '导出筛选参数无效。' }, 400);
    const data = await buildTeacherAttemptCards(handle, getDb(), auth.actor, query.data);
    const lines = [
      'attemptId,studentId,studentName,unitId,status,scoreAuto,scoreFinal,pendingCount,startedAt,submittedAt',
      ...data.attempts.map((a) =>
        [
          escapeCsvCell(a.attemptId),
          escapeCsvCell(a.studentId),
          escapeCsvCell(a.studentName),
          escapeCsvCell(a.unitId ?? ''),
          escapeCsvCell(a.status),
          escapeCsvCell(a.scoreAuto ?? ''),
          escapeCsvCell(a.scoreFinal ?? ''),
          escapeCsvCell(a.pendingCount),
          escapeCsvCell(a.startedAt),
          escapeCsvCell(a.submittedAt ?? ''),
        ].join(','),
      ),
    ];
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', 'attachment; filename="ownclass-attempts.csv"');
    return c.body('\uFEFF' + lines.join('\n'));
  });

  const prepareLearningPackRequest = async (
    request: Request,
    auth: { readonly namespaceId: NamespaceId; readonly principalId: PrincipalId },
  ) => {
    const body = await readJsonBounded(request);
    if (!body.ok) {
      return {
        ok: false as const,
        error: {
          status: body.status,
          code: 'VALIDATION_ERROR' as const,
          message: body.message,
        },
      };
    }
    const parsed = learningPackExportRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return {
        ok: false as const,
        error: {
          status: 400 as const,
          code: 'VALIDATION_ERROR' as const,
          message: parsed.error.issues[0]?.message ?? '学情数据包导出参数无效。',
        },
      };
    }
    return prepareLearningPack({
      handle,
      db: getDb(),
      actor: {
        namespaceId: auth.namespaceId,
        principalId: auth.principalId,
        principalKind: 'human',
        auditPurpose: 'learning-pack-export',
        hostMeta: { role: 'teacher' },
      },
      namespaceId: auth.namespaceId,
      request: parsed.data,
      generatedAt: clock.nowIso(),
      blobDir,
    });
  };

  app.post('/api/teacher/export/learning-pack/preview', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const prepared = await prepareLearningPackRequest(c.req.raw, auth);
    if (!prepared.ok) {
      return c.json({ ok: false, error: prepared.error.code, message: prepared.error.message }, prepared.error.status);
    }
    return c.json({ ok: true, data: prepared.value.preview });
  });

  app.post('/api/teacher/export/learning-pack', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const prepared = await prepareLearningPackRequest(c.req.raw, auth);
    if (!prepared.ok) {
      return c.json({ ok: false, error: prepared.error.code, message: prepared.error.message }, prepared.error.status);
    }
    if (prepared.value.preview.overLimit) {
      return c.json(
        {
          ok: false,
          error: 'EXPORT_TOO_LARGE',
          message: prepared.value.preview.hint ?? '学情数据包超过 50MB 上限，请精简后重试。',
        },
        413,
      );
    }
    const zip = createLearningPackZip(prepared.value.files, prepared.value.generatedAt);
    c.header('Content-Type', 'application/zip');
    c.header('Content-Disposition', 'attachment; filename="ownclass-learning-pack.zip"');
    c.header('Content-Length', String(zip.byteLength));
    c.header('X-Content-Type-Options', 'nosniff');
    const archiveBytes = new Uint8Array(zip.byteLength);
    archiveBytes.set(zip);
    return c.body(archiveBytes.buffer);
  });

  app.get('/api/teacher/analytics/overview', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const query = analyticsQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: query.error.issues[0]?.message }, 400);
    const db = getDb();
    ensureStageCSchema(db);
    return c.json({
      ok: true,
      data: await buildAnalyticsOverview(handle, db, auth.actor, clock.nowIso(), query.data),
    });
  });

  app.get('/api/teacher/analytics/questions', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const query = analyticsQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: query.error.issues[0]?.message }, 400);
    const data = await buildAnalyticsQuestions(handle, getDb(), auth.actor, clock.nowIso(), query.data);
    return c.json({ ok: true, data: { ...data, total: data.questions.length } });
  });

  mountPortalDeviceInkRoutes({
    app,
    portal: 'teacher',
    getDb,
    sessionStore,
    clock,
    readJsonBounded,
    requireAuth: requireTeacher,
  });

  const readPracticeSettings = (db: Database.Database, namespaceId: string) => {
    const fallback = { practiceFeedbackPolicy: null, studentSelfReviewEnabled: false };
    const raw = getKvPref<unknown>(db, namespaceId, '__ns__', 'practice_feedback', fallback);
    const settings = teacherPracticeFeedbackSettingsSchema.safeParse(raw).data ?? fallback;
    const row = z
      .object({ updated_at: z.iso.datetime() })
      .optional()
      .parse(
        db
          .prepare(`SELECT updated_at FROM host_kv_prefs WHERE namespace_id=? AND scope_id='__ns__' AND pref_key='practice_feedback'`)
          .get(namespaceId),
      );
    return { ...settings, updatedAt: row?.updated_at ?? '1970-01-01T00:00:00.000Z' };
  };

  app.get('/api/teacher/settings/practice-feedback', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    return c.json({ ok: true, data: readPracticeSettings(getDb(), auth.namespaceId) });
  });

  app.put('/api/teacher/settings/practice-feedback', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = teacherPracticeFeedbackSettingsSchema
      .partial()
      .omit({ updatedAt: true })
      .extend({ baseUpdatedAt: z.iso.datetime().optional() })
      .safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '练习反馈策略参数无效。' }, 400);
    const { baseUpdatedAt, ...changes } = parsed.data;
    const db = getDb();
    const data = db
      .transaction(() => {
        const { updatedAt, ...settings } = readPracticeSettings(db, auth.namespaceId);
        if (baseUpdatedAt !== undefined && baseUpdatedAt !== updatedAt) return null;
        const next = { ...settings, ...changes };
        const nextUpdatedAt = new Date(Math.max(Date.parse(clock.nowIso()), Date.parse(updatedAt) + 1)).toISOString();
        setKvPref(db, auth.namespaceId, '__ns__', 'practice_feedback', next, nextUpdatedAt);
        return { ...next, updatedAt: nextUpdatedAt };
      })
      .immediate();
    if (!data) return c.json({ ok: false, error: 'PRACTICE_SETTINGS_STALE', message: '练习反馈设置已更新，请刷新后再保存。' }, 409);
    return c.json({ ok: true, data });
  });

  app.get('/api/teacher/settings/capability-profile', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const fallback = { enabledCapabilities: ['steps', 'ink'] as const };
    const raw = getKvPref<unknown>(db, auth.namespaceId, '__ns__', 'capability_profile', fallback);
    const parsed = capabilityProfileSchema.safeParse(raw);
    return c.json({ ok: true, data: parsed.success ? parsed.data : fallback });
  });

  app.put('/api/teacher/settings/capability-profile', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = capabilityProfileSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '辅助作答能力配置无效。' }, 400);
    const db = getDb();
    ensureStageCSchema(db);
    setKvPref(db, auth.namespaceId, '__ns__', 'capability_profile', parsed.data, clock.nowIso());
    return c.json({ ok: true, data: parsed.data });
  });

  mountAiPolicyRoutes({ app, getDb, clock, resolveTeacher, readJsonBounded });

  app.get('/api/teacher/ai/prompts', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    return c.json({ ok: true, data: buildAiPromptSettings(db, auth.namespaceId, '__ns__', 'teacher') });
  });

  app.put('/api/teacher/ai/prompts', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const db = getDb();
    ensureStageCSchema(db);
    const result = saveAiPromptSettings(db, auth.namespaceId, '__ns__', 'teacher', body.data, clock.nowIso());
    if (result === 'invalid') return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '提示词参数无效。' }, 400);
    if (result === 'stale') return c.json({ ok: false, error: 'AI_SETTINGS_STALE', message: '提示词已在其他页面被修改。' }, 409);
    return c.json({ ok: true, data: result });
  });

  app.get('/api/teacher/api-token', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const accountKind = getKvPref<unknown>(db, auth.namespaceId, auth.principalId, 'account_kind', null);
    if (accountKind === 'personal') {
      return c.json({ ok: false, error: 'PERSONAL_ACCOUNT_RESTRICTED', message: '个人账号请使用个人 MCP 连接。' }, 409);
    }
    const meta = getKvPref<{ hash?: string; enc?: string; updatedAt?: string } | null>(
      db,
      auth.namespaceId,
      auth.principalId,
      'api_token',
      null,
    );
    const token = meta?.enc ? decryptSecret(meta.enc) : null;
    return c.json({ ok: true, data: { token, hasToken: Boolean(meta?.hash), updatedAt: meta?.updatedAt ?? null } });
  });

  app.post('/api/teacher/api-token', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const accountKind = getKvPref<unknown>(db, auth.namespaceId, auth.principalId, 'account_kind', null);
    if (accountKind === 'personal') {
      return c.json({ ok: false, error: 'PERSONAL_ACCOUNT_RESTRICTED', message: '个人账号请使用个人 MCP 连接。' }, 409);
    }
    const rawToken = `octok_${crypto.randomBytes(24).toString('base64url')}`;
    const updatedAt = clock.nowIso();
    setKvPref(db, auth.namespaceId, auth.principalId, 'api_token', { hash: sha256Hex(rawToken), enc: encryptSecret(rawToken), updatedAt }, updatedAt);
    return c.json({ ok: true, data: { token: rawToken, updatedAt } });
  });
}
