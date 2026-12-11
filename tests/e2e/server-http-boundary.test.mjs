import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { serve } from '@hono/node-server';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { CSRF_EXEMPT_PATHS } from '../../apps/server/dist/http-boundary.js';
import { cloneBlankV3DataDir, openFastV3Server } from '../harness/in-process-v3-server.mjs';

function makeVirtualClock(initialIso = '2026-12-10T12:00:00.000Z') {
  let nowMs = Date.parse(initialIso);
  return {
    nowIso: () => new Date(nowMs).toISOString(),
    monotonicMs: () => nowMs,
    advanceMs(deltaMs) {
      nowMs += deltaMs;
    },
  };
}

function captureEnv(t, keys) {
  const saved = new Map(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

async function createBoundaryFixture(t, extraOptions = {}, configure = null) {
  captureEnv(t, ['OWNCLASS_SECRET_KEY', 'PUBLIC_URL', 'TRUST_PROXY', 'TRUSTED_PROXIES']);
  process.env.OWNCLASS_SECRET_KEY = 'synthetic-pr1-boundary-secret-key-material';
  delete process.env.PUBLIC_URL;
  delete process.env.TRUST_PROXY;
  delete process.env.TRUSTED_PROXIES;

  const clock = extraOptions.clock ?? makeVirtualClock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-pr1-boundary-'));
  cloneBlankV3DataDir(dir, { dbFileName: 'ownclass.db', writeSecretFile: false });

  const server = openFastV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    clock,
    ...extraOptions,
  });
  if (configure) configure(server);
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const setupRes = await server.app.request('http://localhost/api/public/teacher/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ loginName: 'boundary_admin', password: 'Synthetic-Password-123!' }),
  });
  assert.equal(setupRes.status, 201);
  const teacherCookie = setupRes.headers.get('set-cookie').split(';')[0];

  const stuRes = await server.app.request('http://localhost/api/teacher/students', {
    method: 'POST',
    headers: { cookie: teacherCookie, 'content-type': 'application/json', 'x-portal': 'teacher' },
    body: JSON.stringify({ displayName: 'Boundary Learner', loginName: 'boundary_stu' }),
  });
  assert.equal(stuRes.status, 201);
  const stuData = (await stuRes.json()).data;
  const stuLogin = await server.app.request(
    'http://localhost/api/public/s/' + encodeURIComponent(stuData.linkToken),
  );
  assert.equal(stuLogin.status, 200);
  const studentCookie = stuLogin.headers.get('set-cookie').split(';')[0];

  return { dir, clock, server, teacherCookie, studentCookie, student: stuData };
}

function createInfiniteJsonStream(chunkBytes, totalChunks, state) {
  return new ReadableStream({
    pull(controller) {
      if (state.emitted >= totalChunks) {
        controller.close();
        return;
      }
      state.emitted += 1;
      const buf = Buffer.alloc(chunkBytes, 0x78);
      if (state.emitted === 1) {
        buf.write('{"oversized":"', 0, 'utf8');
      }
      state.emittedBytes += buf.byteLength;
      controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    },
    cancel() {
      state.cancelled = true;
    },
  });
}

test('PR-1.1: 20MiB chunked streams abort early with 413 across public/teacher/roster/AI endpoints and AssignmentService preserves 413/415', async (t) => {
  const f = await createBoundaryFixture(t);
  const chunkBytes = 1024 * 1024; // 1 MiB chunks, 20 chunks = 20 MiB offered

  if (typeof global.gc === 'function') global.gc();
  const rssStart = process.memoryUsage().rss;
  const singleT0 = performance.now();

  // 1) Unauthenticated public login route (4 MiB cap)
  const loginState = { emitted: 0, emittedBytes: 0, cancelled: false };
  const loginRes = await f.server.app.request(
    new Request('http://localhost/api/public/teacher/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: createInfiniteJsonStream(chunkBytes, 20, loginState),
      duplex: 'half',
    }),
  );
  const singleElapsedMs = performance.now() - singleT0;
  const singleRssDeltaMiB = Math.max(0, process.memoryUsage().rss - rssStart) / (1024 * 1024);
  t.diagnostic(
    `20MiB unauthenticated stream abort -> status=${loginRes.status}, emittedChunks=${loginState.emitted}/20, rssDelta=${singleRssDeltaMiB.toFixed(2)}MiB, latency=${singleElapsedMs.toFixed(2)}ms`,
  );
  assert.equal(loginRes.status, 413);
  assert.equal(loginState.cancelled, true);
  assert.ok(loginState.emitted <= 5, `login stream must cancel at 5th MiB chunk, emitted=${loginState.emitted}`);

  // 2) AssignmentService POST /api/teacher/assignments must preserve 413 and 415 (not swallow into 400)
  const assignState = { emitted: 0, emittedBytes: 0, cancelled: false };
  const assign413 = await f.server.app.request(
    new Request('http://localhost/api/teacher/assignments', {
      method: 'POST',
      headers: { cookie: f.teacherCookie, 'content-type': 'application/json', 'x-portal': 'teacher' },
      body: createInfiniteJsonStream(chunkBytes, 20, assignState),
      duplex: 'half',
    }),
  );
  assert.equal(assign413.status, 413);
  assert.equal(assignState.cancelled, true);
  assert.ok(assignState.emitted <= 5);

  const assign415 = await f.server.app.request('http://localhost/api/teacher/assignments', {
    method: 'POST',
    headers: {
      cookie: f.teacherCookie,
      'content-type': 'text/plain',
      'x-portal': 'teacher',
    },
    body: '{}',
  });
  assert.equal(assign415.status, 415);

  // 3) Teacher roster reset-password without Content-Type (previously bare arrayBuffer()) now streams and aborts at 4 MiB
  const rosterState = { emitted: 0, emittedBytes: 0, cancelled: false };
  const rosterRawReq = new Request(
    `http://localhost/api/teacher/students/${f.student.student.id}/reset-password`,
    {
      method: 'POST',
      headers: { cookie: f.teacherCookie, 'x-portal': 'teacher' },
      body: createInfiniteJsonStream(chunkBytes, 20, rosterState),
      duplex: 'half',
    },
  );
  rosterRawReq.headers.delete('content-type');
  const rosterRes = await f.server.app.request(rosterRawReq);
  assert.equal(rosterRes.status, 413);
  assert.equal(rosterState.cancelled, true);
  assert.ok(rosterState.emitted <= 5);

  // 4) Student AI task route (12 MiB cap) aborts a 20 MiB stream at 13th MiB chunk
  const aiState = { emitted: 0, emittedBytes: 0, cancelled: false };
  const aiRes = await f.server.app.request(
    new Request('http://localhost/api/student/ai/tasks', {
      method: 'POST',
      headers: { cookie: f.studentCookie, 'content-type': 'application/json', 'x-portal': 'student' },
      body: createInfiniteJsonStream(chunkBytes, 20, aiState),
      duplex: 'half',
    }),
  );
  assert.equal(aiRes.status, 413);
  assert.equal(aiState.cancelled, true);
  assert.ok(aiState.emitted <= 13, `12MiB AI stream must cancel at <=13th MiB chunk, emitted=${aiState.emitted}`);

  const rssDeltaMiB = Math.max(0, process.memoryUsage().rss - rssStart) / (1024 * 1024);
  assert.ok(rssDeltaMiB < 32, `four 20MiB streaming attacks must keep RSS delta bounded (<32MiB), got ${rssDeltaMiB.toFixed(2)}MiB`);
});

test('PR-1.2: root Fetch-Metadata CSRF guard & security headers block cross-site/same-site/form-cookie attacks while allowing sendBeacon, multi-origin PUBLIC_URL, /mcp*, and ops-snapshot', async (t) => {
  const f = await createBoundaryFixture(t);
  process.env.PUBLIC_URL = 'https://www.ownclass.top, https://www.ownclass.top:8787';

  // Baseline security headers + HSTS when PUBLIC_URL is HTTPS
  const health = await f.server.app.request('http://localhost/api/public/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('x-frame-options'), 'DENY');
  assert.equal(health.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(health.headers.get('content-security-policy'), "frame-ancestors 'none'");
  assert.equal(health.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
  assert.match(health.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/);

  // GET /api/public/config resolves clean single origin from multi-origin PUBLIC_URL
  const cfg8787 = await f.server.app.request('https://www.ownclass.top:8787/api/public/config');
  assert.equal(cfg8787.status, 200);
  assert.deepEqual((await cfg8787.json()).data, {
    pwaEnabled: true,
    publicUrl: 'https://www.ownclass.top:8787',
  });

  // Login CSRF blocked for cross-site and unverified same-site requests
  for (const badHeaders of [
    { origin: 'https://evil.invalid', 'content-type': 'application/json' },
    { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
    { 'sec-fetch-site': 'same-site', 'content-type': 'application/json' },
  ]) {
    const res = await f.server.app.request('http://localhost/api/public/teacher/login', {
      method: 'POST',
      headers: badHeaders,
      body: JSON.stringify({ loginName: 'boundary_admin', password: 'Synthetic-Password-123!' }),
    });
    assert.equal(res.status, 403, JSON.stringify(badHeaders));
  }

  // Dual-port allowed origins in PUBLIC_URL both succeed
  for (const allowedOrigin of ['https://www.ownclass.top', 'https://www.ownclass.top:8787']) {
    const res = await f.server.app.request('http://localhost/api/teacher/courses', {
      method: 'POST',
      headers: {
        cookie: f.teacherCookie,
        origin: allowedOrigin,
        'sec-fetch-site': 'same-site',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: `Course from ${allowedOrigin}` }),
    });
    assert.equal(res.status, 201, allowedOrigin);
  }

  // Stateful GET /api/teacher/backup/download blocked on cross-site / same-site navigation
  const crossBackup = await f.server.app.request('http://localhost/api/teacher/backup/download', {
    method: 'GET',
    headers: { cookie: f.teacherCookie, 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(crossBackup.status, 403);

  // Layer 3 blocks cookie-authenticated simple HTML form submissions without Origin/Sec-Fetch-Site/custom header
  const formBody = new FormData();
  formBody.set('name', 'CSRF form');
  const bareMultipart = await f.server.app.request('http://localhost/api/teacher/attachments', {
    method: 'POST',
    headers: { cookie: f.teacherCookie },
    body: formBody,
  });
  assert.equal(bareMultipart.status, 403);

  const bareUrlEncoded = await f.server.app.request('http://localhost/api/teacher/logout', {
    method: 'POST',
    headers: {
      cookie: f.teacherCookie,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: 'logout=1',
  });
  assert.equal(bareUrlEncoded.status, 403);

  // PR-11b P1-1: Layer 3 blocks bare-cookie GET /api/teacher/backup/download and bodyless POST /api/teacher/logout (no Origin/Sec-Fetch-Site/Content-Type/custom header)
  const bareBackupGet = await f.server.app.request('http://localhost/api/teacher/backup/download', {
    method: 'GET',
    headers: { cookie: f.teacherCookie },
  });
  assert.equal(bareBackupGet.status, 403);

  const bareBodylessLogout = await f.server.app.request('http://localhost/api/teacher/logout', {
    method: 'POST',
    headers: { cookie: f.teacherCookie },
  });
  assert.equal(bareBodylessLogout.status, 403);
  const stillLoggedIn = await f.server.app.request('http://localhost/api/teacher/me', {
    headers: { cookie: f.teacherCookie },
  });
  assert.equal(stillLoggedIn.status, 200);

  // Same-origin navigator.sendBeacon (POST with Origin + Sec-Fetch-Site: same-origin + text/plain) is allowed by CSRF (reaches route)
  const beaconRes = await f.server.app.request('http://localhost/api/teacher/courses', {
    method: 'POST',
    headers: {
      cookie: f.teacherCookie,
      origin: 'https://www.ownclass.top:8787',
      'sec-fetch-site': 'same-origin',
      'content-type': 'text/plain;charset=UTF-8',
    },
    body: '{}',
  });
  // Reaches route body parser (415 json required), NOT blocked with 403 CSRF
  assert.equal(beaconRes.status, 415);

  // Exemption 1: /mcp Bearer endpoint passes without Origin, blocks evil Origin
  const tokRes = await f.server.app.request('http://localhost/api/teacher/api-token', {
    method: 'POST',
    headers: { cookie: f.teacherCookie, 'x-portal': 'teacher' },
  });
  assert.equal(tokRes.status, 200);
  const mcpToken = (await tokRes.json()).data.token;
  const mcpPayload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

  const mcpOk = await f.server.app.request('http://127.0.0.1:8787/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${mcpToken}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    body: mcpPayload,
  });
  assert.equal(mcpOk.status, 200);

  const mcpEvil = await f.server.app.request('http://127.0.0.1:8787/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${mcpToken}`,
      origin: 'https://evil.invalid',
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    body: mcpPayload,
  });
  assert.equal(mcpEvil.status, 403);

  // Exemption 2: HMAC-signed /api/teacher/backup/ops-snapshot passes without Origin/Cookie
  const challenge = `${Date.now()}.${crypto.randomBytes(16).toString('hex')}`;
  const signature = crypto
    .createHmac('sha256', process.env.OWNCLASS_SECRET_KEY)
    .update(`ops-snapshot-v1:${challenge}`)
    .digest('hex');
  const opsRes = await f.server.app.request('http://127.0.0.1:8787/api/teacher/backup/ops-snapshot', {
    method: 'POST',
    headers: {
      'x-ownclass-backup-challenge': challenge,
      'x-ownclass-backup-signature': signature,
    },
  });
  assert.equal(opsRes.status, 200);
});

test('PR-1.3: spoofed X-Real-Ip / X-Forwarded-For cannot bypass login lockout over live socket or fetch, and POST /api/public/personal/register enforces invite-code rate limiting', async (t) => {
  const clock = makeVirtualClock();
  const f = await createBoundaryFixture(t, { clock });

  // Enable personal invite code via admin settings
  const settingsRes = await f.server.app.request('http://localhost/api/admin/settings', {
    method: 'PATCH',
    headers: { cookie: f.teacherCookie, 'content-type': 'application/json', 'x-portal': 'teacher' },
    body: JSON.stringify({ allowRegistration: true, personalInviteCode: 'INVITE-2026-REAL' }),
  });
  assert.equal(settingsRes.status, 200);

  // 1) Live @hono/node-server TCP socket (`start.ts` wiring) ignores spoofed X-Real-Ip / X-Forwarded-For when TRUST_PROXY is off
  const httpServer = serve({
    fetch: (req, env) =>
      f.server.app.fetch(req, { ...env, remoteAddress: env?.incoming?.socket?.remoteAddress }),
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    await once(httpServer, 'listening');
    const port = httpServer.address().port;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = await fetch(`http://127.0.0.1:${port}/api/public/teacher/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-real-ip': `10.10.10.${attempt}`,
          'x-forwarded-for': `203.0.113.${attempt}`,
        },
        body: JSON.stringify({ loginName: 'boundary_admin', password: 'wrong-password-attempt' }),
      });
      assert.equal(res.status, attempt < 5 ? 401 : 429, `socket login attempt ${attempt}`);
    }
    const blockedValidSocket = await fetch(`http://127.0.0.1:${port}/api/public/teacher/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-real-ip': '10.99.99.99',
        'x-forwarded-for': '203.0.113.250',
      },
      body: JSON.stringify({ loginName: 'boundary_admin', password: 'Synthetic-Password-123!' }),
    });
    assert.equal(blockedValidSocket.status, 429);
    assert.ok(Number(blockedValidSocket.headers.get('retry-after')) > 0);
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
  }

  // 2) Personal invite-code brute-force across rotating loginNames triggers 429 lockout on 5th wrong invite code
  for (let i = 1; i <= 5; i += 1) {
    const res = await f.server.app.fetch(
      new Request('http://localhost/api/public/personal/register', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-real-ip': `172.16.0.${i}`,
        },
        body: JSON.stringify({
          loginName: `enum_user_${i}`,
          password: 'Synthetic-Password-123!',
          inviteCode: `GUESS-${i}`,
        }),
      }),
      { remoteAddress: '198.51.100.88' },
    );
    if (i < 5) {
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error, 'INVITE_CODE_INVALID');
    } else {
      assert.equal(res.status, 429);
      assert.equal((await res.json()).error, 'LOCKED');
      assert.ok(Number(res.headers.get('retry-after')) > 0);
    }
  }

  // Even the REAL invite code is rejected 429 while the IP is locked
  const lockedRealInvite = await f.server.app.fetch(
    new Request('http://localhost/api/public/personal/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        loginName: 'legit_during_lock',
        password: 'Synthetic-Password-123!',
        inviteCode: 'INVITE-2026-REAL',
      }),
    }),
    { remoteAddress: '198.51.100.88' },
  );
  assert.equal(lockedRealInvite.status, 429);

  // A different real client IP behind a configured TRUSTED_PROXIES loopback hop IS isolated and succeeds
  process.env.TRUSTED_PROXIES = '127.0.0.1';
  const otherClientSuccess = await f.server.app.fetch(
    new Request('http://localhost/api/public/personal/register', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.200, 127.0.0.1',
      },
      body: JSON.stringify({
        loginName: 'isolated_personal_user',
        password: 'Synthetic-Password-123!',
        inviteCode: 'INVITE-2026-REAL',
      }),
    }),
    { remoteAddress: '127.0.0.1' },
  );
  assert.equal(otherClientSuccess.status, 201);

  // PR-11b P2-1: When remoteAddress is null/missing under TRUST_PROXY=1, server fails closed to 'local' and ignores forged X-Forwarded-For
  process.env.TRUST_PROXY = '1';
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const nullSockRes = await f.server.app.fetch(
      new Request('http://localhost/api/public/teacher/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': `198.51.100.${100 + attempt}`,
        },
        body: JSON.stringify({ loginName: 'boundary_admin', password: 'wrong-password-null-sock' }),
      }),
      { remoteAddress: null },
    );
    assert.equal(nullSockRes.status, attempt < 5 ? 401 : 429, `null-socket attempt ${attempt}`);
  }
  delete process.env.TRUST_PROXY;

  // Advancing virtual clock by 10 minutes + 1 second unlocks `198.51.100.88`
  clock.advanceMs(10 * 60 * 1000 + 1000);
  const unlockedInvite = await f.server.app.fetch(
    new Request('http://localhost/api/public/personal/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        loginName: 'unlocked_personal_user',
        password: 'Synthetic-Password-123!',
        inviteCode: 'INVITE-2026-REAL',
      }),
    }),
    { remoteAddress: '198.51.100.88' },
  );
  assert.equal(unlockedInvite.status, 201);
});

test('PR-1.4a: x-request-id correlation and 500 app.onError structured single-line JSON stderr logging with secret redaction', async (t) => {
  const clock = makeVirtualClock();
  const f = await createBoundaryFixture(t, { clock }, (server) => {
    server.app.get('/api/test/boom', () => {
      clock.advanceMs(17);
      throw new Error(
        `Synthetic crash with Bearer secretJwt999 and tutor_session=cookieSecret888 and key=${process.env.OWNCLASS_SECRET_KEY}`,
      );
    });
  });

  const stderrLines = [];
  t.mock.method(process.stderr, 'write', (chunk) => {
    stderrLines.push(String(chunk));
    return true;
  });

  const customReqId = 'req-trace-pr1-500';
  const res = await f.server.app.request('http://localhost/api/test/boom', {
    headers: { 'x-request-id': customReqId },
  });
  assert.equal(res.status, 500);
  assert.equal(res.headers.get('x-request-id'), customReqId);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.requestId, customReqId);

  assert.equal(stderrLines.length, 1);
  assert.ok(stderrLines[0].endsWith('\n'));
  assert.equal(stderrLines[0].trim().split('\n').length, 1, 'error log must be single-line JSON');

  const logged = JSON.parse(stderrLines[0]);
  assert.equal(logged.level, 'error');
  assert.equal(logged.requestId, customReqId);
  assert.equal(logged.method, 'GET');
  assert.equal(logged.path, '/api/test/boom');
  assert.equal(logged.status, 500);
  assert.equal(logged.durationMs, 17);
  assert.match(logged.error, /Synthetic crash/);
  assert.ok(typeof logged.stack === 'string' && logged.stack.length > 0);
  for (const leaked of ['secretJwt999', 'cookieSecret888', process.env.OWNCLASS_SECRET_KEY]) {
    assert.ok(!logged.error.includes(leaked), `error field leaked ${leaked}`);
    assert.ok(!logged.stack.includes(leaked), `stack field leaked ${leaked}`);
  }
});

test('PR-1.4b: PATCH /api/teacher/courses/:id validates @tutor/contract schema and never silently wipes existing description', async (t) => {
  const f = await createBoundaryFixture(t);

  const createRes = await f.server.app.request('http://localhost/api/teacher/courses', {
    method: 'POST',
    headers: { cookie: f.teacherCookie, 'content-type': 'application/json', 'x-portal': 'teacher' },
    body: JSON.stringify({ title: '高一数学必修一', description: '原始重要课程简介' }),
  });
  assert.equal(createRes.status, 201);
  const courseId = (await createRes.json()).data.id;

  const invalidPatches = [
    { description: 12345 },
    { description: { nested: true } },
    { description: ['array'] },
    { description: '超'.repeat(501) },
    { title: '' },
    { name: '   ' },
    { title: '名'.repeat(121) },
    { title: 'A', name: 'B' },
    { archived: 'yes' },
    { order: -1 },
  ];

  for (const badPatch of invalidPatches) {
    const res = await f.server.app.request(`http://localhost/api/teacher/courses/${courseId}`, {
      method: 'PATCH',
      headers: { cookie: f.teacherCookie, 'content-type': 'application/json', 'x-portal': 'teacher' },
      body: JSON.stringify(badPatch),
    });
    assert.equal(res.status, 400, `expected 400 for invalid patch ${JSON.stringify(badPatch)}`);
  }

  // Verify description was NEVER silently wiped by any rejected patch
  const detailAfterInvalid = await (
    await f.server.app.request(`http://localhost/api/teacher/courses/${courseId}`, {
      headers: { cookie: f.teacherCookie, 'x-portal': 'teacher' },
    })
  ).json();
  assert.equal(detailAfterInvalid.data.description, '原始重要课程简介');

  // Explicit `description: null` intentionally clears description
  const clearRes = await f.server.app.request(`http://localhost/api/teacher/courses/${courseId}`, {
    method: 'PATCH',
    headers: { cookie: f.teacherCookie, 'content-type': 'application/json', 'x-portal': 'teacher' },
    body: JSON.stringify({ description: null }),
  });
  assert.equal(clearRes.status, 200);
  assert.equal((await clearRes.json()).data.description, null);
});

test('PR-1.4c: production-web returns 404 Cache-Control: no-store for missing assets and streams large font binaries without readFileSync', async (t) => {
  captureEnv(t, ['OWNCLASS_SECRET_KEY']);
  process.env.OWNCLASS_SECRET_KEY = 'synthetic-pr1-web-secret-key-material';

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-pr1-web-'));
  const webRoot = path.join(dir, 'web');
  fs.mkdirSync(path.join(webRoot, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>OwnClass Shell</title>');

  const fontBytes = crypto.randomBytes(256 * 1024); // 256 KiB synthetic .woff2 font
  const fontPath = path.join(webRoot, 'assets', 'KaTeX_Main-Regular.abc123.woff2');
  fs.writeFileSync(fontPath, fontBytes);

  const server = createOwnClassV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    webRoot,
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Missing asset must return 404 + Cache-Control: no-store (never index.html)
  for (const missingPath of ['/assets/missing-chunk.js', '/assets/sub/missing-without-ext', '/favicon-missing.ico']) {
    const missingRes = await server.app.request('http://localhost' + missingPath, {
      headers: { Accept: 'text/html,*/*' },
    });
    assert.equal(missingRes.status, 404, missingPath);
    assert.equal(missingRes.headers.get('cache-control'), 'no-store', missingPath);
    assert.equal(missingRes.headers.get('x-content-type-options'), 'nosniff', missingPath);
    assert.doesNotMatch(await missingRes.text(), /OwnClass Shell/);
  }

  // Guard against regressions back to fs.readFileSync for static assets
  const origReadFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (target, ...rest) => {
    if (String(target).endsWith('.woff2')) {
      throw new Error('Large static font must be streamed via fs.createReadStream, not fs.readFileSync');
    }
    return origReadFileSync(target, ...rest);
  });

  const headFont = await server.app.request('http://localhost/assets/KaTeX_Main-Regular.abc123.woff2', {
    method: 'HEAD',
  });
  assert.equal(headFont.status, 200);
  assert.equal(headFont.headers.get('content-type'), 'font/woff2');
  assert.equal(headFont.headers.get('content-length'), String(fontBytes.byteLength));
  assert.equal((await headFont.arrayBuffer()).byteLength, 0);

  const getFont = await server.app.request('http://localhost/assets/KaTeX_Main-Regular.abc123.woff2');
  assert.equal(getFont.status, 200);
  assert.equal(getFont.headers.get('content-type'), 'font/woff2');
  assert.equal(getFont.headers.get('content-length'), String(fontBytes.byteLength));
  assert.match(getFont.headers.get('cache-control') ?? '', /immutable/);
  assert.deepEqual(Buffer.from(await getFont.arrayBuffer()), fontBytes);
});

test('PR-10 Redline 2 [CSRF_ROUTE_BYPASS]: reflective sweep across 100% of server.app.routes non-safe methods + GET /api/teacher/backup/download returns 403 on cross-site cookie requests', async (t) => {
  const f = await createBoundaryFixture(t);
  const exemptSet = new Set(CSRF_EXEMPT_PATHS);
  assert.deepEqual(
    [...exemptSet].sort(),
    ['/api/teacher/backup/ops-snapshot', '/mcp', '/mcp/personal', '/mcp/student'],
  );

  const materializeRoutePath = (routePath) =>
    routePath
      .replace(/:action/g, 'cancel')
      .replace(/:filename/g, 'probe.md')
      .replace(/:file/g, 'stem.png')
      .replace(/:[A-Za-z0-9_]+/g, '00000000-0000-4000-8000-000000000001');

  const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
  const targets = new Map();
  for (const route of f.server.app.routes) {
    const method = String(route.method).toUpperCase();
    const rawPath = String(route.path);
    if (rawPath.includes('*') || exemptSet.has(rawPath)) continue;
    if (method === 'ALL') {
      targets.set(`POST ${rawPath}`, { method: 'POST', rawPath });
      continue;
    }
    if (!SAFE_METHODS.has(method)) {
      targets.set(`${method} ${rawPath}`, { method, rawPath });
    }
  }
  targets.set('GET /api/teacher/backup/download', {
    method: 'GET',
    rawPath: '/api/teacher/backup/download',
  });

  assert.ok(targets.size >= 90, `Expected >= 90 non-exempt state-changing routes, got ${targets.size}`);

  const combinedCookie = `${f.teacherCookie}; ${f.studentCookie}`;
  for (const [key, { method, rawPath }] of targets) {
    const concretePath = materializeRoutePath(rawPath);
    const init = {
      method,
      headers: {
        cookie: combinedCookie,
        'sec-fetch-site': 'cross-site',
        ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
      },
      ...(method === 'GET' ? {} : { body: '{}' }),
    };
    const res = await f.server.app.request(`http://localhost${concretePath}`, init);
    assert.equal(
      res.status,
      403,
      `[CSRF_ROUTE_BYPASS] ${key} (probed as ${concretePath}) returned ${res.status} instead of 403`,
    );
  }
});
