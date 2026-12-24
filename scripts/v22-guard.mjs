import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';

const layers = Array.from({ length: 5 }, (_, i) => 'packages/ownclass-l' + i);
const required = [
  ...layers,
  'packages/authority-store/v22',
  'packages/workspace-shell/src',
  'packages/kits/ink-kit/src',
  'apps/server/v22',
  'apps/web/src/portals',
  'apps/web/src/portals/clients',
  'apps/web/src/kernel',
  'apps/web/src/features/ink',
  'apps/web/src/v22',
  'apps/web/src/App.tsx',
  'apps/web/src/main.tsx',
];

// 门户与客户端分别验收。共享包和前端其他页面也要检查，防止把旧调用移到相邻目录。
const roots = [
  ...layers,
  'packages/authority-store', 'packages/workspace-shell', 'packages/kits/ink-kit',
  'packages/contract/src', 'packages/grading/src', 'packages/md-dsl/src',
  'apps/server/v22', 'apps/web/src',
];
const ignored = /^(?:node_modules|dist|build|coverage|tests?|__tests__|fixtures|__fixtures__|__mocks__|__snapshots__)$/;
const source = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const testFile = /\.(?:test|spec)\./;
const commentOrString = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
const imports = /\b(import|export|require)\s*(?:(\()\s*|((?:type\s+)?(?:[\w$]+\s*,?\s*)?(?:\*\s*(?:as\s+[\w$]+)?|\{[^{};]*\})?)\s*from\s*)?['"\x60]([^'"\x60\r\n]+)['"\x60]/g;
const calls = /\b(?:import|require)\s*\(([^)]*)\)/g;
const literal = /^\s*(?:'[^'\n]+'|"[^"\n]+"|\x60[^\x60$]+\x60)\s*(?:,|\s*$)/;
const legacy = /(?:^|\/)(?:@learning-kernel\/|(?:v22-migrator-|migrate-v[23]-)[\w.-]+|(?:@ownclass\/(?:plugins|web-sdk|authority-store-legacy)|kernel-core|kernel-runtime|ownclass-plugins|ownclass-web-sdk|annotation-store|cognitive-core|portal-compat-routes)(?:[./]|$))/;
const layerRef = /(?:^|\/)(?:@ownclass\/l|ownclass-l)([0-4])(?:[./]|$)/;
const frontend = /^(?:apps\/web\/|packages\/(?:workspace-shell|kits\/))/;
const persistence = /(?:^|\/)(?:apps\/server|@ownclass\/server|authority-store|better-sqlite3|node:sqlite)(?:[./]|$)/;
const ui = /(?:^|\/)(?:workspace-shell|ink-kit|apps\/web)(?:[./]|$)/;
const oldTable = /\b(?:(?:from|join|update|into|table|references|on)\s+(?:(?:if\s+(?:not\s+)?exists|or\s+\w+)\s+)?(?:['"\x60\[]?\w+['"\x60\]]?\s*\.\s*)?|(?:table_(?:x?info)|table|query|prepare|exec)\s*\(\s*|name\s*=\s*)['"\x60\[]?(host_[a-z0-9_]*)/gi;

const fixes = {
  EMPTY: '补齐该位置的生产源码，测试、声明和构建产物不能替代。',
  LEGACY: '改用 v2.2 契约与适配器，移除旧包、旧路由或迁移器引用。',
  REVERSE: '按 L4 到 L0 单向依赖，前端经服务端访问存储，动态导入使用固定路径。',
  HOST_TABLE: '只在独立迁移器读取旧表，运行时改读双库中的原生数据。',
};

function exitPackage(file, reason) {
  if (reason === 'HOST_TABLE') return 'P13';
  if (reason !== 'LEGACY') return '';
  if (/teacher|grading/i.test(file)) return 'P10';
  if (/mcp/i.test(file)) return 'P30';
  if (/ai[-_]|AiCompanion/.test(file)) return 'P31';
  if (/ink|annotation|scratchpad|toolmount/i.test(file)) return 'P27';
  if (/\/portals\/|\/(?:App|main)\.tsx$/.test(file)) return 'P23';
  if (/\/kernel\//.test(file)) return 'P26';
  return 'UNASSIGNED';
}

function dependency(file, spec) {
  const clean = spec.split(/[?#]/, 1)[0].replaceAll('\\', '/');
  const target = clean.startsWith('.') ? posix.join(posix.dirname(file), clean) : posix.normalize(clean);
  if (legacy.test(target) || legacy.test(clean) || /^apps\/server\/(?:src|dist)\//.test(target)) return 'LEGACY';
  const layer = layerRef.exec(file)?.[1];
  const to = layerRef.exec(target)?.[1];
  if (layer && (to > layer || /(?:^|\/)apps\//.test(target) || ui.test(target) || persistence.test(target))) return 'REVERSE';
  if (frontend.test(file) && (persistence.test(target) || to > '0')) return 'REVERSE';
  if (file.startsWith('apps/server/v22/') && ui.test(target)) return 'REVERSE';
  return '';
}

function typeOnly(clause, suffix, prefix) {
  if (/^type\s+[*{\w$]/.test(clause)) return true;
  if (clause.startsWith('{')) {
    const names = clause.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean);
    return names.length > 0 && names.every((s) => /^type\s+(?!as\b)/.test(s));
  }
  return /\btypeof\s+$/.test(prefix) || /^\s*\.\s*(?!then\b|catch\b|finally\b)[\w$]/.test(suffix);
}

function checkSource(file, src, add) {
  if (file.endsWith('.json')) {
    for (const m of src.matchAll(/"([^"\r\n]+)"\s*:/g)) {
      const reason = dependency(file, m[1]);
      if (reason) add(reason, m.index + 1, m[1], 'manifest');
    }
    return;
  }
  for (const m of src.matchAll(imports)) {
    const [, , call, clause = '', spec] = m;
    const reason = dependency(file, spec);
    if (!reason) continue;
    const end = m.index + m[0].length;
    const isType = typeOnly(clause.trim(), call ? src.slice(end + 1) : '', call ? src.slice(0, m.index) : '');
    add(reason, end - spec.length - 1, spec, isType ? 'type' : 'runtime');
  }
  for (const m of src.matchAll(calls)) {
    if (!literal.test(m[1])) add('REVERSE', m.index, m[1].trim(), 'runtime');
  }
  for (const m of src.matchAll(oldTable)) {
    add('HOST_TABLE', m.index + m[0].length - m[1].length, m[1], 'sql');
  }
}

export function isV22Path(file) {
  return roots.some((dir) => file.startsWith(dir + '/'));
}

export function isV22Project(root) {
  return ['.git', 'scripts/v22-guard.mjs', 'apps/server/v22', 'apps/web/src/v22', 'packages/authority-store/v22', ...layers]
    .some((rel) => existsSync(join(root, rel)));
}

function discover(root) {
  const files = [];
  const manifests = [];
  function walk(dir) {
    for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (item.name.startsWith('.')) continue;
      const file = dir + '/' + item.name;
      if (item.isDirectory() && !ignored.test(item.name)) walk(file);
      if (!item.isFile()) continue;
      if (source.test(item.name) && !testFile.test(item.name)) files.push(file);
      if (item.name === 'package.json') manifests.push(file);
    }
  }
  for (const dir of roots) if (existsSync(join(root, dir))) walk(dir);
  return { files: files.sort(), manifests: manifests.sort() };
}

export function scan(root, { requireNonEmpty = true } = {}) {
  const { files, manifests } = discover(root);
  const covered = new Set();
  const violations = [];
  for (const file of [...files, ...manifests]) {
    const raw = readFileSync(join(root, file), 'utf8');
    const src = raw.replace(commentOrString, (m, str) => str ?? m.replace(/[^\n]/g, ' '));
    if (src.trim() && !/\.d\.[cm]?ts$/.test(file)) {
      for (const dir of required) {
        if (dir === 'apps/web/src/portals' && file.startsWith(dir + '/clients/')) continue;
        if (file === dir || file.startsWith(dir + '/') && !file.endsWith('.json')) covered.add(dir);
      }
    }
    checkSource(file, src, (reason, offset, target, kind) => {
      const prefix = raw.slice(0, offset);
      const line = prefix.split('\n').length;
      const column = [...prefix.slice(prefix.lastIndexOf('\n') + 1)].length + 1;
      violations.push({ reason, file, line, column, target, kind, exitPackage: exitPackage(file, reason), fix: fixes[reason] });
    });
  }
  if (requireNonEmpty) {
    for (const file of required) {
      if (!covered.has(file)) {
        violations.push({ reason: 'EMPTY', file, line: 1, column: 1, target: file, kind: 'source', exitPackage: '', fix: fixes.EMPTY });
      }
    }
  }
  violations.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.column - b.column));
  return { reason: violations[0]?.reason ?? '', scanned: files.length, files, manifests, violations };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = scan(process.argv[2] ?? process.cwd());
  process.stdout.write(JSON.stringify(report) + '\n');
  if (report.reason) process.exitCode = 1;
}
