import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '../..');
const SIDECAR_KINDS = ['authority', 'annotation', 'cognitive'];
const HARNESS_CACHE_ROOT = path.join(os.tmpdir(), 'ownclass-harness-cache-v1');
const BLANK_CACHE_DEP_DIRS = [
  'apps/server/dist',
  'packages/kernel-core/dist',
  'packages/kernel-runtime/dist',
  'packages/ownclass-plugins/dist',
  'packages/authority-store/dist',
  'packages/annotation-store/dist',
  'packages/cognitive-core/dist',
  'packages/contract/dist',
  'packages/grading/dist',
  'packages/md-dsl/dist',
  'packages/better-sqlite3/lib',
];

let blankTemplateDir = null;
let cachedBlankKey = null;

function hashDirJsFiles(hash, rootDir, relDir) {
  const absDir = path.join(rootDir, relDir);
  if (!fs.existsSync(absDir)) {
    hash.update(`missing:${relDir}\0`);
    return;
  }
  const files = fs.globSync('**/*.js', { cwd: absDir }).map((f) => f.replace(/\\/g, '/')).sort();
  for (const rel of files) {
    hash.update(`${relDir}/${rel}\0`);
    hash.update(fs.readFileSync(path.join(absDir, rel)));
    hash.update('\0');
  }
}

export function resolveBlankV3TemplateCacheKey(rootDir = REPO_ROOT) {
  if (rootDir === REPO_ROOT && cachedBlankKey) return cachedBlankKey;
  const h = createHash('sha256');
  h.update('blank-v3-template:v1\0');
  for (const relFile of ['tests/harness/in-process-v3-server.mjs', 'packages/kernel-runtime/src/schema.sql']) {
    const abs = path.join(rootDir, relFile);
    if (fs.existsSync(abs)) {
      h.update(`file:${relFile}\0`);
      h.update(fs.readFileSync(abs));
      h.update('\0');
    }
  }
  for (const relDir of BLANK_CACHE_DEP_DIRS) {
    hashDirJsFiles(h, rootDir, relDir);
  }
  const key = `blank-v3-${h.digest('hex').slice(0, 20)}`;
  if (rootDir === REPO_ROOT) cachedBlankKey = key;
  return key;
}

function pruneOldCacheEntries(prefix, keepCount = 12) {
  try {
    const entries = fs
      .readdirSync(HARNESS_CACHE_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith(prefix) && !e.name.includes('.tmp-'))
      .map((e) => {
        const full = path.join(HARNESS_CACHE_ROOT, e.name);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(keepCount)) {
      fs.rmSync(stale.full, { recursive: true, force: true });
    }
  } catch {
    // best-effort cache eviction
  }
}

export function checkpointAndCloseV3Server(server, dir) {
  for (const db of [
    server?.handle?.app?.kernel?.store?.db,
    server?.authorityStore?.db,
    server?.annotationStore?.db,
    server?.cognitiveStore?.db,
  ]) {
    if (db?.open && !db.readonly) db.pragma('wal_checkpoint(TRUNCATE)');
  }
  server.close();
  if (dir && fs.existsSync(dir)) {
    for (const entry of fs.readdirSync(dir)) {
      if (entry.endsWith('-wal') || entry.endsWith('-shm')) {
        fs.rmSync(path.join(dir, entry), { force: true });
      }
    }
  }
}

export function applyFastTestPragmas(server) {
  for (const db of [
    server?.handle?.app?.kernel?.store?.db,
    server?.authorityStore?.db,
    server?.annotationStore?.db,
    server?.cognitiveStore?.db,
  ]) {
    if (db?.open && !db.readonly) {
      db.pragma('synchronous = OFF');
    }
  }
  return server;
}

export function openFastV3Server(options) {
  return applyFastTestPragmas(createOwnClassV3Server(options));
}

function isCompleteBlankTemplate(dir) {
  if (!dir || !fs.existsSync(path.join(dir, '.ready')) || !fs.existsSync(path.join(dir, 'ownclass.db'))) {
    return false;
  }
  return SIDECAR_KINDS.every((kind) => fs.existsSync(path.join(dir, `ownclass.${kind}.db`)));
}

export function ensureBlankV3Template() {
  if (isCompleteBlankTemplate(blankTemplateDir)) return blankTemplateDir;
  fs.mkdirSync(HARNESS_CACHE_ROOT, { recursive: true });
  const key = resolveBlankV3TemplateCacheKey(REPO_ROOT);
  const cacheDir = path.join(HARNESS_CACHE_ROOT, key);
  if (isCompleteBlankTemplate(cacheDir)) {
    blankTemplateDir = cacheDir;
    return cacheDir;
  }

  const stagingDir = path.join(HARNESS_CACHE_ROOT, `${key}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
  fs.mkdirSync(stagingDir, { recursive: true });
  for (const sub of ['blobs', 'backups', 'shared']) {
    fs.mkdirSync(path.join(stagingDir, sub), { recursive: true });
  }
  const hadPrev = Object.prototype.hasOwnProperty.call(process.env, 'OWNCLASS_SECRET_KEY');
  const prevSecret = process.env.OWNCLASS_SECRET_KEY;
  process.env.OWNCLASS_SECRET_KEY = `blank-template-secret-${randomUUID()}`;
  try {
    const srv = createOwnClassV3Server({
      databasePath: path.join(stagingDir, 'ownclass.db'),
      blobDir: path.join(stagingDir, 'blobs'),
      backupDir: path.join(stagingDir, 'backups'),
      sharedDir: path.join(stagingDir, 'shared'),
    });
    // Strip recovery_identity so each cloned instance mints its own unique incarnation identity on open
    srv.authorityStore.db.exec('DELETE FROM recovery_identity');
    checkpointAndCloseV3Server(srv, stagingDir);
    fs.writeFileSync(path.join(stagingDir, '.ready'), `${key}\n`, { mode: 0o600 });
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  } finally {
    if (hadPrev) process.env.OWNCLASS_SECRET_KEY = prevSecret;
    else delete process.env.OWNCLASS_SECRET_KEY;
  }

  try {
    fs.renameSync(stagingDir, cacheDir);
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    if (!isCompleteBlankTemplate(cacheDir)) throw err;
  }
  pruneOldCacheEntries('blank-v3-');
  blankTemplateDir = cacheDir;
  return cacheDir;
}

export function cloneBlankV3DataDir(targetDir, { dbFileName = 'ownclass.db', secretKey, writeSecretFile = true } = {}) {
  const tplDir = ensureBlankV3Template();
  fs.mkdirSync(targetDir, { recursive: true });
  for (const sub of ['blobs', 'backups', 'shared']) {
    fs.mkdirSync(path.join(targetDir, sub), { recursive: true });
  }
  const dstMainDb = path.join(targetDir, dbFileName);
  if (!fs.existsSync(dstMainDb)) {
    fs.copyFileSync(path.join(tplDir, 'ownclass.db'), dstMainDb);
    const stem = path.basename(dbFileName, path.extname(dbFileName));
    for (const kind of SIDECAR_KINDS) {
      const dstSidecar = path.join(targetDir, `${stem}.${kind}.db`);
      if (!fs.existsSync(dstSidecar)) {
        fs.copyFileSync(path.join(tplDir, `ownclass.${kind}.db`), dstSidecar);
      }
    }
  }
  const secretPath = path.join(targetDir, 'secret.key');
  const resolvedSecret =
    secretKey ?? (fs.existsSync(secretPath) ? fs.readFileSync(secretPath, 'utf8').trim() : `${randomUUID()}${randomUUID()}`);
  if (writeSecretFile && (!fs.existsSync(secretPath) || secretKey !== undefined)) {
    fs.writeFileSync(secretPath, resolvedSecret, { mode: 0o600 });
  }
  return { targetDir, secretKey: resolvedSecret };
}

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
const nowIso = clockFile ? () => fs.readFileSync(clockFile, 'utf8') : fixedIso ? () => fixedIso : () => new Date().toISOString();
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

export function createV3TestServer({
  initialDataDir,
  prefix = 'ownclass-v3-srv-',
  secretKey,
  clock: externalClock,
  initialTime,
  accounts = [],
  webRoot,
  listen = false,
  subprocess = false,
  useBlankTemplate = true,
  synchronousOff = true,
  clockFilePath,
  cwd = REPO_ROOT,
} = {}) {
  const ownsRootDataDir = !initialDataDir;
  const rootDataDir = initialDataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const hadPrevSecret = Object.prototype.hasOwnProperty.call(process.env, 'OWNCLASS_SECRET_KEY');
  const prevSecret = process.env.OWNCLASS_SECRET_KEY;

  let mutableIso = initialTime ?? null;
  const activeClock =
    externalClock ??
    (mutableIso !== null
      ? {
          nowIso: () => mutableIso,
          monotonicMs: () => Date.parse(mutableIso),
        }
      : {
          nowIso: () => (mutableIso !== null ? mutableIso : new Date().toISOString()),
          monotonicMs: () => (mutableIso !== null ? Date.parse(mutableIso) : Date.now()),
        });

  const portals = new Map(
    accounts.map((acc) => [acc.role, acc.portal ?? (acc.role === 'teacher' ? 'teacher' : 'student')]),
  );
  const cookies = new Map();

  let appInstance = null;
  let httpServer = null;
  let proc = null;
  let baseOrigin = 'http://127.0.0.1';
  let activeSecretKey = secretKey ?? '';
  let generationCounter = 0;

  function restoreEnvSecret() {
    if (hadPrevSecret) process.env.OWNCLASS_SECRET_KEY = prevSecret;
    else delete process.env.OWNCLASS_SECRET_KEY;
  }

  function toLoopbackRequest(input, init) {
    if (input instanceof Request) {
      return init ? new Request(input, init) : input;
    }
    const rawUrl = input instanceof URL ? input.href : String(input);
    const fullUrl = rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
      ? rawUrl
      : `${baseOrigin}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
    return new Request(fullUrl, init);
  }

  async function srvFetch(input, init) {
    if (subprocess || listen) {
      if (subprocess && (!proc || proc.exitCode !== null || proc.signalCode !== null)) {
        throw new Error('Subprocess test server is stopped; call restart() before issuing requests.');
      }
      const url = input instanceof Request || input instanceof URL || String(input).startsWith('http')
        ? input
        : `${baseOrigin}${String(input).startsWith('/') ? '' : '/'}${input}`;
      return fetch(url, init);
    }
    if (!appInstance) {
      throw new Error('In-process test server is stopped; call restart() before issuing requests.');
    }
    process.env.OWNCLASS_SECRET_KEY = activeSecretKey;
    const req = toLoopbackRequest(input, init);
    const res = await appInstance.app.fetch(req);
    if (!res.url) {
      try { Object.defineProperty(res, 'url', { value: req.url, configurable: true }); } catch { /* immutable response */ }
    }
    return res;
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
    const r = await srvFetch(url, init);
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

  async function restart(dataDir = rootDataDir) {
    dataDir = await dataDir;
    await stop();
    fs.mkdirSync(dataDir, { recursive: true });
    const secretPath = path.join(dataDir, 'secret.key');

    if (useBlankTemplate && !subprocess) {
      const cloned = cloneBlankV3DataDir(dataDir, {
        dbFileName: 'ownclass.db',
        ...(fs.existsSync(secretPath) ? {} : secretKey ? { secretKey } : {}),
      });
      activeSecretKey = cloned.secretKey;
    } else {
      for (const sub of ['blobs', 'backups', 'shared']) {
        fs.mkdirSync(path.join(dataDir, sub), { recursive: true });
      }
      if (fs.existsSync(secretPath)) {
        activeSecretKey = fs.readFileSync(secretPath, 'utf8').trim();
      } else {
        activeSecretKey = secretKey || `${randomUUID()}${randomUUID()}`;
        fs.writeFileSync(secretPath, activeSecretKey, { mode: 0o600 });
      }
    }

    generationCounter += 1;

    if (subprocess) {
      const env = {
        ...process.env,
        OWNCLASS_DATA_DIR: dataDir,
        OWNCLASS_HARNESS_NOW: activeClock.nowIso(),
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
        clock: activeClock,
      });
      if (synchronousOff) applyFastTestPragmas(appInstance);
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

    return subprocess ? proc.pid : generationCounter;
  }

  function move(nextTime) {
    mutableIso = nextTime;
    return mutableIso;
  }

  function tick(seconds = 1) {
    const baseMs = mutableIso !== null ? Date.parse(mutableIso) : Date.now();
    mutableIso = new Date(baseMs + seconds * 1000).toISOString();
    return mutableIso;
  }

  async function acrossRestart(read) {
    const prevId = subprocess ? proc?.pid : generationCounter;
    const before = await read();
    const nextId = await restart();
    assert.notEqual(nextId, prevId);
    const after = await read();
    assert.deepEqual(after, before, 'new process, same database and sessions');
    return after;
  }

  async function dispose() {
    try {
      await stop();
    } finally {
      if (ownsRootDataDir && fs.existsSync(rootDataDir)) {
        fs.rmSync(rootDataDir, { recursive: true, force: true });
      }
    }
  }

  return {
    fetch: srvFetch,
    http,
    student: (...args) => http('student', ...args),
    teacher: (...args) => http('teacher', ...args),
    restart,
    stop,
    dispose,
    move,
    tick,
    acrossRestart,
    origin: () => baseOrigin,
    instance: () => appInstance,
    instanceId: () => (subprocess ? proc?.pid ?? 0 : generationCounter),
    generation: () => generationCounter,
  };
}
