#!/usr/bin/env node
import { constants, copyFileSync, existsSync, lstatSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { ensureAuthSchema } from '../apps/server/v22/server.mjs';
import { openStores } from '../packages/authority-store/v22/storage.mjs';
import { install } from '../packages/ownclass-l2/kernel.mjs';
import { connect } from '../packages/ownclass-l3/flow.mjs';
import { attachProjections } from '../packages/ownclass-l4/projections.mjs';
import { preflightMigrationPaths, withMigrationWorkspace } from './v22-migration-paths.mjs';
import { migrateAssetsCoursesAndMemos, migrateIdentitiesAndKvPrefs } from './v22-migrator-identities-assets.mjs';
import {
  CANONICAL_16_KV_PREF_KEYS,
  collectTombstoneFilter,
  failMigration,
  paginateByPk,
  readOnlyCopyFileVerified,
  sha256Hex,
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
        reason TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL
      ) STRICT;
    `);

    const insManifest = wsDb.prepare('INSERT OR REPLACE INTO migration_pk_manifest VALUES(?,?,?,?,?,?)');
    const insQuarantine = wsDb.prepare('INSERT INTO migration_quarantine_audit(source_db,source_table,source_pk,reason,payload_sha256) VALUES(?,?,?,?,?)');
    const quarantinedOrphans = [];
    const tableStats = new Map();
    const bumpStat = (dbName, tbl, field, delta = 1) => {
      const k = `${dbName}.${tbl}`;
      if (!tableStats.has(k)) {
        tableStats.set(k, { sourceDb: dbName, sourceTable: tbl, sourceCount: 0, migratedCount: 0, tombstonedCount: 0, quarantinedCount: 0, discardedTransientCount: 0 });
      }
      tableStats.get(k)[field] += delta;
    };

    const recordMapped = (srcDb, srcTbl, srcPk, dstTbl, dstPk, kind = 'MIGRATED') => {
      bumpStat(srcDb, srcTbl, 'sourceCount');
      bumpStat(srcDb, srcTbl, 'migratedCount');
      insManifest.run(srcDb, srcTbl, srcPk, dstTbl, dstPk, kind);
    };
    const recordTombstoned = (srcDb, srcTbl, srcPk) => {
      bumpStat(srcDb, srcTbl, 'sourceCount');
      bumpStat(srcDb, srcTbl, 'tombstonedCount');
      insManifest.run(srcDb, srcTbl, srcPk, '__tombstoned__', srcPk, 'TOMBSTONED_BY_AUTHORITY');
    };
    const recordQuarantined = (srcDb, srcTbl, srcPk, reason, rawObj) => {
      bumpStat(srcDb, srcTbl, 'sourceCount');
      bumpStat(srcDb, srcTbl, 'quarantinedCount');
      const digest = sha256Hex(JSON.stringify(rawObj));
      insManifest.run(srcDb, srcTbl, srcPk, '__quarantined__', srcPk, `QUARANTINED:${reason}`);
      insQuarantine.run(srcDb, srcTbl, srcPk, reason, digest);
      quarantinedOrphans.push({ sourceDb: srcDb, sourceTable: srcTbl, sourcePk: srcPk, reason, payloadSha256: digest });
    };

    for (const [dbLabel, tblName, pkCols] of TRANSIENT_TABLES) {
      const dbRef = dbLabel === 'ownclass.db' ? mainRo : dbLabel === 'ownclass.annotation.db' ? annRo : cogRo;
      let count = 0;
      for (const _row of paginateByPk(dbRef, tblName, pkCols, pageSize)) count += 1;
      if (count > 0) {
        bumpStat(dbLabel, tblName, 'sourceCount', count);
        bumpStat(dbLabel, tblName, 'discardedTransientCount', count);
      }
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

    let bidirectionalDiffCount = 0;
    for (const st of tableStats.values()) {
      const accounted = st.migratedCount + st.tombstonedCount + st.quarantinedCount + st.discardedTransientCount;
      if (accounted !== st.sourceCount) bidirectionalDiffCount += Math.abs(st.sourceCount - accounted);
    }
    if (bidirectionalDiffCount !== 0) failMigration('BIDIRECTIONAL_MANIFEST_DIFF', `diff=${bidirectionalDiffCount}`);

    const totalManifestRows = Number(wsDb.prepare('SELECT COUNT(*) AS n FROM migration_pk_manifest').get()?.n ?? 0);
    const pkMappings =
      totalManifestRows <= 2_500
        ? wsDb.prepare('SELECT * FROM migration_pk_manifest ORDER BY source_db, source_table, source_pk').all()
        : [];

    wsDb.pragma('wal_checkpoint(TRUNCATE)');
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
      tables: [...tableStats.values()].sort((a, b) => `${a.sourceDb}.${a.sourceTable}`.localeCompare(`${b.sourceDb}.${b.sourceTable}`)),
      quarantinedOrphans,
      integrity: {
        pragmaIntegrityCheck: integrityVal,
        pragmaForeignKeyCheckCount: fkViolations.length,
        erasureGateClosed: true,
        bidirectionalDiffCount,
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
    process.stdout.write(`${JSON.stringify({ ok: true, dryRun: report.dryRun, peakRssMb: report.peakRssMb, totalManifestRows: report.integrity.totalManifestRows, quarantinedCount: report.quarantinedOrphans.length })}\n`);
  } catch (err) {
    process.stderr.write(`${JSON.stringify({ ok: false, code: err?.code ?? 'MIGRATION_ERROR', message: err instanceof Error ? err.message : String(err) })}\n`);
    process.exitCode = 1;
  }
}
