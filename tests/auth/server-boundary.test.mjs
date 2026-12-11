import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_BODY_BYTES,
  checkCsrfRequest,
  parseAllowedPublicOrigins,
  parseJsonBody,
  readJsonBounded,
  readStreamBoundedBytes,
  redactSensitiveLogText,
  resolveAllowedOrigins,
  resolveRequestIdHeader,
  sanitizeLoggedPath,
} from '../../apps/server/dist/http-boundary.js';
import {
  buildTrustedProxyPolicy,
  extractLoginClientIp,
  isTrustedProxyPeer,
  normalizeIpAddress,
} from '../../apps/server/dist/login-rate-limit.js';

test('readStreamBoundedBytes rejects oversized Content-Length before reading any stream chunk', async () => {
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  const req = new Request('http://localhost/api/test', {
    method: 'POST',
    headers: { 'content-length': String(MAX_BODY_BYTES + 1) },
    body: stream,
    duplex: 'half',
  });
  // Override headers check via synthesized Request wrapper since Fetch Request strips manual content-length in some runtimes
  const syntheticReq = {
    headers: new Headers({ 'content-length': String(MAX_BODY_BYTES + 1), 'content-type': 'application/json' }),
    body: req.body,
  };
  const result = await readStreamBoundedBytes(syntheticReq, MAX_BODY_BYTES);
  assert.equal(result.ok, false);
  assert.equal(result.status, 413);
  assert.equal(cancelled, true);
  assert.equal(pulled, 0);
});

test('readJsonBounded aborts a 20MiB chunked stream immediately past 4MiB without buffering 20MiB', async () => {
  const chunkSize = 512 * 1024; // 512 KiB per pull
  const totalOfferedChunks = 40; // 20 MiB total if unguarded
  let emittedChunks = 0;
  let cancelled = false;

  if (typeof global.gc === 'function') global.gc();
  const rssBefore = process.memoryUsage().rss;

  const stream = new ReadableStream({
    pull(controller) {
      if (emittedChunks >= totalOfferedChunks) {
        controller.close();
        return;
      }
      emittedChunks += 1;
      const chunk = Buffer.alloc(chunkSize, 0x61);
      if (emittedChunks === 1) {
        chunk.write('{"payload":"', 0, 'utf8');
      }
      controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    },
    cancel() {
      cancelled = true;
    },
  });

  const req = new Request('http://localhost/api/public/teacher/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: stream,
    duplex: 'half',
  });

  const result = await readJsonBounded(req, MAX_BODY_BYTES);
  const rssDeltaBytes = Math.max(0, process.memoryUsage().rss - rssBefore);

  assert.equal(result.ok, false);
  assert.equal(result.status, 413);
  assert.equal(cancelled, true);
  // 4 MiB / 512 KiB = 8 chunks; the 9th chunk crosses MAX_BODY_BYTES and triggers immediate cancel
  assert.ok(emittedChunks <= 10, `expected early stream abort <= 10 chunks, got ${emittedChunks}`);
  assert.ok(
    rssDeltaBytes < 18 * 1024 * 1024,
    `expected bounded RSS delta < 18MiB on 20MiB stream attack, got ${rssDeltaBytes} bytes`,
  );
});

test('checkCsrfRequest enforces 3-layer Fetch-Metadata rules, multi-origin PUBLIC_URL, and narrow exemptions', () => {
  const dualPublicUrl = 'https://www.ownclass.top, https://www.ownclass.top:8787';
  assert.deepEqual(parseAllowedPublicOrigins(dualPublicUrl), [
    'https://www.ownclass.top',
    'https://www.ownclass.top:8787',
  ]);

  // Multi-origin dual-port same-site request with explicit matching Origin is allowed
  for (const origin of ['https://www.ownclass.top', 'https://www.ownclass.top:8787']) {
    const req = new Request('http://127.0.0.1:8787/api/public/teacher/login', {
      method: 'POST',
      headers: { origin, 'sec-fetch-site': 'same-site', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(checkCsrfRequest(req, { rawPublicUrl: dualPublicUrl }).allowed, true);
  }

  // Foreign Origin or cross-site Sec-Fetch-Site on /login is blocked (prevents Login CSRF)
  const loginCrossOrigin = new Request('http://127.0.0.1:8787/api/public/teacher/login', {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(checkCsrfRequest(loginCrossOrigin, { rawPublicUrl: dualPublicUrl }).allowed, false);

  const loginSameSiteNoOrigin = new Request('http://127.0.0.1:8787/api/public/teacher/login', {
    method: 'POST',
    headers: { 'sec-fetch-site': 'same-site', 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(checkCsrfRequest(loginSameSiteNoOrigin, { rawPublicUrl: dualPublicUrl }).allowed, false);

  const sameOriginNoOrigin = new Request('http://127.0.0.1:8787/api/teacher/logout', {
    method: 'POST',
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(checkCsrfRequest(sameOriginNoOrigin, { rawPublicUrl: dualPublicUrl }).allowed, true);

  // Stateful GET /api/teacher/backup/download is guarded against cross-site navigation
  const crossBackupDownload = new Request('http://127.0.0.1:8787/api/teacher/backup/download', {
    method: 'GET',
    headers: { 'sec-fetch-site': 'cross-site', cookie: 'tutor_session=tok123' },
  });
  assert.equal(checkCsrfRequest(crossBackupDownload, { rawPublicUrl: '' }).allowed, false);

  // Layer 3: No Origin and no Sec-Fetch-Site -> block cookie + simple form Content-Type even with proxy headers
  for (const ct of [
    'application/x-www-form-urlencoded',
    'text/plain;charset=UTF-8',
    'multipart/form-data; boundary=----form',
  ]) {
    const formWithCookie = new Request('http://localhost/api/teacher/courses', {
      method: 'POST',
      headers: {
        cookie: 'tutor_session=sess_123',
        'content-type': ct,
        'x-forwarded-for': '203.0.113.5',
        'x-real-ip': '203.0.113.5',
      },
      body: 'title=csrf',
    });
    assert.equal(checkCsrfRequest(formWithCookie, { rawPublicUrl: '' }).allowed, false, ct);
  }

  // Layer 3 (PR-11b P1-1): Missing or empty Content-Type with session cookie and no Origin/Sec-Fetch-Site/custom header MUST be rejected (403)
  const bareBackupGet = new Request('http://localhost/api/teacher/backup/download', {
    method: 'GET',
    headers: { cookie: 'tutor_session=sess_123' },
  });
  assert.equal(checkCsrfRequest(bareBackupGet, { rawPublicUrl: '' }).allowed, false);

  for (const headers of [
    { cookie: 'tutor_session=sess_123' },
    { cookie: 'tutor_session=sess_123', 'content-type': '' },
    { cookie: 'tutor_session=sess_123', 'content-type': '   ' },
  ]) {
    const bodylessPost = new Request('http://localhost/api/teacher/logout', {
      method: 'POST',
      headers,
    });
    assert.equal(checkCsrfRequest(bodylessPost, { rawPublicUrl: '' }).allowed, false);
  }

  // Layer 3 allows JSON API tests, cookie-less requests, and custom client headers
  const jsonCli = new Request('http://localhost/api/teacher/courses', {
    method: 'POST',
    headers: { cookie: 'tutor_session=sess_123', 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(checkCsrfRequest(jsonCli, { rawPublicUrl: '' }).allowed, true);

  const customHeaderForm = new Request('http://localhost/api/teacher/attachments', {
    method: 'POST',
    headers: {
      cookie: 'tutor_session=sess_123',
      'content-type': 'multipart/form-data; boundary=----cli',
      'x-portal': 'teacher',
    },
    body: '--cli--',
  });
  assert.equal(checkCsrfRequest(customHeaderForm, { rawPublicUrl: '' }).allowed, true);

  // Exemptions: /mcp* and /api/teacher/backup/ops-snapshot
  const mcpNoOrigin = new Request('http://localhost/mcp/personal', {
    method: 'POST',
    headers: { authorization: 'Bearer octok_123', 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(checkCsrfRequest(mcpNoOrigin, { rawPublicUrl: dualPublicUrl }).allowed, true);

  const mcpEvilOrigin = new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      origin: 'https://evil.example',
      authorization: 'Bearer octok_123',
      'content-type': 'application/json',
    },
    body: '{}',
  });
  const mcpDenied = checkCsrfRequest(mcpEvilOrigin, { rawPublicUrl: dualPublicUrl });
  assert.equal(mcpDenied.allowed, false);
  assert.equal(mcpDenied.kind, 'mcp');

  const opsSnapshot = new Request('http://127.0.0.1:8787/api/teacher/backup/ops-snapshot', {
    method: 'POST',
  });
  assert.equal(checkCsrfRequest(opsSnapshot, { rawPublicUrl: dualPublicUrl }).allowed, true);

  // Unset PUBLIC_URL only trusts X-Forwarded-Proto/Host when immediate peer is a trusted proxy
  const forwardedReq = new Request('http://127.0.0.1:8787/api/teacher/courses', {
    method: 'POST',
    headers: {
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'proxy.ownclass.example',
    },
  });
  assert.equal(resolveAllowedOrigins(forwardedReq, false, '').has('https://proxy.ownclass.example'), false);
  assert.equal(resolveAllowedOrigins(forwardedReq, true, '').has('https://proxy.ownclass.example'), true);
});

test('extractLoginClientIp ignores spoofed X-Real-Ip and strips trusted proxy CIDRs right-to-left', () => {
  assert.equal(normalizeIpAddress('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeIpAddress('203.0.113.10:54321'), '203.0.113.10');

  const mkCtx = (remoteAddress, headers) => {
    const h = new Headers(headers);
    return {
      env: remoteAddress ? { remoteAddress } : {},
      req: { header: (name) => h.get(name) ?? undefined },
    };
  };

  // Default (no TRUST_PROXY / TRUSTED_PROXIES): spoofed headers from untrusted client are completely ignored
  assert.equal(
    extractLoginClientIp(
      mkCtx('198.51.100.77', {
        'x-real-ip': '1.2.3.4',
        'x-forwarded-for': '5.6.7.8, 9.10.11.12',
      }),
      {},
    ),
    '198.51.100.77',
  );

  // Even when TRUSTED_PROXIES is configured, a direct external connection bypassing the proxy cannot spoof XFF
  const proxyEnv = { TRUSTED_PROXIES: '127.0.0.1, 172.18.0.0/16, ::1' };
  assert.equal(buildTrustedProxyPolicy(proxyEnv).enabled, true);
  assert.equal(isTrustedProxyPeer('198.51.100.77', proxyEnv), false);
  assert.equal(isTrustedProxyPeer('::ffff:127.0.0.1', proxyEnv), true);
  assert.equal(isTrustedProxyPeer('172.18.4.9', proxyEnv), true);

  assert.equal(
    extractLoginClientIp(
      mkCtx('198.51.100.77', {
        'x-forwarded-for': '1.1.1.1, 203.0.113.8',
        'x-real-ip': '1.1.1.1',
      }),
      proxyEnv,
    ),
    '198.51.100.77',
  );

  // When peer IS a trusted proxy (`172.18.0.2`), strips trusted proxy hops right-to-left and stops at real client IP (`203.0.113.8`), ignoring attacker-prepended `1.1.1.1` and `X-Real-Ip`
  // PR-11b P2-1: null / undefined / empty / unparseable remoteAddress MUST fail-closed even when TRUST_PROXY=1 or TRUSTED_PROXIES is set
  for (const badPeer of [null, undefined, '', '   ', 'invalid-socket-addr']) {
    assert.equal(isTrustedProxyPeer(badPeer, { TRUST_PROXY: '1' }), false);
    assert.equal(isTrustedProxyPeer(badPeer, proxyEnv), false);
    assert.equal(
      extractLoginClientIp(
        {
          env: badPeer === undefined ? {} : { remoteAddress: badPeer },
          req: { header: (name) => (name.toLowerCase() === 'x-forwarded-for' ? '203.0.113.42' : undefined) },
        },
        { TRUST_PROXY: '1' },
      ),
      'local',
    );
  }

  assert.equal(
    extractLoginClientIp(
      mkCtx('172.18.0.2', {
        'x-real-ip': '1.1.1.1',
        'x-forwarded-for': '1.1.1.1, 203.0.113.8, 127.0.0.1',
      }),
      proxyEnv,
    ),
    '203.0.113.8',
  );
});

test('redactSensitiveLogText and sanitizeLoggedPath scrub tokens, session cookies, and master secrets', () => {
  const prevSecret = process.env.OWNCLASS_SECRET_KEY;
  process.env.OWNCLASS_SECRET_KEY = 'top-secret-master-key-material-999';
  try {
    const raw = [
      'Error: upstream failed with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload',
      'Cookie: tutor_session=sess_abc123; tutor_student_session=stu_xyz789',
      'mcp=octok_secretTokenValue apiKey=sk-liveSecretKey1234567890',
      'key=top-secret-master-key-material-999 url=/api/public/s/rawStudentLinkToken987654321',
    ].join(' | ');
    const scrubbed = redactSensitiveLogText(raw);
    assert.doesNotMatch(scrubbed, /eyJhbGciOiJIUzI1NiJ9/);
    assert.doesNotMatch(scrubbed, /sess_abc123|stu_xyz789/);
    assert.doesNotMatch(scrubbed, /octok_secretTokenValue|sk-liveSecretKey/);
    assert.doesNotMatch(scrubbed, /top-secret-master-key-material-999/);
    assert.doesNotMatch(scrubbed, /rawStudentLinkToken987654321/);
    assert.equal(
      sanitizeLoggedPath('http://localhost/api/public/s/rawStudentLinkToken987654321?foo=1'),
      '/api/public/s/[REDACTED]',
    );
    assert.equal(
      sanitizeLoggedPath('http://localhost/api/public/ai/share/shareTicketAbc123'),
      '/api/public/ai/share/[REDACTED]',
    );
    assert.equal(resolveRequestIdHeader('req-valid_123:abc'), 'req-valid_123:abc');
    assert.match(resolveRequestIdHeader('bad\r\nheader'), /^[0-9a-f-]{36}$/);
  } finally {
    if (prevSecret === undefined) delete process.env.OWNCLASS_SECRET_KEY;
    else process.env.OWNCLASS_SECRET_KEY = prevSecret;
  }
});

test('parseJsonBody combines streaming byte bounds with Zod schema validation', async () => {
  const { z } = await import('zod');
  const schema = z.object({ title: z.string().trim().min(1).max(10) });
  const okReq = new Request('http://localhost/api/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '  Algebra ' }),
  });
  const okRes = await parseJsonBody(okReq, schema);
  assert.deepEqual(okRes, { ok: true, data: { title: 'Algebra' } });

  const badReq = new Request('http://localhost/api/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '0123456789ABC' }),
  });
  const badRes = await parseJsonBody(badReq, schema);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.status, 400);
});
