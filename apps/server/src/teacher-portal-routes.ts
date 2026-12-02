/**
 * Stage C: Full Teacher Portal Business Routes (`/api/teacher/*`) on Hono v3 + SQLite + Kernel v2.8
 *
 * Powers every original page inside `TeacherLayout` with zero 404s:
 * - Library (`/t/library`, `/t/import`, `/t/shared`) backed by real `@tutor/md-dsl` + Kernel `compileAndPublish`
 * - Courses (`/t/courses`, `/t/courses/:id`) with members & items
 * - Students (`/t/students`) with hashed expiring link tokens & password reset
 * - Assignments (`/t/assignments`)
 * - Data / Attempts / Pending Marks / Analytics (`/t/data`, `/t/data/pending`, `/t/insights`)
 * - AI Settings, Practice Feedback Settings, Capability Profile, Ink Profiles, API Token, Backup Snapshots
 */
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import { z } from 'zod';
import { ContentImportService, SharedContentService } from './shared-content-service.js';
import { CourseCatalogError, HostCourseCatalogService } from './host-course-catalog-service.js';
import { mountTeacherSharedRoutes } from './shared-content-routes.js';
import type { ActorContext, Clock, NamespaceId, PrincipalId } from '@learning-kernel/core';
import { TEACHER_SESSION_COOKIE, type RestartableOwnClassKernel } from '@ownclass/plugins';
import { CourseLearningError, type CourseLearningService, courseDirectoryOrderSql } from './course-learning-service.js';
import { ensureOuterSchema } from './outer-routes.js';
import { ensureAssignmentSchema } from './assignment-schema.js';
import {
  aiPromptSettingsPutRequestSchema,
  analyticsQuerySchema,
  capabilityProfileSchema,
  courseOrderSchema,
  courseDetailDataSchema,
  courseItemUpdateRequestSchema,
  courseStudentViewQuerySchema,
  inkProfileUpdateSchema,
  inkProfileWriteSchema,
  questionReviewQuerySchema,
  teacherAttemptListQuerySchema,
  exportCsvQuerySchema,
  sharedMemoSchema,
  teacherPracticeFeedbackSettingsSchema,
} from '@tutor/contract';
import { parseDocument } from '@tutor/md-dsl';
import {
  buildAiPromptSettings,
  buildAnalyticsOverview,
  buildAnalyticsQuestions,
  buildAnalyticsStudent,
  buildDeviceList,
  mergeStoredDevices,
  renameStoredDevice,
  revokeStoredDeviceSessions,
  buildPendingMarkCards,
  buildQuestionReview,
  buildTeacherAttemptCards,
  buildTeacherAttemptDetail,
  publicStudentId,
} from './contract-dto-builders.js';
import { decryptSecret, encryptSecret, escapeCsvCell } from './advanced-portal-routes.js';
import { studentUpdateRequestSchema } from '@tutor/contract';
import {
  ensureHostMemoSchema,
  readHostMemoMetadata,
} from './host-memo-store.js';
import { readHostMemoPresentation } from './memo-media-service.js';
import type { SqliteSessionStore } from './sqlite-session-store.js';

export const STAGE_C_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS host_library_folders (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hlf_ns ON host_library_folders(namespace_id);

CREATE TABLE IF NOT EXISTS host_library_units (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  folder_id TEXT,
  spec_id TEXT NOT NULL,
  spec_version TEXT NOT NULL DEFAULT '1.0.0',
  title TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  question_count INTEGER NOT NULL DEFAULT 0,
  markdown TEXT NOT NULL,
  deleted_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hlu_ns ON host_library_units(namespace_id);

CREATE TABLE IF NOT EXISTS host_library_lectures (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  folder_id TEXT,
  kind TEXT NOT NULL DEFAULT 'lecture',
  title TEXT NOT NULL,
  markdown TEXT NOT NULL,
  deleted_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hll_ns ON host_library_lectures(namespace_id);

CREATE TABLE IF NOT EXISTS host_course_members (
  course_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, course_id, student_id)
);

CREATE TABLE IF NOT EXISTS host_course_items (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  item_type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  title TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  visible INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS host_assignments (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  course_id TEXT,
  unit_id TEXT,
  spec_id TEXT NOT NULL,
  spec_version TEXT NOT NULL DEFAULT '1.0.0',
  title TEXT NOT NULL,
  due_at TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ha_ns ON host_assignments(namespace_id);

CREATE TABLE IF NOT EXISTS host_student_passwords (
  student_id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  login_name TEXT NOT NULL UNIQUE,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS host_kv_prefs (
  namespace_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  pref_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, scope_id, pref_key)
);

CREATE TABLE IF NOT EXISTS host_memo_shares (
  namespace_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  memo_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  shared_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, owner_principal_id, memo_id)
);
CREATE INDEX IF NOT EXISTS idx_host_memo_shares_teacher
  ON host_memo_shares(namespace_id, teacher_id, owner_principal_id, shared_at);
`;

export function ensureStageCSchema(db: Database.Database): void {
  ensureOuterSchema(db);
  db.exec(STAGE_C_SCHEMA_SQL);
  ensureHostMemoSchema(db);
  ensureAssignmentSchema(db);
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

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

function toUuidLike(id: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return id;
  const h = sha256Hex(id);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}


export function getKvPref<T>(db: Database.Database, ns: string, scope: string, key: string, fallback: T): T {
  const row = db
    .prepare('SELECT value_json FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?')
    .get(ns, scope, key) as { value_json: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return fallback;
  }
}

export function setKvPref(db: Database.Database, ns: string, scope: string, key: string, value: unknown, nowIso: string): void {
  db.prepare(
    `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(ns, scope, key, JSON.stringify(value), nowIso);
}

const folderNameSchema = z.object({ name: z.string().trim().min(1).max(80) });
const courseCreateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(1000).nullable().optional(),
  order: courseOrderSchema.optional(),
}).refine((v) => Boolean(v.name || v.title), '请输入有效的课程名称。');
const studentCreateSchema = z.object({
  displayName: z.string().trim().min(1).max(64),
  loginName: z.string().trim().min(1).max(64).optional(),
  password: z.string().min(6).max(128).optional(),
  note: z.string().max(500).nullable().optional(),
});
const sharedMemoListQuerySchema = z
  .object({ cursor: z.string().min(1).max(512).optional() })
  .strict();
const sharedMemoListCursorSchema = z
  .object({
    sharedAt: z.string().min(1),
    memoId: z.string().min(1),
  })
  .strict();
type SharedMemoListCursor = z.infer<typeof sharedMemoListCursorSchema>;
const sharedMemoStudentRowSchema = z.object({ student_id: z.string().min(1) }).strict();
const sharedTextMemoRowSchema = z
  .object({
    memo_id: z.string().min(1),
    content: z.string(),
    tags_json: z.string(),
    created_at: z.string().min(1),
    memo_seq: z.number().int().positive(),
    recorded_at_utc: z.string().min(1),
    shared_at: z.string().min(1),
  })
  .strict();

function encodeSharedMemoCursor(row: z.infer<typeof sharedTextMemoRowSchema>): string {
  return Buffer.from(
    JSON.stringify({ sharedAt: row.shared_at, memoId: row.memo_id }),
    'utf8',
  ).toString('base64url');
}

function decodeSharedMemoCursor(cursor: string): SharedMemoListCursor {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new Error('分享随笔分页游标无效。');
  }
  const parsed = sharedMemoListCursorSchema.safeParse(decoded);
  if (!parsed.success) throw new Error('分享随笔分页游标无效。');
  return parsed.data;
}

function formatSharedTextMemo(row: z.infer<typeof sharedTextMemoRowSchema>) {
  const metadata = readHostMemoMetadata(row.tags_json, row.created_at);
  return sharedMemoSchema.parse({
    id: toUuidLike(row.memo_id),
    seq: row.memo_seq,
    ...readHostMemoPresentation(row.tags_json, row.content),
    tags: metadata.tags,
    recordedAt: row.recorded_at_utc,
    sourceLabel:
      metadata.anchor.kind === 'none' ? null : metadata.anchor.label,
  });
}

export interface MountTeacherPortalDeps {
  readonly app: Hono;
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly sharedDir?: string;
  readonly imports: ContentImportService;
  readonly courseLearning: () => CourseLearningService;
  readonly readJsonBounded: (
    req: Request
  ) => Promise<{ readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }>;
}

export function mountTeacherPortalRoutes(deps: MountTeacherPortalDeps): void {
  const { app, getDb, handle, sessionStore, clock, readJsonBounded } = deps;
  ensureStageCSchema(getDb());

  const requireTeacher = (c: { req: { header: (name: string) => string | undefined } }): {
    readonly ok: true;
    readonly actor: ActorContext;
    readonly namespaceId: NamespaceId;
    readonly principalId: PrincipalId;
  } | { readonly ok: false } => {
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
      actor: {
        namespaceId,
        principalId,
        principalKind: 'human',
        auditPurpose: 'instruction',
        hostMeta: { role: 'teacher' },
      },
    };
  };

  // ---- Library Folders ----
  app.get('/api/teacher/library/folders', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const rows = db
      .prepare('SELECT id, name, sort_order, created_at FROM host_library_folders WHERE namespace_id = ? ORDER BY sort_order ASC, created_at ASC')
      .all(auth.namespaceId) as Array<{ id: string; name: string; sort_order: number; created_at: string }>;
    return c.json({
      ok: true,
      data: {
        folders: rows.map((r) => ({
          id: r.id,
          name: r.name,
          order: r.sort_order,
          lectureCount: 0,
          unitCount: 0,
          createdAt: r.created_at,
        })),
      },
    });
  });

  app.post('/api/teacher/library/folders', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = folderNameSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '目录名称无效。' }, 400);
    const db = getDb();
    ensureStageCSchema(db);
    const id = crypto.randomUUID();
    const createdAt = clock.nowIso();
    db.prepare('INSERT INTO host_library_folders (id, namespace_id, name, sort_order, created_at) VALUES (?, ?, ?, 0, ?)').run(
      id,
      auth.namespaceId,
      parsed.data.name,
      createdAt
    );
    return c.json({ ok: true, data: { id, name: parsed.data.name, order: 0, lectureCount: 0, unitCount: 0, createdAt } }, 201);
  });

  app.patch('/api/teacher/library/folders/:id', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = folderNameSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '目录名称无效。' }, 400);
    const db = getDb();
    ensureStageCSchema(db);
    db.prepare('UPDATE host_library_folders SET name = ? WHERE id = ? AND namespace_id = ?').run(
      parsed.data.name,
      c.req.param('id'),
      auth.namespaceId
    );
    return c.json({ ok: true, data: { id: c.req.param('id'), name: parsed.data.name, order: 0, lectureCount: 0, unitCount: 0, createdAt: clock.nowIso() } });
  });

  app.delete('/api/teacher/library/folders/:id', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    db.prepare('DELETE FROM host_library_folders WHERE id = ? AND namespace_id = ?').run(c.req.param('id'), auth.namespaceId);
    return c.json({ ok: true, data: null });
  });

  app.post('/api/teacher/library/folders/reorder', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const ids = Array.isArray(body.data['ids']) ? body.data['ids'].filter((x): x is string => typeof x === 'string') : [];
    const db = getDb();
    ensureStageCSchema(db);
    const stmt = db.prepare('UPDATE host_library_folders SET sort_order = ? WHERE id = ? AND namespace_id = ?');
    ids.forEach((id, idx) => stmt.run(idx, id, auth.namespaceId));
    return c.json({ ok: true, data: null });
  });

  // ---- Library Units & Lectures & Content Tree & Shared ----
  app.get('/api/teacher/library/units', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const deleted = c.req.query('deleted') === 'true';
    const folderFilter = c.req.query('folderId');
    const rows = db
      .prepare(
        `SELECT id, folder_id, spec_id, spec_version, title, topic, question_count, markdown, deleted_at, updated_at
         FROM host_library_units WHERE namespace_id = ? AND ${deleted ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL'}
         ORDER BY updated_at DESC`
      )
      .all(auth.namespaceId) as Array<{
      id: string;
      folder_id: string | null;
      spec_id: string;
      spec_version: string;
      title: string;
      topic: string;
      question_count: number;
      markdown: string;
      deleted_at: string | null;
      updated_at: string;
    }>;
    const filteredRows =
      folderFilter === 'none'
        ? rows.filter((r) => r.folder_id === null)
        : folderFilter
          ? rows.filter((r) => r.folder_id === folderFilter)
          : rows;
    return c.json({
      ok: true,
      data: {
        units: filteredRows.map((r) => {
          const parsedDoc = parseDocument(r.markdown || '', { unitId: r.id });
          const qs = parsedDoc.units.flatMap((u) => u.questions).map((q) => ({
            id: q.id,
            type: q.type,
            difficulty: q.difficulty,
            knowledge: q.knowledge,
            version: 1,
          }));
          const typeDist: Record<string, number> = {};
          const knowSet = new Set<string>();
          for (const q of qs) {
            typeDist[q.type] = (typeDist[q.type] ?? 0) + 1;
            for (const k of q.knowledge) knowSet.add(k);
          }
          const courseCount =
            (
              db
                .prepare('SELECT COUNT(DISTINCT course_id) AS cnt FROM host_course_items WHERE namespace_id = ? AND item_type = ? AND ref_id = ?')
                .get(auth.namespaceId, 'unit', r.id) as { cnt: number } | undefined
            )?.cnt ?? 0;
          const assignmentCount =
            (
              db
                .prepare('SELECT COUNT(DISTINCT u.assignment_id) AS cnt FROM host_assignment_units u INNER JOIN host_assignments a ON a.id = u.assignment_id AND a.namespace_id = u.namespace_id WHERE u.namespace_id = ? AND u.unit_id = ? AND a.deleted_at IS NULL')
                .get(auth.namespaceId, r.id) as { cnt: number } | undefined
            )?.cnt ?? 0;
          const effectiveCount = qs.length > 0 ? qs.length : r.question_count;
          return {
            id: r.id,
            specId: r.spec_id,
            specVersion: r.spec_version,
            title: r.title,
            topic: r.topic || null,
            folderId: r.folder_id,
            lectureId: null,
            lectureTitle: null,
            questionCount: effectiveCount,
            typeDistribution: Object.keys(typeDist).length > 0 ? typeDist : effectiveCount > 0 ? { response: effectiveCount } : {},
            knowledge: [...knowSet],
            courseCount,
            assignmentCount,
            questions: qs,
            updatedAt: r.updated_at,
            deletedAt: r.deleted_at,
          };
        }),
      },
    });
  });

  app.get('/api/teacher/library/lectures', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const deleted = c.req.query('deleted') === 'true';
    const rows = db
      .prepare(
        `SELECT id, folder_id, kind, title, deleted_at, updated_at
         FROM host_library_lectures WHERE namespace_id = ? AND ${deleted ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL'}
         ORDER BY updated_at DESC`
      )
      .all(auth.namespaceId) as Array<{
      id: string;
      folder_id: string | null;
      kind: string;
      title: string;
      deleted_at: string | null;
      updated_at: string;
    }>;
    return c.json({
      ok: true,
      data: {
        lectures: rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          title: r.title,
          folderId: r.folder_id,
          updatedAt: r.updated_at,
          deletedAt: r.deleted_at,
          courseCount: 0,
        })),
      },
    });
  });

  app.delete('/api/teacher/units/:id', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    getDb()
      .prepare('UPDATE host_library_units SET deleted_at = ? WHERE id = ? AND namespace_id = ?')
      .run(clock.nowIso(), c.req.param('id'), auth.namespaceId);
    return c.json({ ok: true, data: null });
  });

  app.post('/api/teacher/units/:id/restore', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    getDb()
      .prepare('UPDATE host_library_units SET deleted_at = NULL WHERE id = ? AND namespace_id = ?')
      .run(c.req.param('id'), auth.namespaceId);
    return c.json({ ok: true, data: null });
  });

  app.delete('/api/teacher/units/:id/purge', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    getDb().prepare('DELETE FROM host_library_units WHERE id = ? AND namespace_id = ?').run(c.req.param('id'), auth.namespaceId);
    return c.json({ ok: true, data: null });
  });

  app.get('/api/teacher/content', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    return c.json({ ok: true, data: { courses: [] } });
  });

  mountTeacherSharedRoutes({
    app,
    shared: new SharedContentService(getDb, clock, deps.sharedDir),
    imports: deps.imports,
    readJsonBounded,
    resolveTeacher: c => { const auth = requireTeacher(c); return auth.ok ? auth.actor : null; },
  });

  // ---- Courses CRUD, Catalog & Progress (Teacher) ----
  app.get('/api/teacher/courses', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const wantArchived = c.req.query('archived') === 'true';
    const rows = db
      .prepare(`SELECT course_id, title, description, created_at, sort_order FROM host_courses c WHERE namespace_id = ? ORDER BY ${courseDirectoryOrderSql}`)
      .all(auth.namespaceId) as Array<{ course_id: string; title: string; description: string; created_at: string; sort_order: number }>;
    const courses = rows.map((r) => {
      const meta = getKvPref<{ archivedAt?: string | null }>(db, auth.namespaceId, r.course_id, 'course_meta', {});
      const archivedAt = typeof meta.archivedAt === 'string' ? meta.archivedAt : null;
      const memberRows = db
        .prepare('SELECT student_id FROM host_course_members WHERE course_id = ? AND namespace_id = ?')
        .all(r.course_id, auth.namespaceId) as Array<{ student_id: string }>;
      const memberIds = memberRows.map((m) => m.student_id);
      const itemRows = db
        .prepare('SELECT visible FROM host_course_items WHERE course_id = ? AND namespace_id = ?')
        .all(r.course_id, auth.namespaceId) as Array<{ visible: number }>;
      const asgnCnt = (db.prepare('SELECT COUNT(1) AS cnt FROM host_assignments WHERE course_id = ? AND namespace_id = ? AND deleted_at IS NULL').get(r.course_id, auth.namespaceId) as { cnt: number })?.cnt ?? 0;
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
    }).filter((cItem) => (wantArchived ? cItem.archived : !cItem.archived));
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
    db.prepare('INSERT INTO host_courses (course_id, namespace_id, title, description, created_at, sort_order) VALUES (?, ?, ?, ?, ?, ?)').run(
      id, auth.namespaceId, courseName, parsed.data.description ?? '', createdAt, order
    );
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
      201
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
      .get(courseId, auth.namespaceId) as { course_id: string; title: string; description: string; created_at: string; sort_order: number } | undefined;
    if (!row) return c.json({ ok: false, error: 'COURSE_NOT_FOUND', message: '课程不存在。' }, 404);
    const nextTitle = typeof body.data['title'] === 'string' && body.data['title'].trim()
      ? body.data['title'].trim()
      : typeof body.data['name'] === 'string' && body.data['name'].trim()
        ? body.data['name'].trim()
        : row.title;
    const nextDesc = body.data['description'] !== undefined
      ? (typeof body.data['description'] === 'string' ? body.data['description'] : '')
      : row.description;
    const order = orderInput.data ?? row.sort_order;
    db.prepare('UPDATE host_courses SET title = ?, description = ?, sort_order = ? WHERE course_id = ? AND namespace_id = ?').run(
      nextTitle, nextDesc, order, courseId, auth.namespaceId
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
    z.object({ course_id: z.uuid(), title: z.string(), description: z.string(), created_at: z.string(), sort_order: z.number() }).optional().parse(
      db.prepare('SELECT course_id,title,description,created_at,sort_order FROM host_courses WHERE namespace_id=? AND course_id=?').get(namespaceId, courseId),
    );
  const courseMembers = (db: Database.Database, namespaceId: string, courseId: string) =>
    z.array(z.object({ student_id: z.string(), display_name: z.string(), added_at: z.string() })).parse(db.prepare(
      `SELECT m.student_id,s.display_name,m.added_at FROM host_course_members m
       JOIN host_students s ON s.namespace_id=m.namespace_id AND s.student_id=m.student_id
       WHERE m.namespace_id=? AND m.course_id=? ORDER BY s.display_name,s.student_id`,
    ).all(namespaceId, courseId)).map(row => ({
      studentId: publicStudentId(row.student_id), displayName: row.display_name, joinedAt: row.added_at,
      archived: getKvPref<{ archived?: boolean }>(db, namespaceId, row.student_id, 'student_meta', {}).archived === true,
    }));
  const hasCourseWork = (db: Database.Database, namespaceId: string, courseId: string) => Boolean(db.prepare(
    `SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND course_id=? AND source_type='course'
     UNION ALL SELECT 1 FROM host_assignments WHERE namespace_id=? AND course_id=? AND deleted_at IS NULL LIMIT 1`,
  ).get(namespaceId, courseId, namespaceId, courseId));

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
      id: courseId, name: row.title, description: row.description || null, archived: archivedAt !== null,
      archivedAt, order: row.sort_order, hasAttempts: hasCourseWork(db, auth.namespaceId, courseId),
      items: deps.courseLearning().teacherCatalog(auth.namespaceId, courseId),
      members: courseMembers(db, auth.namespaceId, courseId), createdAt: row.created_at,
    });
    return c.json({ ok: true, data });
  });

  app.get('/api/teacher/courses/:id/progress', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    const courseId = c.req.param('id');
    if (!courseById(db, auth.namespaceId, courseId)) return c.json({ ok: false, error: 'COURSE_NOT_FOUND', message: '课程不存在。' }, 404);
    const data = await deps.courseLearning().teacherProgress(auth.actor, courseId, courseMembers(db, auth.namespaceId, courseId));
    return c.json({ ok: true, data });
  });

  app.get('/api/teacher/courses/:id/student-view', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const parsed = courseStudentViewQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '请选择有效的学生。' }, 400);
    const students = z.array(z.object({ student_id: z.string(), display_name: z.string() })).parse(getDb().prepare(
      'SELECT student_id,display_name FROM host_students WHERE namespace_id=?',
    ).all(auth.namespaceId));
    const student = students.find(row => publicStudentId(row.student_id) === parsed.data.studentId);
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
    db.prepare('DELETE FROM host_course_members WHERE course_id = ? AND namespace_id = ?').run(courseId, auth.namespaceId);
    db.prepare('DELETE FROM host_course_items WHERE course_id = ? AND namespace_id = ?').run(courseId, auth.namespaceId);
    db.prepare('DELETE FROM host_courses WHERE course_id = ? AND namespace_id = ?').run(courseId, auth.namespaceId);
    return c.json({ ok: true, data: null });
  });

  app.post('/api/teacher/courses/:id/members', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const ids = Array.isArray(body.data['studentIds']) ? body.data['studentIds'].filter((x): x is string => typeof x === 'string') : [];
    const db = getDb();
    ensureStageCSchema(db);
    const courseId = c.req.param('id');
    const ownsCourse = db.prepare('SELECT 1 FROM host_courses WHERE course_id = ? AND namespace_id = ?').get(courseId, auth.namespaceId);
    if (!ownsCourse) return c.json({ ok: false, error: 'COURSE_NOT_FOUND', message: '课程不存在。' }, 404);
    for (const sid of ids) {
      const ownsStudent = db.prepare('SELECT 1 FROM host_students WHERE student_id = ? AND namespace_id = ?').get(sid, auth.namespaceId);
      if (!ownsStudent) return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '包含不存在或非本租户的学生。' }, 404);
    }
    const nowIso = clock.nowIso();
    const stmt = db.prepare('INSERT OR IGNORE INTO host_course_members (course_id, student_id, namespace_id, added_at) VALUES (?, ?, ?, ?)');
    for (const sid of ids) stmt.run(courseId, sid, auth.namespaceId, nowIso);
    return c.json({ ok: true, data: null });
  });

  app.delete('/api/teacher/courses/:id/members', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const ids = Array.isArray(body.data['studentIds']) ? body.data['studentIds'].filter((x): x is string => typeof x === 'string') : [];
    const db = getDb();
    const stmt = db.prepare('DELETE FROM host_course_members WHERE course_id = ? AND student_id = ? AND namespace_id = ?');
    for (const sid of ids) stmt.run(c.req.param('id'), sid, auth.namespaceId);
    return c.json({ ok: true, data: null });
  });

  const courseCatalog = new HostCourseCatalogService(getDb, clock);
  app.post('/api/teacher/courses/:id/items', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const legacy = !Array.isArray(body.data['items']);
    const input = legacy ? {
      items: [{ kind: body.data['itemType'], refId: body.data['refId'], ...(body.data['itemType'] === 'section' ? { title: body.data['title'] } : {}) }],
      visible: true,
    } : body.data;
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
    const ids = Array.isArray(body.data['ids']) ? body.data['ids'].filter((x): x is string => typeof x === 'string') : [];
    const stmt = getDb().prepare('UPDATE host_course_items SET sort_order = ? WHERE id = ? AND course_id = ? AND namespace_id = ?');
    ids.forEach((id, idx) => stmt.run(idx, id, c.req.param('id'), auth.namespaceId));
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

  // ---- Students CRUD & Profile Patch (Teacher) ----
  const formatTeacherStudent = (
    db: Database.Database,
    namespaceId: string,
    r: { student_id: string; display_name: string; created_at: string }
  ) => {
    const meta = getKvPref<{
      loginName?: string;
      note?: string | null;
      linkEnabled?: boolean;
      passwordEnabled?: boolean;
      archived?: boolean;
      linkTokenEnc?: string;
    }>(db, namespaceId, r.student_id, 'student_meta', {});
    const legacyLoginName = getKvPref<string | null>(db, namespaceId, r.student_id, 'login_name', null);
    let hasPw = false;
    try {
      hasPw = Boolean(db.prepare('SELECT 1 FROM host_student_passwords WHERE student_id = ? AND namespace_id = ?').get(r.student_id, namespaceId));
    } catch { /* ignore */ }
    const linkToken = meta.linkTokenEnc ? (decryptSecret(meta.linkTokenEnc) ?? '') : '';
    return {
      id: toUuidLike(r.student_id),
      studentId: r.student_id,
      displayName: r.display_name,
      loginName: meta.loginName ?? legacyLoginName ?? r.display_name,
      linkEnabled: meta.linkEnabled !== false,
      passwordEnabled: hasPw ? (meta.passwordEnabled !== false) : false,
      hasPassword: hasPw,
      linkToken: linkToken || `stulnk_${r.student_id.replace(/-/g, '').slice(0, 16)}`,
      note: meta.note ?? null,
      archived: meta.archived === true,
      createdAt: r.created_at,
    };
  };

  app.get('/api/teacher/students', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const includeArchived = c.req.query('includeArchived') === 'true';
    const rows = db
      .prepare('SELECT student_id, display_name, created_at FROM host_students WHERE namespace_id = ? ORDER BY created_at DESC')
      .all(auth.namespaceId) as Array<{ student_id: string; display_name: string; created_at: string }>;
    const students = rows
      .map((r) => formatTeacherStudent(db, auth.namespaceId, r))
      .filter((s) => includeArchived || !s.archived);
    return c.json({ ok: true, data: { students } });
  });

  app.get('/api/teacher/students/:studentId/memos', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' },
        401,
      );
    }
    const query = sharedMemoListQuerySchema.safeParse(c.req.query());
    if (!query.success) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: query.error.message },
        400,
      );
    }
    const db = getDb();
    ensureStageCSchema(db);
    const requestedStudentId = c.req.param('studentId');
    const students = z.array(sharedMemoStudentRowSchema).parse(
      db
        .prepare(
          `SELECT student_id
           FROM host_students
           WHERE namespace_id = ?`,
        )
        .all(auth.namespaceId),
    );
    const student = students.find(
      (candidate) =>
        candidate.student_id === requestedStudentId ||
        publicStudentId(candidate.student_id) === requestedStudentId,
    );
    if (student === undefined) {
      return c.json(
        { ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' },
        404,
      );
    }

    let cursor: SharedMemoListCursor | null = null;
    if (query.data.cursor !== undefined) {
      try {
        cursor = decodeSharedMemoCursor(query.data.cursor);
      } catch (error) {
        return c.json(
          {
            ok: false,
            error: 'VALIDATION_ERROR',
            message:
              error instanceof Error ? error.message : '分享随笔分页游标无效。',
          },
          400,
        );
      }
    }
    const pageSize = 30;
    const rows = z.array(sharedTextMemoRowSchema).parse(
      db
        .prepare(
          `SELECT m.memo_id, m.content, m.tags_json, m.created_at,
                  m.memo_seq, m.recorded_at_utc, s.shared_at
           FROM host_memo_shares s
           INNER JOIN host_memos m
             ON m.namespace_id = s.namespace_id
            AND m.owner_principal_id = s.owner_principal_id
            AND m.memo_id = s.memo_id
           WHERE s.namespace_id = ?
             AND s.owner_principal_id = ?
             AND s.teacher_id = ?
             AND (
               ? IS NULL OR s.shared_at < ? OR
               (s.shared_at = ? AND s.memo_id < ?)
             )
           ORDER BY s.shared_at DESC, s.memo_id DESC
           LIMIT ?`,
        )
        .all(
          auth.namespaceId,
          student.student_id,
          auth.principalId,
          cursor?.sharedAt ?? null,
          cursor?.sharedAt ?? null,
          cursor?.sharedAt ?? null,
          cursor?.memoId ?? null,
          pageSize + 1,
        ),
    );
    const page = rows.slice(0, pageSize);
    const last = page[page.length - 1];
    return c.json({
      ok: true,
      data: {
        memos: page.map((row) => formatSharedTextMemo(row)),
        nextCursor:
          rows.length > pageSize && last !== undefined
            ? encodeSharedMemoCursor(last)
            : null,
      },
    });
  });

  app.post('/api/teacher/students', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = studentCreateSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '请输入有效的学生姓名。' }, 400);
    const db = getDb();
    ensureStageCSchema(db);
    const studentId = crypto.randomUUID();
    const loginToken = `stulnk_${crypto.randomBytes(18).toString('hex')}`;
    const createdAt = clock.nowIso();
    const expiresAt = new Date(Date.parse(createdAt) + 30 * 24 * 3600 * 1000).toISOString();
    let loginName = (parsed.data.loginName && parsed.data.loginName.trim()) ? parsed.data.loginName.trim() : parsed.data.displayName;
    if (!parsed.data.loginName && db.prepare('SELECT 1 FROM host_student_passwords WHERE login_name = ?').get(loginName)) {
      loginName = `${loginName.slice(0, 23)}_${crypto.randomBytes(4).toString('hex')}`;
    }
    const password = parsed.data.password ?? crypto.randomBytes(12).toString('base64url');
    const initialPassword = parsed.data.password === undefined ? password : null;
    const note = parsed.data.note && parsed.data.note.trim() ? parsed.data.note.trim() : null;

    db.prepare(
      'INSERT INTO host_students (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(studentId, auth.namespaceId, parsed.data.displayName, sha256Hex(loginToken), expiresAt, createdAt);

    const salt = crypto.randomBytes(16).toString('hex');
    const pwHash = crypto.scryptSync(password, salt, 64).toString('hex');
    try {
      db.prepare(
        `INSERT INTO host_student_passwords (student_id, namespace_id, login_name, password_salt, password_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(studentId, auth.namespaceId, loginName, salt, pwHash, createdAt);
    } catch (err) {
      if (err instanceof Error && err.message.includes('UNIQUE')) {
        db.prepare('DELETE FROM host_students WHERE student_id = ?').run(studentId);
        return c.json({ ok: false, error: 'LOGIN_NAME_TAKEN', message: '该学生登录名已被占用。' }, 409);
      }
      throw err;
    }

    setKvPref(db, auth.namespaceId, studentId, 'login_name', loginName, createdAt);
    setKvPref(
      db,
      auth.namespaceId,
      studentId,
      'student_meta',
      { loginName, note, linkEnabled: true, passwordEnabled: true, archived: false, linkTokenEnc: encryptSecret(loginToken) },
      createdAt
    );

    const student = formatTeacherStudent(db, auth.namespaceId, { student_id: studentId, display_name: parsed.data.displayName, created_at: createdAt });
    return c.json(
      {
        ok: true,
        data: {
          student,
          linkToken: loginToken,
          initialPassword,
        },
      },
      201
    );
  });

  app.patch('/api/teacher/students/:id', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = studentUpdateRequestSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '学生资料格式不合法。' }, 400);
    const changes = parsed.data;
    const db = getDb();
    ensureStageCSchema(db);
    const sid = c.req.param('id');
    const row = z.object({ student_id: z.string(), display_name: z.string(), created_at: z.string() }).optional().parse(
      db.prepare('SELECT student_id, display_name, created_at FROM host_students WHERE student_id = ? AND namespace_id = ?').get(sid, auth.namespaceId)
    );
    if (!row) return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' }, 404);
    const nowIso = clock.nowIso();
    const nextDisplayName = changes.displayName ?? row.display_name;
    const applied = db.transaction(() => {
      if (changes.loginName !== undefined) {
        const collision = db.prepare('SELECT 1 FROM host_student_passwords WHERE login_name = ? AND student_id <> ?').get(changes.loginName, sid);
        if (collision) return false;
      }
      db.prepare('UPDATE host_students SET display_name = ? WHERE student_id = ? AND namespace_id = ?').run(nextDisplayName, sid, auth.namespaceId);
      const meta = getKvPref<Record<string, unknown>>(db, auth.namespaceId, sid, 'student_meta', {});
      if (changes.loginName !== undefined) {
        db.prepare('UPDATE host_student_passwords SET login_name = ?, updated_at = ? WHERE student_id = ? AND namespace_id = ?').run(changes.loginName, nowIso, sid, auth.namespaceId);
        meta['loginName'] = changes.loginName;
        setKvPref(db, auth.namespaceId, sid, 'login_name', changes.loginName, nowIso);
      }
      if (changes.linkEnabled !== undefined) meta['linkEnabled'] = changes.linkEnabled;
      if (changes.passwordEnabled !== undefined) meta['passwordEnabled'] = changes.passwordEnabled;
      if (changes.archived !== undefined) meta['archived'] = changes.archived;
      if (changes.note !== undefined) meta['note'] = changes.note || null;
      setKvPref(db, auth.namespaceId, sid, 'student_meta', meta, nowIso);
      return true;
    }).immediate();
    if (!applied) return c.json({ ok: false, error: 'LOGIN_NAME_TAKEN', message: '登录名已存在。' }, 409);
    return c.json({ ok: true, data: formatTeacherStudent(db, auth.namespaceId, { ...row, display_name: nextDisplayName }) });
  });

  app.post('/api/teacher/students/:id/reset-link', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const sid = c.req.param('id');
    const loginToken = `stulnk_${crypto.randomBytes(18).toString('hex')}`;
    const nowIso = clock.nowIso();
    const expiresAt = new Date(Date.parse(nowIso) + 30 * 24 * 3600 * 1000).toISOString();
    const res = db.prepare('UPDATE host_students SET login_token_hash = ?, login_token_expires_at = ? WHERE student_id = ? AND namespace_id = ?').run(
      sha256Hex(loginToken), expiresAt, sid, auth.namespaceId
    );
    if (res.changes === 0) return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' }, 404);
    const meta = getKvPref<Record<string, unknown>>(db, auth.namespaceId, sid, 'student_meta', {});
    meta['linkTokenEnc'] = encryptSecret(loginToken);
    setKvPref(db, auth.namespaceId, sid, 'student_meta', meta, nowIso);
    sessionStore.revokeBySubject('student', sid);
    return c.json({ ok: true, data: { linkToken: loginToken } });
  });

  app.post('/api/teacher/students/:id/reset-password', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    let customPassword: string | undefined;
    const ct = (c.req.header('content-type') ?? '').toLowerCase();
    if (ct.includes('application/json')) {
      const body = await readJsonBounded(c.req.raw);
      if (body.ok && typeof body.data['password'] === 'string' && body.data['password'].length >= 6) {
        customPassword = body.data['password'];
      }
    }
    const password = customPassword ?? crypto.randomBytes(6).toString('hex');
    const db = getDb();
    ensureStageCSchema(db);
    const sid = c.req.param('id');
    const stu = db.prepare('SELECT student_id, display_name FROM host_students WHERE student_id = ? AND namespace_id = ?').get(sid, auth.namespaceId) as
      | { student_id: string; display_name: string }
      | undefined;
    if (!stu) return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' }, 404);
    const meta = getKvPref<Record<string, unknown>>(db, auth.namespaceId, sid, 'student_meta', {});
    const loginName = typeof meta['loginName'] === 'string' && meta['loginName']
      ? meta['loginName']
      : getKvPref<string>(db, auth.namespaceId, sid, 'login_name', stu.display_name);
    const salt = crypto.randomBytes(16).toString('hex');
    const pwHash = crypto.scryptSync(password, salt, 64).toString('hex');
    const nowIso = clock.nowIso();
    try {
      db.prepare(
        `INSERT INTO host_student_passwords (student_id, namespace_id, login_name, password_salt, password_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(student_id) DO UPDATE SET login_name = excluded.login_name, password_salt = excluded.password_salt, password_hash = excluded.password_hash, updated_at = excluded.updated_at`
      ).run(sid, auth.namespaceId, loginName, salt, pwHash, nowIso);
    } catch (err) {
      if (err instanceof Error && err.message.includes('UNIQUE')) {
        return c.json({ ok: false, error: 'LOGIN_NAME_TAKEN', message: '该学生登录名已被占用，请先修改登录名后再重置密码。' }, 409);
      }
      throw err;
    }
    meta['passwordEnabled'] = true;
    setKvPref(db, auth.namespaceId, sid, 'student_meta', meta, nowIso);
    sessionStore.revokeBySubject('student', sid);
    return c.json({ ok: true, data: { loginName, password } });
  });

  // ---- Student Detail Analytics, Question Review & Reports (Fixes User #2) ----
  app.get('/api/teacher/analytics/student/:id', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const query = analyticsQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: query.error.issues[0]?.message }, 400);
    const db = getDb();
    ensureStageCSchema(db);
    const requestedStudentId = c.req.param('id');
    const stu = z.array(z.object({ student_id: z.string(), display_name: z.string() }))
      .parse(db.prepare('SELECT student_id, display_name FROM host_students WHERE namespace_id = ?').all(auth.namespaceId))
      .find(s => s.student_id === requestedStudentId || publicStudentId(s.student_id) === requestedStudentId);
    if (!stu) return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' }, 404);
    const sid = stu.student_id;
    const meta = getKvPref<{ archived?: boolean }>(db, auth.namespaceId, sid, 'student_meta', {});
    const data = await buildAnalyticsStudent(handle, db, auth.actor, sid, stu.display_name, meta.archived === true, clock.nowIso(), query.data);
    return c.json({ ok: true, data });
  });

  app.get('/api/teacher/students/:id/question-review', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const requestedStudentId = c.req.param('id');
    const stu = z.array(z.object({ student_id: z.string() }))
      .parse(db.prepare('SELECT student_id FROM host_students WHERE namespace_id = ?').all(auth.namespaceId))
      .find(s => s.student_id === requestedStudentId || publicStudentId(s.student_id) === requestedStudentId);
    if (!stu) return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' }, 404);
    const query = questionReviewQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '逐题筛选参数无效。' }, 400);
    const data = await buildQuestionReview(handle, db, auth.actor, stu.student_id, query.data);
    if (data === null) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '请从第一页重新查询。' }, 400);
    return c.json({ ok: true, data });
  });


  // ---- Data / Attempts / Pending Marks / CSV Export / Analytics (Real Kernel Projections) ----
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
    const data = await buildPendingMarkCards(handle, getDb(), auth.actor, { studentId: c.req.query('studentId') });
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
        ].join(',')
      ),
    ];
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', 'attachment; filename="ownclass-attempts.csv"');
    return c.body('\uFEFF' + lines.join('\n'));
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

  // ---- Devices, Ink Profiles CRUD, Settings, AI Prompts & API Token ----
  app.get('/api/teacher/devices', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    return c.json({ ok: true, data: buildDeviceList(getDb(), auth.namespaceId, auth.principalId, clock.nowIso(), (h) => c.req.header(h)) });
  });

  app.post('/api/teacher/devices/register', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    buildDeviceList(getDb(), auth.namespaceId, auth.principalId, clock.nowIso(), (h) => c.req.header(h));
    return c.json({ ok: true, data: null });
  });

  app.patch('/api/teacher/devices/:id', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const res = renameStoredDevice(getDb(), auth.namespaceId, auth.principalId, c.req.param('id'), body.data, clock.nowIso());
    if (!res.ok) return c.json({ ok: false, error: res.error, message: res.message }, res.status);
    return c.json({ ok: true, data: res.data });
  });

  app.post('/api/teacher/devices/:id/merge', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const res = mergeStoredDevices(getDb(), auth.namespaceId, auth.principalId, c.req.param('id'), body.data, clock.nowIso());
    if (!res.ok) return c.json({ ok: false, error: res.error, message: res.message }, res.status);
    return c.json({ ok: true, data: res.data });
  });

  app.post('/api/teacher/devices/:id/revoke-sessions', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const res = revokeStoredDeviceSessions(getDb(), auth.namespaceId, auth.principalId, c.req.param('id'), clock.nowIso());
    if (!res.ok) return c.json({ ok: false, error: res.error, message: res.message }, res.status);
    return c.json({ ok: true, data: res.data });
  });

  app.post('/api/teacher/devices/unassigned-sessions/revoke', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    return c.json({ ok: true, data: { revoked: 0 } });
  });

  app.get('/api/teacher/ink-profiles', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    return c.json({ ok: true, data: getKvPref(db, auth.namespaceId, auth.principalId, 'ink_profiles', { profiles: [] }) });
  });

  app.post('/api/teacher/ink-profiles', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = inkProfileWriteSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '笔迹预设参数无效。' }, 400);
    const db = getDb();
    ensureStageCSchema(db);
    const cur = getKvPref<{ profiles: Array<Record<string, unknown>> }>(db, auth.namespaceId, auth.principalId, 'ink_profiles', { profiles: [] });
    const profile = { id: crypto.randomUUID(), name: parsed.data.name, config: parsed.data.config, revision: 1, updatedAt: clock.nowIso() };
    setKvPref(db, auth.namespaceId, auth.principalId, 'ink_profiles', { profiles: [...cur.profiles, profile] }, clock.nowIso());
    return c.json({ ok: true, data: profile }, 201);
  });

  app.put('/api/teacher/ink-profiles/:id', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = inkProfileUpdateSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '笔迹预设参数无效。' }, 400);
    const db = getDb();
    ensureStageCSchema(db);
    const cur = getKvPref<{ profiles: Array<Record<string, unknown>> }>(db, auth.namespaceId, auth.principalId, 'ink_profiles', { profiles: [] });
    const idx = cur.profiles.findIndex((p) => p['id'] === c.req.param('id'));
    if (idx < 0) return c.json({ ok: false, error: 'NOT_FOUND', message: '配置不存在。' }, 404);
    const updated = { id: c.req.param('id'), name: parsed.data.name, config: parsed.data.config, revision: parsed.data.revision + 1, updatedAt: clock.nowIso() };
    cur.profiles[idx] = updated;
    setKvPref(db, auth.namespaceId, auth.principalId, 'ink_profiles', cur, clock.nowIso());
    return c.json({ ok: true, data: updated });
  });

  app.delete('/api/teacher/ink-profiles/:id', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const cur = getKvPref<{ profiles: Array<Record<string, unknown>> }>(db, auth.namespaceId, auth.principalId, 'ink_profiles', { profiles: [] });
    setKvPref(db, auth.namespaceId, auth.principalId, 'ink_profiles', { profiles: cur.profiles.filter((p) => p['id'] !== c.req.param('id')) }, clock.nowIso());
    return c.json({ ok: true, data: null });
  });

  app.put('/api/teacher/ink-profiles', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const profiles = Array.isArray(body.data['profiles']) ? body.data['profiles'] : [];
    const db = getDb();
    ensureStageCSchema(db);
    setKvPref(db, auth.namespaceId, auth.principalId, 'ink_profiles', { profiles }, clock.nowIso());
    return c.json({ ok: true, data: { profiles } });
  });

  app.get('/api/teacher/settings/practice-feedback', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const fallback = { practiceFeedbackPolicy: null, studentSelfReviewEnabled: false };
    const raw = getKvPref<unknown>(db, auth.namespaceId, '__ns__', 'practice_feedback', fallback);
    const parsed = teacherPracticeFeedbackSettingsSchema.safeParse(raw);
    return c.json({ ok: true, data: parsed.success ? parsed.data : fallback });
  });

  app.put('/api/teacher/settings/practice-feedback', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const db = getDb();
    ensureStageCSchema(db);
    const fallback = { practiceFeedbackPolicy: null, studentSelfReviewEnabled: false };
    const prevRaw = getKvPref<unknown>(db, auth.namespaceId, '__ns__', 'practice_feedback', fallback);
    const prev = teacherPracticeFeedbackSettingsSchema.safeParse(prevRaw);
    const base = prev.success ? prev.data : fallback;
    const merged = {
      practiceFeedbackPolicy: 'practiceFeedbackPolicy' in body.data ? body.data['practiceFeedbackPolicy'] : base.practiceFeedbackPolicy,
      studentSelfReviewEnabled: typeof body.data['studentSelfReviewEnabled'] === 'boolean' ? body.data['studentSelfReviewEnabled'] : base.studentSelfReviewEnabled,
    };
    const next = teacherPracticeFeedbackSettingsSchema.safeParse(merged);
    if (!next.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '练习反馈策略参数无效。' }, 400);
    setKvPref(db, auth.namespaceId, '__ns__', 'practice_feedback', next.data, clock.nowIso());
    return c.json({ ok: true, data: next.data });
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

  app.get('/api/teacher/ai/settings', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    return c.json({ ok: true, data: getKvPref(db, auth.namespaceId, '__ns__', 'ai_settings', { enabled: false, allowStudentAi: true }) });
  });

  app.put('/api/teacher/ai/settings', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const db = getDb();
    ensureStageCSchema(db);
    setKvPref(db, auth.namespaceId, '__ns__', 'ai_settings', body.data, clock.nowIso());
    return c.json({ ok: true, data: body.data });
  });

  app.get('/api/teacher/ai/prompts', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    return c.json({ ok: true, data: buildAiPromptSettings(db, auth.namespaceId, '__ns__', 'teacher', clock.nowIso()) });
  });

  app.put('/api/teacher/ai/prompts', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const db = getDb();
    ensureStageCSchema(db);
    const nowIso = clock.nowIso();
    const parsed = aiPromptSettingsPutRequestSchema.safeParse(body.data);
    if (parsed.success) {
      const current = getKvPref<Record<string, { body: string; updatedAt: string }>>(db, auth.namespaceId, '__ns__', 'ai_prompts_slots', {});
      for (const u of parsed.data.updates) {
        if (u.body === null) delete current[u.key];
        else current[u.key] = { body: u.body, updatedAt: nowIso };
      }
      setKvPref(db, auth.namespaceId, '__ns__', 'ai_prompts_slots', current, nowIso);
    } else {
      setKvPref(db, auth.namespaceId, '__ns__', 'ai_prompts', body.data, nowIso);
    }
    return c.json({ ok: true, data: buildAiPromptSettings(db, auth.namespaceId, '__ns__', 'teacher', nowIso) });
  });

  app.get('/api/teacher/api-token', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const accountKind = getKvPref<unknown>(db, auth.namespaceId, auth.principalId, 'account_kind', null);
    if (accountKind === 'personal') return c.json({ ok: false, error: 'PERSONAL_ACCOUNT_RESTRICTED', message: '个人账号请使用个人 MCP 连接。' }, 409);
    const meta = getKvPref<{ hash?: string; enc?: string; updatedAt?: string } | null>(db, auth.namespaceId, auth.principalId, 'api_token', null);
    const token = meta?.enc ? decryptSecret(meta.enc) : null;
    return c.json({ ok: true, data: { token, hasToken: Boolean(meta?.hash), updatedAt: meta?.updatedAt ?? null } });
  });

  app.post('/api/teacher/api-token', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    const accountKind = getKvPref<unknown>(db, auth.namespaceId, auth.principalId, 'account_kind', null);
    if (accountKind === 'personal') return c.json({ ok: false, error: 'PERSONAL_ACCOUNT_RESTRICTED', message: '个人账号请使用个人 MCP 连接。' }, 409);
    const rawToken = `octok_${crypto.randomBytes(24).toString('base64url')}`;
    const updatedAt = clock.nowIso();
    setKvPref(db, auth.namespaceId, auth.principalId, 'api_token', { hash: sha256Hex(rawToken), enc: encryptSecret(rawToken), updatedAt }, updatedAt);
    return c.json({ ok: true, data: { token: rawToken, updatedAt } });
  });
}
