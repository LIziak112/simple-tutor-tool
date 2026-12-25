import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { aiStagingRequestSchema } from '@tutor/contract';
import { z } from 'zod';
import { openStores } from '../../../packages/authority-store/v22/storage.mjs';
import { transaction } from '../../../packages/ownclass-l1/assets.mjs';
import { install } from '../../../packages/ownclass-l2/kernel.mjs';
import { connect } from '../../../packages/ownclass-l3/flow.mjs';
import { attachProjections } from '../../../packages/ownclass-l4/projections.mjs';
import { transport } from '../../../packages/ownclass-l4/session.mjs';
import { ensurePortalV22Schema, mountPortalV22Routes } from './portal-routes.mjs';
import {
  buildLoginRateScope,
  clearLoginFailures,
  createPersistentSessionStore,
  INVALID_CREDENTIALS_MESSAGE,
  isRateLimited,
  LOCKED_MESSAGE,
  recordLoginFailure,
  sendAuthJsonError,
} from './auth-security.mjs';
import { replay } from './replay.mjs';

const derive = promisify(scrypt);
const token = () => randomBytes(32).toString('hex');
const sha256Hex = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const check = (x) => {
  if (!x) throw new Error('denied');
};
const valid = (x) => typeof x === 'string' && /^[\w-]{1,96}$/.test(x);
const expiredSealJob = z.strictObject({
  space: z.string().min(1),
  runId: z.string().min(1),
  nonce: z.string().min(1),
  deadlineRevision: z.int().positive(),
  deadlineMs: z.int().nullable(),
});

async function hash(secret, encoded) {
  check(typeof secret === 'string' && secret.length >= 6 && secret.length <= 512);
  const salt = encoded?.split(':')[0] ?? token();
  return salt + ':' + (await derive(secret, salt, 32)).toString('hex');
}

function deriveWithOpts(secret, saltBuf, keylen, opts) {
  return new Promise((resolvePromise, rejectPromise) => {
    scrypt(secret, saltBuf, keylen, opts, (err, derivedKey) => {
      if (err) rejectPromise(err);
      else resolvePromise(derivedKey);
    });
  });
}

async function verify(secret, encoded) {
  if (typeof secret !== 'string' || typeof encoded !== 'string' || secret.length < 1 || secret.length > 512) {
    return false;
  }
  const raw = encoded.includes(':scrypt$') ? encoded.slice(encoded.indexOf(':scrypt$') + 1) : encoded;
  if (raw.startsWith('scrypt$')) {
    const parts = raw.split('$');
    if (parts.length !== 6) return false;
    const n = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const saltHex = parts[4] ?? '';
    const hashHex = parts[5] ?? '';
    if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p) || n <= 0 || r <= 0 || p <= 0) return false;
    if (!saltHex || saltHex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(saltHex)) return false;
    if (!hashHex || hashHex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hashHex)) return false;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = await deriveWithOpts(secret, Buffer.from(saltHex, 'hex'), expected.length, {
      N: n,
      r,
      p,
      maxmem: 128 * n * r * 2,
    });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }
  const sep = encoded.indexOf(':');
  if (sep <= 0) return false;
  const salt = encoded.slice(0, sep);
  const hexHash = encoded.slice(sep + 1);
  if (!hexHash || hexHash.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hexHash)) return false;
  const expected = Buffer.from(hexHash, 'hex');
  const actual = await derive(secret, salt, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function ensureAuthSchema(db) {
  const cols = db.prepare('PRAGMA table_info(principals)').all();
  if (cols.length > 0 && cols.some((c) => c.name === 'password' && c.notnull === 1)) {
    db.exec(`
      CREATE TABLE principals_v22_nullable(id TEXT PRIMARY KEY, password TEXT) STRICT;
      INSERT INTO principals_v22_nullable(id, password) SELECT id, password FROM principals;
      DROP TABLE principals;
      ALTER TABLE principals_v22_nullable RENAME TO principals;
    `);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS principals(id TEXT PRIMARY KEY, password TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS memberships(
      id TEXT REFERENCES principals(id),
      space TEXT,
      role TEXT,
      credential TEXT,
      PRIMARY KEY(id, space)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS principal_credentials(
      cred_id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL REFERENCES principals(id),
      space_id TEXT,
      kind TEXT NOT NULL CHECK(kind IN ('global_password','space_password','space_token','mcp_api_token')),
      secret_hash TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS private_files(key TEXT PRIMARY KEY, id TEXT, space TEXT, content TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS staging_proposals_v22(
      key TEXT PRIMARY KEY,
      id TEXT,
      space TEXT,
      run TEXT,
      suggestion TEXT
    ) STRICT;
    CREATE VIEW IF NOT EXISTS staging_proposals AS
      SELECT key, id, space, run, suggestion FROM staging_proposals_v22;
  `);
  ensurePortalV22Schema(db);
}

export function recover(dir, opts = {}) {
  const stores = openStores(dir, opts);
  const db = stores.workspace;
  try {
    install(db);
    const core = connect(db, { deferDrain: true });
    ensureAuthSchema(db);
    const projections = attachProjections(db, core, { deferDrain: true });
    replay(stores);
    core.drain();
    return { stores, db, core, projections };
  } catch (e) {
    stores.close();
    throw e;
  }
}

export function restoreWithAuthority(dir, opts = {}) {
  recover(dir, opts).stores.close();
}

// 同一次提交会为多名学生发出通知。首条通知确定批次上限，后续通知不推迟处理。
function scheduleRegrades(core) {
  const batchWindowMs = 250;
  let timer = null;
  let paused = false;
  let closed = false;
  function cancelBatch() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }
  function onError() {
    process.emitWarning('勘误重判失败，任务已保留，请复核后重新处理。', { code: 'OWNCLASS_REGRADE_FAILED' });
  }
  function consume() {
    timer = null;
    if (closed || paused) return;
    try {
      if (core.hasPendingRegrade()) core.drainErrata({ onError });
    } catch {
      onError();
    }
  }
  const unsubscribe = core.onPendingRegrade(() => {
    if (!closed && !paused && timer === null) timer = setTimeout(consume, batchWindowMs).unref();
  });
  return {
    pause() {
      paused = true;
      cancelBatch();
    },
    resume() {
      if (paused && !closed) {
        paused = false;
        consume();
      }
    },
    close() {
      closed = true;
      unsubscribe();
      cancelBatch();
    },
  };
}

export async function listen(dir, { port = 0, host = '127.0.0.1', trustProxy = process.env.TRUST_PROXY === 'true', allowLegacyReadOnly = false, enableInkBench = false, webRoot } = {}) {
  const { stores, db, core, projections } = recover(dir, { allowLegacyReadOnly });
  const sessions = createPersistentSessionStore(db);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  function resolveMcpBearerActor(req) {
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return null;
    const rawToken = authHeader.slice('Bearer '.length).trim();
    if (rawToken.length < 16) return null;
    const digestPlain = sha256Hex(rawToken);
    const digestPrefixed = sha256Hex(`ai-mcp-token:${rawToken}`);
    const row = get(
      `SELECT c.principal_id AS id, c.space_id AS space, m.role AS role
       FROM principal_credentials c
       JOIN memberships m ON m.id = c.principal_id AND m.space = c.space_id
       WHERE c.kind = 'mcp_api_token'
         AND c.secret_hash IN (?, ?)
         AND NOT EXISTS (SELECT 1 FROM disabled_principals d WHERE d.principal_id = c.principal_id)
         AND NOT EXISTS (
           SELECT 1 FROM space_member_profiles smp
           WHERE smp.space_id = c.space_id AND smp.principal_id = c.principal_id AND smp.archived = 1
         )
       ORDER BY c.cred_id ASC LIMIT 1`,
      digestPlain,
      digestPrefixed,
    );
    return row ? { id: row.id, space: row.space, role: row.role } : null;
  }

  function resolveCookieSession(req, tls, name) {
    const cookies = (req.headers.cookie ?? '').split(/;\s*/).filter((x) => x.startsWith(name + '='));
    const sid = cookies.length === 1 && cookies[0].slice(name.length + 1);
    const session = sessions.getSession(sid, tls);
    if (!session) return null;
    if (get('SELECT 1 FROM disabled_principals WHERE principal_id=?', session.actor.id)) return null;
    if (
      get(
        'SELECT 1 FROM space_member_profiles WHERE space_id=? AND principal_id=? AND archived=1',
        session.actor.space,
        session.actor.id,
      )
    ) {
      return null;
    }
    return { sid, session };
  }

  function resolveRequestActor(req) {
    try {
      const { tls, name } = transport(req, trustProxy);
      return resolveCookieSession(req, tls, name)?.session.actor ?? resolveMcpBearerActor(req);
    } catch {
      return null;
    }
  }

  const portal = mountPortalV22Routes({
    dir,
    trustProxy,
    enableInkBench,
    webRoot,
    db,
    stores,
    core,
    projections,
    sessions,
    hash,
    verify,
    restoreWithAuthority,
    resolveRequestActor,
  });

  async function provision(id, space, role, password, credential) {
    check(valid(id) && valid(space) && ['teacher', 'student'].includes(role) && password !== credential);
    const principal = get('SELECT password FROM principals WHERE id=?', id);
    const digest = principal?.password ?? (await hash(password));
    check(await verify(password, digest));
    const local = await hash(credential);
    db.exec('BEGIN IMMEDIATE');
    try {
      run('INSERT OR IGNORE INTO principals VALUES(?,?)', id, digest);
      const currentPw = get('SELECT password FROM principals WHERE id=?', id).password;
      if (currentPw === null) {
        run('UPDATE principals SET password=? WHERE id=?', digest, id);
      } else {
        check(currentPw === digest);
      }
      run('INSERT INTO memberships VALUES(?,?,?,?)', id, space, role, local);
      run(
        'INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)',
        `global:${id}`,
        id,
        null,
        'global_password',
        digest,
      );
      run(
        'INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)',
        `space_pw:${space}:${id}`,
        id,
        space,
        'space_password',
        local,
      );
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  async function provisionPasswordlessStudent(id, space, linkToken) {
    check(valid(id) && valid(space) && typeof linkToken === 'string' && linkToken.length >= 12);
    const tokenDigest = sha256Hex(linkToken);
    db.exec('BEGIN IMMEDIATE');
    try {
      run('INSERT OR IGNORE INTO principals VALUES(?,NULL)', id);
      run('INSERT INTO memberships VALUES(?,?,?,NULL)', id, space, 'student');
      run(
        'INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)',
        `space_tok:${space}:${id}`,
        id,
        space,
        'space_token',
        tokenDigest,
      );
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  async function provisionMcpToken(id, space, rawToken) {
    check(valid(id) && valid(space) && typeof rawToken === 'string' && rawToken.length >= 16);
    const member = get('SELECT role FROM memberships WHERE id=? AND space=?', id, space);
    check(member);
    const tokenDigest = sha256Hex(rawToken);
    run(
      'INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)',
      `mcp:${space}:${id}:${tokenDigest.slice(0, 12)}`,
      id,
      space,
      'mcp_api_token',
      tokenDigest,
    );
  }

  let ready = Promise.resolve();
  const server = createServer(async (req, res) => {
    const deny = (code = 403) => {
      res.writeHead(code);
      res.end();
    };
    const reply = (obj) => res.end(JSON.stringify(obj));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    try {
      await ready;
      if (await portal.handleRestRoute(req, res)) {
        return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && portal.handleGet(req, res)) {
        return;
      }
      check(req.method === 'POST');
      const transportInfo = transport(req, trustProxy);
      const { tls, name, attrs } = transportInfo;
      if (await portal.handleRawPost(req, res, transportInfo)) {
        return;
      }
      const chunks = [];
      let size = 0;
      for await (const b of req) {
        size += b.length;
        check(size <= 1048576);
        chunks.push(b);
      }
      const body = JSON.parse(Buffer.concat(chunks));
      check(body && Object.getPrototypeOf(body) === Object.prototype);
      const only = (...fields) => check(Object.keys(body).every((k) => fields.includes(k)));

      if (await portal.handleUnauthenticatedPost(req, res, body, only, transportInfo)) {
        return;
      }

      const { space, id, password, credential, linkToken, key, text, q, run: rid } = body;

      if (req.url === '/session') {
        if (linkToken !== undefined) {
          only('space', 'id', 'linkToken');
          check(valid(space) && valid(id) && typeof linkToken === 'string');
          check(!get('SELECT 1 FROM disabled_principals WHERE principal_id=?', id));
          const prof = get('SELECT archived, link_enabled FROM space_member_profiles WHERE space_id=? AND principal_id=?', space, id);
          if (prof) check(prof.archived === 0 && prof.link_enabled === 1);
          const tokRow = get(
            `SELECT m.role, c.secret_hash
             FROM memberships m
             JOIN principal_credentials c ON c.principal_id = m.id AND c.space_id = m.space
             WHERE m.id = ? AND m.space = ? AND c.kind = 'space_token'`,
            id,
            space,
          );
          const candidateHash = sha256Hex(linkToken);
          check(
            tokRow &&
              tokRow.secret_hash.length === candidateHash.length &&
              timingSafeEqual(Buffer.from(tokRow.secret_hash), Buffer.from(candidateHash)),
          );
          const sid = token();
          sessions.set(sid, { actor: { id, space, role: tokRow.role }, tls, until: Date.now() + 3600000 });
          res.setHeader('Set-Cookie', name + '=' + sid + attrs + '; Max-Age=3600');
          return reply({ space, id, authMode: 'space_token' });
        }

        only('space', 'id', 'password', 'credential');
        check(valid(space) && valid(id));
        const rateScope = buildLoginRateScope(req, id, trustProxy);
        if (isRateLimited(db, rateScope).locked) {
          return sendAuthJsonError(res, 429, 'LOCKED', LOCKED_MESSAGE);
        }
        check(!get('SELECT 1 FROM disabled_principals WHERE principal_id=?', id));
        const prof = get('SELECT archived, password_enabled FROM space_member_profiles WHERE space_id=? AND principal_id=?', space, id);
        if (prof) check(prof.archived === 0 && prof.password_enabled !== 0);
        const member = get('SELECT * FROM principals JOIN memberships USING(id) WHERE id=? AND space=?', id, space);
        const globalOK = await verify(password, member?.password);
        const localOK = await verify(credential, member?.credential);
        if (!globalOK || !localOK) {
          const strike = recordLoginFailure(db, rateScope);
          if (strike.locked) {
            return sendAuthJsonError(res, 429, 'LOCKED', LOCKED_MESSAGE);
          }
          return sendAuthJsonError(res, 403, 'INVALID_CREDENTIALS', INVALID_CREDENTIALS_MESSAGE);
        }
        clearLoginFailures(db, rateScope);
        sessions.pruneExpired();
        const sid = sessions.issueSession({ actor: { id, space, role: member.role }, tls });
        res.setHeader('Set-Cookie', name + '=' + sid + attrs + '; Max-Age=3600');
        return reply({ space, id });
      }

      const cookieResolved = resolveCookieSession(req, tls, name);
      const sid = cookieResolved?.sid ?? false;
      const session = cookieResolved?.session ?? null;
      const bearerActor =
        !session && ['/mcp', '/facets/gaps', '/course/catalog', '/portal/snapshot'].includes(req.url)
          ? resolveMcpBearerActor(req)
          : null;
      if (!session && !bearerActor) return deny(401);
      const a = bearerActor ?? session.actor;
      const effectiveActor = a.role === 'personal' ? { ...a, role: 'student' } : a;

      if (await portal.handleAuthenticatedPost(req, res, a, body, only)) {
        return;
      }

      switch (req.url) {
        case '/logout':
          check(Boolean(session));
          sessions.delete(sid);
          res.setHeader('Set-Cookie', name + '=' + attrs + '; Max-Age=0');
          return reply({});
        case '/save': {
          only('text');
          check(typeof text === 'string');
          const fileKey = token();
          stores.put(a.id, fileKey, text);
          run('INSERT INTO private_files VALUES(?,?,?,?)', fileKey, a.id, a.space, null);
          return reply({ key: fileKey });
        }
        case '/artifacts_principal': {
          only('key');
          check(typeof key === 'string' && /^[a-f0-9]{64}$/.test(key));
          const row = get('SELECT content AS text FROM private_files WHERE key=? AND id=? AND (space=? OR space=?)', key, a.id, a.space, `personal_${a.id}`);
          check(row);
          return reply({ text: row.text ?? stores.get(a.id, { actor: a.id, key }).toString() });
        }
        case '/mcp':
          only('q');
          return reply(core.search(effectiveActor, q));
        case '/view':
          only('run');
          return reply(core.view(effectiveActor, rid));
        case '/view/interaction':
          only('run');
          return reply(projections.assembleInteractionView(effectiveActor, rid));
        case '/draft/progress':
          only('run', 'slot', 'answerText', 'studentFlag', 'activeDeltaSec');
          return reply(
            core.recordDraftProgress(effectiveActor, rid, body.slot, {
              answerText: body.answerText,
              studentFlag: body.studentFlag,
              activeDeltaSec: body.activeDeltaSec ?? 0,
            }),
          );
        case '/course/catalog':
          only('course', 'nowMs');
          return reply(projections.projectCourseCatalog(effectiveActor, body.course, body.nowMs ?? Date.now()));
        case '/cohort/roster':
          only('cohort');
          return reply(projections.projectCohortRoster(a, body.cohort));
        case '/facets/gaps':
          only('includeCleared', 'targetKey');
          return reply(
            projections.readMistakeGaps(effectiveActor, {
              includeCleared: body.includeCleared !== false,
              targetKey: body.targetKey ?? null,
            }),
          );
        case '/calibrate':
          only('targetKey', 'action', 'targetEventSeq', 'occurredAtMs', 'nonce');
          return reply(core.recordCalibration(effectiveActor, body));
        case '/pack/export': {
          only('course', 'cohort');
          res.setHeader('Content-Type', 'application/zip');
          const zipBytes = await projections.exportLearningPackZip(effectiveActor, {
            courseId: body.course ?? null,
            cohortId: body.cohort ?? null,
          });
          return res.end(zipBytes);
        }
        case '/write':
          only('run', 'nonce', 'command');
          return reply(core.write(effectiveActor, rid, body.nonce, body.command));
        case '/ai': {
          const request = aiStagingRequestSchema.parse(body);
          return reply(transaction(db, () => {
            const propKey = token();
            const context = portal.aiWriter.nativeContext(a, request, propKey);
            run('INSERT INTO staging_proposals_v22 VALUES(?,?,?,?,?)', propKey, a.id, a.space, rid, body.suggestion);
            return { key: propKey, context };
          }));
        }
        case '/scores':
        case '/zip': {
          only('entity');
          const zip = req.url === '/zip';
          if (zip) res.setHeader('Content-Type', 'application/zip');
          return await core.output(effectiveActor, body.entity, zip ? 'zip' : 'api')((b) => res.end(b));
        }
        default:
          return deny(404);
      }
    } catch (error) {
      if (error.code === 'SEAL_NOT_OPEN') {
        res.writeHead(409);
        return reply({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: '当前场次不能交卷' } });
      }
      if (error.code === 'WORKFLOW_MUTATION_CONFLICT') {
        res.writeHead(409);
        return reply({ ok: false, error: { code: error.code, message: '同一操作号已用于其他内容' } });
      }
      deny();
    }
  });

  server.listen(port, host);
  await once(server, 'listening');
  const regrades = scheduleRegrades(core);
  const addr = server.address();
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : addr.address;
  return {
    url: `http://${displayHost}:${addr.port}`,
    aiTasks: portal.aiWriter.queue,
    pauseRegrades: regrades.pause,
    resumeRegrades: regrades.resume,
    // 仅供进程内的封存任务调用。学生请求和页面计时器都不能指定这项操作。
    sealExpired(job) {
      const { space, runId, nonce, deadlineRevision, deadlineMs } = expiredSealJob.parse(job);
      return core.sealExpired({ space, role: 'teacher', id: 'system_auto_seal' }, runId, nonce, { deadlineRevision, deadlineMs });
    },
    legacyReadOnly: stores.legacyReadOnly,
    db,
    core,
    projections,
    stores,
    enroll(...args) {
      ready = ready.then(() => provision(...args));
      return ready;
    },
    enrollPersonal(id, password) {
      ready = ready.then(() => portal.provisionPersonal(id, password));
      return ready;
    },
    grantAdmin(id) {
      ready = ready.then(() => portal.grantAdmin(id));
      return ready;
    },
    enrollPasswordlessStudent(...args) {
      ready = ready.then(() => provisionPasswordlessStudent(...args));
      return ready;
    },
    issueMcpToken(...args) {
      ready = ready.then(() => provisionMcpToken(...args));
      return ready;
    },
    async close() {
      regrades.close();
      portal.aiWriter.close();
      await new Promise((done) => server.close(done));
      sessions.clear();
      stores.close();
    },
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const rawDataDir = process.argv[2] ?? process.env.OWNCLASS_V22_DATA_DIR ?? process.env.OWNCLASS_DATA_DIR ?? './data-v22';
  const dataDir = resolve(rawDataDir);
  if (existsSync(join(dataDir, 'tutor.db'))) {
    throw new Error('Legacy tutor.db detected. Migrate data before starting OwnClass v2.2.');
  }
  const svc = await listen(dataDir, {
    port: Number(process.env.PORT ?? 8080),
    host: process.env.HOST || '127.0.0.1',
    allowLegacyReadOnly: process.env.OWNCLASS_ALLOW_LEGACY_AUTHORITY_RO !== 'false',
  });
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void svc.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  process.on('message', (msg) => {
    if (msg === 'shutdown' || (typeof msg === 'object' && msg !== null && msg.type === 'ownclass.shutdown')) {
      shutdown();
    }
  });
  process.stdout.write(`OwnClass v2.2 server listening on ${svc.url}\n`);
}
