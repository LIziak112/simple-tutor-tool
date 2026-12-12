import { Readable } from 'node:stream';
import type { ActorContext, Clock } from '@learning-kernel/core';
import { resolveActorFromCookies } from '@ownclass/plugins';
import {
  MEMO_JSON_BODY_MAX_BYTES, MEMO_METADATA_MAX_BYTES, MEMO_OUTBOX_ACCOUNT_CHANGED,
  MEMO_OUTBOX_ACCOUNT_HEADER, MEMO_VOICE_MAX_BYTES,
} from '@tutor/contract';
import type { Context, Hono } from 'hono';
import { publicStudentId } from './host-crypto-primitives.js';
import { parseMultipartBytes, readMultipartFileBytes } from './http-boundary.js';
import type { HostMemoService } from './host-memo-service.js';
import { MemoMediaError, type MemoMediaStreamRead, type MemoMediaService } from './memo-media-service.js';
import type { SqliteSessionStore } from './sqlite-session-store.js';

const MULTIPART_OVERHEAD = 16 * 1024;
const MAX_BODY = MEMO_VOICE_MAX_BYTES + MEMO_JSON_BODY_MAX_BYTES + MULTIPART_OVERHEAD;
const fieldNames = new Set(['clientId', 'kind', 'text', 'anchor', 'context', 'deviceId', 'tags', 'device', 'recordedAt', 'durationSec']);
const jsonFields = new Set(['anchor', 'context', 'tags']);
const metadataFields = new Set(['anchor', 'context', 'tags', 'deviceId', 'device', 'recordedAt']);
function invalid(): never { throw new MemoMediaError('VALIDATION_ERROR', '请提供一个媒体文件和有效的随笔字段。'); }
function tooLarge(): never { throw new MemoMediaError('MEMO_TOO_LARGE', '随笔媒体超过大小限制。', 413); }
function metadataTooLarge(): never { throw new MemoMediaError('MEMO_METADATA_TOO_LARGE', '随笔请求或来源元数据过大，请精简后重试。', 413); }

async function multipart(request: Request): Promise<{ fields: Record<string, unknown>; bytes: Uint8Array }> {
  const contentType = request.headers.get('content-type');
  if (!contentType || !/^multipart\/form-data\s*;/i.test(contentType)) throw new MemoMediaError('VALIDATION_ERROR', '请使用 multipart/form-data 上传媒体。', 415);
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || !Number.isSafeInteger(Number(declared)))) invalid();
  if (declared !== null && Number(declared) > MAX_BODY) tooLarge();
  const reader = request.body?.getReader();
  if (!reader) return invalid();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > MAX_BODY) { await reader.cancel(); tooLarge(); }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  let form: FormData;
  try { form = await parseMultipartBytes(Buffer.concat(chunks), contentType); }
  catch { return invalid(); }
  const file = form.get('file');
  if (!(file instanceof File) || form.getAll('file').length !== 1) return invalid();
  if (file.size > MEMO_VOICE_MAX_BYTES) tooLarge();
  if (length - file.size > MEMO_JSON_BODY_MAX_BYTES + MULTIPART_OVERHEAD) metadataTooLarge();
  const fields: Record<string, unknown> = {};
  let fieldBytes = 0, metadataBytes = 0;
  for (const [key, value] of form.entries()) {
    if (key === 'file') continue;
    if (!fieldNames.has(key) || typeof value !== 'string' || form.getAll(key).length !== 1) return invalid();
    const bytes = Buffer.byteLength(value);
    fieldBytes += bytes;
    if (metadataFields.has(key)) metadataBytes += bytes;
    if (fieldBytes > MEMO_JSON_BODY_MAX_BYTES || metadataBytes > MEMO_METADATA_MAX_BYTES) metadataTooLarge();
    if (jsonFields.has(key)) {
      try { fields[key] = JSON.parse(value); } catch { return invalid(); }
    } else if (key === 'durationSec') {
      if (!/^\d+$/.test(value)) return invalid();
      fields[key] = Number(value);
    } else fields[key] = value;
  }
  return { fields, bytes: new Uint8Array(await readMultipartFileBytes(file)) };
}

async function sendMedia(c: Context, media: MemoMediaStreamRead): Promise<Response> {
  const length = media.size;
  c.header('Content-Type', media.contentType);
  c.header('Content-Disposition', `inline; filename="memo.${media.format}"`);
  c.header('Accept-Ranges', 'bytes');
  c.header('Content-Security-Policy', "default-src 'none'; sandbox");
  const range = c.req.header('range');
  if (range === undefined) {
    c.header('Content-Length', String(length));
    if (c.req.method === 'HEAD') {
      await media.handle.close();
      return c.body(null, 200);
    }
    const stream = Readable.toWeb(media.handle.createReadStream({ autoClose: true })) as ReadableStream<Uint8Array>;
    return c.body(stream, 200);
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  let start = 0, end = length - 1;
  if (match) {
    const first = match[1] ?? '', last = match[2] ?? '';
    if ([first, last].some(value => value !== '' && !Number.isSafeInteger(Number(value)))) start = length;
    else if (first !== '') { start = Number(first); if (last !== '') end = Math.min(Number(last), length - 1); }
    else if (last !== '' && Number(last) > 0) start = Math.max(0, length - Number(last));
    else start = length;
  }
  if (!match || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= length || end < start) {
    await media.handle.close();
    c.header('Content-Range', `bytes */${length}`);
    return c.body(null, 416);
  }
  c.header('Content-Range', `bytes ${start}-${end}/${length}`);
  c.header('Content-Length', String(end - start + 1));
  if (c.req.method === 'HEAD') {
    await media.handle.close();
    return c.body(null, 206);
  }
  const stream = Readable.toWeb(
    media.handle.createReadStream({ start, end, autoClose: true }),
  ) as ReadableStream<Uint8Array>;
  return c.body(stream, 206);
}

type MountMemoMediaRoutesDeps = {
  readonly app: Hono;
  readonly service: MemoMediaService;
  readonly memos: Pick<HostMemoService, 'projectOwnedMemo'>;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly isMaintenanceBusy: () => boolean;
  readonly isReadFenced?: () => boolean;
}

export function mountMemoMediaRoutes(deps: MountMemoMediaRoutesDeps): void {
  const { app, service, sessionStore, clock } = deps;
  const resolve = (c: Context, portal: 'student' | 'teacher') => resolveActorFromCookies({
    cookieHeader: c.req.header('cookie'), portal, nowIso: clock.nowIso(),
    sessions: { findByToken: token => sessionStore.findByToken(token, clock.nowIso()) },
  });
  async function respond(c: Context, portal: 'student' | 'teacher', operation: (actor: ActorContext) => Response | Promise<Response>) {
    c.header('Cache-Control', 'private, no-store, max-age=0');
    c.header('Pragma', 'no-cache');
    c.header('Vary', 'Cookie');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cross-Origin-Resource-Policy', 'same-origin');
    try {
      const readOnly = c.req.method === 'GET' || c.req.method === 'HEAD';
      const fenced = readOnly ? (deps.isReadFenced ?? deps.isMaintenanceBusy)() : deps.isMaintenanceBusy();
      if (fenced) throw new MemoMediaError('MEMO_STORAGE_BUSY', '数据恢复中，请稍后重试。', 409);
      const actor = resolve(c, portal);
      if (!actor) throw new MemoMediaError('UNAUTHORIZED', '请先登录。', 401);
      return await operation(actor);
    } catch (error) {
      if (error instanceof MemoMediaError) return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      return c.json({ ok: false, error: 'MEMO_STORAGE_FAILED', message: '随笔媒体存储暂不可用，请稍后重试。' }, 500);
    }
  }
  app.post('/api/student/memos/media', c => respond(c, 'student', async actor => {
    const declared = c.req.header(MEMO_OUTBOX_ACCOUNT_HEADER);
    if (declared !== undefined && declared !== actor.principalId && declared !== publicStudentId(actor.principalId)) {
      throw new MemoMediaError(MEMO_OUTBOX_ACCOUNT_CHANGED, '随笔补传账号与当前登录账号不一致。', 409);
    }
    const input = await multipart(c.req.raw);
    // Upload parsing yields. Bind the write to the still-current session and database.
    const current = resolve(c, 'student');
    if (!current || current.namespaceId !== actor.namespaceId || current.principalId !== actor.principalId) throw new MemoMediaError(MEMO_OUTBOX_ACCOUNT_CHANGED, '学生会话已变化，请用原账号补传。', 409);
    if (deps.isMaintenanceBusy()) throw new MemoMediaError('MEMO_STORAGE_BUSY', '数据恢复中，请稍后重试。', 409);
    const result = await service.createAsync(current, input.fields, input.bytes);
    const memo = await deps.memos.projectOwnedMemo(current, result.memo);
    return c.json({ ok: true, data: memo }, result.created ? 201 : 200);
  }));
  app.get('/api/student/memos/:id/media', c => respond(c, 'student', async actor => sendMedia(c, await service.readOwnedStream(actor, c.req.param('id')))));
  app.get('/api/teacher/students/:studentId/memos/:id/media', c => respond(c, 'teacher', async actor => sendMedia(c, await service.readSharedStream(actor, c.req.param('studentId'), c.req.param('id')))));
}
