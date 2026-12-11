/**
 * 讲义自动目录（T2.3，§5.3「自动目录（H2/H3）」）：从讲义 markdown 原文
 * 按行扫描出 H2/H3 标题，供阅读页生成可点击目录。
 *
 * 配对机制：目录条目顺序 = 文档顺序 = <RichMarkdown> 渲染出的 h2/h3 顺序，
 * 点击第 N 项即滚动到正文中第 N 个 h2/h3（见阅读页 scrollToHeading）。
 * 因此扫描必须与 remark 解析口径一致地跳过 fenced code block 内的 `#` 行
 * （remark 里代码块内的 # 不是标题）。ATX 标题（# 前缀）是 DSL 讲义的
 * 规范写法（lint 约束），setext 标题（下划线 ===）不采集。
 */

/** 目录条目：层级（2=H2 / 3=H3）、标题原始文本与列表内稳定标识（React key 用） */
export interface OutlineItem {
  depth: 2 | 3;
  text: string;
  /** 稳定 key：标题文本 + 同名去重序号（标题可能重名，顺序位置本身不可作 key） */
  id: string;
}

/** ATX 标题行线性前缀：至多 3 个前导空格 + 2–3 个 # + 至少一个空白 + 标题体 */
const ATX_HEADING_PREFIX_RE = /^ {0,3}(#{2,3})[ \t]+(.*)$/;

/** CommonMark 围栏代码块候选行：至多 3 个前导空格 + 至少 3 个同种反引号或波浪线 */
const FENCE_CANDIDATE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

interface ActiveFence {
  char: "`" | "~";
  length: number;
}

/**
 * 按 CommonMark §4.2 线性剥除 ATX 标题行尾可选闭合 `#` 序列（零正则回溯）：
 * 仅当行尾连续 `#` 前紧邻空格/制表符（或整段均为 `#`）时才视为闭合串剥除，
 * 确保 `## C#` 原样保留为 `"C#"`，且病态长空白行耗时恒为 O(N)。
 */
function extractAtxHeadingText(rawBody: string): string {
  let end = rawBody.length;
  while (end > 0 && (rawBody[end - 1] === " " || rawBody[end - 1] === "\t")) {
    end -= 1;
  }
  let hashStart = end;
  while (hashStart > 0 && rawBody[hashStart - 1] === "#") {
    hashStart -= 1;
  }
  if (
    hashStart < end &&
    (hashStart === 0 ||
      rawBody[hashStart - 1] === " " ||
      rawBody[hashStart - 1] === "\t")
  ) {
    end = hashStart;
    while (end > 0 && (rawBody[end - 1] === " " || rawBody[end - 1] === "\t")) {
      end -= 1;
    }
  }
  let start = 0;
  while (
    start < end &&
    (rawBody[start] === " " || rawBody[start] === "\t")
  ) {
    start += 1;
  }
  return rawBody.slice(start, end);
}

/** 标题文本 → 目录条目标识（空格转连字符；同名标题追加出现序号去重） */
function outlineId(text: string, occurrence: number): string {
  const base = `h-${text.replace(/\s+/g, "-")}`;
  return occurrence === 1 ? base : `${base}-${occurrence}`;
}

/**
 * 提取讲义目录（H2/H3）。跳过 fenced code block（``` 或 ~~~ 围栏）内的行；
 * 标题行右侧行尾 # 闭合串（## 标题 ##）按 CommonMark 规则线性剥除。
 */
export function extractOutline(markdown: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  /** 同名标题出现次数（key 去重用） */
  const seen = new Map<string, number>();
  /** 当前活动代码围栏（记录字符与开栏长度）；代码块内不出标题 */
  let fence: ActiveFence | null = null;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const fenceMatch = FENCE_CANDIDATE_RE.exec(rawLine);
    if (fenceMatch) {
      const seq = fenceMatch[1] ?? "";
      const rest = fenceMatch[2] ?? "";
      const char: "`" | "~" = seq[0] === "~" ? "~" : "`";
      if (fence === null) {
        // CommonMark §4.5：反引号代码围栏的 info string 不得含反引号（排除单行行内代码）
        if (!(char === "`" && rest.includes("`"))) {
          fence = { char, length: seq.length };
          continue;
        }
      } else {
        if (
          char === fence.char &&
          seq.length >= fence.length &&
          rest.trim().length === 0
        ) {
          fence = null;
        }
        continue;
      }
    }
    if (fence !== null) continue;
    const heading = ATX_HEADING_PREFIX_RE.exec(rawLine);
    if (heading) {
      const hashes = heading[1] ?? "";
      const text = extractAtxHeadingText(heading[2] ?? "");
      if (text.length > 0) {
        const occurrence = (seen.get(text) ?? 0) + 1;
        seen.set(text, occurrence);
        items.push({
          depth: hashes.length === 2 ? 2 : 3,
          text,
          id: outlineId(text, occurrence),
        });
      }
    }
  }
  return items;
}
