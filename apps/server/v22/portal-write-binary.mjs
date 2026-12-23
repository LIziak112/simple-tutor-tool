import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import zlib from 'node:zlib';
import { createDeterministicZipAsync } from '../../../packages/ownclass-l1/zip.mjs';
import { loadOrCreateInstanceSecret, sendAuthJsonError, sendMediaWithRange } from './auth-security.mjs';
import {
  isRealCourseEntity,
  loadSpaceEntities,
  readSpaceMeta,
  resolveIsoTimestamp,
  safeJsonParse,
  writeSpaceMeta,
} from './portal-readonly-util.mjs';
import { replay } from './replay.mjs';

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_BACKUP_BODY_BYTES = 257 * 1024 * 1024;

function putPublicPoolDedup(stores, key, bytes) {
  try {
    stores.put(null, key, bytes);
  } catch (e) {
    if (e?.code !== 'EEXIST' && !String(e?.message || '').includes('EEXIST')) throw e;
  }
}

function detectAttachmentFormat(filename, bytes) {
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('latin1') === '%PDF') return { format: 'pdf', mime: 'application/pdf' };
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    return { format: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  }
  const ext = extname(String(filename || '')).toLowerCase();
  if (ext === '.md') return { format: 'md', mime: 'text/markdown; charset=utf-8' };
  if (ext === '.txt') return { format: 'txt', mime: 'text/plain; charset=utf-8' };
  return null;
}

function detectImageExtAndMime(filename, bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString('latin1') === 'GIF87a' || bytes.subarray(0, 6).toString('latin1') === 'GIF89a')) {
    return { ext: 'gif', mime: 'image/gif' };
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  const ext = extname(String(filename || '')).toLowerCase().replace(/^\./, '');
  if (['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) {
    return { ext, mime: ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}` };
  }
  return null;
}

async function readBoundedBody(req, limitBytes) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > limitBytes) {
      throw Object.assign(new Error('PAYLOAD_TOO_LARGE'), { code: 'PAYLOAD_TOO_LARGE' });
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks, total);
}

function extractZipEntries(zipBuf) {
  const entries = new Map();
  let offset = 0;
  let totalOut = 0;
  while (offset + 4 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig === 0x02014b50 || sig === 0x06054b50) break;
    if (sig !== 0x04034b50 || offset + 30 > zipBuf.length) {
      throw new Error('INVALID_ZIP_HEADER');
    }
    const flags = zipBuf.readUInt16LE(offset + 6);
    if ((flags & 0x08) !== 0) throw new Error('UNSUPPORTED_DATA_DESCRIPTOR');
    const method = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const uncompSize = zipBuf.readUInt32LE(offset + 22);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuf.length) throw new Error('TRUNCATED_ZIP');
    const entryPath = zipBuf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    if (
      !entryPath ||
      entryPath.startsWith('/') ||
      entryPath.includes('\\') ||
      entryPath.includes('\0') ||
      entryPath.split('/').some((seg) => !seg || seg === '.' || seg === '..' || seg === 'backups_v22')
    ) {
      throw new Error('UNSAFE_ZIP_PATH');
    }
    const compSlice = zipBuf.subarray(dataStart, dataEnd);
    let rawBytes;
    if (method === 0) rawBytes = Buffer.from(compSlice);
    else if (method === 8) rawBytes = zlib.inflateRawSync(compSlice, { maxOutputLength: 256 * 1024 * 1024 });
    else throw new Error('UNSUPPORTED_ZIP_METHOD');
    if (rawBytes.length !== uncompSize) throw new Error('ZIP_SIZE_MISMATCH');
    totalOut += rawBytes.length;
    if (totalOut > 512 * 1024 * 1024) throw new Error('ZIP_BUDGET_EXCEEDED');
    entries.set(entryPath, rawBytes);
    offset = dataEnd;
  }
  return entries;
}

function collectDirFiles(baseDir, relPrefix) {
  const out = [];
  if (!existsSync(baseDir)) return out;
  const walk = (cur, prefix) => {
    for (const ent of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(cur, ent.name);
      const rel = `${prefix}/${ent.name}`;
      if (ent.isDirectory()) walk(full, rel);
      else if (ent.isFile()) out.push({ path: rel, bytes: readFileSync(full) });
    }
  };
  walk(baseDir, relPrefix);
  return out;
}

export function createBinaryWriteHandler({ dir, db, stores, projections, verify, restoreWithAuthority, resolveRequestActor, uuidMapper }) {
  const { toContractUuid, fromContractUuid } = uuidMapper;
  const backupSecret = loadOrCreateInstanceSecret(dir);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  async function buildBackupZipAndPersist(label = 'download') {
    const nowIso = new Date().toISOString();
    const backupId = `bkp_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const snapDir = join(dir, 'backups_v22', backupId);
    mkdirSync(snapDir, { recursive: true });
    const snapWsFile = join(snapDir, 'workspace.snapshot.bin');
    db.exec(`VACUUM INTO '${snapWsFile.replaceAll("'", "''")}'`);
    for (const pool of ['media_public', 'artifacts_principal']) {
      const srcPool = join(dir, pool);
      if (existsSync(srcPool)) cpSync(srcPool, join(snapDir, pool), { recursive: true });
    }
    const wsBytes = readFileSync(snapWsFile);
    const wsDigest = sha256Hex(wsBytes);
    const sig = createHmac('sha256', backupSecret).update(`${backupId}:${wsDigest}`).digest('hex');
    const manifest = { backupId, label, snapshotTime: nowIso, wsDigest, sig };
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
    writeFileSync(join(snapDir, 'manifest.json'), manifestBytes);
    const entries = [
      { path: 'manifest.json', bytes: manifestBytes },
      { path: 'workspace.snapshot.bin', bytes: wsBytes },
      ...collectDirFiles(join(snapDir, 'media_public'), 'media_public'),
      ...collectDirFiles(join(snapDir, 'artifacts_principal'), 'artifacts_principal'),
    ];
    const zipBytes = await createDeterministicZipAsync(entries, nowIso);
    writeFileSync(join(snapDir, `${backupId}.zip`), zipBytes);
    return { backupId, nowIso, zipBytes };
  }

  function handleBinaryGet(req, res) {
    const pathname = String(req.url || '/').split('?')[0];
    const attMatch = /^\/api\/(teacher|student)\/attachments\/([^/]+)\/file$/.exec(pathname);
    if (attMatch) {
      const actor = resolveRequestActor(req);
      if (!actor) {
        sendAuthJsonError(res, 401, 'UNAUTHORIZED', '请先登录');
        return true;
      }
      const side = attMatch[1];
      const rawId = fromContractUuid(decodeURIComponent(attMatch[2]));
      const row = get('SELECT * FROM media_public_assets WHERE space_id=? AND asset_id=?', actor.space, rawId);
      if (!row) {
        sendAuthJsonError(res, 404, 'ATTACHMENT_NOT_FOUND', '资料不存在');
        return true;
      }
      if (side === 'student' && actor.role === 'student' && row.visibility_slot !== 'public') {
        sendAuthJsonError(res, 404, 'ATTACHMENT_NOT_FOUND', '资料不存在');
        return true;
      }
      try {
        const bytes = stores.get(null, { actor: null, key: row.media_key });
        return sendMediaWithRange(req, res, bytes, {
          contentType: row.mime_type || 'application/octet-stream',
          filename: row.filename || 'attachment.bin',
          cacheControl: 'private, no-store',
        });
      } catch {
        sendAuthJsonError(res, 404, 'ATTACHMENT_NOT_FOUND', '资料文件不存在');
        return true;
      }
    }
    if (pathname === '/api/teacher/backup/download') {
      const actor = resolveRequestActor(req);
      if (!actor) {
        sendAuthJsonError(res, 401, 'UNAUTHORIZED', '请先登录');
        return true;
      }
      if (!get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id)) {
        sendAuthJsonError(res, 403, 'BACKUP_OPERATOR_REQUIRED', '仅管理员可下载整站备份');
        return true;
      }
      void buildBackupZipAndPersist('download').then(
        ({ backupId, zipBytes }) => {
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename="ownclass-${backupId}.zip"`,
            'Cache-Control': 'no-store',
          });
          res.end(zipBytes);
        },
        () => sendAuthJsonError(res, 500, 'BACKUP_RESTORE_FAILED', '生成备份归档失败'),
      );
      return true;
    }
    return false;
  }

  async function handleRawPost(req, res) {
    const pathname = String(req.url || '/').split('?')[0];
    const isMedia = pathname === '/portal/upload-media' || pathname === '/api/teacher/media';
    const isAttachment = pathname === '/portal/upload-attachment' || pathname === '/api/teacher/attachments';
    const isRestore = pathname === '/portal/restore-backup' || pathname === '/api/teacher/backup/restore';
    if (!isMedia && !isAttachment && !isRestore) return false;

    const actor = resolveRequestActor(req);
    if (!actor) {
      sendAuthJsonError(res, 401, 'UNAUTHORIZED', '请先登录');
      return true;
    }
    const contentType = req.headers['content-type'] || '';
    if (!String(contentType).toLowerCase().includes('multipart/form-data')) {
      sendAuthJsonError(res, 400, 'VALIDATION_ERROR', '请使用 multipart/form-data 上传');
      return true;
    }

    if (isMedia) {
      if (actor.role !== 'teacher' && actor.role !== 'personal') {
        sendAuthJsonError(res, 403, 'FORBIDDEN', '无权上传媒体');
        return true;
      }
      let rawBuf;
      try {
        rawBuf = await readBoundedBody(req, MAX_MEDIA_BYTES + 256 * 1024);
      } catch {
        sendAuthJsonError(res, 413, 'MEDIA_TOO_LARGE', '图片体积超过上限');
        return true;
      }
      const form = await new Response(rawBuf, { headers: { 'content-type': contentType } }).formData();
      const file = form.get('file');
      if (!file || typeof file === 'string') {
        sendAuthJsonError(res, 400, 'VALIDATION_ERROR', '缺少图片文件');
        return true;
      }
      const bytes = Buffer.from(await file.arrayBuffer());
      if (bytes.length === 0 || bytes.length > MAX_MEDIA_BYTES) {
        sendAuthJsonError(res, 413, 'MEDIA_TOO_LARGE', '图片体积不合法或超过上限');
        return true;
      }
      const detected = detectImageExtAndMime(file.name, bytes);
      if (!detected) {
        sendAuthJsonError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', '仅支持 png/jpg/jpeg/webp/gif 图片');
        return true;
      }
      const mediaKey = sha256Hex(bytes);
      const fname = `${mediaKey}.${detected.ext}`;
      putPublicPoolDedup(stores, mediaKey, bytes);
      const assetId = `${actor.space}:media:${fname}`;
      run(
        'INSERT OR REPLACE INTO media_public_assets(asset_id,space_id,media_key,filename,mime_type,size_bytes,sha256,visibility_slot,entity_id) VALUES(?,?,?,?,?,?,?,?,NULL)',
        assetId,
        actor.space,
        mediaKey,
        fname,
        detected.mime,
        bytes.length,
        mediaKey,
        'public',
      );
      res.end(JSON.stringify({ ok: true, data: { src: `blobs/media/${fname}`, bytes: bytes.length } }));
      return true;
    }

    if (isAttachment) {
      if (actor.role !== 'teacher' && actor.role !== 'personal') {
        sendAuthJsonError(res, 403, 'FORBIDDEN', '无权上传教学资料');
        return true;
      }
      let rawBuf;
      try {
        rawBuf = await readBoundedBody(req, MAX_ATTACHMENT_BYTES + 512 * 1024);
      } catch {
        sendAuthJsonError(res, 413, 'ATTACHMENT_TOO_LARGE', '资料文件超过 20 MB 上限');
        return true;
      }
      const form = await new Response(rawBuf, { headers: { 'content-type': contentType } }).formData();
      const file = form.get('file');
      if (!file || typeof file === 'string') {
        sendAuthJsonError(res, 400, 'VALIDATION_ERROR', '缺少资料文件');
        return true;
      }
      const bytes = Buffer.from(await file.arrayBuffer());
      if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) {
        sendAuthJsonError(res, 413, 'ATTACHMENT_TOO_LARGE', '资料文件超过 20 MB 上限');
        return true;
      }
      const cleanName = String(file.name || 'document.pdf').replace(/[/\\\0\x00-\x1f]+/g, '_').slice(0, 200) || 'document.pdf';
      const detected = detectAttachmentFormat(cleanName, bytes);
      if (!detected) {
        sendAuthJsonError(res, 415, 'ATTACHMENT_UNSUPPORTED_TYPE', '不支持该资料格式，请上传 PDF/DOCX/MD/TXT');
        return true;
      }
      const uploadId = typeof form.get('uploadId') === 'string' && form.get('uploadId').trim() ? form.get('uploadId').trim() : null;
      const courseId = typeof form.get('courseId') === 'string' && form.get('courseId').trim() ? form.get('courseId').trim() : null;
      const visibility = form.get('visibility') === 'teacher_only' ? 'teacher_only' : 'students';
      const visSlot = visibility === 'teacher_only' ? 'restricted' : 'public';
      const curMeta = readSpaceMeta(db, actor.space);
      const existingByUpload = uploadId ? curMeta?.attachmentUploads?.[uploadId] : null;
      const rawAssetId = existingByUpload ?? `att_${randomUUID()}`;
      const now = new Date().toISOString();
      if (!existingByUpload) {
        const mediaKey = sha256Hex(bytes);
        putPublicPoolDedup(stores, mediaKey, bytes);
        run(
          'INSERT OR REPLACE INTO media_public_assets(asset_id,space_id,media_key,filename,mime_type,size_bytes,sha256,visibility_slot,entity_id) VALUES(?,?,?,?,?,?,?,?,?)',
          rawAssetId,
          actor.space,
          mediaKey,
          cleanName,
          detected.mime,
          bytes.length,
          mediaKey,
          visSlot,
          courseId ? fromContractUuid(courseId) : null,
        );
        writeSpaceMeta(db, actor.space, (m) => ({
          ...m,
          attachmentUploads: uploadId ? { ...(m.attachmentUploads ?? {}), [uploadId]: rawAssetId } : (m.attachmentUploads ?? {}),
          attachmentsMeta: {
            ...(m.attachmentsMeta ?? {}),
            [rawAssetId]: { courseId, format: detected.format, createdAt: now, updatedAt: now },
          },
        }));
      }
      const row = get('SELECT * FROM media_public_assets WHERE space_id=? AND asset_id=?', actor.space, rawAssetId);
      const am = readSpaceMeta(db, actor.space)?.attachmentsMeta?.[rawAssetId] ?? { courseId, format: detected.format, createdAt: now, updatedAt: now };
      const crsRaw = am.courseId ? fromContractUuid(am.courseId) : null;
      const crs = crsRaw ? loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === crsRaw && isRealCourseEntity(e)) : null;
      res.writeHead(existingByUpload ? 200 : 201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          ok: true,
          data: {
            id: toContractUuid(rawAssetId),
            courseId: am.courseId ?? null,
            courseTitle: crs ? String(crs.title) : null,
            fileName: row.filename,
            format: am.format || detected.format,
            bytes: row.size_bytes,
            pageCount: null,
            visibility: row.visibility_slot === 'restricted' ? 'teacher_only' : 'students',
            createdAt: resolveIsoTimestamp(am.createdAt, now),
            updatedAt: resolveIsoTimestamp(am.updatedAt, now),
          },
        }),
      );
      return true;
    }

    // Backup restore
    if (!get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id)) {
      sendAuthJsonError(res, 403, 'BACKUP_OPERATOR_REQUIRED', '仅管理员可执行整站恢复');
      return true;
    }
    let rawBuf;
    try {
      rawBuf = await readBoundedBody(req, MAX_BACKUP_BODY_BYTES);
    } catch {
      sendAuthJsonError(res, 413, 'BACKUP_TOO_LARGE', '备份归档超过上传上限');
      return true;
    }
    const form = await new Response(rawBuf, { headers: { 'content-type': contentType } }).formData();
    const zipField = form.get('zip');
    const password = String(form.get('password') ?? '');
    const mem = get('SELECT credential FROM memberships WHERE id=? AND space=?', actor.id, actor.space);
    const pri = get('SELECT password FROM principals WHERE id=?', actor.id);
    const opHash = mem?.credential ?? pri?.password;
    if (!password || !opHash || !(await verify(password, opHash))) {
      sendAuthJsonError(res, 403, 'BACKUP_INVALID_PASSWORD', '当前管理员登录密码不正确');
      return true;
    }
    if (!zipField || typeof zipField === 'string') {
      sendAuthJsonError(res, 400, 'BACKUP_ZIP_INVALID', '缺少备份 ZIP 文件');
      return true;
    }
    const zipBytes = Buffer.from(await zipField.arrayBuffer());
    let entries;
    try {
      entries = extractZipEntries(zipBytes);
    } catch {
      sendAuthJsonError(res, 400, 'BACKUP_ZIP_INVALID', '备份 ZIP 损坏或含非法路径');
      return true;
    }
    const mfBytes = entries.get('manifest.json');
    const wsBytes = entries.get('workspace.snapshot.bin');
    if (!mfBytes || !wsBytes) {
      sendAuthJsonError(res, 400, 'BACKUP_ZIP_INVALID', '备份包缺少 manifest.json 或 workspace.snapshot.bin');
      return true;
    }
    const mf = safeJsonParse(mfBytes.toString('utf8'), null);
    const actualDigest = sha256Hex(wsBytes);
    const expectedSig = mf?.backupId ? createHmac('sha256', backupSecret).update(`${mf.backupId}:${actualDigest}`).digest('hex') : '';
    if (
      !mf?.backupId ||
      typeof mf.sig !== 'string' ||
      actualDigest !== mf.wsDigest ||
      mf.sig.length !== expectedSig.length ||
      !timingSafeEqual(Buffer.from(mf.sig), Buffer.from(expectedSig))
    ) {
      sendAuthJsonError(res, 400, 'BACKUP_ZIP_INVALID', '备份签名或摘要校验未通过（仅接受同实例密钥签名的备份）');
      return true;
    }

    const drillDir = join(dir, 'restore_staging_v22');
    rmSync(drillDir, { recursive: true, force: true });
    mkdirSync(drillDir, { recursive: true });
    writeFileSync(join(drillDir, 'workspace.db'), wsBytes);
    const authSnap = join(drillDir, 'authority.snapshot.bin');
    stores.authority.exec(`VACUUM INTO '${authSnap.replaceAll("'", "''")}'`);
    writeFileSync(join(drillDir, 'authority.db'), readFileSync(authSnap));
    rmSync(authSnap, { force: true });
    let poolFiles = 0;
    for (const [entryPath, entryBuf] of entries.entries()) {
      if (entryPath.startsWith('media_public/') || entryPath.startsWith('artifacts_principal/')) {
        const dst = join(drillDir, entryPath);
        mkdirSync(join(dst, '..'), { recursive: true });
        writeFileSync(dst, entryBuf);
        poolFiles += 1;
      }
    }
    try {
      restoreWithAuthority(drillDir, { allowLegacyReadOnly: stores.legacyReadOnly });
    } catch {
      sendAuthJsonError(res, 400, 'BACKUP_ZIP_INVALID', '备份数据库完整性或回放校验失败');
      return true;
    }

    // Apply verified drill workspace.db tables into live connection while preserving authority.db & secret.key
    const drillWsEsc = join(drillDir, 'workspace.db').replaceAll("'", "''");
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec(`ATTACH DATABASE '${drillWsEsc}' AS restore_src`);
    try {
      const liveTables = all("SELECT name FROM main.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name);
      const srcTables = new Set(all("SELECT name FROM restore_src.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name));
      const liveTriggers = all("SELECT name, sql FROM main.sqlite_master WHERE type='trigger' AND sql IS NOT NULL");
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const trg of liveTriggers) {
          db.exec(`DROP TRIGGER IF EXISTS main."${trg.name.replaceAll('"', '""')}"`);
        }
        for (const tbl of liveTables) {
          if (!srcTables.has(tbl)) continue;
          const qTbl = `"${tbl.replaceAll('"', '""')}"`;
          db.exec(`DELETE FROM main.${qTbl}`);
          db.exec(`INSERT INTO main.${qTbl} SELECT * FROM restore_src.${qTbl}`);
        }
        for (const trg of liveTriggers) {
          db.exec(trg.sql);
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    } finally {
      db.exec('DETACH DATABASE restore_src');
      db.exec('PRAGMA foreign_keys = ON');
    }
    for (const pool of ['media_public', 'artifacts_principal']) {
      const dstPool = join(dir, pool);
      rmSync(dstPool, { recursive: true, force: true });
      const srcPool = join(drillDir, pool);
      if (existsSync(srcPool)) cpSync(srcPool, dstPool, { recursive: true });
      else mkdirSync(dstPool, { recursive: true });
    }
    replay(stores);
    projections.drainFacets();

    res.end(
      JSON.stringify({
        ok: true,
        data: {
          dbFilename: 'workspace.db',
          snapshotTime: mf.snapshotTime ?? null,
          restoredFiles: 1 + poolFiles,
          sessionWarning: true,
        },
      }),
    );
    return true;
  }

  async function handleBinaryAuthedJsonPost(req, res, actor, body) {
    if (req.url === '/portal/backup/download') {
      if (!get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id)) {
        sendAuthJsonError(res, 403, 'BACKUP_OPERATOR_REQUIRED', '仅管理员可下载整站备份');
        return true;
      }
      const { backupId, zipBytes } = await buildBackupZipAndPersist(String(body?.label || 'manual'));
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="ownclass-${backupId}.zip"`,
        'Cache-Control': 'no-store',
      });
      res.end(zipBytes);
      return true;
    }

    if (req.url === '/portal/export-md' || req.url === '/portal/export-teaching-pack') {
      if (actor.role !== 'teacher' && actor.role !== 'personal') {
        sendAuthJsonError(res, 403, 'FORBIDDEN', '无权导出教学资源');
        return true;
      }
      const kind = body?.kind === 'unit' ? 'unit' : 'lecture';
      const rawId = kind === 'unit' ? String(body?.id ?? '') : fromContractUuid(body?.id);
      const ent = loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === rawId);
      if (!ent) {
        sendAuthJsonError(res, 404, 'NOT_FOUND', '资源不存在');
        return true;
      }
      const md = String(ent.restrictedSlot?.fullUnitMarkdown ?? ent.restrictedSlot?.fullMarkdown ?? ent.publicSlot?.stemMd ?? `# ${ent.title}`);
      const safeName = String(ent.title || rawId).replace(/[\s\\/:*?"<>|]+/g, '_').slice(0, 60) || 'export';
      if (req.url === '/portal/export-md') {
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${safeName}.md`)}`,
          'Cache-Control': 'no-store',
        });
        res.end(Buffer.from(md, 'utf8'));
        return true;
      }
      const zipBytes = await createDeterministicZipAsync([{ path: `${safeName}.md`, bytes: Buffer.from(md, 'utf8') }], new Date().toISOString());
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${safeName}.zip`)}`,
        'Cache-Control': 'no-store',
      });
      res.end(zipBytes);
      return true;
    }

    if (req.url === '/portal/export-csv') {
      if (actor.role !== 'teacher' && actor.role !== 'personal') {
        sendAuthJsonError(res, 403, 'FORBIDDEN', '无权导出成绩表');
        return true;
      }
      const rows = all('SELECT id, student, cohort_id, state FROM oc_runs WHERE space=? ORDER BY id', actor.space);
      const lines = ['runId,studentId,assignmentId,phase,slotCount,score'];
      for (const r of rows) {
        const st = safeJsonParse(r.state, { phase: 'NOT_STARTED', slots: [] });
        const earnedBp = st.phase === 'RELEASED' ? st.slots.reduce((s, x) => s + (Number.isInteger(x.bp) ? x.bp : 0), 0) : 0;
        const score = st.phase === 'RELEASED' && st.slots.length > 0 ? Math.round(earnedBp / (st.slots.length * 100)) : '';
        lines.push(`${r.id},${r.student},${r.cohort_id || ''},${st.phase},${st.slots.length},${score}`);
      }
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="tutor-export.csv"',
        'Cache-Control': 'no-store',
      });
      res.end(Buffer.from(`\uFEFF${lines.join('\n')}\n`, 'utf8'));
      return true;
    }
    return false;
  }

  function listSnapshots() {
    const bkpDir = join(dir, 'backups_v22');
    const snapshots = [];
    if (existsSync(bkpDir)) {
      for (const entry of readdirSync(bkpDir)) {
        const mfPath = join(bkpDir, entry, 'manifest.json');
        if (!existsSync(mfPath)) continue;
        const mf = safeJsonParse(readFileSync(mfPath, 'utf8'), null);
        if (!mf?.backupId) continue;
        const zipPath = join(bkpDir, entry, `${mf.backupId}.zip`);
        const wsPath = join(bkpDir, entry, 'workspace.snapshot.bin');
        const targetFile = existsSync(zipPath) ? zipPath : (existsSync(wsPath) ? wsPath : mfPath);
        const st = statSync(targetFile);
        snapshots.push({
          filename: `${mf.backupId}.zip`,
          createdAt: resolveIsoTimestamp(mf.snapshotTime, st.mtime.toISOString()),
          sizeBytes: st.size,
        });
      }
    }
    return snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  return { handleBinaryGet, handleRawPost, handleBinaryAuthedJsonPost, listSnapshots };
}
