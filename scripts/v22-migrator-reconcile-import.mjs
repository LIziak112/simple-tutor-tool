import { files, inventory, readSnapshot, rows } from './v22-migrator-reconcile-io.mjs';
import { mediaPolicy } from './v22-migrator-reconcile-media.mjs';
import { reconcileSnapshot } from './v22-migrator-reconcile.mjs';

function expectedPrincipal(table, content) {
  const key = { db: 'workspace.db', table, pk: [content.principal_id] };
  return { action: 'map', targets: [{ key, content }] };
}

const accounts = [
  {
    db: 'ownclass.db', table: 'host_admin_accounts',
    expect: row => expectedPrincipal('admin_principals', { principal_id: row.account_id }),
  },
  {
    db: 'ownclass.db', table: 'host_disabled_accounts',
    expect: row => expectedPrincipal('disabled_principals', { principal_id: row.account_id, disabled_at: row.disabled_at }),
  },
];

function mediaSourceKey(value) {
  try {
    const pk = JSON.parse(value);
    return Array.isArray(pk) && pk.length === 2 && pk.every(part => typeof part === 'string') ? pk : null;
  } catch {
    return null;
  }
}

// 先查原始行。聚合审计记录、比较占位键或解析关系 JSON 后，都可能无法发现损坏的原文。
function checkManifestText(target, sources, dryRun) {
  const covered = new Set(sources.map(scope => scope.table));
  const tables = ['migration_pk_manifest', 'migration_quarantine_audit'];
  if (!dryRun) tables.push('migration_file_manifest', 'migration_file_targets');
  const issues = [];
  let count = 0;
  for (const table of tables) {
    for (const { key, row, invalidText } of rows(target, { db: 'workspace.db', table })) {
      if (!invalidText.length) continue;
      if ('source_table' in row && !covered.has(row.source_table) && !invalidText.includes('source_table')) continue;
      // 关系键是未验证的 JSON，只能用来源定位。
      if (table === 'migration_file_targets') key.pk = key.pk.slice(0, 1);
      key.pk = key.pk.map(value => typeof value === 'bigint' ? { int64: String(value) } : value);
      for (const column of invalidText) {
        count++;
        if (issues.length < 24) issues.push({ code: 'TEXT_NOT_LOSSLESS', target: key, column });
      }
    }
  }
  if (count) rejectDifference(count, issues);
}

function fileTarget(raw, fieldCount) {
  let key;
  try {
    key = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!key || typeof key !== 'object' || Array.isArray(key)) return null;
  const size = Object.keys(key).length;
  const file = size === 2 && ['media_public', 'artifacts_principal'].includes(key.pool) &&
    typeof key.path === 'string' && key.path.split('/').every(part =>
      part && part !== '.' && part !== '..' && !/[\\\0]/.test(part) && !/^[a-z]:/i.test(part));
  const row = size === 3 && key.db === 'workspace.db' && ['media_public_assets', 'private_files'].includes(key.table) &&
    Array.isArray(key.pk) && key.pk.length === 1 && typeof key.pk[0] === 'string' && key.pk[0];
  // JSON.parse 会覆盖同名属性，实际字段数必须与解析结果一致。
  return (file || row) && fieldCount.get(raw).n === size ? key : null;
}

function* readManifest(target, sources, dryRun) {
  checkManifestText(target, sources, dryRun);
  const db = target.databases.get('workspace.db');
  // 双向联查也能找到缺少清单、重复登记或挂错源键的隔离记录。
  const readRows = db.prepare(`
    WITH audit AS (
      SELECT source_db,source_table,source_pk,COUNT(*) AS entries,MIN(reason) AS reason
      FROM migration_quarantine_audit WHERE source_table=?
      GROUP BY source_db,source_table,source_pk
    )
    SELECT source_db,source_pk,target_table,target_pk,transform_kind,entries,reason
    FROM audit FULL JOIN migration_pk_manifest USING(source_db,source_table,source_pk)
    WHERE source_table=?`);
  for (const { table } of sources) {
    const media = table === 'host_media_namespaces';
    for (const row of readRows.iterate(table, table)) {
      const pk = media ? mediaSourceKey(row.source_pk) : [row.source_pk];
      const source = { db: row.source_db, table, pk: pk ?? [row.source_pk] };
      if (!pk || row.target_table === null) {
        yield { source, action: 'invalid', targets: [] };
      } else if (row.target_table === '__quarantined__') {
        const prefix = 'QUARANTINED:';
        const reason = row.transform_kind.startsWith(prefix) ? row.transform_kind.slice(prefix.length) : row.reason;
        const invalidDisposition = row.entries !== 1 || row.target_pk !== row.source_pk ||
          row.transform_kind !== prefix + row.reason;
        yield { source, action: 'quarantine', targets: [], reason, invalidDisposition };
      } else {
        const invalidDisposition = row.entries !== null || row.transform_kind !== (media ? 'PUBLIC_MEDIA' : 'MIGRATED');
        const target = { db: 'workspace.db', table: row.target_table, pk: [row.target_pk] };
        yield { source, action: 'map', targets: [target], invalidDisposition };
      }
    }
  }
  if (dryRun) return;
  const fieldCount = db.prepare('SELECT count(*) AS n FROM (SELECT ? AS raw), json_each(CASE WHEN json_valid(raw) THEN raw END)');
  const edges = db.prepare('SELECT target_key FROM migration_file_targets WHERE source_path=?');
  for (const row of db.prepare('SELECT source_path, action FROM migration_file_manifest').iterate()) {
    const source = { pool: 'blobs', path: row.source_path };
    const targets = [];
    let invalidDisposition = false;
    for (const edge of edges.iterate(row.source_path)) {
      const key = fileTarget(edge.target_key, fieldCount);
      if (key) targets.push(key);
      else invalidDisposition = true;
    }
    yield { source, action: row.action, targets, invalidDisposition };
  }
  const unlisted = db.prepare(`SELECT DISTINCT source_path FROM migration_file_targets e
    WHERE NOT EXISTS (SELECT 1 FROM migration_file_manifest m WHERE m.source_path=e.source_path)`);
  for (const { source_path } of unlisted.iterate()) {
    yield { source: { pool: 'blobs', path: source_path }, missingParent: true };
  }
}

export function rejectDifference(differenceCount, issues) {
  const code = 'BIDIRECTIONAL_MANIFEST_DIFF';
  const detail = JSON.stringify({ differenceCount, issues });
  throw Object.assign(new Error(code + ': ' + detail), { code, detail, differenceCount, issues });
}

export function reconcileImport({ source, workDir, inputDir, dryRun }) {
  const started = performance.now();
  using stack = new DisposableStack();
  const target = readSnapshot(stack, workDir, ['workspace.db', 'authority.db'], [source.dir, workDir], inputDir);
  const sourceTables = inventory(source);
  const targetTables = inventory(target);
  const media = dryRun ? {} : mediaPolicy(stack, source);
  const policy = {
    ...media,
    sources: [...accounts, ...(media.sources ?? [])],
    targets: [
      { db: 'workspace.db', table: 'admin_principals' },
      { db: 'workspace.db', table: 'disabled_principals' },
      ...(media.targets ?? []),
    ],
  };
  const manifest = readManifest(target, policy.sources, dryRun);
  const result = reconcileSnapshot({ source, target, manifest, policy });
  if (!result.ok) rejectDifference(result.differenceCount, result.issues);

  const label = ({ db, table }) => db + '.' + table;
  const covered = [...policy.sources, ...policy.targets].map(label);
  const pending = [...sourceTables, ...targetTables].map(label).filter(name => !covered.includes(name));
  const pools = ['blobs', 'blobs/media', 'media_public', 'artifacts_principal'];
  (dryRun ? pending : covered).push(...pools);
  pending.push('shared');
  for (const pool of dryRun ? ['shared', 'blobs'] : ['shared']) {
    let count = 0;
    let bytes = 0;
    for (const file of files(source.dir, pool)) {
      count++;
      bytes += file.size;
    }
    result.fileCounts.source[pool] = { count, bytes };
  }
  return {
    ...result,
    complete: false,
    covered,
    pending,
    pendingPhases: ['P16', 'P34'],
    sourceTables,
    targetTables,
    elapsedMs: performance.now() - started,
  };
}
