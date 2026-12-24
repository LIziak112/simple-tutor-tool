import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const sha256 = text => createHash('sha256').update(text).digest('hex');
const imageTypes = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' };

function publicAsset({ sha256, size }, { space, filename, mime, slot, entity }) {
  const id = [space, filename, sha256.slice(0, 12)].join(':');
  return {
    key: { db: 'workspace.db', table: 'media_public_assets', pk: [id] },
    content: {
      asset_id: id, space_id: space, media_key: sha256, filename,
      mime_type: mime ?? imageTypes[extname(filename).toLowerCase()] ?? 'image/png',
      size_bytes: size, sha256, visibility_slot: slot ?? 'public', entity_id: entity ?? null,
    },
  };
}

function privateAsset({ sha256: hash }, { space, owner, ref }) {
  const key = sha256([space, owner, ref].join(':') + '\0' + hash);
  return {
    key: { db: 'workspace.db', table: 'private_files', pk: [key] },
    content: { key, id: owner, space, content: null },
  };
}

// 仅从停写旧库查找每个文件的引用，不复用导入时的身份表、媒体表或写入回调。
function collectReferences(main, cognitive, authority, index) {
  const insert = index.prepare('INSERT INTO refs(path, rule) VALUES(?,?)');
  const add = (path, rule) => insert.run(path, JSON.stringify(rule));
  const personal = main.prepare(`SELECT a.account_id FROM host_accounts a JOIN host_kv_prefs p USING(namespace_id)
    WHERE p.namespace_id=? AND p.pref_key='account_kind' AND json_extract(p.value_json,'$')='personal'`);
  const binding = main.prepare('SELECT principal_id FROM principal_bindings WHERE namespace_id=? AND actor_opaque_id=?');
  const space = ns => {
    const owner = personal.get(ns)?.account_id;
    return owner ? 'personal_' + owner : ns;
  };
  const principal = (ns, id) => personal.get(ns)?.account_id ?? binding.get(ns, id)?.principal_id ?? id;

  for (const row of main.prepare('SELECT namespace_id, filename FROM host_media_namespaces').iterate()) {
    add('media/' + row.filename, { space: space(row.namespace_id), filename: row.filename });
  }
  for (const row of main.prepare('SELECT * FROM host_attachments WHERE deleted_at IS NULL').iterate()) {
    const owner = personal.get(row.namespace_id)?.account_id;
    const path = 'attachments/' + row.storage_rel_path;
    const sp = space(row.namespace_id);
    if (owner) add(path, { owner, space: sp, ref: 'attachment:' + row.id });
    else add(path, {
      space: sp, filename: row.filename, mime: row.mime_type,
      slot: row.visibility === 'students' ? 'public' : 'restricted', entity: 'att_' + row.id,
    });
  }

  // 主库和合规库都可能留有单条删除墓碑。按随手记过滤，同图的其他存活引用仍要逐一核对。
  const deleted = [main, authority]
    .filter(db => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='host_memo_client_keys'").get())
    .map(db => db.prepare("SELECT 1 FROM host_memo_client_keys WHERE memo_id=? AND state IN ('deleted','erased')"));
  const memoQuery = main.prepare(`SELECT m.namespace_id, m.owner_principal_id, m.memo_id, m.content, m.tags_json,
    EXISTS(SELECT 1 FROM host_memo_shares s WHERE s.namespace_id=m.namespace_id AND
      s.owner_principal_id=m.owner_principal_id AND s.memo_id=m.memo_id) AS shared FROM host_memos m`);
  for (const memo of memoQuery.iterate()) {
    if (deleted.some(query => query.get(memo.memo_id))) continue;
    const owner = principal(memo.namespace_id, memo.owner_principal_id);
    const names = new Set(Array.from(memo.content.matchAll(/blobs\/memos\/([\w.-]+)/g), match => match[1]));
    const media = JSON.parse(memo.tags_json || '[]')?.memoMedia;
    if (media && /^[0-9a-f]{64}$/i.test(media.sha256) && /^[a-z0-9]{1,12}$/i.test(media.format)) {
      names.add((media.sha256 + '.' + media.format).toLowerCase());
    }
    for (const filename of names) {
      const path = 'memos/' + filename;
      add(path, { owner, space: 'personal_' + owner, ref: 'memo:' + memo.memo_id + ':' + filename });
      if (memo.shared) add(path, {
        space: space(memo.namespace_id), filename: 'shared_' + filename, entity: 'shared_memo_' + memo.memo_id,
        mime: 'application/octet-stream',
      });
    }
  }

  for (const row of cognitive.prepare('SELECT namespace_id, learner_opaque_id, transcript_id, content_json FROM chat_session_transcripts').iterate()) {
    const content = JSON.parse(row.content_json);
    const task = row.transcript_id.startsWith('ai_task_') ? row.transcript_id.slice(8) : content?.taskId;
    if (!task) continue;
    const sp = space(row.namespace_id);
    const owner = principal(row.namespace_id, row.learner_opaque_id);
    const dir = 'ai-task-materials/' + row.namespace_id + '/' + task + '/';
    const materials = content?.materials ?? content?.task?.materials ?? [];
    if (!materials.length) add(dir, { space: sp, owner, ref: 'ai_mat:' + task + ':' });
    for (const material of materials) {
      const filename = material.filename ?? (material.id && material.id + '.png');
      if (filename) add(dir + filename, { space: sp, owner, ref: 'ai_mat:' + task + ':' + filename });
    }
  }

  const run = main.prepare('SELECT namespace_id, learner_id FROM runs WHERE run_id=?');
  function ink(runId, artifact, revision, kind) {
    const actor = run.get(runId);
    if (!actor) return;
    const sp = space(actor.namespace_id);
    const owner = principal(actor.namespace_id, actor.learner_id);
    const name = artifact + '.r' + revision;
    const ref = ':' + artifact + ':r' + revision;
    add(name + '.json.gz', { space: sp, owner, ref: kind + ref });
    if (kind !== 'pin') add(name + '.png', { space: sp, owner, ref: kind + '_png' + ref });
  }
  for (const row of main.prepare('SELECT run_id,artifact_id,revision FROM host_frozen_draft_ink').iterate()) {
    ink(row.run_id, row.artifact_id, row.revision, 'frozen_ink');
  }
  for (const row of main.prepare('SELECT run_id,ink_ref_json FROM host_submitted_evidence WHERE ink_ref_json IS NOT NULL').iterate()) {
    const ref = JSON.parse(row.ink_ref_json);
    if (ref?.artifactId && ref?.revision) ink(row.run_id, ref.artifactId, ref.revision, 'sub_ev');
  }
  for (const row of cognitive.prepare('SELECT pinned_by_run_id,artifact_id,revision FROM asset_pin_ledger').iterate()) {
    ink(row.pinned_by_run_id, row.artifact_id, row.revision, 'pin');
  }
  return space;
}

export function mediaPolicy(stack, source) {
  const index = stack.use(new DatabaseSync(''));
  index.exec(`
    PRAGMA cache_size=-4096;
    CREATE TABLE refs(path TEXT, rule TEXT);
    CREATE INDEX by_file ON refs(path);
    CREATE TABLE media(filename TEXT PRIMARY KEY, sha256 TEXT, size INTEGER) WITHOUT ROWID;
    BEGIN;
  `);
  const space = collectReferences(
    source.databases.get('ownclass.db'), source.databases.get('ownclass.cognitive.db'),
    source.databases.get('ownclass.authority.db'), index,
  );
  index.exec('COMMIT');
  const links = index.prepare('SELECT rule FROM refs WHERE path=?');
  const remember = index.prepare('INSERT INTO media VALUES(?,?,?)');
  const lookup = index.prepare('SELECT sha256,size FROM media WHERE filename=?');

  function expectFile(file) {
    const path = file.key.path;
    const dir = path.slice(0, path.lastIndexOf('/') + 1);
    const name = path.slice(dir.length);
    const targets = new Map();
    // 只合并完全相同的引用。同键异值交由对账器按原文件和目标键报告冲突。
    const add = item => targets.set(JSON.stringify(item), item);
    function claim(rule) {
      if (rule.owner) {
        const row = privateAsset(file, rule);
        add(row);
        add({ key: { pool: 'artifacts_principal', path: rule.owner + '/' + row.content.key }, content: file.sha256 });
      } else {
        add(publicAsset(file, rule));
        add({ key: { pool: 'media_public', path: file.sha256 }, content: file.sha256 });
      }
    }
    for (const { rule } of links.iterate(path)) claim(JSON.parse(rule));
    if (dir.startsWith('ai-task-materials/')) {
      for (const { rule } of links.iterate(dir)) {
        const ref = JSON.parse(rule);
        claim({ ...ref, ref: ref.ref + name });
      }
    }
    if (dir === 'media/') {
      remember.run(name, file.sha256, file.size);
      if (!targets.size) claim({ space: 'shared_library', filename: name });
    }
    return { action: 'map', targets: [...targets.values()] };
  }

  function expectNamespace({ namespace_id, filename }) {
    const file = lookup.get(filename);
    if (!file) return { action: 'quarantine', reason: 'MISSING_LEGACY_MEDIA_FILE_ON_DISK', targets: [] };
    return { action: 'map', targets: [publicAsset(file, { space: space(namespace_id), filename })] };
  }
  return {
    sources: [{ db: 'ownclass.db', table: 'host_media_namespaces', expect: expectNamespace }],
    targets: [{ db: 'workspace.db', table: 'media_public_assets' }, { db: 'workspace.db', table: 'private_files' }],
    files: [{ sourcePool: 'blobs', expect: expectFile }],
    targetPools: ['media_public', 'artifacts_principal'],
  };
}
