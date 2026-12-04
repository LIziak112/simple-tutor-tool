import { isAllowedHttpsUrl, resolvesToPublicAddresses } from './ai-provider-diagnostics.js';
import { decryptSecret, encryptSecret } from './instance-secrets.js';
import { verifyHostPassword } from './password-auth.js';
/**
 * P1-4: Unified Outer Business Routes mounted on OwnClass v3 Hono Server
 *
 * Hardened (Subagent #5 Remediation: C-1, H-3, H-4, M-3, M-4, L-3):
 * - C-1: `register-teacher` ALWAYS derives `namespaceId = ns_${accountId}` server-side (blocks cross-tenant hijack).
 * - H-4: `Secure` cookie flag on HTTPS/production; SHA-256 hashed + expiring `login_token_hash` for students;
 *   AES-256-GCM authenticated encryption at rest for `api_key_secret`.
 * - M-3: Constant-time dummy `scryptSync` on unknown username login + stricter `maskSecret` (>=12 chars).
 * - M-4: SSRF protection on `providerBaseUrl` (rejects non-http(s), loopback, RFC1918, and link-local hosts).
 * - L-3: Safe `parseTagsJson` helper + `statusForKernelError` mapping on MCP summary.
 */
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { DEVICE_ID_HEADER } from '@tutor/contract';
import { z } from 'zod';
import { KERNEL_ID_PATTERN, type ActorContext, type Clock, type KernelErrorCode, type RunId } from '@learning-kernel/core';
import {
  STUDENT_SESSION_COOKIE,
  TEACHER_SESSION_COOKIE,
  type RestartableOwnClassKernel,
} from '@ownclass/plugins';
import { isAccountDisabled, personalAccountOwner, type SqliteSessionStore } from './sqlite-session-store.js';
import { readStudentLoginSettings } from './student-login-settings.js';
import {
  canonicalMemoIso,
  hostMemoOwnerKeyHash,
  nextHostMemoOriginErasureSeq,
  readHostMemoTags,
  recordHostMemoOwnerSequenceAtLeast,
  type HostMemoDurabilityStore,
} from './host-memo-store.js';

export const OUTER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS host_accounts (
  account_id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('teacher', 'student')),
  username TEXT NOT NULL UNIQUE,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS host_courses (
  course_id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0)
);
CREATE INDEX IF NOT EXISTS idx_host_courses_ns ON host_courses(namespace_id);

CREATE TABLE IF NOT EXISTS host_students (
  student_id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  login_token_hash TEXT NOT NULL UNIQUE,
  login_token_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_host_students_ns ON host_students(namespace_id);

CREATE TABLE IF NOT EXISTS host_memos (
  memo_id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  run_id TEXT,
  node_id TEXT,
  content TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_host_memos_owner ON host_memos(namespace_id, owner_principal_id);

CREATE TABLE IF NOT EXISTS host_ai_configs (
  namespace_id TEXT PRIMARY KEY,
  provider_base_url TEXT NOT NULL,
  model_name TEXT NOT NULL,
  api_key_ciphertext TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

// C-1 FIX: Strict schema without caller-supplied namespaceId!
const registerTeacherSchema = z.object({
  username: z.string().trim().min(3).max(64).regex(/^[a-zA-Z0-9._-]+$/),
  password: z.string().min(8).max(128),
  displayName: z.string().trim().min(1).max(80),
});

const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(128),
});

const studentLinkLoginSchema = z.object({
  loginToken: z.string().trim().min(16).max(128),
});

const createCourseSchema = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().max(1000).optional(),
});

const createStudentSchema = z.object({
  displayName: z.string().trim().min(1).max(80),
});

const createMemoSchema = z.object({
  runId: z.string().regex(KERNEL_ID_PATTERN).max(128).optional(),
  nodeId: z.string().regex(KERNEL_ID_PATTERN).max(128).optional(),
  content: z.string().trim().min(1).max(4000),
  tags: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
});

const aiConfigSchema = z.object({
  providerBaseUrl: z
    .string()
    .url()
    .max(256)
    .refine(isAllowedHttpsUrl, 'providerBaseUrl must be a public https:// URL.'),
  modelName: z.string().trim().min(1).max(128),
  apiKey: z.string().min(4).max(256),
});

const DUMMY_SALT = '00000000000000000000000000000000';
const STUDENT_TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;

function hashPassword(password: string, saltHex: string): string {
  return crypto.scryptSync(password, saltHex, 64).toString('hex');
}

function verifyPassword(password: string, saltHex: string, expectedHashHex: string): boolean {
  return verifyHostPassword(password, saltHex, expectedHashHex);
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function decryptStoredAiConfig(encoded: string): string | null {
  const decrypted = decryptSecret(encoded);
  if (decrypted !== null) return decrypted;
  const legacyKey = process.env['OWNCLASS_SECRET_KEY'];
  if (!legacyKey) return null;
  const parts = encoded.split('.');
  if (parts.length !== 3) return null;
  try {
    const key = crypto.createHash('sha256').update(legacyKey, 'utf8').digest();
    const iv = Buffer.from(parts[0]!, 'base64url');
    const tag = Buffer.from(parts[1]!, 'base64url');
    const ciphertext = Buffer.from(parts[2]!, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// M-3 FIX: Only reveal 3+3 chars when secret length >= 12
function maskSecret(secret: string): string {
  if (secret.length < 12) return '***';
  return `${secret.slice(0, 3)}***${secret.slice(-3)}`;
}

function parseTagsJson(raw: string): string[] {
  return [...readHostMemoTags(raw)];
}

function isSecureContext(c: { req: { url?: string; header: (name: string) => string | undefined } }): boolean {
  if (process.env['NODE_ENV'] === 'production') return true;
  if (c.req.header('x-forwarded-proto') === 'https') return true;
  if (typeof c.req.url === 'string' && c.req.url.startsWith('https://')) return true;
  return false;
}

function buildSessionCookie(name: string, token: string, maxAgeSeconds: number, secure: boolean): string {
  return `${name}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

export interface MountOuterRoutesDeps {
  readonly app: Hono;
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly memoDurability: HostMemoDurabilityStore;
  readonly latestErasureSeq: () => number;
  readonly ensureActorBinding: (actor: ActorContext) => void;
  readonly isMaintenanceBusy: () => boolean;
  readonly statusForKernelError: (code: KernelErrorCode) => ContentfulStatusCode;
  readonly resolvePortalAndActor: (c: {
    req: { header: (name: string) => string | undefined };
  }) => { readonly ok: true; readonly actor: ActorContext } | { readonly ok: false; readonly status: 400 | 401; readonly message: string };
  readonly readJsonBounded: (
    req: Request
  ) => Promise<{ readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }>;
}

export function ensureOuterSchema(db: Database.Database): void {
  db.exec(OUTER_SCHEMA_SQL);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('host_courses') WHERE name = 'sort_order'").get()) {
    db.exec('ALTER TABLE host_courses ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0)');
  }
}

export function mountOuterBusinessRoutes(deps: MountOuterRoutesDeps): void {
  const {
    app,
    getDb,
    handle,
    sessionStore,
    clock,
    memoDurability,
    latestErasureSeq,
    ensureActorBinding,
    statusForKernelError,
    resolvePortalAndActor,
    readJsonBounded,
  } = deps;
  ensureOuterSchema(getDb());

  // ---- Auth: Teacher Registration & Dual-Cookie Login ----
  app.post('/api/auth/register-teacher', async (c) => {
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const parsed = registerTeacherSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? 'Invalid registration payload.', retryable: false } }, 400);
    }

    const db = getDb();
    ensureOuterSchema(db);
    const existing = db.prepare('SELECT 1 FROM host_accounts WHERE username = ?').get(parsed.data.username);
    if (existing) {
      return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: 'Username already exists.', retryable: false } }, 409);
    }

    const accountId = `tch_${crypto.randomBytes(8).toString('hex')}`;
    // C-1 FIX: Always derive namespaceId server-side on self-registration!
    const namespaceId = `ns_${accountId}`;
    const salt = crypto.randomBytes(16).toString('hex');
    const pwHash = hashPassword(parsed.data.password, salt);
    const nowIso = clock.nowIso();

    db.prepare(
      `INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at)
       VALUES (?, ?, 'teacher', ?, ?, ?, ?, ?)`
    ).run(accountId, namespaceId, parsed.data.username, salt, pwHash, parsed.data.displayName, nowIso);

    const sess = sessionStore.createSession({
      deviceId: c.req.header(DEVICE_ID_HEADER),
      subjectType: 'teacher',
      subjectId: accountId,
      namespaceId,
      nowIso,
      ttlMs: 7 * 24 * 3600 * 1000,
    });

    c.header('Set-Cookie', buildSessionCookie(TEACHER_SESSION_COOKIE, sess.token, 7 * 24 * 3600, isSecureContext(c)));
    return c.json({ ok: true, value: { accountId, namespaceId, role: 'teacher', displayName: parsed.data.displayName } }, 201);
  });

  app.post('/api/auth/login', async (c) => {
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const parsed = loginSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid credentials payload.', retryable: false } }, 400);
    }

    const db = getDb();
    ensureOuterSchema(db);
    const row = db
      .prepare('SELECT account_id, namespace_id, role, password_salt, password_hash, display_name FROM host_accounts WHERE username = ?')
      .get(parsed.data.username) as
      | { account_id: string; namespace_id: string; role: 'teacher' | 'student'; password_salt: string; password_hash: string; display_name: string }
      | undefined;

    // M-3 FIX: Constant-time dummy scrypt when username does not exist
    if (!row) {
      hashPassword(parsed.data.password, DUMMY_SALT);
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid username or password.', retryable: false } }, 401);
    }
    if (!verifyPassword(parsed.data.password, row.password_salt, row.password_hash)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid username or password.', retryable: false } }, 401);
    }

    if (isAccountDisabled(db, row.account_id)) {
      return c.json({ ok: false, error: { code: 'ACCOUNT_DISABLED', message: 'Account disabled.', retryable: false } }, 403);
    }
    const owner = personalAccountOwner(db, row.namespace_id);
    if (owner && row.role === 'teacher' && owner === row.account_id) {
      const paired = sessionStore.createPersonalSessions({ accountId: row.account_id, namespaceId: row.namespace_id,
        nowIso: clock.nowIso(), ttlMs: 7 * 24 * 3600 * 1000, deviceId: c.req.header(DEVICE_ID_HEADER) });
      if (!paired) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Personal learning account is unavailable.', retryable: false } }, 401);
      const secure = isSecureContext(c);
      c.header('Set-Cookie', buildSessionCookie(TEACHER_SESSION_COOKIE, paired.teacherSession.token, 7 * 24 * 3600, secure));
      c.header('Set-Cookie', buildSessionCookie(STUDENT_SESSION_COOKIE, paired.studentSession.token, 7 * 24 * 3600, secure), { append: true });
      return c.json({ ok: true, value: { accountId: row.account_id, namespaceId: row.namespace_id, role: row.role, displayName: row.display_name, accountKind: 'personal' } });
    }
    if (row.role === 'student') {
      const settings = readStudentLoginSettings(db, row.namespace_id, row.account_id);
      if (owner || !settings?.passwordEnabled || settings.archived) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Student login is unavailable.', retryable: false } }, 401);
      }
    }

    const sess = sessionStore.createSession({
      deviceId: c.req.header(DEVICE_ID_HEADER),
      subjectType: row.role,
      subjectId: row.account_id,
      namespaceId: row.namespace_id,
      nowIso: clock.nowIso(),
      ttlMs: 7 * 24 * 3600 * 1000,
    });

    const cookieName = row.role === 'teacher' ? TEACHER_SESSION_COOKIE : STUDENT_SESSION_COOKIE;
    c.header('Set-Cookie', buildSessionCookie(cookieName, sess.token, 7 * 24 * 3600, isSecureContext(c)));
    return c.json({ ok: true, value: { accountId: row.account_id, namespaceId: row.namespace_id, role: row.role, displayName: row.display_name } });
  });

  app.post('/api/auth/student-link-login', async (c) => {
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const parsed = studentLinkLoginSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid student login token.', retryable: false } }, 400);
    }

    const db = getDb();
    ensureOuterSchema(db);
    const nowIso = clock.nowIso();
    const tokenHash = sha256Hex(parsed.data.loginToken);
    const student = db
      .prepare(
        `SELECT student_id, namespace_id, display_name, login_token_expires_at
         FROM host_students
         WHERE login_token_hash = ? AND login_token_expires_at > ?`
      )
      .get(tokenHash, nowIso) as
      | { student_id: string; namespace_id: string; display_name: string; login_token_expires_at: string }
      | undefined;

    const settings = student && readStudentLoginSettings(db, student.namespace_id, student.student_id);
    if (!student || !settings?.linkEnabled || settings.archived || personalAccountOwner(db, student.namespace_id)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid or expired student login link.', retryable: false } }, 401);
    }

    const sess = sessionStore.createSession({
      deviceId: c.req.header(DEVICE_ID_HEADER),
      subjectType: 'student',
      subjectId: student.student_id,
      namespaceId: student.namespace_id,
      nowIso,
      ttlMs: 7 * 24 * 3600 * 1000,
    });

    c.header('Set-Cookie', buildSessionCookie(STUDENT_SESSION_COOKIE, sess.token, 7 * 24 * 3600, isSecureContext(c)));
    return c.json({ ok: true, value: { studentId: student.student_id, namespaceId: student.namespace_id, role: 'student', displayName: student.display_name } });
  });

  app.get('/api/auth/me', (c) => {
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    return c.json({
      ok: true,
      value: {
        principalId: auth.actor.principalId,
        namespaceId: auth.actor.namespaceId,
        role: auth.actor.hostMeta?.['role'] ?? 'student',
      },
    });
  });

  // ---- Courses (Teacher-managed, Tenant-isolated) ----
  app.post('/api/courses', async (c) => {
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    if (auth.actor.hostMeta?.['role'] !== 'teacher') {
      return c.json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only teachers can create courses.', retryable: false } }, 403);
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const parsed = createCourseSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? 'Invalid course payload.', retryable: false } }, 400);
    }

    const db = getDb();
    ensureOuterSchema(db);
    const courseId = `crs_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = clock.nowIso();
    db.prepare(
      'INSERT INTO host_courses (course_id, namespace_id, title, description, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(courseId, auth.actor.namespaceId, parsed.data.title, parsed.data.description ?? '', createdAt);

    return c.json({ ok: true, value: { courseId, namespaceId: auth.actor.namespaceId, title: parsed.data.title, description: parsed.data.description ?? '', createdAt } }, 201);
  });

  app.get('/api/courses', (c) => {
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const db = getDb();
    ensureOuterSchema(db);
    const rows = db
      .prepare('SELECT course_id, title, description, created_at FROM host_courses WHERE namespace_id = ? ORDER BY created_at DESC')
      .all(auth.actor.namespaceId) as Array<{ course_id: string; title: string; description: string; created_at: string }>;
    return c.json({
      ok: true,
      value: rows.map((r) => ({ courseId: r.course_id, title: r.title, description: r.description, createdAt: r.created_at })),
    });
  });

  // ---- Students (Teacher-managed, Tenant-isolated, Hashed Expiring Login Token) ----
  app.post('/api/students', async (c) => {
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    if (auth.actor.hostMeta?.['role'] !== 'teacher' || auth.actor.hostMeta['accountKind'] === 'personal') {
      return c.json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only teachers can create students.', retryable: false } }, 403);
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const parsed = createStudentSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? 'Invalid student payload.', retryable: false } }, 400);
    }

    const db = getDb();
    ensureOuterSchema(db);
    const studentId = `stu_${crypto.randomBytes(8).toString('hex')}`;
    const loginToken = `stulnk_${crypto.randomBytes(18).toString('hex')}`;
    const loginTokenHash = sha256Hex(loginToken);
    const createdAt = clock.nowIso();
    const expiresAt = new Date(Date.parse(createdAt) + STUDENT_TOKEN_TTL_MS).toISOString();
    db.prepare(
      'INSERT INTO host_students (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(studentId, auth.actor.namespaceId, parsed.data.displayName, loginTokenHash, expiresAt, createdAt);

    // Return raw loginToken ONCE at creation time; only SHA-256 hash is stored at rest.
    return c.json(
      { ok: true, value: { studentId, namespaceId: auth.actor.namespaceId, displayName: parsed.data.displayName, loginToken, expiresAt, createdAt } },
      201
    );
  });

  app.get('/api/students', (c) => {
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    if (auth.actor.hostMeta?.['role'] !== 'teacher') {
      return c.json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only teachers can list students.', retryable: false } }, 403);
    }
    const db = getDb();
    ensureOuterSchema(db);
    const rows = db
      .prepare('SELECT student_id, display_name, login_token_expires_at, created_at FROM host_students WHERE namespace_id = ? ORDER BY created_at DESC')
      .all(auth.actor.namespaceId) as Array<{ student_id: string; display_name: string; login_token_expires_at: string; created_at: string }>;
    return c.json({
      ok: true,
      value: rows.map((r) => ({ studentId: r.student_id, displayName: r.display_name, loginTokenExpiresAt: r.login_token_expires_at, createdAt: r.created_at })),
    });
  });

  // ---- Memos (Owner-isolated) ----
  app.post('/api/memos', async (c) => {
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const parsed = createMemoSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? 'Invalid memo payload.', retryable: false } }, 400);
    }

    const db = getDb();
    ensureOuterSchema(db);
    memoDurability.reconcileBusinessDb(db, true);
    ensureActorBinding(auth.actor);
    const memoId = `memo_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = canonicalMemoIso(clock.nowIso(), clock.nowIso());
    const tags = parsed.data.tags ?? [];
    const ownerKeyHash = hostMemoOwnerKeyHash(
      auth.actor.namespaceId,
      auth.actor.principalId,
    );
    const memoSeq = memoDurability.allocateOwnerSequence(ownerKeyHash);
    const originErasureSeq = nextHostMemoOriginErasureSeq(latestErasureSeq());
    db.transaction(() => {
      db.prepare(
        `INSERT INTO host_memos
         (memo_id, namespace_id, owner_principal_id, run_id, node_id, content,
          tags_json, created_at, memo_seq, origin_erasure_seq, recorded_at_utc)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        memoId,
        auth.actor.namespaceId,
        auth.actor.principalId,
        parsed.data.runId ?? null,
        parsed.data.nodeId ?? null,
        parsed.data.content,
        JSON.stringify(tags),
        createdAt,
        memoSeq,
        originErasureSeq,
        createdAt,
      );
      recordHostMemoOwnerSequenceAtLeast(db, ownerKeyHash, memoSeq);
    }).immediate();

    return c.json({ ok: true, value: { memoId, content: parsed.data.content, tags, runId: parsed.data.runId, nodeId: parsed.data.nodeId, createdAt } }, 201);
  });

  app.get('/api/memos', (c) => {
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const db = getDb();
    ensureOuterSchema(db);
    const rows = db
      .prepare(
        `SELECT memo_id, run_id, node_id, content, tags_json, created_at
         FROM host_memos
         WHERE namespace_id = ? AND owner_principal_id = ?
         ORDER BY created_at DESC`
      )
      .all(auth.actor.namespaceId, auth.actor.principalId) as Array<{
      memo_id: string;
      run_id: string | null;
      node_id: string | null;
      content: string;
      tags_json: string;
      created_at: string;
    }>;

    return c.json({
      ok: true,
      value: rows.map((r) => ({
        memoId: r.memo_id,
        runId: r.run_id ?? undefined,
        nodeId: r.node_id ?? undefined,
        content: r.content,
        tags: parseTagsJson(r.tags_json),
        createdAt: r.created_at,
      })),
    });
  });

  // ---- AI Config (Teacher-only, AES-256-GCM encrypted at rest, masked on read) ----
  app.put('/api/ai/config', async (c) => {
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    if (auth.actor.hostMeta?.['role'] !== 'teacher') {
      return c.json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only teachers can configure AI providers.', retryable: false } }, 403);
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const parsed = aiConfigSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? 'Invalid AI config.', retryable: false } }, 400);
    }

    if (!await resolvesToPublicAddresses(parsed.data.providerBaseUrl)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Provider address must resolve to public IP addresses.', retryable: false } }, 400);
    }
    const currentAuth = resolvePortalAndActor(c);
    if (!currentAuth.ok || currentAuth.actor.principalId !== auth.actor.principalId) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Session is no longer valid.', retryable: false } }, 401);
    }
    const db = getDb();
    ensureOuterSchema(db);
    const updatedAt = clock.nowIso();
    const ciphertext = encryptSecret(parsed.data.apiKey);
    db.prepare(
      `INSERT INTO host_ai_configs (namespace_id, provider_base_url, model_name, api_key_ciphertext, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(namespace_id) DO UPDATE SET
         provider_base_url = excluded.provider_base_url,
         model_name = excluded.model_name,
         api_key_ciphertext = excluded.api_key_ciphertext,
         updated_at = excluded.updated_at`
    ).run(auth.actor.namespaceId, parsed.data.providerBaseUrl, parsed.data.modelName, ciphertext, updatedAt);

    return c.json({
      ok: true,
      value: {
        providerBaseUrl: parsed.data.providerBaseUrl,
        modelName: parsed.data.modelName,
        apiKeyMasked: maskSecret(parsed.data.apiKey),
        updatedAt,
      },
    });
  });

  app.get('/api/ai/config', (c) => {
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    if (auth.actor.hostMeta?.['role'] !== 'teacher') {
      return c.json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only teachers can view AI configuration.', retryable: false } }, 403);
    }
    const db = getDb();
    ensureOuterSchema(db);
    const row = db
      .prepare('SELECT provider_base_url, model_name, api_key_ciphertext, updated_at FROM host_ai_configs WHERE namespace_id = ?')
      .get(auth.actor.namespaceId) as
      | { provider_base_url: string; model_name: string; api_key_ciphertext: string; updated_at: string }
      | undefined;

    if (!row) return c.json({ ok: true, value: null });
    const decrypted = decryptStoredAiConfig(row.api_key_ciphertext);
    return c.json({
      ok: true,
      value: {
        providerBaseUrl: row.provider_base_url,
        modelName: row.model_name,
        apiKeyMasked: decrypted ? maskSecret(decrypted) : '***',
        updatedAt: row.updated_at,
      },
    });
  });

  // ---- MCP Read-Only Bridge (Teacher-only, Tenant-isolated via kernel getView) ----
  app.get('/api/mcp/runs/:runId/summary', async (c) => {
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    if (auth.actor.hostMeta?.['role'] !== 'teacher') {
      return c.json({ ok: false, error: { code: 'FORBIDDEN', message: 'MCP run summaries are restricted to teachers.', retryable: false } }, 403);
    }
    const runId = c.req.param('runId');
    if (!KERNEL_ID_PATTERN.test(runId)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid runId.', retryable: false } }, 400);
    }
    const viewRes = await handle.app.kernel.engine.getView(auth.actor, runId as RunId);
    if (!viewRes.ok) {
      return c.json(viewRes, statusForKernelError(viewRes.error.code));
    }
    const view = viewRes.value;
    const nodeIds = Object.keys(view.nodes ?? {});
    return c.json({
      ok: true,
      value: {
        runId: view.runId,
        namespaceId: auth.actor.namespaceId,
        nodeCount: nodeIds.length,
        summary: view.summary ?? null,
      },
    });
  });
}
