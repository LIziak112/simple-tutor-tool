import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { fromBufferPromise } from 'yauzl';
import { z } from 'zod';
import { BACKUP_KEEP_COUNT, BACKUP_MAX_UPLOAD_BYTES, type BackupRestoreResult, type BackupSnapshotList } from '@tutor/contract';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import type { HostBlobErasure } from './host-blob-erasure.js';
import type { MultiKernelHostBundle } from './multikernel-coordinator.js';
import { createLearningPackZip, createLearningPackZipAsync, type LearningPackZipEntry } from './learning-pack-zip.js';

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

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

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
      try {
        for await (const value of stream) {
          if (!Buffer.isBuffer(value)) invalid();
          actual += value.length;
          if (actual > entry.uncompressedSize || actual > BACKUP_MAX_UPLOAD_BYTES) tooLarge();
          parts.push(value);
        }
        if (actual !== entry.uncompressedSize) invalid();
      } finally {
        stream.destroy();
      }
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

function linkOrCopyFile(sourcePath: string, stagedPath: string): void {
  fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
  try {
    fs.linkSync(sourcePath, stagedPath);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'EXDEV' || code === 'EMLINK' || code === 'ENOTSUP' || code === 'EPERM' || code === 'EACCES') {
      fs.copyFileSync(sourcePath, stagedPath, fs.constants.COPYFILE_EXCL);
      return;
    }
    throw error;
  }
}

type StagedFileRecord =
  | { readonly kind: 'disk'; readonly entryPath: string; readonly stagedPath: string }
  | { readonly kind: 'memory'; readonly entryPath: string; readonly bytes: Buffer };

export interface StagedHostSnapshot {
  readonly staging: string;
  readonly secret: string;
  readonly instanceId: string;
  readonly createdAt: string;
  readonly records: readonly StagedFileRecord[];
}

function freezeTreeWithHardlinks(
  label: string,
  root: string,
  stagedTreeDir: string,
  records: StagedFileRecord[],
  budget: { bytes: number },
): void {
  assertRegularTree(root);
  if (!fs.existsSync(root)) return;
  const visit = (dir: string, prefix: string, stagedDir: string) => {
    for (const child of fs.readdirSync(dir).sort()) {
      const sourcePath = path.join(dir, child);
      const entryPath = `${prefix}/${child}`;
      const stagedPath = path.join(stagedDir, child);
      const st = fs.lstatSync(sourcePath);
      if (st.isSymbolicLink() || !portable(entryPath)) invalid('备份包含不可移植路径或符号链接。');
      if (st.isDirectory()) {
        visit(sourcePath, entryPath, stagedPath);
      } else if (st.isFile()) {
        budget.bytes += st.size;
        if (budget.bytes > BACKUP_MAX_UPLOAD_BYTES || records.length >= MAX_ENTRIES - 2) tooLarge();
        linkOrCopyFile(sourcePath, stagedPath);
        records.push({ kind: 'disk', entryPath, stagedPath });
      } else {
        invalid('备份目录包含不支持的特殊文件。');
      }
    }
  };
  visit(root, label, stagedTreeDir);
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
    const secretBytes = Buffer.from(options.secret);
    budget.bytes += secretBytes.byteLength;
    if (budget.bytes > BACKUP_MAX_UPLOAD_BYTES) tooLarge();
    entries.push({ path: 'secret.key', bytes: secretBytes });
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

type HostBackupDeps = {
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
  private pruneSnapshots(): void {
    for (const old of this.list().snapshots.slice(BACKUP_KEEP_COUNT)) {
      fs.rmSync(path.join(this.root, old.filename), { force: true });
    }
  }

  /**
   * Phase 1 (runs inside short write fence): VACUUMs the 4 SQLite planes into `staging/`
   * and freezes `blobs/` + `shared/` via hardlink tree (`fs.linkSync`, falling back to `copyFileSync` on `EXDEV`).
   */
  stageSnapshot(): StagedHostSnapshot {
    assertRegularTree(this.root);
    const staging = fs.mkdtempSync(path.join(this.root, '.snapshot-'));
    try {
      const secret = this.deps.secret();
      const createdAt = this.deps.nowIso();
      const instanceId = z.uuid().parse(this.deps.multiKernel.authorityStore.getRecoveryIdentity());
      this.deps.handle.backupToFile(path.join(staging, 'kernel.db'));
      this.deps.multiKernel.annotationStore.backupToFile(path.join(staging, 'annotation.db'));
      this.deps.multiKernel.cognitiveStore.backupToFile(path.join(staging, 'cognitive.db'));
      this.deps.multiKernel.authorityStore.backupToFile(path.join(staging, 'authority.db'));

      const records: StagedFileRecord[] = [];
      const budget = { bytes: 0 };
      for (const file of DATABASE_FILES) {
        const stagedDbPath = path.join(staging, file);
        budget.bytes += fs.statSync(stagedDbPath).size;
        if (budget.bytes > BACKUP_MAX_UPLOAD_BYTES) tooLarge();
        records.push({ kind: 'disk', entryPath: file, stagedPath: stagedDbPath });
      }
      const secretBytes = Buffer.from(secret);
      budget.bytes += secretBytes.byteLength;
      if (budget.bytes > BACKUP_MAX_UPLOAD_BYTES) tooLarge();
      records.push({ kind: 'memory', entryPath: 'secret.key', bytes: secretBytes });

      for (const [label, rootDir] of this.roots) {
        freezeTreeWithHardlinks(label, rootDir, path.join(staging, 'trees', label), records, budget);
      }

      const names = new Set<string>();
      for (const rec of records) {
        const name = rec.entryPath.toLowerCase();
        if (!allowedFile(rec.entryPath) || names.has(name)) invalid('备份包含不可移植或大小写冲突的路径。');
        names.add(name);
      }
      return { staging, secret, instanceId, createdAt, records };
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Phase 2 (runs outside write fence): asynchronously reads immutable staged files,
   * computes SHA-256 + manifest HMAC, compresses ZIP without blocking the event loop, and cleans `staging/`.
   */
  async finalizeStagedSnapshot(staged: StagedHostSnapshot) {
    try {
      const entries: LearningPackZipEntry[] = [];
      let totalBytes = 0;
      for (const rec of staged.records) {
        const bytes = rec.kind === 'memory' ? rec.bytes : await fs.promises.readFile(rec.stagedPath);
        totalBytes += bytes.byteLength;
        if (totalBytes > BACKUP_MAX_UPLOAD_BYTES) tooLarge();
        entries.push({ path: rec.entryPath, bytes });
      }
      const manifest = Buffer.from(JSON.stringify({
        format: 'ownclass-v3',
        version: 1,
        instanceId: staged.instanceId,
        createdAt: staged.createdAt,
        files: entries.map(entry => ({ path: entry.path, size: entry.bytes.length, sha256: sha256(entry.bytes) })),
      }));
      const hmacBytes = crypto.createHmac('sha256', staged.secret).update(manifest).digest();
      entries.push({ path: 'manifest.json', bytes: manifest }, { path: 'manifest.hmac', bytes: hmacBytes });
      if (entries.length > MAX_ENTRIES || totalBytes + manifest.byteLength + hmacBytes.byteLength > BACKUP_MAX_UPLOAD_BYTES) {
        tooLarge();
      }
      const bytes = await createLearningPackZipAsync(entries, staged.createdAt);
      if (bytes.length > BACKUP_MAX_UPLOAD_BYTES) tooLarge();
      const filename = `ownclass-${staged.createdAt.replace(/[:.Z]/g, '')}-${crypto.randomUUID()}.zip`;
      const archivePath = path.join(staged.staging, 'archive.zip');
      fs.writeFileSync(archivePath, bytes, { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(archivePath, path.join(this.root, filename));
      this.pruneSnapshots();
      return { filename, bytes, fileCount: entries.length - 2 };
    } finally {
      fs.rmSync(staged.staging, { recursive: true, force: true });
    }
  }

  async snapshot() {
    const staged = this.stageSnapshot();
    return this.finalizeStagedSnapshot(staged);
  }

  list(): BackupSnapshotList {
    assertRegularTree(this.root);
    return { snapshots: fs.readdirSync(this.root).filter(name => SNAPSHOT_NAME.test(name)).flatMap(filename => {
      const st = fs.lstatSync(path.join(this.root, filename));
      return st.isFile() && !st.isSymbolicLink() ? [{ filename, createdAt: st.mtime.toISOString(), sizeBytes: st.size }] : [];
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.filename.localeCompare(a.filename)) };
  }
  async restore(bytes: Buffer): Promise<BackupRestoreResult> {
    if (this.deps.multiKernel.inMemory) invalid('内存数据库实例不支持文件备份恢复。');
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
      try {
        await this.snapshot();
      } catch (snapError) {
        if (!(snapError instanceof BackupError && snapError.code === 'BACKUP_TOO_LARGE')) {
          throw snapError;
        }
      }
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
