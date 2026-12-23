import { createHash, randomUUID } from 'node:crypto';
import {
  DEFAULT_INK_PROFILE_CONFIG,
  inkProfileConfigSchema,
  MEMO_ANCHOR_NONE,
  MEMO_IMAGE_MAX_BYTES,
  MEMO_MEDIA_CONTENT_TYPE,
  MEMO_OUTBOX_ACCOUNT_HEADER,
  MEMO_VOICE_MAX_BYTES,
  normalizeMemoTags,
} from '@tutor/contract';
import { deprecateEntity, save } from '../../../packages/ownclass-l1/assets.mjs';
import { computeLegacyOwnerKeyHash } from '../../../packages/authority-store/v22/storage.mjs';
import {
  loadSpaceEntities,
  readSpaceMeta,
  resolveIsoTimestamp,
  safeJsonParse,
  sanitizePublicText,
  writeSpaceMeta,
} from './portal-readonly-util.mjs';

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

function sniffMemoMediaFormat(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.subarray(0, 4).toString('ascii') === 'GIF8') return 'gif';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WAVE') return 'wav';
  if (bytes.subarray(0, 4).toString('ascii') === 'OggS') return 'ogg';
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'webm';
  if (bytes.subarray(4, 8).toString('ascii') === 'ftyp') return 'm4a';
  if (bytes.subarray(0, 3).toString('ascii') === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'mp3';
  return null;
}

function parseMultipartSimple(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  const boundary = m?.[1] || m?.[2];
  if (!boundary) return null;
  const delim = Buffer.from(`--${boundary}`);
  const fields = {};
  const files = {};
  let pos = buf.indexOf(delim);
  if (pos < 0) return null;
  pos += delim.length;
  while (pos < buf.length) {
    if (buf[pos] === 0x2d && buf[pos + 1] === 0x2d) break;
    if (buf[pos] === 0x0d && buf[pos + 1] === 0x0a) pos += 2;
    else if (buf[pos] === 0x0a) pos += 1;
    const nextDelim = buf.indexOf(delim, pos);
    if (nextDelim < 0) break;
    let partEnd = nextDelim;
    if (buf[partEnd - 2] === 0x0d && buf[partEnd - 1] === 0x0a) partEnd -= 2;
    else if (buf[partEnd - 1] === 0x0a) partEnd -= 1;
    const part = buf.subarray(pos, partEnd);
    const sepIdx = part.indexOf(Buffer.from('\r\n\r\n'));
    const hdrEnd = sepIdx >= 0 ? sepIdx : part.indexOf(Buffer.from('\n\n'));
    if (hdrEnd >= 0) {
      const hdrText = part.subarray(0, hdrEnd).toString('utf8');
      const bodyStart = sepIdx >= 0 ? hdrEnd + 4 : hdrEnd + 2;
      const bodyBytes = part.subarray(bodyStart);
      const nameMatch = /name="([^"]+)"/i.exec(hdrText);
      const fnMatch = /filename="([^"]*)"/i.exec(hdrText);
      if (nameMatch) {
        if (fnMatch) files[nameMatch[1]] = { filename: fnMatch[1], bytes: Buffer.from(bodyBytes) };
        else fields[nameMatch[1]] = bodyBytes.toString('utf8');
      }
    }
    pos = nextDelim + delim.length;
  }
  return { fields, files };
}

export function createMemosAndOutboxHandler({ db, stores, uuidMapper }) {
  const { toContractUuid, fromContractUuid } = uuidMapper;
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  function personalSpaceOf(actor) {
    return String(actor.space).startsWith('personal_') ? actor.space : `personal_${actor.id}`;
  }

  function ensurePersonalSpaceRow(actor) {
    const pSpace = personalSpaceOf(actor);
    run(
      "INSERT OR IGNORE INTO spaces_v22(space_id, kind, owner_principal_id, title) VALUES(?,'personal',?,?)",
      pSpace,
      actor.id,
      `${actor.id} Personal Space`,
    );
    return pSpace;
  }

  function isMemoClientKeyTombstoned(actor, pSpace, clientId) {
    if (!clientId) return false;
    const meta = readSpaceMeta(db, pSpace);
    if (meta?.deletedMemoClientIds?.[clientId]) return true;
    const keyHash = computeLegacyOwnerKeyHash(pSpace, clientId);
    const wsTomb = get('SELECT 1 FROM tombstone_key_index WHERE key_hash=?', keyHash);
    if (wsTomb) return true;
    try {
      const legacyTombs = stores.store.listLegacyMemoTombstones();
      const ch = sha256Hex(Buffer.from(String(clientId), 'utf8'));
      if (legacyTombs.some((t) => t.client_memo_key === clientId || t.client_id_hash === ch)) return true;
    } catch {
      // Ignore read errors on fresh authority DBs without legacy memo table
    }
    return false;
  }

  function verifyMemoAccountHeader(actor, accountHeaderVal) {
    if (!accountHeaderVal) return true;
    const expectedUuid = toContractUuid(actor.id);
    const trimmed = String(accountHeaderVal).trim();
    return (
      trimmed === expectedUuid ||
      trimmed === actor.id ||
      trimmed.endsWith(`:${expectedUuid}`) ||
      trimmed.endsWith(`:${actor.id}`)
    );
  }

  function formatMemoEntity(e, fallbackSeq = 1) {
    const rest = e.restrictedSlot ?? {};
    const pub = e.publicSlot ?? {};
    const ts = resolveIsoTimestamp(rest.createdAt ?? pub.createdAt);
    const rawTags = Array.isArray(rest.tags ?? pub.tags) ? (rest.tags ?? pub.tags) : [];
    const kind = ['text', 'voice', 'image', 'ink'].includes(rest.kind) ? rest.kind : 'text';
    const source = rest.source === 'agent' ? 'agent' : 'self';
    const device = ['phone', 'tablet', 'desktop', 'agent', 'other'].includes(rest.device) ? rest.device : 'desktop';
    const anchor = rest.anchor && typeof rest.anchor === 'object' && typeof rest.anchor.kind === 'string' ? rest.anchor : MEMO_ANCHOR_NONE;
    const textVal = rest.content !== undefined ? rest.content : (pub.content ?? pub.stemMd ?? null);
    return {
      id: toContractUuid(e.id),
      seq: Number.isInteger(rest.seq) && rest.seq > 0 ? rest.seq : fallbackSeq,
      ...(rest.parentMemoSeq ? { parentMemoSeq: rest.parentMemoSeq } : {}),
      ...(rest.context ? { context: rest.context } : {}),
      ...(rest.deviceId ? { deviceId: rest.deviceId } : {}),
      kind,
      text: textVal === null || textVal === '' ? (kind === 'text' ? String(e.title || '') : null) : String(textVal),
      media: rest.media ?? null,
      anchor,
      tags: normalizeMemoTags(rawTags.map(String)),
      source,
      device,
      createdAt: ts,
      recordedAt: resolveIsoTimestamp(rest.recordedAt ?? ts, ts),
    };
  }

  function listMemos(actor, query = {}) {
    const pSpace = personalSpaceOf(actor);
    const entities = loadSpaceEntities(db, pSpace);
    let memos = entities
      .filter((e) => e.type === 'memo')
      .map((e, idx) => formatMemoEntity(e, idx + 1))
      .sort((a, b) => (b.seq || 0) - (a.seq || 0) || b.createdAt.localeCompare(a.createdAt));

    if (query?.kind) memos = memos.filter((m) => m.kind === query.kind);
    if (query?.tag) memos = memos.filter((m) => m.tags.includes(String(query.tag).trim()));
    if (query?.attemptId) memos = memos.filter((m) => m.anchor?.kind === 'question' && m.anchor.attemptId === query.attemptId);
    if (query?.lectureId) memos = memos.filter((m) => m.anchor?.kind === 'lecture' && m.anchor.lectureId === query.lectureId);
    if (query?.since) memos = memos.filter((m) => m.recordedAt >= query.since);
    const limit = Math.min(100, Math.max(1, Number(query?.limit) || 50));
    return { memos: memos.slice(0, limit), nextCursor: null };
  }

  function createTextMemo(actor, input, accountHeaderVal) {
    if (!verifyMemoAccountHeader(actor, accountHeaderVal)) {
      return { ok: false, status: 409, error: 'MEMO_OUTBOX_ACCOUNT_CHANGED', message: '随笔所属账号已切换，请重新确认' };
    }
    const pSpace = ensurePersonalSpaceRow(actor);
    const clientId = String(input?.clientId || randomUUID());
    if (isMemoClientKeyTombstoned(actor, pSpace, clientId)) {
      return { ok: false, status: 409, error: 'MEMO_STALE_UPLOAD', message: '该随笔已被删除，忽略过期补传' };
    }
    const existing = loadSpaceEntities(db, pSpace).find((e) => e.type === 'memo' && e.restrictedSlot?.clientId === clientId);
    if (existing) {
      return { ok: true, data: formatMemoEntity(existing) };
    }
    const text = String(input?.text || '').trim();
    if (!text) return { ok: false, status: 400, error: 'VALIDATION_ERROR', message: '随笔内容不能为空' };
    const allMemos = loadSpaceEntities(db, pSpace, { includeDeprecated: true }).filter((e) => e.type === 'memo');
    const nextSeq = allMemos.reduce((mx, e) => Math.max(mx, Number(e.restrictedSlot?.seq) || 0), 0) + 1;
    const memoRawId = randomUUID();
    const nowIso = new Date().toISOString();
    const recordedAt = input?.recordedAt ? resolveIsoTimestamp(input.recordedAt, nowIso) : nowIso;
    const tags = normalizeMemoTags(Array.isArray(input?.tags) ? input.tags : []);
    const anchor = input?.anchor && typeof input.anchor === 'object' ? input.anchor : MEMO_ANCHOR_NONE;

    save(db, pSpace, memoRawId, {
      type: 'memo',
      title: sanitizePublicText(text.slice(0, 60), '随笔'),
      stemMd: sanitizePublicText(text, '随笔'),
      seq: nextSeq,
      clientId,
      kind: 'text',
      content: text,
      media: null,
      anchor,
      tags,
      source: 'self',
      device: input?.device || 'desktop',
      ...(input?.deviceId ? { deviceId: input.deviceId } : {}),
      ...(input?.context ? { context: input.context } : {}),
      createdAt: nowIso,
      recordedAt,
    });
    const saved = loadSpaceEntities(db, pSpace).find((e) => e.id === memoRawId);
    return { ok: true, data: formatMemoEntity(saved, nextSeq) };
  }

  function deleteMemo(actor, memoUuidOrId) {
    const pSpace = ensurePersonalSpaceRow(actor);
    const rawId = fromContractUuid(memoUuidOrId);
    const hit = loadSpaceEntities(db, pSpace).find((e) => e.type === 'memo' && (e.id === rawId || toContractUuid(e.id) === memoUuidOrId));
    if (!hit) return { ok: false, status: 404, error: 'MEMO_NOT_FOUND', message: '随笔不存在' };
    const clientId = hit.restrictedSlot?.clientId;
    deprecateEntity(db, pSpace, hit.id);
    if (hit.restrictedSlot?.mediaKey) {
      run('DELETE FROM private_files WHERE key=? AND id=?', hit.restrictedSlot.mediaKey, actor.id);
      stores.store.unlink(actor.id, hit.restrictedSlot.mediaKey);
    }
    writeSpaceMeta(db, pSpace, (meta) => {
      const nextShares = { ...(meta.memoShares ?? {}) };
      delete nextShares[hit.id];
      return {
        ...meta,
        memoShares: nextShares,
        deletedMemoClientIds: clientId ? { ...(meta.deletedMemoClientIds ?? {}), [clientId]: true } : (meta.deletedMemoClientIds ?? {}),
      };
    });
    if (clientId) {
      const keyHash = computeLegacyOwnerKeyHash(pSpace, clientId);
      run('INSERT OR REPLACE INTO tombstone_key_index(ns, key_hash, principal_id) VALUES(?,?,?)', pSpace, keyHash, actor.id);
    }
    deprecateEntity(db, actor.space, `shared_memo_${hit.id}`);
    return { ok: true, data: { id: toContractUuid(hit.id) } };
  }

  function findClassTeacherId(actor) {
    if (actor.role === 'personal') return null;
    const row = get("SELECT id FROM memberships WHERE space=? AND role='teacher' ORDER BY id LIMIT 1", actor.space);
    return row ? toContractUuid(row.id) : null;
  }

  function getMemoShareState(actor, memoId) {
    const pSpace = personalSpaceOf(actor);
    const rawId = fromContractUuid(memoId);
    const hit = loadSpaceEntities(db, pSpace).find((e) => e.type === 'memo' && (e.id === rawId || toContractUuid(e.id) === memoId));
    if (!hit) return { ok: false, status: 404, error: 'MEMO_NOT_FOUND', message: '随笔不存在' };
    const meta = readSpaceMeta(db, pSpace);
    const sharedTeacher = meta?.memoShares?.[hit.id] ?? null;
    return {
      ok: true,
      data: {
        teacherId: sharedTeacher,
        availableTeacherId: findClassTeacherId(actor),
      },
    };
  }

  function setMemoShareState(actor, memoId, teacherUuid) {
    const pSpace = ensurePersonalSpaceRow(actor);
    const rawId = fromContractUuid(memoId);
    const hit = loadSpaceEntities(db, pSpace).find((e) => e.type === 'memo' && (e.id === rawId || toContractUuid(e.id) === memoId));
    if (!hit) return { ok: false, status: 404, error: 'MEMO_NOT_FOUND', message: '随笔不存在' };
    const availTeacher = findClassTeacherId(actor);
    const effectiveTeacher = teacherUuid || availTeacher;
    if (!effectiveTeacher) return { ok: false, status: 400, error: 'NO_TEACHER', message: '当前空间无可分享教师' };

    writeSpaceMeta(db, pSpace, (meta) => ({
      ...meta,
      memoShares: { ...(meta.memoShares ?? {}), [hit.id]: effectiveTeacher },
    }));
    const formatted = formatMemoEntity(hit);
    save(db, actor.space, `shared_memo_${hit.id}`, {
      type: 'memo',
      title: sanitizePublicText(formatted.text || '分享随笔', '分享随笔'),
      stemMd: sanitizePublicText(formatted.text || '分享随笔', '分享随笔'),
      studentId: actor.id,
      originMemoId: hit.id,
      seq: formatted.seq,
      kind: formatted.kind,
      content: formatted.text,
      media: formatted.media,
      mediaKey: hit.restrictedSlot?.mediaKey ?? null,
      tags: formatted.tags,
      createdAt: formatted.recordedAt,
      sourceLabel: formatted.anchor?.kind !== 'none' ? (formatted.anchor?.label ?? null) : null,
    });
    return {
      ok: true,
      data: {
        teacherId: effectiveTeacher,
        availableTeacherId: availTeacher,
      },
    };
  }

  function revokeMemoShareState(actor, memoId) {
    const pSpace = ensurePersonalSpaceRow(actor);
    const rawId = fromContractUuid(memoId);
    const hit = loadSpaceEntities(db, pSpace).find((e) => e.type === 'memo' && (e.id === rawId || toContractUuid(e.id) === memoId));
    if (!hit) return { ok: false, status: 404, error: 'MEMO_NOT_FOUND', message: '随笔不存在' };
    writeSpaceMeta(db, pSpace, (meta) => {
      const next = { ...(meta.memoShares ?? {}) };
      delete next[hit.id];
      return { ...meta, memoShares: next };
    });
    deprecateEntity(db, actor.space, `shared_memo_${hit.id}`);
    return { ok: true, data: { id: toContractUuid(hit.id) } };
  }

  function listSharedMemosForTeacher(actor, studentIdUuid) {
    const targetStuRaw = studentIdUuid ? fromContractUuid(studentIdUuid) : null;
    const shared = loadSpaceEntities(db, actor.space)
      .filter((e) => e.type === 'memo' && String(e.id).startsWith('shared_memo_'))
      .filter((e) => !targetStuRaw || !e.restrictedSlot?.studentId || e.restrictedSlot.studentId === targetStuRaw)
      .map((e, idx) => ({
        id: toContractUuid(e.restrictedSlot?.originMemoId || e.id),
        seq: Number.isInteger(e.restrictedSlot?.seq) ? e.restrictedSlot.seq : idx + 1,
        kind: ['text', 'voice', 'image', 'ink'].includes(e.restrictedSlot?.kind) ? e.restrictedSlot.kind : 'text',
        text: e.restrictedSlot?.content ?? null,
        media: e.restrictedSlot?.media ?? null,
        tags: normalizeMemoTags(Array.isArray(e.restrictedSlot?.tags) ? e.restrictedSlot.tags : []),
        recordedAt: resolveIsoTimestamp(e.restrictedSlot?.createdAt),
        sourceLabel: e.restrictedSlot?.sourceLabel ?? null,
      }));
    return { memos: shared, nextCursor: null };
  }

  function listMemoTags(actor) {
    const { memos } = listMemos(actor, { limit: 100 });
    const seen = new Set();
    for (const m of memos) {
      for (const t of m.tags) seen.add(t);
    }
    return { tags: [...seen].slice(0, 30) };
  }

  function readInkProfiles(actor) {
    const row = get('SELECT ink_profiles_json FROM principal_prefs_v22 WHERE principal_id=?', actor.id);
    const rawList = safeJsonParse(row?.ink_profiles_json, []);
    if (!Array.isArray(rawList)) return [];
    return rawList.map((p) => ({
      id: toContractUuid(String(p.id || randomUUID())),
      name: String(p.name || '默认手感').slice(0, 40),
      config: inkProfileConfigSchema.parse(p.config ?? DEFAULT_INK_PROFILE_CONFIG),
      revision: Number.isInteger(p.revision) && p.revision > 0 ? p.revision : 1,
      updatedAt: resolveIsoTimestamp(p.updatedAt),
    }));
  }

  function writeInkProfiles(actor, profiles) {
    const prev = get('SELECT * FROM principal_prefs_v22 WHERE principal_id=?', actor.id);
    const now = new Date().toISOString();
    run(
      `INSERT INTO principal_prefs_v22(principal_id, ink_profiles_json, registered_devices_json, ai_prompts_json, updated_at)
       VALUES(?,?,?,?,?)
       ON CONFLICT(principal_id) DO UPDATE SET ink_profiles_json=excluded.ink_profiles_json, updated_at=excluded.updated_at`,
      actor.id,
      JSON.stringify(profiles),
      prev?.registered_devices_json ?? '[]',
      prev?.ai_prompts_json ?? '{}',
      now,
    );
  }

  function saveInkProfile(actor, body, existingId) {
    const profiles = readInkProfiles(actor);
    const now = new Date().toISOString();
    const parsedConfig = inkProfileConfigSchema.parse(body?.config ?? DEFAULT_INK_PROFILE_CONFIG);
    const cleanName = String(body?.name || '自定义笔感').trim().slice(0, 40);
    if (existingId) {
      const targetUuid = toContractUuid(existingId);
      const idx = profiles.findIndex((p) => p.id === targetUuid || p.id === existingId);
      if (idx < 0) return { ok: false, status: 404, error: 'NOT_FOUND', message: '笔感预设不存在' };
      const updated = {
        ...profiles[idx],
        name: cleanName,
        config: parsedConfig,
        revision: profiles[idx].revision + 1,
        updatedAt: now,
      };
      profiles[idx] = updated;
      writeInkProfiles(actor, profiles);
      return { ok: true, data: updated };
    }
    const created = {
      id: randomUUID(),
      name: cleanName,
      config: parsedConfig,
      revision: 1,
      updatedAt: now,
    };
    profiles.push(created);
    writeInkProfiles(actor, profiles);
    return { ok: true, data: created };
  }

  function deleteInkProfile(actor, id) {
    const profiles = readInkProfiles(actor);
    const targetUuid = toContractUuid(id);
    const next = profiles.filter((p) => p.id !== targetUuid && p.id !== id);
    writeInkProfiles(actor, next);
    return { ok: true, data: { id } };
  }

  function handleMemosMutateOp(actor, op, params = {}) {
    switch (op) {
      case 'student.createTextMemo':
        return createTextMemo(actor, params.input ?? params, params.account);
      case 'student.deleteMemo':
        return deleteMemo(actor, params.id);
      case 'student.shareMemo':
        return setMemoShareState(actor, params.id, params.teacherId);
      case 'student.revokeMemoShare':
        return revokeMemoShareState(actor, params.id);
      case 'common.saveInkProfile':
        return saveInkProfile(actor, params.body, params.id);
      case 'common.deleteInkProfile':
        return deleteInkProfile(actor, params.id);
      default:
        return null;
    }
  }

  async function handleMemoMediaUpload(req, res, actor) {
    const chunks = [];
    let total = 0;
    for await (const b of req) {
      total += b.length;
      if (total > MEMO_VOICE_MAX_BYTES + 256 * 1024) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'MEMO_TOO_LARGE', message: '随笔媒体超出大小上限' }));
        return true;
      }
      chunks.push(b);
    }
    const accountHeaderVal = req.headers[MEMO_OUTBOX_ACCOUNT_HEADER];
    if (!verifyMemoAccountHeader(actor, accountHeaderVal)) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'MEMO_OUTBOX_ACCOUNT_CHANGED', message: '随笔所属账号已切换' }));
      return true;
    }
    const parsed = parseMultipartSimple(Buffer.concat(chunks), req.headers['content-type']);
    const filePart = parsed?.files?.file;
    if (!parsed || !filePart || filePart.bytes.length === 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'VALIDATION_ERROR', message: '缺少随笔媒体文件' }));
      return true;
    }
    const format = sniffMemoMediaFormat(filePart.bytes);
    if (!format) {
      res.writeHead(415, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'MEMO_UNSUPPORTED_TYPE', message: '不支持的随笔媒体格式' }));
      return true;
    }
    const kind = ['voice', 'image', 'ink'].includes(parsed.fields.kind) ? parsed.fields.kind : (['png', 'jpg', 'webp', 'gif'].includes(format) ? 'image' : 'voice');
    const maxBytes = kind === 'voice' ? MEMO_VOICE_MAX_BYTES : MEMO_IMAGE_MAX_BYTES;
    if (filePart.bytes.length > maxBytes) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'MEMO_TOO_LARGE', message: '随笔媒体体积超限' }));
      return true;
    }

    const pSpace = ensurePersonalSpaceRow(actor);
    const clientId = String(parsed.fields.clientId || randomUUID());
    if (isMemoClientKeyTombstoned(actor, pSpace, clientId)) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'MEMO_STALE_UPLOAD', message: '该随笔已被删除' }));
      return true;
    }
    const existing = loadSpaceEntities(db, pSpace).find((e) => e.type === 'memo' && e.restrictedSlot?.clientId === clientId);
    if (existing) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: formatMemoEntity(existing) }));
      return true;
    }

    const mediaKey = sha256Hex(filePart.bytes);
    try {
      stores.put(actor.id, mediaKey, filePart.bytes);
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
    }
    run('INSERT OR IGNORE INTO private_files(key, id, space, content) VALUES(?,?,?,NULL)', mediaKey, actor.id, pSpace);

    const allMemos = loadSpaceEntities(db, pSpace, { includeDeprecated: true }).filter((e) => e.type === 'memo');
    const nextSeq = allMemos.reduce((mx, e) => Math.max(mx, Number(e.restrictedSlot?.seq) || 0), 0) + 1;
    const memoRawId = randomUUID();
    const nowIso = new Date().toISOString();
    const textVal = parsed.fields.text ? String(parsed.fields.text).trim() : null;
    const tags = normalizeMemoTags(safeJsonParse(parsed.fields.tags, []) ?? []);
    const anchor = safeJsonParse(parsed.fields.anchor, MEMO_ANCHOR_NONE) ?? MEMO_ANCHOR_NONE;
    const durationSec = parsed.fields.durationSec !== undefined ? Math.max(0, Number(parsed.fields.durationSec) || 0) : null;
    const media = {
      format,
      bytes: filePart.bytes.length,
      durationSec: kind === 'voice' ? durationSec : null,
    };

    save(db, pSpace, memoRawId, {
      type: 'memo',
      title: sanitizePublicText(textVal || `${kind} 随笔`, '媒体随笔'),
      stemMd: sanitizePublicText(textVal || `${kind} 随笔`, '媒体随笔'),
      seq: nextSeq,
      clientId,
      kind,
      content: textVal,
      media,
      mediaKey,
      anchor,
      tags,
      source: 'self',
      device: parsed.fields.device || 'desktop',
      ...(parsed.fields.deviceId ? { deviceId: parsed.fields.deviceId } : {}),
      ...(parsed.fields.context ? { context: safeJsonParse(parsed.fields.context, null) } : {}),
      createdAt: nowIso,
      recordedAt: parsed.fields.recordedAt ? resolveIsoTimestamp(parsed.fields.recordedAt, nowIso) : nowIso,
    });
    const saved = loadSpaceEntities(db, pSpace).find((e) => e.id === memoRawId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: formatMemoEntity(saved, nextSeq) }));
    return true;
  }

  async function handleRestRoute(req, res, actor) {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    const sendOk = (data) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, data }));
    };
    const sendErr = (status, error, message) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error, message }));
    };
    const readJson = async () => {
      const chunks = [];
      for await (const b of req) chunks.push(b);
      return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    };

    if (req.method === 'POST' && (pathname === '/api/student/memos/media' || pathname === '/portal/upload-memo-media')) {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      return handleMemoMediaUpload(req, res, actor);
    }

    const mediaGetMatch = /^(?:\/api\/student\/memos\/([^/]+)|\/api\/teacher\/students\/[^/]+\/memos\/([^/]+))\/media$/.exec(pathname);
    if ((req.method === 'GET' || req.method === 'HEAD') && mediaGetMatch) {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      const memoId = decodeURIComponent(mediaGetMatch[1] || mediaGetMatch[2]);
      const rawId = fromContractUuid(memoId);
      let ownerId = actor.id;
      let hit = loadSpaceEntities(db, personalSpaceOf(actor)).find((e) => e.type === 'memo' && (e.id === rawId || toContractUuid(e.id) === memoId));
      if (!hit && ['teacher', 'personal'].includes(actor.role)) {
        const shared = loadSpaceEntities(db, actor.space).find(
          (e) => e.type === 'memo' && String(e.id).startsWith('shared_memo_') && (e.restrictedSlot?.originMemoId === rawId || toContractUuid(e.restrictedSlot?.originMemoId || e.id) === memoId),
        );
        if (shared) {
          hit = shared;
          ownerId = shared.restrictedSlot?.studentId || actor.id;
        }
      }
      if (!hit || !hit.restrictedSlot?.mediaKey || !hit.restrictedSlot?.media) {
        sendErr(404, 'MEMO_NOT_FOUND', '随笔媒体不存在');
        return true;
      }
      const bytes = stores.get(ownerId, { actor: ownerId, key: hit.restrictedSlot.mediaKey });
      const mime = MEMO_MEDIA_CONTENT_TYPE[hit.restrictedSlot.media.format] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': String(bytes.length), 'Cache-Control': 'private, max-age=300' });
      res.end(req.method === 'HEAD' ? undefined : bytes);
      return true;
    }

    if (pathname === '/api/student/memos') {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      if (req.method === 'GET') {
        sendOk(listMemos(actor, Object.fromEntries(parsedUrl.searchParams.entries())));
        return true;
      }
      if (req.method === 'POST') {
        const body = await readJson();
        const out = createTextMemo(actor, body, req.headers[MEMO_OUTBOX_ACCOUNT_HEADER]);
        if (!out.ok) { sendErr(out.status, out.error, out.message); return true; }
        sendOk(out.data);
        return true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/student/memos/tags') {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      sendOk(listMemoTags(actor));
      return true;
    }

    const memoSubMatch = /^\/api\/student\/memos\/([^/]+)(?:\/(share|source-target|source-question))?$/.exec(pathname);
    if (memoSubMatch) {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      const memoId = decodeURIComponent(memoSubMatch[1]);
      const sub = memoSubMatch[2];
      if (!sub && req.method === 'DELETE') {
        const out = deleteMemo(actor, memoId);
        if (!out.ok) { sendErr(out.status, out.error, out.message); return true; }
        sendOk(out.data);
        return true;
      }
      if (sub === 'source-target' && req.method === 'GET') {
        sendOk({ kind: 'unavailable' });
        return true;
      }
      if (sub === 'source-question' && req.method === 'GET') {
        sendOk({ kind: 'unavailable' });
        return true;
      }
      if (sub === 'share') {
        if (req.method === 'GET') {
          const out = getMemoShareState(actor, memoId);
          if (!out.ok) { sendErr(out.status, out.error, out.message); return true; }
          sendOk(out.data);
          return true;
        }
        if (req.method === 'PUT') {
          const body = await readJson();
          const out = setMemoShareState(actor, memoId, body?.teacherId);
          if (!out.ok) { sendErr(out.status, out.error, out.message); return true; }
          sendOk(out.data);
          return true;
        }
        if (req.method === 'DELETE') {
          const out = revokeMemoShareState(actor, memoId);
          if (!out.ok) { sendErr(out.status, out.error, out.message); return true; }
          sendOk(out.data);
          return true;
        }
      }
    }

    const teacherMemoMatch = /^\/api\/teacher\/students\/([^/]+)\/memos$/.exec(pathname);
    if (req.method === 'GET' && teacherMemoMatch) {
      if (!actor || !['teacher', 'personal'].includes(actor.role)) { sendErr(401, 'UNAUTHORIZED', '请先登录教师账号'); return true; }
      sendOk(listSharedMemosForTeacher(actor, decodeURIComponent(teacherMemoMatch[1])));
      return true;
    }

    const inkProfMatch = /^\/api\/(student|teacher|personal)\/ink-profiles(?:\/([^/]+))?$/.exec(pathname);
    if (inkProfMatch) {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      const profId = inkProfMatch[2] ? decodeURIComponent(inkProfMatch[2]) : undefined;
      if (req.method === 'GET' && !profId) {
        sendOk({ profiles: readInkProfiles(actor) });
        return true;
      }
      if ((req.method === 'POST' && !profId) || (req.method === 'PUT' && profId)) {
        const body = await readJson();
        const out = saveInkProfile(actor, body, profId);
        if (!out.ok) { sendErr(out.status, out.error, out.message); return true; }
        sendOk(out.data);
        return true;
      }
      if (req.method === 'DELETE' && profId) {
        const out = deleteInkProfile(actor, profId);
        sendOk(out.data);
        return true;
      }
    }

    if (
      req.method === 'POST' &&
      (pathname === '/api/student/events/deliver' ||
        pathname === '/api/student/events' ||
        /^\/api\/student\/attempts\/[^/]+\/events$/.test(pathname))
    ) {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      if (!['student', 'personal'].includes(actor.role)) {
        sendErr(403, 'FORBIDDEN', '仅学习者会话可投递学习事件');
        return true;
      }
      const body = await readJson();
      const events = Array.isArray(body?.events) ? body.events : [];
      const delivery = body?.delivery;
      if (delivery?.ownerId && delivery.ownerId !== 'anonymous') {
        const expectedUuid = toContractUuid(actor.id);
        if (delivery.ownerId !== expectedUuid && delivery.ownerId !== actor.id) {
          sendErr(403, 'FORBIDDEN', '离线事件归属主体不匹配，拒绝跨账号重放');
          return true;
        }
      }
      const eventIds = Array.isArray(delivery?.eventIds)
        ? delivery.eventIds.map(String)
        : events.map(() => randomUUID());
      sendOk({ accepted: events.length, acknowledgedIds: eventIds });
      return true;
    }

    return false;
  }

  return {
    handleRestRoute,
    handleMemosMutateOp,
    listMemos,
    listMemoTags,
    getMemoShareState,
    listSharedMemosForTeacher,
    readInkProfiles,
  };
}
