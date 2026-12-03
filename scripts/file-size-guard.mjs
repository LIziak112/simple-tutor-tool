import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const SOFT_LIMIT = 400;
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

function countLines(text) {
  if (text === '') return 0;
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
}

function isSource(path) {
  return CODE_EXT.test(path) && !EXEMPT_PATTERNS.some(pattern => pattern.test(path));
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
    if (error.code === 'ENOENT') return null; // A tracked file can be deleted in the working tree.
    throw error;
  }
}

async function measureSources(root) {
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  const oversized = new Map();
  let checked = 0;
  let aboveSoft = 0;
  const paths = [...new Set(files.split('\0').filter(isSource))];
  const batchSize = 32;
  for (let offset = 0; offset < paths.length; offset += batchSize) {
    const batch = paths.slice(offset, offset + batchSize);
    const sizes = await Promise.all(batch.map(path => sourceSize(root, path)));
    for (const size of sizes) {
      if (size === null) continue;
      checked++;
      if (size.lines > SOFT_LIMIT) aboveSoft++;
      if (size.lines > HARD_LIMIT) oversized.set(size.path, size.lines);
    }
  }
  return { checked, aboveSoft, oversized };
}

function violations(baseline, oversized) {
  const errors = [];
  for (const [path, lines] of oversized) {
    const cap = baseline[path] ?? HARD_LIMIT;
    if (lines > cap) errors.push(`${path} has ${lines} lines (limit ${cap}). Split by responsibility.`);
    if (lines < cap) errors.push(`${path}: reduce baseline from ${cap} to ${lines}.`);
  }
  for (const path of Object.keys(baseline)) {
    if (!oversized.has(path)) errors.push(`${path}: remove obsolete entry from ${BASELINE_FILE}.`);
  }
  return errors;
}

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const baseline = readBaseline(root);
const { checked, aboveSoft, oversized } = await measureSources(root);
const errors = violations(baseline, oversized);
process.stdout.write(`File size: ${checked} source files, ${aboveSoft} above ${SOFT_LIMIT} lines (advisory), ${oversized.size} above ${HARD_LIMIT}.\n`);
for (const error of errors) process.stderr.write(error + '\n');
if (errors.length) process.exitCode = 1;
