import {
  getDirective,
  type Lecture,
  type LectureHeading,
  type LintIssue,
  type Question,
} from "@tutor/contract";
import type { Heading, Root, RootContent } from "mdast";
import type { ContainerDirective, LeafDirective } from "mdast-util-directive";
import type { Node } from "unist";
import { visit } from "unist-util-visit";
import { isQuestionContainer } from "./question.ts";
import {
  canonicalName,
  firstNonEmpty,
  lineRange,
  makeIssue,
  processor,
  QUESTION_FENCE_RE,
  quoteDirectiveValue,
  sliceLines,
  sliceRangeExcluding,
} from "./shared.ts";

/**
 * 讲义切分（T1.4）：kind: lecture 与 kind: mixed 共用；2026-10 讲练一体起
 * kind: lesson 以 keep 模式复用（题块原位保留 + 缺省题目 id 注入开围栏）。
 */

export interface LectureSplitOptionsCommon {
  readonly children: readonly RootContent[];
  readonly lines: readonly string[];
  readonly contentStartLine: number;
  readonly issues: LintIssue[];
}

export interface LectureSplitOptionsStrip extends LectureSplitOptionsCommon {
  readonly mode: "strip";
  readonly questionRanges: ReadonlyArray<readonly [number, number]>;
}

export interface LectureSplitOptionsKeep extends LectureSplitOptionsCommon {
  readonly mode: "keep";
  readonly questionNodes: readonly ContainerDirective[];
  readonly questions: readonly Question[];
}

export type LectureSplitOptions =
  | LectureSplitOptionsStrip
  | LectureSplitOptionsKeep;

export interface LectureSplitResult {
  readonly lectures: Lecture[];
  readonly h1Count: number;
  readonly questions?: readonly Question[];
}

export function isH1(node: Node): node is Heading {
  return node.type === "heading" && (node as Heading).depth === 1;
}

export function headingText(node: Node): string {
  let text = "";
  visit(node, (child) => {
    if (
      child.type === "text" ||
      child.type === "inlineMath" ||
      child.type === "inlineCode"
    ) {
      text += childValue(child) ?? "";
    }
  });
  return text;
}

function childValue(node: Node): string | undefined {
  const value: unknown = (node as { readonly value?: unknown }).value;
  return typeof value === "string" ? value : undefined;
}

export function splitLectures(
  options: LectureSplitOptions,
): LectureSplitResult {
  const { children, lines, contentStartLine, issues } = options;
  const h1Nodes = children.filter((child) => isH1(child));
  if (h1Nodes.length === 0) return { lectures: [], h1Count: 0 };

  const injected =
    options.mode === "keep" ? injectQuestionFenceIds(options) : undefined;
  const sliceSource = injected?.lines ?? lines;
  const questionRanges =
    options.mode === "keep"
      ? options.questionNodes.map(lineRange)
      : options.questionRanges;
  const excluded = options.mode === "keep" ? [] : questionRanges;

  const lectures: Lecture[] = [];
  for (const [index, h1] of h1Nodes.entries()) {
    const [h1Start] = lineRange(h1);
    const next = h1Nodes[index + 1];
    const segmentEnd =
      next === undefined ? lines.length : lineRange(next)[0] - 1;
    const segmentStart =
      index === 0 ? Math.min(contentStartLine, h1Start) : h1Start;

    if (index === 0 && h1Start > contentStartLine) {
      const preLine = firstContentLine(
        lines,
        contentStartLine,
        h1Start - 1,
        questionRanges,
      );
      if (preLine !== undefined) {
        issues.push(
          makeIssue(
            "warning",
            preLine,
            1,
            "CONTENT_BEFORE_FIRST_HEADING",
            "第一个 H1 讲义标题之前有正文内容，已并入第一篇讲义（原文保留、内容不丢失）；建议把正文移到讲义标题之后",
          ),
        );
      }
    }

    const title = headingText(h1).trim();
    if (title.length === 0) {
      issues.push(
        makeIssue(
          "error",
          h1Start,
          1,
          "EMPTY_HEADING",
          "H1 标题为空，无法作为讲义标题（该讲未产出）；请补写标题文字，如「# 第1讲 有理数」",
        ),
      );
      continue;
    }

    lectures.push({
      title,
      markdown: sliceRangeExcluding(
        sliceSource,
        segmentStart,
        segmentEnd,
        excluded,
      ),
      headings: collectHeadings(children, h1Start, segmentEnd),
    });
  }
  const result: LectureSplitResult = { lectures, h1Count: h1Nodes.length };
  return injected === undefined
    ? result
    : { ...result, questions: injected.questions };
}

interface FenceInjected {
  readonly lines: readonly string[];
  readonly questions: readonly Question[];
}

function injectQuestionFenceIds(
  options: LectureSplitOptionsKeep,
): FenceInjected {
  const { lines, questionNodes, questions } = options;
  const next = [...lines];
  const updated = [...questions];
  let keptIndex = 0;
  for (const node of questionNodes) {
    const [startLine, endLine] = lineRange(node);
    const question = updated[keptIndex];
    if (
      question === undefined ||
      question.sourceMd !== sliceLines(lines, startLine, endLine)
    ) {
      continue;
    }
    keptIndex += 1;
    if (firstNonEmpty(node.attributes?.id ?? undefined) !== undefined) {
      continue;
    }
    const quoted = quoteDirectiveValue(question.id);
    if (quoted === undefined) continue;
    const fenceRow = next[startLine - 1] ?? "";
    const injectedRow = appendFenceAttr(fenceRow, "id", quoted);
    if (injectedRow === undefined) continue;
    next[startLine - 1] = injectedRow;
    updated[keptIndex - 1] = {
      ...question,
      sourceMd: sliceLines(next, startLine, endLine),
    };
  }
  return { lines: next, questions: updated };
}

function appendFenceAttr(
  fence: string,
  key: string,
  quotedValue: string,
): string | undefined {
  const match = QUESTION_FENCE_RE.exec(fence);
  if (match === null) return undefined;
  const [, prefix, attrs, trailing] = match;
  if (prefix === undefined) return undefined;
  const attr = `${key}=${quotedValue}`;
  if (attrs === undefined) {
    return `${prefix}{${attr}}${trailing ?? ""}`;
  }
  const inner = attrs.slice(1, -1).trimEnd();
  return `${prefix}{${inner.length > 0 ? `${inner} ` : ""}${attr}}${
    trailing ?? ""
  }`;
}

function collectHeadings(
  children: readonly RootContent[],
  segmentStart: number,
  segmentEnd: number,
): LectureHeading[] {
  const headings: LectureHeading[] = [];
  for (const child of children) {
    if (isQuestionContainer(child)) continue;
    const [start] = lineRange(child);
    if (start < segmentStart || start > segmentEnd) continue;
    visit(child, (node) => {
      if (node.type !== "heading") return;
      const heading = node as Heading;
      if (heading.depth !== 2 && heading.depth !== 3) return;
      const text = headingText(heading).trim();
      if (text.length === 0) return;
      headings.push({ level: heading.depth, text });
    });
  }
  return headings;
}

function firstContentLine(
  lines: readonly string[],
  from: number,
  to: number,
  excluded: ReadonlyArray<readonly [number, number]>,
): number | undefined {
  for (let ln = from; ln <= to; ln++) {
    if (excluded.some(([a, b]) => ln >= a && ln <= b)) continue;
    if (/^\s*$/.test(lines[ln - 1] ?? "")) continue;
    return ln;
  }
  return undefined;
}

const FOLD_DIRECTIVE_NAMES = new Set(["hint", "solution", "fold"]);

export function analyzeLectureStructure(markdown: string): {
  readonly sections: ReadonlyArray<{ readonly headingIndex: number; readonly level: 2 | 3; readonly text: string }>;
  readonly folds: ReadonlyArray<{ readonly docIndex: number; readonly name: string; readonly hostHeadingIndex: number }>;
  readonly steps: ReadonlyArray<{ readonly docIndex: number; readonly hostHeadingIndex: number; readonly totalSteps: number }>;
} {
  const tree = processor.parse(markdown) as Root;
  const sections: Array<{ headingIndex: number; level: 2 | 3; text: string }> = [];
  const folds: Array<{ docIndex: number; name: string; hostHeadingIndex: number }> = [];
  const steps: Array<{ docIndex: number; hostHeadingIndex: number; totalSteps: number }> = [];
  let docIndex = 0;
  const walk = (node: Node): void => {
    const children = (node as { readonly children?: readonly Node[] }).children ?? [];
    for (const child of children) {
      if (child.type === "heading") {
        const h = child as Heading;
        if (h.depth === 2 || h.depth === 3) {
          const text = headingText(h).trim();
          if (text.length > 0) sections.push({ headingIndex: sections.length, level: h.depth, text });
        }
        continue;
      }
      if (child.type === "containerDirective" || child.type === "leafDirective") {
        docIndex += 1;
        const dir = child as ContainerDirective | LeafDirective;
        const name = dir.type === "containerDirective" ? canonicalName(dir) : (getDirective(dir.name)?.name ?? dir.name);
        const hostHeadingIndex = Math.max(0, sections.length - 1);
        if (FOLD_DIRECTIVE_NAMES.has(name)) {
          folds.push({ docIndex, name, hostHeadingIndex });
        } else if (name === "steps") {
          const inner = (dir as { readonly children?: readonly Node[] }).children ?? [];
          const totalSteps = inner.filter(
            (c) => c.type === "containerDirective" && canonicalName(c as ContainerDirective) === "step",
          ).length;
          steps.push({ docIndex, hostHeadingIndex, totalSteps });
        }
        walk(child);
        continue;
      }
      walk(child);
    }
  };
  walk(tree);
  return { sections, folds, steps };
}
