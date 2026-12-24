import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listen, restoreWithAuthority } from '../../apps/server/v22/server.mjs';
import { runHealthcheck } from '../../ops/healthcheck.mjs';
import { exportBackupAsZip, listBackups, runHotBackup, verifyBackupIntegrity } from '../../ops/hot-backup.mjs';
import { computeDirectoryBytes } from '../../ops/v22-cutover.mjs';
import { createZipBuffer, previewUpdatePackage } from '../../ops/zip-and-patch.mjs';
import { scan as scanV22Guard } from '../../scripts/v22-guard.mjs';
import { snapshotDirectory } from './fixtures/p04-directory-snapshot.mjs';
import { materializeG7MinimalV3Fixture } from './fixtures/v3-golden-fixtures.mjs';
import { createV22Project, sourceFiles } from '../gates/fixtures/p02-v22-project.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../..');
const CUTOVER_SH = path.join(REPO_ROOT, 'ops', 'cutover-8787.sh');

async function buildMinimalV3Source(sourceDir) {
  return materializeG7MinimalV3Fixture(sourceDir);
}

test('G7 (P1-3): v22-guard removes transitional package skips and blocks legacy/host_* back-reads across v2.2 server & web', () => {
  const cleanRes = scanV22Guard(REPO_ROOT, { requireNonEmpty: true });
  assert.deepEqual(cleanRes.violations, []);
  assert.equal(cleanRes.reason, '');
  for (const path of sourceFiles) assert.ok(cleanRes.files.includes(path), path);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-g7-guard-'));
  try {
    createV22Project(tmpDir);
    fs.writeFileSync(
      path.join(tmpDir, 'packages', 'ownclass-l1', 'ok.mjs'),
      "// comment mentioning '@ownclass/web-sdk' must be stripped cleanly\nexport const x = 1;\n",
    );
    assert.equal(scanV22Guard(tmpDir, { requireNonEmpty: true }).reason, '');

    fs.writeFileSync(
      path.join(tmpDir, 'apps', 'server', 'v22', 'bad.mjs'),
      "import '@ownclass/web-sdk';\n",
    );
    assert.equal(scanV22Guard(tmpDir, { requireNonEmpty: true }).reason, 'LEGACY');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('G7 (P1-3): ops/{hot-backup,healthcheck,zip-and-patch,cli}.mjs operate natively on v2.2 dual-DB (workspace.db + authority.db) & dual-pool layout', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-g7-ops-v22-'));
  try {
    assert.throws(
      () =>
        previewUpdatePackage(
          project,
          'protect-v22.zip',
          createZipBuffer([{ relPath: 'data-v22/workspace.db', data: Buffer.from('bad') }]),
        ),
      /受保护/,
    );

    const dataDir = path.join(project, 'data-v22');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'secret.key'), 'v22-ops-secret-key-0123456789abcdef0123456789abcdef', { mode: 0o600 });
    const svc = await listen(dataDir, { trustProxy: false });
    const healthRes = await fetch(`${svc.url}/api/health`);
    assert.equal(healthRes.status, 200);
    await svc.enroll('t_ops', 'space_ops', 'teacher', 'GlobalOps#123', 'LocalOps#456');
    await svc.grantAdmin('t_ops');
    svc.stores.put(null, 'pub_asset_1', Buffer.from('PUBLIC_COURSEWARE'));
    svc.stores.put('t_ops', 'priv_asset_1', Buffer.from('PRIVATE_INK'));
    await svc.close();

    const cfg = { dataDir: './data-v22', host: '127.0.0.1', port: 18787, autoBackup: { enabled: true, keepCount: 5 } };
    const hc = await runHealthcheck(project, cfg);
    assert.equal(hc.ok, true, JSON.stringify(hc.checks));
    assert.equal(hc.storageLayout, 'v2.2-dual-db-dual-pool');
    assert.equal(hc.databases.filter((d) => d.exists && d.quickCheck === 'ok').length, 2);
    assert.equal(hc.dualPoolStats.mediaPublic.files, 1);
    assert.equal(hc.dualPoolStats.artifactsPrincipal.files, 1);

    const mf = await runHotBackup(project, cfg, { trigger: 'manual', note: 'g7-v22-dual-pool' });
    assert.equal(mf.format, 'ownclass-v2.2');
    assert.ok(mf.fileCount >= 5);
    const verified = verifyBackupIntegrity(project, mf.backupId);
    assert.equal(verified.ok, true, verified.mismatches.join(', '));
    assert.equal(listBackups(project).length, 1);
    const zipBytes = await exportBackupAsZip(project, mf.backupId);
    assert.ok(Buffer.isBuffer(zipBytes) && zipBytes.length > 128 && zipBytes.readUInt32LE(0) === 0x04034b50);

    const mfDiskPath = path.join(verified.dir, 'backup-manifest.json');
    const rawMf = fs.readFileSync(mfDiskPath, 'utf8');
    const tampered = JSON.parse(rawMf);
    tampered.hmacSha256 = '0'.repeat(64);
    fs.writeFileSync(mfDiskPath, JSON.stringify(tampered, null, 2));
    const afterTamper = verifyBackupIntegrity(project, mf.backupId);
    assert.equal(afterTamper.ok, false);
    assert.ok(afterTamper.mismatches.some((m) => m.includes('HMAC-SHA256')));
    fs.writeFileSync(mfDiskPath, rawMf);

    restoreWithAuthority(dataDir);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('G7 (P1-3): POSIX /bin/sh cutover-8787.sh enforces >3x disk preflight, <512MB RSS, WAL truncate, pre-write authority enum safety, :443/:8787 Cookie isolation & 1-min rollback drill', async () => {
  execFileSync('/bin/sh', ['-n', CUTOVER_SH]);

  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-g7-cutover-'));
  try {
    const sourceDir = path.join(rootTmp, 'live-v3-data');
    const coldBackup = path.join(rootTmp, 'outside-cold-backup');
    const prevRel = path.join(rootTmp, 'releases', 'v3-20261216');
    const candRel = path.join(rootTmp, 'releases', 'v22-candidate');
    const pointer = path.join(rootTmp, 'current');
    fs.mkdirSync(prevRel, { recursive: true });
    fs.mkdirSync(candRel, { recursive: true });
    fs.symlinkSync(prevRel, pointer);
    await buildMinimalV3Source(sourceDir);

    const srcBytes = computeDirectoryBytes(sourceDir);

    // 1. Disk < 3x source size -> hard fail before creating target
    const lowDiskTarget = path.join(rootTmp, 'v22-low-disk');
    const lowDiskRun = spawnSync(
      '/bin/sh',
      [
        CUTOVER_SH,
        '--source', sourceDir,
        '--cold-backup', coldBackup,
        '--target', lowDiskTarget,
        '--pointer', pointer,
        '--prev-release', prevRel,
        '--cand-release', candRel,
        '--simulate-disk-free-bytes', String(srcBytes * 2),
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.notEqual(lowDiskRun.status, 0);
    assert.match(lowDiskRun.stderr, /INSUFFICIENT_DISK_3X/);
    assert.equal(fs.existsSync(lowDiskTarget), false);
    assert.equal(fs.existsSync(coldBackup), false);
    assert.equal(fs.readlinkSync(pointer), prevRel);

    // 2. Pre-write smoke failure -> automatic <1-minute rollback to prevRel, live authority.db unpolluted
    const rbTarget = path.join(rootTmp, 'v22-rb-target');
    const rbRun = spawnSync(
      '/bin/sh',
      [
        CUTOVER_SH,
        '--source', sourceDir,
        '--cold-backup', coldBackup,
        '--target', rbTarget,
        '--pointer', pointer,
        '--prev-release', prevRel,
        '--cand-release', candRel,
        '--inject-smoke-failure',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(rbRun.status, 1);
    const rbReport = JSON.parse(rbRun.stdout);
    assert.equal(rbReport.rolledBack, true);
    assert.equal(rbReport.rollbackWithin1Min, true);
    assert.equal(rbReport.sourceAuthorityUnpolluted, true);
    assert.equal(fs.readlinkSync(pointer), prevRel);

    // 复用已有冷备时，须在创建目标父目录、检查点写入和切换指针之前拒绝。
    const firstBackup = snapshotDirectory(coldBackup);
    for (const db of ['ownclass.db', 'ownclass.authority.db', 'ownclass.annotation.db', 'ownclass.cognitive.db']) {
      assert.ok(firstBackup.get(db)?.sha256, db);
    }
    const beforeReuse = snapshotDirectory(rootTmp);
    const forbiddenParent = path.join(rootTmp, 'must-not-be-created');
    const reuse = spawnSync(
      '/bin/sh',
      [
        CUTOVER_SH,
        '--source', sourceDir,
        '--cold-backup', coldBackup,
        '--target', path.join(forbiddenParent, 'v22'),
        '--pointer', pointer,
        '--prev-release', prevRel,
        '--cand-release', candRel,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(reuse.status, 1, reuse.stderr);
    assert.equal(JSON.parse(reuse.stderr.trim().split('\n').at(-1)).code, 'BACKUP_ALREADY_EXISTS');
    assert.equal(fs.existsSync(forbiddenParent), false);
    assert.equal(fs.readlinkSync(pointer), prevRel);
    assert.deepEqual(snapshotDirectory(rootTmp), beforeReuse);

    // 3. Full successful cutover rehearsal + dual-site Cookie smoke + post-check open-new-writes cutover
    const okTarget = path.join(rootTmp, 'v22-live-target');
    const nextBackup = path.join(rootTmp, 'outside-cold-backup-next');
    const uidGid = `${process.getuid()}:${process.getgid()}`;
    const okRun = spawnSync(
      '/bin/sh',
      [
        CUTOVER_SH,
        '--source', sourceDir,
        '--cold-backup', nextBackup,
        '--target', okTarget,
        '--pointer', pointer,
        '--prev-release', prevRel,
        '--cand-release', candRel,
        '--require-owner', uidGid,
        '--open-new-writes',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(okRun.status, 0, okRun.stderr);
    const okReport = JSON.parse(okRun.stdout);
    assert.equal(okReport.ok, true);
    assert.equal(okReport.rolledBack, false);
    assert.equal(okReport.cookieSmoke.issuedCookieName, '__Host-ownclass_v22_sid');
    assert.equal(okReport.cookieSmoke.preserved443Cookies, true);
    assert.ok(okReport.migrationPeakRssMb < 512);
    assert.ok(okReport.cookieSmoke.peakRssMb < 512);
    assert.equal(fs.readlinkSync(pointer), candRel);
    assert.ok(snapshotDirectory(nextBackup).get('ownclass.db')?.sha256);
    assert.deepEqual(snapshotDirectory(coldBackup), firstBackup);
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('G7 (P1-3): --upgrade-existing-target performs safe in-place authority upgrade preserving grayscale writes while keeping fresh cutover fail-closed on non-empty target', async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-g7-upgrade-existing-'));
  try {
    const sourceDir = path.join(rootTmp, 'live-v3-data');
    const coldBackup = path.join(rootTmp, 'outside-cold-backup');
    const targetDir = path.join(rootTmp, 'v22-live-grayscale');
    const prevRel = path.join(rootTmp, 'releases', 'v3-prev');
    const candRel = path.join(rootTmp, 'releases', 'v22-cand');
    const pointer = path.join(rootTmp, 'current');
    fs.mkdirSync(prevRel, { recursive: true });
    fs.mkdirSync(candRel, { recursive: true });
    fs.symlinkSync(prevRel, pointer);
    await buildMinimalV3Source(sourceDir);

    const readAppId = (dbPath) => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return db.prepare('PRAGMA application_id').get()?.application_id ?? 0;
      } finally {
        db.close();
      }
    };

    // Phase 1: Fresh cutover WITHOUT --open-new-writes populates targetDir; authority.db stays application_id == 0
    const phase1 = spawnSync(
      '/bin/sh',
      [
        CUTOVER_SH,
        '--source', sourceDir,
        '--cold-backup', coldBackup,
        '--target', targetDir,
        '--pointer', pointer,
        '--prev-release', prevRel,
        '--cand-release', candRel,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(phase1.status, 0, phase1.stderr);
    const phase1Report = JSON.parse(phase1.stdout);
    assert.equal(phase1Report.ok, true);
    assert.equal(phase1Report.openNewWrites, false);
    assert.equal(readAppId(path.join(targetDir, 'authority.db')), 0);
    assert.equal(readAppId(path.join(sourceDir, 'ownclass.authority.db')), 0);

    // Grayscale write simulation: insert a marker row into targetDir/workspace.db
    const markerKey = 'grayscale_marker_v22';
    const markerVal = JSON.stringify({ phase: 'grayscale', note: 'must-survive-upgrade' });
    {
      const ws = new DatabaseSync(path.join(targetDir, 'workspace.db'));
      try {
        ws.prepare(
          'INSERT INTO system_settings_v22(setting_key, value_json, updated_at) VALUES (?, ?, ?)',
        ).run(markerKey, markerVal, '2026-12-21T07:40:00Z');
      } finally {
        ws.close();
      }
    }

    // Fresh cutover WITHOUT --upgrade-existing-target against non-empty targetDir MUST fail closed with TARGET_DIR_NOT_EMPTY
    const nonEmptyFresh = spawnSync(
      '/bin/sh',
      [
        CUTOVER_SH,
        '--source', sourceDir,
        '--cold-backup', coldBackup,
        '--target', targetDir,
        '--pointer', pointer,
        '--prev-release', prevRel,
        '--cand-release', candRel,
        '--open-new-writes',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.notEqual(nonEmptyFresh.status, 0);
    assert.match(nonEmptyFresh.stderr, /TARGET_DIR_NOT_EMPTY/);

    // Verify marker survived failed fresh cutover and authority.db remained 0
    {
      const ws = new DatabaseSync(path.join(targetDir, 'workspace.db'), { readOnly: true });
      try {
        const row = ws.prepare('SELECT value_json FROM system_settings_v22 WHERE setting_key = ?').get(markerKey);
        assert.equal(row?.value_json, markerVal);
      } finally {
        ws.close();
      }
    }
    assert.equal(readAppId(path.join(targetDir, 'authority.db')), 0);

    // Missing DBs fail closed with MISSING_EXISTING_TARGET_DB
    const emptyTarget = path.join(rootTmp, 'v22-missing-dbs');
    fs.mkdirSync(emptyTarget, { recursive: true });
    const missingRun = spawnSync(
      '/bin/sh',
      [CUTOVER_SH, '--upgrade-existing-target', '--target', emptyTarget],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.notEqual(missingRun.status, 0);
    assert.match(missingRun.stderr, /MISSING_EXISTING_TARGET_DB/);

    // Pre-write smoke failure with --pointer + --cand-release + --prev-release rolls back cleanly
    const rbUpgrade = spawnSync(
      '/bin/sh',
      [
        CUTOVER_SH,
        '--upgrade-existing-target',
        '--target', targetDir,
        '--source', sourceDir,
        '--pointer', pointer,
        '--prev-release', prevRel,
        '--cand-release', candRel,
        '--inject-smoke-failure',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(rbUpgrade.status, 1);
    const rbReport = JSON.parse(rbUpgrade.stdout);
    assert.equal(rbReport.rolledBack, true);
    assert.equal(rbReport.rollbackWithin1Min, true);
    assert.equal(rbReport.failureCode, 'PRE_WRITE_SMOKE_FAILURE');
    assert.equal(rbReport.sourceAuthorityUnpolluted, true);
    assert.equal(fs.readlinkSync(pointer), prevRel);
    assert.equal(readAppId(path.join(targetDir, 'authority.db')), 0);

    // Phase 2: In-place upgrade WITHOUT --cold-backup upgrades authority.db to 22001 & preserves grayscale marker
    const phase2 = spawnSync(
      '/bin/sh',
      [
        CUTOVER_SH,
        '--upgrade-existing-target',
        '--target', targetDir,
        '--source', sourceDir,
        '--open-new-writes',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(phase2.status, 0, phase2.stderr);
    const phase2Report = JSON.parse(phase2.stdout);
    assert.equal(phase2Report.ok, true);
    assert.equal(phase2Report.upgradeExistingTarget, true);
    assert.equal(phase2Report.rolledBack, false);
    assert.equal(phase2Report.openNewWrites, true);
    assert.equal(phase2Report.sourceAuthorityUnpolluted, true);
    assert.equal(readAppId(path.join(targetDir, 'authority.db')), 22001);
    assert.equal(readAppId(path.join(sourceDir, 'ownclass.authority.db')), 0);

    // Verify grayscale marker survived untouched
    {
      const ws = new DatabaseSync(path.join(targetDir, 'workspace.db'), { readOnly: true });
      try {
        const row = ws.prepare('SELECT value_json FROM system_settings_v22 WHERE setting_key = ?').get(markerKey);
        assert.equal(row?.value_json, markerVal);
      } finally {
        ws.close();
      }
    }
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});
