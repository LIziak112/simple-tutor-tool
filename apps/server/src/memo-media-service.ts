import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { ActorContext, Clock } from '@learning-kernel/core';
import {
  MEMO_ANCHOR_NONE, MEMO_IMAGE_MAX_BYTES, MEMO_MEDIA_CONTENT_TYPE,
  MEMO_METADATA_MAX_BYTES, MEMO_STALE_UPLOAD, MEMO_VOICE_MAX_BYTES,
  MEMO_VOICE_MAX_SECONDS, memoCreateMediaSchema, memoMediaFormatSchema,
  memoSchema, normalizeMemoTags, type Memo, type MemoMediaFormat,
} from '@tutor/contract';
import { z } from 'zod';
import { publicStudentId } from './host-crypto-primitives.js';
import {
  canonicalMemoIso, hostMemoOwnerKeyHash, nextHostMemoOriginErasureSeq,
  readHostMemoMetadata, recordActiveHostMemoClientKey,
  recordHostMemoOwnerSequenceAtLeast, type HostMemoDurabilityStore,
} from './host-memo-store.js';

const imageFormats: ReadonlySet<MemoMediaFormat> = new Set(['png', 'jpg', 'webp', 'gif']);
const storedMediaSchema = z.object({
  kind: z.enum(['voice', 'image', 'ink']),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  format: memoMediaFormatSchema,
  bytes: z.number().int().positive(),
  durationSec: z.number().int().min(0).max(MEMO_VOICE_MAX_SECONDS).nullable(),
}).strict().refine(value => {
  if (value.kind === 'voice') return !imageFormats.has(value.format) && value.bytes <= MEMO_VOICE_MAX_BYTES;
  return imageFormats.has(value.format) && (value.kind !== 'ink' || value.format === 'png')
    && value.bytes <= MEMO_IMAGE_MAX_BYTES && value.durationSec === null;
});
type StoredMedia = z.infer<typeof storedMediaSchema>;
const memoRowSchema = z.object({
  memo_id: z.string().min(1), content: z.string(), tags_json: z.string(),
  created_at: z.string().min(1), memo_seq: z.number().int().positive(),
  recorded_at_utc: z.string().min(1),
}).strict();
type MemoRow = z.infer<typeof memoRowSchema>;
const selectMemo = 'SELECT memo_id, content, tags_json, created_at, memo_seq, recorded_at_utc FROM host_memos';
const blobFilename = /^[0-9a-f]{64}\.(?:png|jpg|webp|gif|webm|mp4|m4a|ogg|wav|mp3)$/;

export interface PruneHostMemoMediaScope {
  readonly namespaceId?: string;
  readonly candidateTagsJson?: readonly string[];
}

export class MemoMediaError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 500 = 400) {
    super(message);
  }
}
function notFound(): never { throw new MemoMediaError('MEMO_NOT_FOUND', '随笔媒体不存在。', 404); }
function unsupported(): never { throw new MemoMediaError('MEMO_UNSUPPORTED_TYPE', '不支持此媒体内容，请上传音频、图片或手写 PNG。', 415); }
function hash(bytes: Uint8Array): string { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function filename(media: StoredMedia): string { return `${media.sha256}.${media.format}`; }
function code(error: unknown): unknown { return typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined; }

function storedMedia(raw: string): StoredMedia | null {
  let decoded: unknown;
  try { decoded = JSON.parse(raw); } catch { throw new Error('Stored memo metadata is invalid.'); }
  if (Array.isArray(decoded)) return null;
  const envelope = z.object({ memoMedia: z.unknown().optional() }).parse(decoded);
  return envelope.memoMedia === undefined ? null : storedMediaSchema.parse(envelope.memoMedia);
}

/** Shared by student and teacher DTO mappers; never exposes storage paths/digests. */
export function readHostMemoPresentation(raw: string, content: string): Pick<Memo, 'kind' | 'text' | 'media'> {
  const media = storedMedia(raw);
  if (media === null) return { kind: 'text', text: content, media: null };
  return { kind: media.kind, text: content || null, media: { format: media.format, bytes: media.bytes, durationSec: media.durationSec } };
}

function formatMemo(row: MemoRow): Memo {
  const metadata = readHostMemoMetadata(row.tags_json, row.created_at);
  return memoSchema.parse({
    id: publicStudentId(row.memo_id), seq: row.memo_seq, parentMemoSeq: metadata.parentMemoSeq,
    context: metadata.context, deviceId: metadata.deviceId,
    ...readHostMemoPresentation(row.tags_json, row.content), anchor: metadata.anchor, sourceUnavailable: metadata.sourceUnavailable,
    tags: metadata.tags, source: metadata.source, device: metadata.device,
    createdAt: row.created_at, recordedAt: row.recorded_at_utc,
  });
}

/** Content signatures, not the untrusted multipart MIME or filename. No transcoding. */
function detectFormat(bytes: Buffer): MemoMediaFormat {
  const ascii = (start: number, end: number) => bytes.toString('latin1', start, end);
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    && bytes.readUInt32BE(8) === 13 && ascii(12, 16) === 'IHDR'
    && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0
    && ascii(bytes.length - 8, bytes.length - 4) === 'IEND') return 'png';
  if (bytes.length >= 12 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9) return 'jpg';
  if (bytes.length >= 14 && ['GIF87a', 'GIF89a'].includes(ascii(0, 6))
    && bytes.readUInt16LE(6) > 0 && bytes.readUInt16LE(8) > 0 && bytes[bytes.length - 1] === 0x3b) return 'gif';
  if (bytes.length >= 20 && ascii(0, 4) === 'RIFF' && bytes.readUInt32LE(4) + 8 === bytes.length) {
    if (ascii(8, 12) === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(ascii(12, 16))) return 'webp';
    if (bytes.length >= 44 && ascii(8, 12) === 'WAVE' && ascii(12, 16) === 'fmt ') return 'wav';
  }
  if (bytes.length >= 28 && ascii(0, 4) === 'OggS' && bytes[4] === 0) {
    const header = ascii(0, Math.min(bytes.length, 512));
    if (header.includes('OpusHead') || header.includes('\x01vorbis')) return 'ogg';
  }
  if (bytes.length >= 24 && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
    && ascii(0, Math.min(bytes.length, 4096)).includes('webm')) return 'webm';
  if (bytes.length >= 24 && ascii(4, 8) === 'ftyp') {
    const length = bytes.readUInt32BE(0);
    if (length >= 16 && length <= Math.min(bytes.length, 4096) && length % 4 === 0) {
      const brands = [ascii(8, 12)];
      for (let i = 16; i < length; i += 4) brands.push(ascii(i, i + 4));
      if (brands.some(brand => ['M4A ', 'M4B '].includes(brand))) return 'm4a';
      if (brands.some(brand => ['isom', 'iso2', 'iso5', 'iso6', 'mp41', 'mp42', 'M4V '].includes(brand))) return 'mp4';
    }
  }
  let mp3Offset = 0;
  if (bytes.length >= 10 && ascii(0, 3) === 'ID3') {
    const sizeBytes = bytes.subarray(6, 10);
    if ([...sizeBytes].some(value => value > 127)) return unsupported();
    mp3Offset = 10 + sizeBytes.reduce((size, value) => size * 128 + value, 0);
  }
  const first = bytes[mp3Offset], second = bytes[mp3Offset + 1], third = bytes[mp3Offset + 2];
  if (bytes.length >= mp3Offset + 4 && first === 0xff && second !== undefined && third !== undefined
    && (second & 0xe0) === 0xe0 && (second & 0x18) !== 0x08 && (second & 0x06) !== 0
    && (third & 0xf0) !== 0 && (third & 0xf0) !== 0xf0 && (third & 0x0c) !== 0x0c) return 'mp3';
  return unsupported();
}

function mediaRoot(blobDir: string, create: boolean): string | null {
  const root = path.resolve(blobDir, 'memos');
  let current = root;
  while (true) {
    try {
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Memo media directory must be a regular directory.');
    } catch (error) { if (code(error) !== 'ENOENT') throw error; }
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

function readBlob(blobDir: string, media: StoredMedia): Buffer {
  const root = mediaRoot(blobDir, false);
  if (root === null) return notFound();
  const target = path.join(root, filename(media));
  let fd: number;
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== media.bytes) return notFound();
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) { if (code(error) === 'ENOENT' || code(error) === 'ELOOP') return notFound(); throw error; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size !== media.bytes) return notFound();
    const bytes = fs.readFileSync(fd);
    if (bytes.length !== media.bytes || hash(bytes) !== media.sha256) return notFound();
    return bytes;
  } finally { fs.closeSync(fd); }
}

async function openBlobHandle(blobDir: string, media: StoredMedia): Promise<fs.promises.FileHandle> {
  const root = mediaRoot(blobDir, false);
  if (root === null) return notFound();
  const target = path.join(root, filename(media));
  let handle: fs.promises.FileHandle;
  try {
    const stat = await fs.promises.lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== media.bytes) return notFound();
    handle = await fs.promises.open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (code(error) === 'ENOENT' || code(error) === 'ELOOP') return notFound();
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== media.bytes) {
      await handle.close();
      return notFound();
    }
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

const tagsRowSchema = z.object({ tags_json: z.string() }).strict();

function isMediaStillReferenced(db: Database.Database, media: StoredMedia, namespaceId?: string): boolean {
  const targetName = filename(media);
  const pattern = `%${media.sha256}%`;
  if (namespaceId !== undefined) {
    const nsRows = z.array(tagsRowSchema).parse(
      db.prepare('SELECT tags_json FROM host_memos WHERE namespace_id = ? AND tags_json LIKE ?').all(namespaceId, pattern),
    );
    if (nsRows.some((row) => { const m = storedMedia(row.tags_json); return m !== null && filename(m) === targetName; })) {
      return true;
    }
    const otherRows = z.array(tagsRowSchema).parse(
      db.prepare('SELECT tags_json FROM host_memos WHERE namespace_id <> ? AND tags_json LIKE ?').all(namespaceId, pattern),
    );
    return otherRows.some((row) => { const m = storedMedia(row.tags_json); return m !== null && filename(m) === targetName; });
  }
  const allRows = z.array(tagsRowSchema).parse(
    db.prepare('SELECT tags_json FROM host_memos WHERE tags_json LIKE ?').all(pattern),
  );
  return allRows.some((row) => { const m = storedMedia(row.tags_json); return m !== null && filename(m) === targetName; });
}

/** Call after row deletion/erasure, startup reconciliation, and restored-tree activation. */
export function pruneHostMemoMedia(db: Database.Database, blobDir: string, scope?: PruneHostMemoMediaScope): number {
  if (scope?.candidateTagsJson !== undefined) {
    const candidates = new Map<string, StoredMedia>();
    for (const raw of scope.candidateTagsJson) {
      const media = storedMedia(raw);
      if (media !== null) candidates.set(filename(media), media);
    }
    if (candidates.size === 0) return 0;
    const root = mediaRoot(blobDir, false);
    if (root === null) return 0;
    let removed = 0;
    for (const [name, media] of candidates) {
      if (!blobFilename.test(name) || isMediaStillReferenced(db, media, scope.namespaceId)) continue;
      const target = path.join(root, name);
      try {
        const stat = fs.lstatSync(target);
        if (stat.isDirectory()) throw new Error('Memo blob unexpectedly resolves to a directory.');
        fs.unlinkSync(target);
        removed += 1;
      } catch (error) {
        if (code(error) !== 'ENOENT') throw error;
      }
    }
    return removed;
  }

  const root = mediaRoot(blobDir, false);
  if (root === null) return 0;
  const rows = z.array(tagsRowSchema).parse(
    db.prepare(`SELECT tags_json FROM host_memos WHERE tags_json LIKE '%"memoMedia"%'`).all(),
  );
  const referenced = new Set(rows.flatMap(row => {
    const media = storedMedia(row.tags_json);
    return media === null ? [] : [filename(media)];
  }));
  let removed = 0;
  for (const name of fs.readdirSync(root)) {
    if (!blobFilename.test(name) || referenced.has(name)) continue;
    const target = path.join(root, name);
    if (fs.lstatSync(target).isDirectory()) throw new Error('Memo blob unexpectedly resolves to a directory.');
    fs.unlinkSync(target); removed += 1;
  }
  return removed;
}

type MemoMediaServiceDeps = {
  readonly getDb: () => Database.Database;
  readonly blobDir: string;
  readonly clock: Clock;
  readonly memoDurability: HostMemoDurabilityStore;
  readonly latestErasureSeq: () => number;
  readonly ensureActorBinding: (actor: ActorContext) => void;
}
export interface MemoMediaRead { readonly bytes: Buffer; readonly contentType: string; readonly format: MemoMediaFormat }
export interface MemoMediaStreamRead { readonly handle: fs.promises.FileHandle; readonly size: number; readonly contentType: string; readonly format: MemoMediaFormat }

export class MemoMediaService {
  constructor(private readonly deps: MemoMediaServiceDeps) {}

  create(actor: ActorContext, raw: unknown, rawBytes: Uint8Array): { readonly created: boolean; readonly memo: Memo } {
    if (actor.hostMeta?.['role'] !== 'student') throw new MemoMediaError('UNAUTHORIZED', '需要学生登录。', 401);
    const parsed = memoCreateMediaSchema.strict().safeParse(raw);
    if (!parsed.success) throw new MemoMediaError('VALIDATION_ERROR', '媒体随笔参数无效。');
    const input = parsed.data;
    if (input.kind !== 'voice' && input.durationSec !== undefined) throw new MemoMediaError('VALIDATION_ERROR', '图片和手写不能包含录音时长。');
    const { anchor, context, tags, device, deviceId, recordedAt: deviceTime } = input;
    if (Buffer.byteLength(JSON.stringify({ anchor, context, tags, device, deviceId, recordedAt: deviceTime })) > MEMO_METADATA_MAX_BYTES) {
      throw new MemoMediaError('MEMO_METADATA_TOO_LARGE', '随笔来源元数据过大。', 413);
    }
    const bytes = Buffer.from(rawBytes);
    const limit = input.kind === 'voice' ? MEMO_VOICE_MAX_BYTES : MEMO_IMAGE_MAX_BYTES;
    if (bytes.length > limit) throw new MemoMediaError('MEMO_TOO_LARGE', '随笔媒体超过大小限制。', 413);
    const format = detectFormat(bytes);
    if ((input.kind === 'voice') === imageFormats.has(format) || (input.kind === 'ink' && format !== 'png')) unsupported();
    const media = storedMediaSchema.parse({ kind: input.kind, sha256: hash(bytes), format, bytes: bytes.length, durationSec: input.kind === 'voice' ? input.durationSec ?? null : null });
    const db = this.deps.getDb();
    this.deps.ensureActorBinding(actor);
    const ownerKeyHash = hostMemoOwnerKeyHash(actor.namespaceId, actor.principalId);
    const memoId = crypto.randomUUID();
    const originErasureSeq = nextHostMemoOriginErasureSeq(this.deps.latestErasureSeq());
    const hasCommitted = db.prepare('SELECT 1 FROM host_memos WHERE memo_id=? AND namespace_id=? AND owner_principal_id=?');
    const reservation = this.deps.memoDurability.reserveClientKey({
      clientId: input.clientId,
      ownerKeyHash,
      memoId,
      originErasureSeq,
      hasCommittedMemo: (id) => Boolean(hasCommitted.get(id, actor.namespaceId, actor.principalId)),
    });
    switch (reservation.kind) {
      case 'conflict': throw new MemoMediaError('MEMO_CLIENT_ID_CONFLICT', '该随笔客户端编号已被其他账号使用。', 409);
      case 'stale': throw new MemoMediaError(MEMO_STALE_UPLOAD, '该随笔已删除或永久擦除，不能从离线队列恢复。', 409);
      case 'existing': {
        const row = memoRowSchema.optional().parse(db.prepare(`${selectMemo} WHERE memo_id=? AND namespace_id=? AND owner_principal_id=?`).get(reservation.key.memo_id, actor.namespaceId, actor.principalId));
        if (!row) throw new MemoMediaError(MEMO_STALE_UPLOAD, '该随笔已删除或永久擦除，不能从离线队列恢复。', 409);
        return { created: false, memo: formatMemo(row) };
      }
      case 'reserved': break;
      default: { const _exhaustive: never = reservation; return _exhaustive; }
    }
    const createdAt = canonicalMemoIso(this.deps.clock.nowIso(), this.deps.clock.nowIso());
    const recordedAt = canonicalMemoIso(input.recordedAt, createdAt);
    const metadata = {
      clientId: input.clientId, seq: reservation.memoSeq, parentMemoSeq: null,
      context: input.context ?? null, deviceId: input.deviceId ?? null,
      anchor: input.anchor ?? MEMO_ANCHOR_NONE, tags: normalizeMemoTags(input.tags ?? []),
      source: 'self', device: input.device ?? 'desktop', recordedAt, memoMedia: media,
    };
    const row = memoRowSchema.parse({ memo_id: memoId, content: input.text ?? '', tags_json: JSON.stringify(metadata), created_at: createdAt, memo_seq: reservation.memoSeq, recorded_at_utc: recordedAt });
    try {
      const root = mediaRoot(this.deps.blobDir, true);
      if (root === null) throw new Error('Memo storage is unavailable.');
      const target = path.join(root, filename(media));
      try { fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600, flush: true }); }
      catch (error) { if (code(error) !== 'EEXIST') throw error; readBlob(this.deps.blobDir, media); }
      db.transaction(() => {
        db.prepare(`INSERT INTO host_memos (memo_id, namespace_id, owner_principal_id, run_id, node_id, content, tags_json, created_at, memo_seq, origin_erasure_seq, recorded_at_utc) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`).run(row.memo_id, actor.namespaceId, actor.principalId, row.content, row.tags_json, row.created_at, row.memo_seq, originErasureSeq, row.recorded_at_utc);
        recordHostMemoOwnerSequenceAtLeast(db, ownerKeyHash, row.memo_seq);
        recordActiveHostMemoClientKey(db, { clientId: input.clientId, ownerKeyHash, memoId, memoSeq: row.memo_seq, originErasureSeq });
      }).immediate();
      this.deps.memoDurability.confirmClientKey(input.clientId, memoId);
    } catch (error) {
      this.deps.memoDurability.releasePendingClientKey(input.clientId, memoId);
      pruneHostMemoMedia(db, this.deps.blobDir, { namespaceId: actor.namespaceId, candidateTagsJson: [row.tags_json] });
      throw error;
    }
    return { created: true, memo: formatMemo(row) };
  }

  readOwned(actor: ActorContext, memoId: string): MemoMediaRead {
    if (actor.hostMeta?.['role'] !== 'student') throw new MemoMediaError('UNAUTHORIZED', '需要学生登录。', 401);
    return this.readRow(this.deps.getDb().prepare(`${selectMemo} WHERE namespace_id=? AND owner_principal_id=? AND memo_id=?`).get(actor.namespaceId, actor.principalId, memoId));
  }

  async createAsync(actor: ActorContext, raw: unknown, rawBytes: Uint8Array): Promise<{ readonly created: boolean; readonly memo: Memo }> {
    if (actor.hostMeta?.['role'] !== 'student') throw new MemoMediaError('UNAUTHORIZED', '需要学生登录。', 401);
    const parsed = memoCreateMediaSchema.strict().safeParse(raw);
    if (!parsed.success) throw new MemoMediaError('VALIDATION_ERROR', '媒体随笔参数无效。');
    const input = parsed.data;
    if (input.kind !== 'voice' && input.durationSec !== undefined) throw new MemoMediaError('VALIDATION_ERROR', '图片和手写不能包含录音时长。');
    const { anchor, context, tags, device, deviceId, recordedAt: deviceTime } = input;
    if (Buffer.byteLength(JSON.stringify({ anchor, context, tags, device, deviceId, recordedAt: deviceTime })) > MEMO_METADATA_MAX_BYTES) {
      throw new MemoMediaError('MEMO_METADATA_TOO_LARGE', '随笔来源元数据过大。', 413);
    }
    const bytes = Buffer.from(rawBytes);
    const limit = input.kind === 'voice' ? MEMO_VOICE_MAX_BYTES : MEMO_IMAGE_MAX_BYTES;
    if (bytes.length > limit) throw new MemoMediaError('MEMO_TOO_LARGE', '随笔媒体超过大小限制。', 413);
    const format = detectFormat(bytes);
    if ((input.kind === 'voice') === imageFormats.has(format) || (input.kind === 'ink' && format !== 'png')) unsupported();
    const media = storedMediaSchema.parse({ kind: input.kind, sha256: hash(bytes), format, bytes: bytes.length, durationSec: input.kind === 'voice' ? input.durationSec ?? null : null });
    const db = this.deps.getDb();
    this.deps.ensureActorBinding(actor);
    const ownerKeyHash = hostMemoOwnerKeyHash(actor.namespaceId, actor.principalId);
    const memoId = crypto.randomUUID();
    const originErasureSeq = nextHostMemoOriginErasureSeq(this.deps.latestErasureSeq());
    const hasCommitted = db.prepare('SELECT 1 FROM host_memos WHERE memo_id=? AND namespace_id=? AND owner_principal_id=?');
    const reservation = this.deps.memoDurability.reserveClientKey({
      clientId: input.clientId, ownerKeyHash, memoId, originErasureSeq,
      hasCommittedMemo: (id) => Boolean(hasCommitted.get(id, actor.namespaceId, actor.principalId)),
    });
    switch (reservation.kind) {
      case 'conflict': throw new MemoMediaError('MEMO_CLIENT_ID_CONFLICT', '该随笔客户端编号已被其他账号使用。', 409);
      case 'stale': throw new MemoMediaError(MEMO_STALE_UPLOAD, '该随笔已删除或永久擦除，不能从离线队列恢复。', 409);
      case 'existing': {
        const row = memoRowSchema.optional().parse(db.prepare(`${selectMemo} WHERE memo_id=? AND namespace_id=? AND owner_principal_id=?`).get(reservation.key.memo_id, actor.namespaceId, actor.principalId));
        if (!row) throw new MemoMediaError(MEMO_STALE_UPLOAD, '该随笔已删除或永久擦除，不能从离线队列恢复。', 409);
        return { created: false, memo: formatMemo(row) };
      }
      case 'reserved': break;
      default: { const _exhaustive: never = reservation; return _exhaustive; }
    }
    const createdAt = canonicalMemoIso(this.deps.clock.nowIso(), this.deps.clock.nowIso());
    const recordedAt = canonicalMemoIso(input.recordedAt, createdAt);
    const metadata = {
      clientId: input.clientId, seq: reservation.memoSeq, parentMemoSeq: null,
      context: input.context ?? null, deviceId: input.deviceId ?? null,
      anchor: input.anchor ?? MEMO_ANCHOR_NONE, tags: normalizeMemoTags(input.tags ?? []),
      source: 'self', device: input.device ?? 'desktop', recordedAt, memoMedia: media,
    };
    const row = memoRowSchema.parse({ memo_id: memoId, content: input.text ?? '', tags_json: JSON.stringify(metadata), created_at: createdAt, memo_seq: reservation.memoSeq, recorded_at_utc: recordedAt });
    try {
      const root = mediaRoot(this.deps.blobDir, true);
      if (root === null) throw new Error('Memo storage is unavailable.');
      const target = path.join(root, filename(media));
      try {
        const fh = await fs.promises.open(target, 'wx', 0o600);
        try { await fh.writeFile(bytes); await fh.datasync(); } finally { await fh.close(); }
      } catch (error) {
        if (code(error) !== 'EEXIST') throw error;
        const fh = await openBlobHandle(this.deps.blobDir, media);
        await fh.close();
      }
      db.transaction(() => {
        db.prepare(`INSERT INTO host_memos (memo_id, namespace_id, owner_principal_id, run_id, node_id, content, tags_json, created_at, memo_seq, origin_erasure_seq, recorded_at_utc) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`).run(row.memo_id, actor.namespaceId, actor.principalId, row.content, row.tags_json, row.created_at, row.memo_seq, originErasureSeq, row.recorded_at_utc);
        recordHostMemoOwnerSequenceAtLeast(db, ownerKeyHash, row.memo_seq);
        recordActiveHostMemoClientKey(db, { clientId: input.clientId, ownerKeyHash, memoId, memoSeq: row.memo_seq, originErasureSeq });
      }).immediate();
      this.deps.memoDurability.confirmClientKey(input.clientId, memoId);
    } catch (error) {
      this.deps.memoDurability.releasePendingClientKey(input.clientId, memoId);
      pruneHostMemoMedia(db, this.deps.blobDir, { namespaceId: actor.namespaceId, candidateTagsJson: [row.tags_json] });
      throw error;
    }
    return { created: true, memo: formatMemo(row) };
  }

  private async openRowStream(raw: unknown): Promise<MemoMediaStreamRead> {
    if (!raw) return notFound();
    const row = memoRowSchema.parse(raw);
    const media = storedMedia(row.tags_json);
    if (!media) return notFound();
    const handle = await openBlobHandle(this.deps.blobDir, media);
    return { handle, size: media.bytes, contentType: MEMO_MEDIA_CONTENT_TYPE[media.format], format: media.format };
  }

  async readOwnedStream(actor: ActorContext, memoId: string): Promise<MemoMediaStreamRead> {
    if (actor.hostMeta?.['role'] !== 'student') throw new MemoMediaError('UNAUTHORIZED', '需要学生登录。', 401);
    return this.openRowStream(this.deps.getDb().prepare(`${selectMemo} WHERE namespace_id=? AND owner_principal_id=? AND memo_id=?`).get(actor.namespaceId, actor.principalId, memoId));
  }

  readShared(actor: ActorContext, studentId: string, memoId: string): MemoMediaRead {
    if (actor.hostMeta?.['role'] !== 'teacher') throw new MemoMediaError('UNAUTHORIZED', '需要教师登录。', 401);
    const db = this.deps.getDb();
    const candidates = z.array(z.object({ student_id: z.string() }).strict()).parse(db.prepare('SELECT student_id FROM host_students WHERE namespace_id=?').all(actor.namespaceId));
    const student = candidates.find(row => row.student_id === studentId || publicStudentId(row.student_id) === studentId);
    if (!student) return notFound();
    const shared = z.object({ memo_id: z.string() }).optional().parse(db.prepare('SELECT memo_id FROM host_memo_shares WHERE namespace_id=? AND owner_principal_id=? AND memo_id=? AND teacher_id=?').get(actor.namespaceId, student.student_id, memoId, actor.principalId));
    if (!shared) return notFound();
    return this.readRow(db.prepare(`${selectMemo} WHERE namespace_id=? AND owner_principal_id=? AND memo_id=?`).get(actor.namespaceId, student.student_id, memoId));
  }

  async readSharedStream(actor: ActorContext, studentId: string, memoId: string): Promise<MemoMediaStreamRead> {
    if (actor.hostMeta?.['role'] !== 'teacher') throw new MemoMediaError('UNAUTHORIZED', '需要教师登录。', 401);
    const db = this.deps.getDb();
    const candidates = z.array(z.object({ student_id: z.string() }).strict()).parse(db.prepare('SELECT student_id FROM host_students WHERE namespace_id=?').all(actor.namespaceId));
    const student = candidates.find(row => row.student_id === studentId || publicStudentId(row.student_id) === studentId);
    if (!student) return notFound();
    const shared = z.object({ memo_id: z.string() }).optional().parse(db.prepare('SELECT memo_id FROM host_memo_shares WHERE namespace_id=? AND owner_principal_id=? AND memo_id=? AND teacher_id=?').get(actor.namespaceId, student.student_id, memoId, actor.principalId));
    if (!shared) return notFound();
    return this.openRowStream(db.prepare(`${selectMemo} WHERE namespace_id=? AND owner_principal_id=? AND memo_id=?`).get(actor.namespaceId, student.student_id, memoId));
  }

  private readRow(raw: unknown): MemoMediaRead {
    const row = memoRowSchema.optional().parse(raw);
    if (!row) return notFound();
    const media = storedMedia(row.tags_json);
    if (!media) return notFound();
    return { bytes: readBlob(this.deps.blobDir, media), contentType: MEMO_MEDIA_CONTENT_TYPE[media.format], format: media.format };
  }
}
