/**
 * Deterministic SQLite-backed login & invite brute-force protection state machine
 * and trusted-proxy-aware client IP resolver.
 *
 * Isolates consecutive credential failure counters by `(portal, normalizedLoginName, clientIp)`,
 * driven strictly by injected `Clock` (`nowIso`) so lockouts survive restarts and
 * virtual-clock tests verify 10-minute unlock with zero wall-clock sleep.
 */
import net from 'node:net';
import type Database from 'better-sqlite3';
import { z } from 'zod';

const LOGIN_FAILURE_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LOCKOUT_DURATION_MS = 10 * 60 * 1000;
const LOGIN_MAX_CONSECUTIVE_FAILURES = 5;
const LOGIN_LOCKED_MESSAGE = '连续输错次数过多，账号已临时锁定，请 10 分钟后再试。';

const rateLimitRowSchema = z.object({
  failed_count: z.number().int().nonnegative(),
  first_failed_at_ms: z.number().int(),
  locked_until_ms: z.number().int().nullable(),
});

type IpFamily = 'ipv4' | 'ipv6';

export type RequestIpContext = {
  readonly req: { readonly header: (name: string) => string | undefined };
  readonly env?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function normalizeIpAddress(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let value = raw.trim().toLowerCase();
  if (!value) return null;

  if (value.startsWith('[')) {
    const closeIdx = value.indexOf(']');
    if (closeIdx <= 1) return null;
    value = value.slice(1, closeIdx);
  } else {
    const firstColon = value.indexOf(':');
    const lastColon = value.lastIndexOf(':');
    if (firstColon > 0 && firstColon === lastColon) {
      const maybeHost = value.slice(0, firstColon);
      const maybePort = value.slice(firstColon + 1);
      if (/^\d+$/.test(maybePort) && net.isIP(maybeHost) === 4) {
        value = maybeHost;
      }
    }
  }

  const zoneIdx = value.indexOf('%');
  if (zoneIdx > 0) value = value.slice(0, zoneIdx);

  if (value.startsWith('::ffff:')) {
    const mappedV4 = value.slice('::ffff:'.length);
    if (net.isIP(mappedV4) === 4) return mappedV4;
  }

  const ver = net.isIP(value);
  if (ver === 4 || ver === 6) return value;
  return null;
}

function ipFamilyOf(ip: string): IpFamily | null {
  const ver = net.isIP(ip);
  return ver === 4 ? 'ipv4' : ver === 6 ? 'ipv6' : null;
}

function isTruthyEnvFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

export type TrustedProxyPolicy = {
  readonly enabled: boolean;
  readonly hasExplicitEntries: boolean;
  isTrusted(ip: string): boolean;
};

function addLoopbackRanges(blockList: net.BlockList): void {
  blockList.addSubnet('127.0.0.0', 8, 'ipv4');
  blockList.addAddress('::1', 'ipv6');
}

export function buildTrustedProxyPolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): TrustedProxyPolicy {
  const trustProxyFlag = isTruthyEnvFlag(env['TRUST_PROXY']);
  const rawList = (env['TRUSTED_PROXIES'] ?? '').trim();
  if (!trustProxyFlag && rawList.length === 0) {
    return {
      enabled: false,
      hasExplicitEntries: false,
      isTrusted: () => false,
    };
  }

  const blockList = new net.BlockList();
  // Loopback (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`) is trusted by default once proxy trust is enabled.
  addLoopbackRanges(blockList);

  let addedExplicit = false;
  if (rawList.length > 0) {
    for (const token of rawList.split(',')) {
      const entry = token.trim().toLowerCase();
      if (!entry) continue;
      if (entry === 'loopback') {
        addLoopbackRanges(blockList);
        addedExplicit = true;
        continue;
      }
      const slashIdx = entry.indexOf('/');
      if (slashIdx > 0) {
        const rawNet = entry.slice(0, slashIdx);
        const rawPrefix = entry.slice(slashIdx + 1);
        const normNet = normalizeIpAddress(rawNet);
        const family = normNet ? ipFamilyOf(normNet) : null;
        if (!normNet || !family || !/^\d+$/.test(rawPrefix)) continue;
        const maxPrefix = family === 'ipv4' ? 32 : 128;
        const prefix = Number(rawPrefix);
        if (prefix < 0 || prefix > maxPrefix) continue;
        blockList.addSubnet(normNet, prefix, family);
        addedExplicit = true;
      } else {
        const normIp = normalizeIpAddress(entry);
        const family = normIp ? ipFamilyOf(normIp) : null;
        if (!normIp || !family) continue;
        blockList.addAddress(normIp, family);
        addedExplicit = true;
      }
    }
  }

  return {
    enabled: trustProxyFlag || addedExplicit,
    hasExplicitEntries: addedExplicit,
    isTrusted(ip: string): boolean {
      const normalized = normalizeIpAddress(ip);
      const family = normalized ? ipFamilyOf(normalized) : null;
      if (!normalized || !family) return false;
      return blockList.check(normalized, family);
    },
  };
}

export function extractSocketRemoteAddress(c: { readonly env?: unknown }): string | null {
  const env = c.env;
  if (!isRecord(env)) return null;
  if (typeof env['remoteAddress'] === 'string') {
    return normalizeIpAddress(env['remoteAddress']);
  }
  const bindings = isRecord(env['server']) ? env['server'] : env;
  const incoming = isRecord(bindings['incoming']) ? bindings['incoming'] : null;
  const socket = incoming && isRecord(incoming['socket']) ? incoming['socket'] : null;
  if (socket && typeof socket['remoteAddress'] === 'string') {
    return normalizeIpAddress(socket['remoteAddress']);
  }
  return null;
}

export function isTrustedProxyPeer(
  remoteAddress: string | null,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const policy = buildTrustedProxyPolicy(env);
  if (!policy.enabled) return false;
  const effectivePeer = remoteAddress ?? '127.0.0.1';
  return policy.isTrusted(effectivePeer);
}

export function extractLoginClientIp(
  c: RequestIpContext,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const socketIp = extractSocketRemoteAddress(c);
  const policy = buildTrustedProxyPolicy(env);

  if (!policy.enabled) {
    return socketIp ?? 'local';
  }

  const effectivePeerIp = socketIp ?? '127.0.0.1';
  if (!policy.isTrusted(effectivePeerIp)) {
    return effectivePeerIp;
  }

  const rawForwarded = c.req.header('x-forwarded-for');
  if (rawForwarded) {
    const hops = rawForwarded
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    for (let idx = hops.length - 1; idx >= 0; idx -= 1) {
      const normalizedHop = normalizeIpAddress(hops[idx]);
      if (!normalizedHop) {
        // Malformed hop encountered while scanning right-to-left: stop before attacker-controlled prefix.
        break;
      }
      if (!policy.isTrusted(normalizedHop)) {
        return normalizedHop.slice(0, 64);
      }
    }
  }

  return socketIp ?? 'local';
}

export function buildLoginRateLimitScopeKey(
  input:
    | {
        readonly portal: 'teacher' | 'personal' | 'personal_register';
        readonly loginName: string;
        readonly clientIp: string;
      }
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

type LoginRateLimitPrecheckResult =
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

type LoginCredentialFailureResult =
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
