import crypto from 'node:crypto';
import {
  lintDocument,
  parseDocument,
  type LintOptions,
  type LintResult,
  type ParseOptions,
} from '@tutor/md-dsl';

type ParsedDocument = ReturnType<typeof parseDocument>;
type DocumentFrontmatter = ParsedDocument['frontmatter'];

const DEFAULT_MAX_ENTRIES = 512;
const FRONTMATTER_OPEN_FENCE_RE = /^---[ \t]*$/;
const FRONTMATTER_CLOSE_FENCE_RE = /^(?:---|\.\.\.)[ \t]*$/;

function hashMarkdown(md: string): string {
  return crypto.createHash('sha256').update(md).digest('base64url');
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return value;
}

class BoundedLru<V> {
  private readonly map = new Map<string, V>();

  constructor(private readonly maxEntries: number) {}

  get(key: string): V | undefined {
    const hit = this.map.get(key);
    if (hit === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }

  set(key: string, value: V): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

const parseCache = new BoundedLru<ParsedDocument>(DEFAULT_MAX_ENTRIES);
const lintCache = new BoundedLru<LintResult>(DEFAULT_MAX_ENTRIES);
const frontmatterCache = new BoundedLru<DocumentFrontmatter | null>(DEFAULT_MAX_ENTRIES);

function resolveEffectiveFallback(md: string, options?: ParseOptions): string {
  const fb = options?.fallbackUnitId?.trim();
  if (!fb) return '';
  if (options?.unitId?.trim()) return '';
  const fmUnit = extractFrontmatterFast(md)?.unit;
  if (typeof fmUnit === 'string' && fmUnit.trim().length > 0) return '';
  return fb;
}

function parseOptionsKey(md: string, options?: ParseOptions): string {
  if (!options) return '';
  const unitId = options.unitId?.trim() ?? '';
  const qStart = options.questionStartNumber ?? '';
  const fb = resolveEffectiveFallback(md, options);
  if (!unitId && qStart === '' && !fb) return '';
  return `${unitId}\0${qStart}\0${fb}`;
}

function lintOptionsKey(md: string, options?: LintOptions): string {
  if (!options) return '';
  const caps =
    options.enabledCapabilities === undefined
      ? ''
      : `[${[...options.enabledCapabilities].sort().join(',')}]`;
  const base = parseOptionsKey(md, options);
  if (!base && !caps) return '';
  return `${base}\0${caps}`;
}

/**
 * 切片提取文档首部 YAML frontmatter 区块（含首尾围栏，对齐 remark-frontmatter 尾随空白规范）。
 * 若文档不以合法 frontmatter 开头或未闭合则返回 null。
 */
export function sliceFrontmatterBlock(md: string): string | null {
  const clean = md.startsWith('\uFEFF') ? md.slice(1) : md;
  const firstNewline = clean.indexOf('\n');
  if (firstNewline === -1) return null;
  const firstLine = clean.slice(0, firstNewline).replace(/\r$/, '');
  if (!FRONTMATTER_OPEN_FENCE_RE.test(firstLine)) return null;

  let pos = firstNewline + 1;
  while (pos <= clean.length) {
    const nextNl = clean.indexOf('\n', pos);
    const lineEnd = nextNl === -1 ? clean.length : nextNl;
    const line = clean.slice(pos, lineEnd).replace(/\r$/, '');
    if (FRONTMATTER_CLOSE_FENCE_RE.test(line)) {
      return clean.slice(0, lineEnd);
    }
    if (nextNl === -1) break;
    pos = nextNl + 1;
  }
  return null;
}

export function cachedParseDocument(
  md: string,
  options?: ParseOptions,
): ParsedDocument {
  const hash = hashMarkdown(md);
  const key = `${hash}\0${parseOptionsKey(md, options)}`;
  const hit = parseCache.get(key);
  if (hit !== undefined) return hit;
  const parsed = deepFreeze(parseDocument(md, options));
  parseCache.set(key, parsed);
  return parsed;
}

export function cachedLintDocument(
  md: string,
  options?: LintOptions,
): LintResult {
  const hash = hashMarkdown(md);
  const key = `${hash}\0${lintOptionsKey(md, options)}`;
  const hit = lintCache.get(key);
  if (hit !== undefined) return hit;
  const linted = deepFreeze(lintDocument(md, options));
  lintCache.set(key, linted);
  if (linted.issues.length === 0) {
    const parseKey = `${hash}\0${parseOptionsKey(md, options)}`;
    if (parseCache.get(parseKey) === undefined) {
      parseCache.set(parseKey, linted.parsed);
    }
  }
  return linted;
}

export function extractFrontmatterFast(md: string): DocumentFrontmatter {
  const block = sliceFrontmatterBlock(md);
  if (block === null) return undefined;
  const key = hashMarkdown(block);
  const hit = frontmatterCache.get(key);
  if (hit !== undefined) return hit === null ? undefined : hit;
  const fm = deepFreeze(parseDocument(`${block}\n`).frontmatter);
  frontmatterCache.set(key, fm ?? null);
  return fm;
}

export function clearDslCachesForTest(): void {
  parseCache.clear();
  lintCache.clear();
  frontmatterCache.clear();
}

export function getDslCacheStatsForTest() {
  return {
    parseSize: parseCache.size,
    lintSize: lintCache.size,
    frontmatterSize: frontmatterCache.size,
  };
}
