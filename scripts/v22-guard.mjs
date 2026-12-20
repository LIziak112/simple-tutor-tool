import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function scan(root, { requireNonEmpty = true } = {}) {
  let scanned = 0;
  const result = (reason) => ({ reason, scanned });
  const base = join(root, 'packages');
  if (!existsSync(base)) {
    return result(requireNonEmpty ? 'EMPTY' : '');
  }
  const entries = readdirSync(base, { recursive: true })
    .map((p) => String(p).replaceAll('\\', '/'))
    .sort();
  for (const file of entries) {
    if (file.startsWith('ownclass-plugins/') || file.startsWith('ownclass-web-sdk/')) continue;
    if (
      !/^(ownclass-[^/]+|authority-store|workspace-shell)\//.test(file) ||
      /(^|\/(?:node_modules|tests|dist))\//.test(file) ||
      !/(?:\.[cm]?[jt]sx?|\/package\.json)$/.test(file)
    ) {
      continue;
    }
    const src = readFileSync(join(base, file), 'utf8');
    if (!file.endsWith('.json')) scanned += 1;
    if (
      /['"`][^'"`\n]*(?:@learning-kernel\/|kernel-core|ownclass-plugins|ownclass-web-sdk|@ownclass\/(?:plugins|web-sdk|authority-store-legacy))/.test(
        src,
      )
    ) {
      return result('LEGACY');
    }
    const layer = file.match(/^ownclass-l([0-4])\//)?.[1];
    if (layer && !file.endsWith('.json')) {
      for (const m of src.matchAll(/\bimport\s*\(([^)]*)\)/g)) {
        if (!/^\s*(?:'[^'\n]+'|"[^"\n]+"|`[^`${}\n]+`)\s*$/.test(m[1])) {
          return result('REVERSE');
        }
      }
    }
    if (layer && /['"`](?:apps\/|(?:[^'"`\n]*\/)?apps\/)/.test(src)) {
      return result('REVERSE');
    }
    if (layer && layer <= '2' && /['"`][^'"`\n]*workspace-shell/.test(src)) {
      return result('REVERSE');
    }
    if (layer) {
      for (const [, target] of src.matchAll(/['"`][^'"`\n]*?(?:@ownclass\/l|ownclass-l)([0-4])/g)) {
        if (target > layer) return result('REVERSE');
      }
    }
  }
  if (scanned === 0 && requireNonEmpty) return result('EMPTY');
  return result('');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = scan(process.argv[2] ?? process.cwd(), { requireNonEmpty: true });
  process.stdout.write(`${JSON.stringify(r)}\n`);
  if (r.reason) process.exitCode = 1;
}
