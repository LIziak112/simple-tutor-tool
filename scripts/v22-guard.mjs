import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMENT_OR_STR_RE =
  /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g;
const stripComments = (s) =>
  s.replace(COMMENT_OR_STR_RE, (m, str) => (str !== undefined ? str : m.replace(/[^\n]/g, ' ')));
const LEGACY_RE =
  /['"`][^'"`\n]*(?:@learning-kernel\/|kernel-core|ownclass-plugins|ownclass-web-sdk|@ownclass\/(?:plugins|web-sdk|authority-store-legacy)|portal-compat-routes)/;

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
    if (
      !/^(ownclass-l[0-4]|authority-store|workspace-shell)\//.test(file) ||
      /(?:^|\/)(?:node_modules|tests|dist)\//.test(file) ||
      !/(?:\.[cm]?[jt]sx?|\/package\.json)$/.test(file)
    ) {
      continue;
    }
    const rawSrc = readFileSync(join(base, file), 'utf8');
    const src = file.endsWith('.json') ? rawSrc : stripComments(rawSrc);
    if (!file.endsWith('.json')) scanned += 1;
    if (LEGACY_RE.test(src)) {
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
  for (const appSub of ['apps/server/v22', 'apps/web/src/v22']) {
    const appDir = join(root, appSub);
    if (!existsSync(appDir)) continue;
    const appFiles = readdirSync(appDir, { recursive: true })
      .map((p) => String(p).replaceAll('\\', '/'))
      .sort();
    for (const file of appFiles) {
      if (
        /(?:^|\/)(?:node_modules|tests|dist)\//.test(file) ||
        !/(?:\.[cm]?[jt]sx?)$/.test(file) ||
        /(?:\.test|\.spec)\./.test(file)
      ) {
        continue;
      }
      const src = stripComments(readFileSync(join(appDir, file), 'utf8'));
      scanned += 1;
      if (LEGACY_RE.test(src)) return result('LEGACY');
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
