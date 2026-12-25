import { createHash } from 'node:crypto';

// 媒体池按内容共用字节，发布时还要独立登记目标空间的读取依据。
function collectRefs(value, refs) {
  if (typeof value === 'string') {
    const rest = value
      .replace(/!\[[^\]]*\]\(\/?media_public\/([a-f0-9]{64})\)/g, (_, key) => {
        refs.set(key, refs.get(key) ?? null);
        return '';
      })
      .replace(/\bblobs\/media\/([a-f0-9]{64})\.(png|jpe?g|webp|gif)(?![\w./-])/g, (src, key) => {
        const filename = src.slice('blobs/media/'.length);
        if (refs.get(key) && refs.get(key) !== filename) throw new Error('INVALID_MEDIA');
        refs.set(key, filename);
        return '';
      });
    if (/!\[[^\]]*\]\((?!\/?\s*\))|<img\b|artifacts_principal\/|media_public\/|blobs\/media\//i.test(rest)) {
      throw new Error('INVALID_MEDIA');
    }
  } else if (value && typeof value === 'object') {
    for (const field of Object.values(value)) collectRefs(field, refs);
  }
}

export function materializeMedia(db, pool, from, to, bodies) {
  const refs = new Map();
  for (const body of bodies) collectRefs(body, refs);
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
    if (from === to) continue;
    const id = `${to}:media:${source.filename}`;
    db.prepare(`INSERT OR IGNORE INTO media_public_assets
      (asset_id,space_id,media_key,filename,mime_type,size_bytes,sha256,visibility_slot,entity_id)
      VALUES(?,?,?,?,?,?,?,'public',NULL)`).run(id, to, key, source.filename, source.mime_type, bytes.length, key);
    const copy = db.prepare(`SELECT 1 FROM media_public_assets WHERE asset_id=? AND space_id=? AND media_key=?
      AND filename=? AND mime_type=? AND size_bytes=? AND sha256=? AND visibility_slot='public' AND entity_id IS NULL`)
      .get(id, to, key, source.filename, source.mime_type, bytes.length, key);
    if (!copy) throw new Error('MEDIA_COLLISION');
  }
}
