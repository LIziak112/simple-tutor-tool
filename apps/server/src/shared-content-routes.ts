import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { ActorContext } from '@learning-kernel/core';
import {
  importPreviewRequestSchema, importCommitRequestSchema, sharedPreviewRequestSchema, sharedImportRequestSchema,
  sharedPreviewDataSchema, importPreviewBatchRequestSchema, IMPORT_MAX_BATCH_BYTES,
} from '@tutor/contract';
import type { HostMediaService } from './host-media-service.js';
import { ContentImportService, SharedContentError, SharedContentService } from './shared-content-service.js';

type ReadJson = (req: Request) => Promise<{ readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }>;
async function respond(c: Context, operation: () => unknown | Promise<unknown>) {
  try { return c.json({ ok: true, data: await operation() }); }
  catch (error) {
    if (error instanceof SharedContentError) return c.json({ ok: false, error: error.code, message: error.message }, error.status);
    throw error;
  }
}

// Batch Markdown has a contractual 10MB UTF-8 budget. JSON escaping can be six
// bytes per source byte; bound the wire stream separately before parsing it.
async function batchBody(request: Request) {
  if (!(request.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) throw new SharedContentError('VALIDATION_ERROR', '需要 application/json。', 415);
  const reader = request.body?.getReader();
  if (!reader) throw new SharedContentError('VALIDATION_ERROR', '批次内容不能为空。');
  const chunks: Uint8Array[] = []; let total = 0;
  try {
    while (true) {
      const chunk = await reader.read(); if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > IMPORT_MAX_BATCH_BYTES * 6 + 256 * 1024) { await reader.cancel(); throw new SharedContentError('IMPORT_TOO_LARGE', '批次请求过大。', 413); }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new SharedContentError('VALIDATION_ERROR', 'JSON格式无效。'); }
  const parsed = importPreviewBatchRequestSchema.safeParse(value);
  if (!parsed.success) throw new SharedContentError('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '批次参数无效。');
  return parsed.data;
}

export function mountTeacherSharedRoutes(deps: {
  app: Hono; shared: SharedContentService; imports: ContentImportService; media?: HostMediaService; readJsonBounded: ReadJson;
  resolveTeacher: (c: Context) => ActorContext | null;
}) {
  const { app, shared, imports } = deps;
  const actor = (c: Context) => {
    const resolved = deps.resolveTeacher(c);
    if (!resolved) throw new SharedContentError('UNAUTHORIZED', '请先登录教师账号。', 401);
    return resolved;
  };
  const body = async <T>(c: Context, schema: z.ZodType<T>, defaultFilename = false) => {
    const result = await deps.readJsonBounded(c.req.raw);
    if (!result.ok) throw new SharedContentError('VALIDATION_ERROR', result.message, result.status);
    const parsed = schema.safeParse(defaultFilename ? { filename: 'pasted.md', ...result.data } : result.data);
    if (!parsed.success) throw new SharedContentError('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? '参数无效。');
    return parsed.data;
  };
  app.get('/api/teacher/shared', c => respond(c, () => shared.list(actor(c).principalId, false)));
  for (const resource of ['units', 'lectures'] as const) {
    app.post(`/api/teacher/library/${resource}/:id/publish`, c => respond(c, () => shared.publish(actor(c), resource, c.req.param('id'))));
  }
  app.post('/api/teacher/shared/preview', c => respond(c, async () => {
    const auth = actor(c); const input = await body(c, sharedPreviewRequestSchema); const file = shared.read(input.filename);
    deps.media?.grantFromMarkdown(auth.namespaceId, file.markdown);
    return sharedPreviewDataSchema.parse({ ...imports.preview(auth, { ...input, markdown: file.markdown }), markdown: file.markdown });
  }));
  app.post('/api/teacher/shared/import', c => respond(c, async () => {
    const auth = actor(c); const input = await body(c, sharedImportRequestSchema); const file = shared.read(input.filename);
    const committed = await imports.commit(auth, { ...input, markdown: file.markdown });
    deps.media?.grantFromMarkdown(auth.namespaceId, file.markdown);
    return committed;
  }));
  app.delete('/api/teacher/shared/:filename', c => respond(c, () => shared.delete(actor(c).principalId, false, c.req.param('filename'))));
  app.post('/api/teacher/import/preview', c => respond(c, async () => {
    const auth = actor(c); return imports.preview(auth, await body(c, importPreviewRequestSchema, true));
  }));
  app.post('/api/teacher/import/preview-batch', c => respond(c, async () => {
    const auth = actor(c); return imports.previewBatch(auth, await batchBody(c.req.raw));
  }));
  app.get('/api/teacher/import/batches/:batchId', c => respond(c, () => imports.batch(actor(c), c.req.param('batchId'))));
  app.post('/api/teacher/import/commit', c => respond(c, async () => {
    const auth = actor(c); return imports.commit(auth, await body(c, importCommitRequestSchema, true));
  }));
}

export function mountAdminSharedRoutes(deps: {
  app: Hono; shared: SharedContentService; resolveAdmin: (c: Context) => { principalId: string } | null;
}) {
  const principal = (c: Context) => {
    const auth = deps.resolveAdmin(c);
    if (!auth) throw new SharedContentError('ADMIN_ONLY', '需要系统管理员权限。', 403);
    return auth.principalId;
  };
  deps.app.get('/api/admin/shared-files', c => respond(c, () => deps.shared.list(principal(c), true)));
  deps.app.delete('/api/admin/shared-files/:filename', c => respond(c, () => deps.shared.delete(principal(c), true, c.req.param('filename'))));
}
