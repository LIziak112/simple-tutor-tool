import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const SUBPROCESS_SERVER_ENTRY = `
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { createOwnClassV3Server } from './apps/server/dist/v3-app.js';

const data = process.env.OWNCLASS_DATA_DIR;
process.env.OWNCLASS_SECRET_KEY = fs.readFileSync(path.join(data, 'secret.key'), 'utf8').trim();
const fixedIso = process.env.OWNCLASS_HARNESS_NOW;
const clockFile = process.env.OWNCLASS_HARNESS_CLOCK_FILE;
const nowIso = clockFile ? () => fs.readFileSync(clockFile, 'utf8') : () => fixedIso;
const webRoot = process.env.OWNCLASS_HARNESS_WEB_ROOT;
const app = createOwnClassV3Server({
  databasePath: path.join(data, 'ownclass.db'),
  blobDir: path.join(data, 'blobs'),
  backupDir: path.join(data, 'backups'),
  sharedDir: path.join(data, 'shared'),
  ...(webRoot ? { webRoot } : {}),
  clock: { nowIso, monotonicMs: () => Date.parse(nowIso()) },
});
const server = createServer(getRequestListener(app.app.fetch));
server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\\n'));
process.once('message', () => {
  server.close(() => { app.close(); process.exit(0); });
  server.closeIdleConnections?.();
});
`;

/**
 * Unified v3 test server harness supporting:
 * 1. Default in-process loopback (`listen: false, subprocess: false`): zero-socket `app.app.fetch(new Request(...))`
 *    with real `app.close()` + disk reopen + fresh auth login on `restart(newDataDir)`.
 * 2. Lightweight in-process local port listener (`listen: true`): binds `127.0.0.1:0` with `closeIdleConnections()`
 *    for external headless Chromium tests without spawning `node -e` child processes.
 * 3. Real child-process lifecycle (`subprocess: true`): spawns isolated Node HTTP server over IPC to preserve
 *    subprocess startup, random TCP port binding, and graceful shutdown coverage.
 */
export function createV3TestServer({
  initialDataDir,
  clock,
  accounts = [],
  webRoot,
  listen = false,
  subprocess = false,
  clockFilePath,
  cwd = REPO_ROOT,
}) {
  const hadPrevSecret = Object.prototype.hasOwnProperty.call(process.env, 'OWNCLASS_SECRET_KEY');
  const prevSecret = process.env.OWNCLASS_SECRET_KEY;

  const portals = new Map(
    accounts.map((acc) => [acc.role, acc.portal ?? (acc.role === 'teacher' ? 'teacher' : 'student')]),
  );
  const cookies = new Map();

  let appInstance = null;
  let httpServer = null;
  let proc = null;
  let baseOrigin = 'http://127.0.0.1';
  let activeSecretKey = '';

  function restoreEnvSecret() {
    if (hadPrevSecret) process.env.OWNCLASS_SECRET_KEY = prevSecret;
    else delete process.env.OWNCLASS_SECRET_KEY;
  }

  async function dispatchRequest(url, init) {
    if (subprocess) {
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error('Subprocess test server is stopped; call restart() before issuing requests.');
      }
      return fetch(baseOrigin + url, init);
    }
    if (!appInstance) {
      throw new Error('In-process test server is stopped; call restart() before issuing requests.');
    }
    process.env.OWNCLASS_SECRET_KEY = activeSecretKey;
    return appInstance.app.fetch(new Request(baseOrigin + url, init));
  }

  async function http(role, url, data, { status = 200, method = data === undefined ? 'GET' : 'POST', raw = false } = {}) {
    const cookie = role ? cookies.get(role) : undefined;
    const portal = role ? portals.get(role) ?? (role === 'teacher' ? 'teacher' : 'student') : undefined;
    const init = {
      method,
      headers: {
        ...(cookie ? { cookie, 'x-portal': portal } : {}),
        'content-type': 'application/json',
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    };
    const r = await dispatchRequest(url, init);
    if (raw) {
      assert.equal(r.status, status, url);
      return Buffer.from(await r.arrayBuffer());
    }
    const body = await r.json();
    assert.equal(r.status, status, `${url} ${JSON.stringify(body)}`);
    if (!role) {
      const setCookie = r.headers.getSetCookie?.()[0] ?? r.headers.get('set-cookie');
      return setCookie?.split(';')[0];
    }
    return body.data ?? body.value ?? body;
  }

  async function stop() {
    cookies.clear();
    if (proc) {
      const child = proc;
      proc = null;
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.send('close');
        assert.deepEqual(await exited, [0, null]);
      }
    }
    if (httpServer) {
      const srv = httpServer;
      httpServer = null;
      await new Promise((resolve) => {
        srv.close(() => resolve());
        srv.closeIdleConnections?.();
        srv.closeAllConnections?.();
      });
    }
    if (appInstance) {
      const inst = appInstance;
      appInstance = null;
      inst.close();
    }
    baseOrigin = 'http://127.0.0.1';
    restoreEnvSecret();
  }

  async function restart(dataDir = initialDataDir) {
    await stop();
    const secretPath = path.join(dataDir, 'secret.key');
    activeSecretKey = fs.readFileSync(secretPath, 'utf8').trim();

    if (subprocess) {
      const env = {
        ...process.env,
        OWNCLASS_DATA_DIR: dataDir,
        OWNCLASS_HARNESS_NOW: clock.nowIso(),
        ...(clockFilePath ? { OWNCLASS_HARNESS_CLOCK_FILE: clockFilePath } : {}),
        ...(webRoot ? { OWNCLASS_HARNESS_WEB_ROOT: webRoot } : {}),
      };
      delete env.OWNCLASS_SECRET_KEY;
      proc = spawn(process.execPath, ['--input-type=module', '-e', SUBPROCESS_SERVER_ENTRY], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env,
      });
      let stderr = '';
      proc.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
      const port = await Promise.race([
        once(proc.stdout, 'data').then(([out]) => String(out).trim()),
        once(proc, 'exit').then(() => { throw new Error(stderr || 'subprocess test server exited'); }),
      ]);
      assert.match(port, /^\d+$/);
      baseOrigin = `http://127.0.0.1:${port}`;
    } else {
      process.env.OWNCLASS_SECRET_KEY = activeSecretKey;
      appInstance = createOwnClassV3Server({
        databasePath: path.join(dataDir, 'ownclass.db'),
        blobDir: path.join(dataDir, 'blobs'),
        backupDir: path.join(dataDir, 'backups'),
        sharedDir: path.join(dataDir, 'shared'),
        ...(webRoot ? { webRoot } : {}),
        clock,
      });
      if (listen) {
        httpServer = createServer(
          getRequestListener((req) => {
            process.env.OWNCLASS_SECRET_KEY = activeSecretKey;
            return appInstance.app.fetch(req);
          }),
        );
        httpServer.listen(0, '127.0.0.1');
        await once(httpServer, 'listening');
        baseOrigin = `http://127.0.0.1:${httpServer.address().port}`;
      } else {
        baseOrigin = 'http://127.0.0.1';
      }
    }

    for (const acc of accounts) {
      const cookie = await http(null, acc.loginPath, acc.body);
      assert.ok(cookie, `Missing login cookie for ${acc.role}`);
      cookies.set(acc.role, cookie);
    }
  }

  return {
    http,
    student: (...args) => http('student', ...args),
    teacher: (...args) => http('teacher', ...args),
    restart,
    stop,
    origin: () => baseOrigin,
  };
}
