export { decryptSecret, encryptSecret, getSecretMaterialForBackup } from './instance-secrets.js';

/** Neutralizes Excel/Sheets CSV formula injection (=, +, -, @, tab, CR). */
export function escapeCsvCell(raw: string | number): string {
  const s = String(raw);
  const safe = /^[\t\r\n]|^\s*[=+\-@]/.test(s) ? `'${s}` : s;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}
