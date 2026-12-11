/**
 * Real SQLite SessionStore for OwnClass Dual-Cookie Authentication
 *
 * Security-hardened (H-4, L-2, C-1, Pre443 M1-4, PR-C):
 * - Stores SHA-256(`token`) hashes (`token_hash`) in SQLite, never plaintext tokens.
 * - Binds paired personal teacher + student sessions via `session_group_id` for atomic
 *   dual-portal revocation on logout or password reset.
 * - Filters expired sessions in SQL when `nowIso` is provided and exposes `pruneExpired(nowIso)`.
 * - Enforces `host_disabled_accounts` exclusion inside `findByToken` so disabled accounts are
 *   immediately rejected across all routes, and exposes `revokeBySubject` for immediate revocation.
 * - Self-heals NULL or legacy non-UUID `device_id` on `bindDevice` and tolerates dirty columns on logout.
 */
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { SessionRecord, SessionStore } from '@ownclass/plugins';
import { z } from 'zod';
import { registerInitializedSqliteTables } from './host-stagec-kv.js';
import { readStudentLoginSettings } from './student-login-settings.js';

const SESSION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS host_sessions (
  token_hash TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('teacher', 'student')),
  subject_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  is_personal_account INTEGER NOT NULL DEFAULT 0,
  device_id TEXT,
  session_group_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_host_sessions_expires ON host_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_host_sessions_subject ON host_sessions(subject_type, subject_id);

CREATE TABLE IF NOT EXISTS host_disabled_accounts (
  account_id TEXT PRIMARY KEY,
  disabled_at TEXT NOT NULL
);
`;

const sessionInitializedDbs = new WeakSet<Database.Database>();

function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

const sessionRowSchema = z
  .object({
    subject_type: z.enum(['teacher', 'student']),
    subject_id: z.string(),
    namespace_id: z.string(),
    is_personal_account: z.union([z.literal(0), z.literal(1)]),
    session_group_id: z.string().nullable().optional(),
    expires_at: z.iso.datetime(),
  })
  .optional();

const rawSessionDeviceRowSchema = z
  .object({
    device_id: z.string().nullable(),
  })
  .optional();

const tolerantSessionRevokeRowSchema = z.object({
  namespace_id: z.unknown(),
  is_personal_account: z.unknown(),
  session_group_id: z.unknown(),
});

export function personalAccountOwner(db: Database.Database, namespaceId: string): string | undefined {
  const parsed = z
    .object({ account_id: z.string() })
    .optional()
    .safeParse(
      db
        .prepare(
          `SELECT a.account_id FROM host_accounts a JOIN host_kv_prefs p
             ON p.namespace_id = a.namespace_id AND p.scope_id = a.account_id AND p.pref_key = 'account_kind'
           WHERE a.namespace_id = ? AND a.role = 'teacher' AND p.value_json = '"personal"'
           ORDER BY a.account_id LIMIT 1`,
        )
        .get(namespaceId),
    );
  return parsed.success ? parsed.data?.account_id : undefined;
}

export function isAccountDisabled(db: Database.Database, accountId: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM host_disabled_accounts WHERE account_id = ?').get(accountId));
}

export class SqliteSessionStore implements SessionStore {
  private readonly getDb: () => Database.Database;

  constructor(dbOrGetter: Database.Database | (() => Database.Database)) {
    this.getDb = typeof dbOrGetter === 'function' ? dbOrGetter : () => dbOrGetter;
    this.ensureSchema();
  }

  ensureSchema(): void {
    const db = this.getDb();
    if (sessionInitializedDbs.has(db)) {
      return;
    }
    db.exec(SESSION_SCHEMA_SQL);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('host_sessions') WHERE name = 'device_id'").get()) {
      db.exec('ALTER TABLE host_sessions ADD COLUMN device_id TEXT');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('host_sessions') WHERE name = 'session_group_id'").get()) {
      db.exec('ALTER TABLE host_sessions ADD COLUMN session_group_id TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_host_sessions_group ON host_sessions(session_group_id)');
    sessionInitializedDbs.add(db);
    registerInitializedSqliteTables(db, ['host_sessions', 'host_disabled_accounts']);
  }

  createSession(input: {
    readonly subjectType: 'teacher' | 'student';
    readonly subjectId: string;
    readonly namespaceId: string;
    readonly isPersonalAccount?: boolean;
    readonly deviceId?: string | undefined;
    readonly sessionGroupId?: string | undefined;
    readonly ttlMs?: number;
    readonly nowIso?: string;
  }): SessionRecord {
    const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
    const ttlMs = input.ttlMs ?? 90 * 24 * 60 * 60 * 1000;
    if (!Number.isFinite(nowMs) || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error('Invalid session timestamp or ttlMs.');
    }

    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const sessionGroupId = input.sessionGroupId?.trim() || null;

    this.getDb()
      .prepare(
        `INSERT INTO host_sessions
           (token_hash, subject_type, subject_id, namespace_id, is_personal_account, device_id, session_group_id, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tokenHash,
        input.subjectType,
        input.subjectId,
        input.namespaceId,
        input.isPersonalAccount ? 1 : 0,
        z.uuid().safeParse(input.deviceId).data ?? null,
        sessionGroupId,
        expiresAt,
        createdAt,
      );

    return {
      token,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      namespaceId: input.namespaceId,
      ...(input.isPersonalAccount ? { isPersonalAccount: true } : {}),
      ...(sessionGroupId ? { sessionGroupId } : {}),
      expiresAt,
    };
  }

  findByToken(token: string, nowIso?: string): SessionRecord | null {
    const tokenHash = hashToken(token);
    const db = this.getDb();
    const row = sessionRowSchema.safeParse(
      db
        .prepare(
          `SELECT subject_type, subject_id, namespace_id, is_personal_account, session_group_id, expires_at
           FROM host_sessions WHERE token_hash = ? ${nowIso === undefined ? '' : 'AND expires_at > ?'}`,
        )
        .get(...(nowIso === undefined ? [tokenHash] : [tokenHash, nowIso])),
    );
    if (!row.success || !row.data) return null;
    const { subject_type, subject_id, namespace_id, is_personal_account, session_group_id, expires_at } = row.data;
    const owner = personalAccountOwner(db, namespace_id);
    const personal = subject_type === 'teacher' ? owner === subject_id : owner !== undefined;
    if (personal !== (is_personal_account === 1)) return null;
    if (subject_type === 'teacher') {
      if (isAccountDisabled(db, subject_id)) return null;
    } else {
      const settings = readStudentLoginSettings(db, namespace_id, subject_id);
      if (
        !settings ||
        settings.archived ||
        (owner !== undefined ? isAccountDisabled(db, owner) : !settings.linkEnabled && !settings.passwordEnabled)
      ) {
        return null;
      }
    }
    return {
      token,
      subjectType: subject_type,
      subjectId: subject_id,
      namespaceId: namespace_id,
      ...(personal ? { isPersonalAccount: true } : {}),
      ...(session_group_id ? { sessionGroupId: session_group_id } : {}),
      expiresAt: expires_at,
    };
  }

  bindDevice(token: string, deviceId: string | undefined): string | null {
    const id = z.uuid().safeParse(deviceId);
    const db = this.getDb();
    const tokenHash = hashToken(token);
    const current = rawSessionDeviceRowSchema.safeParse(
      db.prepare('SELECT device_id FROM host_sessions WHERE token_hash = ?').get(tokenHash),
    );
    if (!current.success || !current.data) {
      return null;
    }
    const rawDeviceId = current.data.device_id;
    const existingValid = z.uuid().safeParse(rawDeviceId);
    if (existingValid.success) {
      return existingValid.data;
    }
    const healed = id.success ? id.data : null;
    if (rawDeviceId !== healed) {
      db.prepare('UPDATE host_sessions SET device_id = ? WHERE token_hash = ?').run(healed, tokenHash);
    }
    return healed;
  }

  createPersonalSessions(input: {
    accountId: string;
    namespaceId: string;
    nowIso: string;
    ttlMs: number;
    deviceId?: string | undefined;
    sessionGroupId?: string | undefined;
  }) {
    const db = this.getDb();
    const student = z
      .object({ student_id: z.string(), display_name: z.string() })
      .optional()
      .parse(
        db
          .prepare('SELECT student_id, display_name FROM host_students WHERE namespace_id = ? ORDER BY created_at, rowid LIMIT 1')
          .get(input.namespaceId),
      );
    if (!student || readStudentLoginSettings(db, input.namespaceId, student.student_id)?.archived !== false) return null;
    return db
      .transaction(() => {
        const sessionGroupId = input.sessionGroupId?.trim() || crypto.randomUUID();
        const common = { ...input, isPersonalAccount: true, sessionGroupId };
        return {
          student,
          sessionGroupId,
          teacherSession: this.createSession({ ...common, subjectType: 'teacher', subjectId: input.accountId }),
          studentSession: this.createSession({ ...common, subjectType: 'student', subjectId: student.student_id }),
        };
      })
      .immediate();
  }

  revokePersonalStudents(namespaceId: string): void {
    this.getDb().prepare("DELETE FROM host_sessions WHERE subject_type = 'student' AND namespace_id = ?").run(namespaceId);
  }

  revokeToken(token: string): void {
    this.getDb().prepare('DELETE FROM host_sessions WHERE token_hash = ?').run(hashToken(token));
  }

  revokeSessionOrPair(token: string): { readonly revoked: boolean; readonly paired: boolean } {
    const db = this.getDb();
    const tokenHash = hashToken(token);
    return db
      .transaction(() => {
        const rawRow = db
          .prepare('SELECT namespace_id, is_personal_account, session_group_id FROM host_sessions WHERE token_hash = ?')
          .get(tokenHash);
        if (!rawRow) return { revoked: false, paired: false };
        const deleted = db.prepare('DELETE FROM host_sessions WHERE token_hash = ?').run(tokenHash).changes > 0;
        const parsed = tolerantSessionRevokeRowSchema.safeParse(rawRow);
        if (!parsed.success) {
          return { revoked: deleted, paired: false };
        }
        const sessionGroupId =
          typeof parsed.data.session_group_id === 'string' && parsed.data.session_group_id.trim().length > 0
            ? parsed.data.session_group_id.trim()
            : null;
        if (sessionGroupId !== null) {
          db.prepare('DELETE FROM host_sessions WHERE session_group_id = ?').run(sessionGroupId);
          return { revoked: true, paired: true };
        }
        const namespaceId =
          typeof parsed.data.namespace_id === 'string' && parsed.data.namespace_id.length > 0
            ? parsed.data.namespace_id
            : null;
        const rawFlag = parsed.data.is_personal_account;
        const isPersonal =
          rawFlag === 1 ||
          rawFlag === true ||
          rawFlag === '1' ||
          (namespaceId !== null && personalAccountOwner(db, namespaceId) !== undefined);
        if (isPersonal && namespaceId !== null) {
          db.prepare('DELETE FROM host_sessions WHERE namespace_id = ? AND is_personal_account = 1').run(namespaceId);
          return { revoked: true, paired: true };
        }
        return { revoked: deleted, paired: false };
      })
      .immediate();
  }

  revokeBySubject(subjectType: 'teacher' | 'student', subjectId: string): number {
    const res = this.getDb().prepare('DELETE FROM host_sessions WHERE subject_type = ? AND subject_id = ?').run(subjectType, subjectId);
    return res.changes;
  }

  pruneExpired(nowIso: string): number {
    const res = this.getDb().prepare('DELETE FROM host_sessions WHERE expires_at <= ?').run(nowIso);
    return res.changes;
  }
}
