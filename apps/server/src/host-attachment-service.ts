import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { ActorContext, Clock } from '@learning-kernel/core';
import { z } from 'zod';
import {
  ATTACHMENT_FILE_NAME_MAX, ATTACHMENT_MAX_UPLOAD_BYTES,
  attachmentSchema, attachmentFormatSchema, attachmentListQuerySchema,
  attachmentUpdateSchema, attachmentUploadFieldsSchema, attachmentVisibilitySchema,
  studentAttachmentSchema, type Attachment, type AttachmentFormat,
} from '@tutor/contract';
import { detectDocumentFormat, validateLegacyAttachmentBytes, HostAttachmentError } from './host-attachment-content.js';
import { registerInitializedSqliteTables } from './host-stagec-kv.js';

const attachmentInitializedDbs = new WeakSet<Database.Database>();

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const rowSchema = z.object({
  id: z.uuid(), namespace_id: z.string().min(1), course_id: z.uuid().nullable(),
  filename: z.string().min(1), mime_type: z.string().min(1), size_bytes: z.number().int().positive(),
  storage_rel_path: z.string().min(1), created_at: z.string().min(1), updated_at: z.string().nullable(),
  visibility: attachmentVisibilitySchema, format: attachmentFormatSchema.nullable(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(), upload_id: z.uuid().nullable(), deleted_at: z.string().nullable(),
  page_count: z.number().int().positive().nullable(),
});
type Row = z.infer<typeof rowSchema>;
const legacySchema = z.strictObject({
  courseId: z.uuid().optional().nullable(), filename: z.string().trim().min(1).max(120),
  mimeType: z.enum(['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'text/plain', 'text/markdown']),
  contentBase64: z.string().min(1).max(7_000_000),
});
const schemaColumns = {
  updated_at: 'TEXT', visibility: "TEXT NOT NULL DEFAULT 'teacher_only'", format: 'TEXT',
  sha256: 'TEXT', upload_id: 'TEXT', deleted_at: 'TEXT', page_count: 'INTEGER',
};

export function ensureHostAttachmentSchema(db: Database.Database): void {
  if (attachmentInitializedDbs.has(db)) {
    return;
  }
  db.exec(`CREATE TABLE IF NOT EXISTS host_attachments (
    id TEXT PRIMARY KEY, namespace_id TEXT NOT NULL, course_id TEXT,
    filename TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL,
    storage_rel_path TEXT NOT NULL, created_at TEXT NOT NULL
  )`);
  const columns = new Set(z.array(z.object({ name: z.string() })).parse(db.prepare('PRAGMA table_info(host_attachments)').all()).map(row => row.name));
  db.transaction(() => {
    for (const [column, definition] of Object.entries(schemaColumns)) {
      if (!columns.has(column)) db.exec(`ALTER TABLE host_attachments ADD COLUMN ${column} ${definition}`);
    }
    db.exec(`UPDATE host_attachments SET updated_at=created_at WHERE updated_at IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_hatt_upload ON host_attachments(namespace_id,upload_id) WHERE upload_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_hatt_blob ON host_attachments(storage_rel_path) WHERE deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_hatt_ns ON host_attachments(namespace_id);`);
  }).immediate();
  attachmentInitializedDbs.add(db);
  registerInitializedSqliteTables(db, ['host_attachments']);
}

function notFound(): never { throw new HostAttachmentError('ATTACHMENT_NOT_FOUND', '资料不存在或无权访问。', 404); }
function invalid(message: string): never { throw new HostAttachmentError('VALIDATION_ERROR', message, 400); }
function fileName(raw: string): string {
  const clean = raw.replaceAll('\\', '/').split('/').at(-1)?.replace(/[\x00-\x1f\x7f]/g, '').trim() || 'attachment';
  if (clean.length <= ATTACHMENT_FILE_NAME_MAX) return clean;
  const extension = path.extname(clean).slice(0, 16);
  return clean.slice(0, ATTACHMENT_FILE_NAME_MAX - extension.length) + extension;
}
function hash(bytes: Buffer): string { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function errno(error: unknown): unknown { return typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined; }

export class HostAttachmentService {
  private readonly root: string;
  constructor(private readonly getDb: () => Database.Database, private readonly clock: Clock, blobDir: string) {
    this.root = path.resolve(blobDir, 'attachments');
    fs.mkdirSync(this.root, { recursive: true });
    ensureHostAttachmentSchema(getDb());
  }

  private teacher(actor: ActorContext): void {
    if (actor.hostMeta?.['role'] !== 'teacher') throw new HostAttachmentError('FORBIDDEN', '需要教师身份。', 403);
  }

  private course(namespaceId: string, courseId: string): string {
    const raw = this.getDb().prepare('SELECT title FROM host_courses WHERE namespace_id=? AND course_id=?').get(namespaceId, courseId);
    if (!raw) return notFound();
    return z.object({ title: z.string() }).parse(raw).title;
  }

  private pref<T>(actor: ActorContext, scopeId: string, key: string, schema: z.ZodType<T>, fallback: T): T {
    const raw = this.getDb().prepare('SELECT value_json FROM host_kv_prefs WHERE namespace_id=? AND scope_id=? AND pref_key=?').get(actor.namespaceId, scopeId, key);
    if (!raw) return fallback;
    try { return schema.parse(JSON.parse(z.object({ value_json: z.string() }).parse(raw).value_json)); }
    catch { return notFound(); }
  }

  private studentCourse(actor: ActorContext, courseId: string): void {
    if (actor.hostMeta?.['role'] !== 'student') return notFound();
    const member = this.getDb().prepare(`SELECT 1 FROM host_course_members m
      JOIN host_students s ON s.namespace_id=m.namespace_id AND s.student_id=m.student_id
      JOIN host_courses c ON c.namespace_id=m.namespace_id AND c.course_id=m.course_id
      WHERE m.namespace_id=? AND m.course_id=? AND m.student_id=?`).get(actor.namespaceId, courseId, actor.principalId);
    if (!member) return notFound();
    const student = this.pref(actor, actor.principalId, 'student_meta', z.object({ archived: z.boolean().optional() }), {});
    const course = this.pref(actor, courseId, 'course_meta', z.object({ archivedAt: z.string().nullable().optional() }), {});
    if (student.archived === true || typeof course.archivedAt === 'string') return notFound();
  }

  private row(actor: ActorContext, id: string): Row {
    if (!z.uuid().safeParse(id).success) return notFound();
    const raw = this.getDb().prepare('SELECT * FROM host_attachments WHERE id=? AND namespace_id=? AND deleted_at IS NULL').get(id, actor.namespaceId);
    if (!raw) return notFound();
    return rowSchema.parse(raw);
  }

  private checkedPath(relative: string): string {
    if (!/^(?:[a-f0-9]{64}\.(?:pdf|docx|png|jpg|webp|txt|md)|[A-Za-z0-9_-]+\/[a-f0-9-]{36}\.bin)$/.test(relative)) return notFound();
    let parent = this.root;
    while (true) {
      const stat = fs.lstatSync(parent);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return notFound();
      const next = path.dirname(parent);
      if (parent === next) break;
      parent = next;
    }
    const target = path.join(this.root, relative);
    if (path.dirname(target) !== this.root) {
      const directory = fs.lstatSync(path.dirname(target));
      if (directory.isSymbolicLink() || !directory.isDirectory()) return notFound();
    }
    if (fs.existsSync(target) || fs.lstatSync(target, { throwIfNoEntry: false })) {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink()) return notFound();
    }
    return target;
  }

  private async readBytesAsync(row: Pick<Row, 'size_bytes' | 'storage_rel_path' | 'sha256'>): Promise<Buffer> {
    try {
      if (row.size_bytes > ATTACHMENT_MAX_UPLOAD_BYTES) return notFound();
      const target = this.checkedPath(row.storage_rel_path);
      const fh = await fs.promises.open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await fh.stat();
        if (!stat.isFile() || stat.size !== row.size_bytes) return notFound();
        const bytes = await fh.readFile();
        if (bytes.length !== row.size_bytes || (row.sha256 !== null && hash(bytes) !== row.sha256)) return notFound();
        return bytes;
      } finally { await fh.close(); }
    } catch { return notFound(); }
  }

  private async documentRow(row: Row, assertCurrent?: () => void): Promise<Row | null> {
    if (row.format !== null) return row;
    if (row.mime_type !== 'application/pdf' && row.mime_type !== DOCX_MIME) return null;
    try {
      const bytes = await this.readBytesAsync(row);
      const format = await detectDocumentFormat(bytes);
      const digest = hash(bytes);
      assertCurrent?.();
      this.getDb().prepare('UPDATE host_attachments SET format=?,sha256=? WHERE id=? AND namespace_id=? AND deleted_at IS NULL').run(format, digest, row.id, row.namespace_id);
      return { ...row, format, sha256: digest };
    } catch (error) {
      if (error instanceof HostAttachmentError && error.status !== 401 && error.status !== 403) return null;
      throw error;
    }
  }

  private dto(row: Row): Attachment {
    let courseTitle: string | null = null;
    if (row.course_id) {
      const raw = this.getDb().prepare('SELECT title FROM host_courses WHERE namespace_id=? AND course_id=?').get(row.namespace_id, row.course_id);
      courseTitle = raw ? z.object({ title: z.string() }).parse(raw).title : null;
    }
    return attachmentSchema.parse({ id: row.id, courseId: row.course_id, courseTitle,
      fileName: fileName(row.filename), format: row.format, bytes: row.size_bytes, pageCount: row.page_count,
      visibility: row.visibility, createdAt: row.created_at, updatedAt: row.updated_at ?? row.created_at });
  }

  async list(actor: ActorContext, query: unknown): Promise<{ attachments: Attachment[] }> {
    this.teacher(actor);
    const input = attachmentListQuerySchema.strict().parse(query);
    if (input.courseId) this.course(actor.namespaceId, input.courseId);
    const rows = z.array(rowSchema).parse(this.getDb().prepare(`SELECT * FROM host_attachments
      WHERE namespace_id=? AND deleted_at IS NULL AND (? IS NULL OR course_id=?) ORDER BY created_at DESC,id DESC`).all(actor.namespaceId, input.courseId ?? null, input.courseId ?? null));
    const attachments: Attachment[] = [];
    for (const raw of rows) { const row = await this.documentRow(raw); if (row) attachments.push(this.dto(row)); }
    return { attachments };
  }

  async studentList(actor: ActorContext, courseId: string) {
    this.studentCourse(actor, courseId);
    const rows = z.array(rowSchema).parse(this.getDb().prepare(`SELECT * FROM host_attachments
      WHERE namespace_id=? AND course_id=? AND visibility='students' AND deleted_at IS NULL ORDER BY created_at DESC,id DESC`).all(actor.namespaceId, courseId));
    const attachments = [];
    for (const raw of rows) { const row = await this.documentRow(raw); if (row) attachments.push(studentAttachmentSchema.parse(this.dto(row))); }
    this.studentCourse(actor, courseId);
    const visible = this.getDb().prepare("SELECT 1 FROM host_attachments WHERE id=? AND namespace_id=? AND course_id=? AND visibility='students' AND deleted_at IS NULL");
    return { attachments: attachments.filter(row => visible.get(row.id, actor.namespaceId, courseId)) };
  }

  private async persist(actor: ActorContext, input: { courseId: string | null; visibility: 'students' | 'teacher_only'; uploadId: string | null; fileName: string; bytes: Buffer; format: AttachmentFormat | null; mimeType: string; extension: string }): Promise<Row> {
    const digest = hash(input.bytes);
    const relative = `${digest}.${input.extension}`;
    let target: string;
    try { target = this.checkedPath(relative); }
    catch { throw new HostAttachmentError('ATTACHMENT_STORAGE_ERROR', '资料存储目录不可用。', 500); }
    let created = false;
    const temporary = path.join(this.root, `.upload-${crypto.randomUUID()}.tmp`);
    try {
      try {
        const fh = await fs.promises.open(temporary, 'wx', 0o600);
        try { await fh.writeFile(input.bytes); await fh.datasync(); } finally { await fh.close(); }
        await fs.promises.link(temporary, target);
        created = true;
      } catch (error) {
        if (errno(error) !== 'EEXIST') throw error;
        await this.readBytesAsync({ size_bytes: input.bytes.length, storage_rel_path: relative, sha256: digest });
      } finally { await fs.promises.rm(temporary, { force: true }).catch(() => undefined); }
      const id = crypto.randomUUID(); const now = this.clock.nowIso();
      this.getDb().prepare(`INSERT INTO host_attachments
        (id,namespace_id,course_id,filename,mime_type,size_bytes,storage_rel_path,created_at,updated_at,visibility,format,sha256,upload_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, actor.namespaceId, input.courseId ?? null, fileName(input.fileName), input.mimeType,
        input.bytes.length, relative, now, now, input.visibility, input.format, digest, input.uploadId ?? null);
      return this.row(actor, id);
    } catch (error) {
      if (created && !this.getDb().prepare('SELECT 1 FROM host_attachments WHERE storage_rel_path=? AND deleted_at IS NULL').get(relative)) fs.rmSync(target, { force: true });
      throw error;
    }
  }

  async upload(actor: ActorContext, raw: unknown, name: string, bytes: Buffer, assertCurrent: () => void): Promise<{ attachment: Attachment; created: boolean }> {
    this.teacher(actor);
    assertCurrent();
    const input = attachmentUploadFieldsSchema.strict().parse(raw);
    if (input.uploadId) {
      const previous = this.getDb().prepare('SELECT * FROM host_attachments WHERE namespace_id=? AND upload_id=?').get(actor.namespaceId, input.uploadId);
      if (previous) {
        const row = rowSchema.parse(previous);
        if (row.deleted_at !== null) throw new HostAttachmentError('ATTACHMENT_UPLOAD_RETIRED', '此上传已被删除，请使用新的上传标识。', 409);
        return { attachment: this.dto(row), created: false };
      }
    }
    if (input.courseId) this.course(actor.namespaceId, input.courseId);
    const format = await detectDocumentFormat(bytes);
    // Validation yields; the request's live session must still authorize the synchronous write.
    assertCurrent();
    if (input.courseId) this.course(actor.namespaceId, input.courseId);
    if (input.uploadId && this.getDb().prepare('SELECT 1 FROM host_attachments WHERE namespace_id=? AND upload_id=?').get(actor.namespaceId, input.uploadId)) return this.upload(actor, input, name, bytes, assertCurrent);
    const row = await this.persist(actor, { courseId: input.courseId ?? null, uploadId: input.uploadId ?? null, visibility: input.visibility ?? 'students', fileName: name, bytes, format,
      mimeType: format === 'pdf' ? 'application/pdf' : DOCX_MIME, extension: format });
    return { attachment: this.dto(row), created: true };
  }

  async uploadLegacy(actor: ActorContext, raw: unknown, assertCurrent: () => void) {
    this.teacher(actor);
    assertCurrent();
    const input = legacySchema.parse(raw); const encoded = input.contentBase64.replace(/\s/g, '');
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return invalid('Base64 编码无效。');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length === 0 || bytes.length > 5 * 1024 * 1024) return invalid('附件大小超限（最大 5MB）。');
    await validateLegacyAttachmentBytes(bytes, input.mimeType);
    assertCurrent();
    if (input.courseId) this.course(actor.namespaceId, input.courseId);
    const extensions = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'text/plain': 'txt', 'text/markdown': 'md' };
    const legacyFormat: AttachmentFormat | null = input.mimeType === 'application/pdf' ? 'pdf' : input.mimeType === 'text/plain' ? 'txt' : input.mimeType === 'text/markdown' ? 'md' : null;
    const visibility = input.courseId && legacyFormat !== null ? 'students' : 'teacher_only';
    const row = await this.persist(actor, { courseId: input.courseId ?? null, uploadId: null, visibility, fileName: input.filename,
      bytes, format: legacyFormat, mimeType: input.mimeType, extension: extensions[input.mimeType] });
    return { id: row.id, courseId: row.course_id, filename: row.filename, mimeType: row.mime_type, sizeBytes: row.size_bytes, createdAt: row.created_at };
  }

  async update(actor: ActorContext, id: string, raw: unknown, assertCurrent: () => void): Promise<Attachment> {
    this.teacher(actor); assertCurrent();
    const input = attachmentUpdateSchema.parse(raw); const row = await this.documentRow(this.row(actor, id), assertCurrent);
    if (!row) return notFound();
    assertCurrent();
    this.getDb().prepare('UPDATE host_attachments SET filename=?,visibility=?,updated_at=? WHERE id=? AND namespace_id=? AND deleted_at IS NULL').run(
      input.fileName === undefined ? row.filename : fileName(input.fileName), input.visibility ?? row.visibility, this.clock.nowIso(), id, actor.namespaceId);
    return this.dto(this.row(actor, id));
  }

  async download(actor: ActorContext, id: string): Promise<{ bytes: Buffer; mimeType: string; fileName: string }> {
    if (actor.hostMeta?.['role'] !== 'teacher' && actor.hostMeta?.['role'] !== 'student') return notFound();
    const row = this.row(actor, id);
    if (actor.hostMeta?.['role'] === 'student') {
      if (row.visibility !== 'students' || row.course_id === null) return notFound();
      this.studentCourse(actor, row.course_id);
    }
    const bytes = await this.readBytesAsync(row);
    try {
      if (row.format === 'docx' || row.mime_type === DOCX_MIME) {
        if (await detectDocumentFormat(bytes) !== 'docx') return notFound();
      } else await validateLegacyAttachmentBytes(bytes, row.mime_type);
    } catch { return notFound(); }
    // Recheck authorization after asynchronous container inspection.
    const current = this.row(actor, id);
    if (current.storage_rel_path !== row.storage_rel_path || current.sha256 !== row.sha256 || current.size_bytes !== row.size_bytes) return notFound();
    if (actor.hostMeta?.['role'] === 'student') {
      if (current.visibility !== 'students' || current.course_id === null) return notFound();
      this.studentCourse(actor, current.course_id);
    }
    return { bytes, mimeType: row.format === 'docx' ? DOCX_MIME : row.format === 'pdf' ? 'application/pdf' : row.mime_type, fileName: fileName(current.filename) };
  }

  delete(actor: ActorContext, id: string): void {
    this.teacher(actor);
    if (!z.uuid().safeParse(id).success) return;
    const db = this.getDb();
    const unlinkRelPath = db.transaction((): string | null => {
      const raw = db.prepare('SELECT * FROM host_attachments WHERE id=? AND namespace_id=? AND deleted_at IS NULL').get(id, actor.namespaceId);
      if (!raw) return null;
      const row = rowSchema.parse(raw);
      const now = this.clock.nowIso();
      db.prepare('UPDATE host_attachments SET deleted_at=?,updated_at=? WHERE id=? AND namespace_id=?').run(now, now, id, actor.namespaceId);
      if (db.prepare('SELECT 1 FROM host_attachments WHERE storage_rel_path=? AND deleted_at IS NULL').get(row.storage_rel_path)) return null;
      return row.storage_rel_path;
    }).immediate();
    if (!unlinkRelPath) return;
    try { fs.rmSync(this.checkedPath(unlinkRelPath), { force: true }); }
    catch (error) { if (!(error instanceof HostAttachmentError) && errno(error) !== 'ENOENT') throw error; }
  }
}
