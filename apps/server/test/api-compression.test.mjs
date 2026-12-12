import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { Hono } from 'hono';
import { selectiveApiGzip } from '../dist/api-compression.js';
import { mountProductionWeb } from '../dist/production-web.js';

describe('selectiveApiGzip & mountProductionWeb', () => {
  it('gzip 压缩 >= 1 KiB 的 JSON 响应并保留多 Set-Cookie 头，同时跳过小响应与 SSE', async () => {
    const app = new Hono();
    app.use('/api/*', selectiveApiGzip);

    const largePayload = {
      items: Array.from({ length: 80 }, (_, i) => ({
        id: `q_${i}`,
        stem: '已知函数 f(x) = ax^2 + bx + c 在区间 [0, 1] 上单调递增，求参数范围。',
      })),
    };

    app.get('/api/large', () => {
      const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' });
      headers.append('set-cookie', 'tutor_session=t1; Path=/; HttpOnly');
      headers.append('set-cookie', 'student_session=s1; Path=/; HttpOnly');
      return new Response(JSON.stringify(largePayload), { status: 200, headers });
    });
    app.get('/api/small', (c) => c.json({ ok: true }));
    app.get('/api/sse', () =>
      new Response('data: {"ok":true}\n\n'.repeat(120), {
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      }),
    );

    const largeRes = await app.request('/api/large', {
      headers: { 'accept-encoding': 'gzip, deflate' },
    });
    assert.equal(largeRes.status, 200);
    assert.equal(largeRes.headers.get('content-encoding'), 'gzip');
    assert.match(largeRes.headers.get('vary') ?? '', /Accept-Encoding/i);
    assert.deepEqual(largeRes.headers.getSetCookie(), [
      'tutor_session=t1; Path=/; HttpOnly',
      'student_session=s1; Path=/; HttpOnly',
    ]);
    const gzBytes = Buffer.from(await largeRes.arrayBuffer());
    const inflated = JSON.parse(zlib.gunzipSync(gzBytes).toString('utf8'));
    assert.deepEqual(inflated, largePayload);
    assert.ok(gzBytes.byteLength < Buffer.byteLength(JSON.stringify(largePayload)) / 3);

    const smallRes = await app.request('/api/small', {
      headers: { 'accept-encoding': 'gzip' },
    });
    assert.equal(smallRes.status, 200);
    assert.equal(smallRes.headers.get('content-encoding'), null);
    assert.deepEqual(await smallRes.json(), { ok: true });

    const sseRes = await app.request('/api/sse', {
      headers: { 'accept-encoding': 'gzip' },
    });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get('content-encoding'), null);
  });

  it('超过 16 MiB 且未声明 Content-Length 的流式响应无损透传，不发生截断或锁流崩溃', async () => {
    const app = new Hono();
    app.use('/api/*', selectiveApiGzip);
    const totalChunks = 17;
    const chunkSize = 1024 * 1024;
    app.get('/api/huge-stream', () => {
      let idx = 0;
      const stream = new ReadableStream({
        pull(controller) {
          if (idx >= totalChunks) {
            controller.close();
            return;
          }
          const buf = new Uint8Array(chunkSize).fill(65 + (idx % 26));
          idx += 1;
          controller.enqueue(buf);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/csv; charset=utf-8' },
      });
    });

    const res = await app.request('/api/huge-stream', {
      headers: { 'accept-encoding': 'gzip' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-encoding'), null);
    const received = Buffer.from(await res.arrayBuffer());
    assert.equal(received.byteLength, totalChunks * chunkSize);
    assert.equal(received[0], 65);
    assert.equal(received[16 * chunkSize], 65 + 16);
  });

  it('mountProductionWeb 按内容编码区分 Weak ETag，阻断 gzip 与 identity 跨编码 304 串码', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-web-etag-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, 'index.html'), '<!doctype html><html><body>ok</body></html>');
      const jsBody = `console.log(${JSON.stringify('ownclass-asset-'.repeat(200))});\n`;
      fs.writeFileSync(path.join(tmpRoot, 'assets', 'app-123.js'), jsBody);

      const app = new Hono();
      mountProductionWeb(app, tmpRoot);

      const gzRes = await app.request('/assets/app-123.js', {
        headers: { 'accept-encoding': 'gzip' },
      });
      assert.equal(gzRes.status, 200);
      assert.equal(gzRes.headers.get('content-encoding'), 'gzip');
      const gzEtag = gzRes.headers.get('etag');
      assert.ok(gzEtag && gzEtag.endsWith('-gz"'));
      const inflated = zlib.gunzipSync(Buffer.from(await gzRes.arrayBuffer())).toString('utf8');
      assert.equal(inflated, jsBody);

      const idRes = await app.request('/assets/app-123.js');
      assert.equal(idRes.status, 200);
      assert.equal(idRes.headers.get('content-encoding'), null);
      const idEtag = idRes.headers.get('etag');
      assert.ok(idEtag && !idEtag.endsWith('-gz"'));
      assert.notEqual(gzEtag, idEtag);

      // 跨编码携带 gzip ETag 请求未压缩资源必须返回 200 原文，绝不能误回 304
      const crossRes = await app.request('/assets/app-123.js', {
        headers: { 'if-none-match': gzEtag },
      });
      assert.equal(crossRes.status, 200);
      assert.equal(await crossRes.text(), jsBody);

      // 同编码携带匹配 ETag 正常命中 304
      const hitGz304 = await app.request('/assets/app-123.js', {
        headers: { 'accept-encoding': 'gzip', 'if-none-match': gzEtag },
      });
      assert.equal(hitGz304.status, 304);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
