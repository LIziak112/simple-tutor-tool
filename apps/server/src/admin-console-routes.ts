import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { Clock, NamespaceId, PrincipalId } from '@learning-kernel/core';
import {
  STUDENT_SESSION_COOKIE,
  TEACHER_SESSION_COOKIE,
  type RestartableOwnClassKernel,
} from '@ownclass/plugins';
import {
  adminTeacherCreateRequestSchema,
  adminTeacherListQuerySchema,
  adminTeacherResetPasswordRequestSchema,
  adminTeacherUpdateRequestSchema,
  type AdminTeacherSummary,
} from '@tutor/contract';
import { publicHostId, readCookieValue } from './host-crypto-primitives.js';
import { ensureStageCSchema } from './host-stagec-kv.js';
import { hashHostPassword } from './password-auth.js';
import { mountAdminSharedRoutes } from './shared-content-routes.js';
import { SharedContentService } from './shared-content-service.js';
import type { SqliteSessionStore } from './sqlite-session-store.js';

const ADMIN_CONSOLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS host_admin_accounts (
  account_id TEXT PRIMARY KEY,
  granted_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS host_disabled_accounts (
  account_id TEXT PRIMARY KEY,
  disabled_at TEXT NOT NULL
);
`;

const adminConsoleInitializedDbs = new WeakSet<Database.Database>();

export function ensureAdminConsoleSchema(db: Database.Database): void {
  if (adminConsoleInitializedDbs.has(db)) {
    return;
  }
  ensureStageCSchema(db);
  db.exec(ADMIN_CONSOLE_SCHEMA_SQL);
  adminConsoleInitializedDbs.add(db);
}

const adminSettingsPatchSchema = z.object({
  allowRegistration: z.boolean().optional(),
  personalInviteCode: z.string().max(64).optional().nullable(),
  baseUpdatedAt: z.iso.datetime().optional(),
});

function readAdminSettings(db: Database.Database) {
  const row = z
    .object({ value_json: z.string(), updated_at: z.iso.datetime() })
    .optional()
    .parse(
      db
        .prepare(
          `SELECT value_json, updated_at FROM host_kv_prefs
           WHERE namespace_id = '__system__' AND scope_id = '__admin__' AND pref_key = 'settings'`,
        )
        .get(),
    );
  let settings: z.infer<typeof adminSettingsPatchSchema> = {};
  if (row) {
    try {
      settings = adminSettingsPatchSchema.safeParse(JSON.parse(row.value_json)).data ?? {};
    } catch {
      /* Legacy corrupted settings fall back to registration defaults. */
    }
  }
  return {
    allowRegistration: settings.allowRegistration ?? true,
    personalInviteCode: settings.personalInviteCode ?? null,
    updatedAt: row?.updated_at ?? '1970-01-01T00:00:00.000Z',
  };
}

type MountAdminConsoleDeps = {
  readonly app: Hono;
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly sharedDir?: string;
  readonly adminPrincipalIds: ReadonlySet<string>;
  readonly ensurePrincipalsBound?: (
    bindings: readonly { readonly namespaceId: NamespaceId; readonly principalId: PrincipalId }[],
  ) => Promise<void>;
  readonly readJsonBounded: (
    req: Request,
  ) => Promise<
    | { readonly ok: true; readonly data: Record<string, unknown> }
    | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }
  >;
};

export function mountAdminConsoleRoutes(deps: MountAdminConsoleDeps): void {
  const { app, getDb, handle, sessionStore, clock, adminPrincipalIds, readJsonBounded } = deps;
  ensureAdminConsoleSchema(getDb());

  const requireTeacher = (c: { req: { header: (name: string) => string | undefined } }) => {
    const token = readCookieValue(c.req.header('cookie'), TEACHER_SESSION_COOKIE);
    if (!token) return null;
    const sess = sessionStore.findByToken(token, clock.nowIso());
    if (!sess || sess.subjectType !== 'teacher') return null;
    return { principalId: sess.subjectId, namespaceId: sess.namespaceId as NamespaceId };
  };

  const requireStudent = (c: { req: { header: (name: string) => string | undefined } }) => {
    const token = readCookieValue(c.req.header('cookie'), STUDENT_SESSION_COOKIE);
    if (!token) return null;
    const sess = sessionStore.findByToken(token, clock.nowIso());
    if (!sess || sess.subjectType !== 'student') return null;
    return { principalId: sess.subjectId, namespaceId: sess.namespaceId as NamespaceId };
  };

  const isAdminPrincipal = (accountId: string): boolean => {
    if (adminPrincipalIds.has(accountId)) return true;
    return Boolean(getDb().prepare('SELECT 1 FROM host_admin_accounts WHERE account_id = ?').get(accountId));
  };

  const requireAdmin = (c: { req: { header: (name: string) => string | undefined } }) => {
    const t = requireTeacher(c);
    if (!t) return null;
    if (!isAdminPrincipal(t.principalId)) return null;
    return t;
  };

  const adminShared = new SharedContentService(getDb, clock, deps.sharedDir);

  app.get('/api/admin/overview', (c) => {
    const auth = requireAdmin(c);
    if (!auth) return c.json({ ok: false, error: 'ADMIN_ONLY', message: '需要系统管理员权限。' }, 403);
    const db = getDb();
    const teacherCount =
      (db.prepare("SELECT COUNT(1) AS cnt FROM host_accounts WHERE role = 'teacher'").get() as { cnt: number })?.cnt ?? 0;
    const disabledCount =
      (db.prepare('SELECT COUNT(1) AS cnt FROM host_disabled_accounts').get() as { cnt: number })?.cnt ?? 0;
    const studentCount =
      (db.prepare('SELECT COUNT(1) AS cnt FROM host_students').get() as { cnt: number })?.cnt ?? 0;
    const snap = handle.app.kernel.engine.exportPersistenceSnapshot();
    const settings = readAdminSettings(db);
    return c.json({
      ok: true,
      data: {
        teacherCount,
        activeTeacherCount: Math.max(0, teacherCount - disabledCount),
        studentCount,
        attemptCount: snap.runs.length,
        sharedFileCount: adminShared.list(auth.principalId, true).files.length,
        registrationOpen: settings.allowRegistration,
        settingsUpdatedAt: settings.updatedAt,
      },
    });
  });

  const teacherSelect = `
    SELECT a.account_id, a.username, a.created_at, d.disabled_at, adm.account_id AS admin_id,
           kv.value_json AS account_kind_json,
           (SELECT COUNT(*) FROM host_students s WHERE s.namespace_id = a.namespace_id) AS student_count
    FROM host_accounts a
    LEFT JOIN host_disabled_accounts d ON a.account_id = d.account_id
    LEFT JOIN host_admin_accounts adm ON a.account_id = adm.account_id
    LEFT JOIN host_kv_prefs kv
      ON kv.namespace_id = a.namespace_id AND kv.scope_id = a.account_id AND kv.pref_key = 'account_kind'
    WHERE a.role = 'teacher'`;
  const teacherRow = z.object({
    account_id: z.string(),
    username: z.string(),
    created_at: z.string(),
    disabled_at: z.string().nullable(),
    admin_id: z.string().nullable(),
    account_kind_json: z.string().nullable(),
    student_count: z.number(),
  });
  const teacherSummary = (row: z.infer<typeof teacherRow>): AdminTeacherSummary => {
    const isPersonal = row.account_kind_json === '"personal"';
    return {
      id: publicHostId(row.account_id),
      loginName: row.username,
      createdAt: row.created_at,
      isAdmin: row.admin_id !== null || adminPrincipalIds.has(row.account_id),
      accountKind: isPersonal ? 'personal' : 'class',
      disabledAt: row.disabled_at,
      studentCount: row.student_count,
    };
  };
  const readTeacher = (db: Database.Database, id: string) => {
    const row = teacherRow.optional().parse(db.prepare(teacherSelect + ' AND a.account_id = ?').get(id));
    return row && teacherSummary(row);
  };
  const resolveTeacherId = (db: Database.Database, id: string): string | undefined => {
    const teacherIds = z.object({ account_id: z.string() });
    const exact = db.prepare("SELECT account_id FROM host_accounts WHERE role = 'teacher' AND account_id = ?").get(id);
    if (exact) return teacherIds.parse(exact).account_id;
    const rows = teacherIds.array().parse(db.prepare("SELECT account_id FROM host_accounts WHERE role = 'teacher'").all());
    return rows.find((row) => publicHostId(row.account_id) === id)?.account_id;
  };
  const activeAdmins = (db: Database.Database) => {
    const rows = z
      .array(z.object({ account_id: z.string(), admin_id: z.string().nullable() }))
      .parse(
        db
          .prepare(
            `SELECT a.account_id, adm.account_id AS admin_id FROM host_accounts a
             LEFT JOIN host_admin_accounts adm ON a.account_id = adm.account_id
             WHERE a.role = 'teacher' AND NOT EXISTS
               (SELECT 1 FROM host_disabled_accounts d WHERE d.account_id = a.account_id)`,
          )
          .all(),
      );
    return rows.filter((row) => row.admin_id !== null || adminPrincipalIds.has(row.account_id)).length;
  };
  const adminDenied = (c: Context) =>
    requireTeacher(c) || requireStudent(c)
      ? c.json({ ok: false, error: 'ADMIN_ONLY', message: '需要系统管理员权限。' }, 403)
      : c.json({ ok: false, error: 'UNAUTHORIZED', message: '请先登录。' }, 401);
  const teacherMissing = (c: Context) =>
    c.json({ ok: false, error: 'TEACHER_NOT_FOUND', message: '教师账号不存在。' }, 404);
  const loginNameConflict = (c: Context) =>
    c.json({ ok: false, error: 'TEACHER_LOGIN_EXISTS', message: '登录名已存在。' }, 409);
  const lastAdmin = (c: Context) =>
    c.json({ ok: false, error: 'LAST_ADMIN', message: '必须保留至少一位活跃管理员。' }, 409);

  app.get('/api/admin/teachers', (c) => {
    if (!requireAdmin(c)) return adminDenied(c);
    const query = adminTeacherListQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '无效的账号状态筛选。' }, 400);
    const { status } = query.data;
    const rows = teacherRow.array().parse(getDb().prepare(teacherSelect + ' ORDER BY a.created_at DESC').all());
    const teachers = rows
      .filter((row) => status === 'all' || (status === 'disabled') === (row.disabled_at !== null))
      .map(teacherSummary);
    return c.json({ ok: true, data: { teachers } });
  });

  mountAdminSharedRoutes({ app, shared: adminShared, resolveAdmin: requireAdmin });

  app.post('/api/admin/teachers', async (c) => {
    if (!requireAdmin(c)) return adminDenied(c);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = adminTeacherCreateRequestSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '教师参数无效。' }, 400);
    const { loginName, password } = parsed.data;
    const db = getDb();
    const outcome = db
      .transaction(
        ():
          | { readonly kind: 'denied' }
          | { readonly kind: 'conflict' }
          | {
              readonly kind: 'created';
              readonly accountId: string;
              readonly namespaceId: string;
              readonly teacher: ReturnType<typeof readTeacher>;
              readonly initialPassword: string | null;
            } => {
          if (!requireAdmin(c)) return { kind: 'denied' };
          if (db.prepare('SELECT 1 FROM host_accounts WHERE username = ?').get(loginName)) return { kind: 'conflict' };

          const accountId = crypto.randomUUID();
          const namespaceId = `ns_${accountId.replace(/-/g, '').slice(0, 16)}`;
          const effectivePassword = password ?? crypto.randomBytes(9).toString('base64url');
          const initialPassword = password === undefined ? effectivePassword : null;
          const salt = crypto.randomBytes(16).toString('hex');
          const pwHash = hashHostPassword(effectivePassword, salt);
          db.prepare(
            `INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at)
             VALUES (?, ?, 'teacher', ?, ?, ?, ?, ?)`,
          ).run(accountId, namespaceId, loginName, salt, pwHash, loginName, clock.nowIso());
          return { kind: 'created', accountId, namespaceId, teacher: readTeacher(db, accountId), initialPassword };
        },
      )
      .immediate();
    if (outcome.kind === 'denied') return adminDenied(c);
    if (outcome.kind === 'conflict') return loginNameConflict(c);
    await deps.ensurePrincipalsBound?.([
      { namespaceId: outcome.namespaceId as NamespaceId, principalId: outcome.accountId as PrincipalId },
    ]);
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, data: { teacher: outcome.teacher, initialPassword: outcome.initialPassword } }, 201);
  });

  app.patch('/api/admin/teachers/:id', async (c) => {
    if (!requireAdmin(c)) return adminDenied(c);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = adminTeacherUpdateRequestSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '教师参数无效。' }, 400);
    const { loginName, isAdmin } = parsed.data;
    const db = getDb();
    return db
      .transaction(() => {
        if (!requireAdmin(c)) return adminDenied(c);
        const id = resolveTeacherId(db, c.req.param('id'));
        if (!id) return teacherMissing(c);
        const target = readTeacher(db, id);
        if (!target) return teacherMissing(c);
        if (isAdmin !== undefined && target.accountKind === 'personal') {
          return c.json({ ok: false, error: 'PERSONAL_ACCOUNT_RESTRICTED', message: '个人账号不能更改管理员权限。' }, 409);
        }
        if (isAdmin === false && target.isAdmin) {
          if (adminPrincipalIds.has(id)) {
            return c.json({ ok: false, error: 'ADMIN_ONLY', message: '不能撤销由主机配置授予的管理员权限。' }, 403);
          }
          if (target.disabledAt === null && activeAdmins(db) <= 1) return lastAdmin(c);
        }
        if (loginName !== undefined && loginName !== target.loginName) {
          if (db.prepare('SELECT 1 FROM host_accounts WHERE username = ?').get(loginName)) return loginNameConflict(c);
          db.prepare('UPDATE host_accounts SET username = ? WHERE account_id = ?').run(loginName, id);
        }
        if (isAdmin === true) {
          db.prepare('INSERT OR IGNORE INTO host_admin_accounts (account_id, granted_at) VALUES (?, ?)').run(
            id,
            clock.nowIso(),
          );
        } else if (isAdmin === false) {
          db.prepare('DELETE FROM host_admin_accounts WHERE account_id = ?').run(id);
        }
        return c.json({ ok: true, data: readTeacher(db, id) });
      })
      .immediate();
  });

  app.post('/api/admin/teachers/:id/reset-password', async (c) => {
    if (!requireAdmin(c)) return adminDenied(c);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = adminTeacherResetPasswordRequestSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '密码参数无效。' }, 400);
    const db = getDb();
    return db
      .transaction(() => {
        if (!requireAdmin(c)) return adminDenied(c);
        const id = resolveTeacherId(db, c.req.param('id'));
        if (!id) return teacherMissing(c);
        if (adminPrincipalIds.has(id)) {
          return c.json(
            { ok: false, error: 'BACKUP_OPERATOR_PASSWORD_PROTECTED', message: '主机配置的备份操作员密码受保护。' },
            403,
          );
        }
        const password = parsed.data.password ?? crypto.randomBytes(9).toString('base64url');
        const salt = crypto.randomBytes(16).toString('hex');
        db.prepare('UPDATE host_accounts SET password_salt = ?, password_hash = ? WHERE account_id = ?').run(
          salt,
          hashHostPassword(password, salt),
          id,
        );
        sessionStore.revokeBySubject('teacher', id);
        const owner = z
          .object({ namespace_id: z.string() })
          .optional()
          .parse(db.prepare('SELECT namespace_id FROM host_accounts WHERE account_id = ?').get(id));
        if (owner && readTeacher(db, id)?.accountKind === 'personal') {
          sessionStore.revokePersonalStudents(owner.namespace_id);
        }
        c.header('Cache-Control', 'no-store');
        return c.json({ ok: true, data: { password } });
      })
      .immediate();
  });

  app.post('/api/admin/teachers/:id/disable', (c) => {
    const db = getDb();
    return db
      .transaction(() => {
        const auth = requireAdmin(c);
        if (!auth) return adminDenied(c);
        const id = resolveTeacherId(db, c.req.param('id'));
        if (!id) return teacherMissing(c);
        if (id === auth.principalId) {
          return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '不能禁用当前登录的管理员账号。' }, 400);
        }
        const target = readTeacher(db, id);
        if (!target) return teacherMissing(c);
        if (target.isAdmin && target.disabledAt === null && activeAdmins(db) <= 1) return lastAdmin(c);
        db.prepare('INSERT OR IGNORE INTO host_disabled_accounts (account_id, disabled_at) VALUES (?, ?)').run(
          id,
          clock.nowIso(),
        );
        sessionStore.revokeBySubject('teacher', id);
        if (target.accountKind === 'personal') {
          const owner = z
            .object({ namespace_id: z.string() })
            .parse(db.prepare('SELECT namespace_id FROM host_accounts WHERE account_id = ?').get(id));
          sessionStore.revokePersonalStudents(owner.namespace_id);
        }
        return c.json({ ok: true, data: readTeacher(db, id) });
      })
      .immediate();
  });

  app.post('/api/admin/teachers/:id/enable', (c) => {
    const db = getDb();
    return db
      .transaction(() => {
        if (!requireAdmin(c)) return adminDenied(c);
        const id = resolveTeacherId(db, c.req.param('id'));
        if (!id) return teacherMissing(c);
        db.prepare('DELETE FROM host_disabled_accounts WHERE account_id = ?').run(id);
        return c.json({ ok: true, data: readTeacher(db, id) });
      })
      .immediate();
  });

  app.get('/api/admin/settings', (c) => {
    const auth = requireAdmin(c);
    if (!auth) return c.json({ ok: false, error: 'FORBIDDEN', message: '需要系统管理员权限。' }, 403);
    const db = getDb();
    return c.json({ ok: true, data: readAdminSettings(db) });
  });

  app.patch('/api/admin/settings', async (c) => {
    const auth = requireAdmin(c);
    if (!auth) return c.json({ ok: false, error: 'FORBIDDEN', message: '需要系统管理员权限。' }, 403);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = adminSettingsPatchSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '设置参数无效。' }, 400);
    const db = getDb();
    return db
      .transaction(() => {
        if (!requireAdmin(c)) return adminDenied(c);
        const current = readAdminSettings(db);
        const { baseUpdatedAt, ...changes } = parsed.data;
        if (baseUpdatedAt !== undefined && baseUpdatedAt !== current.updatedAt) {
          return c.json({ ok: false, error: 'ADMIN_SETTINGS_STALE', message: '系统设置已更新，请刷新后再保存。' }, 409);
        }
        const { updatedAt, ...settings } = current;
        const next = { ...settings, ...changes };
        const nextUpdatedAt = new Date(Math.max(Date.parse(clock.nowIso()), Date.parse(updatedAt) + 1)).toISOString();
        db.prepare(
          `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
           VALUES ('__system__', '__admin__', 'settings', ?, ?)
           ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).run(JSON.stringify(next), nextUpdatedAt);
        return c.json({ ok: true, data: { ...next, updatedAt: nextUpdatedAt } });
      })
      .immediate();
  });
}
