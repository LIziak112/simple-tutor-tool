import { files, inventory, readSnapshot } from './v22-migrator-reconcile-io.mjs';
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

function* readManifest(db, sources, dryRun) {
  const readRows = db.prepare('SELECT * FROM migration_pk_manifest WHERE source_table=?');
  for (const { table } of sources) {
    for (const row of readRows.iterate(table)) {
      const pk = table === 'host_media_namespaces' ? JSON.parse(row.source_pk) : [row.source_pk];
      const source = { db: row.source_db, table, pk };
      if (row.target_table === '__quarantined__') {
        yield { source, action: 'quarantine', targets: [], reason: row.transform_kind.slice('QUARANTINED:'.length) };
      } else {
        yield { source, action: 'map', targets: [{ db: 'workspace.db', table: row.target_table, pk: [row.target_pk] }] };
      }
    }
  }
  if (dryRun) return;
  const edges = db.prepare('SELECT target_key FROM migration_file_targets WHERE source_path=?');
  for (const row of db.prepare('SELECT source_path, action FROM migration_file_manifest').iterate()) {
    const source = { pool: 'blobs', path: row.source_path };
    const targets = Array.from(edges.iterate(row.source_path), edge => JSON.parse(edge.target_key));
    yield { source, action: row.action, targets };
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
  const manifest = readManifest(target.databases.get('workspace.db'), policy.sources, dryRun);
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
