import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { Hono } from 'hono';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { SqliteCognitiveStore } from '@ownclass/cognitive-core';
import { TEACHER_SESSION_COOKIE } from '@ownclass/plugins';
import { selectiveApiGzip } from '../dist/api-compression.js';
import { formalAiTaskRecordSchema } from '../dist/formal-ai-task-context.js';
import { HostMediaService, mountHostMediaRoutes } from '../dist/host-media-service.js';
import { ensureStageCSchema } from '../dist/host-stagec-kv.js';
import { mountProductionWeb } from '../dist/production-web.js';
import { mountStudentAiTaskRoutes } from '../dist/student-ai-task-routes.js';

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

  it('HEAD /blobs/media/:filename 在 > 64 KiB 媒体文件上立即释放文件描述符，零 FD 泄漏', async () => {
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const makeChunk = (type, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const t = Buffer.from(type, 'ascii');
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0);
      return Buffer.concat([len, t, data, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(1, 0);
    ihdr.writeUInt32BE(1, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const idat = zlib.deflateSync(Buffer.from([0, 0, 0, 0, 0]));
    const largePng = Buffer.concat([
      sig,
      makeChunk('IHDR', ihdr),
      makeChunk('tEXt', Buffer.concat([Buffer.from('Comment\0'), Buffer.alloc(128 * 1024, 0x41)])),
      makeChunk('IDAT', idat),
      makeChunk('IEND', Buffer.alloc(0)),
    ]);

    const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-head-fd-'));
    try {
      const media = new HostMediaService(blobDir);
      const uploaded = await media.uploadAsync(largePng, 'ns1');
      const app = new Hono();
      mountHostMediaRoutes({
        app,
        media,
        sessionStore: {
          findByToken: (token) => ({
            token,
            subjectType: 'teacher',
            subjectId: 'teacher_1',
            namespaceId: 'ns1',
            expiresAt: '2030-01-01T00:00:00.000Z',
          }),
        },
        clock: { nowIso: () => '2026-12-12T00:00:00.000Z', monotonicMs: () => 1 },
      });

      const countOpenBlobFds = () => {
        if (!fs.existsSync('/proc/self/fd')) return 0;
        return fs.readdirSync('/proc/self/fd').filter((fd) => {
          try {
            return fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith(blobDir);
          } catch {
            return false;
          }
        }).length;
      };

      assert.equal(countOpenBlobFds(), 0);
      for (let i = 0; i < 16; i += 1) {
        const res = await app.request(`http://localhost/${uploaded.src}`, {
          method: 'HEAD',
          headers: { Cookie: `${TEACHER_SESSION_COOKIE}=tok_1` },
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-length'), String(largePng.byteLength));
      }
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(countOpenBlobFds(), 0);
    } finally {
      fs.rmSync(blobDir, { recursive: true, force: true });
    }
  });

  it('GET /api/student/ai/queue-summary 准确投影过期 MCP 租约且严格过滤残缺/非法 schema JSON 行', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-queue-summary-'));
    const hostDb = new Database(path.join(tmpDir, 'host.sqlite'));
    ensureStageCSchema(hostDb);
    const cogStore = new SqliteCognitiveStore(path.join(tmpDir, 'cognitive.sqlite'));
    try {
      const nowIso = '2026-12-12T01:00:00.000Z';
      const taskId = crypto.randomUUID();
      const validExpiredMcpRecord = formalAiTaskRecordSchema.parse({
        kind: 'formal_ai_task',
        schemaVersion: 1,
        mutationId: 'mut_1',
        task: {
          id: taskId,
          attemptId: crypto.randomUUID(),
          questionId: 'q1',
          questionRevisionId: 'rev_1',
          modeAtSend: 'open_study',
          channel: 'mcp',
          status: 'claimed',
          allowedActions: ['cancel'],
          question: '请解释第一步',
          beforeSubmit: true,
          contextVersion: 'v1',
          snapshotAt: '2026-12-12T00:00:00.000Z',
          hasReply: false,
          materials: [],
          errorText: '',
          retryCount: 0,
          replyDeliveredAt: null,
          archivedAt: null,
          createdAt: '2026-12-12T00:00:00.000Z',
          updatedAt: '2026-12-12T00:05:00.000Z',
        },
        contextSnapshot: {
          questionId: 'q1',
          questionRevisionId: 'rev_1',
          questionType: 'choice',
          knowledgePoints: ['导数'],
          difficulty: 2,
          stemMd: '1+1=?',
          studentAnswerText: '1',
          referenceAnswerMd: '2',
          solutionMd: '1+1=2',
          promptSnapshotMd: 'prompt',
          capturedAt: '2026-12-12T00:00:00.000Z',
          missingNote: null,
          recordRefs: [],
        },
        messages: [
          {
            id: crypto.randomUUID(),
            taskId,
            role: 'student',
            contentMd: '请解释第一步',
            createdAt: '2026-12-12T00:00:00.000Z',
          },
        ],
        facts: [],
        lease: {
          tokenHash: 'a'.repeat(64),
          leaseUntil: '2026-12-12T00:20:00.000Z',
          connectionId: crypto.randomUUID(),
          claimedAt: '2026-12-12T00:05:00.000Z',
        },
      });

      cogStore.saveChatTranscript({
        transcriptId: `ai_task_${taskId}`,
        namespaceId: 'ns_lease',
        learnerOpaqueId: 'stu_lease',
        originErasureSeq: 0,
        content: validExpiredMcpRecord,
        createdAt: '2026-12-12T00:00:00.000Z',
      });

      const ins = cogStore.getDb().prepare(
        'INSERT INTO chat_session_transcripts(transcript_id, namespace_id, learner_opaque_id, origin_erasure_seq, content_json, created_at) VALUES (?,?,?,?,?,?)',
      );
      ins.run('ai_task_partial', 'ns_corrupt', 'stu_corrupt', 0, JSON.stringify({ task: { status: 'created' } }), '2026-12-12T00:00:00.000Z');
      ins.run('ai_task_bad_reply_ts', 'ns_corrupt', 'stu_corrupt', 0, JSON.stringify({ task: { status: 'replied', replyDeliveredAt: 1700000000 } }), '2026-12-12T00:00:00.000Z');
      ins.run('ai_task_bad_open_ts', 'ns_corrupt', 'stu_corrupt', 0, JSON.stringify({ status: 'completed', openedAt: 1700000000 }), '2026-12-12T00:00:00.000Z');

      let currentActor = { namespaceId: 'ns_lease', principalId: 'stu_lease', principalKind: 'human', hostMeta: { role: 'student' } };
      const app = new Hono();
      mountStudentAiTaskRoutes(
        {
          app,
          getDb: () => hostDb,
          cognitiveStore: cogStore,
          formalAiTasks: { reconcileExpiredLeases: () => {} },
          readJsonBounded: async () => ({ ok: false, status: 400, message: 'unused' }),
          clock: { nowIso: () => nowIso, monotonicMs: () => 1 },
        },
        () => currentActor,
      );

      const leaseSummary = await (await app.request('http://localhost/api/student/ai/queue-summary')).json();
      assert.deepEqual(leaseSummary.data, { pendingCount: 1, processingCount: 0, unreadReplyCount: 0 });

      currentActor = { namespaceId: 'ns_corrupt', principalId: 'stu_corrupt', principalKind: 'human', hostMeta: { role: 'student' } };
      const corruptSummary = await (await app.request('http://localhost/api/student/ai/queue-summary')).json();
      assert.deepEqual(corruptSummary.data, { pendingCount: 0, processingCount: 0, unreadReplyCount: 0 });
    } finally {
      cogStore.close();
      hostDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
