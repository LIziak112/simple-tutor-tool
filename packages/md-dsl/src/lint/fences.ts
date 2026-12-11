import type { LintIssue } from "@tutor/contract";
import type { Root } from "mdast";
import type { Node, Parent } from "unist";
import { makeIssue } from "../v2/shared.ts";

/**
 * 未闭合容器扫描（UNCLOSED_CONTAINER）。
 *
 * 栈语义（对齐 micromark-extension-directive 真实行为）：
 * - 开栏行 `^ {0,3}(:{3,})名称([标签])?({属性})?$` 入栈；
 * - 裸围栏 `^ {0,3}(:{3,})[ \t]*$`：从栈底起找第一个开栏冒号数 ≤ N 的条目，
 *   它及其上方（内部嵌套的）容器一起闭合；
 * - 文档末尾仍在栈上的容器即未闭合，逐条报 error。
 *
 * 跳过区域（与 CommonMark + remark-math@6 解析口径严格对齐）：
 * - frontmatter 围栏；
 * - ```/~~~ 代码块：按 CommonMark §4.5，反引号围栏的 info string 不得包含反引号
 *   （避免 ` ```x``` ` 行内代码误进代码块态）；
 * - $$ 多行数学块（mathFlow）：按 micromark-extension-math，开栏 `^ {0,3}(\${2,})(.*)$`
 *   仅当同行尾随文本不含 `$` 时才进入多行数学块（避免 `$$1+1=2$$。` 或 `$$a$$ + $$b$$`
 *   卡死在假数学块状态导致后续未闭合 `::::question` 漏检）。
 */

const OPEN_FENCE_RE =
  /^ {0,3}(:{3,})([^ \t{:[]+)(?:\[[^\]]*\])?(?:\{.*\})?[ \t]*$/;
const CLOSE_FENCE_RE = /^ {0,3}(:{3,})[ \t]*$/;
const CODE_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MATH_FLOW_OPEN_RE = /^ {0,3}(\${2,})(.*)$/;
const MATH_FLOW_CLOSE_RE = /^ {0,3}(\${2,})[ \t]*$/;
const FRONTMATTER_FENCE_RE = /^(?:-{3}|\.{3})[ \t]*$/;

/** 一个未闭合的开栏 */
export interface UnclosedContainer {
  readonly name: string;
  readonly colons: number;
  readonly line: number;
}

/** 逐行扫描，返回文档末尾仍未闭合的容器（按开栏行升序） */
export function scanUnclosedContainers(
  lines: readonly string[],
): UnclosedContainer[] {
  const stack: UnclosedContainer[] = [];
  let codeFence:
    | { readonly marker: string; readonly length: number }
    | undefined;
  let mathFenceLength: number | undefined;

  for (let index = skipFrontmatter(lines); index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (codeFence !== undefined) {
      const fence = CODE_FENCE_RE.exec(line);
      if (fence !== null) {
        const fenceText = fence[1] ?? "";
        const trailing = (fence[2] ?? "").trim().length;
        if (
          fenceText.startsWith(codeFence.marker) &&
          fenceText.length >= codeFence.length &&
          trailing === 0
        ) {
          codeFence = undefined;
        }
      }
      continue;
    }

    if (mathFenceLength !== undefined) {
      const closeMath = MATH_FLOW_CLOSE_RE.exec(line);
      if (
        closeMath !== null &&
        (closeMath[1]?.length ?? 0) >= mathFenceLength
      ) {
        mathFenceLength = undefined;
      }
      continue;
    }

    const code = CODE_FENCE_RE.exec(line);
    if (code !== null) {
      const fenceText = code[1] ?? "";
      const marker = fenceText[0] ?? "`";
      const info = code[2] ?? "";
      // CommonMark §4.5：反引号开栏行 info string 含反引号时属行内代码，不开启代码块
      if (marker !== "`" || !info.includes("`")) {
        codeFence = {
          marker,
          length: fenceText.length,
        };
        continue;
      }
    }

    const math = MATH_FLOW_OPEN_RE.exec(line);
    if (math !== null) {
      const openDollars = math[1]?.length ?? 2;
      const rest = (math[2] ?? "").trim();
      if (!rest.includes("$")) {
        // 同行无闭合 $：进入多行 mathFlow 块
        mathFenceLength = openDollars;
        continue;
      }
      // 单行 $$x$$ 自闭合块直接跳过本行；形如 $$1+1=2$$。 的段落行同样无容器围栏
      continue;
    }

    const close = CLOSE_FENCE_RE.exec(line);
    if (close !== null) {
      const colons = close[1]?.length ?? 3;
      const matched = stack.findIndex(
        (container) => container.colons <= colons,
      );
      if (matched >= 0) stack.length = matched;
      continue;
    }
    const open = OPEN_FENCE_RE.exec(line);
    if (open !== null) {
      stack.push({
        name: open[2] ?? "",
        colons: open[1]?.length ?? 3,
        line: index + 1,
      });
    }
  }
  return stack;
}

/** 把扫描结果转成 LintIssue（error：未闭合会静默吞内容，必须阻断导入） */
export function lintUnclosedContainers(lines: readonly string[]): LintIssue[] {
  return scanUnclosedContainers(lines).map((container) => {
    const fence = ":".repeat(container.colons);
    return {
      ...makeIssue(
        "error",
        container.line,
        1,
        "UNCLOSED_CONTAINER",
        `容器指令 ${fence}${container.name}（第 ${container.line} 行）没有配对的结束围栏：从该行往后的全部内容都会被吞进这个容器（例如后面的题目不再被单独识别）；请在容器内容结束后单独一行补上「${fence}」。嵌套时通常外层比内层多一个冒号（如 ::::question 内放 :::hint）`,
      ),
      fix: `在 ${fence}${container.name} 的内容结束后补一行「${fence}」结束围栏`,
    };
  });
}

function skipFrontmatter(lines: readonly string[]): number {
  if ((lines[0] ?? "").trimEnd() !== "---") return 0;
  for (let index = 1; index < lines.length; index += 1) {
    if (FRONTMATTER_FENCE_RE.test(lines[index] ?? "")) return index + 1;
  }
  return 0;
}

/** 仅检查被语法树识别为正文的围栏，保留真正闭合的围栏和代码示例。 */
export function lintMisplacedContainerFences(
  tree: Root,
  lines: readonly string[],
): LintIssue[] {
  const issues: LintIssue[] = [];

  function walk(
    node: Node,
    inContainer: boolean,
    inList: boolean,
    index: number,
  ): void {
    inContainer ||= node.type === "containerDirective";
    inList ||= node.type === "listItem";
    const position = node.position;

    if (inContainer && position !== undefined) {
      if (node.type === "tableRow" && index > 0) {
        const line = position.start.line;
        const match = /^([ \t|]*):{3,}[ \t|]*$/.exec(lines[line - 1] ?? "");
        if (match?.[1] !== undefined) {
          issues.push(misplacedFence(line, match[1].length + 1, "表格"));
        }
      } else if (node.type === "text" && inList) {
        for (
          let line = position.start.line;
          line <= position.end.line;
          line += 1
        ) {
          const match = /^([ \t]+)(:{3,})[ \t]*$/.exec(lines[line - 1] ?? "");
          if (match?.[1] === undefined || match[2] === undefined) continue;
          const column = match[1].length + 1;
          if (line === position.start.line && column < position.start.column)
            continue;
          if (
            line === position.end.line &&
            column + match[2].length > position.end.column
          )
            continue;
          issues.push(misplacedFence(line, column, "列表"));
        }
      }
    }

    if (node.type !== "tableRow" && "children" in node) {
      (node as Parent).children.forEach((child, childIndex) => {
        walk(child, inContainer, inList, childIndex);
      });
    }
  }

  walk(tree, false, false, 0);
  return issues;
}

function misplacedFence(
  line: number,
  column: number,
  location: "列表" | "表格",
): LintIssue {
  const fix = `将结束围栏移到${location}外，保留原冒号数量，单独占一行并与开栏对齐`;
  return {
    ...makeIssue(
      "error",
      line,
      column,
      "MISPLACED_CONTAINER_FENCE",
      `第 ${line} 行的容器结束围栏被解析为${location}内容，无法闭合容器。${fix}。`,
    ),
    fix,
  };
}
