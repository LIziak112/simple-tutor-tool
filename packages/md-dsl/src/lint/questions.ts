import {
  type LintIssue,
  type ParsedDocument,
  questionTypeSchema,
} from "@tutor/contract";
import type { Root } from "mdast";
import type { ContainerDirective } from "mdast-util-directive";
import type { Node } from "unist";
import type { ParseOptions } from "../v2/parse.ts";
import { isQuestionContainer } from "../v2/question.ts";
import { lineRange, makeIssue } from "../v2/shared.ts";
import {
  findOptionTaskList,
  isTaskListItem,
  scanBlankMarkers,
} from "../v2/stem-markers.ts";

/**
 * 题目层 lint 规则：
 * CHOICE_NO_CORRECT / CHOICE_MULTIPLE_CORRECT / FILL_NO_BLANK / JUDGE_INVALID_ANSWER /
 * JUDGE_MULTIPLE_MARKERS / DUPLICATE_QUESTION_ID。
 *
 * 与解析产出对齐：parseLessonDocument 的 keep 模式会向缺省 id 的题目开围栏注入 id="..."，
 * 导致 kept.sourceMd 与原始切片不再逐字相等；因此按解析器入库谓词（type 合法即产出 Question，
 * type 缺失/未知则丢弃且不进 keptQuestions）顺序对位，确保 lesson 自动补 id 后重复题号
 * 100% 检出 DUPLICATE_QUESTION_ID。
 */

/** 判断题的合法标记内容（trim 后） */
const JUDGE_VALUES = new Set(["正确", "错误"]);
/** 合法题型集合（契约枚举） */
const VALID_TYPES = new Set<string>(questionTypeSchema.options);

/** 非题干子容器（与 question.ts 分区排除一致） */
const NON_STEM_CONTAINERS = new Set([
  "hint",
  "answer",
  "solution",
  "variant",
  "rubric",
  "options",
  "item",
]);

interface StemMarker {
  readonly raw: string;
  readonly content: string;
  readonly line: number;
  readonly column: number;
}

interface StemTaskItem {
  readonly checked: boolean;
  readonly line: number;
}

export function lintQuestions(
  tree: Root,
  _lines: readonly string[],
  parsed: ParsedDocument,
  options: ParseOptions,
): LintIssue[] {
  const issues: LintIssue[] = [];
  const keptQuestions = parsed.units.flatMap((unit) => unit.questions);
  const startNumber = Math.max(1, Math.floor(options.questionStartNumber ?? 1));
  const idFirstLine = new Map<string, number>();

  let ordinal = startNumber;
  let keptIndex = 0;
  for (const child of tree.children) {
    if (!isQuestionContainer(child)) continue;
    const [startLine, endLine] = lineRange(child);
    lintOneQuestion(child, { ordinal, startLine, endLine, parsed, issues });

    const rawType = child.attributes?.type;
    const isKeptByParser =
      typeof rawType === "string" && VALID_TYPES.has(rawType);
    if (isKeptByParser) {
      const kept = keptQuestions[keptIndex];
      keptIndex += 1;
      if (kept !== undefined) {
        const firstLine = idFirstLine.get(kept.id);
        if (firstLine === undefined) {
          idFirstLine.set(kept.id, startLine);
        } else {
          issues.push(
            reportDuplicateId(kept.id, ordinal, startLine, firstLine),
          );
        }
      }
    }
    ordinal += 1;
  }
  return issues;
}

interface QuestionRuleContext {
  readonly ordinal: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly parsed: ParsedDocument;
  readonly issues: LintIssue[];
}

function lintOneQuestion(
  node: ContainerDirective,
  ctx: QuestionRuleContext,
): void {
  const rawType = node.attributes?.type;
  if (typeof rawType !== "string" || !VALID_TYPES.has(rawType)) return;

  const scan = scanStem(node);
  const hasParserIssue = (code: string): boolean =>
    ctx.parsed.issues.some(
      (issue) =>
        issue.code === code &&
        issue.line >= ctx.startLine &&
        issue.line <= ctx.endLine,
    );

  switch (rawType) {
    case "choice":
    case "multi": {
      const checkedItems = scan.taskItems.filter((item) => item.checked);
      if (scan.taskItems.length === 0) {
        ctx.issues.push(
          reportChoiceNoCorrect(
            ctx,
            rawType,
            "选项缺失",
            `题干里没有找到任何选项`,
          ),
        );
      } else if (checkedItems.length === 0) {
        ctx.issues.push(
          reportChoiceNoCorrect(
            ctx,
            rawType,
            "无正确项",
            `${scan.taskItems.length} 个选项中没有任何 [x] 正确项`,
          ),
        );
      } else if (rawType === "choice" && checkedItems.length > 1) {
        const checkedLines = checkedItems
          .map((item) => `第 ${item.line} 行`)
          .join("、");
        ctx.issues.push({
          ...makeIssue(
            "error",
            ctx.startLine,
            1,
            "CHOICE_MULTIPLE_CORRECT",
            `第 ${ctx.ordinal} 题是单选题（type=choice），但有 ${checkedItems.length} 个选项标了 [x]（${checkedLines}）：单选只能有一个正确项；请只保留一个 [x]、其余改回 [ ]，或把 type 改为 multi（多选）`,
          ),
          fix: "只保留一个 [x]（多选题则把 type=choice 改为 type=multi）",
        });
      }
      break;
    }
    case "fill": {
      const hasBlank = scan.markers.some((marker) =>
        marker.content.split("|").some((part) => part.trim().length > 0),
      );
      if (!hasBlank && !hasParserIssue("INVALID_BLANK_MARKER")) {
        ctx.issues.push({
          ...makeIssue(
            "error",
            ctx.startLine,
            1,
            "FILL_NO_BLANK",
            `第 ${ctx.ordinal} 题（type=fill，第 ${ctx.startLine} 行）题干没有任何 [[…]] 填空标记：填空题必须把参考答案写进双方括号（等价答案用 | 分隔），如 [[4]] 或 [[0.5|1/2]]，否则无法自动判分`,
          ),
          fix: "把答案写进 [[…]]，如 [[4]]；等价答案写成 [[0.5|1/2]]",
        });
      }
      break;
    }
    case "judge": {
      const validMarkers = scan.markers.filter((marker) =>
        JUDGE_VALUES.has(marker.content.trim()),
      );
      for (const marker of scan.markers) {
        const trimmed = marker.content.trim();
        if (trimmed.length > 0 && !JUDGE_VALUES.has(trimmed)) {
          ctx.issues.push({
            ...makeIssue(
              "error",
              marker.line,
              marker.column,
              "JUDGE_INVALID_ANSWER",
              `第 ${ctx.ordinal} 题的判断标记 ${marker.raw}（第 ${marker.line} 行）不合法：判断题只接受 [[正确]] 或 [[错误]]，其他写法（如 ${marker.raw}）不会被判分`,
            ),
            fix: `把 ${marker.raw} 改为 [[正确]] 或 [[错误]]`,
          });
        }
      }
      if (scan.markers.length === 0) {
        ctx.issues.push({
          ...makeIssue(
            "error",
            ctx.startLine,
            1,
            "JUDGE_INVALID_ANSWER",
            `第 ${ctx.ordinal} 题（type=judge，第 ${ctx.startLine} 行）题干缺少 [[正确]] 或 [[错误]] 判断标记，无法判分`,
          ),
          fix: "在题干末尾补上 [[正确]] 或 [[错误]]",
        });
      } else if (validMarkers.length > 1) {
        const second = validMarkers[1];
        if (second !== undefined) {
          const markerLines = validMarkers
            .map((marker) => `第 ${marker.line} 行`)
            .join("、");
          ctx.issues.push(
            makeIssue(
              "warning",
              second.line,
              second.column,
              "JUDGE_MULTIPLE_MARKERS",
              `第 ${ctx.ordinal} 题题干出现 ${validMarkers.length} 个判断标记（${markerLines}）：解析按第一个标记判分，请只保留一个 [[正确]]/[[错误]]`,
            ),
          );
        }
      }
      break;
    }
    default:
      break;
  }
}

function reportChoiceNoCorrect(
  ctx: QuestionRuleContext,
  type: "choice" | "multi",
  kind: string,
  detail: string,
): LintIssue {
  const extra = type === "choice" ? "" : "（多选题至少要有一个 [x]）";
  return {
    ...makeIssue(
      "error",
      ctx.startLine,
      1,
      "CHOICE_NO_CORRECT",
      `第 ${ctx.ordinal} 题（type=${type}，第 ${ctx.startLine} 行）${kind}：${detail}${extra}；选择题需要用任务列表写出选项，并把正确项标为 [x]`,
    ),
    fix: "把正确选项前的「- [ ]」改为「- [x]」",
  };
}

function reportDuplicateId(
  id: string,
  ordinal: number,
  line: number,
  firstLine: number,
): LintIssue {
  return {
    ...makeIssue(
      "error",
      line,
      1,
      "DUPLICATE_QUESTION_ID",
      `第 ${ordinal} 题（第 ${line} 行）的题目 id「${id}」与第 ${firstLine} 行的题目重复：id 用于学情统计跨版本追踪，同一文档内必须唯一`,
    ),
    fix: `删除该题的 id 属性（缺省会按「单元-序号」生成），或改成唯一的 id`,
  };
}

function scanStem(questionNode: ContainerDirective): {
  markers: StemMarker[];
  taskItems: StemTaskItem[];
} {
  const markers: StemMarker[] = scanBlankMarkers([questionNode], {
    skipContainerNames: NON_STEM_CONTAINERS,
  })
    .filter((hit) => hit.content.length > 0)
    .map((hit) => ({
      raw: hit.decodedRaw,
      content: hit.content,
      line: hit.line,
      column: hit.column,
    }));

  const optionList = findOptionTaskList(questionNode.children as readonly Node[]);
  const taskItems: StemTaskItem[] = (optionList?.children ?? [])
    .filter(isTaskListItem)
    .map((item) => ({
      checked: item.checked === true,
      line: item.position?.start.line ?? 1,
    }));

  return { markers, taskItems };
}
