import crypto from 'node:crypto';

export { decryptSecret, encryptSecret, getSecretMaterialForBackup } from './instance-secrets.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Deterministic RFC-4122 UUID projection for non-UUID kernel runIds (e.g. 'run_1'). */
export function runIdToUuid(runId: string): string {
  if (UUID_RE.test(runId)) return runId;
  const h = crypto.createHash('sha256').update(`ownclass:run:${runId}`, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// Same public alias as the original portal's student list; native IDs remain internal.
export function publicHostId(id: string): string {
  if (UUID_RE.test(id)) return id;
  const h = crypto.createHash('sha256').update(id, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const publicStudentId = publicHostId;

/** Neutralizes Excel/Sheets CSV formula injection (=, +, -, @, tab, CR). */
export function escapeCsvCell(raw: string | number): string {
  const s = String(raw);
  const safe = /^[\t\r\n]|^\s*[=+\-@]/.test(s) ? `'${s}` : s;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}
