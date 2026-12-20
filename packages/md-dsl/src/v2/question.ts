import {
  defaultItemIdOf,
  defaultOptionIdOf,
  type LintIssue,
  type MaterialRef,
  optionsDirective,
  parseKnowledge,
  type Question,
  type QuestionAnswers,
  type QuestionDirectiveAttrs,
  questionDirective,
} from "@tutor/contract";
import type { ListItem, RootContent } from "mdast";
import type { ContainerDirective, LeafDirective } from "mdast-util-directive";
import type { Node } from "unist";
import { SKIP, visit } from "unist-util-visit";
import { materialRefOf, parseRefAttrs } from "./materials.ts";
import type { QmRefSite } from "./references.ts";
import { parseRubricBlock } from "./rubric.ts";
import {
  appendQuestionFenceAttr,
  canonicalName,
  innerEndLine,
  isContainer,
  isText,
  lineRange,
  makeIssue,
  questionFenceHasExplicitId,
  quoteDirectiveValue,
  sliceInnerLines,
  sliceLines,
  sliceRangeExcluding,
  zodErrorsText,
} from "./shared.ts";
import {
  findOptionTaskList,
  isTaskListItem,
  scanBlankMarkers,
} from "./stem-markers.ts";

/**
 * question 容器解析（T1.3 建立，T1.4 抽成公共模块）：
 * practice / lecture（结构错误场景）/ mixed / lesson 共用。
 */

/** GFM 任务列表项首行标记：`- [ ]` / `- [x]`（含有序列表写法） */
const TASK_MARKER_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s*/;

/** 顶层 question 容器判定（经注册表别名归一） */
export function isQuestionContainer(node: Node): node is ContainerDirective {
  return isContainer(node) && canonicalName(node) === "question";
}

/**
 * 缺省题目 id（单一出处）：`单元id-序号`。
 */
export function defaultQuestionIdOf(unitId: string, ordinal: number): string {
  return `${unitId}-${ordinal}`;
}

// ---------- 围栏 id 注入与判定 ----------

function splitFirstFenceLine(sourceMd: string): {
  readonly firstLine: string;
  readonly cr: string;
  readonly rest: string;
} {
  const newlineIndex = sourceMd.indexOf("\n");
  const rawFirst =
    newlineIndex === -1 ? sourceMd : sourceMd.slice(0, newlineIndex);
  const hasCr = rawFirst.endsWith("\r");
  return {
    firstLine: hasCr ? rawFirst.slice(0, -1) : rawFirst,
    cr: hasCr ? "\r" : "",
    rest: newlineIndex === -1 ? "" : sourceMd.slice(newlineIndex),
  };
}

/**
 * 给题目 sourceMd 的容器开始行注入显式 id 属性（无 id 时）：
 * 复用与 lecture.ts 共用的引号感知属性扫描与 quoteDirectiveValue 安全引号策略。
 */
export function withQuestionId(sourceMd: string, id: string): string {
  const { firstLine, cr, rest } = splitFirstFenceLine(sourceMd);
  if (questionFenceHasExplicitId(firstLine)) return sourceMd;
  const quoted = quoteDirectiveValue(id);
  if (quoted === undefined) return sourceMd;
  const injected = appendQuestionFenceAttr(firstLine, "id", quoted);
  return injected === undefined ? sourceMd : `${injected}${cr}${rest}`;
}

export function hasExplicitQuestionId(sourceMd: string): boolean {
  return questionFenceHasExplicitId(splitFirstFenceLine(sourceMd).firstLine);
}

/** 从文档顶层子级中解析全部 question 容器（按出现顺序） */
export function extractQuestions(
  children: readonly RootContent[],
  ctx: QuestionStreamContext,
): Question[] {
  const questions: Question[] = [];
  let number = Math.max(1, Math.floor(ctx.startNumber));
  for (const child of children) {
    if (!isContainer(child) || canonicalName(child) !== "question") continue;
    const question = extractQuestion(child, {
      lines: ctx.lines,
      unitId: ctx.unitId,
      number,
      issues: ctx.issues,
      ...(ctx.qmRefSites !== undefined ? { qmRefSites: ctx.qmRefSites } : {}),
      ...(ctx.qmEntityLines !== undefined
        ? { qmEntityLines: ctx.qmEntityLines }
        : {}),
    });
    number += 1;
    if (question !== undefined) questions.push(question);
  }
  return questions;
}

export interface QuestionStreamContext {
  readonly lines: readonly string[];
  readonly unitId: string;
  readonly startNumber: number;
  readonly issues: LintIssue[];
  readonly qmRefSites?: QmRefSite[];
  readonly qmEntityLines?: Map<string, number>;
}

interface QuestionContext {
  readonly lines: readonly string[];
  readonly unitId: string;
  readonly number: number;
  readonly issues: LintIssue[];
  readonly qmRefSites?: QmRefSite[];
  readonly qmEntityLines?: Map<string, number>;
}

function extractQuestion(
  node: ContainerDirective,
  ctx: QuestionContext,
): Question | undefined {
  const { lines, issues } = ctx;
  const startLine = node.position?.start.line ?? 1;
  const startColumn = node.position?.start.column ?? 1;
  const endLine = node.position?.end.line ?? startLine;

  const rawAttrs: Record<string, string | null | undefined> =
    node.attributes ?? {};
  const attrs = parseQuestionAttrs(rawAttrs, startLine, startColumn, issues);
  if (attrs === undefined) return undefined;

  const hints: string[] = [];
  let answerText: string | undefined;
  let solutionMd: string | undefined;
  const variants: string[] = [];
  let rubricNode: ContainerDirective | undefined;
  let optionsNode: ContainerDirective | undefined;
  const itemNodes: ContainerDirective[] = [];
  const blockRefs: Array<{ ref: MaterialRef; line: number; column: number }> =
    [];
  const excluded: Array<[number, number]> = [];
  const stemNodes: RootContent[] = [];
  for (const child of node.children) {
    if (isContainer(child)) {
      const name = canonicalName(child);
      if (name === "hint") {
        hints.push(sliceInnerLines(child, lines));
        excluded.push(lineRange(child));
        continue;
      }
      if (name === "answer") {
        answerText ??= sliceInnerLines(child, lines);
        excluded.push(lineRange(child));
        continue;
      }
      if (name === "solution") {
        solutionMd ??= sliceInnerLines(child, lines);
        excluded.push(lineRange(child));
        continue;
      }
      if (name === "variant") {
        variants.push(sliceInnerLines(child, lines));
        excluded.push(lineRange(child));
        continue;
      }
      if (name === "rubric") {
        rubricNode ??= child;
        excluded.push(lineRange(child));
        continue;
      }
      if (name === "options") {
        optionsNode ??= child;
        excluded.push(lineRange(child));
        continue;
      }
      if (name === "item") {
        itemNodes.push(child);
        excluded.push(lineRange(child));
        continue;
      }
    } else if (
      child.type === "leafDirective" &&
      canonicalName(child as LeafDirective) === "ref"
    ) {
      const ref = materialRefOf((child as LeafDirective).attributes ?? {});
      if (ref !== undefined) {
        blockRefs.push({
          ref,
          line: child.position?.start.line ?? startLine,
          column: child.position?.start.column ?? 1,
        });
      }
      excluded.push(lineRange(child));
      continue;
    }
    stemNodes.push(child);
  }

  // 题干原文：仅当末行确实是闭合围栏时才减 1，防止未闭合容器截断最后一行正文
  const stemMd = sliceRangeExcluding(
    lines,
    startLine + 1,
    innerEndLine(node, lines),
    excluded,
  );

  // ---- 题干扫描：填空标记、判断标记、顶层任务列表选项 ----
  const scan = scanStem(stemNodes, lines, issues);

  const materialRefs = [...blockRefs, ...collectInlineRefs(stemNodes)].sort(
    (a, b) => a.line - b.line || a.column - b.column,
  );

  const explicitId = attrs.id?.trim();
  const id =
    explicitId !== undefined && explicitId.length > 0
      ? explicitId
      : defaultQuestionIdOf(ctx.unitId, ctx.number);

  ctx.qmEntityLines?.set(id, startLine);
  for (const entry of materialRefs) {
    ctx.qmRefSites?.push({
      ownerKind: "question",
      ownerId: id,
      materialRef: entry.ref,
      line: entry.line,
      column: entry.column,
    });
  }

  const matchingPool =
    attrs.type === "matching" && optionsNode !== undefined
      ? extractMatchingOptions(optionsNode, id, lines, issues)
      : undefined;

  let answers: QuestionAnswers | undefined;
  switch (attrs.type) {
    case "judge":
      if (scan.judge !== undefined)
        answers = { kind: "judge", value: scan.judge };
      break;
    case "fill":
      if (scan.blanks.length > 0)
        answers = { kind: "fill", blanks: scan.blanks };
      break;
    case "choice": {
      const checked = scan.taskItems.findIndex((item) => item.checked);
      if (checked >= 0) answers = { kind: "choice", index: checked };
      break;
    }
    case "multi": {
      const indexes = scan.taskItems.flatMap((item, i) =>
        item.checked ? [i] : [],
      );
      if (indexes.length > 0) answers = { kind: "multi", indexes };
      break;
    }
    case "response":
      if (answerText !== undefined) {
        answers = { kind: "response", referenceMd: answerText };
        if (variants.length > 0) answers.variantsMd = [...variants];
      }
      break;
    case "matching": {
      if (answerText !== undefined && matchingPool !== undefined) {
        answers = parseMatchingAnswer(answerText, {
          optionIds: new Set(matchingPool.options.map((option) => option.id)),
          allowRepeat: matchingPool.allowRepeat,
          line: startLine,
          issues,
        });
      }
      break;
    }
    case "ordering": {
      if (answerText !== undefined) {
        answers = parseOrderingAnswer(answerText, {
          itemIds: itemNodes.map((item) => item),
          questionId: id,
          line: startLine,
          issues,
        });
      }
      break;
    }
    default:
      if (answerText !== undefined)
        answers = { kind: "final", answer: answerText };
      break;
  }

  const question: Question = {
    id,
    type: attrs.type,
    difficulty: attrs.difficulty,
    knowledge: parseKnowledge(attrs.knowledge),
    stemMd,
    hints,
    sourceMd: sliceLines(lines, startLine, endLine),
    idExplicit: explicitId !== undefined && explicitId.length > 0,
  };
  if (
    scan.taskItems.length > 0 &&
    (attrs.type === "choice" || attrs.type === "multi")
  ) {
    question.options = scan.taskItems.map((item) => ({ text: item.text }));
  }
  if (answers !== undefined) question.answers = answers;
  if (solutionMd !== undefined && solutionMd.length > 0)
    question.solutionMd = solutionMd;
  if (materialRefs.length > 0) {
    question.materialRefs = materialRefs.map((entry) => entry.ref);
  }
  if (attrs.type === "matching" && matchingPool !== undefined) {
    question.matchingOptions = matchingPool;
  }
  if (attrs.type === "ordering" && itemNodes.length > 0) {
    question.orderingItems = extractOrderingItems(
      itemNodes,
      id,
      lines,
      answers?.kind === "ordering" ? answers.sequence : [],
    );
  }
  if (attrs.type === "response") {
    const wordMin = attrs["word-min"];
    const wordMax = attrs["word-max"];
    if (wordMin !== undefined) question.wordMin = wordMin;
    if (wordMax !== undefined) question.wordMax = wordMax;
  }
  if (rubricNode !== undefined) {
    const rubric = parseRubricBlock(
      sliceInnerLines(rubricNode, lines),
      attrs.type,
      rubricNode.position?.start.line ?? startLine,
      rubricNode.position?.start.column ?? 1,
      issues,
    );
    if (rubric !== undefined) question.rubric = rubric;
  }
  return question;
}

function parseQuestionAttrs(
  raw: Record<string, string | null | undefined>,
  line: number,
  column: number,
  issues: LintIssue[],
): QuestionDirectiveAttrs | undefined {
  const full = questionDirective.attrs.safeParse(raw);
  if (full.success) return full.data;
  issues.push(
    makeIssue(
      "error",
      line,
      column,
      "INVALID_QUESTION_ATTRS",
      `question 属性不合法：${zodErrorsText(full.error)}；已按可恢复的字段继续解析`,
    ),
  );

  const knownKeys = [
    "type",
    "difficulty",
    "knowledge",
    "id",
    "class",
    "word-min",
    "word-max",
  ];
  const filtered: Record<string, string> = {};
  for (const key of knownKeys) {
    const value = raw[key];
    if (typeof value === "string") filtered[key] = value;
  }
  const retry = questionDirective.attrs.safeParse(filtered);
  if (retry.success) return retry.data;

  if (typeof raw.type === "string") {
    const typeOnly = questionDirective.attrs.safeParse({ type: raw.type });
    if (typeOnly.success) return typeOnly.data;
    issues.push(
      makeIssue(
        "error",
        line,
        column,
        "UNKNOWN_QUESTION_TYPE",
        `未知题型 type="${raw.type}"，该题未能入库（合法值：judge | choice | multi | fill | solve | apply | find-error | response | matching | ordering；后三种为新题型，导入入口受部署发布开关控制）`,
      ),
    );
  } else {
    issues.push(
      makeIssue(
        "error",
        line,
        column,
        "MISSING_QUESTION_TYPE",
        "question 缺少必填属性 type（judge | choice | multi | fill | solve | apply | find-error | response | matching | ordering）",
      ),
    );
  }
  return undefined;
}

// ---------- 题干扫描（与 public-stem.ts / lint/questions.ts 单源对齐） ----------

interface TaskItem {
  readonly text: string;
  readonly checked: boolean;
}

interface StemScan {
  readonly blanks: string[][];
  readonly judge: boolean | undefined;
  readonly taskItems: TaskItem[];
}

function scanStem(
  nodes: readonly RootContent[],
  lines: readonly string[],
  issues: LintIssue[],
): StemScan {
  const blanks: string[][] = [];
  let judge: boolean | undefined;

  for (const hit of scanBlankMarkers(nodes)) {
    const content = hit.content;
    if (judge === undefined) {
      const trimmed = content.trim();
      if (trimmed === "正确") judge = true;
      else if (trimmed === "错误") judge = false;
    }
    const alternatives = content
      .split("|")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (alternatives.length === 0) {
      // 纯空标记 `[[]]` 沿既有契约忽略；含空白或空分隔如 `[[ ]]` / `[[|]]` 报 INVALID_BLANK_MARKER
      if (content.length > 0) {
        issues.push(
          makeIssue(
            "error",
            hit.line,
            hit.column,
            "INVALID_BLANK_MARKER",
            `空的填空标记 ${hit.decodedRaw}：[[ ]] 内必须写参考答案（等价答案用 | 分隔）`,
          ),
        );
      }
      continue;
    }
    blanks.push(alternatives);
  }

  const optionList = findOptionTaskList(nodes);
  const taskItems: TaskItem[] = (optionList?.children ?? [])
    .filter(isTaskListItem)
    .map((item) => ({
      checked: item.checked === true,
      text: taskItemText(item, lines),
    }));

  return { blanks, judge, taskItems };
}

/** 选项原文：列表项首行去掉任务标记 `- [ ] `/`- [x] `，保留其余行的 markdown */
function taskItemText(item: ListItem, lines: readonly string[]): string {
  const [start, end] = lineRange(item);
  const rows = sliceLines(lines, start, end).split("\n");
  const first = rows[0] ?? "";
  return [first.replace(TASK_MARKER_RE, ""), ...rows.slice(1)]
    .join("\n")
    .trim();
}

// ---------- TT-06：题级 ::ref 行内式与 matching/ordering 结构抽取 ----------

const INLINE_REF_PATTERN = "::ref\\{([^{}]*)\\}";

function collectInlineRefs(
  nodes: readonly RootContent[],
): Array<{ ref: MaterialRef; line: number; column: number }> {
  const found: Array<{ ref: MaterialRef; line: number; column: number }> = [];
  for (const node of nodes) {
    visit(node, (current) => {
      if (
        current.type === "math" ||
        current.type === "inlineMath" ||
        current.type === "code" ||
        current.type === "inlineCode"
      ) {
        return SKIP;
      }
      if (!isText(current)) return;
      const baseLine = current.position?.start.line ?? 1;
      const baseColumn = current.position?.start.column ?? 1;
      for (const match of current.value.matchAll(
        new RegExp(INLINE_REF_PATTERN, "g"),
      )) {
        const ref = materialRefOf(parseRefAttrs(match[1] ?? ""));
        if (ref === undefined) continue;
        const index = match.index ?? 0;
        const before = current.value.slice(0, index);
        const newlines = before.split("\n").length - 1;
        const lastNewline = before.lastIndexOf("\n");
        found.push({
          ref,
          line: baseLine + newlines,
          column: lastNewline === -1 ? baseColumn + index : index - lastNewline,
        });
      }
      return;
    });
  }
  return found;
}

function extractMatchingOptions(
  node: ContainerDirective,
  questionId: string,
  lines: readonly string[],
  issues: LintIssue[],
): Question["matchingOptions"] {
  const parsedAttrs = optionsDirective.attrs.safeParse(node.attributes ?? {});
  const allowRepeat = parsedAttrs.success
    ? parsedAttrs.data["allow-repeat"]
    : false;
  const options: NonNullable<Question["matchingOptions"]>["options"] = [];
  const seenIds = new Map<string, number>();
  let ordinal = 0;
  for (const child of node.children) {
    if (!isContainer(child) || canonicalName(child) !== "option") continue;
    const [optStart] = lineRange(child);
    const explicit = child.attributes?.id?.trim();
    const id =
      explicit !== undefined && explicit.length > 0
        ? explicit
        : defaultOptionIdOf(questionId, ordinal + 1);
    const first = seenIds.get(id);
    if (first === undefined) seenIds.set(id, optStart);
    else {
      issues.push(
        makeIssue(
          "error",
          optStart,
          1,
          "INVALID_OPTION_REF",
          `选项 id「${id}」（第 ${optStart} 行）与本题第 ${first} 行的选项重复声明：选项池内 id 必须唯一（参考答案与配对作答按 id 解析）`,
        ),
      );
    }
    options.push({
      id,
      text: sliceInnerLines(child, lines),
      distractor: parseBoolAttr(child, "distractor"),
    });
    ordinal += 1;
  }
  if (options.length === 0) return undefined;
  return { allowRepeat, options };
}

function parseMatchingAnswer(
  answerText: string,
  ctx: {
    readonly optionIds: ReadonlySet<string>;
    readonly allowRepeat: boolean;
    readonly line: number;
    readonly issues: LintIssue[];
  },
): QuestionAnswers | undefined {
  const pairs: Record<string, string> = {};
  const seenSlots = new Set<string>();
  const optionFirstSlot = new Map<string, string>();
  let broken = false;
  for (const raw of answerText.split("\n")) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const match = /^(\S+?)\s*=\s*(\S+)$/.exec(line);
    if (match === null) {
      ctx.issues.push(
        makeIssue(
          "error",
          ctx.line,
          1,
          "INVALID_REFERENCE_ANSWER_FORMAT",
          `matching 参考答案的「${line}」行不是合法的配对行式：每行必须写成 槽位id = 选项id（如 slot-1 = opt-1，空格可省）；该参考答案不落结构化字段，发布校验将拒绝`,
        ),
      );
      broken = true;
      continue;
    }
    const slot = match[1] ?? "";
    const option = match[2] ?? "";
    if (seenSlots.has(slot)) {
      ctx.issues.push(
        makeIssue(
          "error",
          ctx.line,
          1,
          "INVALID_REFERENCE_ANSWER_FORMAT",
          `matching 参考答案中槽位「${slot}」重复赋值：每个槽位只能绑定一个标准选项；该参考答案不落结构化字段，发布校验将拒绝`,
        ),
      );
      broken = true;
      continue;
    }
    seenSlots.add(slot);
    if (!ctx.optionIds.has(option)) {
      ctx.issues.push(
        makeIssue(
          "error",
          ctx.line,
          1,
          "INVALID_OPTION_REF",
          `matching 参考答案引用了选项池未声明的选项「${option}」（槽位 ${slot}）：参考只能引用本题 ::::options 内声明的 option id；该参考答案不落结构化字段，发布校验将拒绝`,
        ),
      );
      broken = true;
      continue;
    }
    const priorSlot = optionFirstSlot.get(option);
    if (!ctx.allowRepeat && priorSlot !== undefined) {
      ctx.issues.push(
        makeIssue(
          "error",
          ctx.line,
          1,
          "INVALID_OPTION_REF",
          `matching 参考答案在 allow-repeat=false 下把选项「${option}」同时赋给了槽位「${priorSlot}」与「${slot}」：如需多槽复用同一选项请声明 ::::options{allow-repeat=true}；该参考答案不落结构化字段，发布校验将拒绝`,
        ),
      );
      broken = true;
      continue;
    }
    if (priorSlot === undefined) {
      optionFirstSlot.set(option, slot);
    }
    pairs[slot] = option;
  }
  if (broken || Object.keys(pairs).length === 0) return undefined;
  return { kind: "matching", pairs };
}

function parseOrderingAnswer(
  answerText: string,
  ctx: {
    readonly itemIds: readonly ContainerDirective[];
    readonly questionId: string;
    readonly line: number;
    readonly issues: LintIssue[];
  },
): QuestionAnswers | undefined {
  const declared = new Set<string>();
  for (const [index, item] of ctx.itemIds.entries()) {
    const explicit = item.attributes?.id?.trim();
    declared.add(
      explicit !== undefined && explicit.length > 0
        ? explicit
        : defaultItemIdOf(ctx.questionId, index + 1),
    );
  }
  const sequence: string[] = [];
  const seenItems = new Set<string>();
  let broken = false;
  for (const raw of answerText.split("\n")) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (!/^\S+$/.test(line) || !declared.has(line)) {
      ctx.issues.push(
        makeIssue(
          "error",
          ctx.line,
          1,
          "INVALID_REFERENCE_ANSWER_FORMAT",
          `ordering 参考答案的「${line}」行不合法：每行必须恰为本题已声明的一个排序项 id（裸 id、无空格，行序即正确顺序）；该参考答案不落结构化字段，发布校验将拒绝`,
        ),
      );
      broken = true;
      continue;
    }
    if (seenItems.has(line)) {
      ctx.issues.push(
        makeIssue(
          "error",
          ctx.line,
          1,
          "INVALID_REFERENCE_ANSWER_FORMAT",
          `ordering 参考答案中排序项「${line}」重复出现：标准排序序列中的每个排序项至多出现一次；该参考答案不落结构化字段，发布校验将拒绝`,
        ),
      );
      broken = true;
      continue;
    }
    seenItems.add(line);
    sequence.push(line);
  }
  if (broken || sequence.length === 0) return undefined;
  return { kind: "ordering", sequence };
}

function extractOrderingItems(
  nodes: readonly ContainerDirective[],
  questionId: string,
  lines: readonly string[],
  sequence: readonly string[],
): NonNullable<Question["orderingItems"]> {
  return nodes.map((node, index) => {
    const explicit = node.attributes?.id?.trim();
    const id =
      explicit !== undefined && explicit.length > 0
        ? explicit
        : defaultItemIdOf(questionId, index + 1);
    const position = sequence.indexOf(id);
    return {
      id,
      text: sliceInnerLines(node, lines),
      fixedPosition:
        parseBoolAttr(node, "fixed") && position >= 0 ? position + 1 : null,
      distractor: !!(parseBoolAttr(node, "distractor") || position < 0),
    };
  });
}

function parseBoolAttr(node: ContainerDirective, key: string): boolean {
  return node.attributes?.[key]?.trim() === "true";
}
