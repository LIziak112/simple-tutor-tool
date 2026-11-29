import crypto from 'node:crypto';

const HEX_RE = /^[0-9a-f]+$/i;
const DUMMY_SALT = '00000000000000000000000000000000';

export function hashHostPassword(password: string, saltHex: string): string {
  return crypto.scryptSync(password, saltHex, 64).toString('hex');
}

export function dummyHostPasswordWork(password: string): void {
  crypto.scryptSync(password, DUMMY_SALT, 64);
}

/**
 * Verifies both native v3 hex scrypt hashes (UTF-8 salt string, N=16384, r=8, p=1, dkLen=64)
 * and migrated v2 `scrypt$N$r$p$<saltHex>$<hashHex>` hashes (raw salt Buffer).
 */
export function verifyHostPassword(password: string, saltHex: string, expectedHash: string): boolean {
  if (expectedHash.startsWith('scrypt$')) {
    const parts = expectedHash.split('$');
    if (parts.length !== 6) return false;
    const n = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const v2SaltHex = parts[4] ?? '';
    const v2HashHex = parts[5] ?? '';
    if (
      !Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p) ||
      n <= 0 || r <= 0 || p <= 0 ||
      v2SaltHex.length === 0 || v2SaltHex.length % 2 !== 0 || !HEX_RE.test(v2SaltHex) ||
      v2HashHex.length === 0 || v2HashHex.length % 2 !== 0 || !HEX_RE.test(v2HashHex)
    ) {
      return false;
    }
    const expected = Buffer.from(v2HashHex, 'hex');
    const actual = crypto.scryptSync(password, Buffer.from(v2SaltHex, 'hex'), expected.length, {
      N: n,
      r,
      p,
      maxmem: 128 * n * r * 2,
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }
  if (!expectedHash || expectedHash.length % 2 !== 0 || !HEX_RE.test(expectedHash)) {
    return false;
  }
  const actual = crypto.scryptSync(password, saltHex, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
