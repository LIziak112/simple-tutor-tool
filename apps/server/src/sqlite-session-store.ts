/**
 * Real SQLite SessionStore for OwnClass Dual-Cookie Authentication
 *
 * Security-hardened (H-4, L-2, C-1):
 * - Stores SHA-256(`token`) hashes (`token_hash`) in SQLite, never plaintext tokens.
 * - Filters expired sessions in SQL when `nowIso` is provided and exposes `pruneExpired(nowIso)`.
 * - Enforces `host_disabled_accounts` exclusion inside `findByToken` so disabled accounts are
 *   immediately rejected across all routes, and exposes `revokeBySubject` for immediate revocation.
 * - Validates `nowIso` and `ttlMs > 0` before inserting.
 */
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { SessionRecord, SessionStore } from '@ownclass/plugins';

const SESSION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS host_sessions (
  token_hash TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('teacher', 'student')),
  subject_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  is_personal_account INTEGER NOT NULL DEFAULT 0,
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

function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export class SqliteSessionStore implements SessionStore {
  private readonly getDb: () => Database.Database;

  constructor(dbOrGetter: Database.Database | (() => Database.Database)) {
    this.getDb = typeof dbOrGetter === 'function' ? dbOrGetter : () => dbOrGetter;
    this.ensureSchema();
  }

  ensureSchema(): void {
    this.getDb().exec(SESSION_SCHEMA_SQL);
  }

  createSession(input: {
    readonly subjectType: 'teacher' | 'student';
    readonly subjectId: string;
    readonly namespaceId: string;
    readonly isPersonalAccount?: boolean;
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

    this.ensureSchema();
    this.getDb()
      .prepare(
        `INSERT INTO host_sessions (token_hash, subject_type, subject_id, namespace_id, is_personal_account, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        tokenHash,
        input.subjectType,
        input.subjectId,
        input.namespaceId,
        input.isPersonalAccount ? 1 : 0,
        expiresAt,
        createdAt
      );

    return {
      token,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      namespaceId: input.namespaceId,
      ...(input.isPersonalAccount ? { isPersonalAccount: true } : {}),
      expiresAt,
    };
  }

  findByToken(token: string, nowIso?: string): SessionRecord | null {
    const tokenHash = hashToken(token);
    const db = this.getDb();
    const sql = nowIso
      ? `SELECT s.subject_type, s.subject_id, s.namespace_id, s.is_personal_account, s.expires_at
         FROM host_sessions s
         WHERE s.token_hash = ? AND s.expires_at > ?
           AND NOT (s.subject_type = 'teacher' AND EXISTS (SELECT 1 FROM host_disabled_accounts d WHERE d.account_id = s.subject_id))`
      : `SELECT s.subject_type, s.subject_id, s.namespace_id, s.is_personal_account, s.expires_at
         FROM host_sessions s
         WHERE s.token_hash = ?
           AND NOT (s.subject_type = 'teacher' AND EXISTS (SELECT 1 FROM host_disabled_accounts d WHERE d.account_id = s.subject_id))`;
    const row = (nowIso
      ? db.prepare(sql).get(tokenHash, nowIso)
      : db.prepare(sql).get(tokenHash)) as
      | {
          subject_type: 'teacher' | 'student';
          subject_id: string;
          namespace_id: string;
          is_personal_account: number;
          expires_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      token,
      subjectType: row.subject_type,
      subjectId: row.subject_id,
      namespaceId: row.namespace_id,
      ...(row.is_personal_account === 1 ? { isPersonalAccount: true } : {}),
      expiresAt: row.expires_at,
    };
  }

  revokeToken(token: string): void {
    this.getDb().prepare('DELETE FROM host_sessions WHERE token_hash = ?').run(hashToken(token));
  }

  revokeBySubject(subjectType: 'teacher' | 'student', subjectId: string): number {
    const res = this.getDb()
      .prepare('DELETE FROM host_sessions WHERE subject_type = ? AND subject_id = ?')
      .run(subjectType, subjectId);
    return res.changes;
  }

  pruneExpired(nowIso: string): number {
    const res = this.getDb().prepare('DELETE FROM host_sessions WHERE expires_at <= ?').run(nowIso);
    return res.changes;
  }
}
