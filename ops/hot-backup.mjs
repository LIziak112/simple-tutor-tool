/** Signed four-plane snapshots for the teacher restore service. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

function readInstanceKey(dir, environmentKey) {
  const file = path.join(dir, 'secret.key');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat && typeof environmentKey === 'string' && environmentKey.length >= 32) return environmentKey;
  if (!stat?.isFile() || stat.size > 4096) throw new Error('实例密钥文件无效。');
  const key = fs.readFileSync(file, 'utf8').trim();
  if (key.length < 32) throw new Error('备份需要同一实例的完整密钥。');
  return key;
}

async function snapshotOnline(dataDir, target, config, key) {
  const challenge = Date.now() + '.' + crypto.randomBytes(16).toString('hex');
  const host = config.host === '::1' || config.host === '::' ? '[::1]' : '127.0.0.1';
  const response = await fetch('http://' + host + ':' + (config.port || 8787) + '/api/teacher/backup/ops-snapshot', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(120_000),
    headers: {
      'x-ownclass-backup-challenge': challenge,
      'x-ownclass-backup-signature': crypto.createHmac('sha256', key).update('ops-snapshot-v1:' + challenge).digest('hex'),
    },
  });
  if (!response.ok) throw new Error('主服务未能完成维护备份（HTTP ' + response.status + '）。');
  const result = await response.json();
  if (typeof result?.filename !== 'string' || !/^ownclass-[0-9T-]+-[0-9a-f-]+\.zip$/.test(result.filename) ||
      !Number.isInteger(result.fileCount) || result.fileCount < 5 || result.fileCount > 9998) throw new Error('主服务返回的备份记录无效。');
  const archive = path.join(dataDir, 'backups', result.filename);
  if (!fs.lstatSync(archive).isFile()) throw new Error('主服务签名备份不可读。');
  fs.copyFileSync(archive, target, fs.constants.COPYFILE_EXCL);
  return result.fileCount;
}

async function runV22DualPoolBackup(projectRoot, dataDir, key, options = {}, keepCount = 14) {
  const { DatabaseSync } = await import('node:sqlite');
  const { pathToFileURL } = await import('node:url');
  const backupId = 'backup-' + crypto.randomUUID();
  const root = getBackupsRoot(projectRoot);
  const staging = fs.mkdtempSync(path.join(root, '.staging-v22-'));
  try {
    const files = [];
    for (const dbName of ['workspace.db', 'authority.db']) {
      const srcDbPath = path.join(dataDir, dbName);
      if (!fs.existsSync(srcDbPath)) throw new Error(`找不到 v2.2 核心库: ${dbName}`);
      const dstDbPath = path.join(staging, dbName);
      const hasWal = fs.existsSync(`${srcDbPath}-wal`);
      const uri = `${pathToFileURL(srcDbPath).href}?mode=ro${hasWal ? '' : '&immutable=1'}`;
      const ro = new DatabaseSync(uri, { readOnly: true });
      try {
        ro.prepare('VACUUM INTO ?').run(dstDbPath);
      } finally {
        ro.close();
      }
      files.push({ path: dbName, sha256: sha256File(dstDbPath), bytes: fs.statSync(dstDbPath).size });
    }
    const secretFile = path.join(dataDir, 'secret.key');
    if (fs.existsSync(secretFile)) {
      const dstSecret = path.join(staging, 'secret.key');
      fs.copyFileSync(secretFile, dstSecret, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(dstSecret, 0o600);
      files.push({ path: 'secret.key', sha256: sha256File(dstSecret), bytes: fs.statSync(dstSecret).size });
    }
    for (const poolName of ['media_public', 'artifacts_principal']) {
      const poolSrc = path.join(dataDir, poolName);
      if (!fs.existsSync(poolSrc)) continue;
      const walk = (cur, relBase) => {
        for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const full = path.join(cur, ent.name);
          const rel = `${relBase}/${ent.name}`;
          if (ent.isDirectory()) walk(full, rel);
          else if (ent.isFile()) {
            const dst = path.join(staging, rel);
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.copyFileSync(full, dst, fs.constants.COPYFILE_EXCL);
            files.push({ path: rel, sha256: sha256File(dst), bytes: fs.statSync(dst).size });
          }
        }
      };
      walk(poolSrc, poolName);
    }
    const sig = crypto.createHmac('sha256', key).update(JSON.stringify(files)).digest('hex');
    const totalBytes = files.reduce((acc, f) => acc + f.bytes, 0);
    const manifest = {
      format: 'ownclass-v2.2',
      backupId,
      createdAt: new Date().toISOString(),
      trigger: options.trigger || 'manual',
      note: options.note || '',
      sourceDataDir: dataDir,
      sqliteSnapshotMethod: 'vacuum_into',
      fileCount: files.length,
      totalBytes,
      hmacSha256: sig,
      files,
    };
    fs.writeFileSync(path.join(staging, 'backup-manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
    fs.renameSync(staging, path.join(root, backupId));
    pruneOldBackups(projectRoot, Math.max(2, Number(keepCount ?? 14)));
    return manifest;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export async function runHotBackup(projectRoot, config, options = {}) {
  const dataDir = path.resolve(projectRoot, config.dataDir || './data-v3');
  const key = readInstanceKey(dataDir, process.env.OWNCLASS_SECRET_KEY);
  if (fs.existsSync(path.join(dataDir, 'workspace.db')) && fs.existsSync(path.join(dataDir, 'authority.db'))) {
    return runV22DualPoolBackup(projectRoot, dataDir, key, options, config.autoBackup?.keepCount);
  }
  const kernelFile = path.join(dataDir, 'ownclass.db');
  if (!fs.lstatSync(kernelFile).isFile()) throw new Error('找不到实例主库。');
  const { StartupExclusiveLock } = await import('@learning-kernel/runtime');
  const { snapshotOfflineInstance } = await import('../apps/server/dist/offline-backup.js');
  const backupId = 'backup-' + crypto.randomUUID();
  const root = getBackupsRoot(projectRoot);
  const staging = fs.mkdtempSync(path.join(root, '.staging-'));
  const archive = path.join(staging, 'archive.zip');
  try {
    const lock = new StartupExclusiveLock(kernelFile);
    const offline = lock.acquire(new Date().toISOString()).ok;
    let fileCount;
    if (offline) {
      try {
        const snapshot = snapshotOfflineInstance(dataDir, staging, key);
        fs.renameSync(path.join(staging, snapshot.filename), archive);
        fileCount = snapshot.fileCount;
      } finally { lock.release(); }
    } else {
      fileCount = await snapshotOnline(dataDir, archive, config, key);
    }
    const manifest = {
      format: 'ownclass-v3', backupId, createdAt: new Date().toISOString(),
      trigger: options.trigger || 'manual', note: options.note || '', sourceDataDir: dataDir,
      sqliteSnapshotMethod: offline ? 'exclusive' : 'maintenance', fileCount,
      totalBytes: fs.statSync(archive).size, archiveSha256: sha256File(archive),
    };
    fs.writeFileSync(path.join(staging, 'backup-manifest.json'), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
    fs.renameSync(staging, path.join(root, backupId));
    pruneOldBackups(projectRoot, Math.max(2, Number(config.autoBackup?.keepCount ?? 14)));
    return manifest;
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}

export function listBackups(projectRoot) {
  const root = getBackupsRoot(projectRoot);
  const list = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (ent.isSymbolicLink() || !ent.isDirectory() || ent.name.startsWith('.')) continue;
    const mfPath = path.join(root, ent.name, 'backup-manifest.json');
    const mfStat = fs.lstatSync(mfPath, { throwIfNoEntry: false });
    if (!mfStat || mfStat.isSymbolicLink() || !mfStat.isFile()) continue;
    try {
      const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      list.push({
        backupId: ent.name,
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

function pruneOldBackups(projectRoot, keepCount = 14) {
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
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) throw new Error(`备份不存在: ${backupId}`);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`拒绝删除非标准备份目录或符号链接: ${backupId}`);
  }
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
  if (mf.format === 'ownclass-v3') {
    const archive = path.join(dir, 'archive.zip');
    const valid = fs.existsSync(archive) && fs.lstatSync(archive).isFile() && sha256File(archive) === mf.archiveSha256;
    return { ok: valid, manifest: mf, dir, mismatches: valid ? [] : ['签名备份文件已损坏'] };
  }
  if (!['ownclass-ops-hotbackup-v1', 'ownclass-v2.2'].includes(mf.format) || !Array.isArray(mf.files)) throw new Error('无法识别的备份清单。');
  const mismatches = [];
  for (const f of mf.files || []) {
    if (typeof f.path !== 'string' || !f.path || /[\\:\x00]/.test(f.path) ||
        f.path.split('/').some(part => !part || part === '..' || part === '.')) throw new Error('备份清单路径无效。');
    const abs = path.join(dir, f.path);
    if (fs.existsSync(abs) && !fs.realpathSync(abs).startsWith(fs.realpathSync(dir) + path.sep)) throw new Error('备份清单路径无效。');
    if (!fs.existsSync(abs)) {
      mismatches.push(`缺失文件: ${f.path}`);
      continue;
    }
    const actualHash = sha256File(abs);
    if (actualHash !== f.sha256) {
      mismatches.push(`SHA-256 不匹配: ${f.path}`);
    }
  }
  if (mf.format === 'ownclass-v2.2') {
    if (typeof mf.hmacSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(mf.hmacSha256)) {
      mismatches.push('备份清单缺少有效的 HMAC-SHA256 签名');
    } else {
      try {
        const keyDir = mf.sourceDataDir && fs.existsSync(path.join(mf.sourceDataDir, 'secret.key')) ? mf.sourceDataDir : dir;
        const verifyKey = readInstanceKey(keyDir, process.env.OWNCLASS_SECRET_KEY);
        const expectedSig = crypto.createHmac('sha256', verifyKey).update(JSON.stringify(mf.files)).digest('hex');
        if (expectedSig !== mf.hmacSha256) {
          mismatches.push('备份清单 HMAC-SHA256 签名不匹配');
        }
      } catch {
        mismatches.push('无法读取密钥校验备份清单 HMAC-SHA256 签名');
      }
    }
  }
  return { ok: mismatches.length === 0, manifest: mf, dir, mismatches };
}

export async function exportBackupAsZip(projectRoot, backupId) {
  const verified = verifyBackupIntegrity(projectRoot, backupId);
  if (!verified.ok) throw new Error('备份完整性校验未通过：' + verified.mismatches.join('，'));
  if (verified.manifest.format === 'ownclass-v3') return fs.readFileSync(path.join(verified.dir, 'archive.zip'));
  if (verified.manifest.format === 'ownclass-v2.2') {
    const { createZipBuffer } = await import('./zip-and-patch.mjs');
    const entries = [
      { relPath: 'backup-manifest.json', data: fs.readFileSync(path.join(verified.dir, 'backup-manifest.json')) },
    ];
    for (const file of verified.manifest.files) {
      if (!/^(?:workspace\.db|authority\.db|secret\.key|(?:media_public|artifacts_principal)\/.+)$/.test(file.path)) {
        throw new Error('v2.2 快照清单包含无法识别的文件。');
      }
      const absFile = path.join(verified.dir, file.path);
      const data = fs.readFileSync(absFile);
      const digest = crypto.createHash('sha256').update(data).digest('hex');
      if (digest !== file.sha256) throw new Error('v2.2 快照文件在导出期间发生变动。');
      entries.push({ relPath: file.path, data });
    }
    return createZipBuffer(entries);
  }
  // Old snapshots can be converted only with their original instance identity and key.
  const { snapshotOfflineInstance } = await import('../apps/server/dist/offline-backup.js');
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-legacy-backup-'));
  try {
    const input = path.join(staging, 'original');
    fs.mkdirSync(input);
    // Sign only files inventoried by the original backup. SQLite may create temporary sidecars here.
    for (const file of verified.manifest.files) {
      if (!/^(?:ownclass(?:\.(?:authority|annotation|cognitive))?\.db|secret\.key|(?:blobs|shared)\/.+)$/.test(file.path)) {
        throw new Error('旧快照清单包含无法识别的文件。');
      }
      const target = path.join(input, file.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(verified.dir, file.path), target, fs.constants.COPYFILE_EXCL);
      if (sha256File(target) !== file.sha256) throw new Error('旧快照文件在导出期间发生变动。');
    }
    return snapshotOfflineInstance(input, staging, readInstanceKey(input)).bytes;
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}

export async function restoreBackupSnapshot() {
  // Only the host's coordinated restore can preserve the live authority ledger.
  throw new Error(
    '旧版运维热备份快照的直接恢复已停用。请以实例管理员身份打开教师端「设置 → 备份与恢复」，' +
    '上传本实例的签名备份 ZIP。'
  );
}
