import { Readable } from 'node:stream';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { ActorContext, Clock } from '@learning-kernel/core';
import { resolveActorFromCookies } from '@ownclass/plugins';
import { mediaUploadResultSchema, type MediaUploadResult } from '@tutor/contract';
import { registerInitializedSqliteTables } from './host-stagec-kv.js';
import { parseMultipartBytes, readMultipartFileBytes } from './http-boundary.js';
import type { SqliteSessionStore } from './sqlite-session-store.js';

export const MEDIA_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MULTIPART_BODY_LIMIT = MEDIA_MAX_UPLOAD_BYTES + 64 * 1024;
const MEDIA_FILENAME_RE = /^[0-9a-f]{64}\.(png|jpe?g|webp|gif)$/;
const MARKDOWN_MEDIA_REF_RE = /blobs\/media\/([0-9a-f]{64}\.(?:png|jpe?g|webp|gif))/g;

const mediaInitializedDbs = new WeakSet<Database.Database>();

type ImageExt = 'png' | 'jpg' | 'webp' | 'gif';
const CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

export class HostMediaError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 401 | 403 | 404 | 413 | 415 | 500 = 400,
  ) {
    super(message);
  }
}

function errno(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
}

function sha256(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function detectImageExt(bytes: Buffer): ImageExt {
  const ascii = (start: number, end: number) => bytes.toString('latin1', start, end);
  if (
    bytes.length >= 45 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    bytes.readUInt32BE(8) === 13 &&
    ascii(12, 16) === 'IHDR' &&
    bytes.readUInt32BE(16) > 0 &&
    bytes.readUInt32BE(20) > 0 &&
    ascii(bytes.length - 8, bytes.length - 4) === 'IEND'
  ) {
    return 'png';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    bytes[bytes.length - 2] === 0xff &&
    bytes[bytes.length - 1] === 0xd9
  ) {
    return 'jpg';
  }
  if (
    bytes.length >= 14 &&
    ['GIF87a', 'GIF89a'].includes(ascii(0, 6)) &&
    bytes.readUInt16LE(6) > 0 &&
    bytes.readUInt16LE(8) > 0 &&
    bytes[bytes.length - 1] === 0x3b
  ) {
    return 'gif';
  }
  if (
    bytes.length >= 20 &&
    ascii(0, 4) === 'RIFF' &&
    bytes.readUInt32LE(4) + 8 === bytes.length &&
    ascii(8, 12) === 'WEBP' &&
    ['VP8 ', 'VP8L', 'VP8X'].includes(ascii(12, 16))
  ) {
    return 'webp';
  }
  throw new HostMediaError('UNSUPPORTED_MEDIA_TYPE', '仅支持真实 PNG、JPEG、WebP 或 GIF 图片。', 415);
}

function verifiedMediaRoot(blobDir: string, create: boolean): string | null {
  const root = path.resolve(blobDir, 'media');
  let current = root;
  while (true) {
    try {
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new HostMediaError('MEDIA_STORAGE_ERROR', '媒体存储目录不可用。', 500);
      }
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (!fs.existsSync(root)) {
    if (!create) return null;
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  }
  return root;
}

export class HostMediaService {
  constructor(
    private readonly blobDir: string,
    private readonly getDb?: () => Database.Database,
    private readonly nowIso?: () => string,
  ) {
    verifiedMediaRoot(blobDir, true);
    if (this.getDb) {
      this.ensureSchema();
    }
  }

  ensureSchema(): void {
    if (!this.getDb) return;
    const db = this.getDb();
    if (mediaInitializedDbs.has(db)) return;
    const hadTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_media_namespaces'").get(),
    );
    db.exec(`
      CREATE TABLE IF NOT EXISTS host_media_namespaces (
        namespace_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (namespace_id, filename)
      );
      CREATE INDEX IF NOT EXISTS idx_host_media_namespaces_file ON host_media_namespaces(filename);
    `);
    if (!hadTable) {
      this.backfillLegacyMediaNamespaces(db);
    }
    mediaInitializedDbs.add(db);
    registerInitializedSqliteTables(db, ['host_media_namespaces']);
  }

  private backfillLegacyMediaNamespaces(db: Database.Database): void {
    const tables = new Set(
      z.array(z.string()).parse(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all()),
    );
    const now = this.nowIso?.() ?? new Date().toISOString();
    const insert = db.prepare(
      'INSERT OR IGNORE INTO host_media_namespaces (namespace_id, filename, created_at) VALUES (?, ?, ?)',
    );
    const sources: readonly { readonly table: string; readonly column: string }[] = [
      { table: 'host_library_lectures', column: 'markdown' },
      { table: 'host_library_units', column: 'markdown' },
      { table: 'host_assignment_units', column: 'markdown' },
    ];
    const rowSchema = z.object({ namespace_id: z.string(), body: z.string() });
    db.transaction(() => {
      for (const src of sources) {
        if (!tables.has(src.table)) continue;
        for (const raw of db
          .prepare(`SELECT namespace_id, ${src.column} AS body FROM ${src.table} WHERE instr(${src.column}, 'blobs/media/') > 0`)
          .iterate()) {
          const parsed = rowSchema.safeParse(raw);
          if (!parsed.success) continue;
          for (const match of parsed.data.body.matchAll(MARKDOWN_MEDIA_REF_RE)) {
            const fname = match[1];
            if (fname) insert.run(parsed.data.namespace_id, fname, now);
          }
        }
      }
    }).immediate();
  }

  grantFilename(namespaceId: string, filename: string): void {
    if (!this.getDb || !MEDIA_FILENAME_RE.test(filename)) return;
    this.ensureSchema();
    const now = this.nowIso?.() ?? new Date().toISOString();
    this.getDb()
      .prepare('INSERT OR IGNORE INTO host_media_namespaces (namespace_id, filename, created_at) VALUES (?, ?, ?)')
      .run(namespaceId, filename, now);
  }

  grantFromMarkdown(namespaceId: string, markdown: string): void {
    if (!this.getDb || !markdown.includes('blobs/media/')) return;
    this.ensureSchema();
    const now = this.nowIso?.() ?? new Date().toISOString();
    const insert = this.getDb().prepare(
      'INSERT OR IGNORE INTO host_media_namespaces (namespace_id, filename, created_at) VALUES (?, ?, ?)',
    );
    for (const match of markdown.matchAll(MARKDOWN_MEDIA_REF_RE)) {
      const fname = match[1];
      if (fname && MEDIA_FILENAME_RE.test(fname)) {
        insert.run(namespaceId, fname, now);
      }
    }
  }

  canAccess(namespaceId: string, filename: string): boolean {
    if (!MEDIA_FILENAME_RE.test(filename)) return false;
    if (!this.getDb) return true;
    this.ensureSchema();
    return Boolean(
      this.getDb()
        .prepare('SELECT 1 FROM host_media_namespaces WHERE namespace_id = ? AND filename = ? LIMIT 1')
        .get(namespaceId, filename),
    );
  }

  upload(rawBytes: Uint8Array, namespaceId?: string): MediaUploadResult {
    const bytes = Buffer.from(rawBytes);
    if (bytes.length === 0) {
      throw new HostMediaError('VALIDATION_ERROR', '图片内容不能为空。', 400);
    }
    if (bytes.length > MEDIA_MAX_UPLOAD_BYTES) {
      throw new HostMediaError('MEDIA_TOO_LARGE', '图片不能超过 10 MB。', 413);
    }
    const ext = detectImageExt(bytes);
    const digest = sha256(bytes);
    const filename = `${digest}.${ext}`;
    const root = verifiedMediaRoot(this.blobDir, true);
    if (root === null) {
      throw new HostMediaError('MEDIA_STORAGE_ERROR', '媒体存储目录不可用。', 500);
    }
    const target = path.join(root, filename);
    const temporary = path.join(root, `.upload-${crypto.randomUUID()}.tmp`);
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.linkSync(temporary, target);
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
      const existing = this.read(filename);
      if (!existing || sha256(existing.bytes) !== digest) {
        throw new HostMediaError('MEDIA_STORAGE_ERROR', '媒体存储校验失败。', 500);
      }
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    if (namespaceId !== undefined) {
      this.grantFilename(namespaceId, filename);
    }
    return mediaUploadResultSchema.parse({
      src: `blobs/media/${filename}`,
      bytes: bytes.length,
    });
  }

  read(filename: string): { readonly bytes: Buffer; readonly contentType: string } | null {
    const match = MEDIA_FILENAME_RE.exec(filename);
    if (!match) return null;
    const ext = match[1];
    if (!ext) return null;
    const contentType = CONTENT_TYPES[ext];
    if (!contentType) return null;
    const root = verifiedMediaRoot(this.blobDir, false);
    if (root === null) return null;
    const target = path.join(root, filename);
    let fd: number;
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > MEDIA_MAX_UPLOAD_BYTES) return null;
      fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (errno(error) === 'ENOENT' || errno(error) === 'ELOOP') return null;
      throw error;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size === 0 || stat.size > MEDIA_MAX_UPLOAD_BYTES) return null;
      const bytes = fs.readFileSync(fd);
      return { bytes, contentType };
    } finally {
      fs.closeSync(fd);
    }
  }

  async uploadAsync(bytes: Buffer, namespaceId?: string): Promise<MediaUploadResult> {
    if (bytes.length === 0) {
      throw new HostMediaError('VALIDATION_ERROR', '图片不能为空。', 400);
    }
    if (bytes.length > MEDIA_MAX_UPLOAD_BYTES) {
      throw new HostMediaError('MEDIA_TOO_LARGE', '图片不能超过 10 MB。', 413);
    }
    const ext = detectImageExt(bytes);
    const digest = sha256(bytes);
    const filename = `${digest}.${ext}`;
    const root = verifiedMediaRoot(this.blobDir, true);
    if (root === null) {
      throw new HostMediaError('MEDIA_STORAGE_ERROR', '媒体存储目录不可用。', 500);
    }
    const target = path.join(root, filename);
    const temporary = path.join(root, `.upload-${crypto.randomUUID()}.tmp`);
    try {
      const fh = await fs.promises.open(temporary, 'wx', 0o600);
      try {
        await fh.writeFile(bytes);
        await fh.datasync();
      } finally {
        await fh.close();
      }
      await fs.promises.link(temporary, target);
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
      const existing = await this.readAsync(filename);
      if (!existing || sha256(existing.bytes) !== digest) {
        throw new HostMediaError('MEDIA_STORAGE_ERROR', '媒体存储校验失败。', 500);
      }
    } finally {
      await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
    }
    if (namespaceId !== undefined) {
      this.grantFilename(namespaceId, filename);
    }
    return mediaUploadResultSchema.parse({
      src: `blobs/media/${filename}`,
      bytes: bytes.length,
    });
  }

  async readAsync(filename: string): Promise<{ readonly bytes: Buffer; readonly contentType: string } | null> {
    const opened = await this.openMediaStream(filename);
    if (!opened) return null;
    try {
      const bytes = await opened.handle.readFile();
      return { bytes, contentType: opened.contentType };
    } finally {
      await opened.handle.close();
    }
  }

  async openMediaStream(filename: string): Promise<{ readonly handle: fs.promises.FileHandle; readonly size: number; readonly contentType: string } | null> {
    const match = MEDIA_FILENAME_RE.exec(filename);
    if (!match) return null;
    const ext = match[1];
    if (!ext) return null;
    const contentType = CONTENT_TYPES[ext];
    if (!contentType) return null;
    const root = verifiedMediaRoot(this.blobDir, false);
    if (root === null) return null;
    const target = path.join(root, filename);
    let handle: fs.promises.FileHandle;
    try {
      const stat = await fs.promises.lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > MEDIA_MAX_UPLOAD_BYTES) return null;
      handle = await fs.promises.open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (errno(error) === 'ENOENT' || errno(error) === 'ELOOP') return null;
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size === 0 || stat.size > MEDIA_MAX_UPLOAD_BYTES) {
        await handle.close();
        return null;
      }
      return { handle, size: stat.size, contentType };
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  }
}

async function readBoundedMultipartFile(request: Request): Promise<Buffer> {
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || !Number.isSafeInteger(Number(declared)))) {
    throw new HostMediaError('VALIDATION_ERROR', 'Content-Length 无效。', 400);
  }
  if (declared !== null && Number(declared) > MULTIPART_BODY_LIMIT) {
    throw new HostMediaError('MEDIA_TOO_LARGE', '图片请求体超过大小上限。', 413);
  }
  if (!request.body) throw new HostMediaError('VALIDATION_ERROR', '缺少图片文件。', 400);
  const reader = request.body.getReader();
  let size = 0;
  const parts: Buffer[] = [];
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > MULTIPART_BODY_LIMIT) {
        throw new HostMediaError('MEDIA_TOO_LARGE', '图片请求体超过大小上限。', 413);
      }
      parts.push(Buffer.from(result.value));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bodyBytes = Buffer.concat(parts);
  let form: FormData;
  try {
    form = await parseMultipartBytes(bodyBytes, request.headers.get('content-type') ?? '');
  } catch {
    throw new HostMediaError('VALIDATION_ERROR', 'multipart 请求格式无效。', 400);
  }
  const files = form.getAll('file');
  const file = files[0];
  if (files.length !== 1 || file === undefined || typeof file === 'string' || file.size === 0) {
    throw new HostMediaError('VALIDATION_ERROR', '必须上传且只能上传一个非空图片文件。', 400);
  }
  if (file.size > MEDIA_MAX_UPLOAD_BYTES) {
    throw new HostMediaError('MEDIA_TOO_LARGE', '图片不能超过 10 MB。', 413);
  }
  return readMultipartFileBytes(file);
}

export function mountHostMediaRoutes(deps: {
  readonly app: Hono;
  readonly media: HostMediaService;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
}): void {
  const { app, media, sessionStore, clock } = deps;
  const resolve = (c: Context, portal: 'teacher' | 'student'): ActorContext | null =>
    resolveActorFromCookies({
      cookieHeader: c.req.header('cookie'),
      portal,
      nowIso: clock.nowIso(),
      sessions: { findByToken: token => sessionStore.findByToken(token, clock.nowIso()) },
    });

  app.post('/api/teacher/media', async c => {
    const actor = resolve(c, 'teacher');
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '需要教师登录。' }, 401);
    try {
      const contentType = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase();
      if (contentType !== 'multipart/form-data') {
        throw new HostMediaError('VALIDATION_ERROR', '需要 multipart/form-data。', 415);
      }
      const bytes = await readBoundedMultipartFile(c.req.raw);
      const current = resolve(c, 'teacher');
      if (!current || current.namespaceId !== actor.namespaceId || current.principalId !== actor.principalId) {
        throw new HostMediaError('UNAUTHORIZED', '登录会话已失效，请重新登录。', 401);
      }
      const result = await media.uploadAsync(bytes, current.namespaceId);
      return c.json({ ok: true, data: result }, 201);
    } catch (error) {
      if (error instanceof HostMediaError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      return c.json({ ok: false, error: 'MEDIA_STORAGE_ERROR', message: '图片上传失败。' }, 500);
    }
  });

  app.get('/blobs/media/:filename', async c => {
    const teacher = resolve(c, 'teacher');
    const student = teacher ? null : resolve(c, 'student');
    const actor = teacher ?? student;
    if (!actor) {
      return c.json({ ok: false, error: 'UNAUTHORIZED', message: '需要登录。' }, 401);
    }
    const filename = c.req.param('filename');
    if (!media.canAccess(actor.namespaceId, filename)) {
      return c.notFound();
    }
    const opened = await media.openMediaStream(filename);
    if (!opened) return c.notFound();
    const headers = {
      'Content-Type': opened.contentType,
      'Content-Length': String(opened.size),
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
    };
    if (c.req.method === 'HEAD') {
      await opened.handle.close();
      return new Response(null, { status: 200, headers });
    }
    const stream = Readable.toWeb(
      opened.handle.createReadStream({ autoClose: true }),
    ) as ReadableStream<Uint8Array>;
    return new Response(stream, { headers });
  });
}
