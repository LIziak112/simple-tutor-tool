import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

export function snapshotDirectory(root) {
  const entries = new Map();
  function visit(path, name) {
    const stat = lstatSync(path, { bigint: true });
    const { dev, ino, birthtimeNs, mtimeNs, mode } = stat;
    const identity = { dev, ino, birthtimeNs, mtimeNs, mode };
    if (stat.isDirectory()) {
      entries.set(name, identity);
      for (const child of readdirSync(path).sort()) visit(join(path, child), name ? name + '/' + child : child);
    } else if (stat.isSymbolicLink()) {
      entries.set(name, { ...identity, link: readlinkSync(path) });
    } else if (stat.isFile()) {
      const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
      entries.set(name, { ...identity, sha256 });
    } else {
      throw new Error('遇到未识别的文件类型 ' + name);
    }
  }
  visit(root, '');
  return entries;
}
