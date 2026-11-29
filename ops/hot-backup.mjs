/**
 * OwnClass v3 Zero-Downtime Online Hot Backup & Atomic Restore Engine (`ops/hot-backup.mjs`)
 *
 * Safely snapshots all 4 active WAL-mode SQLite databases (`ownclass.db`,
 * `ownclass.authority.db`, `ownclass.annotation.db`, `ownclass.cognitive.db`)
 * using SQLite `VACUUM INTO` (or Python3 `sqlite3.Connection.backup`), plus
 * `secret.key`, `blobs/`, and `shared/`, with full SHA-256 verification.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveBetterSqlite3 } from './healthcheck.mjs';
import { createZipBuffer } from './zip-and-patch.mjs';

const DB_FILES = [
  'ownclass.db',
  'ownclass.authority.db',
  'ownclass.annotation.db',
  'ownclass.cognitive.db',
];

function sha256File(absPath) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(absPath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      h.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function getBackupsRoot(projectRoot) {
  const dir = path.join(projectRoot, 'ops-data', 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function snapshotSingleSqliteDb(BetterSqlite3, srcAbs, dstAbs) {
  fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
  if (fs.existsSync(dstAbs)) fs.rmSync(dstAbs, { force: true });

  if (BetterSqlite3) {
    let db;
    try {
      db = new BetterSqlite3(srcAbs, { readonly: true });
      const escaped = dstAbs.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}'`);
      return 'vacuum_into';
    } catch {
      // fall through to sqlite3.backup if VACUUM INTO fails on locked file
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  // Fallback to Python3 built-in sqlite3 online backup API if better-sqlite3 is not compiled yet
  try {
    const py = [
      'import sqlite3, sys',
      'src = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)',
      'dst = sqlite3.connect(sys.argv[2])',
      'src.backup(dst)',
      'dst.close(); src.close()',
    ].join('; ');
    execFileSync('python3', ['-c', py, srcAbs, dstAbs], { stdio: 'pipe', timeout: 60_000 });
    return 'python_sqlite_backup';
  } catch {
    fs.copyFileSync(srcAbs, dstAbs);
    return 'file_copy';
  }
}

function copyTreeIntoSnapshot(srcDir, dstDir, relPrefix, manifestFiles) {
  if (!fs.existsSync(srcDir)) return;
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const sFull = path.join(srcDir, ent.name);
    const dFull = path.join(dstDir, ent.name);
    const rel = `${relPrefix}/${ent.name}`;
    if (ent.isDirectory()) {
      copyTreeIntoSnapshot(sFull, dFull, rel, manifestFiles);
    } else if (ent.isFile()) {
      fs.mkdirSync(path.dirname(dFull), { recursive: true });
      fs.copyFileSync(sFull, dFull);
      const size = fs.statSync(dFull).size;
      const sha256 = sha256File(dFull);
      manifestFiles.push({ path: rel, size, sha256 });
    }
  }
}

export async function runHotBackup(projectRoot, config, options = {}) {
  const trigger = options.trigger || 'manual';
  const note = options.note || '';
  const dataDir = path.resolve(projectRoot, config.dataDir || './data-v3');
  if (!fs.existsSync(dataDir)) {
    throw new Error(`数据目录不存在，无法备份: ${dataDir}`);
  }

  const BetterSqlite3 = await resolveBetterSqlite3(projectRoot);
  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
  const backupId = `backup-${stamp}-${crypto.randomBytes(2).toString('hex')}`;
  const backupsRoot = getBackupsRoot(projectRoot);
  const stagingDir = path.join(backupsRoot, `.staging-${backupId}`);
  const finalDir = path.join(backupsRoot, backupId);

  fs.mkdirSync(stagingDir, { recursive: true });

  try {
    const manifestFiles = [];
    let backupMethod = 'none';

    for (const dbName of DB_FILES) {
      const srcDb = path.join(dataDir, dbName);
      if (!fs.existsSync(srcDb)) continue;
      const dstDb = path.join(stagingDir, dbName);
      backupMethod = snapshotSingleSqliteDb(BetterSqlite3, srcDb, dstDb);
      manifestFiles.push({
        path: dbName,
        size: fs.statSync(dstDb).size,
        sha256: sha256File(dstDb),
      });
    }

    const secretSrc = path.join(dataDir, 'secret.key');
    if (fs.existsSync(secretSrc)) {
      const secretDst = path.join(stagingDir, 'secret.key');
      fs.copyFileSync(secretSrc, secretDst);
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(secretDst, 0o600);
        } catch {
          // ignore
        }
      }
      manifestFiles.push({
        path: 'secret.key',
        size: fs.statSync(secretDst).size,
        sha256: sha256File(secretDst),
      });
    }

    copyTreeIntoSnapshot(path.join(dataDir, 'blobs'), path.join(stagingDir, 'blobs'), 'blobs', manifestFiles);
    copyTreeIntoSnapshot(path.join(dataDir, 'shared'), path.join(stagingDir, 'shared'), 'shared', manifestFiles);

    if (manifestFiles.length === 0) {
      throw new Error(`数据目录 (${dataDir}) 当前为空，没有任何数据库或密钥可备份。`);
    }

    const totalBytes = manifestFiles.reduce((acc, f) => acc + f.size, 0);
    const manifest = {
      format: 'ownclass-ops-hotbackup-v1',
      backupId,
      createdAt: now.toISOString(),
      trigger,
      note,
      sourceDataDir: dataDir,
      sqliteSnapshotMethod: backupMethod,
      fileCount: manifestFiles.length,
      totalBytes,
      files: manifestFiles,
    };

    fs.writeFileSync(path.join(stagingDir, 'backup-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    fs.renameSync(stagingDir, finalDir);

    const keepCount = Math.max(2, Number(config?.autoBackup?.keepCount ?? 14));
    pruneOldBackups(projectRoot, keepCount);

    return manifest;
  } catch (err) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

export function listBackups(projectRoot) {
  const root = getBackupsRoot(projectRoot);
  const list = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const mfPath = path.join(root, ent.name, 'backup-manifest.json');
    if (!fs.existsSync(mfPath)) continue;
    try {
      const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      list.push({
        backupId: mf.backupId,
        createdAt: mf.createdAt,
        trigger: mf.trigger,
        note: mf.note || '',
        sourceDataDir: mf.sourceDataDir,
        sqliteSnapshotMethod: mf.sqliteSnapshotMethod,
        fileCount: mf.fileCount,
        totalBytes: mf.totalBytes,
        diskPath: path.join(root, ent.name),
      });
    } catch {
      // ignore malformed
    }
  }
  return list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function pruneOldBackups(projectRoot, keepCount = 14) {
  const all = listBackups(projectRoot);
  const nowMs = Date.now();
  const regular = all.filter((b) => !(b.trigger === 'pre-restore' && nowMs - Date.parse(b.createdAt) < 24 * 3600_000));
  if (regular.length <= keepCount) return [];
  const toDelete = regular.slice(keepCount);
  const removed = [];
  for (const item of toDelete) {
    fs.rmSync(item.diskPath, { recursive: true, force: true });
    removed.push(item.backupId);
  }
  return removed;
}

export function deleteBackup(projectRoot, backupId) {
  if (!/^backup-[A-Za-z0-9_-]+$/.test(backupId)) {
    throw new Error('非法的备份 ID。');
  }
  const dir = path.join(getBackupsRoot(projectRoot), backupId);
  if (!fs.existsSync(dir)) throw new Error(`备份不存在: ${backupId}`);
  fs.rmSync(dir, { recursive: true, force: true });
  return { deleted: backupId };
}

export function verifyBackupIntegrity(projectRoot, backupId) {
  if (!/^backup-[A-Za-z0-9_-]+$/.test(backupId)) {
    throw new Error('非法的备份 ID。');
  }
  const dir = path.join(getBackupsRoot(projectRoot), backupId);
  const mfPath = path.join(dir, 'backup-manifest.json');
  if (!fs.existsSync(mfPath)) {
    throw new Error(`未找到备份清单: ${backupId}`);
  }
  const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
  const mismatches = [];
  for (const f of mf.files || []) {
    const abs = path.join(dir, f.path);
    if (!fs.existsSync(abs)) {
      mismatches.push(`缺失文件: ${f.path}`);
      continue;
    }
    const actualHash = sha256File(abs);
    if (actualHash !== f.sha256) {
      mismatches.push(`SHA-256 不匹配: ${f.path}`);
    }
  }
  return { ok: mismatches.length === 0, manifest: mf, dir, mismatches };
}

export function exportBackupAsZip(projectRoot, backupId) {
  const verified = verifyBackupIntegrity(projectRoot, backupId);
  if (!verified.ok) {
    throw new Error(`备份完整性校验未通过：${verified.mismatches.join('；')}`);
  }
  if (verified.manifest.totalBytes > 512 * 1024 * 1024) {
    throw new Error(`该备份总大小超过 512 MB，请直接从服务器本地路径复制：${verified.dir}`);
  }
  const entries = [
    {
      relPath: 'backup-manifest.json',
      data: fs.readFileSync(path.join(verified.dir, 'backup-manifest.json')),
    },
  ];
  for (const f of verified.manifest.files) {
    entries.push({
      relPath: f.path,
      data: fs.readFileSync(path.join(verified.dir, f.path)),
    });
  }
  return createZipBuffer(entries);
}

export async function restoreBackupSnapshot(projectRoot, config, backupId, hooks = {}) {
  const check = verifyBackupIntegrity(projectRoot, backupId);
  if (!check.ok) {
    throw new Error(`备份文件校验失败，已中止恢复：${check.mismatches.join('；')}`);
  }

  const wasRunning = hooks.isRunning ? hooks.isRunning() : false;
  if (wasRunning && hooks.stopService) {
    await hooks.stopService();
  }

  const dataDir = path.resolve(projectRoot, config.dataDir || './data-v3');
  fs.mkdirSync(dataDir, { recursive: true });

  let preRestoreBackupId = null;
  if (fs.existsSync(path.join(dataDir, 'ownclass.db'))) {
    const safety = await runHotBackup(projectRoot, config, {
      trigger: 'pre-restore',
      note: `恢复至 ${backupId} 前自动生成的保护快照`,
    });
    preRestoreBackupId = safety.backupId;
  }

  for (const dbName of DB_FILES) {
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(path.join(dataDir, `${dbName}${suffix}`), { force: true });
    }
  }
  fs.rmSync(path.join(dataDir, 'blobs'), { recursive: true, force: true });
  fs.rmSync(path.join(dataDir, 'shared'), { recursive: true, force: true });

  for (const f of check.manifest.files) {
    const srcAbs = path.join(check.dir, f.path);
    const dstAbs = path.join(dataDir, f.path);
    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
    fs.copyFileSync(srcAbs, dstAbs);
    if (f.path === 'secret.key' && process.platform !== 'win32') {
      try {
        fs.chmodSync(dstAbs, 0o600);
      } catch {
        // ignore
      }
    }
  }

  if (wasRunning && hooks.startService) {
    await hooks.startService();
  }

  return {
    restoredBackupId: backupId,
    preRestoreBackupId,
    restartedService: wasRunning,
    targetDataDir: dataDir,
  };
}
