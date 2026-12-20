import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listen, restoreWithAuthority } from '../../apps/server/v22/server.mjs';
import { runHealthcheck } from '../../ops/healthcheck.mjs';
import { exportBackupAsZip, listBackups, runHotBackup, verifyBackupIntegrity } from '../../ops/hot-backup.mjs';
import { computeDirectoryBytes } from '../../ops/v22-cutover.mjs';
import { createZipBuffer, previewUpdatePackage } from '../../ops/zip-and-patch.mjs';
import { scan as scanV22Guard } from '../../scripts/v22-guard.mjs';
import { checkpointAndCleanSqliteDir, createV3TestServer } from '../harness/in-process-v3-server.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../..');
const CUTOVER_SH = path.join(REPO_ROOT, 'ops', 'cutover-8787.sh');

async function buildMinimalV3Source(sourceDir) {
  fs.mkdirSync(sourceDir, { recursive: true });
  const srv = createV3TestServer({
    initialDataDir: sourceDir,
    secretKey: 'g7-cutover-secret-key-0123456789abcdef0123456789abcdef',
  });
  await srv.restart();
  fs.mkdirSync(path.join(sourceDir, 'blobs', 'media'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'blobs', 'media', 'diagram.txt'), 'linear-equation-diagram');
  fs.mkdirSync(path.join(sourceDir, 'shared'), { recursive: true });
  fs.writeFileSync(
    path.join(sourceDir, 'shared', 'shared-note.md'),
    '---\nkind: lecture\n---\n\n# 切流共享讲义\n\n移项变号。\n',
  );
  await srv.stop();
  checkpointAndCleanSqliteDir(sourceDir);
}

test('G7 (P1-3): v22-guard removes transitional package skips and blocks legacy/host_* back-reads across v2.2 server & web', () => {
  const cleanRes = scanV22Guard(REPO_ROOT, { requireNonEmpty: true });
  assert.equal(cleanRes.reason, '');
  assert.ok(cleanRes.scanned >= 15);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-g7-guard-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'packages', 'ownclass-l1'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'packages', 'ownclass-l1', 'ok.mjs'),
      "// comment mentioning '@ownclass/web-sdk' must be stripped cleanly\nexport const x = 1;\n",
    );
    assert.equal(scanV22Guard(tmpDir, { requireNonEmpty: true }).reason, '');

    fs.mkdirSync(path.join(tmpDir, 'apps', 'server', 'v22'), { recursive: true });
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

    // 3. Full successful cutover rehearsal + dual-site Cookie smoke + post-check open-new-writes cutover
    const okTarget = path.join(rootTmp, 'v22-live-target');
    const uidGid = `${process.getuid()}:${process.getgid()}`;
    const okRun = spawnSync(
      '/bin/sh',
      [
        CUTOVER_SH,
        '--source', sourceDir,
        '--cold-backup', coldBackup,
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
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});
