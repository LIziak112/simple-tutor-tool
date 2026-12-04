import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { createHostSnapshot } from './host-backup-service.js';

// The caller owns the kernel's startup lock, or is reading a verified immutable legacy backup.
export function snapshotOfflineInstance(dataDir: string, root: string, secret: string) {
  const databases = {
    'kernel.db': ['ownclass.db', 'runs'],
    'annotation.db': ['ownclass.annotation.db', 'node_annotations'],
    'cognitive.db': ['ownclass.cognitive.db', 'chat_session_transcripts'],
    'authority.db': ['ownclass.authority.db', 'recovery_identity'],
  } as const;
  const open = (name: string) => {
    const source = path.join(dataDir, name);
    if (!fs.lstatSync(source).isFile()) throw new Error('备份需要完整的四份实例数据库。');
    return new Database(source, { readonly: true, fileMustExist: true });
  };
  const authority = open('ownclass.authority.db');
  let instanceId: string;
  try {
    instanceId = z.object({ identity: z.uuid() }).parse(authority.prepare('SELECT identity FROM recovery_identity WHERE singleton=1').get()).identity;
  } finally { authority.close(); }
  return createHostSnapshot({
    root, roots: new Map([['blobs', path.join(dataDir, 'blobs')], ['shared', path.join(dataDir, 'shared')]]),
    secret, instanceId, createdAt: new Date().toISOString(),
    snapshotDatabases(staging) {
      for (const [target, [source, table]] of Object.entries(databases)) {
        const db = open(source);
        try {
          if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) throw new Error('备份数据库缺少必需表 ' + table);
          db.prepare('VACUUM INTO ?').run(path.join(staging, target));
        } finally { db.close(); }
      }
    },
  });
}
