// Local browser acceptance fixture: never open the normal development database.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
const dir = mkdtempSync(join(tmpdir(), 'ownclass-portal-qa-'));
Object.assign(process.env, { OWNCLASS_DATA_DIR: dir, HOST: '127.0.0.1', PORT: '18787', PUBLIC_URL: 'http://127.0.0.1:15173', DEV_API_PROXY_TARGET: 'http://127.0.0.1:18787' });
await import('../apps/server/dist/start.js');
const vite = await createServer({ root: 'apps/web', cacheDir: join(dir, 'vite-cache'), server: { host: '127.0.0.1', port: 15173, strictPort: true } });
await vite.listen();
