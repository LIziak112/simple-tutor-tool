import crypto from 'node:crypto';

const EPHEMERAL_DEV_SECRET = crypto.randomBytes(32).toString('hex');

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
