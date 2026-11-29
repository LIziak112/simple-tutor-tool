import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getDirective, listDirectives } from "@tutor/contract";
import { processor } from "@tutor/md-dsl";

interface AstNodeLike {
  readonly type?: string;
  readonly name?: string;
  readonly value?: string;
  readonly children?: readonly AstNodeLike[];
}

export interface SampleDocument {
  readonly name: string;
  readonly markdown: string;
}

export interface MarkdownSampleBlock {
  readonly markdown: string;
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Locate the workspace root without assuming which package Vitest launched from. */
export function findRepoRoot(
  start: string = dirname(fileURLToPath(import.meta.url)),
): string {
  let current = resolve(start);
  if (!statSync(current).isDirectory()) current = dirname(current);
  while (true) {
    if (
      existsSync(join(current, "package.json")) &&
      existsSync(join(current, "apps")) &&
      existsSync(join(current, "packages")) &&
      existsSync(join(current, "samples"))
    ) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      throw new Error(`无法从 ${start} 定位 OwnClass 仓库根目录`);
    }
    current = parent;
  }
}

/** Recursively discover Markdown fixtures in path-code-point order. */
export function discoverSampleFiles(directory: string): string[] {
  const root = resolve(directory);
  const files: string[] = [];
  const visit = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      compareCodePoints(a.name, b.name),
    );
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        files.push(path);
      }
    }
  };
  visit(root);
  files.sort(compareCodePoints);
  if (files.length === 0) {
    throw new Error(`未发现任何 .md 文件：${root}`);
  }
  return files;
}

/** Extract every fenced code block whose info string is exactly `markdown`. */
export function requireMarkdownBlocks(source: string): MarkdownSampleBlock[] {
  const lines = source.split(/\r?\n/);
  const blocks: MarkdownSampleBlock[] = [];
  let fenceChar: "`" | "~" | undefined;
  let fenceLength = 0;
  let body: string[] = [];
  for (const line of lines) {
    if (fenceChar === undefined) {
      const match = /^\s*(`{3,}|~{3,})\s*markdown\s*$/.exec(line);
      if (match === null) continue;
      const fence = match[1];
      if (fence === undefined) continue;
      fenceChar = fence[0] === "~" ? "~" : "`";
      fenceLength = fence.length;
      body = [];
      continue;
    }
    const closing = new RegExp(
      `^\\s*${fenceChar === "`" ? "`" : "~"}{${fenceLength},}\\s*$`,
    );
    if (closing.test(line)) {
      blocks.push({ markdown: body.join("\n") });
      fenceChar = undefined;
      fenceLength = 0;
      body = [];
    } else {
      body.push(line);
    }
  }
  if (blocks.length === 0) {
    throw new Error("未发现任何 markdown 样例代码块");
  }
  if (fenceChar !== undefined) {
    throw new Error("markdown 样例代码块未闭合");
  }
  return blocks;
}

export function fullSampleDocText(): string {
  const path = join(findRepoRoot(), "docs", "dsl", "完整样例.md");
  if (!existsSync(path)) {
    throw new Error(`完整样例文档不存在：${path}`);
  }
  return readFileSync(path, "utf8");
}

export function fullSampleBlocks(
  source: string = fullSampleDocText(),
): MarkdownSampleBlock[] {
  return requireMarkdownBlocks(source);
}

/** All v2 fixtures plus each complete-sample fenced document. */
export function allSampleDocs(): SampleDocument[] {
  const root = findRepoRoot();
  const v2 = discoverSampleFiles(join(root, "samples", "v2")).map((path) => ({
    name: relative(root, path).split(sep).join("/"),
    markdown: readFileSync(path, "utf8"),
  }));
  const complete = fullSampleBlocks().map((block, index) => ({
    name: `docs/dsl/完整样例.md 块${index + 1}`,
    markdown: block.markdown,
  }));
  return [...v2, ...complete];
}

function walk(node: AstNodeLike, visit: (node: AstNodeLike) => void): void {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

export function directiveNamesOf(
  markdown: string,
  options: { readonly dropDirectives?: readonly string[] } = {},
): Set<string> {
  const dropped = new Set(options.dropDirectives ?? []);
  const names = new Set<string>();
  const tree = processor.parse(markdown) as AstNodeLike;
  walk(tree, (node) => {
    if (
      (node.type === "containerDirective" ||
        node.type === "leafDirective" ||
        node.type === "textDirective") &&
      node.name !== undefined
    ) {
      const canonical = getDirective(node.name)?.name ?? node.name;
      if (!dropped.has(canonical)) names.add(canonical);
    }
    if (
      node.type === "text" &&
      node.value !== undefined &&
      /\[\[[^\]\n]*\]\]/.test(node.value) &&
      !dropped.has("blank")
    ) {
      names.add("blank");
    }
  });
  return names;
}

export function missingDirectives(covered: ReadonlySet<string>): string[] {
  return listDirectives()
    .map((directive) => directive.name)
    .filter((name) => !covered.has(name))
    .sort(compareCodePoints);
}

/** Longest rendered text-node fragment, normalized like the DOM assertion. */
export function longestPlainTextOf(markdown: string): string {
  const fragments: string[] = [];
  const tree = processor.parse(markdown) as AstNodeLike;
  walk(tree, (node) => {
    if (node.type !== "text" || node.value === undefined) return;
    const normalized = node.value
      .replace(/\[\[[^\]\n]*\]\]/gu, "")
      .replace(/\s+/g, "")
      .trim();
    if (normalized.length > 0) fragments.push(normalized);
  });
  fragments.sort((left, right) =>
    right.length - left.length || compareCodePoints(left, right),
  );
  return fragments[0] ?? "";
}

export function mathNodePresentOf(markdown: string): boolean {
  let present = false;
  const tree = processor.parse(markdown) as AstNodeLike;
  walk(tree, (node) => {
    if (node.type === "math" || node.type === "inlineMath") present = true;
  });
  return present;
}
