import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const SOFT_LIMIT = 500;
const HARD_LIMIT = 1000;
const BASELINE_FILE = 'scripts/file-size-baseline.json';

// 纳入检查的代码文件：ts tsx js jsx mjs cjs mts cts。文档、JSON、SQL、CSS 的体量不代表职责混杂，不计。
const CODE_EXT = /\.[cm]?[jt]sx?$/;

// 豁免（仓库根相对路径，/ 分隔）：测试与 E2E、fixtures、声明文件、数据库迁移、生成产物、
// 技能镜像（源头 .claude/skills 受检，.codex / .zcode 镜像不重复计）、计划 / 报告 / 样例 / 文档。
const EXEMPT_PATTERNS = [
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /\.d\.ts$/,
  /^e2e\//,
  /^test-support\//,
  /(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__|__mocks__|__snapshots__)\//,
  /^apps\/server\/src\/db\/migrations\//,
  /^(?:docs|plans|reports|samples|dsl-kit)\//,
  /^\.(?:codex|zcode)\/skills\//,
  /(?:^|\/)generated\//,
  /\.(?:gen|generated)\.[cm]?[jt]sx?$/,
];
// 文件头部（前 5 行）带生成标记的也豁免
const GENERATED_MARK = /@generated|AUTO-GENERATED|自动生成/;

const COHESION_ADVISORY_GUIDANCE = [
  '请结合刚写完的代码结构自行判断【保持单文件内聚】还是【按职责边界剥离】：',
  '  1. 应保持不拆（直接收口或继续写）：若文件围绕单一连贯职责（完整单步表单、单题型视图、单状态机闭环），对外仅 1–3 个窄入口，且拆开会导致跨文件透传 ≥5 个参数/Props 或改一处需两份文件并排对照（Co-change），请保持单文件内聚，辅助小函数留作同文件私有函数。',
  '  2. 应按职责剥离：仅当文件混杂了正交职责（纯计算/Zod 校验 + 重型独立子视图 + 外部 IO 适配），且拆出后子模块入口窄（1–3 个导出）、零 index.ts 桶文件、修改半径互不牵连时才拆分；严禁拆出 <50 行的单函数碎文件。',
];

const HARD_LIMIT_SPLIT_GUIDANCE =
  '超过 1000 行硬上限必须按正交职责整块剥离（纯领域计算/校验、外部 IO 适配或自包含重子视图，目标 150–500 行/模块）；严禁按行数腰斩、严禁制造大参数袋透传层、严禁拆出 <50 行碎文件或新建 index.ts 桶文件。';

function countLines(text) {
  if (text === '') return 0;
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
}

function isSource(path) {
  return CODE_EXT.test(path) && !EXEMPT_PATTERNS.some(pattern => pattern.test(path));
}

function tryGitText(root, gitArgs) {
  try {
    return execFileSync('git', gitArgs, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

function tryGitLines(root, gitArgs) {
  const out = tryGitText(root, gitArgs);
  return out === null ? null : out.split(/\0|\r?\n/).filter(Boolean);
}

function previousLinesAtRef(root, baseRef, path) {
  if (!baseRef) return 0;
  const oldText = tryGitText(root, ['show', `${baseRef}:${path}`]);
  return oldText === null ? 0 : countLines(oldText);
}

function discoverChangeContext(root, allSourcePaths) {
  const headSha = tryGitLines(root, ['rev-parse', '--verify', 'HEAD^{commit}'])?.[0] ?? null;
  if (!headSha) return { baseRef: null, paths: new Set(allSourcePaths) };
  const unstagedAndStaged = tryGitLines(root, ['diff', '--name-only', '-z', '--diff-filter=ACMR', 'HEAD', '--']) ?? [];
  const untracked = tryGitLines(root, ['ls-files', '-z', '--others', '--exclude-standard']) ?? [];
  const workingChanged = [...new Set([...unstagedAndStaged, ...untracked])].filter(isSource);
  if (workingChanged.length > 0) return { baseRef: headSha, paths: new Set(workingChanged) };
  const parent = tryGitLines(root, ['rev-parse', '--verify', `${headSha}~1^{commit}`])?.[0] ?? null;
  if (!parent) return { baseRef: null, paths: new Set(allSourcePaths) };
  const lastCommitChanged = (tryGitLines(root, ['diff', '--name-only', '-z', '--diff-filter=ACMR', parent, headSha, '--']) ?? []).filter(isSource);
  return { baseRef: parent, paths: new Set(lastCommitChanged) };
}

function readBaseline(root) {
  const entries = JSON.parse(readFileSync(resolve(root, BASELINE_FILE), 'utf8'));
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
    throw new Error(BASELINE_FILE + ' must map source paths to line counts');
  }
  for (const [path, cap] of Object.entries(entries)) {
    if (!Number.isSafeInteger(cap) || cap <= HARD_LIMIT) throw new Error('Invalid size baseline for ' + path);
  }
  return entries;
}

async function sourceSize(root, path) {
  try {
    const source = await readFile(resolve(root, path), 'utf8');
    if (GENERATED_MARK.test(source.split('\n', 5).join('\n'))) return null;
    return { path, lines: countLines(source) };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function shouldEmitAdvisory(root, size, changeCtx, baseline) {
  if (!changeCtx.paths.has(size.path) || size.path in baseline) return false;
  return size.lines > previousLinesAtRef(root, changeCtx.baseRef, size.path);
}

function recordMeasuredSize(root, acc, size, changeCtx, baseline) {
  acc.checked += 1;
  if (size.lines <= SOFT_LIMIT) return;
  acc.aboveSoft += 1;
  if (size.lines > HARD_LIMIT) {
    acc.oversized.set(size.path, size.lines);
    return;
  }
  if (shouldEmitAdvisory(root, size, changeCtx, baseline)) acc.touchedAdvisory.push(size);
}

async function measureSources(root, baseline) {
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  const paths = [...new Set(files.split('\0').filter(isSource))].sort();
  const changeCtx = discoverChangeContext(root, paths);
  const acc = { checked: 0, aboveSoft: 0, oversized: new Map(), touchedAdvisory: [] };
  const batchSize = 32;
  for (let offset = 0; offset < paths.length; offset += batchSize) {
    const sizes = await Promise.all(paths.slice(offset, offset + batchSize).map(path => sourceSize(root, path)));
    for (const size of sizes) {
      if (size !== null) recordMeasuredSize(root, acc, size, changeCtx, baseline);
    }
  }
  return acc;
}

function violations(baseline, oversized) {
  const errors = [];
  for (const [path, lines] of oversized) {
    const cap = baseline[path] ?? HARD_LIMIT;
    if (lines > cap) errors.push(`${path} has ${lines} lines (limit ${cap}). ${HARD_LIMIT_SPLIT_GUIDANCE}`);
    if (lines < cap) errors.push(`${path}: reduce baseline from ${cap} to ${lines}.`);
  }
  for (const path of Object.keys(baseline)) {
    if (!oversized.has(path)) errors.push(`${path}: remove obsolete entry from ${BASELINE_FILE}.`);
  }
  return errors;
}

function writeCohesionSelfCheck(touchedAdvisory) {
  if (touchedAdvisory.length === 0) return;
  const header = `[Cohesion Self-Check] 以下本轮新建或净增长文件处于 ${SOFT_LIMIT}–${HARD_LIMIT} 行自检观察区（门禁放行，不强制拆分）：`;
  const items = touchedAdvisory.map(({ path, lines }) => `  - ${path} (${lines} lines)`);
  process.stdout.write([header, ...items, ...COHESION_ADVISORY_GUIDANCE, ''].join('\n'));
}

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const baseline = readBaseline(root);
const { checked, aboveSoft, oversized, touchedAdvisory } = await measureSources(root, baseline);
const errors = violations(baseline, oversized);
process.stdout.write(`File size: ${checked} source files, ${aboveSoft} above ${SOFT_LIMIT} lines (advisory), ${oversized.size} above ${HARD_LIMIT}.\n`);
writeCohesionSelfCheck(touchedAdvisory);
for (const error of errors) process.stderr.write(error + '\n');
if (errors.length) process.exitCode = 1;
