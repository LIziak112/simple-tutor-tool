/**
 * Deterministic SQLite-backed login brute-force protection state machine.
 *
 * Isolates consecutive credential failure counters by `(portal, normalizedLoginName, clientIp)`,
 * driven strictly by injected `Clock` (`nowIso`) so lockouts survive restarts and
 * virtual-clock tests verify 10-minute unlock with zero wall-clock sleep.
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';

export const LOGIN_FAILURE_WINDOW_MS = 10 * 60 * 1000;
export const LOGIN_LOCKOUT_DURATION_MS = 10 * 60 * 1000;
export const LOGIN_MAX_CONSECUTIVE_FAILURES = 5;
export const LOGIN_LOCKED_MESSAGE = '连续输错次数过多，账号已临时锁定，请 10 分钟后再试。';

const rateLimitRowSchema = z.object({
  failed_count: z.number().int().nonnegative(),
  first_failed_at_ms: z.number().int(),
  locked_until_ms: z.number().int().nullable(),
});

export function extractLoginClientIp(c: { req: { header: (name: string) => string | undefined } }): string {
  const realIp = c.req.header('x-real-ip')?.trim();
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  const candidate = (realIp || forwarded || '').toLowerCase().slice(0, 64);
  return candidate.length > 0 ? candidate : 'local';
}

export function buildLoginRateLimitScopeKey(
  input:
    | { readonly portal: 'teacher' | 'personal'; readonly loginName: string; readonly clientIp: string }
    | {
        readonly portal: 'student';
        readonly loginName: string;
        readonly teacherLoginName?: string | null | undefined;
        readonly clientIp: string;
      },
): string {
  const normalizedLogin = input.loginName.trim().toLowerCase();
  if (input.portal === 'student') {
    const normalizedTeacher = (input.teacherLoginName ?? '').trim().toLowerCase();
    return `student:${normalizedTeacher}:${normalizedLogin}:${input.clientIp}`;
  }
  return `${input.portal}:${normalizedLogin}:${input.clientIp}`;
}

export type LoginRateLimitPrecheckResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSeconds: number; readonly message: string };

export function checkLoginRateLimit(
  db: Database.Database,
  scopeKey: string,
  nowIso: string,
): LoginRateLimitPrecheckResult {
  const nowMs = Date.parse(nowIso);
  const row = rateLimitRowSchema
    .optional()
    .parse(
      db
        .prepare(
          'SELECT failed_count, first_failed_at_ms, locked_until_ms FROM host_login_rate_limits WHERE scope_key = ?',
        )
        .get(scopeKey),
    );
  if (!row) return { allowed: true };

  if (row.locked_until_ms !== null) {
    if (nowMs < row.locked_until_ms) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((row.locked_until_ms - nowMs) / 1000)),
        message: LOGIN_LOCKED_MESSAGE,
      };
    }
    db.prepare('DELETE FROM host_login_rate_limits WHERE scope_key = ?').run(scopeKey);
    return { allowed: true };
  }

  if (nowMs - row.first_failed_at_ms >= LOGIN_FAILURE_WINDOW_MS) {
    db.prepare('DELETE FROM host_login_rate_limits WHERE scope_key = ?').run(scopeKey);
  }
  return { allowed: true };
}

export type LoginCredentialFailureResult =
  | { readonly locked: false; readonly failedCount: number }
  | { readonly locked: true; readonly retryAfterSeconds: number; readonly message: string };

export function recordLoginCredentialFailure(
  db: Database.Database,
  scopeKey: string,
  nowIso: string,
): LoginCredentialFailureResult {
  const nowMs = Date.parse(nowIso);
  return db
    .transaction((): LoginCredentialFailureResult => {
      db.prepare(
        `DELETE FROM host_login_rate_limits
         WHERE (locked_until_ms IS NOT NULL AND locked_until_ms <= ?)
            OR (locked_until_ms IS NULL AND ? - first_failed_at_ms >= ?)`,
      ).run(nowMs, nowMs, LOGIN_FAILURE_WINDOW_MS);

      const existing = rateLimitRowSchema
        .optional()
        .parse(
          db
            .prepare(
              'SELECT failed_count, first_failed_at_ms, locked_until_ms FROM host_login_rate_limits WHERE scope_key = ?',
            )
            .get(scopeKey),
        );

      if (existing && existing.locked_until_ms !== null && nowMs < existing.locked_until_ms) {
        return {
          locked: true,
          retryAfterSeconds: Math.max(1, Math.ceil((existing.locked_until_ms - nowMs) / 1000)),
          message: LOGIN_LOCKED_MESSAGE,
        };
      }

      const windowExpired =
        !existing ||
        existing.locked_until_ms !== null ||
        nowMs - existing.first_failed_at_ms >= LOGIN_FAILURE_WINDOW_MS;
      const failedCount = windowExpired ? 1 : existing.failed_count + 1;
      const firstFailedAtMs = windowExpired ? nowMs : existing.first_failed_at_ms;
      const lockedUntilMs =
        failedCount >= LOGIN_MAX_CONSECUTIVE_FAILURES ? nowMs + LOGIN_LOCKOUT_DURATION_MS : null;

      db.prepare(
        `INSERT INTO host_login_rate_limits (scope_key, failed_count, first_failed_at_ms, locked_until_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           failed_count = excluded.failed_count,
           first_failed_at_ms = excluded.first_failed_at_ms,
           locked_until_ms = excluded.locked_until_ms`,
      ).run(scopeKey, failedCount, firstFailedAtMs, lockedUntilMs);

      if (lockedUntilMs !== null) {
        return {
          locked: true,
          retryAfterSeconds: Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 1000)),
          message: LOGIN_LOCKED_MESSAGE,
        };
      }
      return { locked: false, failedCount };
    })
    .immediate();
}

export function clearLoginRateLimit(db: Database.Database, scopeKey: string): void {
  db.prepare('DELETE FROM host_login_rate_limits WHERE scope_key = ?').run(scopeKey);
}
