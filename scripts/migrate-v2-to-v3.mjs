#!/usr/bin/env node
/**
 * OwnClass v2 (tutor.db + WAL + blobs/ + shared/) -> OwnClass v3 (4-DB + blobs/ + shared/)
 * Production-Grade Offline Migrator & Reconciler
 *
 * Usage:
 *   node scripts/migrate-v2-to-v3.mjs --source <v2_data_dir> --target <v3_data_dir> [--force | --verify-target]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createOwnClassV3Server } from '../apps/server/dist/v3-app.js';
import { restoreLegacyAssets } from './migrate-v2-assets.mjs';
import { migrateLegacyAttempts, migrateLegacyMemos } from './migrate-v2-attempts.mjs';
import { migrateLegacyCatalog } from './migrate-v2-catalog.mjs';
import {
  assertSeparateMigrationDirectories,
  copyTreeVerified,
  emitReconciliation,
  executeStagedMigration,
  inspectTransport,
} from './migrate-v2-staging.mjs';

export { assertSeparateMigrationDirectories };

function parseArgs(argv) {
  const args = { source: '', target: '', force: false, verifyTarget: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--source') args.source = argv[++i] ?? '';
    else if (token === '--target') args.target = argv[++i] ?? '';
    else if (token === '--force') args.force = true;
    else if (token === '--verify-target') args.verifyTarget = true;
  }
  if (!args.source || !args.target || (args.force && args.verifyTarget)) {
    process.stderr.write('Usage: node scripts/migrate-v2-to-v3.mjs --source <v2_data_dir> --target <v3_data_dir> [--force | --verify-target]\n');
    process.exit(2);
  }
  return {
    source: path.resolve(args.source),
    target: path.resolve(args.target),
    force: args.force,
    verifyTarget: args.verifyTarget,
  };
}

function resolveTargetSecretKey(source, target) {
  const srcKeyPath = path.join(source, 'secret.key');
  let secretKey = process.env['OWNCLASS_SECRET_KEY'];
  if (!secretKey && fs.existsSync(srcKeyPath)) {
    const rawKey = fs.readFileSync(srcKeyPath, 'utf8').trim();
    if (rawKey.length >= 32) {
      secretKey = rawKey;
      fs.writeFileSync(path.join(target, 'secret.key'), rawKey, { mode: 0o600 });
    }
  }
  if (!secretKey || secretKey.length < 32) {
    secretKey = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(target, 'secret.key'), secretKey, { mode: 0o600 });
  }
  process.env['OWNCLASS_SECRET_KEY'] = secretKey;
}

async function migrateLiveSnapshot({ source, target, destination, snapDbPath, assetPreflight, io = null }) {
  resolveTargetSecretKey(source, target);

  // Open staged snapshot (non-readonly on temp copy folds WAL frames into consistent reads)
  const v2 = new Database(snapDbPath);
  let currentSimIso = new Date().toISOString();
  let monoCounter = Date.now();
  const migrationClock = {
    nowIso: () => currentSimIso,
    monotonicMs: () => ++monoCounter,
  };
  const server = createOwnClassV3Server({
    databasePath: path.join(target, 'ownclass.db'),
    blobDir: path.join(target, 'blobs'),
    backupDir: path.join(target, 'backups'),
    sharedDir: path.join(target, 'shared'),
    clock: migrationClock,
  });
  if (io?.inProcess) {
    for (const d of [server.handle.app.kernel.store.db, server.authorityStore.db, server.annotationStore.db, server.cognitiveStore.db]) {
      if (d?.open && !d.readonly) d.pragma('synchronous = OFF');
    }
  }

  const v3db = server.handle.app.kernel.store.db;
  const authorityDb = server.authorityStore.db;
  const kernelStore = server.handle.app.kernel.store;
  const realPersist = kernelStore.persist.bind(kernelStore);
  let deferKernelPersist = true;
  kernelStore.persist = (eng, sub) => {
    if (!deferKernelPersist) realPersist(eng, sub);
  };
  const nowIso = new Date().toISOString();

  const upsertPref = v3db.prepare(
    `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  );

  let serverClosed = false;
  const warnings = [];
  const needsReview = [];
  const quarantinedAttempts = [];

  try {
    const catalog = await migrateLegacyCatalog({ v2, v3db, server, nowIso, upsertPref, warnings });
    const attemptStats = await migrateLegacyAttempts({
      v2,
      v3db,
      server,
      source,
      nowIso,
      setSimIso: (iso) => { currentSimIso = iso; },
      catalog,
      warnings,
      needsReview,
      quarantinedAttempts,
    });

    // Flush all Kernel ContentItems, CompiledSpecs, Runs, Attempts, Facts & Verdicts atomically in a single SQLite transaction
    server.ensureHostPrincipalsBound();
    deferKernelPersist = false;
    realPersist(server.handle.app.kernel.engine, server.handle.app.kernel.subsystems);

    const memoStats = migrateLegacyMemos({
      v2,
      v3db,
      authorityDb,
      server,
      nowIso,
      studentNs: catalog.studentNs,
      migratedPapers: attemptStats.migratedPapers,
    });

    const blobStats = copyTreeVerified(path.join(source, 'blobs'), path.join(target, 'blobs'));
    const sharedStats = copyTreeVerified(path.join(source, 'shared'), path.join(target, 'shared'));
    const assetMigration = await restoreLegacyAssets({
      sourceDb: v2,
      db: v3db,
      server,
      source,
      target,
      teacherNs: catalog.teacherNs,
      studentNs: catalog.studentNs,
      coordinates: attemptStats.coordinates,
      preflight: assetPreflight,
    });
    needsReview.push(...assetMigration.review);

    const report = {
      migratedAt: nowIso,
      sourceDir: source,
      targetDir: destination,
      ...inspectTransport(
        v2,
        v3db,
        catalog.lessonSupportCourseItemsAdded,
        blobStats,
        sharedStats,
        attemptStats.coordinates,
        quarantinedAttempts,
      ),
      quarantinedAttempts,
      assetMigration,
      needsReview,
      publishedUnitSpecs: catalog.publishedUnitSpecs,
      lessonSupportCourseItemsAdded: catalog.lessonSupportCourseItemsAdded,
      migratedRuns: attemptStats.migratedRuns,
      migratedAnsweredResponses: attemptStats.migratedAnsweredResponses,
      migratedManualVerdicts: attemptStats.migratedManualVerdicts,
      migratedMemos: memoStats.migratedMemos,
      migratedMemoShares: memoStats.migratedMemoShares,
      blobStats,
      sharedStats,
      warnings,
    };

    server.close();
    serverClosed = true;
    return await emitReconciliation(report, v2, source, target, attemptStats.coordinates, false, io);
  } finally {
    if (!serverClosed) server.close();
    if (v2.open) v2.close();
  }
}

export async function migrateV2ToV3InProcess({ source, target, force = false, verifyTarget = false } = {}) {
  if (!source || !target || (force && verifyTarget)) {
    return {
      status: 2,
      ok: false,
      signal: null,
      stdout: '',
      stderr: 'Usage: node scripts/migrate-v2-to-v3.mjs --source <v2_data_dir> --target <v3_data_dir> [--force | --verify-target]\n',
      report: null,
    };
  }
  const [hadData, prevData] = [Object.hasOwn(process.env, 'OWNCLASS_DATA_DIR'), process.env.OWNCLASS_DATA_DIR];
  const [hadSec, prevSec] = [Object.hasOwn(process.env, 'OWNCLASS_SECRET_KEY'), process.env.OWNCLASS_SECRET_KEY];
  const io = { inProcess: true, stdout: [], stderr: [], report: null };
  try {
    const migStatus = await executeStagedMigration({
      source: path.resolve(source),
      destination: path.resolve(target),
      force: Boolean(force),
      verifyTarget: Boolean(verifyTarget),
      io,
      migrateLiveSnapshot,
    });
    const stdout = io.stdout.join('');
    const code = migStatus === 'VERIFIED_PASS' ? 0 : 1;
    return {
      status: code,
      ok: code === 0,
      migrationStatus: migStatus,
      signal: null,
      stdout,
      stderr: io.stderr.join(''),
      report: io.report ?? (stdout ? JSON.parse(stdout) : null),
    };
  } catch (error) {
    const msg = error instanceof Error ? (error.stack || error.message) : String(error);
    return {
      status: 1,
      ok: false,
      migrationStatus: 'ERROR',
      signal: null,
      stdout: io.stdout.join(''),
      stderr: io.stderr.join('') + msg + '\n',
      report: null,
      error,
    };
  } finally {
    if (hadData) process.env.OWNCLASS_DATA_DIR = prevData; else delete process.env.OWNCLASS_DATA_DIR;
    if (hadSec) process.env.OWNCLASS_SECRET_KEY = prevSec; else delete process.env.OWNCLASS_SECRET_KEY;
  }
}

async function main() {
  const { source, target, force, verifyTarget } = parseArgs(process.argv.slice(2));
  await executeStagedMigration({ source, destination: target, force, verifyTarget, io: null, migrateLiveSnapshot });
}

if (import.meta.main ?? (process.argv[1] && import.meta.filename === path.resolve(process.argv[1]))) await main();
