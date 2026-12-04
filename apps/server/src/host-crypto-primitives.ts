import crypto from 'node:crypto';

const EPHEMERAL_DEV_SECRET = crypto.randomBytes(32).toString('hex');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function getSecretMaterialForBackup(): string {
  const envKey = process.env['OWNCLASS_SECRET_KEY'];
  if (process.env['NODE_ENV'] === 'production' && (!envKey || envKey.length < 32)) {
    throw new Error('OWNCLASS_SECRET_KEY must be set (>= 32 chars) in production.');
  }
  return envKey && envKey.length >= 16 ? envKey : EPHEMERAL_DEV_SECRET;
}

function deriveSecretKey(): Buffer {
  const ikm = getSecretMaterialForBackup();
  return Buffer.from(crypto.hkdfSync('sha256', ikm, 'ownclass-v3-ai-secret-salt', 'student-ai-api-key-v1', 32));
}

export function encryptSecret(plaintext: string): string {
  const key = deriveSecretKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptSecret(encoded: string): string | null {
  const parts = encoded.split('.');
  if (parts.length !== 3) return null;
  try {
    const key = deriveSecretKey();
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

export function runIdToUuid(runId: string): string {
  if (UUID_RE.test(runId)) return runId;
  const h = crypto.createHash('sha256').update(`ownclass:run:${runId}`, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function publicHostId(id: string): string {
  if (UUID_RE.test(id)) return id;
  const h = crypto.createHash('sha256').update(id, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const publicStudentId = publicHostId;

export function toUuidLike(id: string): string {
  if (UUID_LIKE_RE.test(id)) return id;
  const h = crypto.createHash('sha256').update(id, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function escapeCsvCell(raw: string | number): string {
  const s = String(raw);
  const safe = /^[\t\r\n]|^\s*[=+\-@]/.test(s) ? `'${s}` : s;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function readCookieValue(cookieHeader: string | undefined, name: string): string | null {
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
