#!/usr/bin/env node
/**
 * OwnClass v2.2 `:8787` Production Cutover, Preflight, Cookie Smoke & 1-Minute Rollback Verifier (`ops/v22-cutover.mjs`)
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listen, restoreWithAuthority } from '../apps/server/v22/server.mjs';
import { cutoverLegacyAuthority } from '../packages/authority-store/v22/storage.mjs';
import { claimMigrationDirectory, preflightMigrationPaths } from '../scripts/v22-migration-paths.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);

export function computeDirectoryBytes(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) total += fs.statSync(full).size;
    }
  }
  return total;
}

export function verifyDiskHeadroom3x(sourceDir, targetParentDir, simulatedFreeBytes = null) {
  const sourceBytes = Math.max(1, computeDirectoryBytes(sourceDir));
  const requiredBytes = sourceBytes * 3;
  let freeBytes = simulatedFreeBytes;
  if (!Number.isFinite(freeBytes)) {
    fs.mkdirSync(targetParentDir, { recursive: true });
    const sfs = fs.statfsSync(targetParentDir);
    freeBytes = Number(sfs.bavail) * Number(sfs.bsize);
  }
  if (!(freeBytes > requiredBytes)) {
    const err = new Error(
      `INSUFFICIENT_DISK_3X: freeBytes=${freeBytes} must exceed 3x sourceBytes=${requiredBytes} (source=${sourceBytes})`,
    );
    err.code = 'INSUFFICIENT_DISK_3X';
    throw err;
  }
  return { ok: true, sourceBytes, requiredBytes, freeBytes, ratio: Number((freeBytes / sourceBytes).toFixed(2)) };
}

export function checkpointSourceDatabases(sourceDir) {
  const files = ['ownclass.db', 'ownclass.authority.db', 'ownclass.annotation.db', 'ownclass.cognitive.db'];
  const checkpoints = [];
  for (const name of files) {
    const abs = path.join(sourceDir, name);
    if (!fs.existsSync(abs)) continue;
    const db = new DatabaseSync(abs);
    try {
      const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      const busy = Number(row?.busy ?? 0);
      if (busy !== 0) {
        const err = new Error(`WAL_CHECKPOINT_BUSY:${name}:busy=${busy}`);
        err.code = 'WAL_CHECKPOINT_BUSY';
        throw err;
      }
      checkpoints.push({ file: name, busy, log: Number(row?.log ?? 0), checkpointed: Number(row?.checkpointed ?? 0) });
    } finally {
      db.close();
    }
    for (const ext of ['-wal', '-shm']) {
      if (fs.existsSync(abs + ext) && fs.statSync(abs + ext).size === 0) {
        fs.rmSync(abs + ext, { force: true });
      }
    }
  }
  return checkpoints;
}

export function assertPreGoLiveAuthorityUnpolluted(authorityDbPath) {
  const uri = `${pathToFileURL(path.resolve(authorityDbPath)).href}?mode=ro`;
  const db = new DatabaseSync(uri, { readOnly: true });
  try {
    const ddl =
      db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='erasure_ledger'").get()?.sql ?? '';
    const appId = db.prepare('PRAGMA application_id').get()?.application_id ?? 0;
    const newScopeCount =
      db.prepare("SELECT COUNT(*) AS c FROM erasure_ledger WHERE scope_kind NOT IN ('run','subject')").get()?.c ?? 0;
    if (appId !== 0 || newScopeCount > 0 || ddl.includes("'entity'") || ddl.includes("'space'")) {
      const err = new Error(
        `AUTHORITY_ENUM_POLLUTED_PRE_GOLIVE: appId=${appId}, newScopeCount=${newScopeCount}`,
      );
      err.code = 'AUTHORITY_ENUM_POLLUTED_PRE_GOLIVE';
      throw err;
    }
    return { ok: true, applicationId: appId, newScopeCount };
  } finally {
    db.close();
  }
}

function enforceOwnerAsRoot(ownerSpec, paths) {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0 || !ownerSpec) return;
  for (const p of paths) {
    if (p && fs.existsSync(p)) {
      spawnSync('chown', ['-R', ownerSpec, p], { stdio: 'ignore' });
    }
  }
}

export function verifyPosixOwnership(targetDir, expectedOwner = 'tutor:tutor', strict = false) {
  const st = fs.statSync(targetDir);
  const actualUidGid = `${st.uid}:${st.gid}`;
  if (!strict) {
    return { ok: true, mode: 'advisory_non_root', expectedOwner, actualUidGid };
  }
  let resolvedExpected = expectedOwner;
  try {
    const passwd = fs.existsSync('/etc/passwd') ? fs.readFileSync('/etc/passwd', 'utf8') : '';
    const group = fs.existsSync('/etc/group') ? fs.readFileSync('/etc/group', 'utf8') : '';
    const [uName, gName] = expectedOwner.split(':');
    const uLine = passwd.split('\n').find((l) => l.startsWith(`${uName}:`));
    const gLine = group.split('\n').find((l) => l.startsWith(`${gName}:`));
    if (uLine && gLine) {
      resolvedExpected = `${uLine.split(':')[2]}:${gLine.split(':')[2]}`;
    }
  } catch {
    // ignore
  }
  if (actualUidGid !== resolvedExpected && expectedOwner !== actualUidGid) {
    const err = new Error(`OWNERSHIP_MISMATCH: expected ${expectedOwner} (${resolvedExpected}), got ${actualUidGid}`);
    err.code = 'OWNERSHIP_MISMATCH';
    throw err;
  }
  return { ok: true, mode: 'enforced', expectedOwner, actualUidGid };
}

export async function runDualSiteCookieSmoke(v22DataDir) {
  const smokeCopy = fs.mkdtempSync(path.join(path.dirname(path.resolve(v22DataDir)), '.v22-smoke-'));
  fs.cpSync(v22DataDir, smokeCopy, { recursive: true });
  const svc = await listen(smokeCopy, { trustProxy: true, allowLegacyReadOnly: true });
  try {
    const smokeSpace = 'smoke_space_8787';
    const smokeUser = 'smoke_teacher_8787';
    await svc.enroll(smokeUser, smokeSpace, 'teacher', 'GlobalSmoke#1234', 'LocalSmoke#5678');

    const res = await fetch(`${svc.url}/session`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-proto': 'https',
        cookie: 'tutor_session=v2_live_443_teacher; tutor_student_session=v2_live_443_student',
      },
      body: JSON.stringify({
        id: smokeUser,
        space: smokeSpace,
        password: 'GlobalSmoke#1234',
        credential: 'LocalSmoke#5678',
      }),
    });
    if (res.status !== 200) {
      throw new Error(`COOKIE_SMOKE_LOGIN_FAILED:${res.status}`);
    }
    const setCookies = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') ?? ''].filter(Boolean);
    const joined = setCookies.join('\n');
    if (!joined.includes('__Host-ownclass_v22_sid=')) {
      throw new Error(`COOKIE_SMOKE_MISSING_HOST_PREFIX:${joined}`);
    }
    if (!/SameSite=Lax/i.test(joined) || !/Secure/i.test(joined) || !/HttpOnly/i.test(joined)) {
      throw new Error(`COOKIE_SMOKE_MISSING_SECURITY_ATTRS:${joined}`);
    }
    if (/tutor_session=|tutor_student_session=/i.test(joined)) {
      throw new Error(`COOKIE_SMOKE_TOUCHED_443_V2_COOKIES:${joined}`);
    }
    const peakRssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
    if (peakRssMb >= 512) {
      throw new Error(`RUNTIME_RSS_LIMIT_EXCEEDED:${peakRssMb}`);
    }
    return { ok: true, issuedCookieName: '__Host-ownclass_v22_sid', preserved443Cookies: true, peakRssMb };
  } finally {
    await svc.close();
    fs.rmSync(smokeCopy, { recursive: true, force: true });
  }
}

function atomicSwapSymlink(absPointer, dest) {
  fs.mkdirSync(path.dirname(absPointer), { recursive: true });
  const tmpLink = `${absPointer}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.symlinkSync(dest, tmpLink);
  fs.renameSync(tmpLink, absPointer);
}

function verifyWorkspaceDatabaseReadOnly(workspaceDbPath) {
  const uri = `${pathToFileURL(path.resolve(workspaceDbPath)).href}?mode=ro`;
  const db = new DatabaseSync(uri, { readOnly: true });
  try {
    const integrityRows = db.prepare('PRAGMA integrity_check').all();
    const okIntegrity =
      integrityRows.length === 1 && String(integrityRows[0]?.integrity_check ?? '').toLowerCase() === 'ok';
    if (!okIntegrity) {
      const detail = integrityRows.map((r) => r?.integrity_check).filter(Boolean).join('; ');
      const err = new Error(`WORKSPACE_INTEGRITY_CHECK_FAILED: ${detail}`);
      err.code = 'WORKSPACE_INTEGRITY_CHECK_FAILED';
      throw err;
    }
    const fkRows = db.prepare('PRAGMA foreign_key_check').all();
    if (fkRows.length > 0) {
      const err = new Error(`WORKSPACE_FOREIGN_KEY_CHECK_FAILED: count=${fkRows.length}`);
      err.code = 'WORKSPACE_FOREIGN_KEY_CHECK_FAILED';
      throw err;
    }
    return { ok: true, integrityCheck: 'ok', foreignKeyViolations: 0 };
  } finally {
    db.close();
  }
}

export async function upgradeExistingCutoverTarget({
  targetDir,
  sourceDir = null,
  pointerPath = null,
  previousReleaseTarget = null,
  candidateReleaseTarget = null,
  requireOwner = null,
  injectSmokeFailure = false,
  openNewWrites = false,
}) {
  const startedMs = performance.now();
  const absTarget = path.resolve(targetDir);
  const absSource = sourceDir ? path.resolve(sourceDir) : null;
  const absPointer = pointerPath ? path.resolve(pointerPath) : null;
  const targetWorkspaceDb = path.join(absTarget, 'workspace.db');
  const targetAuthorityDb = path.join(absTarget, 'authority.db');

  if (!fs.existsSync(absTarget) || !fs.existsSync(targetWorkspaceDb) || !fs.existsSync(targetAuthorityDb)) {
    const err = new Error(
      `MISSING_EXISTING_TARGET_DB: target=${absTarget} must exist with both workspace.db and authority.db`,
    );
    err.code = 'MISSING_EXISTING_TARGET_DB';
    throw err;
  }

  const workspaceCheck = verifyWorkspaceDatabaseReadOnly(targetWorkspaceDb);
  assertPreGoLiveAuthorityUnpolluted(targetAuthorityDb);

  const sourceAuthorityDb = absSource ? path.join(absSource, 'ownclass.authority.db') : null;
  const hasSourceAuthority = Boolean(sourceAuthorityDb && fs.existsSync(sourceAuthorityDb));
  if (hasSourceAuthority) {
    assertPreGoLiveAuthorityUnpolluted(sourceAuthorityDb);
  }

  enforceOwnerAsRoot(requireOwner, [absTarget]);
  const ownership = verifyPosixOwnership(
    absTarget,
    requireOwner || 'tutor:tutor',
    Boolean(requireOwner),
  );

  if (absPointer && candidateReleaseTarget) {
    atomicSwapSymlink(absPointer, path.resolve(candidateReleaseTarget));
  }

  try {
    if (injectSmokeFailure) {
      const err = new Error('INJECTED_PRE_WRITE_SMOKE_FAILURE');
      err.code = 'PRE_WRITE_SMOKE_FAILURE';
      throw err;
    }
    const cookieSmoke = await runDualSiteCookieSmoke(absTarget);
    if (openNewWrites) {
      cutoverLegacyAuthority(targetAuthorityDb, targetWorkspaceDb);
      restoreWithAuthority(absTarget);
      enforceOwnerAsRoot(requireOwner, [absTarget]);
    }
    return {
      ok: true,
      upgradeExistingTarget: true,
      rolledBack: false,
      workspaceCheck,
      ownership,
      cookieSmoke,
      activeRelease: absPointer && fs.existsSync(absPointer) ? fs.readlinkSync(absPointer) : null,
      openNewWrites,
      sourceAuthorityUnpolluted: hasSourceAuthority ? true : null,
      elapsedMs: Math.round(performance.now() - startedMs),
    };
  } catch (err) {
    let sourceAuthorityUnpolluted = null;
    if (hasSourceAuthority) {
      assertPreGoLiveAuthorityUnpolluted(sourceAuthorityDb);
      sourceAuthorityUnpolluted = true;
    }
    if (absPointer && previousReleaseTarget) {
      const rbStart = performance.now();
      atomicSwapSymlink(absPointer, path.resolve(previousReleaseTarget));
      enforceOwnerAsRoot(requireOwner, [absTarget]);
      const rollbackMs = Math.round(performance.now() - rbStart);
      if (rollbackMs > 60_000) {
        throw new Error(`ROLLBACK_SLA_EXCEEDED:${rollbackMs}ms`);
      }
      return {
        ok: false,
        upgradeExistingTarget: true,
        rolledBack: true,
        rollbackMs,
        rollbackWithin1Min: rollbackMs <= 60_000,
        failureCode: err.code || 'CUTOVER_ABORTED',
        failureMessage: err.message,
        activeRelease: fs.readlinkSync(absPointer),
        sourceAuthorityUnpolluted,
      };
    }
    return {
      ok: false,
      upgradeExistingTarget: true,
      rolledBack: false,
      failureCode: err.code || 'CUTOVER_ABORTED',
      failureMessage: err.message,
      sourceAuthorityUnpolluted,
    };
  }
}

export async function executeCutoverRehearsal({
  sourceDir = null,
  coldBackupDir = null,
  targetDir,
  pointerPath = null,
  previousReleaseTarget = null,
  candidateReleaseTarget = null,
  simulatedFreeBytes = null,
  requireOwner = null,
  injectSmokeFailure = false,
  openNewWrites = false,
  upgradeExistingTarget = false,
}) {
  if (upgradeExistingTarget) {
    return upgradeExistingCutoverTarget({
      targetDir,
      sourceDir,
      pointerPath,
      previousReleaseTarget,
      candidateReleaseTarget,
      requireOwner,
      injectSmokeFailure,
      openNewWrites,
    });
  }

  const startedMs = performance.now();
  if (!coldBackupDir) throw Object.assign(new Error('Missing --cold-backup'), { code: 'INVALID_ARGS' });
  const { sourceDir: absSource, targetDir: absTarget, backupDir: absCold } =
    preflightMigrationPaths({ sourceDir, targetDir, backupDir: coldBackupDir });
  const absPointer = path.resolve(pointerPath);

  const disk = verifyDiskHeadroom3x(absSource, path.dirname(absTarget), simulatedFreeBytes);
  const checkpoints = checkpointSourceDatabases(absSource);
  assertPreGoLiveAuthorityUnpolluted(path.join(absSource, 'ownclass.authority.db'));

  claimMigrationDirectory(absCold, 'BACKUP_ALREADY_EXISTS');
  fs.cpSync(absSource, absCold, { recursive: true, force: false, errorOnExist: true });

  const migCli = path.resolve(path.dirname(THIS_FILE), '../scripts/migrate-v3-to-v2_2.mjs');
  const migChild = spawnSync(
    process.execPath,
    ['--max-old-space-size=384', migCli, '--source', absSource, '--target', absTarget],
    { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=384' } },
  );
  if (migChild.status !== 0) {
    let parsedErr = null;
    try { parsedErr = JSON.parse(migChild.stderr.trim().split('\n').pop() ?? ''); } catch { parsedErr = null; }
    const err = new Error(parsedErr?.message || migChild.stderr || 'MIGRATION_SUBPROCESS_FAILED');
    err.code = parsedErr?.code || 'MIGRATION_SUBPROCESS_FAILED';
    throw err;
  }
  const migration = JSON.parse(migChild.stdout.trim().split('\n').pop());
  if (migration.peakRssMb >= 512) {
    const err = new Error(`MIGRATION_RSS_EXCEEDED:${migration.peakRssMb}`);
    err.code = 'MIGRATION_RSS_EXCEEDED';
    throw err;
  }
  assertPreGoLiveAuthorityUnpolluted(path.join(absSource, 'ownclass.authority.db'));
  assertPreGoLiveAuthorityUnpolluted(path.join(absTarget, 'authority.db'));

  enforceOwnerAsRoot(requireOwner, [absSource, absCold, absTarget]);
  const ownership = verifyPosixOwnership(
    absTarget,
    requireOwner || 'tutor:tutor',
    Boolean(requireOwner),
  );

  atomicSwapSymlink(absPointer, path.resolve(candidateReleaseTarget));

  try {
    if (injectSmokeFailure) {
      const err = new Error('INJECTED_PRE_WRITE_SMOKE_FAILURE');
      err.code = 'PRE_WRITE_SMOKE_FAILURE';
      throw err;
    }
    const cookieSmoke = await runDualSiteCookieSmoke(absTarget);
    if (openNewWrites) {
      cutoverLegacyAuthority(path.join(absTarget, 'authority.db'), path.join(absTarget, 'workspace.db'));
      restoreWithAuthority(absTarget);
      enforceOwnerAsRoot(requireOwner, [absTarget]);
    }
    return {
      ok: true,
      rolledBack: false,
      disk,
      checkpoints,
      ownership,
      cookieSmoke,
      migrationPeakRssMb: migration.peakRssMb,
      activeRelease: fs.readlinkSync(absPointer),
      openNewWrites,
      elapsedMs: Math.round(performance.now() - startedMs),
    };
  } catch (err) {
    const rbStart = performance.now();
    atomicSwapSymlink(absPointer, path.resolve(previousReleaseTarget));
    assertPreGoLiveAuthorityUnpolluted(path.join(absSource, 'ownclass.authority.db'));
    enforceOwnerAsRoot(requireOwner, [absSource, absCold, absTarget]);
    const rollbackMs = Math.round(performance.now() - rbStart);
    if (rollbackMs > 60_000) {
      throw new Error(`ROLLBACK_SLA_EXCEEDED:${rollbackMs}ms`);
    }
    return {
      ok: false,
      rolledBack: true,
      rollbackMs,
      rollbackWithin1Min: rollbackMs <= 60_000,
      failureCode: err.code || 'CUTOVER_ABORTED',
      failureMessage: err.message,
      activeRelease: fs.readlinkSync(absPointer),
      sourceAuthorityUnpolluted: true,
    };
  }
}

function parseCli(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--cmd') opts.cmd = next();
    else if (a === '--source') opts.sourceDir = next();
    else if (a === '--cold-backup') opts.coldBackupDir = next();
    else if (a === '--target') opts.targetDir = next();
    else if (a === '--pointer') opts.pointerPath = next();
    else if (a === '--prev-release') opts.previousReleaseTarget = next();
    else if (a === '--cand-release') opts.candidateReleaseTarget = next();
    else if (a === '--simulate-disk-free-bytes') opts.simulatedFreeBytes = Number(next());
    else if (a === '--require-owner') opts.requireOwner = next();
    else if (a === '--inject-smoke-failure') opts.injectSmokeFailure = true;
    else if (a === '--open-new-writes') opts.openNewWrites = true;
    else if (a === '--upgrade-existing-target') opts.upgradeExistingTarget = true;
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE) {
  const opts = parseCli(process.argv.slice(2));
  try {
    if (opts.cmd === 'check-disk') {
      const res = verifyDiskHeadroom3x(opts.sourceDir, opts.targetDir, opts.simulatedFreeBytes ?? null);
      process.stdout.write(`${JSON.stringify(res)}\n`);
    } else if (opts.cmd === 'checkpoint') {
      const res = checkpointSourceDatabases(opts.sourceDir);
      process.stdout.write(`${JSON.stringify({ ok: true, checkpoints: res })}\n`);
    } else if (opts.cmd === 'verify-pre-golive-authority') {
      const res = assertPreGoLiveAuthorityUnpolluted(opts.sourceDir);
      process.stdout.write(`${JSON.stringify(res)}\n`);
    } else if (opts.cmd === 'cookie-smoke') {
      const res = await runDualSiteCookieSmoke(opts.targetDir);
      process.stdout.write(`${JSON.stringify(res)}\n`);
    } else {
      const res = opts.upgradeExistingTarget
        ? await upgradeExistingCutoverTarget(opts)
        : await executeCutoverRehearsal(opts);
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      if (!res.ok) process.exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(`${JSON.stringify({ ok: false, code: err.code || 'CUTOVER_ERROR', message: err.message })}\n`);
    process.exit(1);
  }
}
