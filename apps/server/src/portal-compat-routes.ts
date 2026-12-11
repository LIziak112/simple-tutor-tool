import { publicHostId, publicStudentId, readCookieValue } from './host-crypto-primitives.js';
import { dummyHostPasswordWork, hashHostPassword, verifyHostPassword } from './password-auth.js';
/**
 * Stage A: Original TeacherLayout & StudentLayout Shell Auth Adapter on Hono v3
 *
 * Serves the exact `@tutor/contract` shell/auth endpoints consumed by OwnClass's
 * original `HomePage`, `SetupPage`, `LoginPage`, `RegisterPage`, `TeacherLayout`,
 * `StudentLoginPage`, `StudentLinkLoginPage`, and `StudentLayout`, backed 100% by
 * OwnClass v3 SQLite (`host_accounts`, `host_students`, `SqliteSessionStore`).
 */
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import { z } from 'zod';
import {
  DEVICE_ID_HEADER,
  type PublicSessionSnapshot,
  personalRegisterRequestSchema,
  studentLoginRequestSchema,
  teacherLoginRequestSchema,
  teacherRegisterRequestSchema,
  teacherSetupRequestSchema,
} from '@tutor/contract';
import type { Clock, NamespaceId, PrincipalId } from '@learning-kernel/core';
import {
  STUDENT_SESSION_COOKIE,
  TEACHER_SESSION_COOKIE,
} from '@ownclass/plugins';
import { ensureOuterSchema } from './host-stagec-kv.js';
import { resolveEffectivePublicOrigin } from './http-boundary.js';
import {
  buildLoginRateLimitScopeKey,
  checkLoginRateLimit,
  clearLoginRateLimit,
  extractLoginClientIp,
  extractSocketRemoteAddress,
  isTrustedProxyPeer,
  recordLoginCredentialFailure,
} from './login-rate-limit.js';
import { isAccountDisabled, personalAccountOwner, type SqliteSessionStore } from './sqlite-session-store.js';
import { readStudentLoginSettings } from './student-login-settings.js';

const SESSION_MAX_AGE_SECONDS = 7 * 24 * 3600;

const countRowSchema = z.object({ cnt: z.number().int().nonnegative() });
const kvValueRowSchema = z.object({ value_json: z.string() }).optional();
const systemSettingsJsonSchema = z.object({
  allowRegistration: z.boolean().optional(),
  personalInviteCode: z.string().nullable().optional(),
});
const teacherAuthRowSchema = z
  .object({
    account_id: z.string(),
    namespace_id: z.string(),
    username: z.string(),
    password_salt: z.string(),
    password_hash: z.string(),
    created_at: z.string(),
  })
  .optional();
const teacherMeRowSchema = z
  .object({
    account_id: z.string(),
    username: z.string(),
    created_at: z.string(),
  })
  .optional();
const studentLinkRowSchema = z
  .object({
    student_id: z.string(),
    namespace_id: z.string(),
    display_name: z.string(),
  })
  .optional();
const studentMeRowSchema = z
  .object({
    student_id: z.string(),
    display_name: z.string(),
  })
  .optional();

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Error && err.message.includes('UNIQUE');
}

function isSecureContext(c: { req: { url?: string; header: (name: string) => string | undefined } }): boolean {
  if (process.env['NODE_ENV'] === 'production') return true;
  if (c.req.header('x-forwarded-proto') === 'https') return true;
  if (typeof c.req.url === 'string' && c.req.url.startsWith('https://')) return true;
  return false;
}

function buildCookie(name: string, token: string, maxAgeSeconds: number, secure: boolean): string {
  return `${name}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

function clearCookie(name: string, secure: boolean): string {
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

type MountPortalCompatDeps = {
  readonly app: Hono;
  readonly getDb: () => Database.Database;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly adminPrincipalIds: Set<string>;
  readonly isAdminPrincipal: (principalId: string) => boolean;
  readonly ensurePrincipalsBound?: (
    bindings: readonly { readonly namespaceId: NamespaceId; readonly principalId: PrincipalId }[],
  ) => Promise<void>;
  readonly readJsonBounded: (
    req: Request
  ) => Promise<{ readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }>;
};

export function mountOriginalPortalShellRoutes(deps: MountPortalCompatDeps): void {
  const { app, getDb, sessionStore, clock, readJsonBounded } = deps;
  ensureOuterSchema(getDb());

  // 0. Public Health (HomePage & general-client.ts)
  app.get('/api/public/health', (c) =>
    c.json({ ok: true, data: { time: clock.nowIso() } })
  );

  // 0b. Public Zero-401 Session Snapshot (HomePage, StudentLoginPage, standalone /dev/ink-feel)
  app.get('/api/public/session', (c) => {
    c.header('Cache-Control', 'private, no-store');
    const cookieHeader = c.req.header('cookie');
    const tTok = readCookieValue(cookieHeader, TEACHER_SESSION_COOKIE);
    const sTok = readCookieValue(cookieHeader, STUDENT_SESSION_COOKIE);
    if (!tTok && !sTok) {
      return c.json({ ok: true, data: { teacher: null, student: null } });
    }
    const nowIso = clock.nowIso();
    const rawTSess = tTok ? sessionStore.findByToken(tTok, nowIso) : null;
    const rawSSess = sTok ? sessionStore.findByToken(sTok, nowIso) : null;
    let tSess = rawTSess?.subjectType === 'teacher' ? rawTSess : null;
    let sSess = rawSSess?.subjectType === 'student' ? rawSSess : null;

    const db = getDb();
    const groupMismatch =
      Boolean(tSess && sSess) &&
      (tSess!.sessionGroupId !== undefined || sSess!.sessionGroupId !== undefined) &&
      (!tSess!.sessionGroupId || tSess!.sessionGroupId !== sSess!.sessionGroupId);
    const validPersonalPair = Boolean(
      tSess?.isPersonalAccount &&
        sSess?.isPersonalAccount &&
        tSess.namespaceId === sSess.namespaceId &&
        !groupMismatch &&
        personalAccountOwner(db, tSess.namespaceId) === tSess.subjectId,
    );
    if (tSess?.isPersonalAccount && !validPersonalPair) tSess = null;
    if (sSess?.isPersonalAccount && !validPersonalPair) sSess = null;

    let teacher: PublicSessionSnapshot['teacher'] = null;
    if (tSess && !isAccountDisabled(db, tSess.subjectId)) {
      const tRow = teacherMeRowSchema.parse(
        db
          .prepare("SELECT account_id, username, created_at FROM host_accounts WHERE account_id = ? AND namespace_id = ? AND role = 'teacher' LIMIT 1")
          .get(tSess.subjectId, tSess.namespaceId),
      );
      if (tRow) {
        const isPersonal = Boolean(tSess.isPersonalAccount);
        const isAdmin = !isPersonal && deps.isAdminPrincipal(tRow.account_id);
        teacher = {
          id: publicHostId(tRow.account_id),
          loginName: tRow.username,
          isAdmin,
          canManageInstanceBackup: isAdmin,
          accountKind: isPersonal ? 'personal' : 'class',
          createdAt: tRow.created_at,
        };
      }
    }

    let student: PublicSessionSnapshot['student'] = null;
    if (sSess) {
      const sRow = studentMeRowSchema.parse(
        db
          .prepare('SELECT student_id, display_name FROM host_students WHERE student_id = ? AND namespace_id = ? LIMIT 1')
          .get(sSess.subjectId, sSess.namespaceId),
      );
      const settings = sRow ? readStudentLoginSettings(db, sSess.namespaceId, sSess.subjectId) : null;
      if (sRow && settings && !settings.archived) {
        const isPersonal = Boolean(sSess.isPersonalAccount);
        student = {
          id: publicStudentId(sSess.subjectId),
          displayName: sRow.display_name,
          loginName: isPersonal ? (teacher?.loginName ?? settings.loginName ?? sRow.display_name) : (settings.loginName ?? sRow.display_name),
          linkEnabled: isPersonal ? false : settings.linkEnabled,
          passwordEnabled: isPersonal ? true : settings.passwordEnabled,
          accountKind: isPersonal ? 'personal' : 'class',
        };
      }
    }

    if (validPersonalPair && (!teacher || !student)) {
      return c.json({ ok: true, data: { teacher: null, student: null } });
    }
    return c.json({ ok: true, data: { teacher, student } });
  });

  // 1. Public Config & Teacher Status (used by main.tsx PWA check, HomePage, SetupPage, LoginPage)
  app.get('/api/public/config', (c) => {
    const trustedPeer = isTrustedProxyPeer(extractSocketRemoteAddress(c));
    const publicUrl = resolveEffectivePublicOrigin(c.req.raw, trustedPeer).replace(/\/+$/, '');
    return c.json({
      ok: true,
      data: {
        pwaEnabled: publicUrl.startsWith('https://'),
        publicUrl,
      },
    });
  });

  const readSystemSettings = (db: Database.Database): { allowRegistration: boolean; personalInviteCode: string | null } => {
    const row = kvValueRowSchema.parse(
      db
        .prepare("SELECT value_json FROM host_kv_prefs WHERE namespace_id = '__system__' AND scope_id = '__admin__' AND pref_key = 'settings'")
        .get(),
    );
    if (!row) return { allowRegistration: true, personalInviteCode: null };
    try {
      const parsed = systemSettingsJsonSchema.safeParse(JSON.parse(row.value_json));
      if (!parsed.success) return { allowRegistration: true, personalInviteCode: null };
      const code = parsed.data.personalInviteCode?.trim() ?? '';
      return {
        allowRegistration: parsed.data.allowRegistration ?? true,
        personalInviteCode: code.length > 0 ? code : null,
      };
    } catch {
      return { allowRegistration: true, personalInviteCode: null };
    }
  };
  const isRegistrationOpen = (db: Database.Database): boolean => readSystemSettings(db).allowRegistration;

  app.get('/api/public/teacher/status', (c) => {
    const db = getDb();
    const row = countRowSchema.parse(
      db.prepare("SELECT COUNT(1) AS cnt FROM host_accounts WHERE role = 'teacher'").get(),
    );
    const hasTeacher = row.cnt > 0;
    const sys = readSystemSettings(db);
    return c.json({
      ok: true,
      data: {
        hasTeacher,
        registrationOpen: sys.allowRegistration,
        personalRegistrationOpen: hasTeacher && sys.personalInviteCode !== null,
      },
    });
  });

  // 2. Teacher Setup (first teacher), Register, Login, Me, Logout
  app.post('/api/public/teacher/setup', async (c) => {
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = teacherSetupRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? '参数格式无效' }, 400);
    }

    const db = getDb();
    const preCount = countRowSchema.parse(
      db.prepare("SELECT COUNT(1) AS cnt FROM host_accounts WHERE role = 'teacher'").get(),
    ).cnt;
    if (preCount > 0) {
      return c.json({ ok: false, error: 'TEACHER_EXISTS', message: '已存在教师账号，请直接登录或注册新账号。' }, 409);
    }
    if (db.prepare('SELECT 1 FROM host_accounts WHERE username = ?').get(parsed.data.loginName)) {
      return c.json({ ok: false, error: 'CONFLICT', message: '该登录名已被使用。' }, 409);
    }

    const accountId = crypto.randomUUID();
    const namespaceId = `ns_${accountId.replace(/-/g, '').slice(0, 16)}`;
    const salt = crypto.randomBytes(16).toString('hex');
    const pwHash = hashHostPassword(parsed.data.password, salt);
    const nowIso = clock.nowIso();

    let sessionToken: string;
    try {
      const outcome = db
        .transaction(
          ():
            | { readonly kind: 'teacher_exists' }
            | { readonly kind: 'conflict' }
            | { readonly kind: 'ok'; readonly token: string } => {
            const existingCount = countRowSchema.parse(
              db.prepare("SELECT COUNT(1) AS cnt FROM host_accounts WHERE role = 'teacher'").get(),
            ).cnt;
            if (existingCount > 0) return { kind: 'teacher_exists' };
            if (db.prepare('SELECT 1 FROM host_accounts WHERE username = ?').get(parsed.data.loginName)) {
              return { kind: 'conflict' };
            }
            db.prepare(
              `INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at)
               VALUES (?, ?, 'teacher', ?, ?, ?, ?, ?)`,
            ).run(accountId, namespaceId, parsed.data.loginName, salt, pwHash, parsed.data.loginName, nowIso);
            db.prepare('INSERT OR IGNORE INTO host_admin_accounts (account_id, granted_at) VALUES (?, ?)').run(accountId, nowIso);
            const sess = sessionStore.createSession({
              deviceId: c.req.header(DEVICE_ID_HEADER),
              subjectType: 'teacher',
              subjectId: accountId,
              namespaceId,
              nowIso,
              ttlMs: SESSION_MAX_AGE_SECONDS * 1000,
            });
            return { kind: 'ok', token: sess.token };
          },
        )
        .immediate();
      if (outcome.kind === 'teacher_exists') {
        return c.json({ ok: false, error: 'TEACHER_EXISTS', message: '已存在教师账号，请直接登录或注册新账号。' }, 409);
      }
      if (outcome.kind === 'conflict') {
        return c.json({ ok: false, error: 'CONFLICT', message: '该登录名已被使用。' }, 409);
      }
      sessionToken = outcome.token;
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return c.json({ ok: false, error: 'CONFLICT', message: '该登录名已被使用。' }, 409);
      }
      throw err;
    }

    await deps.ensurePrincipalsBound?.([{ namespaceId: namespaceId as NamespaceId, principalId: accountId as PrincipalId }]);
    const secureSetup = isSecureContext(c);
    c.header('Set-Cookie', buildCookie(TEACHER_SESSION_COOKIE, sessionToken, SESSION_MAX_AGE_SECONDS, secureSetup));
    c.header('Set-Cookie', clearCookie(STUDENT_SESSION_COOKIE, secureSetup), { append: true });
    return c.json(
      {
        ok: true,
        data: {
          id: publicHostId(accountId),
          loginName: parsed.data.loginName,
          isAdmin: true,
          canManageInstanceBackup: true,
          accountKind: 'class' as const,
          createdAt: nowIso,
        },
      },
      201
    );
  });

  app.post('/api/public/teacher/register', async (c) => {
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = teacherRegisterRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? '参数格式无效' }, 400);
    }

    const db = getDb();
    if (countRowSchema.parse(db.prepare("SELECT COUNT(1) AS cnt FROM host_accounts WHERE role = 'teacher'").get()).cnt === 0) {
      return c.json({ ok: false, error: 'TEACHER_NOT_EXISTS', message: '系统尚未完成首次初始化，请先创建首个管理员账号。' }, 409);
    }
    if (!isRegistrationOpen(db)) {
      return c.json({ ok: false, error: 'FORBIDDEN', message: '当前系统已关闭教师自助注册。' }, 403);
    }
    if (db.prepare('SELECT 1 FROM host_accounts WHERE username = ?').get(parsed.data.loginName)) {
      return c.json({ ok: false, error: 'CONFLICT', message: '该登录名已被使用。' }, 409);
    }

    const accountId = crypto.randomUUID();
    const namespaceId = `ns_${accountId.replace(/-/g, '').slice(0, 16)}`;
    const salt = crypto.randomBytes(16).toString('hex');
    const pwHash = hashHostPassword(parsed.data.password, salt);
    const nowIso = clock.nowIso();

    let sessionToken: string;
    try {
      const outcome = db
        .transaction(
          ():
            | { readonly kind: 'uninitialized' }
            | { readonly kind: 'closed' }
            | { readonly kind: 'conflict' }
            | { readonly kind: 'ok'; readonly token: string } => {
            if (countRowSchema.parse(db.prepare("SELECT COUNT(1) AS cnt FROM host_accounts WHERE role = 'teacher'").get()).cnt === 0) {
              return { kind: 'uninitialized' };
            }
            if (!isRegistrationOpen(db)) return { kind: 'closed' };
            if (db.prepare('SELECT 1 FROM host_accounts WHERE username = ?').get(parsed.data.loginName)) {
              return { kind: 'conflict' };
            }
            db.prepare(
              `INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at)
               VALUES (?, ?, 'teacher', ?, ?, ?, ?, ?)`,
            ).run(accountId, namespaceId, parsed.data.loginName, salt, pwHash, parsed.data.loginName, nowIso);
            const sess = sessionStore.createSession({
              deviceId: c.req.header(DEVICE_ID_HEADER),
              subjectType: 'teacher',
              subjectId: accountId,
              namespaceId,
              nowIso,
              ttlMs: SESSION_MAX_AGE_SECONDS * 1000,
            });
            return { kind: 'ok', token: sess.token };
          },
        )
        .immediate();
      if (outcome.kind === 'uninitialized') {
        return c.json({ ok: false, error: 'TEACHER_NOT_EXISTS', message: '系统尚未完成首次初始化，请先创建首个管理员账号。' }, 409);
      }
      if (outcome.kind === 'closed') {
        return c.json({ ok: false, error: 'FORBIDDEN', message: '当前系统已关闭教师自助注册。' }, 403);
      }
      if (outcome.kind === 'conflict') {
        return c.json({ ok: false, error: 'CONFLICT', message: '该登录名已被使用。' }, 409);
      }
      sessionToken = outcome.token;
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return c.json({ ok: false, error: 'CONFLICT', message: '该登录名已被使用。' }, 409);
      }
      throw err;
    }

    await deps.ensurePrincipalsBound?.([{ namespaceId: namespaceId as NamespaceId, principalId: accountId as PrincipalId }]);
    const secureReg = isSecureContext(c);
    c.header('Set-Cookie', buildCookie(TEACHER_SESSION_COOKIE, sessionToken, SESSION_MAX_AGE_SECONDS, secureReg));
    c.header('Set-Cookie', clearCookie(STUDENT_SESSION_COOKIE, secureReg), { append: true });
    return c.json(
      {
        ok: true,
        data: {
          id: publicHostId(accountId),
          loginName: parsed.data.loginName,
          isAdmin: false,
          canManageInstanceBackup: deps.isAdminPrincipal(accountId),
          accountKind: 'class' as const,
          createdAt: nowIso,
        },
      },
      201
    );
  });

  app.post('/api/public/teacher/login', async (c) => {
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = teacherLoginRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? '参数格式无效' }, 400);
    }

    const db = getDb();
    const rateScope = buildLoginRateLimitScopeKey({
      portal: 'teacher',
      loginName: parsed.data.loginName,
      clientIp: extractLoginClientIp(c),
    });
    const precheck = checkLoginRateLimit(db, rateScope, clock.nowIso());
    if (!precheck.allowed) {
      c.header('Retry-After', String(precheck.retryAfterSeconds));
      return c.json({ ok: false, error: 'LOCKED', message: precheck.message }, 429);
    }
    const row = teacherAuthRowSchema.parse(
      db
        .prepare("SELECT account_id, namespace_id, username, password_salt, password_hash, created_at FROM host_accounts WHERE username = ? AND role = 'teacher'")
        .get(parsed.data.loginName),
    );

    if (!row) {
      dummyHostPasswordWork(parsed.data.password);
      const failure = recordLoginCredentialFailure(db, rateScope, clock.nowIso());
      if (failure.locked) {
        c.header('Retry-After', String(failure.retryAfterSeconds));
        return c.json({ ok: false, error: 'LOCKED', message: failure.message }, 429);
      }
      return c.json({ ok: false, error: 'INVALID_CREDENTIALS', message: '登录名或密码错误。' }, 401);
    }
    if (!verifyHostPassword(parsed.data.password, row.password_salt, row.password_hash)) {
      const failure = recordLoginCredentialFailure(db, rateScope, clock.nowIso());
      if (failure.locked) {
        c.header('Retry-After', String(failure.retryAfterSeconds));
        return c.json({ ok: false, error: 'LOCKED', message: failure.message }, 429);
      }
      return c.json({ ok: false, error: 'INVALID_CREDENTIALS', message: '登录名或密码错误。' }, 401);
    }
    clearLoginRateLimit(db, rateScope);
    if (isAccountDisabled(db, row.account_id)) return c.json({ ok: false, error: 'ACCOUNT_DISABLED', message: '该教师账号已被禁用。' }, 403);
    if (personalAccountOwner(db, row.namespace_id) === row.account_id) {
      const paired = sessionStore.createPersonalSessions({ accountId: row.account_id, namespaceId: row.namespace_id,
        nowIso: clock.nowIso(), ttlMs: SESSION_MAX_AGE_SECONDS * 1000, deviceId: c.req.header(DEVICE_ID_HEADER) });
      if (!paired) return c.json({ ok: false, error: 'INVALID_CREDENTIALS', message: '个人学习档案异常。' }, 401);
      c.header('Set-Cookie', buildCookie(TEACHER_SESSION_COOKIE, paired.teacherSession.token, SESSION_MAX_AGE_SECONDS, isSecureContext(c)));
      c.header('Set-Cookie', buildCookie(STUDENT_SESSION_COOKIE, paired.studentSession.token, SESSION_MAX_AGE_SECONDS, isSecureContext(c)), { append: true });
      return c.json({ ok: true, data: { id: publicHostId(row.account_id), loginName: row.username, isAdmin: false, canManageInstanceBackup: false,
        accountKind: 'personal' as const, createdAt: row.created_at,
        student: { id: publicStudentId(paired.student.student_id), displayName: paired.student.display_name, loginName: row.username,
          linkEnabled: false, passwordEnabled: true, accountKind: 'personal' as const } } });
    }

    const sess = sessionStore.createSession({
      deviceId: c.req.header(DEVICE_ID_HEADER),
      subjectType: 'teacher',
      subjectId: row.account_id,
      namespaceId: row.namespace_id,
      nowIso: clock.nowIso(),
      ttlMs: SESSION_MAX_AGE_SECONDS * 1000,
    });
    const secureLogin = isSecureContext(c);
    c.header('Set-Cookie', buildCookie(TEACHER_SESSION_COOKIE, sess.token, SESSION_MAX_AGE_SECONDS, secureLogin));
    c.header('Set-Cookie', clearCookie(STUDENT_SESSION_COOKIE, secureLogin), { append: true });
    return c.json({
      ok: true,
      data: {
        id: publicHostId(row.account_id),
        loginName: row.username,
        isAdmin: deps.isAdminPrincipal(row.account_id),
        canManageInstanceBackup: deps.isAdminPrincipal(row.account_id),
        accountKind: 'class' as const,
        createdAt: row.created_at,
      },
    });
  });

  app.get('/api/teacher/me', (c) => {
    const token = readCookieValue(c.req.header('cookie'), TEACHER_SESSION_COOKIE);
    if (!token) {
      return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    }
    const sess = sessionStore.findByToken(token, clock.nowIso());
    if (!sess || sess.subjectType !== 'teacher') {
      return c.json({ ok: false, error: 'UNAUTHORIZED', message: '教师会话已失效。' }, 401);
    }
    const db = getDb();
    const row = teacherMeRowSchema.parse(
      db
        .prepare("SELECT account_id, username, created_at FROM host_accounts WHERE account_id = ? AND namespace_id = ? AND role = 'teacher'")
        .get(sess.subjectId, sess.namespaceId),
    );
    if (!row) {
      return c.json({ ok: false, error: 'UNAUTHORIZED', message: '教师会话已失效。' }, 401);
    }

    return c.json({
      ok: true,
      data: {
        id: publicHostId(row.account_id),
        loginName: row.username,
        isAdmin: !sess.isPersonalAccount && deps.isAdminPrincipal(row.account_id),
        canManageInstanceBackup: !sess.isPersonalAccount && deps.isAdminPrincipal(row.account_id),
        accountKind: sess.isPersonalAccount ? ('personal' as const) : ('class' as const),
        createdAt: row.created_at,
      },
    });
  });

  app.post('/api/teacher/logout', (c) => {
    const cookieHeader = c.req.header('cookie');
    const tTok = readCookieValue(cookieHeader, TEACHER_SESSION_COOKIE);
    const sTok = readCookieValue(cookieHeader, STUDENT_SESSION_COOKIE);
    const res = tTok ? sessionStore.revokeSessionOrPair(tTok) : { revoked: false, paired: false };
    const sPersonal = !tTok && sTok ? Boolean(sessionStore.findByToken(sTok)?.isPersonalAccount) : false;
    const secure = isSecureContext(c);
    c.header('Set-Cookie', clearCookie(TEACHER_SESSION_COOKIE, secure));
    if (res.paired || sPersonal) {
      if (sTok) sessionStore.revokeSessionOrPair(sTok);
      c.header('Set-Cookie', clearCookie(STUDENT_SESSION_COOKIE, secure), { append: true });
    }
    return c.json({ ok: true, data: null });
  });

  // 2b. Student Password Login (`POST /api/public/student/login`)
  app.post('/api/public/student/login', async (c) => {
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = studentLoginRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '请输入登录名和密码。' }, 400);
    }
    const db = getDb();
    const { loginName, teacherLoginName, password } = parsed.data;
    const matches = z.array(z.object({
      student_id: z.string(), namespace_id: z.string(), password_salt: z.string(), password_hash: z.string(), display_name: z.string(),
    })).parse(db.prepare(`SELECT p.student_id, p.namespace_id, p.password_salt, p.password_hash, s.display_name
      FROM host_student_passwords p JOIN host_students s ON s.student_id=p.student_id AND s.namespace_id=p.namespace_id
      WHERE p.login_name=? AND (? IS NULL OR EXISTS (SELECT 1 FROM host_accounts t
        WHERE t.role='teacher' AND t.namespace_id=p.namespace_id AND t.username=?)) LIMIT 2`)
      .all(loginName, teacherLoginName ?? null, teacherLoginName ?? null));
    if (matches.length > 1) {
      return c.json({ ok: false, error: 'TEACHER_LOGIN_REQUIRED', message: '此登录名用于多个班级，请填写任课老师的登录名。' }, 409);
    }
    const rateScope = buildLoginRateLimitScopeKey({
      portal: 'student',
      loginName,
      teacherLoginName,
      clientIp: extractLoginClientIp(c),
    });
    const precheck = checkLoginRateLimit(db, rateScope, clock.nowIso());
    if (!precheck.allowed) {
      c.header('Retry-After', String(precheck.retryAfterSeconds));
      return c.json({ ok: false, error: 'LOCKED', message: precheck.message }, 429);
    }
    const row = matches[0];
    if (!row) {
      dummyHostPasswordWork(password);
      const failure = recordLoginCredentialFailure(db, rateScope, clock.nowIso());
      if (failure.locked) {
        c.header('Retry-After', String(failure.retryAfterSeconds));
        return c.json({ ok: false, error: 'LOCKED', message: failure.message }, 429);
      }
      return c.json({ ok: false, error: 'INVALID_CREDENTIALS', message: '登录名或密码错误。' }, 401);
    }
    const settings = readStudentLoginSettings(db, row.namespace_id, row.student_id);
    if (!verifyHostPassword(password, row.password_salt, row.password_hash) || !settings?.passwordEnabled || settings.archived || personalAccountOwner(db, row.namespace_id)) {
      const failure = recordLoginCredentialFailure(db, rateScope, clock.nowIso());
      if (failure.locked) {
        c.header('Retry-After', String(failure.retryAfterSeconds));
        return c.json({ ok: false, error: 'LOCKED', message: failure.message }, 429);
      }
      return c.json({ ok: false, error: 'INVALID_CREDENTIALS', message: '登录名或密码错误。' }, 401);
    }
    clearLoginRateLimit(db, rateScope);
    const sess = sessionStore.createSession({
      deviceId: c.req.header(DEVICE_ID_HEADER),
      subjectType: 'student',
      subjectId: row.student_id,
      namespaceId: row.namespace_id,
      nowIso: clock.nowIso(),
      ttlMs: SESSION_MAX_AGE_SECONDS * 1000,
    });
    const secureStu = isSecureContext(c);
    c.header('Set-Cookie', buildCookie(STUDENT_SESSION_COOKIE, sess.token, SESSION_MAX_AGE_SECONDS, secureStu));
    c.header('Set-Cookie', clearCookie(TEACHER_SESSION_COOKIE, secureStu), { append: true });
    return c.json({
      ok: true,
      data: {
        id: publicStudentId(row.student_id),
        displayName: row.display_name,
        loginName,
        linkEnabled: settings.linkEnabled,
        passwordEnabled: settings.passwordEnabled,
        accountKind: 'class' as const,
      },
    });
  });

  // 3. Student Link Login (`/api/public/s/:token`), Me, Logout
  app.get('/api/public/s/:token', (c) => {
    const rawToken = c.req.param('token')?.trim() ?? '';
    if (rawToken.length < 16 || rawToken.length > 128) {
      return c.json({ ok: false, error: 'UNAUTHORIZED', message: '无效的学生登录链接。' }, 401);
    }
    const db = getDb();
    const nowIso = clock.nowIso();
    const student = studentLinkRowSchema.parse(
      db
        .prepare(
          `SELECT student_id, namespace_id, display_name
           FROM host_students
           WHERE login_token_hash = ? AND login_token_expires_at > ?`,
        )
        .get(sha256Hex(rawToken), nowIso),
    );

    const settings = student ? readStudentLoginSettings(db, student.namespace_id, student.student_id) : null;
    if (!student || !settings?.linkEnabled || settings.archived || personalAccountOwner(db, student.namespace_id)) {
      return c.json({ ok: false, error: 'UNAUTHORIZED', message: '登录链接无效或已过期。' }, 401);
    }

    const sess = sessionStore.createSession({
      deviceId: c.req.header(DEVICE_ID_HEADER),
      subjectType: 'student',
      subjectId: student.student_id,
      namespaceId: student.namespace_id,
      nowIso,
      ttlMs: SESSION_MAX_AGE_SECONDS * 1000,
    });
    const secureStu = isSecureContext(c);
    c.header('Set-Cookie', buildCookie(STUDENT_SESSION_COOKIE, sess.token, SESSION_MAX_AGE_SECONDS, secureStu));
    c.header('Set-Cookie', clearCookie(TEACHER_SESSION_COOKIE, secureStu), { append: true });
    return c.json({
      ok: true,
      data: {
        id: publicStudentId(student.student_id),
        displayName: student.display_name,
        loginName: settings.loginName ?? student.display_name,
        linkEnabled: settings.linkEnabled,
        passwordEnabled: settings.passwordEnabled,
        accountKind: 'class' as const,
      },
    });
  });

  app.get('/api/student/me', (c) => {
    const token = readCookieValue(c.req.header('cookie'), STUDENT_SESSION_COOKIE);
    if (!token) {
      return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    }
    const sess = sessionStore.findByToken(token, clock.nowIso());
    if (!sess || sess.subjectType !== 'student') {
      return c.json({ ok: false, error: 'UNAUTHORIZED', message: '学生会话已失效。' }, 401);
    }
    const db = getDb();
    const student = studentMeRowSchema.parse(
      db
        .prepare('SELECT student_id, display_name FROM host_students WHERE student_id = ? AND namespace_id = ?')
        .get(sess.subjectId, sess.namespaceId),
    );
    const settings = student ? readStudentLoginSettings(db, sess.namespaceId, sess.subjectId) : null;
    if (!student || !settings) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '学生档案或登录设置不可用。' }, 401);
    const displayName = student.display_name;
    return c.json({
      ok: true,
      data: {
        id: publicStudentId(sess.subjectId),
        displayName,
        loginName: settings.loginName ?? displayName,
        linkEnabled: sess.isPersonalAccount ? false : settings.linkEnabled,
        passwordEnabled: sess.isPersonalAccount ? true : settings.passwordEnabled,
        accountKind: sess.isPersonalAccount ? ('personal' as const) : ('class' as const),
      },
    });
  });

  app.post('/api/student/logout', (c) => {
    const cookieHeader = c.req.header('cookie');
    const sTok = readCookieValue(cookieHeader, STUDENT_SESSION_COOKIE);
    const tTok = readCookieValue(cookieHeader, TEACHER_SESSION_COOKIE);
    const res = sTok ? sessionStore.revokeSessionOrPair(sTok) : { revoked: false, paired: false };
    const tPersonal = !sTok && tTok ? Boolean(sessionStore.findByToken(tTok)?.isPersonalAccount) : false;
    const secure = isSecureContext(c);
    c.header('Set-Cookie', clearCookie(STUDENT_SESSION_COOKIE, secure));
    if (res.paired || tPersonal) {
      if (tTok) sessionStore.revokeSessionOrPair(tTok);
      c.header('Set-Cookie', clearCookie(TEACHER_SESSION_COOKIE, secure), { append: true });
    }
    return c.json({ ok: true, data: null });
  });

  // 4. Personal Learning Auth Endpoints (/api/public/personal/*)
  app.post('/api/public/personal/register', async (c) => {
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = personalRegisterRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '注册参数无效' }, 400);
    }
    const db = getDb();
    const inviteRateScope = buildLoginRateLimitScopeKey({
      portal: 'personal_register',
      loginName: '__invite__',
      clientIp: extractLoginClientIp(c),
    });
    const precheck = checkLoginRateLimit(db, inviteRateScope, clock.nowIso());
    if (!precheck.allowed) {
      c.header('Retry-After', String(precheck.retryAfterSeconds));
      return c.json({ ok: false, error: 'LOCKED', message: precheck.message }, 429);
    }
    const checkInvite = (): { ok: true } | { ok: false; status: 403 | 409; error: string; message: string } => {
      const teacherCnt = countRowSchema.parse(
        db.prepare("SELECT COUNT(1) AS cnt FROM host_accounts WHERE role = 'teacher'").get(),
      ).cnt;
      if (teacherCnt === 0) {
        return { ok: false, status: 409, error: 'TEACHER_NOT_EXISTS', message: '系统尚未完成首次初始化。' };
      }
      const sys = readSystemSettings(db);
      if (!sys.personalInviteCode) {
        return { ok: false, status: 403, error: 'PERSONAL_REGISTRATION_DISABLED', message: '当前系统未开放个人学习注册。' };
      }
      const aBuf = Buffer.from(parsed.data.inviteCode.trim(), 'utf8');
      const bBuf = Buffer.from(sys.personalInviteCode.trim(), 'utf8');
      if (aBuf.length !== bBuf.length || !crypto.timingSafeEqual(aBuf, bBuf)) {
        return { ok: false, status: 403, error: 'INVITE_CODE_INVALID', message: '邀请码不正确，请向管理员确认后重试。' };
      }
      if (db.prepare('SELECT 1 FROM host_accounts WHERE username = ?').get(parsed.data.loginName)) {
        return { ok: false, status: 409, error: 'TEACHER_LOGIN_EXISTS', message: '该登录名已被使用。' };
      }
      return { ok: true };
    };

    const respondInviteFailure = (failureInfo: { readonly status: 403 | 409; readonly error: string; readonly message: string }) => {
      if (failureInfo.error === 'INVITE_CODE_INVALID') {
        const failure = recordLoginCredentialFailure(db, inviteRateScope, clock.nowIso());
        if (failure.locked) {
          c.header('Retry-After', String(failure.retryAfterSeconds));
          return c.json({ ok: false, error: 'LOCKED', message: failure.message }, 429);
        }
      }
      return c.json({ ok: false, error: failureInfo.error, message: failureInfo.message }, failureInfo.status);
    };

    const pre = checkInvite();
    if (!pre.ok) return respondInviteFailure(pre);

    const accountId = crypto.randomUUID();
    const namespaceId = `ns_${accountId.replace(/-/g, '').slice(0, 16)}`;
    const studentId = crypto.randomUUID();
    const displayName = parsed.data.displayName?.trim() || parsed.data.loginName;
    const salt = crypto.randomBytes(16).toString('hex');
    const pwHash = hashHostPassword(parsed.data.password, salt);
    const nowIso = clock.nowIso();
    const tokenHash = sha256Hex(`personal:${studentId}:${crypto.randomBytes(16).toString('hex')}`);
    const expiresIso = new Date(Date.parse(nowIso) + 365 * 24 * 3600 * 1000).toISOString();

    let pairedTokens: { readonly tToken: string; readonly sToken: string };
    try {
      const outcome = db
        .transaction(
          ():
            | { readonly ok: false; readonly status: 403 | 409; readonly error: string; readonly message: string }
            | { readonly ok: true; readonly tToken: string; readonly sToken: string } => {
            const verified = checkInvite();
            if (!verified.ok) return verified;
            db.prepare(
              `INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at)
               VALUES (?, ?, 'teacher', ?, ?, ?, ?, ?)`,
            ).run(accountId, namespaceId, parsed.data.loginName, salt, pwHash, displayName, nowIso);
            db.prepare(
              `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
               VALUES (?, ?, 'account_kind', '"personal"', ?)`,
            ).run(namespaceId, accountId, nowIso);
            db.prepare(
              `INSERT INTO host_students (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            ).run(studentId, namespaceId, displayName, tokenHash, expiresIso, nowIso);
            const sessionGroupId = crypto.randomUUID();
            const tSess = sessionStore.createSession({ deviceId: c.req.header(DEVICE_ID_HEADER), subjectType: 'teacher', subjectId: accountId, namespaceId, isPersonalAccount: true, sessionGroupId, nowIso, ttlMs: SESSION_MAX_AGE_SECONDS * 1000 });
            const sSess = sessionStore.createSession({ deviceId: c.req.header(DEVICE_ID_HEADER), subjectType: 'student', subjectId: studentId, namespaceId, isPersonalAccount: true, sessionGroupId, nowIso, ttlMs: SESSION_MAX_AGE_SECONDS * 1000 });
            return { ok: true, tToken: tSess.token, sToken: sSess.token };
          },
        )
        .immediate();
      if (!outcome.ok) return respondInviteFailure(outcome);
      pairedTokens = { tToken: outcome.tToken, sToken: outcome.sToken };
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return c.json({ ok: false, error: 'TEACHER_LOGIN_EXISTS', message: '该登录名已被使用。' }, 409);
      }
      throw err;
    }

    clearLoginRateLimit(db, inviteRateScope);
    await deps.ensurePrincipalsBound?.([
      { namespaceId: namespaceId as NamespaceId, principalId: accountId as PrincipalId },
      { namespaceId: namespaceId as NamespaceId, principalId: studentId as PrincipalId },
    ]);
    c.header('Set-Cookie', buildCookie(TEACHER_SESSION_COOKIE, pairedTokens.tToken, SESSION_MAX_AGE_SECONDS, isSecureContext(c)));
    c.header('Set-Cookie', buildCookie(STUDENT_SESSION_COOKIE, pairedTokens.sToken, SESSION_MAX_AGE_SECONDS, isSecureContext(c)), { append: true });
    return c.json(
      {
        ok: true,
        data: {
          teacher: { id: publicHostId(accountId), loginName: parsed.data.loginName, isAdmin: false, accountKind: 'personal' as const, createdAt: nowIso },
          student: { id: publicStudentId(studentId), displayName, loginName: parsed.data.loginName, linkEnabled: false, passwordEnabled: true, accountKind: 'personal' as const },
        },
      },
      201
    );
  });

  app.post('/api/public/personal/login', async (c) => {
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = teacherLoginRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '登录参数无效' }, 400);
    }
    const db = getDb();
    const rateScope = buildLoginRateLimitScopeKey({
      portal: 'personal',
      loginName: parsed.data.loginName,
      clientIp: extractLoginClientIp(c),
    });
    const precheck = checkLoginRateLimit(db, rateScope, clock.nowIso());
    if (!precheck.allowed) {
      c.header('Retry-After', String(precheck.retryAfterSeconds));
      return c.json({ ok: false, error: 'LOCKED', message: precheck.message }, 429);
    }
    const row = teacherAuthRowSchema.parse(
      db
        .prepare("SELECT account_id, namespace_id, username, password_salt, password_hash, created_at FROM host_accounts WHERE username = ? AND role = 'teacher'")
        .get(parsed.data.loginName),
    );
    if (!row) {
      dummyHostPasswordWork(parsed.data.password);
      const failure = recordLoginCredentialFailure(db, rateScope, clock.nowIso());
      if (failure.locked) {
        c.header('Retry-After', String(failure.retryAfterSeconds));
        return c.json({ ok: false, error: 'LOCKED', message: failure.message }, 429);
      }
      return c.json({ ok: false, error: 'INVALID_CREDENTIALS', message: '登录名或密码错误。' }, 401);
    }
    if (!verifyHostPassword(parsed.data.password, row.password_salt, row.password_hash)) {
      const failure = recordLoginCredentialFailure(db, rateScope, clock.nowIso());
      if (failure.locked) {
        c.header('Retry-After', String(failure.retryAfterSeconds));
        return c.json({ ok: false, error: 'LOCKED', message: failure.message }, 429);
      }
      return c.json({ ok: false, error: 'INVALID_CREDENTIALS', message: '登录名或密码错误。' }, 401);
    }
    clearLoginRateLimit(db, rateScope);
    if (isAccountDisabled(db, row.account_id)) return c.json({ ok: false, error: 'ACCOUNT_DISABLED', message: '该教师账号已被禁用。' }, 403);
    if (personalAccountOwner(db, row.namespace_id) !== row.account_id) {
      return c.json({ ok: false, error: 'ACCOUNT_KIND_MISMATCH', message: '该账号为班级教师账号，请从教师入口登录。' }, 403);
    }
    const paired = sessionStore.createPersonalSessions({ accountId: row.account_id, namespaceId: row.namespace_id,
      nowIso: clock.nowIso(), ttlMs: SESSION_MAX_AGE_SECONDS * 1000, deviceId: c.req.header(DEVICE_ID_HEADER) });
    if (!paired) {
      return c.json({ ok: false, error: 'INVALID_CREDENTIALS', message: '个人学习档案异常。' }, 401);
    }
    const { student: stu, teacherSession: tSess, studentSession: sSess } = paired;
    c.header('Set-Cookie', buildCookie(TEACHER_SESSION_COOKIE, tSess.token, SESSION_MAX_AGE_SECONDS, isSecureContext(c)));
    c.header('Set-Cookie', buildCookie(STUDENT_SESSION_COOKIE, sSess.token, SESSION_MAX_AGE_SECONDS, isSecureContext(c)), { append: true });
    return c.json({
      ok: true,
      data: {
        teacher: { id: publicHostId(row.account_id), loginName: row.username, isAdmin: false, accountKind: 'personal' as const, createdAt: row.created_at },
        student: { id: publicStudentId(stu.student_id), displayName: stu.display_name, loginName: row.username, linkEnabled: false, passwordEnabled: true, accountKind: 'personal' as const },
      },
    });
  });

  app.post('/api/public/personal/session/check', async (c) => {
    await readJsonBounded(c.req.raw);
    const cookieHeader = c.req.header('cookie');
    const tTok = readCookieValue(cookieHeader, TEACHER_SESSION_COOKIE);
    const sTok = readCookieValue(cookieHeader, STUDENT_SESSION_COOKIE);
    if (!tTok || !sTok) return c.json({ ok: true, data: null });
    const nowIso = clock.nowIso();
    const tSess = sessionStore.findByToken(tTok, nowIso);
    const sSess = sessionStore.findByToken(sTok, nowIso);
    if (
      !tSess ||
      !sSess ||
      tSess.subjectType !== 'teacher' ||
      sSess.subjectType !== 'student' ||
      !tSess.isPersonalAccount ||
      !sSess.isPersonalAccount ||
      tSess.namespaceId !== sSess.namespaceId
    ) {
      return c.json({ ok: true, data: null });
    }
    if (tSess.sessionGroupId !== undefined || sSess.sessionGroupId !== undefined) {
      if (!tSess.sessionGroupId || tSess.sessionGroupId !== sSess.sessionGroupId) {
        return c.json({ ok: true, data: null });
      }
    }
    const db = getDb();
    const tRow = teacherMeRowSchema.parse(
      db
        .prepare("SELECT account_id, username, created_at FROM host_accounts WHERE account_id = ? AND namespace_id = ? AND role = 'teacher' LIMIT 1")
        .get(tSess.subjectId, tSess.namespaceId),
    );
    const sRow = studentMeRowSchema.parse(
      db
        .prepare('SELECT student_id, display_name FROM host_students WHERE student_id = ? AND namespace_id = ? LIMIT 1')
        .get(sSess.subjectId, sSess.namespaceId),
    );
    if (!tRow || !sRow) return c.json({ ok: true, data: null });
    return c.json({
      ok: true,
      data: {
        teacher: { id: publicHostId(tRow.account_id), loginName: tRow.username, isAdmin: false, accountKind: 'personal' as const, createdAt: tRow.created_at },
        student: { id: publicStudentId(sRow.student_id), displayName: sRow.display_name, loginName: tRow.username, linkEnabled: false, passwordEnabled: true, accountKind: 'personal' as const },
      },
    });
  });

  const handlePersonalLogout = (c: { req: { url?: string; header: (name: string) => string | undefined }; header: (name: string, value: string, options?: { append?: boolean }) => void; json: (body: unknown) => Response }) => {
    const cookieHeader = c.req.header('cookie');
    const tTok = readCookieValue(cookieHeader, TEACHER_SESSION_COOKIE);
    const sTok = readCookieValue(cookieHeader, STUDENT_SESSION_COOKIE);
    const rT = tTok ? sessionStore.revokeSessionOrPair(tTok) : { revoked: false, paired: false };
    const rS = sTok ? sessionStore.revokeSessionOrPair(sTok) : { revoked: false, paired: false };
    const secure = isSecureContext(c);
    c.header('Set-Cookie', clearCookie(TEACHER_SESSION_COOKIE, secure));
    c.header('Set-Cookie', clearCookie(STUDENT_SESSION_COOKIE, secure), { append: true });
    return c.json({ ok: true, data: { paired: Boolean((tTok && sTok) || rT.paired || rS.paired) } });
  };
  app.post('/api/public/personal/session/logout', handlePersonalLogout);
}
