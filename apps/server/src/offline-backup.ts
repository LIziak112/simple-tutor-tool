import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { createHostSnapshot } from './host-backup-service.js';

function stageCleanWritableDatabase(sourceDir: string, stageDir: string, filename: string): Database.Database {
  const source = path.join(sourceDir, filename);
  const stat = fs.lstatSync(source, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('备份需要完整的四份实例数据库。');
  }
  const staged = path.join(stageDir, filename);
  fs.copyFileSync(source, staged, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(staged, 0o600);

  const walSource = `${source}-wal`;
  const walStat = fs.lstatSync(walSource, { throwIfNoEntry: false });
  if (walStat) {
    if (!walStat.isFile() || walStat.isSymbolicLink()) {
      throw new Error('备份数据库包含非法的 WAL 文件。');
    }
    const stagedWal = `${staged}-wal`;
    fs.copyFileSync(walSource, stagedWal, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(stagedWal, 0o600);
  }

  const db = new Database(staged, { fileMustExist: true });
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// The caller owns the kernel's startup lock, or is reading a verified immutable legacy backup.
export function snapshotOfflineInstance(dataDir: string, root: string, secret: string) {
  const databases = {
    'kernel.db': ['ownclass.db', 'runs'],
    'annotation.db': ['ownclass.annotation.db', 'node_annotations'],
    'cognitive.db': ['ownclass.cognitive.db', 'chat_session_transcripts'],
    'authority.db': ['ownclass.authority.db', 'recovery_identity'],
  } as const;
  fs.mkdirSync(root, { recursive: true });
  const walStage = fs.mkdtempSync(path.join(root, '.offline-wal-'));
  try {
    const authority = stageCleanWritableDatabase(dataDir, walStage, 'ownclass.authority.db');
    let instanceId: string;
    try {
      instanceId = z
        .object({ identity: z.uuid() })
        .parse(authority.prepare('SELECT identity FROM recovery_identity WHERE singleton=1').get()).identity;
    } finally {
      authority.close();
    }
    return createHostSnapshot({
      root,
      roots: new Map([
        ['blobs', path.join(dataDir, 'blobs')],
        ['shared', path.join(dataDir, 'shared')],
      ]),
      secret,
      instanceId,
      createdAt: new Date().toISOString(),
      snapshotDatabases(staging) {
        for (const [target, [source, table]] of Object.entries(databases)) {
          const db =
            source === 'ownclass.authority.db'
              ? new Database(path.join(walStage, source), { readonly: true, fileMustExist: true })
              : stageCleanWritableDatabase(dataDir, walStage, source);
          try {
            if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
              throw new Error('备份数据库缺少必需表 ' + table);
            }
            db.prepare('VACUUM INTO ?').run(path.join(staging, target));
          } finally {
            db.close();
          }
        }
      },
    });
  } finally {
    fs.rmSync(walStage, { recursive: true, force: true });
  }
}
