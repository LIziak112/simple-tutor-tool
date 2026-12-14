import { SKIP, visit } from "unist-util-visit";
import {
  extractChoiceOptionTexts,
  stripDuplicateChoiceOptionsFromStem,
} from "./choice-stem-dedup.ts";
import { materialRefOf, parseRefAttrs } from "./materials.ts";
import { lineRange, processor } from "./shared.ts";
import {
  findOptionTaskList,
  isTaskListItem,
  scanBlankMarkers,
} from "./stem-markers.ts";

/**
 * 题干公开化（学生端防泄露）：
 * 把题干中的填空/判断标记 `[[参考答案|等价答案…]]`（含转义方括号 `\[\[…\]\]`、
 * 半转义 `[\[…]]`、字符实体、跨内联格式节点 `[[*secret*]]` 及内嵌方括号区间 `[[[1,2]]]`）
 * 统一按原文偏移替换为空标记 `[[]]`，确保参考答案零逃逸且
 * `stemMdLeaksAnswers(publicStemMd(stem)) === false` 恒成立。
 *
 * math / inlineMath / code / inlineCode 子树整体跳过（公式内 `$a_{[[1]]}$` / `$$x \in [[1,2]]$$`
 * 属于数学记号而非作答空位，原样保留）。
 */

/** 空填空标记：学生端渲染为下划线空框，不携带任何答案文本 */
const EMPTY_MARKER = "[[]]";

/**
 * 统计题干非数学/代码环境内的填空/判断标记数量（与 `scanBlankMarkers` / `publicStemMd` 同一识别基准，
 * 准确覆盖内嵌方括号区间 `[[[1,2]]]`、`[[[1,2)]]`、`[[(0,1]]]` 并跳过 `$[[1,2]]$` 公式记号）。
 */
export function countStemBlankMarkers(stemMd: string): number {
  if (!stemMd.includes("[") && !stemMd.includes("&")) return 0;
  const tree = processor.parse(stemMd);
  return scanBlankMarkers([tree], { source: stemMd }).length;
}

/**
 * 生成学生端公开题干：非数学/代码环境内的全部填空/判断标记替换为 `[[]]`。
 * 纯函数：无标记时原样返回同一字符串；有标记时返回新字符串（不修改入参）。
 */
export function publicStemMd(stemMd: string): string {
  // 任何可能解码出 `[` 的写法都必然包含 `[` 或字符实体 `&`
  if (!stemMd.includes("[") && !stemMd.includes("&")) return stemMd;

  const tree = processor.parse(stemMd);
  const hits = scanBlankMarkers([tree], { source: stemMd });
  if (hits.length === 0) return stemMd;

  // 合并或倒序应用原文替换区间，避免前面替换后影响后续偏移
  const ranges: Array<[number, number]> = [];
  for (const hit of hits) {
    if (hit.rawStart === undefined || hit.rawEnd === undefined) continue;
    // 已是无转义纯净 `[[]]` 空标记时无需改写，保持无标记题干引用恒等
    if (
      hit.content.length === 0 &&
      stemMd.slice(hit.rawStart, hit.rawEnd) === EMPTY_MARKER
    ) {
      continue;
    }
    const prev = ranges[ranges.length - 1];
    if (prev !== undefined && hit.rawStart < prev[1]) {
      ranges[ranges.length - 1] = [
        Math.min(prev[0], hit.rawStart),
        Math.max(prev[1], hit.rawEnd),
      ];
    } else {
      ranges.push([hit.rawStart, hit.rawEnd]);
    }
  }
  if (ranges.length === 0) return stemMd;

  let result = stemMd;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const range = ranges[i];
    if (range === undefined) continue;
    result =
      result.slice(0, range[0]) + EMPTY_MARKER + result.slice(range[1]);
  }
  return result;
}

// ---------- 学生端题干投影 ----------

/** 任务列表项行首快路径预检 */
const TASK_ITEM_HINT_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[/m;

/**
 * 剥除题干中的选择题选项任务列表（按 AST 顶层选项列表定位）：
 * - 与解析器抽取 options 的口径严格一致（findOptionTaskList），仅剥除顶层纯任务列表选项区，
 *   绝不误删引用块、容器指令（如 :::box / :::tip）、嵌套子列表或前文引用的非选项任务列表行；
 * - 含多行选项续行整段剥除，并清理被剥区间上方紧邻的分隔空行；
 * - 无选项任务列表时原样返回同一字符串。
 */
export function stripOptionListMd(stemMd: string): string {
  if (!TASK_ITEM_HINT_RE.test(stemMd)) return stemMd;

  const tree = processor.parse(stemMd);
  const optionList = findOptionTaskList(tree.children);
  if (optionList === undefined) return stemMd;

  const eol = stemMd.includes("\r\n") ? "\r\n" : "\n";
  const lines = stemMd.split(/\r?\n/);
  const dropped = new Set<number>(); // 1 起行号
  const [start, end] = lineRange(optionList);
  for (let line = start; line <= end; line += 1) dropped.add(line);
  let above = start - 1;
  while (
    above >= 1 &&
    (lines[above - 1] ?? "").trim() === "" &&
    !dropped.has(above)
  ) {
    dropped.add(above);
    above -= 1;
  }
  if (dropped.size === 0) return stemMd;
  return lines
    .filter((_, index) => !dropped.has(index + 1))
    .join(eol)
    .trim();
}

/** studentStemMd / displayStemMd 的最小输入：Question、冻结快照、DB 投影行皆可 */
export interface StudentStemInput {
  readonly stemMd: string;
  /** 选项（仅 choice/multi 有且非空时，题干内嵌选项列表随之剥除） */
  readonly options?: readonly unknown[] | undefined;
}

/** 只移除文本节点中的结构引用，原文偏移避免转义与实体解码导致误删。 */
function stripInlineMaterialRefsMd(source: string): string {
  if (!source.includes("::ref{")) return source;
  const ranges: Array<[number, number]> = [];
  visit(processor.parse(source), (node): "skip" | undefined => {
    if (["math", "inlineMath", "code", "inlineCode"].includes(node.type))
      return SKIP;
    if (node.type !== "text") return undefined;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return undefined;
    const raw = source.slice(start, end);
    for (const match of raw.matchAll(/::ref\{([^{}]*)\}/g)) {
      const index = match.index;
      let slashes = 0;
      for (let i = index - 1; i >= 0 && raw[i] === "\\"; i--) slashes++;
      if (slashes % 2 !== 0 || raw[index - 1] === ":") continue;
      if (materialRefOf(parseRefAttrs(match[1] ?? "")) === undefined) continue;
      ranges.push([start + index, start + index + match[0].length]);
    }
    return undefined;
  });
  let result = source;
  for (const [start, end] of ranges.sort((a, b) => b[0] - a[0])) {
    result = result.slice(0, start) + result.slice(end);
  }
  return result;
}

/**
 * 显示侧题干（教师端与学生端 UI 共用）：移除材料结构引用，选项另行
 * 渲染（options 非空）时剥掉内嵌任务列表及末尾与结构化选项逐项重复的 A./B./C. 选项列表；
 * 原文与引用结构保留，不做答案标记脱敏。
 */
export function displayStemMd(question: StudentStemInput): string {
  const stem = stripInlineMaterialRefsMd(question.stemMd);
  if (question.options === undefined || question.options.length === 0) {
    return stem;
  }
  const withoutTaskList = stripOptionListMd(stem);
  const optionTexts = extractChoiceOptionTexts(question.options);
  return optionTexts.length >= 2
    ? stripDuplicateChoiceOptionsFromStem(withoutTaskList, optionTexts)
    : withoutTaskList;
}

/**
 * 学生端题干唯一投影：剥选项（options 另行下发时，含重复 A./B./C. 末尾块）+ [[答案]] → [[]] 脱敏。
 */
export function studentStemMd(question: StudentStemInput): string {
  return publicStemMd(displayStemMd(question));
}

/**
 * 题干是否仍携带可判定答案的内容——学生端泄露断言的 oracle 谓词：
 * 存在含 `[x]` 正确标记的任务列表项，或公式/代码环境外存在任何非空 `[[…]]` 标记
 * （与 scanBlankMarkers / publicStemMd 同一识别基准，含转义与跨内联节点形态）。
 */
export function stemMdLeaksAnswers(stemMd: string): boolean {
  if (
    !stemMd.includes("[") &&
    !stemMd.includes("&") &&
    !TASK_ITEM_HINT_RE.test(stemMd)
  ) {
    return false;
  }
  const tree = processor.parse(stemMd);
  if (scanBlankMarkers([tree]).some((hit) => hit.content.length > 0)) {
    return true;
  }
  let hasCheckedOption = false;
  visit(tree, (node) => {
    if (hasCheckedOption) return SKIP;
    if (
      node.type === "math" ||
      node.type === "inlineMath" ||
      node.type === "code" ||
      node.type === "inlineCode"
    ) {
      return SKIP;
    }
    if (isTaskListItem(node) && node.checked === true) {
      hasCheckedOption = true;
      return SKIP;
    }
    return undefined;
  });
  return hasCheckedOption;
}
