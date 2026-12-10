/**
 * OwnClass v3 Production / Dev Server Entrypoint (`npm run dev:server`)
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createOwnClassV3Server } from './v3-app.js';

const secretKey = process.env['OWNCLASS_SECRET_KEY'];
if (process.env['NODE_ENV'] === 'production' && (!secretKey || secretKey.length < 32)) {
  throw new Error('OWNCLASS_SECRET_KEY must be set (>= 32 chars) in production.');
}

const dataDir = path.resolve(process.env['OWNCLASS_DATA_DIR'] ?? './data');
fs.mkdirSync(dataDir, { recursive: true });
if (fs.existsSync(path.join(dataDir, 'tutor.db'))) {
  throw new Error('Legacy tutor.db detected. Migrate and verify a separate v3 data directory before starting; no automatic migration is available.');
}

if (process.env['NODE_ENV'] !== 'production' && (!secretKey || secretKey.length < 16)) {
  const secretPath = path.join(dataDir, 'secret.key');
  if (!fs.existsSync(secretPath)) fs.writeFileSync(secretPath, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  const stat = fs.lstatSync(secretPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error('Invalid development secret.key file.');
  const persistedKey = fs.readFileSync(secretPath, 'utf8').trim();
  if (persistedKey.length < 32) throw new Error('Development secret.key must contain at least 32 characters.');
  process.env['OWNCLASS_SECRET_KEY'] = persistedKey;
}

const host = process.env['HOST'] ?? '127.0.0.1';
const port = Number(process.env['PORT'] ?? 8787);
const adminPrincipalIds = (process.env['OWNCLASS_ADMIN_IDS'] ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const server = createOwnClassV3Server({
  databasePath: path.join(dataDir, 'ownclass.db'),
  blobDir: path.join(dataDir, 'blobs'),
  backupDir: path.join(dataDir, 'backups'),
  adminPrincipalIds,
  ...(process.env['NODE_ENV'] === 'production'
    ? { webRoot: fileURLToPath(new URL('../../web/dist/', import.meta.url)) }
    : {}),
});

await server.startAutomaticBackups();

const httpServer = serve(
  {
    fetch: (request, env) =>
      server.app.fetch(request, {
        ...env,
        remoteAddress: env?.incoming?.socket?.remoteAddress,
      }),
    hostname: host,
    port,
  },
  (info) => {
    process.stdout.write(`OwnClass v3 Hono server listening on http://${info.address}:${info.port}\n`);
  },
);

let stopping = false;
const shutdown = () => {
  if (stopping) return;
  stopping = true;
  const deadline = setTimeout(() => process.exit(1), 15_000);
  deadline.unref();
  const closeHttp = new Promise<Error | undefined>((resolve) => {
    httpServer.close((error) => resolve(error));
  });
  if ('closeIdleConnections' in httpServer && typeof httpServer.closeIdleConnections === 'function') {
    httpServer.closeIdleConnections();
  }
  void (async () => {
    try {
      const [, httpError] = await Promise.all([server.gracefulClose(), closeHttp]);
      clearTimeout(deadline);
      process.exit(httpError ? 1 : 0);
    } catch {
      process.exit(1);
    }
  })();
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
process.on('message', (message) => {
  if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'ownclass.shutdown') shutdown();
});
