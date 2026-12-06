import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { preflightLegacyAssets, verifyLegacyAssets } from './migrate-v2-assets.mjs';
import { readLegacyAssignmentIds } from './migrate-v2-legacy-codecs.mjs';
import { collectLegacyExpectations, runSemanticAuditInProcess } from './migrate-v2-semantic.mjs';

function directoryLocations(directory) {
  const root = path.parse(directory).root;
  let resolved = fs.realpathSync.native(root);
  const entries = [resolved];
  for (const part of directory.slice(root.length).split(path.sep).filter(Boolean)) {
    const entry = path.join(resolved, part);
    entries.push(entry);
    try {
      resolved = fs.realpathSync.native(entry);
    } catch (error) {
      // Keep the unresolved suffix of a new path, but fail closed on dangling links.
      if (error.code !== 'ENOENT' || fs.lstatSync(entry, { throwIfNoEntry: false })) throw error;
      resolved = entry;
    }
  }
  entries.push(resolved);
  return { resolved, entries };
}

function isWithin(root, entry) {
  const relative = path.relative(root, entry);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function assertSeparateMigrationDirectories(source, target) {
  const sourcePath = directoryLocations(path.resolve(source));
  const targetPath = directoryLocations(path.resolve(target));
  // Check both the resolved directories and the entries traversed to reach them.
  // Removing a target link can affect a source path even if its referent is elsewhere.
  if (targetPath.entries.some((entry) => isWithin(sourcePath.resolved, entry))
      || sourcePath.entries.some((entry) => isWithin(targetPath.resolved, entry))) {
    throw new Error('--target must be a separate directory from --source; the paths must not overlap.');
  }
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function copyTreeVerified(sourceDir, targetDir, verifyOnly = false) {
  const result = { fileCount: 0, totalBytes: 0, verified: 0, mismatches: [] };
  if (!fs.existsSync(sourceDir)) return result;

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const srcPath = path.join(dir, entry.name);
      const rel = path.relative(sourceDir, srcPath);
      const dstPath = path.join(targetDir, rel);
      if (entry.isDirectory()) {
        if (!verifyOnly) fs.mkdirSync(dstPath, { recursive: true });
        walk(srcPath);
      } else if (entry.isFile()) {
        const bytes = fs.readFileSync(srcPath);
        const srcHash = sha256Hex(bytes);
        if (!verifyOnly) {
          fs.mkdirSync(path.dirname(dstPath), { recursive: true });
          fs.writeFileSync(dstPath, bytes);
        }
        const dstHash = fs.existsSync(dstPath) ? sha256Hex(fs.readFileSync(dstPath)) : null;
        result.fileCount += 1;
        result.totalBytes += bytes.length;
        if (srcHash === dstHash) result.verified += 1;
        else result.mismatches.push(rel);
      }
    }
  }

  walk(sourceDir);
  return result;
}

export function hasTable(db, tableName) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName));
}

export function inspectTransport(v2, v3db, lessonSupportCourseItemsAdded, blobStats, sharedStats, coordinates, quarantinedAttempts = []) {
  const count = (db, sql) => db.prepare(sql).get().c;
  const sourceAttempts = v2.prepare(`SELECT a.id,a.student_id,a.started_at, EXISTS(SELECT 1 FROM responses q WHERE q.attempt_id=a.id) AS frozen
    FROM attempts a`).all();
  const targetRuns = v3db.prepare(`SELECT h.namespace_id,h.run_id,h.student_id,h.started_at,r.learner_id,r.spec_id
    FROM host_learning_attempts h LEFT JOIN runs r USING (run_id, namespace_id)`).all();
  const targetByScope = new Map(targetRuns.map((row) => [JSON.stringify([row.namespace_id, row.run_id]), row]));
  const quarantine = new Set(quarantinedAttempts);
  const claimedRuns = new Set();
  let sourceQuarantine = 0;
  const attemptRowsMatch = sourceAttempts.map((source) => {
    const mapped = Object.hasOwn(coordinates, source.id) ? coordinates[source.id] : undefined;
    if (quarantine.has(source.id)) {
      sourceQuarantine += 1;
      return mapped === undefined;
    }
    if (!mapped) return false;
    const id = JSON.stringify([mapped.namespaceId, mapped.runId]);
    const target = targetByScope.get(id);
    if (!target || claimedRuns.has(id) || source.student_id !== target.student_id || source.student_id !== target.learner_id
      || (source.started_at && source.started_at !== target.started_at)
      || (source.frozen && target.spec_id !== `v2_frozen_${sha256Hex(JSON.stringify([mapped.namespaceId, source.id]))}`)) return false;
    claimedRuns.add(id);
    return true;
  }).every(Boolean);
  const assignmentIds = readLegacyAssignmentIds(v2);
  const legacyAssignmentIds = [...assignmentIds].filter(([sourceId, assignmentId]) => sourceId !== assignmentId)
    .map(([sourceId, assignmentId]) => ({ sourceId, assignmentId }));
  const storedAssignmentIds = hasTable(v3db, 'host_legacy_assignment_ids')
    ? v3db.prepare(`SELECT legacy.source_id, legacy.assignment_id, a.id AS matched_assignment_id
        FROM host_legacy_assignment_ids legacy LEFT JOIN host_assignments a
        ON a.namespace_id=legacy.namespace_id AND a.id=legacy.assignment_id`).all()
    : [];
  const remappedIds = new Map(legacyAssignmentIds.map(({ sourceId, assignmentId }) => [sourceId, assignmentId]));
  const assignmentIdsMatch = storedAssignmentIds.length === remappedIds.size
    && storedAssignmentIds.every((row) => row.matched_assignment_id === row.assignment_id && remappedIds.get(row.source_id) === row.assignment_id);
  const checks = [
    { entity: 'teachers', source: count(v2, 'SELECT COUNT(*) AS c FROM teachers'), target: count(v3db, "SELECT COUNT(*) AS c FROM host_accounts WHERE role='teacher'") },
    { entity: 'students', source: count(v2, 'SELECT COUNT(*) AS c FROM students'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_students') },
    { entity: 'library_folders', source: count(v2, 'SELECT COUNT(*) AS c FROM library_folders'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_library_folders') },
    { entity: 'courses', source: count(v2, 'SELECT COUNT(*) AS c FROM courses'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_courses') },
    { entity: 'course_members', source: count(v2, 'SELECT COUNT(*) AS c FROM course_students'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_course_members') },
    { entity: 'lectures', source: count(v2, 'SELECT COUNT(*) AS c FROM lectures'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_library_lectures') },
    { entity: 'units', source: count(v2, 'SELECT COUNT(*) AS c FROM units'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_library_units') },
    { entity: 'course_items (+lesson_unit_refs)', source: count(v2, 'SELECT COUNT(*) AS c FROM course_items') + lessonSupportCourseItemsAdded, target: count(v3db, 'SELECT COUNT(*) AS c FROM host_course_items') },
    { entity: 'assignments', source: count(v2, 'SELECT COUNT(*) AS c FROM assignments'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_assignments') },
    { entity: 'legacy_assignment_ids', source: remappedIds.size, target: storedAssignmentIds.length, match: assignmentIdsMatch },
    { entity: 'attempts -> runs', source: sourceAttempts.length, target: targetRuns.length, quarantined: sourceQuarantine,
      match: attemptRowsMatch && sourceQuarantine === quarantinedAttempts.length && claimedRuns.size === targetRuns.length
        && Object.keys(coordinates).length === claimedRuns.size },
    { entity: 'active_memos', source: count(v2, 'SELECT COUNT(*) AS c FROM memos WHERE deleted_at IS NULL'), target: count(v3db, 'SELECT COUNT(*) AS c FROM host_memos') },
    { entity: 'memo_shares', source: hasTable(v2, 'memo_shares') ? count(v2, 'SELECT COUNT(*) AS c FROM memo_shares') : 0, target: count(v3db, 'SELECT COUNT(*) AS c FROM host_memo_shares') },
    { entity: 'blobs_sha256_verified', source: blobStats.fileCount, target: blobStats.verified },
    { entity: 'shared_files_sha256_verified', source: sharedStats.fileCount, target: sharedStats.verified },
  ].map((row) => ({ ...row, match: row.match ?? (row.source === row.target) }));

  const allMatched = checks.every((c) => c.match);
  const integrity = v3db.pragma('integrity_check');
  return { checks, legacyAssignmentIds, sqliteIntegrityCheck: integrity,
    transport: { complete: allMatched && integrity.every((row) => row.integrity_check === 'ok') } };
}

export async function emitReconciliation(report, sourceDb, source, target, coordinates, printReport = true, io = null) {
  let semantic;
  try {
    const expected = collectLegacyExpectations(sourceDb, source, coordinates, hasTable);
    sourceDb.close();
    semantic = await runSemanticAuditInProcess(target, expected, report.migratedAt);
  } catch (error) {
    semantic = { consistent: false, categories: {}, differences: [
      { category: 'audit', status: 'failed', reason: error instanceof Error ? error.message : String(error), blocking: true },
    ] };
  }
  const status = !report.transport.complete || semantic.differences.some((d) => d.status === 'failed') ? 'MISMATCH_FOUND'
    : report.needsReview.length > 0 || !semantic.consistent ? 'NEEDS_REVIEW' : 'VERIFIED_PASS';
  const output = { ...report, status, semantic, coordinates };
  const serialized = JSON.stringify(output, null, 2) + '\n';
  const reportPath = path.join(target, 'migration-reconciliation.json');
  const temporary = `${reportPath}.${crypto.randomUUID()}.tmp`;
  try { fs.writeFileSync(temporary, serialized, { flag: 'wx', mode: 0o600 }); fs.renameSync(temporary, reportPath); }
  finally { fs.rmSync(temporary, { force: true }); }
  if (io) io.report = output;
  if (printReport) (io ? io.stdout.push(serialized) : process.stdout.write(serialized));
  if (!io && status !== 'VERIFIED_PASS') process.exitCode = 1;
  return status;
}

function recoverPublication(destination, swap, targetKey) {
  const journal = fs.lstatSync(swap, { throwIfNoEntry: false });
  if (!journal) return;
  if (!journal.isDirectory()) throw new Error(`Invalid migration journal: ${swap}`);
  const receipt = path.join(swap, 'target');
  if (!fs.existsSync(receipt)) {
    fs.rmdirSync(swap);
    return;
  }
  if (fs.readFileSync(receipt, 'utf8') !== targetKey) throw new Error(`Unrecognized migration journal: ${swap}`);
  const previous = path.join(swap, 'previous');
  if (fs.lstatSync(previous, { throwIfNoEntry: false })) {
    if (fs.lstatSync(destination, { throwIfNoEntry: false })) fs.rmSync(previous, { recursive: true });
    else fs.renameSync(previous, destination);
  }
  fs.rmSync(path.join(swap, 'next'), { recursive: true, force: true });
  fs.rmSync(path.join(swap, 'source-snapshot'), { recursive: true, force: true });
  fs.unlinkSync(receipt);
  fs.rmdirSync(swap);
}

async function verifyExistingTarget(source, target, snapDbPath, io) {
  const previous = JSON.parse(fs.readFileSync(path.join(target, 'migration-reconciliation.json'), 'utf8'));
  if (previous.sourceDir !== source || previous.targetDir !== target || !previous.coordinates
    || !fs.existsSync(path.join(target, 'ownclass.db'))) {
    throw new Error('Verification requires the same source and a previously migrated destination.');
  }
  if (!process.env['OWNCLASS_SECRET_KEY']) {
    process.env['OWNCLASS_SECRET_KEY'] = fs.readFileSync(path.join(target, 'secret.key'), 'utf8').trim();
  }
  const database = new Database(snapDbPath);
  try {
    const blobStats = copyTreeVerified(path.join(source, 'blobs'), path.join(target, 'blobs'), true);
    const sharedStats = copyTreeVerified(path.join(source, 'shared'), path.join(target, 'shared'), true);
    const destinationDb = new Database(path.join(target, 'ownclass.db'), { readonly: true, fileMustExist: true });
    let inspection, assetMigration;
    try {
      inspection = inspectTransport(database, destinationDb, previous.lessonSupportCourseItemsAdded, blobStats, sharedStats, previous.coordinates, previous.quarantinedAttempts);
      assetMigration = verifyLegacyAssets(database, destinationDb, target, previous.assetMigration);
      inspection.transport.complete &&= assetMigration.verification.complete;
    } finally { destinationDb.close(); }
    return await emitReconciliation({ ...previous, ...inspection, assetMigration, blobStats, sharedStats }, database, source, target, previous.coordinates, true, io);
  } finally { if (database.open) database.close(); }
}

async function runMigration(source, destination, force, verifyTarget, swap, targetKey, io, migrateLiveSnapshot) {
  const checkDestination = () => {
    if (!force && fs.existsSync(destination) && fs.readdirSync(destination).length > 0) {
      throw new Error(`Target directory is not empty: ${destination} (pass --force to overwrite)`);
    }
  };
  if (!verifyTarget) checkDestination();
  const snapDir = verifyTarget ? fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-v2-snap-')) : path.join(swap, 'source-snapshot');
  try {
    if (!verifyTarget) {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.mkdirSync(swap, { mode: 0o700 });
      fs.writeFileSync(path.join(swap, 'target'), targetKey, { flag: 'wx', mode: 0o600, flush: true });
      fs.mkdirSync(snapDir);
    }
    const [snapDbPath, rawSourceDbPath] = [path.join(snapDir, 'tutor.db'), path.join(source, 'tutor.db')];
    fs.copyFileSync(rawSourceDbPath, snapDbPath);
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(rawSourceDbPath + suffix)) fs.copyFileSync(rawSourceDbPath + suffix, snapDbPath + suffix);
    }
    if (verifyTarget) return await verifyExistingTarget(source, destination, snapDbPath, io);

    const preflightDb = new Database(snapDbPath);
    let assetPreflight;
    try {
      const studentColumns = new Set(preflightDb.pragma('table_info(students)').map((column) => column.name));
      if (studentColumns.has('login_name') && studentColumns.has('password_hash')) {
        const collisions = preflightDb.prepare(`SELECT teacher_id, login_name, group_concat(id) AS student_ids FROM students
          WHERE login_name IS NOT NULL AND login_name<>'' AND password_hash IS NOT NULL AND password_hash<>''
          GROUP BY teacher_id,login_name HAVING COUNT(*)>1 ORDER BY teacher_id,login_name`).all();
        if (collisions.length) throw new Error(`Ambiguous student logins within teacher namespaces: ${JSON.stringify(collisions)}`);
      }
      assetPreflight = preflightLegacyAssets(preflightDb);
    } finally { preflightDb.close(); }
    if (assetPreflight.length) {
      const line = `Legacy asset preflight: ${JSON.stringify(assetPreflight)}\n`;
      io ? io.stderr.push(line) : process.stderr.write(line);
    }

    const stage = path.join(swap, 'next');
    fs.mkdirSync(stage);
    process.env.OWNCLASS_DATA_DIR = stage;
    const status = await migrateLiveSnapshot({ source, target: stage, destination, snapDbPath, assetPreflight, io });
    const report = fs.readFileSync(path.join(stage, 'migration-reconciliation.json'), 'utf8');
    if (status === 'MISMATCH_FOUND') { io ? io.stdout.push(report) : process.stdout.write(report); return status; }
    checkDestination();
    if (fs.existsSync(destination)) fs.renameSync(destination, path.join(swap, 'previous'));
    fs.renameSync(stage, destination);
    io ? io.stdout.push(report) : process.stdout.write(report);
    return status;
  } finally {
    if (verifyTarget) fs.rmSync(snapDir, { recursive: true, force: true });
    else recoverPublication(destination, swap, targetKey);
  }
}

export async function executeStagedMigration({ source, destination, force, verifyTarget, io = null, migrateLiveSnapshot }) {
  const rawSourceDbPath = path.join(source, 'tutor.db');
  if (!fs.existsSync(rawSourceDbPath)) throw new Error(`Source v2 database not found: ${rawSourceDbPath}`);
  assertSeparateMigrationDirectories(source, destination);
  const canonicalTarget = path.join(directoryLocations(path.dirname(destination)).resolved, path.basename(destination));
  const targetKey = sha256Hex(process.platform === 'win32' ? canonicalTarget.toLowerCase() : canonicalTarget);
  const swap = path.join(path.dirname(destination), `.migrate-staging-${targetKey}`);
  assertSeparateMigrationDirectories(source, swap);
  const lock = new Database(path.join(os.tmpdir(), `ownclass-migration-${targetKey}.lock.sqlite`));
  try {
    lock.exec('BEGIN IMMEDIATE');
    recoverPublication(destination, swap, targetKey);
    return await runMigration(source, destination, force, verifyTarget, swap, targetKey, io, migrateLiveSnapshot);
  } finally { if (lock.open) lock.close(); }
}
