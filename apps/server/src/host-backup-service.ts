import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { fromBufferPromise } from 'yauzl';
import { z } from 'zod';
import { BACKUP_KEEP_COUNT, BACKUP_MAX_UPLOAD_BYTES, type BackupRestoreResult, type BackupSnapshotList } from '@tutor/contract';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import type { HostBlobErasure } from './host-blob-erasure.js';
import type { MultiKernelHostBundle } from './multikernel-routes.js';
import { createLearningPackZip, type LearningPackZipEntry } from './learning-pack-zip.js';

const SNAPSHOT_NAME = /^ownclass-[0-9T-]+-[0-9a-f-]+\.zip$/;
const MAX_ENTRIES = 10_000;
const manifestSchema = z.strictObject({
  format: z.literal('ownclass-v3'), version: z.literal(1), instanceId: z.uuid(), createdAt: z.iso.datetime(),
  files: z.array(z.strictObject({ path: z.string(), size: z.number().int().nonnegative(), sha256: z.string().regex(/^[0-9a-f]{64}$/) })).max(MAX_ENTRIES),
});
const DATABASE_FILES = ['kernel.db', 'annotation.db', 'cognitive.db', 'authority.db'] as const;
const REQUIRED_FILES = [...DATABASE_FILES, 'secret.key'];
const sha256 = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

export class BackupError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 403 | 409 | 413 | 500 = 400) { super(message); }
}
function invalid(message = '备份格式、完整性或实例身份不匹配。'): never { throw new BackupError('BACKUP_ZIP_INVALID', message); }
function tooLarge(): never { throw new BackupError('BACKUP_TOO_LARGE', '备份文件或展开大小超过 256 MB / 10000 个文件的上限。', 413); }

function portable(name: string): boolean {
  if (name.length > 1024 || name.includes('\\') || /[\x00-\x1f:]/.test(name)) return false;
  return name.split('/').every(segment => segment.length > 0 && segment !== '.' && segment !== '..' && !/[. ]$/.test(segment)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(segment));
}
function allowedFile(name: string): boolean {
  return portable(name) && (REQUIRED_FILES.some(file => name === file) || name === 'manifest.json' || name === 'manifest.hmac'
    || name.startsWith('blobs/') || name.startsWith('shared/'));
}
function assertRegularTree(root: string): void {
  if (!fs.existsSync(root)) return;
  const stat = fs.lstatSync(root);
  if (stat.isSymbolicLink() || !stat.isDirectory()) invalid('备份目录不能是符号链接或普通文件。');
  let parent = path.dirname(root);
  while (parent !== path.dirname(parent)) {
    if (fs.lstatSync(parent).isSymbolicLink()) invalid('备份目录的父目录不能是符号链接。');
    parent = path.dirname(parent);
  }
}

async function unpackArchive(bytes: Buffer): Promise<Map<string, Buffer>> {
  if (bytes.length > BACKUP_MAX_UPLOAD_BYTES) tooLarge();
  const zip = await fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true });
  const result = new Map<string, Buffer>();
  const names = new Set<string>();
  let total = 0;
  try {
    if (zip.entryCount > MAX_ENTRIES) tooLarge();
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
      if (!allowedFile(name) || names.has(name.toLowerCase()) || (mode !== 0 && mode !== 0x8000) || entry.isEncrypted()) invalid();
      names.add(name.toLowerCase());
      total += entry.uncompressedSize;
      if (total > BACKUP_MAX_UPLOAD_BYTES) tooLarge();
      const stream = await zip.openReadStreamPromise(entry);
      const parts: Buffer[] = [];
      let actual = 0;
      for await (const value of stream) {
        if (!Buffer.isBuffer(value)) invalid();
        actual += value.length;
        if (actual > entry.uncompressedSize || actual > BACKUP_MAX_UPLOAD_BYTES) { stream.destroy(); tooLarge(); }
        parts.push(value);
      }
      if (actual !== entry.uncompressedSize) invalid();
      result.set(name, Buffer.concat(parts));
    }
    return result;
  } finally { zip.close(); }
}

function collectTree(label: string, root: string, entries: LearningPackZipEntry[], budget: { bytes: number }): void {
  assertRegularTree(root);
  if (!fs.existsSync(root)) return;
  const visit = (dir: string, prefix: string) => {
    for (const child of fs.readdirSync(dir).sort()) {
      const filename = path.join(dir, child), entryPath = `${prefix}/${child}`;
      const st = fs.lstatSync(filename);
      if (st.isSymbolicLink() || !portable(entryPath)) invalid('备份包含不可移植路径或符号链接。');
      if (st.isDirectory()) visit(filename, entryPath);
      else if (st.isFile()) {
        budget.bytes += st.size;
        if (budget.bytes > BACKUP_MAX_UPLOAD_BYTES || entries.length >= MAX_ENTRIES - 2) tooLarge();
        entries.push({ path: entryPath, bytes: fs.readFileSync(filename) });
      } else invalid('备份目录包含不支持的特殊文件。');
    }
  };
  visit(root, label);
}

export function createHostSnapshot(options: {
  root: string;
  roots: ReadonlyMap<string, string>;
  secret: string;
  instanceId: string;
  createdAt: string;
  snapshotDatabases: (staging: string) => void;
}) {
  assertRegularTree(options.root);
  const staging = fs.mkdtempSync(path.join(options.root, '.snapshot-'));
  try {
    const entries: LearningPackZipEntry[] = [];
    options.snapshotDatabases(staging);
    const budget = { bytes: 0 };
    for (const file of DATABASE_FILES) {
      budget.bytes += fs.statSync(path.join(staging, file)).size;
      if (budget.bytes > BACKUP_MAX_UPLOAD_BYTES) tooLarge();
      entries.push({ path: file, bytes: fs.readFileSync(path.join(staging, file)) });
    }
    entries.push({ path: 'secret.key', bytes: Buffer.from(options.secret) });
    for (const [label, root] of options.roots) collectTree(label, root, entries, budget);
    const names = new Set<string>();
    for (const entry of entries) {
      const name = entry.path.toLowerCase();
      if (!allowedFile(entry.path) || names.has(name)) invalid('备份包含不可移植或大小写冲突的路径。');
      names.add(name);
    }
    const createdAt = options.createdAt;
    const manifest = Buffer.from(JSON.stringify({ format: 'ownclass-v3', version: 1,
      instanceId: z.uuid().parse(options.instanceId), createdAt,
      files: entries.map(entry => ({ path: entry.path, size: entry.bytes.length, sha256: sha256(entry.bytes) })),
    }));
    entries.push({ path: 'manifest.json', bytes: manifest }, { path: 'manifest.hmac', bytes: crypto.createHmac('sha256', options.secret).update(manifest).digest() });
    if (entries.length > MAX_ENTRIES || entries.reduce((total, entry) => total + entry.bytes.length, 0) > BACKUP_MAX_UPLOAD_BYTES) tooLarge();
    const bytes = createLearningPackZip(entries, createdAt);
    if (bytes.length > BACKUP_MAX_UPLOAD_BYTES) tooLarge();
    const filename = `ownclass-${createdAt.replace(/[:.Z]/g, '')}-${crypto.randomUUID()}.zip`;
    const archivePath = path.join(staging, 'archive.zip');
    fs.writeFileSync(archivePath, bytes, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(archivePath, path.join(options.root, filename));
    return { filename, bytes, fileCount: entries.length - 2 };
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}

export interface HostBackupDeps {
  readonly handle: RestartableOwnClassKernel;
  readonly multiKernel: MultiKernelHostBundle;
  readonly blobErasure: HostBlobErasure;
  readonly backupDir: string;
  readonly blobDir: string;
  readonly sharedDir: string;
  readonly nowIso: () => string;
  readonly secret: () => string;
}

/**
 * The live authority database is monotonic and is never restored over. Besides the
 * erasure ledger it carries content-free Host memo tombstones and sequence high-water
 * state; the signed authority.db export includes those tables without creating a fifth
 * restore participant.
 */
export class HostBackupService {
  private readonly root: string;
  private readonly roots: ReadonlyMap<string, string>;
  private pendingTrees: { target: string; staged: string; previous: string; movedOld: boolean; movedNew: boolean }[] = [];
  constructor(private readonly deps: HostBackupDeps) {
    this.root = path.resolve(deps.backupDir);
    this.roots = new Map([['blobs', path.resolve(deps.blobDir)], ['shared', path.resolve(deps.sharedDir)]]);
    const dirs = [this.root, ...this.roots.values()];
    if (dirs.some((dir, i) => dirs.some((other, j) => i !== j && (dir === other || dir.startsWith(other + path.sep))))) {
      throw new Error('Backup, blob and shared directories must be separate non-nested paths.');
    }
    fs.mkdirSync(this.root, { recursive: true });
    assertRegularTree(this.root);
    deps.multiKernel.authorityStore.getRecoveryIdentity();
    deps.multiKernel.recoveryCoordinator.registerAuthoritativeStore({
      storeId: 'host-attachments',
      restoreFromBackup: () => {
        try {
          for (const tree of this.pendingTrees) {
            assertRegularTree(tree.target);
            if (fs.existsSync(tree.target)) { fs.renameSync(tree.target, tree.previous); tree.movedOld = true; }
            fs.renameSync(tree.staged, tree.target); tree.movedNew = true;
          }
          deps.blobErasure.captureRecoverySnapshot();
        } catch (error) { this.rollbackTrees(); throw error; }
      },
      rollbackRestore: () => this.rollbackTrees(),
      forceApplyErasure: record => { deps.blobErasure.replayRecoveryErasure(record); },
    });
  }
  private rollbackTrees(): void {
    for (const tree of [...this.pendingTrees].reverse()) {
      if (tree.movedNew) { fs.renameSync(tree.target, tree.staged); tree.movedNew = false; }
      if (tree.movedOld) { fs.renameSync(tree.previous, tree.target); tree.movedOld = false; }
    }
    this.deps.blobErasure.clearRecoverySnapshot();
  }
  private hmac(bytes: Buffer): Buffer { return crypto.createHmac('sha256', this.deps.secret()).update(bytes).digest(); }
  snapshot() {
    const result = createHostSnapshot({
      root: this.root, roots: this.roots, secret: this.deps.secret(),
      createdAt: this.deps.nowIso(), instanceId: this.deps.multiKernel.authorityStore.getRecoveryIdentity(),
      snapshotDatabases: staging => {
        this.deps.handle.backupToFile(path.join(staging, 'kernel.db'));
        this.deps.multiKernel.annotationStore.backupToFile(path.join(staging, 'annotation.db'));
        this.deps.multiKernel.cognitiveStore.backupToFile(path.join(staging, 'cognitive.db'));
        this.deps.multiKernel.authorityStore.backupToFile(path.join(staging, 'authority.db'));
      },
    });
    for (const old of this.list().snapshots.slice(BACKUP_KEEP_COUNT)) fs.unlinkSync(path.join(this.root, old.filename));
    return result;
  }
  list(): BackupSnapshotList {
    assertRegularTree(this.root);
    return { snapshots: fs.readdirSync(this.root).filter(name => SNAPSHOT_NAME.test(name)).flatMap(filename => {
      const st = fs.lstatSync(path.join(this.root, filename));
      return st.isFile() && !st.isSymbolicLink() ? [{ filename, createdAt: st.mtime.toISOString(), sizeBytes: st.size }] : [];
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.filename.localeCompare(a.filename)) };
  }
  async restoreDatabaseSnapshot(name: string, databasePath: string) {
    // A database-only restore replays deletions against the current attachments.
    // Keep the original tree available to the same rollback participant as ZIP restores.
    const target = path.resolve(this.deps.blobDir);
    assertRegularTree(target);
    const temp = fs.mkdtempSync(path.join(path.dirname(target), '.ownclass-restore-'));
    const staged = path.join(temp, 'new');
    try {
      if (fs.existsSync(target)) {
        fs.cpSync(target, staged, { recursive: true, filter: file => {
          const stat = fs.lstatSync(file);
          if (!stat.isFile() && !stat.isDirectory()) invalid('附件目录包含不支持的文件链接。');
          return true;
        } });
      } else {
        fs.mkdirSync(staged);
      }
      this.pendingTrees.push({ target, staged, previous: path.join(temp, 'previous'), movedOld: false, movedNew: false });
      return await this.deps.multiKernel.restoreWithAuthority(name, databasePath);
    } finally {
      if (!this.deps.multiKernel.recoveryCoordinator.isWritesPaused()) {
        this.deps.blobErasure.clearRecoverySnapshot();
        this.pendingTrees = [];
        fs.rmSync(temp, { recursive: true, force: true });
      }
    }
  }
  async restore(bytes: Buffer): Promise<BackupRestoreResult> {
    let files: Map<string, Buffer>;
    try { files = await unpackArchive(bytes); } catch (error) { if (error instanceof BackupError) throw error; return invalid('ZIP 无法读取或结构不合法。'); }
    const manifestBytes = files.get('manifest.json'), signature = files.get('manifest.hmac');
    if (!manifestBytes || !signature || signature.length !== 32 || !crypto.timingSafeEqual(signature, this.hmac(manifestBytes))) invalid('备份签名无效；请使用本实例密钥对应的完整 v3 备份。');
    let parsed: unknown;
    try { parsed = JSON.parse(manifestBytes.toString('utf8')); } catch { return invalid(); }
    const manifest = manifestSchema.safeParse(parsed);
    if (!manifest.success || manifest.data.instanceId !== this.deps.multiKernel.authorityStore.getRecoveryIdentity()) invalid('备份不属于本实例，不能覆盖当前删除账本。');
    const paths = new Set(manifest.data.files.map(file => file.path));
    if (paths.size !== manifest.data.files.length || files.size !== paths.size + 2 || REQUIRED_FILES.some(name => !paths.has(name))) invalid();
    for (const file of manifest.data.files) {
      const data = files.get(file.path);
      if (!data || data.length !== file.size || sha256(data) !== file.sha256) invalid('备份校验和不匹配。');
    }
    if (files.get('secret.key')?.toString() !== this.deps.secret()) invalid('运行密钥与备份不一致。');
    assertRegularTree(this.root);
    const id = `restore-${crypto.randomUUID()}.db`;
    const stagedDb = path.join(this.root, id);
    const dbPaths = [stagedDb, `${stagedDb}.annotation.db`, `${stagedDb}.cognitive.db`];
    const tempDirs: string[] = [];
    let touched = false;
    try {
      const requiredTables = ['runs', 'node_annotations', 'chat_session_transcripts'];
      for (const [i, file] of ['kernel.db', 'annotation.db', 'cognitive.db'].entries()) {
        const target = dbPaths[i]!;
        fs.writeFileSync(target, files.get(file)!, { flag: 'wx', mode: 0o600 });
        const probe = new Database(target, { readonly: true, fileMustExist: true });
        try {
          if (probe.pragma('quick_check', { simple: true }) !== 'ok') invalid('SQLite 完整性校验失败。');
          const tables = z.array(z.object({ name: z.string() })).parse(probe.prepare("SELECT name FROM sqlite_master WHERE type='table'").all());
          if (!tables.some(table => table.name === requiredTables[i])) invalid('备份数据库缺少必需的数据表。');
        } finally { probe.close(); }
      }
      for (const [label, target] of this.roots) {
        assertRegularTree(target);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const temp = fs.mkdtempSync(path.join(path.dirname(target), '.ownclass-restore-')); tempDirs.push(temp);
        const staged = path.join(temp, 'new'), previous = path.join(temp, 'previous'); fs.mkdirSync(staged);
        for (const [file, data] of files) {
          if (!file.startsWith(label + '/')) continue;
          const dest = path.join(staged, file.slice(label.length + 1));
          fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, data, { flag: 'wx', mode: 0o600 });
        }
        this.pendingTrees.push({ target, staged, previous, movedOld: false, movedNew: false });
      }
      this.snapshot();
      touched = true;
      await this.deps.multiKernel.restoreWithAuthority(id, stagedDb);
      return { dbFilename: 'kernel.db', snapshotTime: manifest.data.createdAt, restoredFiles: manifest.data.files.length - 2, sessionWarning: true };
    } catch (error) {
      if (error instanceof BackupError) throw error;
      if (this.deps.multiKernel.recoveryCoordinator.isWritesPaused()) throw new BackupError('BACKUP_ROLLBACK_FAILED', '自动回滚未完成，系统已停止访问；恢复暂存目录已保留，请联系管理员。', 500);
      throw new BackupError(touched ? 'BACKUP_RESTORE_FAILED' : 'BACKUP_ZIP_INVALID', touched ? '恢复失败，已回滚到恢复前的数据。' : '备份数据库无法读取。', touched ? 500 : 400);
    } finally {
      if (!this.deps.multiKernel.recoveryCoordinator.isWritesPaused()) {
        this.deps.blobErasure.clearRecoverySnapshot();
        this.pendingTrees = [];
        for (const target of dbPaths) fs.rmSync(target, { force: true });
        for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}
