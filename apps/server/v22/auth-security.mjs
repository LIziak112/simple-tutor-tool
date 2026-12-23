import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const LOGIN_RATE_WINDOW_MS = 10 * 60_000;
export const LOGIN_RATE_MAX_FAILURES = 5;
export const LOGIN_RATE_LOCK_MS = 10 * 60_000;
export const DEFAULT_SESSION_TTL_MS = 3_600_000;

export const LOCKED_MESSAGE = '尝试次数过多，已暂时锁定，请约 10 分钟后再试';
export const INVALID_CREDENTIALS_MESSAGE = '登录名或密码不正确，请检查后再试';

export function ensureAuthSecuritySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions_v22(
      sid TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      space_id TEXT NOT NULL,
      role TEXT NOT NULL,
      tls INTEGER NOT NULL CHECK(tls IN (0,1)),
      expires_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS login_rate_limits_v22(
      scope_key TEXT PRIMARY KEY,
      fail_count INTEGER NOT NULL,
      first_fail_ms INTEGER NOT NULL,
      locked_until_ms INTEGER NOT NULL
    ) STRICT;
  `);
}

export function createPersistentSessionStore(db) {
  ensureAuthSecuritySchema(db);
  const stmtGet = db.prepare(
    'SELECT sid, principal_id, space_id, role, tls, expires_at_ms FROM sessions_v22 WHERE sid=?',
  );
  const stmtUpsert = db.prepare(
    'INSERT OR REPLACE INTO sessions_v22(sid, principal_id, space_id, role, tls, expires_at_ms) VALUES(?,?,?,?,?,?)',
  );
  const stmtDel = db.prepare('DELETE FROM sessions_v22 WHERE sid=?');
  const stmtPrune = db.prepare('DELETE FROM sessions_v22 WHERE expires_at_ms <= ?');
  const stmtAll = db.prepare(
    'SELECT sid, principal_id, space_id, role, tls, expires_at_ms FROM sessions_v22',
  );

  function toEntry(row) {
    return {
      actor: { id: row.principal_id, space: row.space_id, role: row.role },
      tls: row.tls === 1,
      until: row.expires_at_ms,
    };
  }

  function pruneExpired(nowMs = Date.now()) {
    stmtPrune.run(nowMs);
  }

  function get(sid) {
    if (!sid || typeof sid !== 'string') return undefined;
    const row = stmtGet.get(sid);
    if (!row) return undefined;
    if (row.expires_at_ms <= Date.now()) {
      stmtDel.run(sid);
      return undefined;
    }
    return toEntry(row);
  }

  function set(sid, entry) {
    if (!sid || !entry?.actor) return store;
    const until = Number.isFinite(entry.until) ? Math.floor(entry.until) : Date.now() + DEFAULT_SESSION_TTL_MS;
    stmtUpsert.run(
      String(sid),
      String(entry.actor.id),
      String(entry.actor.space),
      String(entry.actor.role),
      entry.tls ? 1 : 0,
      until,
    );
    return store;
  }

  function del(sid) {
    if (!sid || typeof sid !== 'string') return false;
    return stmtDel.run(sid).changes > 0;
  }

  function has(sid) {
    return get(sid) !== undefined;
  }

  function issueSession({ actor, tls, ttlMs = DEFAULT_SESSION_TTL_MS, nowMs = Date.now() }) {
    const sid = randomBytes(32).toString('hex');
    set(sid, { actor, tls: Boolean(tls), until: nowMs + ttlMs });
    return sid;
  }

  function getSession(sid, tls, nowMs = Date.now()) {
    const entry = get(sid);
    if (!entry) return null;
    if (entry.tls !== Boolean(tls) || entry.until <= nowMs) {
      if (entry.until <= nowMs) del(sid);
      return null;
    }
    return entry;
  }

  function* entries() {
    const rows = stmtAll.all();
    const nowMs = Date.now();
    for (const row of rows) {
      if (row.expires_at_ms <= nowMs) {
        stmtDel.run(row.sid);
        continue;
      }
      yield [row.sid, toEntry(row)];
    }
  }

  const store = {
    get,
    set,
    delete: del,
    has,
    // Keep SQLite sessions persistent across graceful restarts (svc.close()).
    clear() {},
    issueSession,
    getSession,
    deleteSession: del,
    pruneExpired,
    entries,
    [Symbol.iterator]: entries,
  };
  return store;
}

export function extractClientIp(req, trustProxy = false) {
  if (trustProxy) {
    const xff = req?.headers?.['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim().length > 0) {
      return xff.split(',')[0].trim();
    }
  }
  return String(req?.socket?.remoteAddress || '127.0.0.1').trim() || '127.0.0.1';
}

export function buildLoginRateScope(req, accountIdent, trustProxy = false) {
  const ip = extractClientIp(req, trustProxy);
  const norm = String(accountIdent ?? '').trim().toLowerCase() || '_anonymous_';
  return `${ip}:${norm}`;
}

export function isRateLimited(db, scopeKey, nowMs = Date.now()) {
  const row = db
    .prepare('SELECT fail_count, first_fail_ms, locked_until_ms FROM login_rate_limits_v22 WHERE scope_key=?')
    .get(scopeKey);
  if (!row) return { locked: false, retryAfterSec: 0 };
  if (row.locked_until_ms > nowMs) {
    return {
      locked: true,
      retryAfterSec: Math.max(1, Math.ceil((row.locked_until_ms - nowMs) / 1000)),
    };
  }
  return { locked: false, retryAfterSec: 0 };
}

export function recordLoginFailure(db, scopeKey, nowMs = Date.now()) {
  const row = db
    .prepare('SELECT fail_count, first_fail_ms, locked_until_ms FROM login_rate_limits_v22 WHERE scope_key=?')
    .get(scopeKey);
  let failCount = 1;
  let firstFailMs = nowMs;
  if (row && nowMs - row.first_fail_ms <= LOGIN_RATE_WINDOW_MS && row.locked_until_ms <= nowMs) {
    failCount = row.fail_count + 1;
    firstFailMs = row.first_fail_ms;
  } else if (row && row.locked_until_ms > nowMs) {
    return { locked: true, failCount: row.fail_count, lockedUntilMs: row.locked_until_ms };
  }
  const lockedUntilMs = failCount >= LOGIN_RATE_MAX_FAILURES ? nowMs + LOGIN_RATE_LOCK_MS : 0;
  db.prepare(
    'INSERT OR REPLACE INTO login_rate_limits_v22(scope_key, fail_count, first_fail_ms, locked_until_ms) VALUES(?,?,?,?)',
  ).run(scopeKey, failCount, firstFailMs, lockedUntilMs);
  return { locked: lockedUntilMs > nowMs, failCount, lockedUntilMs };
}

export function clearLoginFailures(db, scopeKey) {
  db.prepare('DELETE FROM login_rate_limits_v22 WHERE scope_key=?').run(scopeKey);
}

export function sendAuthJsonError(res, status, error, message) {
  const buf = Buffer.from(JSON.stringify({ ok: false, error, message }), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
  });
  res.end(buf);
  return true;
}

export function loadOrCreateInstanceSecret(dir) {
  const keyPath = join(dir, 'secret.key');
  if (existsSync(keyPath)) {
    const existing = readFileSync(keyPath, 'utf8').trim();
    if (existing.length > 0) return existing;
  }
  const generated = randomBytes(32).toString('hex');
  writeFileSync(keyPath, generated, { mode: 0o600 });
  return generated;
}

const MIME_BY_EXT = Object.freeze({
  '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.webm': 'video/webm',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
});

export function inferMediaMimeType(bytes, filename = '', declaredMime = '') {
  if (declaredMime && declaredMime !== 'application/octet-stream') return declaredMime;
  const lower = String(filename || '').toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot >= 0) {
    const ext = lower.slice(dot);
    if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  }
  if (Buffer.isBuffer(bytes) && bytes.length >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'application/pdf';
    if (bytes.length >= 8 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') return 'video/mp4';
    if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WAVE') return 'audio/wav';
    if (bytes.subarray(0, 4).toString('ascii') === 'OggS') return 'audio/ogg';
    if (bytes.subarray(0, 4).toString('hex') === '1a45dfa3') return 'video/webm';
    if (bytes.subarray(0, 3).toString('ascii') === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  }
  return declaredMime || 'application/octet-stream';
}

export function sendMediaWithRange(req, res, rawBytes, { contentType = '', filename = '', cacheControl = 'private, no-store' } = {}) {
  const bytes = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  const resolvedMime = inferMediaMimeType(bytes, filename, contentType);
  const total = bytes.length;
  const baseHeaders = {
    'Content-Type': resolvedMime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  };
  const rangeHeader = typeof req?.headers?.range === 'string' ? req.headers.range.trim() : '';
  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
    if (!m || total === 0) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
      res.end();
      return true;
    }
    const [, startStr, endStr] = m;
    let start;
    let end;
    if (startStr === '' && endStr === '') {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
      res.end();
      return true;
    }
    if (startStr === '') {
      const suffix = Number(endStr);
      if (!Number.isInteger(suffix) || suffix <= 0) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
        res.end();
        return true;
      }
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = Number(startStr);
      end = endStr === '' ? total - 1 : Math.min(Number(endStr), total - 1);
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= total || start > end) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
      res.end();
      return true;
    }
    const chunk = bytes.subarray(start, end + 1);
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(chunk.length),
    });
    res.end(req.method === 'HEAD' ? undefined : chunk);
    return true;
  }
  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': String(total),
  });
  res.end(req.method === 'HEAD' ? undefined : bytes);
  return true;
}
