import { serve } from '@hono/node-server';
import { join } from 'node:path';
import { createOwnClassV3Server } from '../../../apps/server/dist/v3-app.js';

const dir = process.env.OWNCLASS_DATA_DIR;
if (!process.send || !dir) throw new Error('Run this server through the PR #228 test fixture');

let now = process.env.OWNCLASS_TEST_TIME;
const server = createOwnClassV3Server({
  databasePath: join(dir, 'ownclass.db'),
  blobDir: join(dir, 'blobs'),
  backupDir: join(dir, 'backups'),
  webRoot: process.env.OWNCLASS_TEST_WEB_ROOT,
  clock: { nowIso: () => now, monotonicMs: () => Date.parse(now) },
});
const listener = serve({ fetch: server.app.fetch, hostname: '127.0.0.1', port: 0 }, ({ port }) => {
  process.send({ port });
});

process.on('message', message => {
  if (message?.type === 'ownclass.shutdown') {
    shutdown();
  } else if (typeof message?.time === 'string') {
    now = message.time;
    process.send({ time: now });
  }
});
function shutdown() {
  listener.close(error => {
    server.close();
    process.exit(error ? 1 : 0);
  });
  listener.closeIdleConnections();
}
process.once('SIGTERM', shutdown);
