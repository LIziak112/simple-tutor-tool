import type { MdNode } from "./mdast-interop";

/**
 * remark 插件：把题干中的填空标记 `[[…]]` 转成名为 blank 的 textDirective 节点，
 * 交给统一的指令映射层渲染（T1.8 设计决策 2）。
 *
 * 规则（与 packages/md-dsl v2 解析器一致，见 T1.3 要点）：
 * - 位于 $…$ / $$…$$ 数学环境与代码节点内的 `[[…]]` 是公式或代码记号，不识别；
 * - 支持含内嵌方括号的区间答案（如 `[[[1,2]]]`、`[[(0,1]]]`）与跨内联样式节点（如 `[[*secret*]]`）；
 * - 标记内的参考答案属教师侧内容，教师预览渲染一律丢弃，只留空填空框
 *   （Blank 组件显示为下划线空框），即 `[[4]]` 与 `[[0.5|1/2]]` 渲染结果相同。
 */

const BARRIER_TYPES = new Set([
  "math",
  "inlineMath",
  "code",
  "inlineCode",
  "html",
]);

function findBlankClose(text: string, fromIndex: number): number {
  let close = text.indexOf("]]", fromIndex);
  if (close === -1) return -1;
  while (text[close + 2] === "]") {
    close += 1;
  }
  return close;
}

/** 把一个 text 节点的 value 按 [[…]] 切分为 文本/blank指令 节点序列；无标记返回 null */
function splitBlankText(value: string): MdNode[] | null {
  if (!value.includes("[[")) return null;
  const parts: MdNode[] = [];
  let cursor = 0;
  let searchFrom = 0;
  while (searchFrom < value.length) {
    const open = value.indexOf("[[", searchFrom);
    if (open === -1) break;
    const close = findBlankClose(value, open + 2);
    if (close === -1) break;
    const inner = value.slice(open + 2, close);
    if (inner.includes("\n")) {
      searchFrom = open + 2;
      continue;
    }
    if (open > cursor) {
      parts.push({ type: "text", value: value.slice(cursor, open) });
    }
    parts.push({ type: "textDirective", name: "blank", children: [] });
    cursor = close + 2;
    searchFrom = cursor;
  }
  if (parts.length === 0) return null;
  if (cursor < value.length) {
    parts.push({ type: "text", value: value.slice(cursor) });
  }
  return parts;
}

/** 折叠同一内联父节点下跨样式节点的 `[[...]]`（例如 `[[*secret*]]`）为单个 blank 指令 */
function collapseCrossChildBlanks(children: MdNode[]): void {
  let i = 0;
  while (i < children.length) {
    const startChild = children[i];
    if (
      startChild?.type !== "text" ||
      typeof startChild.value !== "string" ||
      !startChild.value.includes("[[")
    ) {
      i += 1;
      continue;
    }
    const open = startChild.value.lastIndexOf("[[");
    let matchedEndIdx = -1;
    let matchedClose = -1;
    for (let j = i + 1; j < children.length; j += 1) {
      const sibling = children[j];
      if (!sibling || BARRIER_TYPES.has(sibling.type)) break;
      if (sibling.type === "text" && typeof sibling.value === "string") {
        if (sibling.value.includes("\n")) break;
        const close = findBlankClose(sibling.value, 0);
        if (close !== -1) {
          matchedEndIdx = j;
          matchedClose = close;
          break;
        }
      }
    }
    if (matchedEndIdx === -1) {
      i += 1;
      continue;
    }
    const endChild = children[matchedEndIdx];
    const endValue =
      endChild?.type === "text" && typeof endChild.value === "string"
        ? endChild.value
        : "";
    const prefix = startChild.value.slice(0, open);
    const suffix = endValue.slice(matchedClose + 2);
    const replacement: MdNode[] = [];
    if (prefix.length > 0) {
      replacement.push({ type: "text", value: prefix });
    }
    replacement.push({ type: "textDirective", name: "blank", children: [] });
    if (suffix.length > 0) {
      replacement.push({ type: "text", value: suffix });
    }
    children.splice(i, matchedEndIdx - i + 1, ...replacement);
    // suffix 内若还含新的 `[[`，留在当前位置继续扫描
    i += prefix.length > 0 ? 1 : 0;
  }
}

/** 深度优先遍历：替换非数学/代码环境内的填空标记（数学/代码子树整棵跳过） */
function replaceBlanks(node: MdNode): void {
  const children = node.children;
  if (!children || BARRIER_TYPES.has(node.type)) return;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!child) continue;
    if (child.type === "text" && typeof child.value === "string") {
      const replacement = splitBlankText(child.value);
      if (replacement) {
        children.splice(i, 1, ...replacement);
        i += replacement.length - 1;
      }
    }
  }
  collapseCrossChildBlanks(children);
  for (const child of children) {
    if (child) replaceBlanks(child);
  }
}

/** remark 插件入口：无选项，直接变换语法树 */
export function remarkBlank() {
  return (tree: MdNode) => {
    replaceBlanks(tree);
  };
}
