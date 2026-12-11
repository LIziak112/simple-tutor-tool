import type { List, ListItem, Text } from "mdast";
import type { ContainerDirective } from "mdast-util-directive";
import type { Node } from "unist";
import { SKIP, visit } from "unist-util-visit";
import { canonicalName, isContainer } from "./shared.ts";

/**
 * 题干标记与选项列表的统一扫描底座（单一事实来源）：
 * - 解析器（question.ts）、Linter（lint/questions.ts、materials.ts）与学生端投影/泄露守卫
 *   （public-stem.ts 的 publicStemMd / stemMdLeaksAnswers / stripOptionListMd）全部共用本模块；
 * - 填空/判断标记在短语级连续内联流（paragraph / heading / tableCell / leafDirective）上按
 *   解码后字符流 + 原文精确偏移双向映射扫描：
 *   1. math / inlineMath / code / inlineCode / html 作为不透明屏障，内部不识别且阻断跨屏障拼接；
 *   2. 覆盖转义方括号（`\[\[secret\]\]`、`[\[secret]]`、字符实体 `&#91;` / `&lbrack;`）、
 *      跨内联格式节点（`[[*secret*]]`、`[[**a**|*b*]]`）及内嵌方括号区间（`[[[1,2]]]`、`[[[1,2)]]`、`[[(0,1]]]`）；
 * - 选择题选项列表限定为题干顶层直接子级的纯 GFM 任务列表，不误伤引用块、容器指令或嵌套子列表。
 */

const BARRIER_NODE_TYPES = new Set([
  "math",
  "inlineMath",
  "code",
  "inlineCode",
  "html",
]);

const PHRASING_ROOT_TYPES = new Set([
  "paragraph",
  "heading",
  "tableCell",
  "leafDirective",
]);

/**
 * CommonMark Text 节点原文片段中可解码为 `[` 或 `]` 的全部词法单元：
 * 跳过 `\\` 与 `\&`，捕获 `\[` / `\]`、`[` / `]`、十进制/十六进制/命名字符实体。
 */
const RAW_BRACKET_TOKEN_RE =
  /\\([[\]])|\\[\\&]|([[\]])|&(?:#0*91|#[xX]0*5[bB]|lbrack|lsqb);|&(?:#0*93|#[xX]0*5[dD]|rbrack|rsqb);/g;

const OPEN_BRACKET_ENTITY_RE = /^&(?:#0*91|#[xX]0*5[bB]|lbrack|lsqb);$/;

interface BracketLoc {
  readonly ch: "[" | "]";
  readonly line: number;
  readonly column: number;
  readonly rawStart?: number;
  readonly rawEnd?: number;
}

interface PhrasingRun {
  decoded: string;
  readonly brackets: Map<number, BracketLoc>;
}

export interface BlankMarkerHit {
  readonly decodedRaw: string;
  readonly content: string;
  readonly line: number;
  readonly column: number;
  readonly rawStart?: number;
  readonly rawEnd?: number;
}

export interface ScanBlankMarkersOptions {
  /** 提供完整源文本时，精确计算每个标记在 source 中的 [rawStart, rawEnd) 原文替换区间 */
  readonly source?: string;
  /** 遍历时需整体跳过的容器指令主名集合（如 lint 阶段跳过 hint/answer/solution 等非题干块） */
  readonly skipContainerNames?: ReadonlySet<string>;
}

function lineColAtOffset(
  text: string,
  offset: number,
  baseLine: number,
  baseColumn: number,
): { line: number; column: number } {
  let newlines = 0;
  let lastNewline = -1;
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) {
      newlines += 1;
      lastNewline = i;
    }
  }
  return {
    line: baseLine + newlines,
    column: lastNewline === -1 ? baseColumn + offset : offset - lastNewline,
  };
}

function extractRawBracketSpans(
  raw: string,
  nodeStartOffset: number,
  baseLine: number,
  baseColumn: number,
): BracketLoc[] {
  const out: BracketLoc[] = [];
  for (const match of raw.matchAll(RAW_BRACKET_TOKEN_RE)) {
    const token = match[0];
    if (token === "\\\\" || token === "\\&") continue;
    const relStart = match.index ?? 0;
    const ch: "[" | "]" =
      token.endsWith("[") || OPEN_BRACKET_ENTITY_RE.test(token) ? "[" : "]";
    const { line, column } = lineColAtOffset(raw, relStart, baseLine, baseColumn);
    out.push({
      ch,
      line,
      column,
      rawStart: nodeStartOffset + relStart,
      rawEnd: nodeStartOffset + relStart + token.length,
    });
  }
  return out;
}

function appendTextToRun(
  run: PhrasingRun,
  node: Text,
  source: string | undefined,
): void {
  const value = node.value;
  const decodedOffsetBase = run.decoded.length;
  run.decoded += value;

  if (!value.includes("[") && !value.includes("]")) return;

  const baseLine = node.position?.start.line ?? 1;
  const baseColumn = node.position?.start.column ?? 1;
  const startOff = node.position?.start.offset;
  const endOff = node.position?.end.offset;

  const decodedIndices: Array<{ idx: number; ch: "[" | "]" }> = [];
  for (let i = 0; i < value.length; i += 1) {
    const c = value[i];
    if (c === "[" || c === "]") {
      decodedIndices.push({ idx: i, ch: c });
    }
  }

  if (
    source !== undefined &&
    startOff !== undefined &&
    endOff !== undefined
  ) {
    const raw = source.slice(startOff, endOff);
    const rawSpans = extractRawBracketSpans(raw, startOff, baseLine, baseColumn);
    const aligned =
      rawSpans.length === decodedIndices.length &&
      rawSpans.every((span, idx) => span.ch === decodedIndices[idx]?.ch);
    if (aligned) {
      for (let k = 0; k < decodedIndices.length; k += 1) {
        const dec = decodedIndices[k];
        const span = rawSpans[k];
        if (dec !== undefined && span !== undefined) {
          run.brackets.set(decodedOffsetBase + dec.idx, span);
        }
      }
      return;
    }
    // 兜底失败关闭：若出现非常规实体导致括号数不齐，映射至整段 Text 原文区间确保脱敏零残留
    for (const dec of decodedIndices) {
      const { line, column } = lineColAtOffset(value, dec.idx, baseLine, baseColumn);
      run.brackets.set(decodedOffsetBase + dec.idx, {
        ch: dec.ch,
        line,
        column,
        rawStart: startOff,
        rawEnd: endOff,
      });
    }
    return;
  }

  for (const dec of decodedIndices) {
    const { line, column } = lineColAtOffset(value, dec.idx, baseLine, baseColumn);
    run.brackets.set(decodedOffsetBase + dec.idx, {
      ch: dec.ch,
      line,
      column,
    });
  }
}

function flushPhrasingRun(run: PhrasingRun, hits: BlankMarkerHit[]): void {
  const text = run.decoded;
  if (text.length >= 4) {
    let cursor = 0;
    while (cursor + 3 < text.length) {
      const open = text.indexOf("[[", cursor);
      if (open === -1) break;
      let close = text.indexOf("]]", open + 2);
      if (close === -1) break;
      // 若连续出现 ]]]（如区间答案 [[[1,2]]] 或 [[(0,1]]]），取该连续簇末尾两个 ]] 为标记闭合界
      while (text[close + 2] === "]") {
        close += 1;
      }
      const content = text.slice(open + 2, close);
      const openLoc = run.brackets.get(open);
      const closeLoc = run.brackets.get(close + 1);
      hits.push({
        decodedRaw: `[[${content}]]`,
        content,
        line: openLoc?.line ?? 1,
        column: openLoc?.column ?? 1,
        ...(openLoc?.rawStart !== undefined && closeLoc?.rawEnd !== undefined
          ? { rawStart: openLoc.rawStart, rawEnd: closeLoc.rawEnd }
          : {}),
      });
      cursor = close + 2;
    }
  }
  run.decoded = "";
  run.brackets.clear();
}

function scanPhrasingRoot(
  phrasingRoot: Node,
  source: string | undefined,
  hits: BlankMarkerHit[],
): void {
  const run: PhrasingRun = { decoded: "", brackets: new Map() };
  const walkInline = (current: Node): void => {
    if (BARRIER_NODE_TYPES.has(current.type)) {
      flushPhrasingRun(run, hits);
      return;
    }
    if (current.type === "text") {
      appendTextToRun(run, current as Text, source);
      return;
    }
    const children = (current as { readonly children?: readonly Node[] })
      .children;
    if (children !== undefined) {
      for (const child of children) {
        walkInline(child);
      }
    }
  };
  walkInline(phrasingRoot);
  flushPhrasingRun(run, hits);
}

/** 扫描 AST 节点列表中的全部填空/判断标记（按文档出现顺序） */
export function scanBlankMarkers(
  roots: readonly Node[],
  options: ScanBlankMarkersOptions = {},
): BlankMarkerHit[] {
  const hits: BlankMarkerHit[] = [];
  const { source, skipContainerNames } = options;
  for (const root of roots) {
    visit(root, (current) => {
      if (BARRIER_NODE_TYPES.has(current.type)) {
        return SKIP;
      }
      if (
        skipContainerNames !== undefined &&
        current !== root &&
        isContainer(current) &&
        skipContainerNames.has(canonicalName(current as ContainerDirective))
      ) {
        return SKIP;
      }
      if (PHRASING_ROOT_TYPES.has(current.type)) {
        scanPhrasingRoot(current, source, hits);
        return SKIP;
      }
      return undefined;
    });
  }
  return hits;
}

/** GFM 任务列表项谓词（checked 为布尔值） */
export function isTaskListItem(node: Node): node is ListItem {
  return (
    node.type === "listItem" &&
    typeof (node as ListItem).checked === "boolean"
  );
}

/**
 * 从题干顶层块节点列表中定位唯一的选择题选项任务列表：
 * - 仅匹配顶层直接子级且全部子项均为任务列表项的 List，不误删引用块、容器指令或子列表内的普通任务清单；
 * - 若顶层存在多个纯任务列表（如前文展示未勾选的待办清单、末尾才是选项），优先取最后一个含 `[x]` 的列表。
 */
export function findOptionTaskList(
  topLevelNodes: readonly Node[],
): List | undefined {
  const candidates: List[] = [];
  for (const node of topLevelNodes) {
    if (node.type !== "list") continue;
    const list = node as List;
    if (list.children.length > 0 && list.children.every(isTaskListItem)) {
      candidates.push(list);
    }
  }
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i];
    if (
      candidate !== undefined &&
      candidate.children.some((item) => item.checked === true)
    ) {
      return candidate;
    }
  }
  return candidates[candidates.length - 1];
}
