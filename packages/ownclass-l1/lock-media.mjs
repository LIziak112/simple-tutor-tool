import { createHash } from 'node:crypto';

// 媒体池按内容共用字节，发布时还要独立登记目标空间的读取依据。
function collectRefs(value, refs, strict = true) {
  if (typeof value === 'string') {
    const rest = value
      .replace(/!\[[^\]]*\]\(\/?media_public\/([a-f0-9]{64})\)/g, (_, key) => {
        refs.set(key, refs.get(key) ?? null);
        return '';
      })
      .replace(/\bblobs\/media\/([a-f0-9]{64})\.(png|jpe?g|webp|gif)(?![\w./-])/g, (src, key) => {
        const filename = src.slice('blobs/media/'.length);
        if (strict && refs.get(key) && refs.get(key) !== filename) throw new Error('INVALID_MEDIA');
        refs.set(key, filename);
        return '';
      });
    if (strict && /!\[[^\]]*\]\((?!\/?\s*\))|<img\b|artifacts_principal\/|media_public\/|blobs\/media\//i.test(rest)) {
      throw new Error('INVALID_MEDIA');
    }
  } else if (value && typeof value === 'object') {
    for (const field of Object.values(value)) collectRefs(field, refs, strict);
  }
}

export function materializeMedia(db, pool, from, to, bodies, visible) {
  const refs = new Map();
  const publicRefs = new Map();
  collectRefs(visible, publicRefs);
  collectRefs(bodies, refs);
  if (!refs.size) return;
  if (!pool || pool.workspace !== db) throw new Error('UNMATERIALIZED_MEDIA');
  const registered = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='media_public_assets'").get();
  for (const [key, filename] of refs) {
    let bytes;
    try {
      bytes = pool.get(null, { actor: null, key });
    } catch {
      throw new Error('UNMATERIALIZED_MEDIA');
    }
    if (!bytes?.length || createHash('sha256').update(bytes).digest('hex') !== key) throw new Error('UNMATERIALIZED_MEDIA');
    if (!registered) continue;
    const source = db.prepare(`SELECT filename,mime_type FROM media_public_assets
      WHERE space_id=? AND visibility_slot='public' AND media_key=? AND sha256=? AND size_bytes=?
        AND (? IS NULL OR filename=?) ORDER BY asset_id LIMIT 1`).get(from, key, key, bytes.length, filename, filename);
    if (!source) throw new Error('UNMATERIALIZED_MEDIA');
    const id = `${to}:media:published:${source.filename}`;
    const slot = publicRefs.has(key) ? 'public' : 'restricted';
    db.prepare(`INSERT OR IGNORE INTO media_public_assets
      (asset_id,space_id,media_key,filename,mime_type,size_bytes,sha256,visibility_slot,entity_id)
      VALUES(?,?,?,?,?,?,?,?,NULL)`).run(id, to, key, source.filename, source.mime_type, bytes.length, key, slot);
    const copy = db.prepare(`SELECT visibility_slot FROM media_public_assets WHERE asset_id=? AND space_id=? AND media_key=?
      AND filename=? AND mime_type=? AND size_bytes=? AND sha256=? AND entity_id IS NULL`)
      .get(id, to, key, source.filename, source.mime_type, bytes.length, key);
    if (!copy) throw new Error('MEDIA_COLLISION');
    // 同一张图曾在其他卷面公开时仍可读，反向则须有本次公开题面的实际引用。
    if (slot === 'public' && copy.visibility_slot === 'restricted') {
      db.prepare("UPDATE media_public_assets SET visibility_slot='public' WHERE asset_id=? AND space_id=?").run(id, to);
    }
  }
}

// 题图上传只是入池，公开依据是本空间已保存的公开槽或已发布的公开副本。
// 既有显式公共资料仍可匿名浏览，不能用书房的临时上传给另一个班级授权。
export function readableMedia(db, actor, rows) {
  const candidates = actor ? rows.filter((row) => row.space_id === actor.space) : rows;
  if (actor && (actor.role === 'teacher' || actor.role === 'personal')) return candidates;
  const managed = (row) => row.asset_id.startsWith(`${row.space_id}:media:`);
  if (!actor) {
    return candidates.every((row) => row.visibility_slot === 'public' && !managed(row)) ? candidates : [];
  }
  const visible = candidates.filter((row) => row.visibility_slot === 'public');
  const needsProof = (row) => managed(row) && !row.asset_id.startsWith(`${row.space_id}:media:published:`);
  const keys = new Set(visible.filter(needsProof).map((row) => row.media_key));
  if (!keys.size) return visible;
  const refs = new Map();
  const sources = db.prepare(`WITH requested AS (SELECT value FROM json_each(?)), sources(body) AS (
    SELECT c.body FROM entity_components c JOIN entities e USING(space_id,id)
      WHERE c.space_id=? AND c.slot='public' AND e.lifecycle!='deprecated'
    UNION ALL SELECT i.public FROM snapshot_lock_items i JOIN snapshot_locks l USING(lock_id)
      WHERE l.space_id=?
    ) SELECT body FROM sources WHERE (instr(body,'blobs/media/') OR instr(body,'media_public/'))
      AND json_valid(body) AND EXISTS(SELECT 1 FROM requested WHERE instr(body,value))`);
  for (const { body } of sources.iterate(JSON.stringify([...keys]), actor.space, actor.space)) {
    // 旧题中的其他路径不提供访问依据，也不影响同页其余图片。
    collectRefs(JSON.parse(body), refs, false);
    for (const key of refs.keys()) keys.delete(key);
    if (!keys.size) break;
  }
  return visible.filter((row) => !needsProof(row) || refs.has(row.media_key));
}
