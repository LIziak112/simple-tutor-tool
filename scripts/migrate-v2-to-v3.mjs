#!/usr/bin/env node
/**
 * OwnClass v2 (tutor.db + WAL + blobs/ + shared/) -> OwnClass v3 (4-DB + blobs/ + shared/)
 * Production-Grade Offline Migrator & Reconciler
 *
 * Usage:
 *   node scripts/migrate-v2-to-v3.mjs --source <v2_data_dir> --target <v3_data_dir> [--force | --verify-target]
 *
 * Safety & fidelity guarantees:
 * - Zero source mutation: stages tutor.db (+ -wal/-shm if present) in a temporary snapshot directory
 *   before opening so --source files and WAL frames remain 100% byte-identical.
 * - Handles v2 composite PKs `(teacher_id, id)` on `units` and `questions` without cross-teacher collisions.
 * - Wraps legacy `lectures`/`lessons` with canonical v3 YAML frontmatter, preserves lesson-unit links,
 *   creates hidden course lesson-unit support rows, and records `host_content_lesson_supersessions`.
 * - Compiles assignments via canonical `assignmentPreset(false/true)` with `host_assignment_question_origins`,
 *   with immutable per-paper specs for historical runs.
 * - Separates preserved drafts, authenticated delivery replay, and explicitly recorded historical verdicts.
 * - Copies both `blobs/` and `shared/` verbatim with SHA-256 verification, migrates `memo_shares` & `app_settings`,
 *   and writes `<target>/migration-reconciliation.json`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { computeJcsDigest } from '@learning-kernel/core';
import { lintDocument } from '@tutor/md-dsl';
import { ATTEMPT_TIME_UP_GRACE_SEC, courseOrderSchema, questionPublicSchema, selfReviewRecordSchema, teacherPracticeFeedbackSettingsSchema } from '@tutor/contract';
import { encryptSecret } from '../apps/server/dist/host-crypto-primitives.js';
import { HistoricalPaperError, publishHistoricalPaper } from './migrate-v2-history.mjs';
import { restoreLegacyRunFocus, restoreLegacyQuestionLearning } from '../apps/server/dist/host-question-learning.js';
import { recoverAnswerDraft } from '../apps/server/dist/host-answer-drafts.js';
import { createOwnClassV3Server } from '../apps/server/dist/v3-app.js';
import { assignmentPreset } from '../apps/server/dist/assignment-service.js';
import { collectLegacyExpectations, runSemanticAuditInProcess } from './migrate-v2-semantic.mjs';
import { makeLegacyInkEvidenceReaders, readLegacyAnnotation } from './migrate-v2-ink-evidence.mjs';
import { restoreSubmittedEvidence } from '../apps/server/dist/host-submitted-evidence.js';
import {
  decodeLegacyResponseAnswer, hasHandwritingOnlyAnswer, legacyResponseMetadata, planLegacyAssignmentIds, readLegacyAssignmentIds,
} from './migrate-v2-legacy-codecs.mjs';
import {
  makeLegacyUnitSourceReader, preflightLegacyAssets, restoreLegacyAssets, restoreLegacyMemoSource, verifyLegacyAssets,
} from './migrate-v2-assets.mjs';
import {
  hostMemoOwnerKeyHash,
  nextHostMemoOriginErasureSeq,
  recordActiveHostMemoClientKey,
  recordHostMemoOwnerSequenceAtLeast,
} from '../apps/server/dist/host-memo-store.js';

function parseArgs(argv) {
  const args = { source: '', target: '', force: false, verifyTarget: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--source') args.source = argv[++i] ?? '';
    else if (token === '--target') args.target = argv[++i] ?? '';
    else if (token === '--force') args.force = true;
    else if (token === '--verify-target') args.verifyTarget = true;
  }
  if (!args.source || !args.target || args.force && args.verifyTarget) {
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

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function namespaceForTeacher(teacherId) {
  return `ns_${teacherId.replace(/-/g, '').slice(0, 16)}`;
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function sanitizeFallbackStem(raw) {
  return String(raw || '历史迁移题目')
    .replaceAll('::::', ':::')
    .replace(/\[\[[^\]]*\]\]/g, '____')
    .replace(/^(\s*[-*+]\s*)\[[xX ]\]\s*/gm, '$1')
    .replace(/\[\[/g, '【')
    .replace(/\]\]/g, '】');
}

function yamlScalar(value) {
  return JSON.stringify(String(value ?? ''));
}

function ensureLectureFrontmatter(rawMd, kind, unitDecl) {
  const text = String(rawMd ?? '');
  if (text.trimStart().startsWith('---')) return text;
  if (kind === 'lesson') {
    return `---\nkind: lesson\nunit: ${yamlScalar(unitDecl || '未命名讲练')}\n---\n\n${text}`;
  }
  return `---\nkind: lecture\n---\n\n${text}`;
}

function copyTreeVerified(sourceDir, targetDir, verifyOnly = false) {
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

function hasTable(db, tableName) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName));
}

function historicalTiming(attempt) {
  const explicit = attempt.deadline_at;
  const limit = attempt.time_limit_sec;
  if (explicit == null && limit == null) return undefined;
  if (explicit == null && (!Number.isSafeInteger(limit) || limit <= 0)) throw new Error('Invalid historical time limit');
  const deadline = explicit == null ? Date.parse(attempt.started_at) + limit * 1000 : Date.parse(explicit);
  const grace = attempt.grace_period_sec ?? ATTEMPT_TIME_UP_GRACE_SEC;
  if (!Number.isFinite(deadline) || !Number.isSafeInteger(grace) || grace < 0) throw new Error('Invalid historical deadline or grace');
  return { mode: 'hard_deadline', fixedDeadlineAt: new Date(deadline).toISOString(), sharedClockScope: 'run', gracePeriodSeconds: grace };
}

async function publishAssignmentCompositeSpec(server, actor, assignmentId, units, perQuestion, revision = '1.0.0') {
  const specId = `assignment_${assignmentId}_${perQuestion ? 'instant' : 'blind'}_${revision.replaceAll('.', '_')}`;
  const compilerRes = server.handle.app.compilers.get('ownclass.md-dsl');
  if (!compilerRes.ok) throw new Error(compilerRes.error.message);
  const preset = assignmentPreset(perQuestion);
  const items = [];
  const nodes = [];
  const origins = [];

  for (let index = 0; index < units.length; index++) {
    const unit = units[index];
    const compiled = compilerRes.value.compile({
      namespaceId: actor.namespaceId,
      ownerPrincipalId: actor.principalId,
      specId: `${specId}_${index}`,
      specVersion: revision,
      source: unit.markdown,
      preset,
      nowIso: new Date().toISOString(),
    });
    if (!compiled.ok) throw new Error(`Assignment ${assignmentId} unit ${unit.v3UnitId} compile failed: ${compiled.error.message}`);
    const renameItem = (id) => `aq_${sha256Hex(`${specId}:${index}:${id}`)}`;
    const renameNode = (id) => `an_${sha256Hex(`${specId}:${index}:${id}`)}`;
    for (const item of compiled.value.items) {
      items.push({ ...item, itemId: renameItem(item.itemId) });
    }
    for (const node of compiled.value.spec.nodes) {
      const ref = node.slots.find((s) => s.itemRef)?.itemRef;
      const item = ref && compiled.value.items.find((it) => it.itemId === ref.itemId && it.version === ref.version);
      const mappedNodeId = renameNode(node.nodeId);
      if (item?.kind.startsWith('ownclass.question.')) {
        const qPub = questionPublicSchema.parse(item.publicPayload);
        origins.push({
          nodeId: mappedNodeId,
          unit,
          questionId: qPub.id,
          publicDigest: computeJcsDigest(item.publicPayload),
        });
      }
      nodes.push({
        ...node,
        nodeId: mappedNodeId,
        dependsOn: node.dependsOn.map(renameNode),
        materialRefs: node.materialRefs.map((r) => ({ ...r, itemId: renameItem(r.itemId) })),
        slots: node.slots.map((s) => ({
          ...s,
          ...(s.itemRef ? { itemRef: { ...s.itemRef, itemId: renameItem(s.itemRef.itemId) } } : {}),
        })),
      });
    }
  }

  for (const item of items) {
    const put = await server.handle.app.kernel.engine.putContentItem(actor, item);
    if (!put.ok && put.error.code !== 'IDEMPOTENCY_CONFLICT') throw new Error(put.error.message);
  }
  const reg = await server.handle.app.kernel.registerSpec(actor, {
    schemaVersion: 1,
    namespaceId: actor.namespaceId,
    specId,
    version: revision,
    ephemeral: false,
    nodes,
    defaultPolicies: preset.buildPolicies(),
    lockedPolicyKeys: preset.lockedPolicyKeys,
    startRunOverridableKeys: preset.startRunOverridableKeys,
    maxDisclosableAssetKeys: preset.maxDisclosableAssetKeys,
  });
  if (!reg.ok) throw new Error(reg.error.message);
  return { specId, origins };
}

function inspectTransport(v2, v3db, lessonSupportCourseItemsAdded, blobStats, sharedStats, coordinates, quarantinedAttempts = []) {
  const count = (db, sql) => db.prepare(sql).get().c;
  const sourceAttempts = v2.prepare(`SELECT a.id,a.student_id,a.started_at, EXISTS(SELECT 1 FROM responses q WHERE q.attempt_id=a.id) AS frozen
    FROM attempts a`).all();
  const targetRuns = v3db.prepare(`SELECT h.namespace_id,h.run_id,h.student_id,h.started_at,r.learner_id,r.spec_id
    FROM host_learning_attempts h LEFT JOIN runs r USING (run_id, namespace_id)`).all();
  const targetByScope = new Map(targetRuns.map(row => [JSON.stringify([row.namespace_id, row.run_id]), row]));
  const quarantine = new Set(quarantinedAttempts);
  const claimedRuns = new Set();
  let sourceQuarantine = 0;
  const attemptRowsMatch = sourceAttempts.map(source => {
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
    && storedAssignmentIds.every(row => row.matched_assignment_id === row.assignment_id && remappedIds.get(row.source_id) === row.assignment_id);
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
    transport: { complete: allMatched && integrity.every(row => row.integrity_check === 'ok') } };
}

async function emitReconciliation(report, sourceDb, source, target, coordinates, printReport = true, io = null) {
  let semantic;
  try {
    const expected = collectLegacyExpectations(sourceDb, source, coordinates, hasTable);
    sourceDb.close(); // Close source & migration DB handles before readback.
    semantic = await runSemanticAuditInProcess(target, expected, report.migratedAt);
  } catch (error) {
    semantic = { consistent: false, categories: {}, differences: [
      { category: 'audit', status: 'failed', reason: error instanceof Error ? error.message : String(error), blocking: true },
    ] };
  }
  const status = !report.transport.complete || semantic.differences.some(d => d.status === 'failed') ? 'MISMATCH_FOUND'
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

async function runLockedMigration(source, destination, force, verifyTarget, io = null) {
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
    return await runMigration(source, destination, force, verifyTarget, swap, targetKey, io);
  } finally { if (lock.open) lock.close(); }
}

export async function migrateV2ToV3InProcess({ source, target, force = false, verifyTarget = false } = {}) {
  if (!source || !target || (force && verifyTarget)) {
    return { status: 2, ok: false, signal: null, stdout: '', stderr: 'Usage: node scripts/migrate-v2-to-v3.mjs --source <v2_data_dir> --target <v3_data_dir> [--force | --verify-target]\n', report: null };
  }
  const [hadData, prevData] = [Object.hasOwn(process.env, 'OWNCLASS_DATA_DIR'), process.env.OWNCLASS_DATA_DIR];
  const [hadSec, prevSec] = [Object.hasOwn(process.env, 'OWNCLASS_SECRET_KEY'), process.env.OWNCLASS_SECRET_KEY];
  const io = { inProcess: true, stdout: [], stderr: [], report: null };
  try {
    const migStatus = await runLockedMigration(path.resolve(source), path.resolve(target), Boolean(force), Boolean(verifyTarget), io);
    const stdout = io.stdout.join('');
    const code = migStatus === 'VERIFIED_PASS' ? 0 : 1;
    return {
      status: code, ok: code === 0, migrationStatus: migStatus, signal: null,
      stdout, stderr: io.stderr.join(''), report: io.report ?? (stdout ? JSON.parse(stdout) : null),
    };
  } catch (error) {
    const msg = error instanceof Error ? (error.stack || error.message) : String(error);
    return { status: 1, ok: false, migrationStatus: 'ERROR', signal: null, stdout: io.stdout.join(''), stderr: io.stderr.join('') + msg + '\n', report: null, error };
  } finally {
    if (hadData) process.env.OWNCLASS_DATA_DIR = prevData; else delete process.env.OWNCLASS_DATA_DIR;
    if (hadSec) process.env.OWNCLASS_SECRET_KEY = prevSec; else delete process.env.OWNCLASS_SECRET_KEY;
  }
}

async function main() {
  const { source, target, force, verifyTarget } = parseArgs(process.argv.slice(2));
  await runLockedMigration(source, target, force, verifyTarget, null);
}

function recoverPublication(destination, swap, targetKey) {
  const journal = fs.lstatSync(swap, { throwIfNoEntry: false });
  if (!journal) return;
  if (!journal.isDirectory()) throw new Error(`Invalid migration journal: ${swap}`);
  const receipt = path.join(swap, 'target');
  if (!fs.existsSync(receipt)) {
    fs.rmdirSync(swap); // Only an empty journal can precede the receipt.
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

async function runMigration(source, destination, force, verifyTarget, swap, targetKey, io = null) {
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
    for (const suffix of ['-wal', '-shm']) if (fs.existsSync(rawSourceDbPath + suffix)) fs.copyFileSync(rawSourceDbPath + suffix, snapDbPath + suffix);
    if (verifyTarget) return await migrateSnapshot(source, destination, destination, snapDbPath, true, undefined, io);

    const preflightDb = new Database(snapDbPath);
    let assetPreflight;
    try {
      const studentColumns = new Set(preflightDb.pragma('table_info(students)').map(column => column.name));
      if (studentColumns.has('login_name') && studentColumns.has('password_hash')) {
        const collisions = preflightDb.prepare(`SELECT teacher_id, login_name, group_concat(id) AS student_ids FROM students
          WHERE login_name IS NOT NULL AND login_name<>'' AND password_hash IS NOT NULL AND password_hash<>''
          GROUP BY teacher_id,login_name HAVING COUNT(*)>1 ORDER BY teacher_id,login_name`).all();
        if (collisions.length) throw new Error(`Ambiguous student logins within teacher namespaces: ${JSON.stringify(collisions)}`);
      }
      assetPreflight = preflightLegacyAssets(preflightDb);
    } finally { preflightDb.close(); }
    if (assetPreflight.length) { const line = `Legacy asset preflight: ${JSON.stringify(assetPreflight)}\n`; io ? io.stderr.push(line) : process.stderr.write(line); }

    const stage = path.join(swap, 'next');
    fs.mkdirSync(stage);
    process.env.OWNCLASS_DATA_DIR = stage;
    const status = await migrateSnapshot(source, stage, destination, snapDbPath, false, assetPreflight, io);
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

async function migrateSnapshot(source, target, destination, snapDbPath, verifyTarget, assetPreflight, io = null) {
  if (verifyTarget) {
    const previous = JSON.parse(fs.readFileSync(path.join(target, 'migration-reconciliation.json'), 'utf8'));
    if (previous.sourceDir !== source || previous.targetDir !== target || !previous.coordinates
      || !fs.existsSync(path.join(target, 'ownclass.db'))) throw new Error('Verification requires the same source and a previously migrated destination.');
    if (!process.env['OWNCLASS_SECRET_KEY']) process.env['OWNCLASS_SECRET_KEY'] = fs.readFileSync(path.join(target, 'secret.key'), 'utf8').trim();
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

  // Preserve or generate secret key for the target v3 instance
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

  // Open staged snapshot (non-readonly on temp copy allows SQLite to cleanly fold WAL frames into consistent reads)
  const v2 = new Database(snapDbPath);
  let currentSimIso = new Date().toISOString();
  let monoCounter = Date.now();
  const migrationClock = {
    nowIso: () => currentSimIso,
    monotonicMs: () => ++monoCounter,
  };
  const server = createOwnClassV3Server({
    databasePath: path.join(target, 'ownclass.db'), blobDir: path.join(target, 'blobs'),
    backupDir: path.join(target, 'backups'), sharedDir: path.join(target, 'shared'), clock: migrationClock,
  });
  if (io?.inProcess) for (const d of [server.handle.app.kernel.store.db, server.authorityStore.db, server.annotationStore.db, server.cognitiveStore.db]) if (d?.open && !d.readonly) d.pragma('synchronous = OFF');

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

  const teacherNs = new Map();
  const studentNs = new Map();
  const lectureByTeacherAndId = new Map(); // `${teacherId}\0${lectureId}` -> lecture row + normalizedMarkdown
  const unitMeta = new Map(); // `${teacherId}\0${v2UnitId}` -> { v3UnitId, namespaceId, teacherId, specId, specVersion, title, topic, questionCount, markdown, deletedAt, lectureId }
  const unitsByLecture = new Map(); // `${teacherId}\0${lectureId}` -> array of unitMeta entries
  const assignmentMeta = new Map();
  const publishedCourseSpecs = new Set();
  const migratedPapers = new Map(); // Verified v2 attempt and frozen question coordinates
  const coordinates = Object.create(null);
  let serverClosed = false;
  const warnings = [];
  const needsReview = [];
  const quarantinedAttempts = [];
  let lessonSupportCourseItemsAdded = 0;

  try {
    // 0. System App Settings (`allowRegistration`, `personalInviteCode`)
    if (hasTable(v2, 'app_settings')) {
      const appSettingsRows = v2.prepare('SELECT key, value FROM app_settings').all();
      const sysSettings = { allowRegistration: true, personalInviteCode: null };
      for (const r of appSettingsRows) {
        if (r.key === 'allowRegistration') {
          sysSettings.allowRegistration = r.value !== 'false' && r.value !== '0';
        } else if (r.key === 'personalInviteCode' && r.value) {
          sysSettings.personalInviteCode = String(r.value);
        }
      }
      upsertPref.run('__system__', '__admin__', 'settings', JSON.stringify(sysSettings), nowIso);
    }

    // 1. Teachers
    const v2Teachers = v2.prepare('SELECT * FROM teachers ORDER BY created_at ASC').all();
    const namespaceCounts = new Map();
    for (const teacher of v2Teachers) {
      const prefix = namespaceForTeacher(teacher.id);
      namespaceCounts.set(prefix, (namespaceCounts.get(prefix) ?? 0) + 1);
    }
    const insertAccount = v3db.prepare(
      `INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at)
       VALUES (?, ?, 'teacher', ?, '', ?, ?, ?)`,
    );
    const insertAdmin = v3db.prepare('INSERT OR IGNORE INTO host_admin_accounts (account_id, granted_at) VALUES (?, ?)');
    const insertDisabled = v3db.prepare('INSERT OR IGNORE INTO host_disabled_accounts (account_id, disabled_at) VALUES (?, ?)');

    for (const t of v2Teachers) {
      const prefix = namespaceForTeacher(t.id);
      const ns = namespaceCounts.get(prefix) === 1 ? prefix : `ns_${sha256Hex(t.id)}`;
      teacherNs.set(t.id, ns);
      insertAccount.run(t.id, ns, t.login_name, t.password_hash, t.login_name, t.created_at || nowIso);
      if (t.is_admin) insertAdmin.run(t.id, t.created_at || nowIso);
      if (t.disabled_at) insertDisabled.run(t.id, t.disabled_at);
      if (t.account_kind) upsertPref.run(ns, t.id, 'account_kind', JSON.stringify(t.account_kind), nowIso);
      if (t.personal_student_id) upsertPref.run(ns, t.id, 'personal_student_id', JSON.stringify(t.personal_student_id), nowIso);
      if (t.api_token) {
        upsertPref.run(ns, t.id, 'api_token', JSON.stringify({ hash: sha256Hex(t.api_token), enc: encryptSecret(t.api_token), updatedAt: nowIso }), nowIso);
      }
      if (t.practice_feedback_policy != null || t.student_self_review_enabled != null) {
        const settings = teacherPracticeFeedbackSettingsSchema.parse({
          practiceFeedbackPolicy: t.practice_feedback_policy ?? null,
          studentSelfReviewEnabled: Boolean(t.student_self_review_enabled),
        });
        upsertPref.run(ns, '__ns__', 'practice_feedback', JSON.stringify(settings), nowIso);
      }
      if (t.capability_profile_json) {
        upsertPref.run(ns, t.id, 'capability_profile', t.capability_profile_json, nowIso);
        upsertPref.run(ns, '__ns__', 'capability_profile', t.capability_profile_json, nowIso);
      }
    }

    // 2. Students
    const v2Students = v2.prepare('SELECT * FROM students ORDER BY created_at ASC').all();
    const insertStudent = v3db.prepare(
      `INSERT INTO host_students (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertStudentPw = v3db.prepare(
      `INSERT INTO host_student_passwords (student_id, namespace_id, login_name, password_salt, password_hash, updated_at)
       VALUES (?, ?, ?, '', ?, ?)`,
    );
    for (const s of v2Students) {
      const ns = teacherNs.get(s.teacher_id);
      if (!ns) {
        warnings.push(`Student ${s.id} references missing teacher ${s.teacher_id}; skipped.`);
        continue;
      }
      studentNs.set(s.id, { namespaceId: ns, teacherId: s.teacher_id });
      const tokenHash = sha256Hex(s.link_token || crypto.randomUUID());
      insertStudent.run(s.id, ns, s.display_name, tokenHash, '2099-12-31T23:59:59.000Z', s.created_at || nowIso);
      if (s.login_name && s.password_hash) {
        insertStudentPw.run(s.id, ns, s.login_name, s.password_hash, s.created_at || nowIso);
      }
      const meta = {
        ...(s.login_name ? { loginName: s.login_name } : {}),
        linkEnabled: Boolean(s.link_enabled),
        passwordEnabled: Boolean(s.password_enabled),
        archived: Boolean(s.archived_at),
        ...(s.note ? { note: s.note } : {}),
      };
      upsertPref.run(ns, s.id, 'student_meta', JSON.stringify(meta), nowIso);
    }

    // 3. Library Folders
    const v2Folders = v2.prepare('SELECT * FROM library_folders ORDER BY "order" ASC, id ASC').all();
    const insertFolder = v3db.prepare(
      'INSERT INTO host_library_folders (id, namespace_id, name, sort_order, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    for (const f of v2Folders) {
      const ns = teacherNs.get(f.teacher_id);
      if (!ns) continue;
      insertFolder.run(f.id, ns, f.name, f.order ?? 0, f.created_at || nowIso);
    }

    // 4. Courses & Course Members
    const v2Courses = v2.prepare('SELECT * FROM courses ORDER BY "order" ASC, created_at ASC').all();
    const insertCourse = v3db.prepare(
      'INSERT INTO host_courses (course_id, namespace_id, title, description, created_at, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const courseInfo = new Map();
    for (const c of v2Courses) {
      const ns = teacherNs.get(c.teacher_id);
      if (!ns) continue;
      courseInfo.set(c.id, { namespaceId: ns, teacherId: c.teacher_id });
      insertCourse.run(c.id, ns, c.title, c.description ?? '', c.created_at || nowIso, courseOrderSchema.parse(c.order ?? 0));
      upsertPref.run(
        ns,
        c.id,
        'course_meta',
        JSON.stringify({
          archivedAt: c.archived_at ?? null,
          examType: c.exam_type ?? null,
          reviewTemplateId: c.review_template_id ?? null,
        }),
        nowIso,
      );
    }

    const v2Members = v2.prepare('SELECT * FROM course_students').all();
    const insertMember = v3db.prepare(
      'INSERT OR IGNORE INTO host_course_members (course_id, student_id, namespace_id, added_at) VALUES (?, ?, ?, ?)',
    );
    for (const m of v2Members) {
      const cInfo = courseInfo.get(m.course_id);
      if (!cInfo) continue;
      insertMember.run(m.course_id, m.student_id, cInfo.namespaceId, m.joined_at || nowIso);
    }

    // Pre-scan units by lecture so lessons get matching `unit:` frontmatter
    const allV2UnitsRaw = v2.prepare(
      'SELECT * FROM units ORDER BY CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END ASC, "order" ASC, updated_at DESC, id ASC',
    ).all();
    const preferredUnitDeclByLec = new Map();
    const buildUnitMarkdown = makeLegacyUnitSourceReader(v2, hasTable, q =>
      `::::question{id=${yamlScalar(q.id)} type=solve difficulty=${q.difficulty || 1}}\n${sanitizeFallbackStem(q.stem_md || '(无题干)')}\n::::`);

    for (const u of allV2UnitsRaw) {
      if (u.lecture_id) {
        const lk = `${u.teacher_id}\0${u.lecture_id}`;
        if (!preferredUnitDeclByLec.has(lk)) {
          preferredUnitDeclByLec.set(lk, u.title || u.id);
        }
      }
    }

    // 5. Lectures & Lessons
    const v2Lectures = v2.prepare('SELECT * FROM lectures ORDER BY "order" ASC, id ASC').all();
    const insertLecture = v3db.prepare(
      `INSERT INTO host_library_lectures (id, namespace_id, folder_id, kind, title, markdown, deleted_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const l of v2Lectures) {
      const ns = teacherNs.get(l.teacher_id);
      if (!ns) continue;
      const kind = l.kind === 'lesson' ? 'lesson' : 'lecture';
      const unitDecl = preferredUnitDeclByLec.get(`${l.teacher_id}\0${l.id}`) || l.title;
      const normalizedMd = ensureLectureFrontmatter(l.markdown ?? '', kind, unitDecl);
      insertLecture.run(l.id, ns, l.folder_id ?? null, kind, l.title, normalizedMd, l.deleted_at ?? null, l.updated_at || nowIso);
      lectureByTeacherAndId.set(`${l.teacher_id}\0${l.id}`, { ...l, kind, normalizedMd });
    }

    // 6. Units & Questions -> Compile & Publish through real Kernel
    const getActiveUnitQuestions = v2.prepare(
      'SELECT * FROM questions WHERE teacher_id = ? AND unit_id = ? AND deleted_at IS NULL ORDER BY "order" ASC, id ASC',
    );
    const getAllUnitQuestions = v2.prepare(
      'SELECT * FROM questions WHERE teacher_id = ? AND unit_id = ? ORDER BY "order" ASC, id ASC',
    );
    const insertUnit = v3db.prepare(
      `INSERT INTO host_library_units (id, namespace_id, folder_id, spec_id, spec_version, title, topic, question_count, markdown, deleted_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const upsertActiveImportKey = v3db.prepare(
      'INSERT OR REPLACE INTO host_content_import_keys (namespace_id, dsl_unit_id, library_unit_id) VALUES (?, ?, ?)',
    );
    const insertFallbackImportKey = v3db.prepare(
      'INSERT OR IGNORE INTO host_content_import_keys (namespace_id, dsl_unit_id, library_unit_id) VALUES (?, ?, ?)',
    );
    const insertLessonUnit = v3db.prepare(
      'INSERT OR IGNORE INTO host_content_lesson_units (namespace_id, lecture_id, unit_id) VALUES (?, ?, ?)',
    );
    const insertSupersession = v3db.prepare(
      'INSERT INTO host_content_lesson_supersessions (id, namespace_id, lecture_id, old_unit_id, new_unit_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );

    const usedV3UnitIds = new Set();
    let publishedUnitSpecs = 0;
    let unitVersionSeq = 0;

    for (const u of allV2UnitsRaw) {
      const ns = teacherNs.get(u.teacher_id);
      if (!ns) continue;

      let v3UnitId = u.id;
      if (usedV3UnitIds.has(v3UnitId)) {
        v3UnitId = `${u.id}__${ns.slice(3, 11)}`;
        warnings.push(`Resolved cross-teacher duplicate unit.id "${u.id}" (teacher=${u.teacher_id.slice(0, 8)}, deleted=${Boolean(u.deleted_at)}) -> "${v3UnitId}".`);
      }
      usedV3UnitIds.add(v3UnitId);

      let qs = getActiveUnitQuestions.all(u.teacher_id, u.id);
      let activeQuestionCount = qs.length;
      if (qs.length === 0 && u.deleted_at) {
        // Soft-deleted unit whose questions were also soft-deleted: retain historical questions for frozen spec replay
        qs = getAllUnitQuestions.all(u.teacher_id, u.id);
      }

      const linkedLec = u.lecture_id ? lectureByTeacherAndId.get(`${u.teacher_id}\0${u.lecture_id}`) : undefined;
      let markdown = buildUnitMarkdown(u, qs);

      // Preserve lectureTitle linkage for active lesson embedded units so CourseLearningService.linkedToLecture() is true
      if (linkedLec && linkedLec.kind === 'lesson' && !u.deleted_at) {
        const candidateLessonMd = ensureLectureFrontmatter(linkedLec.markdown ?? '', 'lesson', u.title || u.id);
        const linted = lintDocument(candidateLessonMd);
        if (!linted.issues.some((i) => i.level === 'error') && linted.parsed.units.length === 1) {
          markdown = candidateLessonMd;
          activeQuestionCount = linted.parsed.units[0].questions.length;
        }
      }

      unitVersionSeq += 1;
      const specId = `unit_${sha256Hex(`${u.teacher_id}\0${u.id}`).slice(0, 20)}`;
      const specVersion = `1.0.${unitVersionSeq}`;
      const teacherActor = {
        namespaceId: ns,
        principalId: u.teacher_id,
        principalKind: 'human',
        auditPurpose: 'v2-migration',
        hostMeta: { role: 'teacher' },
      };

      const pub = await server.handle.app.compileAndPublish(teacherActor, {
        documentKind: 'ownclass.md-dsl',
        specId,
        specVersion,
        presetId: 'instant_practice',
        source: markdown,
      });
      if (pub.ok) {
        publishedUnitSpecs += 1;
      } else {
        const fallbackMd = [
          '---',
          'kind: practice',
          `unit: ${yamlScalar(u.title || u.id)}`,
          '---',
          '',
          ...(qs.length > 0
            ? qs.map(
                (q, idx) =>
                  `::::question{id=${yamlScalar(q.id || `q${idx + 1}`)} type=solve difficulty=1}\n${sanitizeFallbackStem(q.stem_md)}\n::::\n`,
              )
            : ['::::question{id="q_empty_1" type=solve difficulty=1}\n历史已归档空单元占位\n::::\n']),
        ].join('\n');
        const retry = await server.handle.app.compileAndPublish(teacherActor, {
          documentKind: 'ownclass.md-dsl',
          specId,
          specVersion,
          presetId: 'instant_practice',
          source: fallbackMd,
        });
        if (retry.ok) {
          publishedUnitSpecs += 1;
          warnings.push(`Unit "${v3UnitId}" compiled via fallback DSL wrapper (${pub.error.message}).`);
        } else {
          warnings.push(`Unit "${v3UnitId}" failed Kernel publish: ${retry.error.message}`);
        }
      }

      insertUnit.run(
        v3UnitId,
        ns,
        u.folder_id ?? null,
        specId,
        specVersion,
        u.title,
        u.topic ?? '',
        u.deleted_at ? 0 : activeQuestionCount,
        markdown,
        u.deleted_at ?? null,
        u.updated_at || nowIso,
      );

      if (!u.deleted_at) {
        upsertActiveImportKey.run(ns, u.title || u.id, v3UnitId);
      } else {
        insertFallbackImportKey.run(ns, u.title || u.id, v3UnitId);
      }

      const meta = {
        v2UnitId: u.id,
        v3UnitId,
        namespaceId: ns,
        teacherId: u.teacher_id,
        specId,
        specVersion,
        title: u.title,
        topic: u.topic ?? '',
        questionCount: u.deleted_at ? 0 : activeQuestionCount,
        markdown,
        deletedAt: u.deleted_at ?? null,
        lectureId: u.lecture_id ?? null,
      };
      unitMeta.set(`${u.teacher_id}\0${u.id}`, meta);

      if (u.lecture_id) {
        const lk = `${u.teacher_id}\0${u.lecture_id}`;
        if (!unitsByLecture.has(lk)) unitsByLecture.set(lk, []);
        unitsByLecture.get(lk).push(meta);
        if (!u.deleted_at) {
          insertLessonUnit.run(ns, u.lecture_id, v3UnitId);
        }
      }
    }

    // Record lesson unit supersessions (`old_unit_id -> active_unit_id`) so historical drafts remain authorized
    for (const [lk, list] of unitsByLecture.entries()) {
      const lec = lectureByTeacherAndId.get(lk);
      if (!lec || lec.kind !== 'lesson') continue;
      const active = list.find((m) => !m.deletedAt);
      for (const item of list) {
        if (item.deletedAt) {
          insertSupersession.run(
            crypto.randomUUID(),
            item.namespaceId,
            lec.id,
            item.v3UnitId,
            active?.v3UnitId ?? null,
            item.deletedAt || nowIso,
          );
        }
      }
      // Also record lecture.id -> active.v3UnitId transition for early v2 lesson rows where unit_id equaled lecture.id
      if (active && !unitMeta.has(`${lec.teacher_id}\0${lec.id}`)) {
        insertSupersession.run(
          crypto.randomUUID(),
          active.namespaceId,
          lec.id,
          lec.id,
          active.v3UnitId,
          nowIso,
        );
      }
    }

    // 7. Course Items & Parent Hierarchy (+ hidden lesson-unit support rows required by CourseLearningService.lessonContext)
    const v2CourseItems = v2.prepare('SELECT * FROM course_items ORDER BY "order" ASC, id ASC').all();
    const insertCourseItem = v3db.prepare(
      `INSERT INTO host_course_items (id, course_id, namespace_id, item_type, ref_id, title, sort_order, visible, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const parentsByCourse = new Map();
    const maxOrderByCourse = new Map();
    const existingCourseUnits = new Set();

    for (const ci of v2CourseItems) {
      const cInfo = courseInfo.get(ci.course_id);
      if (!cInfo) continue;
      const { namespaceId: ns, teacherId } = cInfo;
      const itemType = ci.kind === 'section' || ci.kind === 'lecture' || ci.kind === 'unit' ? ci.kind : 'unit';
      let refId = ci.ref_id ?? '';
      if (itemType === 'unit' && refId) {
        refId = unitMeta.get(`${teacherId}\0${refId}`)?.v3UnitId ?? refId;
        existingCourseUnits.add(`${ci.course_id}\0${refId}`);
      }
      const orderVal = ci.order ?? 0;
      insertCourseItem.run(
        ci.id,
        ci.course_id,
        ns,
        itemType,
        refId,
        ci.title ?? '',
        orderVal,
        ci.visible ? 1 : 0,
        ci.created_at || nowIso,
      );
      if (ci.publish_at != null) {
        upsertPref.run(ns, ci.id, 'course_item_publish_at', JSON.stringify(new Date(ci.publish_at).toISOString()), nowIso);
      }
      maxOrderByCourse.set(ci.course_id, Math.max(maxOrderByCourse.get(ci.course_id) ?? -1, orderVal));
      if (!parentsByCourse.has(ci.course_id)) parentsByCourse.set(ci.course_id, {});
      parentsByCourse.get(ci.course_id)[ci.id] = ci.parent_id ?? null;
    }

    // Add hidden `visible = 0` support unit entries for lesson items in courses (matches ContentImportService.redirectLessonItems)
    for (const ci of v2CourseItems) {
      if (ci.kind !== 'lecture' || !ci.ref_id) continue;
      const cInfo = courseInfo.get(ci.course_id);
      if (!cInfo) continue;
      const { namespaceId: ns, teacherId } = cInfo;
      const lec = lectureByTeacherAndId.get(`${teacherId}\0${ci.ref_id}`);
      if (!lec || lec.kind !== 'lesson') continue;
      const linkedUnits = (unitsByLecture.get(`${teacherId}\0${lec.id}`) ?? []).filter((m) => !m.deletedAt && m.questionCount > 0);
      for (const u of linkedUnits) {
        const cuKey = `${ci.course_id}\0${u.v3UnitId}`;
        if (existingCourseUnits.has(cuKey)) continue;
        existingCourseUnits.add(cuKey);
        const hiddenId = crypto.randomUUID();
        const nextOrder = (maxOrderByCourse.get(ci.course_id) ?? -1) + 1;
        maxOrderByCourse.set(ci.course_id, nextOrder);
        insertCourseItem.run(hiddenId, ci.course_id, ns, 'unit', u.v3UnitId, u.title, nextOrder, 0, nowIso);
        if (!parentsByCourse.has(ci.course_id)) parentsByCourse.set(ci.course_id, {});
        parentsByCourse.get(ci.course_id)[hiddenId] = ci.parent_id ?? null;
        lessonSupportCourseItemsAdded += 1;
      }
    }

    for (const [cid, parentMap] of parentsByCourse.entries()) {
      const cInfo = courseInfo.get(cid);
      if (cInfo) upsertPref.run(cInfo.namespaceId, cid, 'course_item_parents', JSON.stringify(parentMap), nowIso);
    }

    // 8. Assignments (compile canonical blind + instant specs with question origins)
    const v2Assignments = v2.prepare('SELECT * FROM assignments ORDER BY created_at ASC').all();
    const assignmentIds = planLegacyAssignmentIds(v2Assignments);
    const v2AssignUnits = v2.prepare('SELECT * FROM assignment_units WHERE assignment_id = ? ORDER BY "order" ASC');
    const v2AssignStudents = v2.prepare('SELECT * FROM assignment_students WHERE assignment_id = ?');
    const insertAssign = v3db.prepare(
      `INSERT INTO host_assignments (id, namespace_id, course_id, unit_id, spec_id, spec_version, title, due_at, deleted_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    v3db.exec(`CREATE TABLE IF NOT EXISTS host_legacy_assignment_ids (
      namespace_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      assignment_id TEXT NOT NULL UNIQUE REFERENCES host_assignments(id),
      PRIMARY KEY(namespace_id, source_id)
    )`);
    const insertLegacyAssignmentId = v3db.prepare('INSERT INTO host_legacy_assignment_ids VALUES (?, ?, ?)');
    const insertAssignPolicy = v3db.prepare(
      `INSERT INTO host_assignment_policies (namespace_id, assignment_id, answer_release, allow_per_question_feedback, allow_redo)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const insertAssignUnit = v3db.prepare(
      `INSERT INTO host_assignment_units (namespace_id, assignment_id, unit_id, sort_order, title, question_count, markdown)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertAssignStudent = v3db.prepare(
      `INSERT INTO host_assignment_students (namespace_id, assignment_id, student_id, added_at, removed_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const insertAssignSpec = v3db.prepare(
      'INSERT OR IGNORE INTO host_assignment_specs (namespace_id, spec_id, assignment_id) VALUES (?, ?, ?)',
    );
    const insertAssignOrigin = v3db.prepare(
      `INSERT OR IGNORE INTO host_assignment_question_origins
       (namespace_id, spec_id, spec_version, node_id, unit_id, unit_title, question_id, source_spec_id, source_spec_version, source_revision, public_digest)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const a of v2Assignments) {
      const ns = teacherNs.get(a.teacher_id);
      if (!ns) continue;
      const assignmentId = assignmentIds.get(a.id);
      const auRows = v2AssignUnits.all(a.id);
      const resolvedUnits = [];
      for (const au of auRows) {
        const um = unitMeta.get(`${a.teacher_id}\0${au.unit_id}`);
        if (um) resolvedUnits.push({ ...um, sortOrder: au.order ?? resolvedUnits.length });
      }
      if (resolvedUnits.length === 0 && a.unit_id) {
        const um = unitMeta.get(`${a.teacher_id}\0${a.unit_id}`);
        if (um) resolvedUnits.push({ ...um, sortOrder: 0 });
      }

      const teacherActor = {
        namespaceId: ns,
        principalId: a.teacher_id,
        principalKind: 'human',
        auditPurpose: 'v2-migration-assignment',
        hostMeta: { role: 'teacher' },
      };

      const specVersion = '1.0.0';
      let blindSpecId = `assignment_${assignmentId}_blind_1_0_0`;
      let instantSpecId = `assignment_${assignmentId}_instant_1_0_0`;

      if (resolvedUnits.length > 0) {
        const blindPub = await publishAssignmentCompositeSpec(server, teacherActor, assignmentId, resolvedUnits, false, specVersion);
        const instantPub = await publishAssignmentCompositeSpec(server, teacherActor, assignmentId, resolvedUnits, true, specVersion);
        blindSpecId = blindPub.specId;
        instantSpecId = instantPub.specId;

        insertAssignSpec.run(ns, blindSpecId, assignmentId);
        insertAssignSpec.run(ns, instantSpecId, assignmentId);
        for (const pubRes of [blindPub, instantPub]) {
          for (const o of pubRes.origins) {
            insertAssignOrigin.run(
              ns,
              pubRes.specId,
              specVersion,
              o.nodeId,
              o.unit.v3UnitId,
              o.unit.title,
              o.questionId,
              o.unit.specId,
              o.unit.specVersion,
              sha256Hex(o.unit.markdown),
              o.publicDigest,
            );
          }
        }
      } else {
        const fallbackUnit = a.unit_id ? unitMeta.get(`${a.teacher_id}\0${a.unit_id}`) : undefined;
        blindSpecId = fallbackUnit?.specId ?? `unit_${sha256Hex(a.id).slice(0, 16)}`;
        instantSpecId = blindSpecId;
      }

      const primaryUnitId = resolvedUnits[0]?.v3UnitId ?? (a.unit_id ? (unitMeta.get(`${a.teacher_id}\0${a.unit_id}`)?.v3UnitId ?? a.unit_id) : null);
      const answerRelease = a.answer_release === 'after_due' ? 'after_due' : 'on_submit';

      insertAssign.run(
        assignmentId,
        ns,
        a.course_id ?? null,
        primaryUnitId,
        blindSpecId,
        specVersion,
        a.title,
        a.due_at ?? null,
        a.deleted_at ?? null,
        a.created_at || nowIso,
      );
      if (assignmentId !== a.id) insertLegacyAssignmentId.run(ns, a.id, assignmentId);
      insertAssignPolicy.run(
        ns,
        assignmentId,
        answerRelease,
        a.allow_per_question_feedback ? 1 : 0,
        a.allow_redo ? 1 : 0,
      );
      for (const u of resolvedUnits) {
        const liveCountRow = v3db.prepare('SELECT question_count FROM host_library_units WHERE namespace_id=? AND id=?').get(ns, u.v3UnitId);
        const qCount = liveCountRow?.question_count || lintDocument(u.markdown).parsed.units.reduce((acc, item) => acc + item.questions.length, 0);
        insertAssignUnit.run(ns, assignmentId, u.v3UnitId, u.sortOrder, u.title, qCount, u.markdown);
      }
      for (const asRow of v2AssignStudents.all(a.id)) {
        insertAssignStudent.run(ns, assignmentId, asRow.student_id, asRow.added_at || a.created_at || nowIso, asRow.removed_at ?? null);
      }
      assignmentMeta.set(a.id, {
        namespaceId: ns,
        assignmentId,
        teacherId: a.teacher_id,
        v3UnitId: primaryUnitId,
        blindSpecId,
        instantSpecId,
        specVersion,
        answerRelease,
      });
    }

    // 9. Restore historical papers through the same Kernel facts and draft storage used on readback.
    const legacyInk = makeLegacyInkEvidenceReaders(v2, source, hasTable);
    const v2Attempts = v2.prepare('SELECT * FROM attempts ORDER BY started_at ASC, id ASC').all();
    const getAttemptResponses = v2.prepare('SELECT * FROM responses WHERE attempt_id = ? ORDER BY rowid ASC');
    const insertLearningAttempt = v3db.prepare(
      `INSERT INTO host_learning_attempts (namespace_id, run_id, student_id, source_type, assignment_id, course_id, unit_id, started_at, submitted_at, attempt_no, feedback_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertCourseAttemptSrc = v3db.prepare(
      `INSERT OR IGNORE INTO host_course_attempt_sources (namespace_id, run_id, course_id, unit_id, lecture_id)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const insertWrongSource = v3db.prepare(
      `INSERT OR IGNORE INTO host_wrong_practice_sources
       (namespace_id, spec_id, node_id, question_key, unit_id, unit_title, source_revision, public_digest)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const usedAssignAttemptNos = new Map();
    let migratedRuns = 0;
    let migratedAnsweredResponses = 0;
    let migratedManualVerdicts = 0;

    for (const att of v2Attempts) {
      const stu = studentNs.get(att.student_id);
      if (!stu) {
        warnings.push(`Attempt ${att.id} references unknown student ${att.student_id}; skipped.`);
        continue;
      }
      const { namespaceId: ns, teacherId } = stu;
      const responses = getAttemptResponses.all(att.id);
      const isSubmitted = att.status === 'submitted' || att.status === 'graded' || att.submitted_at != null;
      if (isSubmitted && responses.length === 0) {
        quarantinedAttempts.push(att.id);
        needsReview.push({ attemptId: att.id, reason: 'Submitted legacy attempt has no frozen question rows' });
        continue;
      }
      const feedbackMode = att.feedback_mode === 'per_question' ? 'per_question' : 'after_attempt';

      const teacherActor = {
        namespaceId: ns,
        principalId: teacherId,
        principalKind: 'human',
        auditPurpose: 'v2-migration',
        hostMeta: { role: 'teacher' },
      };

      const v3SourceType = att.source_type === 'assignment' ? 'assignment' : att.source_type === 'wrong' ? 'wrong' : 'course';
      const am = v3SourceType === 'assignment' ? assignmentMeta.get(att.assignment_id) : undefined;
      if (v3SourceType === 'assignment' && am?.namespaceId !== ns) {
        needsReview.push({ attemptId: att.id, reason: 'Assignment identity was not found in the learner namespace' });
        continue;
      }
      const resolvedCourseId = att.course_id ?? null;
      let uInfo = att.unit_id ? unitMeta.get(`${teacherId}\0${att.unit_id}`) : undefined;
      if (!uInfo && att.lecture_id) {
        const units = unitsByLecture.get(`${teacherId}\0${att.lecture_id}`) ?? [];
        uInfo = units.find(u => !u.deletedAt) ?? units[0];
      }
      const resolvedUnitId = am?.v3UnitId ?? uInfo?.v3UnitId ?? null;
      const perQuestion = feedbackMode === 'per_question';
      let preset = assignmentPreset(perQuestion);
      if (v3SourceType !== 'assignment') {
        const resolved = server.handle.app.presets.get(perQuestion ? 'instant_practice' : 'timed_exam');
        if (!resolved.ok) throw new Error(resolved.error.message);
        preset = { ...resolved.value, startRunOverridableKeys: [...new Set([...resolved.value.startRunOverridableKeys, 'timing'])] };
      }
      let specId = (perQuestion ? am?.instantSpecId : am?.blindSpecId) ?? uInfo?.specId;
      let specVersion = am?.specVersion ?? uInfo?.specVersion;
      let paper;
      if (responses.length > 0) {
        const handwritingSlots = new Set(responses.filter(response => response.ink_id != null &&
          (!isSubmitted && response.submitted_at == null
            || hasHandwritingOnlyAnswer(response, decodeLegacyResponseAnswer(response.answer_json)))).map(response => response.id));
        try {
          paper = await publishHistoricalPaper(server.handle.app, teacherActor, att.id, responses, preset, att.unit_id ?? null, handwritingSlots);
        } catch (error) {
          if (!(error instanceof HistoricalPaperError)) throw error;
          quarantinedAttempts.push(att.id);
          for (const issue of error.issues) needsReview.push({ attemptId: att.id, ...issue });
          continue;
        }
        ({ specId, specVersion } = paper);
        for (const binding of paper.bindings.values()) {
          const boundUnit = binding.unitId ? unitMeta.get(`${teacherId}\0${binding.unitId}`) : undefined;
          const questionUnitId = boundUnit?.v3UnitId ?? binding.unitId;
          if (v3SourceType === 'wrong') {
            const identity = questionUnitId ? ['unit', questionUnitId, binding.questionId] : ['spec', specId, binding.nodeId];
            insertWrongSource.run(ns, specId, binding.nodeId, `source_${sha256Hex(JSON.stringify([ns, ...identity]))}`,
              questionUnitId, boundUnit?.title ?? null, binding.sourceRevision, binding.publicDigest);
          } else if (questionUnitId) {
            insertAssignOrigin.run(ns, specId, specVersion, binding.nodeId, questionUnitId, boundUnit?.title ?? questionUnitId,
              binding.questionId, null, null, binding.sourceRevision, binding.publicDigest);
          }
        }
        if (am) insertAssignSpec.run(ns, specId, am.assignmentId);
      } else if (uInfo && resolvedCourseId && !am && !perQuestion) {
        specId = `course_${sha256Hex(`${ns}:${resolvedCourseId}:${uInfo.v3UnitId}:${uInfo.specVersion}`)}`;
        if (!publishedCourseSpecs.has(`${ns}\0${specId}`)) {
          const published = await server.handle.app.compileAndPublish(teacherActor, {
            documentKind: 'ownclass.md-dsl', specId, specVersion, presetId: 'timed_exam', source: uInfo.markdown,
          });
          if (!published.ok) {
            needsReview.push({ attemptId: att.id, reason: published.error.message });
            continue;
          }
          publishedCourseSpecs.add(`${ns}\0${specId}`);
        }
      }
      if (!specId || !specVersion) {
        needsReview.push({ attemptId: att.id, reason: 'No source paper or unit could be identified' });
        continue;
      }

      const studentActor = {
        namespaceId: ns,
        principalId: att.student_id,
        learnerId: att.student_id,
        principalKind: 'human',
        auditPurpose: 'v2-migration',
        hostMeta: { role: 'student' },
      };
      let timing;
      try {
        timing = historicalTiming(att);
      } catch (error) {
        warnings.push(`Attempt ${att.id} timing needs review: ${error.message}`);
        continue;
      }
      currentSimIso = att.started_at || nowIso;
      const started = await server.handle.app.kernel.startRun({
        actor: studentActor,
        operationId: `mig_start_${sha256Hex(JSON.stringify([ns, att.id]))}`,
        spec: { kind: 'registered', specId, specVersion },
        ...(timing ? { policyOverrides: { timing } } : {}),
        hostAnchor: {
          containerType: v3SourceType,
          containerId: am?.assignmentId ?? (resolvedCourseId || att.id),
        },
      });
      if (!started.ok) {
        warnings.push(`Attempt ${att.id} startRun failed: ${started.error.message}`);
        continue;
      }

      const runId = started.value.run.runId;
      coordinates[att.id] = { namespaceId: ns, runId,
        nodes: Object.fromEntries([...paper?.bindings ?? []].map(([responseId, binding]) => [responseId, binding.nodeId])) };
      if (paper) migratedPapers.set(att.id, { owner: att.student_id, runId, bindings: paper.bindings });
      migratedRuns += 1;
      restoreLegacyRunFocus(v3db, ns, runId, att.active_sec);

      const annotationRows = legacyInk.annotationRows(att.id);
      const responsesById = new Map(responses.map(response => [response.id, response]));
      const annotationsByQuestionAndPhase = new Map();
      for (const row of annotationRows) {
        const key = JSON.stringify([row.question_id, row.phase]);
        const rows = annotationsByQuestionAndPhase.get(key) ?? [];
        rows.push(row);
        annotationsByQuestionAndPhase.set(key, rows);
      }
      for (const rows of annotationsByQuestionAndPhase.values()) {
        const [row] = rows;
        if (rows.length !== 1) {
          needsReview.push({ attemptId: att.id, questionId: row.question_id, reason: 'Multiple original annotation drafts for this question and phase' });
          continue;
        }
        const response = responsesById.get(row.question_revision_id);
        const binding = response && paper?.bindings.get(response.id);
        const restored = binding && row.question_id === binding.questionId ? readLegacyAnnotation(source, response, row) : null;
        if (!restored?.ok) {
          needsReview.push({ attemptId: att.id, questionId: row.question_id, annotationId: row.id,
            reason: restored?.reason ?? 'Annotation does not identify a uniquely mapped frozen response' });
          continue;
        }
        const { learnerOpaqueId } = started.value.run;
        const scopeKey = [ns, learnerOpaqueId, runId, binding.nodeId].join('|');
        server.annotationStore.restoreHistoricalAnnotation({ scopeKey, namespaceId: ns, learnerOpaqueId, runId, phase: row.phase,
          originErasureSeq: server.authorityStore.getLatestErasureSeq() + 1, evidence: restored.value });
      }

      const effectiveSubmittedAt = isSubmitted ? (att.submitted_at || att.frozen_at || att.last_activity_at || att.started_at || nowIso) : null;
      const sealed = new Set();
      const drafts = [];
      for (const r of responses) {
        const binding = paper.bindings.get(r.id);
        const { nodeId, slotId } = binding;
        restoreLegacyQuestionLearning(v3db, { namespaceId: ns, runId, nodeId }, {
          activeSec: r.active_sec, changeCount: r.change_count, studentFlag: r.student_flag, legacyMetadata: legacyResponseMetadata(r, legacyInk),
        });
        const answer = decodeLegacyResponseAnswer(r.answer_json);
        const submitted = r.submitted_at != null || (isSubmitted && !perQuestion);
        const recordedAt = r.submitted_at || effectiveSubmittedAt || att.last_activity_at || att.started_at || nowIso;
        const report = reason => needsReview.push({ attemptId: att.id, responseId: r.id, questionId: r.question_id, reason });
        if (!submitted && !isSubmitted) {
          const scratch = legacyInk.readScratchDraft(r);
          if (scratch?.ok) {
            const { learnerOpaqueId } = started.value.run;
            const { revision, document } = scratch.value;
            const saved = server.annotationStore.saveAnnotation({
              scopeKey: [ns, learnerOpaqueId, runId, nodeId, 'scratch'].join('|'),
              namespaceId: ns, runId, nodeId, learnerOpaqueId,
              originErasureSeq: server.authorityStore.getLatestErasureSeq() + 1,
              expectedRevision: revision - 1, initialRevision: revision - 1, payloadSchemaVersion: 1,
              mutationId: `mig_scratch_${sha256Hex(r.id)}`, draft: document, nowMs: Date.parse(recordedAt),
            });
            if (saved.status !== 'saved') report(`Scratch draft restore failed: ${saved.status}`);
          } else if (scratch) report(`Scratch draft needs review: ${scratch.reason}`);
          const handwriting = legacyInk.readHandwriting(r, null);
          if (handwriting?.ok) {
            currentSimIso = handwriting.savedAt ?? recordedAt;
            const frozenDraft = await server.handle.app.freezeArtifact(studentActor, 'ownclass.ink@1.0.0', handwriting.value);
            if (frozenDraft.ok) {
              drafts.push({ nodeId, slotId: `${slotId}__ink`, revision: handwriting.revision, recordedAt: currentSimIso,
                value: JSON.stringify({ kind: 'frozen_ink_draft_v1', ref: frozenDraft.value }), frozenInk: true });
            } else report(`Handwriting draft needs review: ${frozenDraft.error.message}`);
          } else if (handwriting) report(`Handwriting draft needs review: ${handwriting.reason}`);
        }
        if (answer.kind === 'unreadable') {
          report('Invalid saved answer');
          continue;
        }
        if (!submitted) {
          if (answer.value !== null) drafts.push({ nodeId, slotId, value: answer.value,
            revision: Number.isSafeInteger(r.answer_revision) && r.answer_revision > 0 ? r.answer_revision : 1, recordedAt });
          continue;
        }
        if (answer.kind === 'empty' && !hasHandwritingOnlyAnswer(r, answer)) {
          if (Number(r.answered) === 1) report('Submitted answer has neither text nor recorded handwriting');
          continue;
        }

        currentSimIso = recordedAt;
        const ink = legacyInk.readHandwriting(r, recordedAt);
        const freezeInk = () => ink?.ok ? server.handle.app.freezeArtifact(studentActor, 'ownclass.ink@1.0.0', ink.value) : undefined;
        let frozen;
        let payload;
        if (answer.kind === 'empty') {
          frozen = await freezeInk();
          if (!frozen?.ok) {
            report(`Submitted handwriting needs review: ${ink?.reason ?? frozen?.error.message}`);
            continue;
          }
          payload = { kind: 'artifact_ref', ref: frozen.value };
        } else {
          payload = { kind: 'scalar', value: answer.value };
        }
        const delivery = await server.handle.app.kernel.executeCommand(studentActor, {
          kind: 'submit_delivery', runId, nodeId, operationId: `mig_resp_${sha256Hex(r.id)}`,
          attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
          entries: [{ slotId, payload }],
        });
        if (!delivery.ok) {
          report(`${delivery.error.code}: ${delivery.error.message}`);
          continue;
        }
        if (payload.kind === 'scalar') frozen = await freezeInk();
        const inkUnverified = ink !== null && !frozen?.ok;
        const scratch = legacyInk.readScratch(r);
        if (inkUnverified) report(`Submitted handwriting needs review: ${ink.reason ?? frozen?.error.message}`);
        if (scratch.state === 'missing' && scratch.reason) report(`Sealed scratch needs review: ${scratch.reason}`);
        restoreSubmittedEvidence(v3db, { namespaceId: ns, runId, nodeId }, delivery.value.fact.factId,
          { scratch, ...(payload.kind === 'scalar' && frozen?.ok ? { ink: frozen.value } : {}), inkUnverified });
        sealed.add(nodeId);
        migratedAnsweredResponses += 1;
        const target = { scope: 'slot', deliveryId: delivery.value.fact.factId, slotId, unitId: `auto_${slotId}` };
        async function restoreVerdict(actor, lane, good, details = {}) {
          const verdict = await server.handle.app.kernel.executeCommand(actor, {
            kind: 'record_verdict', action: 'assert', runId, target, lane, expectedRevision: 'append_only',
            operationId: `mig_${lane}_${sha256Hex(r.id)}`, outcome: good ? 'correct' : 'incorrect', score: good ? 1 : 0,
            ...details,
          });
          if (!verdict.ok) report(`${lane}: ${verdict.error.code} ${verdict.error.message}`);
          return verdict.ok;
        }
        if (r.auto_correct === 0 || r.auto_correct === 1) {
          if (r.grading_policy === 'manual_only' || r.grading_policy === 'reference_self') {
            report('Stored automatic result conflicts with the frozen grading policy');
          } else {
            const historicalEvaluator = { ...teacherActor, principalId: 'host.legacy-evaluator', principalKind: 'system' };
            await restoreVerdict(historicalEvaluator, 'auto', r.auto_correct === 1);
          }
        }
        if (r.self_review_verdict != null) {
          const review = selfReviewRecordSchema.safeParse({
            verdict: r.self_review_verdict, at: r.self_review_at, revision: r.self_review_revision,
          });
          if (r.grading_policy === 'reference_self' && review.success && Number.isFinite(Date.parse(review.data.at))) {
            currentSimIso = review.data.at;
            await restoreVerdict(studentActor, 'self', review.data.verdict === 'correct', { grade: `legacy-self:${review.data.revision}` });
          } else {
            report('Invalid frozen self-review record');
          }
        }
        if (r.teacher_mark === 'correct' || r.teacher_mark === 'wrong') {
          currentSimIso = recordedAt;
          const details = typeof r.teacher_comment === 'string' && r.teacher_comment.length > 0 ? { rationale: r.teacher_comment } : {};
          if (await restoreVerdict(teacherActor, 'manual', r.teacher_mark === 'correct', details)) migratedManualVerdicts += 1;
        } else if (r.final_correct != null && r.final_correct !== r.auto_correct) {
          report('Final result has no matching automatic or teacher verdict');
        }
      }

      if (isSubmitted) {
        currentSimIso = effectiveSubmittedAt;
        const specNodes = paper?.nodes ?? [];
        for (const n of specNodes) {
          if (sealed.has(n.nodeId)) continue;
          if (n.completionRole !== 'required' && n.completionRole !== 'conditional_required') continue;
          const blank = await server.handle.app.kernel.executeCommand(studentActor, {
            kind: 'submit_delivery', runId, nodeId: n.nodeId, operationId: `mig_blk_${sha256Hex(`${att.id}:${n.nodeId}`)}`,
            attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
            entries: [{ slotId: n.slots[0].slotId, payload: { kind: 'explicit_blank' } }],
          });
          if (!blank.ok) needsReview.push({ attemptId: att.id, nodeId: n.nodeId, reason: blank.error.message });
          else {
            const original = responses.find(response => paper.bindings.get(response.id)?.nodeId === n.nodeId);
            if (original) restoreSubmittedEvidence(v3db, { namespaceId: ns, runId, nodeId: n.nodeId }, blank.value.fact.factId,
              { scratch: legacyInk.readScratch(original), inkUnverified: original.ink_id != null });
          }
        }
      }

      currentSimIso = nowIso;
      server.authorityStore.recordRunOriginErasureSeq({ ...started.value.run, nowMs: Date.now() });
      if (isSubmitted && am?.answerRelease !== 'after_due') {
        const policyActor = {
          namespaceId: ns,
          principalId: v3SourceType === 'assignment' ? 'host.assignment-policy' : 'host.course-policy',
          principalKind: 'system',
          auditPurpose: 'v2-migration-release',
          hostMeta: { role: 'assignment-policy' },
        };
        const curBoot = await server.handle.app.kernel.engine.getAuthorizedRunBootstrap(policyActor, runId);
        if (curBoot.ok && curBoot.value.view.summary === undefined) {
          await server.handle.app.kernel.executeCommand(policyActor, {
            kind: 'update_runtime_override',
            runId,
            operationId: `mig_rel_${sha256Hex(att.id).slice(0, 20)}`,
            expectedPolicyRevision: curBoot.value.view.policyRevision,
            patch: { reviewReleased: true },
          });
        }
      }

      let attemptNo = att.attempt_no ?? 1;
      if (am) {
        const aKey = `${ns}\0${att.student_id}\0${am.assignmentId}`;
        const usedSet = usedAssignAttemptNos.get(aKey) ?? new Set();
        while (usedSet.has(attemptNo)) attemptNo += 1;
        usedSet.add(attemptNo);
        usedAssignAttemptNos.set(aKey, usedSet);
      }

      insertLearningAttempt.run(
        ns,
        runId,
        att.student_id,
        v3SourceType,
        am?.assignmentId ?? null,
        resolvedCourseId,
        v3SourceType === 'wrong' ? null : resolvedUnitId,
        att.started_at || nowIso,
        effectiveSubmittedAt,
        attemptNo,
        feedbackMode,
      );

      for (const { nodeId, slotId, revision, value, recordedAt, frozenInk } of drafts) {
        recoverAnswerDraft(v3db, { namespaceId: ns, runId, nodeId, slotId }, { revision, value }, recordedAt, frozenInk);
      }

      // CRITICAL: host_course_attempt_sources is strictly for `lesson` attempts (both course_id & lecture_id required; pure course unit attempts MUST NOT have a row here)
      if (att.lecture_id && resolvedCourseId && resolvedUnitId) {
        insertCourseAttemptSrc.run(ns, runId, resolvedCourseId, resolvedUnitId, att.lecture_id);
      }
    }

    // Flush all Kernel ContentItems, CompiledSpecs, Runs, Attempts, Facts & Verdicts atomically in a single SQLite transaction
    deferKernelPersist = false;
    realPersist(server.handle.app.kernel.engine, server.handle.app.kernel.subsystems);

    // 10. Memos & Memo Shares (including media descriptors, runId anchor remapping & durability sequences)
    const v2Memos = v2.prepare('SELECT * FROM memos WHERE deleted_at IS NULL ORDER BY student_id ASC, seq ASC').all();
    const insertMemo = v3db.prepare(
      `INSERT INTO host_memos (memo_id, namespace_id, owner_principal_id, run_id, node_id, content, tags_json, created_at, memo_seq, origin_erasure_seq, recorded_at_utc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    let migratedMemos = 0;
    for (const m of v2Memos) {
      const stu = studentNs.get(m.student_id);
      if (!stu) continue;
      const ns = stu.namespaceId;
      const clientId = m.client_id || m.id;
      const ownerKeyHash = hostMemoOwnerKeyHash(ns, m.student_id);
      const originErasureSeq = nextHostMemoOriginErasureSeq(server.authorityStore.getLatestErasureSeq());
      const createdAt = m.created_at || nowIso;
      const recordedAt = m.recorded_at || createdAt;
      const { runId, nodeId, anchor, context, sourceUnavailable } = restoreLegacyMemoSource({
        owner: m.student_id,
        attemptId: m.anchor_attempt_id,
        anchor: safeJsonParse(m.anchor_json, null),
        context: safeJsonParse(m.context_json, null),
        papers: migratedPapers,
      });
      const tags = safeJsonParse(m.tags_json, []);
      const metadata = {
        clientId,
        seq: m.seq,
        parentMemoSeq: m.parent_memo_seq ?? null,
        context,
        deviceId: m.device_id ?? null,
        anchor,
        sourceUnavailable,
        tags: Array.isArray(tags) ? tags : [],
        source: m.source === 'agent' ? 'agent' : 'self',
        device: m.device || 'desktop',
        recordedAt,
        ...(m.kind !== 'text' && m.media_sha256 && m.media_format && m.media_bytes
          ? {
              memoMedia: {
                kind: m.kind,
                sha256: m.media_sha256,
                format: m.media_format,
                bytes: m.media_bytes,
                durationSec: m.kind === 'voice' ? (m.duration_sec ?? null) : null,
              },
            }
          : {}),
      };
      insertMemo.run(
        m.id,
        ns,
        m.student_id,
        runId,
        nodeId,
        m.text ?? '',
        JSON.stringify(metadata),
        createdAt,
        m.seq,
        originErasureSeq,
        recordedAt,
      );
      recordHostMemoOwnerSequenceAtLeast(v3db, ownerKeyHash, m.seq);
      recordActiveHostMemoClientKey(v3db, {
        clientId,
        ownerKeyHash,
        memoId: m.id,
        memoSeq: m.seq,
        originErasureSeq,
      });
      recordActiveHostMemoClientKey(authorityDb, {
        clientId,
        ownerKeyHash,
        memoId: m.id,
        memoSeq: m.seq,
        originErasureSeq,
      });
      recordHostMemoOwnerSequenceAtLeast(authorityDb, ownerKeyHash, m.seq);
      migratedMemos += 1;
    }

    let migratedMemoShares = 0;
    if (hasTable(v2, 'memo_shares')) {
      const insertMemoShare = v3db.prepare(
        `INSERT OR IGNORE INTO host_memo_shares (namespace_id, owner_principal_id, memo_id, teacher_id, shared_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const ms of v2.prepare('SELECT * FROM memo_shares').all()) {
        const stu = studentNs.get(ms.student_id);
        if (!stu) continue;
        insertMemoShare.run(stu.namespaceId, ms.student_id, ms.memo_id, ms.teacher_id, ms.created_at || nowIso);
        migratedMemoShares += 1;
      }
    }

    // 11. Copy all blobs/ and shared/ verbatim with SHA-256 verification
    const blobStats = copyTreeVerified(path.join(source, 'blobs'), path.join(target, 'blobs'));
    const sharedStats = copyTreeVerified(path.join(source, 'shared'), path.join(target, 'shared'));
    const assetMigration = await restoreLegacyAssets({ sourceDb: v2, db: v3db, server, source, target,
      teacherNs, studentNs, coordinates, preflight: assetPreflight });
    needsReview.push(...assetMigration.review);

    // 12. Post-migration reconciliation
    const report = {
      migratedAt: nowIso,
      sourceDir: source,
      targetDir: destination,
      ...inspectTransport(v2, v3db, lessonSupportCourseItemsAdded, blobStats, sharedStats, coordinates, quarantinedAttempts),
      quarantinedAttempts,
      assetMigration,
      needsReview,
      publishedUnitSpecs,
      lessonSupportCourseItemsAdded,
      migratedRuns,
      migratedAnsweredResponses,
      migratedManualVerdicts,
      migratedMemos,
      migratedMemoShares,
      blobStats,
      sharedStats,
      warnings,
    };

    server.close();
    serverClosed = true;
    return await emitReconciliation(report, v2, source, target, coordinates, false, io);
  } finally {
    if (!serverClosed) server.close();
    if (v2.open) v2.close();
  }
}

if (import.meta.main ?? (process.argv[1] && import.meta.filename === path.resolve(process.argv[1]))) await main();
