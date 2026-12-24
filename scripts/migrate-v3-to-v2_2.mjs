#!/usr/bin/env node
import { constants, copyFileSync, existsSync, lstatSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { ensureAuthSchema } from '../apps/server/v22/server.mjs';
import { openStores } from '../packages/authority-store/v22/storage.mjs';
import { install } from '../packages/ownclass-l2/kernel.mjs';
import { connect } from '../packages/ownclass-l3/flow.mjs';
import { attachProjections } from '../packages/ownclass-l4/projections.mjs';
import { preflightMigrationPaths, withMigrationWorkspace } from './v22-migrator-paths.mjs';
import { reconcileImport, rejectDifference } from './v22-migrator-reconcile-import.mjs';
import { migrateAssetsCoursesAndMemos, migrateIdentitiesAndKvPrefs } from './v22-migrator-identities-assets.mjs';
import {
  CANONICAL_16_KV_PREF_KEYS,
  collectTombstoneFilter,
  failMigration,
  paginateByPk,
  readOnlyCopyFileVerified,
  validateAndGroupKvPrefs,
} from './v22-migrator-protocols.mjs';
import { migrateCognitiveAndCalibrations, migrateRunsAndEvidence } from './v22-migrator-runs-cognitive.mjs';

const TRANSIENT_TABLES = Object.freeze([
  ['ownclass.db', 'start_run_idempotency', ['namespace_id', 'actor_id', 'operation_id']],
  ['ownclass.db', 'command_idempotency', ['run_id', 'operation_id']],
  ['ownclass.db', 'outbox', ['outbox_seq']],
  ['ownclass.db', 'telemetry_events', ['event_id']],
  ['ownclass.db', 'kernel_meta_counters', ['counter_key']],
  ['ownclass.db', 'erased_runs_queue', ['run_id']],
  ['ownclass.db', 'host_sessions', ['token_hash']],
  ['ownclass.db', 'host_login_rate_limits', ['scope_key']],
  ['ownclass.db', 'eval_jobs', ['job_id']],
  ['ownclass.db', 'host_content_import_keys', ['namespace_id', 'dsl_unit_id']],
  ['ownclass.annotation.db', 'annotation_idempotency', ['scope_key']],
  ['ownclass.cognitive.db', 'memory_auto_projections', ['namespace_id', 'learner_opaque_id', 'memory_id']],
  ['ownclass.cognitive.db', 'skill_execution_traces', ['namespace_id', 'trace_id']],
  ['ownclass.cognitive.db', 'cognitive_projection_cursors', ['namespace_id']],
]);

export function migrateV3ToV22({
  sourceDir,
  targetDir,
  dryRun = false,
  reportPath = null,
  backupDir = null,
  tempDir = null,
  pageSize = 256,
} = {}) {
  const paths = preflightMigrationPaths({ sourceDir, targetDir, reportPath, backupDir, tempDir, dryRun });
  const resolvedSource = paths.sourceDir;

  const sourceFiles = {
    main: join(resolvedSource, 'ownclass.db'),
    authority: join(resolvedSource, 'ownclass.authority.db'),
    annotation: join(resolvedSource, 'ownclass.annotation.db'),
    cognitive: join(resolvedSource, 'ownclass.cognitive.db'),
  };
  const sourceVersions = new Map();
  for (const [label, fpath] of Object.entries(sourceFiles)) {
    const stat = lstatSync(fpath, { throwIfNoEntry: false, bigint: true });
    const wal = lstatSync(fpath + '-wal', { throwIfNoEntry: false, bigint: true });
    if (!stat) failMigration('MISSING_SOURCE_DB', `${label}: ${fpath}`);
    if (!stat.isFile() || (wal && !wal.isFile())) failMigration('INVALID_SOURCE_DB', fpath);
    sourceVersions.set(fpath, stat);
    sourceVersions.set(fpath + '-wal', wal);
  }

  return withMigrationWorkspace(paths, (workDir, inputDir) => {
    const report = buildMigration(paths, sourceFiles, sourceVersions, workDir, inputDir, pageSize);
    for (const [path, before] of sourceVersions) assertStoppedFile(path, before);
    return report;
  });
}

function buildMigration(paths, sourceFiles, sourceVersions, workDir, inputDir, pageSize) {
  const { sourceDir: resolvedSource, targetDir: resolvedTarget, dryRun } = paths;
  const handles = new DisposableStack();
  const openSourceRo = (dbFile) => {
    const wal = sourceVersions.get(dbFile + '-wal');
    const file = wal ? copyStoppedDatabase(dbFile, sourceVersions, inputDir) : dbFile;
    const uri = `${pathToFileURL(file).href}?mode=ro${wal ? '' : '&immutable=1'}`;
    const ro = handles.adopt(new DatabaseSync(uri, { readOnly: true }), db => db.close());
    ro.exec('PRAGMA cache_size = -4096');
    return ro;
  };

  let peakRssBytes = process.memoryUsage.rss();
  const sampleRss = () => {
    const cur = process.memoryUsage.rss();
    if (cur > peakRssBytes) peakRssBytes = cur;
  };

  try {
    const mainRo = openSourceRo(sourceFiles.main);
    const authRo = openSourceRo(sourceFiles.authority);
    const annRo = openSourceRo(sourceFiles.annotation);
    const cogRo = openSourceRo(sourceFiles.cognitive);
    const expTable = cogRo.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='experiment_assignments'").get();
    if (expTable) {
      const expCount = Number(cogRo.prepare('SELECT COUNT(*) AS n FROM experiment_assignments').get()?.n ?? 0);
      if (expCount !== 0) failMigration('NON_EMPTY_DEAD_TABLE', `experiment_assignments has ${expCount} rows`);
    }

    const srcSecretFile = join(resolvedSource, 'secret.key');
    if (existsSync(srcSecretFile)) {
      readOnlyCopyFileVerified(srcSecretFile, dryRun ? null : join(workDir, 'secret.key'));
    }
    const targetAuthFile = join(workDir, 'authority.db');
    authRo.prepare('VACUUM INTO ?').run(targetAuthFile);

    const stores = handles.adopt(openStores(workDir, { allowLegacyReadOnly: true }), db => db.close());
    const wsDb = stores.workspace;
    wsDb.pragma('synchronous = NORMAL');
    wsDb.exec('PRAGMA cache_size = -8192');
    install(wsDb);
    const core = connect(wsDb);
    ensureAuthSchema(wsDb);
    const projections = attachProjections(wsDb, core);

    wsDb.exec(`
      CREATE TABLE IF NOT EXISTS migration_pk_manifest(
        source_db TEXT NOT NULL,
        source_table TEXT NOT NULL,
        source_pk TEXT NOT NULL,
        target_table TEXT NOT NULL,
        target_pk TEXT NOT NULL,
        transform_kind TEXT NOT NULL,
        PRIMARY KEY(source_db, source_table, source_pk)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS migration_quarantine_audit(
        quarantine_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        source_db TEXT NOT NULL,
        source_table TEXT NOT NULL,
        source_pk TEXT NOT NULL,
        reason TEXT NOT NULL
      ) STRICT;
      CREATE TABLE migration_file_manifest(
        source_path TEXT PRIMARY KEY,
        action TEXT NOT NULL
      ) STRICT;
      CREATE TABLE migration_file_targets(
        source_path TEXT NOT NULL REFERENCES migration_file_manifest(source_path),
        target_key TEXT NOT NULL,
        PRIMARY KEY(source_path, target_key)
      ) STRICT;
    `);

    const insManifest = wsDb.prepare('INSERT INTO migration_pk_manifest VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING');
    const insQuarantine = wsDb.prepare('INSERT INTO migration_quarantine_audit(source_db,source_table,source_pk,reason) VALUES(?,?,?,?)');
    const hasFile = wsDb.prepare('SELECT 1 FROM migration_file_manifest WHERE source_path=?');
    const insFile = wsDb.prepare("INSERT INTO migration_file_manifest VALUES(?,'map')");
    const hasTarget = wsDb.prepare('SELECT 1 FROM migration_file_targets WHERE source_path=? AND target_key=?');
    const insTarget = wsDb.prepare('INSERT INTO migration_file_targets VALUES(?,?)');
    const recordFile = (file, pool, path, table, id) => {
      if (dryRun) return;
      const source = relative(join(resolvedSource, 'blobs'), file).split(sep).join('/');
      // 多个班级可以共用一个源文件。物理副本与每条业务引用分别登记。
      if (!hasFile.get(source)) insFile.run(source);
      for (const key of [{ pool, path }, { db: 'workspace.db', table, pk: [id] }]) {
        const target = JSON.stringify(key);
        if (!hasTarget.get(source, target)) insTarget.run(source, target);
      }
    };
    const quarantinedOrphans = [];
    const discarded = new Map();
    const recordMapped = (db, table, sourcePk, dstTbl, dstPk, kind = 'MIGRATED') => {
      const key = Array.isArray(sourcePk) ? JSON.stringify(sourcePk) : sourcePk;
      if (!insManifest.run(db, table, key, dstTbl, dstPk, kind).changes) {
        const source = { db, table, pk: Array.isArray(sourcePk) ? sourcePk : [sourcePk] };
        rejectDifference(1, [{ code: 'SOURCE_DUPLICATE', source }]);
      }
    };
    const recordTombstoned = (srcDb, srcTbl, srcPk) => {
      recordMapped(srcDb, srcTbl, srcPk, '__tombstoned__', srcPk, 'TOMBSTONED_BY_AUTHORITY');
    };
    const recordQuarantined = (srcDb, srcTbl, srcPk, reason) => {
      const key = Array.isArray(srcPk) ? JSON.stringify(srcPk) : srcPk;
      recordMapped(srcDb, srcTbl, srcPk, '__quarantined__', key, `QUARANTINED:${reason}`);
      insQuarantine.run(srcDb, srcTbl, key, reason);
      const sourcePk = Array.isArray(srcPk) ? srcPk.join(':') : srcPk;
      quarantinedOrphans.push({ sourceDb: srcDb, sourceTable: srcTbl, sourcePk, reason });
    };

    for (const [dbLabel, tblName, pkCols] of TRANSIENT_TABLES) {
      const dbRef = dbLabel === 'ownclass.db' ? mainRo : dbLabel === 'ownclass.annotation.db' ? annRo : cogRo;
      let count = 0;
      for (const _row of paginateByPk(dbRef, tblName, pkCols, pageSize)) count += 1;
      discarded.set(dbLabel + '.' + tblName, count);
    }

    const tombstones = collectTombstoneFilter(authRo, mainRo, pageSize);
    const kvByKey = validateAndGroupKvPrefs(mainRo, pageSize);
    sampleRss();

    const ctx = {
      resolvedSource,
      workDir,
      dryRun,
      mainRo,
      authRo,
      annRo,
      cogRo,
      wsDb,
      stores,
      core,
      projections,
      tombstones,
      kvByKey,
      pageSize,
      recordFile,
      recordMapped,
      recordTombstoned,
      recordQuarantined,
    };

    const idState = migrateIdentitiesAndKvPrefs(ctx);
    sampleRss();
    const assetState = migrateAssetsCoursesAndMemos(ctx, idState);
    sampleRss();
    const runState = migrateRunsAndEvidence(ctx, idState, assetState);
    sampleRss();
    const cogState = migrateCognitiveAndCalibrations(ctx, idState, assetState, runState);
    core.drain();
    sampleRss();

    const integrityRow = wsDb.prepare('PRAGMA integrity_check').get();
    const integrityVal = integrityRow ? Object.values(integrityRow)[0] : 'failed';
    if (integrityVal !== 'ok') failMigration('SQLITE_INTEGRITY_CHECK_FAILED', String(integrityVal));

    const fkViolations = wsDb.prepare('PRAGMA foreign_key_check').all();
    if (fkViolations.length > 0) failMigration('SQLITE_FOREIGN_KEY_CHECK_FAILED', JSON.stringify(fkViolations.slice(0, 5)));
    if (stores.gateOpen()) failMigration('ERASURE_GATE_LEFT_OPEN');

    wsDb.pragma('wal_checkpoint(TRUNCATE)');
    const databases = new Map([
      ['ownclass.db', mainRo], ['ownclass.authority.db', authRo],
      ['ownclass.annotation.db', annRo], ['ownclass.cognitive.db', cogRo],
    ]);
    const reconciliation = reconcileImport({ source: { dir: resolvedSource, databases }, workDir, inputDir, dryRun });
    const recorded = wsDb.prepare(`SELECT
        count(*) FILTER (WHERE target_table NOT IN ('__tombstoned__','__quarantined__')) AS migratedCount,
        count(*) FILTER (WHERE target_table='__tombstoned__') AS tombstonedCount,
        count(*) FILTER (WHERE target_table='__quarantined__') AS quarantinedCount
      FROM migration_pk_manifest WHERE source_db=? AND source_table=?`);
    const tables = reconciliation.sourceTables.map(({ db, table, count }) => ({
      sourceDb: db, sourceTable: table, sourceCount: count,
      ...recorded.get(db, table), discardedTransientCount: discarded.get(db + '.' + table) ?? 0,
    }));

    const totalManifestRows = Number(wsDb.prepare('SELECT COUNT(*) AS n FROM migration_pk_manifest').get()?.n ?? 0);
    const pkMappings =
      totalManifestRows <= 2_500
        ? wsDb.prepare('SELECT * FROM migration_pk_manifest ORDER BY source_db, source_table, source_pk').all()
        : [];

    sampleRss();

    const report = {
      ok: true,
      dryRun,
      sourceDir: resolvedSource,
      targetDir: resolvedTarget,
      peakRssBytes,
      peakRssMb: Number((peakRssBytes / (1024 * 1024)).toFixed(2)),
      authorityPreservedInPlace: {
        legacyReadOnly: stores.legacyReadOnly,
        erasureLedgerEnumUntouched: true,
      },
      personalMerges: idState.personalMerges,
      kvPrefsCoverage: Object.fromEntries(CANONICAL_16_KV_PREF_KEYS.map((k) => [k, { count: kvByKey.get(k).length }])),
      chatTranscriptSplit: cogState.transcriptSplitCounts,
      artifactPools: assetState.getPoolCounts(),
      tables,
      quarantinedOrphans,
      integrity: {
        pragmaIntegrityCheck: integrityVal,
        pragmaForeignKeyCheckCount: fkViolations.length,
        erasureGateClosed: true,
        bidirectionalDiffCount: reconciliation.differenceCount,
        bidirectionalDiffScope: 'covered',
        reconciliation,
        totalManifestRows,
      },
      pkMappings,
    };

    return report;
  } finally {
    handles.dispose();
  }
}

function assertStoppedFile(path, before) {
  const after = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => after?.[key] !== before?.[key])) {
    failMigration('SOURCE_CHANGED_DURING_COPY', path);
  }
}

// 只接收已停写的快照。SQLite 即使只读打开带 WAL 的库，也可能创建或改写共享内存文件。
function copyStoppedDatabase(dbFile, sourceVersions, inputDir) {
  const copy = join(inputDir, basename(dbFile));
  const hash = path => readOnlyCopyFileVerified(path, null, null, { returnBytes: false }).sha256;
  const pair = [
    { path: dbFile, destination: copy, digest: hash(dbFile) },
    { path: dbFile + '-wal', destination: copy + '-wal', digest: hash(dbFile + '-wal') },
  ];
  for (const { path, destination } of pair) {
    assertStoppedFile(path, sourceVersions.get(path));
    copyFileSync(path, destination, constants.COPYFILE_EXCL);
  }
  for (const { path, destination, digest } of pair) {
    if (hash(destination) !== digest || hash(path) !== digest) failMigration('SOURCE_CHANGED_DURING_COPY', path);
    assertStoppedFile(path, sourceVersions.get(path));
  }
  return copy;
}

function parseCliArgs(argv) {
  const opts = { sourceDir: '', targetDir: '', dryRun: false, reportPath: null, pageSize: 256 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--source' && argv[i + 1]) opts.sourceDir = argv[++i];
    else if (a.startsWith('--source=')) opts.sourceDir = a.slice('--source='.length);
    else if (a === '--target' && argv[i + 1]) opts.targetDir = argv[++i];
    else if (a.startsWith('--target=')) opts.targetDir = a.slice('--target='.length);
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--report' && argv[i + 1]) opts.reportPath = argv[++i];
    else if (a.startsWith('--report=')) opts.reportPath = a.slice('--report='.length);
    else if (a === '--page-size' && argv[i + 1]) opts.pageSize = Math.max(1, Number(argv[++i]) || 256);
    else if (a.startsWith('--page-size=')) opts.pageSize = Math.max(1, Number(a.slice('--page-size='.length)) || 256);
    else failMigration('UNKNOWN_CLI_ARG', a);
  }
  return opts;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const report = migrateV3ToV22(opts);
    const { complete, checkedSources, checkedTargets, pending } = report.integrity.reconciliation;
    const summary = {
      ok: true, dryRun: report.dryRun, peakRssMb: report.peakRssMb,
      totalManifestRows: report.integrity.totalManifestRows, quarantinedCount: report.quarantinedOrphans.length,
      reconciliationComplete: complete, checkedSources, checkedTargets, pendingCount: pending.length,
    };
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } catch (err) {
    process.stderr.write(`${JSON.stringify({ ok: false, code: err?.code ?? 'MIGRATION_ERROR', message: err instanceof Error ? err.message : String(err) })}\n`);
    process.exitCode = 1;
  }
}
