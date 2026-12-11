import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { ActorContext, Clock, NamespaceId, PrincipalId } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import { sharedMemoSchema, studentListDataSchema, studentUpdateRequestSchema } from '@tutor/contract';
import { decryptSecret, encryptSecret, publicStudentId, toUuidLike } from './host-crypto-primitives.js';
import { readHostMemoMetadata } from './host-memo-store.js';
import { ensureStageCSchema, getKvPref, hasCachedSqliteTable, resolveNamespaceStudentId, setKvPref } from './host-stagec-kv.js';
import { MAX_BODY_BYTES, readStreamBoundedBytes } from './http-boundary.js';
import { projectNamespaceRuns } from './kernel-read-projections.js';
import { readHostMemoPresentation } from './memo-media-service.js';
import { hashHostPassword } from './password-auth.js';
import type { SqliteSessionStore } from './sqlite-session-store.js';
import { readStudentLoginSettings } from './student-login-settings.js';

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

const studentCreateSchema = z.object({
  displayName: z.string().trim().min(1).max(64),
  loginName: z.string().trim().min(1).max(64).optional(),
  password: z.string().min(6).max(128).optional(),
  note: z.string().max(500).nullable().optional(),
});

const studentRowSchema = z.object({
  student_id: z.string(),
  display_name: z.string(),
  login_token_hash: z.string(),
  created_at: z.string(),
});

const studentNameRowSchema = z.object({
  student_id: z.string(),
  display_name: z.string(),
});

const sharedMemoListQuerySchema = z.object({ cursor: z.string().min(1).max(512).optional() }).strict();

const sharedMemoListCursorSchema = z
  .object({
    sharedAt: z.string().min(1),
    memoId: z.string().min(1),
  })
  .strict();
type SharedMemoListCursor = z.infer<typeof sharedMemoListCursorSchema>;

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
  return Buffer.from(JSON.stringify({ sharedAt: row.shared_at, memoId: row.memo_id }), 'utf8').toString('base64url');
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
    sourceLabel: metadata.anchor.kind === 'none' ? null : metadata.anchor.label,
  });
}

function formatTeacherStudent(
  db: Database.Database,
  namespaceId: string,
  r: { student_id: string; display_name: string; login_token_hash: string; created_at: string },
) {
  const meta = getKvPref<{
    loginName?: string;
    note?: string | null;
    linkEnabled?: boolean;
    passwordEnabled?: boolean;
    archived?: boolean;
    linkTokenEnc?: string;
  }>(db, namespaceId, r.student_id, 'student_meta', {});
  const legacyLoginName = getKvPref<string | null>(db, namespaceId, r.student_id, 'login_name', null);
  const hasPw = Boolean(
    db.prepare('SELECT 1 FROM host_student_passwords WHERE student_id = ? AND namespace_id = ?').get(r.student_id, namespaceId),
  );
  const decryptedLinkToken = meta.linkTokenEnc ? decryptSecret(meta.linkTokenEnc) : null;
  const linkToken =
    decryptedLinkToken &&
    /^[A-Za-z0-9._~-]{16,128}$/.test(decryptedLinkToken) &&
    sha256Hex(decryptedLinkToken) === r.login_token_hash
      ? decryptedLinkToken
      : null;
  return {
    id: publicStudentId(r.student_id),
    studentId: r.student_id,
    displayName: r.display_name,
    loginName: meta.loginName ?? legacyLoginName ?? r.display_name,
    linkEnabled: meta.linkEnabled !== false,
    passwordEnabled: hasPw ? meta.passwordEnabled !== false : false,
    hasPassword: hasPw,
    linkToken,
    note: meta.note ?? null,
    archived: meta.archived === true,
    createdAt: r.created_at,
  };
}

type TeacherRosterAuth =
  | {
      readonly ok: true;
      readonly actor: ActorContext;
      readonly namespaceId: NamespaceId;
      readonly principalId: PrincipalId;
      readonly isPersonalAccount: boolean;
    }
  | { readonly ok: false };

type MountTeacherRosterDeps = {
  readonly app: Hono;
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly readJsonBounded: (
    req: Request,
  ) => Promise<
    | { readonly ok: true; readonly data: Record<string, unknown> }
    | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }
  >;
  readonly requireTeacher: (c: Context) => TeacherRosterAuth;
  readonly ensurePrincipalsBound?: (
    bindings: readonly { readonly namespaceId: NamespaceId; readonly principalId: PrincipalId }[],
  ) => Promise<void>;
};

export function mountTeacherRosterRoutes(deps: MountTeacherRosterDeps): void {
  const { app, getDb, handle, sessionStore, clock, readJsonBounded, requireTeacher } = deps;
  ensureStageCSchema(getDb());

  app.get('/api/teacher/students', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const db = getDb();
    const includeArchived = c.req.query('includeArchived') === 'true';
    const rows = z
      .array(studentRowSchema)
      .parse(
        db
          .prepare('SELECT student_id, display_name, login_token_hash, created_at FROM host_students WHERE namespace_id = ? ORDER BY created_at DESC')
          .all(auth.namespaceId),
      );
    const projection = await projectNamespaceRuns(handle, db, auth.actor);
    const hasLessonSources = hasCachedSqliteTable(db, 'host_course_attempt_sources');
    const lessonRunIds = new Set(
      hasLessonSources
        ? z
            .array(z.object({ run_id: z.string() }))
            .parse(db.prepare('SELECT run_id FROM host_course_attempt_sources WHERE namespace_id = ?').all(auth.namespaceId))
            .map((row) => row.run_id)
        : [],
    );
    const pendingByStudent = new Map<string, number>();
    for (const mark of projection.pendingMarks) {
      if (mark.attempt.hostOrigin === undefined) continue;
      pendingByStudent.set(mark.studentId, (pendingByStudent.get(mark.studentId) ?? 0) + 1);
    }
    const lastActivityByStudent = new Map<string, string>();
    const inProgressLessonByStudent = new Map<string, number>();
    for (const attempt of projection.attempts) {
      if (attempt.hostOrigin === undefined) continue;
      const activityAt = attempt.submittedAt ?? attempt.createdAt;
      const prev = lastActivityByStudent.get(attempt.studentId);
      if (prev === undefined || Date.parse(activityAt) > Date.parse(prev) || (Date.parse(activityAt) === Date.parse(prev) && activityAt > prev)) {
        lastActivityByStudent.set(attempt.studentId, activityAt);
      }
      if (attempt.status === 'draft' && lessonRunIds.has(attempt.runId)) {
        inProgressLessonByStudent.set(attempt.studentId, (inProgressLessonByStudent.get(attempt.studentId) ?? 0) + 1);
      }
    }
    const students = rows
      .map((r) => ({
        ...formatTeacherStudent(db, auth.namespaceId, r),
        lastActivityAt: lastActivityByStudent.get(r.student_id) ?? null,
        pendingCount: pendingByStudent.get(r.student_id) ?? 0,
        inProgressLessonCount: inProgressLessonByStudent.get(r.student_id) ?? 0,
      }))
      .filter((s) => includeArchived || !s.archived)
      .sort((a, b) => {
        if (a.lastActivityAt !== null && b.lastActivityAt === null) return -1;
        if (a.lastActivityAt === null && b.lastActivityAt !== null) return 1;
        if (a.lastActivityAt !== null && b.lastActivityAt !== null) {
          const actDiff = Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt);
          if (actDiff !== 0) return actDiff;
        }
        const createdDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
        if (createdDiff !== 0) return createdDiff;
        return a.id.localeCompare(b.id);
      });
    studentListDataSchema.parse({ students });
    return c.json({ ok: true, data: { students } });
  });

  app.get('/api/teacher/students/:studentId/memos', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) {
      return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    }
    const query = sharedMemoListQuerySchema.safeParse(c.req.query());
    if (!query.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: query.error.message }, 400);
    }
    const db = getDb();
    const sid = resolveNamespaceStudentId(db, auth.namespaceId, c.req.param('studentId'));
    if (!sid) {
      return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' }, 404);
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
            message: error instanceof Error ? error.message : '分享随笔分页游标无效。',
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
          sid,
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
        nextCursor: rows.length > pageSize && last !== undefined ? encodeSharedMemoCursor(last) : null,
      },
    });
  });

  app.post('/api/teacher/students', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    if (auth.isPersonalAccount) {
      return c.json({ ok: false, error: 'PERSONAL_ACCOUNT_RESTRICTED', message: '个人账号不可创建班级学生。' }, 403);
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = studentCreateSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '请输入有效的学生姓名。' }, 400);
    const db = getDb();
    const studentId = crypto.randomUUID();
    const loginToken = `stulnk_${crypto.randomBytes(18).toString('hex')}`;
    const createdAt = clock.nowIso();
    const expiresAt = new Date(Date.parse(createdAt) + 30 * 24 * 3600 * 1000).toISOString();
    const password = parsed.data.password ?? crypto.randomBytes(12).toString('base64url');
    const initialPassword = parsed.data.password === undefined ? password : null;
    const note = parsed.data.note?.trim() || null;
    const salt = crypto.randomBytes(16).toString('hex');
    const pwHash = hashHostPassword(password, salt);
    const linkTokenEnc = encryptSecret(loginToken);
    const student = db
      .transaction(() => {
        const existingLogin = db.prepare('SELECT 1 FROM host_student_passwords WHERE namespace_id = ? AND login_name = ?');
        let loginName = parsed.data.loginName?.trim() || parsed.data.displayName;
        if (existingLogin.get(auth.namespaceId, loginName)) {
          if (parsed.data.loginName) return null;
          loginName = `${loginName.slice(0, 23)}_${crypto.randomBytes(4).toString('hex')}`;
          if (existingLogin.get(auth.namespaceId, loginName)) return null;
        }
        db.prepare(
          'INSERT INTO host_students (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(studentId, auth.namespaceId, parsed.data.displayName, sha256Hex(loginToken), expiresAt, createdAt);
        db.prepare(
          `INSERT INTO host_student_passwords (student_id, namespace_id, login_name, password_salt, password_hash, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(studentId, auth.namespaceId, loginName, salt, pwHash, createdAt);
        setKvPref(db, auth.namespaceId, studentId, 'login_name', loginName, createdAt);
        setKvPref(
          db,
          auth.namespaceId,
          studentId,
          'student_meta',
          { loginName, note, linkEnabled: true, passwordEnabled: true, archived: false, linkTokenEnc },
          createdAt,
        );
        return formatTeacherStudent(db, auth.namespaceId, {
          student_id: studentId,
          display_name: parsed.data.displayName,
          login_token_hash: sha256Hex(loginToken),
          created_at: createdAt,
        });
      })
      .immediate();
    if (!student) return c.json({ ok: false, error: 'LOGIN_NAME_TAKEN', message: '该学生登录名已被占用。' }, 409);
    await deps.ensurePrincipalsBound?.([{ namespaceId: auth.namespaceId, principalId: studentId as PrincipalId }]);
    return c.json(
      {
        ok: true,
        data: {
          student,
          linkToken: loginToken,
          initialPassword,
        },
      },
      201,
    );
  });

  app.patch('/api/teacher/students/:id', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    if (auth.isPersonalAccount) {
      return c.json({ ok: false, error: 'PERSONAL_ACCOUNT_RESTRICTED', message: '个人账号不可修改班级学生档案。' }, 403);
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = studentUpdateRequestSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '学生资料格式不合法。' }, 400);
    const changes = parsed.data;
    const db = getDb();
    const nowIso = clock.nowIso();
    const requestedId = c.req.param('id');
    const outcome = db
      .transaction(
        ():
          | { readonly kind: 'missing' }
          | { readonly kind: 'login_taken' }
          | { readonly kind: 'updated'; readonly data: ReturnType<typeof formatTeacherStudent> } => {
          const sid = resolveNamespaceStudentId(db, auth.namespaceId, requestedId);
          const row = sid
            ? studentRowSchema
                .optional()
                .parse(
                  db
                    .prepare('SELECT student_id, display_name, login_token_hash, created_at FROM host_students WHERE student_id = ? AND namespace_id = ?')
                    .get(sid, auth.namespaceId),
                )
            : undefined;
          if (!sid || !row) return { kind: 'missing' };
          if (changes.loginName !== undefined) {
            const collision = db
              .prepare('SELECT 1 FROM host_student_passwords WHERE namespace_id = ? AND login_name = ? AND student_id <> ?')
              .get(auth.namespaceId, changes.loginName, sid);
            if (collision) return { kind: 'login_taken' };
          }
          const nextDisplayName = changes.displayName ?? row.display_name;
          db.prepare('UPDATE host_students SET display_name = ? WHERE student_id = ? AND namespace_id = ?').run(
            nextDisplayName,
            sid,
            auth.namespaceId,
          );
          const meta = getKvPref<Record<string, unknown>>(db, auth.namespaceId, sid, 'student_meta', {});
          if (changes.loginName !== undefined) {
            db.prepare('UPDATE host_student_passwords SET login_name = ?, updated_at = ? WHERE student_id = ? AND namespace_id = ?').run(
              changes.loginName,
              nowIso,
              sid,
              auth.namespaceId,
            );
            meta['loginName'] = changes.loginName;
            setKvPref(db, auth.namespaceId, sid, 'login_name', changes.loginName, nowIso);
          }
          if (changes.linkEnabled !== undefined) meta['linkEnabled'] = changes.linkEnabled;
          if (changes.passwordEnabled !== undefined) meta['passwordEnabled'] = changes.passwordEnabled;
          if (changes.archived !== undefined) meta['archived'] = changes.archived;
          if (changes.note !== undefined) meta['note'] = changes.note || null;
          setKvPref(db, auth.namespaceId, sid, 'student_meta', meta, nowIso);
          const settings = readStudentLoginSettings(db, auth.namespaceId, sid);
          if (!settings || settings.archived || (!settings.linkEnabled && !settings.passwordEnabled)) {
            sessionStore.revokeBySubject('student', sid);
          }
          return { kind: 'updated', data: formatTeacherStudent(db, auth.namespaceId, { ...row, display_name: nextDisplayName }) };
        },
      )
      .immediate();
    if (outcome.kind === 'missing') return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' }, 404);
    if (outcome.kind === 'login_taken') return c.json({ ok: false, error: 'LOGIN_NAME_TAKEN', message: '登录名已存在。' }, 409);
    return c.json({ ok: true, data: outcome.data });
  });

  app.post('/api/teacher/students/:id/reset-link', (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    if (auth.isPersonalAccount) {
      return c.json({ ok: false, error: 'PERSONAL_ACCOUNT_RESTRICTED', message: '个人账号不可重置班级学生专属链接。' }, 403);
    }
    const db = getDb();
    const requestedId = c.req.param('id');
    const loginToken = `stulnk_${crypto.randomBytes(18).toString('hex')}`;
    const linkTokenEnc = encryptSecret(loginToken);
    const tokenHash = sha256Hex(loginToken);
    const nowIso = clock.nowIso();
    const expiresAt = new Date(Date.parse(nowIso) + 30 * 24 * 3600 * 1000).toISOString();
    const updated = db
      .transaction(() => {
        const sid = resolveNamespaceStudentId(db, auth.namespaceId, requestedId);
        if (!sid) return false;
        const res = db
          .prepare('UPDATE host_students SET login_token_hash = ?, login_token_expires_at = ? WHERE student_id = ? AND namespace_id = ?')
          .run(tokenHash, expiresAt, sid, auth.namespaceId);
        if (res.changes === 0) return false;
        const meta = getKvPref<Record<string, unknown>>(db, auth.namespaceId, sid, 'student_meta', {});
        meta['linkTokenEnc'] = linkTokenEnc;
        setKvPref(db, auth.namespaceId, sid, 'student_meta', meta, nowIso);
        sessionStore.revokeBySubject('student', sid);
        return true;
      })
      .immediate();
    if (!updated) return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' }, 404);
    return c.json({ ok: true, data: { linkToken: loginToken } });
  });

  app.post('/api/teacher/students/:id/reset-password', async (c) => {
    const auth = requireTeacher(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    if (auth.isPersonalAccount) {
      return c.json({ ok: false, error: 'PERSONAL_ACCOUNT_RESTRICTED', message: '个人账号不可重置班级学生独立密码。' }, 403);
    }
    let customPassword: string | undefined;
    const ct = (c.req.header('content-type') ?? '').trim().toLowerCase();
    if (ct.length === 0) {
      const raw = await readStreamBoundedBytes(c.req.raw, MAX_BODY_BYTES);
      if (!raw.ok) {
        return c.json({ ok: false, error: 'VALIDATION_FAILED', message: raw.message }, raw.status);
      }
      if (raw.bytes.byteLength > 0) {
        return c.json({ ok: false, error: 'VALIDATION_FAILED', message: 'Content-Type must be application/json.' }, 415);
      }
    } else {
      const body = await readJsonBounded(c.req.raw);
      if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
      const rawPw = body.data['password'];
      if (rawPw !== undefined) {
        if (typeof rawPw !== 'string' || rawPw.length < 6 || rawPw.length > 128) {
          return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '密码长度须为 6～128 个字符。' }, 400);
        }
        customPassword = rawPw;
      }
    }
    const db = getDb();
    const requestedId = c.req.param('id');
    if (!resolveNamespaceStudentId(db, auth.namespaceId, requestedId)) {
      return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' }, 404);
    }
    const password = customPassword ?? crypto.randomBytes(6).toString('hex');
    const salt = crypto.randomBytes(16).toString('hex');
    const pwHash = hashHostPassword(password, salt);
    const nowIso = clock.nowIso();
    try {
      const outcome = db
        .transaction(
          ():
            | { readonly kind: 'missing' }
            | { readonly kind: 'ok'; readonly loginName: string } => {
            const sid = resolveNamespaceStudentId(db, auth.namespaceId, requestedId);
            const stu = sid
              ? studentNameRowSchema
                  .optional()
                  .parse(
                    db
                      .prepare('SELECT student_id, display_name FROM host_students WHERE student_id = ? AND namespace_id = ?')
                      .get(sid, auth.namespaceId),
                  )
              : undefined;
            if (!sid || !stu) return { kind: 'missing' };
            const meta = getKvPref<Record<string, unknown>>(db, auth.namespaceId, sid, 'student_meta', {});
            const loginName =
              typeof meta['loginName'] === 'string' && meta['loginName']
                ? meta['loginName']
                : getKvPref<string>(db, auth.namespaceId, sid, 'login_name', stu.display_name);
            db.prepare(
              `INSERT INTO host_student_passwords (student_id, namespace_id, login_name, password_salt, password_hash, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(student_id) DO UPDATE SET login_name = excluded.login_name, password_salt = excluded.password_salt, password_hash = excluded.password_hash, updated_at = excluded.updated_at`,
            ).run(sid, auth.namespaceId, loginName, salt, pwHash, nowIso);
            meta['passwordEnabled'] = true;
            setKvPref(db, auth.namespaceId, sid, 'student_meta', meta, nowIso);
            sessionStore.revokeBySubject('student', sid);
            return { kind: 'ok', loginName };
          },
        )
        .immediate();
      if (outcome.kind === 'missing') {
        return c.json({ ok: false, error: 'STUDENT_NOT_FOUND', message: '学生不存在。' }, 404);
      }
      return c.json({ ok: true, data: { loginName: outcome.loginName, password } });
    } catch (err) {
      if (err instanceof Error && err.message.includes('UNIQUE')) {
        return c.json({ ok: false, error: 'LOGIN_NAME_TAKEN', message: '该学生登录名已被占用，请先修改登录名后再重置密码。' }, 409);
      }
      throw err;
    }
  });
}
