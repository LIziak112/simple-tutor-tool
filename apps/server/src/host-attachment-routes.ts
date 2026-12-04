import type { Context, Hono } from 'hono';
import type { ActorContext, Clock } from '@learning-kernel/core';
import { resolveActorFromCookies } from '@ownclass/plugins';
import { ATTACHMENT_MAX_UPLOAD_BYTES } from '@tutor/contract';
import { z } from 'zod';
import type { SqliteSessionStore } from './sqlite-session-store.js';
import { HostAttachmentError } from './host-attachment-content.js';
import type { HostAttachmentService } from './host-attachment-service.js';

const MULTIPART_BODY_LIMIT = ATTACHMENT_MAX_UPLOAD_BYTES + 64 * 1024;
const JSON_BODY_LIMIT = 7_100_000;
function invalid(message: string): never { throw new HostAttachmentError('VALIDATION_ERROR', message, 400); }
async function boundedBody(request: Request, limit: number): Promise<Buffer> {
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || !Number.isSafeInteger(Number(declared)))) return invalid('Content-Length 无效。');
  if (declared !== null && Number(declared) > limit) throw new HostAttachmentError('ATTACHMENT_TOO_LARGE', '附件请求体超过大小上限。', 413);
  if (!request.body) return invalid('缺少文件。');
  const reader = request.body.getReader(); let size = 0; const parts: Buffer[] = [];
  try {
    while (true) {
      const result = await reader.read(); if (result.done) break;
      size += result.value.byteLength;
      if (size > limit) throw new HostAttachmentError('ATTACHMENT_TOO_LARGE', '附件请求体超过大小上限。', 413);
      parts.push(Buffer.from(result.value));
    }
    return Buffer.concat(parts);
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}
async function multipart(request: Request): Promise<{ fields: Record<string, string>; name: string; bytes: Buffer }> {
  const bytes = await boundedBody(request, MULTIPART_BODY_LIMIT);
  let form: FormData;
  try { form = await new Response(new Uint8Array(bytes), { headers: { 'Content-Type': request.headers.get('content-type') ?? '' } }).formData(); }
  catch { return invalid('multipart 请求格式无效。'); }
  const values = form.getAll('file'); const file = values[0];
  if (values.length !== 1 || file === undefined || typeof file === 'string' || file.size === 0) return invalid('必须上传且只能上传一个非空文件。');
  if (file.size > ATTACHMENT_MAX_UPLOAD_BYTES) throw new HostAttachmentError('ATTACHMENT_TOO_LARGE', '资料不能超过 20 MB。', 413);
  const fields: Record<string, string> = {};
  for (const [key, value] of form) {
    if (key === 'file') continue;
    if (!['courseId', 'visibility', 'uploadId'].includes(key) || typeof value !== 'string' || value.length > 128 || key in fields) return invalid('附件字段无效或重复。');
    fields[key] = value;
  }
  return { fields, name: file.name, bytes: Buffer.from(await file.arrayBuffer()) };
}
async function jsonBody(request: Request, limit: number): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw new HostAttachmentError('VALIDATION_ERROR', '需要 application/json。', 415);
  try { return JSON.parse((await boundedBody(request, limit)).toString('utf8')); }
  catch (error) { if (error instanceof HostAttachmentError) throw error; return invalid('JSON 格式无效。'); }
}
function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(Buffer.from(name).toString('utf8')).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function mountHostAttachmentRoutes(deps: { app: Hono; attachments: HostAttachmentService; sessionStore: SqliteSessionStore; clock: Clock }): void {
  const { app, attachments, sessionStore, clock } = deps;
  const resolve = (c: Context, portal: 'teacher' | 'student') => resolveActorFromCookies({
    cookieHeader: c.req.header('cookie'), portal, nowIso: clock.nowIso(),
    sessions: { findByToken: token => sessionStore.findByToken(token, clock.nowIso()) },
  });
  async function perform(c: Context, portal: 'teacher' | 'student', operation: (actor: ActorContext, assertCurrent: () => void) => Response | Promise<Response>): Promise<Response> {
    const actor = resolve(c, portal);
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '需要登录。' }, 401);
    const assertCurrent = () => {
      const current = resolve(c, portal);
      if (!current || current.namespaceId !== actor.namespaceId || current.principalId !== actor.principalId) {
        throw new HostAttachmentError('UNAUTHORIZED', '登录会话已失效或变化，请重新登录。', 401);
      }
    };
    try {
      if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
        const origin = c.req.header('origin');
        const expected = new URL(process.env['PUBLIC_URL'] ?? c.req.url).origin;
        if (c.req.header('sec-fetch-site') === 'cross-site' || (origin !== undefined && origin !== expected)) {
          throw new HostAttachmentError('FORBIDDEN', '不允许跨站修改资料。', 403);
        }
      }
      const response = await operation(actor, assertCurrent);
      assertCurrent();
      return response;
    }
    catch (error) {
      if (error instanceof HostAttachmentError) return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      if (error instanceof z.ZodError) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '附件参数或存储记录无效。' }, 400);
      return c.json({ ok: false, error: 'ATTACHMENT_STORAGE_ERROR', message: '资料暂时不可用。' }, 500);
    }
  }
  app.get('/api/teacher/attachments', c => perform(c, 'teacher', async actor => c.json({ ok: true, data: await attachments.list(actor, c.req.query()) })));
  app.get('/api/student/courses/:id/attachments', c => perform(c, 'student', async actor => c.json({ ok: true, data: await attachments.studentList(actor, c.req.param('id')) })));
  app.post('/api/teacher/attachments', c => perform(c, 'teacher', async (actor, assertCurrent) => {
    const type = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (type === 'application/json') return c.json({ ok: true, data: await attachments.uploadLegacy(actor, await jsonBody(c.req.raw, JSON_BODY_LIMIT), assertCurrent) }, 201);
    if (type !== 'multipart/form-data') throw new HostAttachmentError('VALIDATION_ERROR', '需要 multipart/form-data。', 415);
    const input = await multipart(c.req.raw);
    const result = await attachments.upload(actor, input.fields, input.name, input.bytes, assertCurrent);
    return c.json({ ok: true, data: result.attachment }, result.created ? 201 : 200);
  }));
  app.patch('/api/teacher/attachments/:id', c => perform(c, 'teacher', async (actor, assertCurrent) => c.json({ ok: true, data: await attachments.update(actor, c.req.param('id'), await jsonBody(c.req.raw, 4096), assertCurrent) })));
  app.delete('/api/teacher/attachments/:id', c => perform(c, 'teacher', actor => { attachments.delete(actor, c.req.param('id')); return c.json({ ok: true, data: null }); }));
  for (const portal of ['teacher', 'student'] as const) {
    app.get(`/api/${portal}/attachments/:id/file`, c => perform(c, portal, async actor => {
      const file = await attachments.download(actor, c.req.param('id'));
      return new Response(new Uint8Array(file.bytes), { headers: {
        'Content-Type': file.mimeType, 'Content-Length': String(file.bytes.length),
        'Content-Disposition': disposition(file.fileName), 'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'",
      } });
    }));
  }
}
