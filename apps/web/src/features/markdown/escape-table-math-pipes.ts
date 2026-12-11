/**
 * GFM 表格行内数学公式竖线保护：
 * 按 GFM 规范，块级表格按未转义 `|` 切分单元格先于行内 `$...$` 解析。
 * 当表格单元格内直接书写绝对值/条件概率（如 `$|x|=m$`、`$|a| + |b|$`）时，
 * 裸 `|` 会将单元格提前劈断，导致单个 `$` 裸露、公式丢失。
 *
 * 本预处理在已识别的 GFM 表格块（含引用块 `>` 嵌套表格）内，
 * 遵循 Pandoc/TeX 行内公式定界规则（单 `$` 起点后无空白、终点前无空白且后不跟数字）
 * 定位行内 `$...$` 与 `$$...$$`，仅将其内部未被反斜杠转义的 `|` 替换为 `\vert `，
 * 绝不触碰代码块、行内代码、已转义 `\|` 或常规价格表格（如 `| $10 | $20 |`、`| $10 | $|x|=5$ |`）。
 */

const BLOCKQUOTE_PREFIX_RE = /^([ \t]*(?:>[ \t]?)*)/;
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const DELIMITER_CELL_RE = /^:?-{1,}:?$/;

function isOddBackslashesBefore(text: string, index: number): boolean {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) {
    count += 1;
  }
  return count % 2 === 1;
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function splitBlockquotePrefix(line: string): { prefix: string; depth: number; content: string } {
  const m = BLOCKQUOTE_PREFIX_RE.exec(line);
  const prefix = m?.[1] ?? "";
  let depth = 0;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] === ">") depth += 1;
  }
  return { prefix, depth, content: line.slice(prefix.length) };
}

function splitUnescapedPipes(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return [];
  const start = trimmed.startsWith("|") ? 1 : 0;
  const end =
    trimmed.endsWith("|") && !isOddBackslashesBefore(trimmed, trimmed.length - 1)
      ? trimmed.length - 1
      : trimmed.length;
  const cells: string[] = [];
  let cur = "";
  for (let i = start; i < end; i++) {
    const ch = trimmed[i]!;
    if (ch === "|" && !isOddBackslashesBefore(trimmed, i)) {
      cells.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

function isTableDelimiterRow(content: string): boolean {
  if (!content.includes("|") || !content.includes("-")) return false;
  const cells = splitUnescapedPipes(content);
  if (cells.length === 0) return false;
  for (const cell of cells) {
    if (!DELIMITER_CELL_RE.test(cell.trim())) return false;
  }
  return true;
}

function escapeUnescapedPipes(body: string): string {
  if (!body.includes("|")) return body;
  let out = "";
  for (let k = 0; k < body.length; k++) {
    const c = body[k]!;
    if (c === "|" && !isOddBackslashesBefore(body, k)) {
      out += "\\vert ";
    } else {
      out += c;
    }
  }
  return out;
}

function escapeMathPipesInRow(content: string): string {
  if (!content.includes("$") || !content.includes("|")) return content;

  let out = "";
  let i = 0;
  const len = content.length;

  while (i < len) {
    const ch = content[i]!;

    // 跳过行内代码段（`...` / ``...``）
    if (ch === "`" && !isOddBackslashesBefore(content, i)) {
      let ticks = 1;
      while (i + ticks < len && content[i + ticks] === "`") ticks += 1;
      const closeSeq = "`".repeat(ticks);
      const closeIdx = content.indexOf(closeSeq, i + ticks);
      if (closeIdx !== -1) {
        out += content.slice(i, closeIdx + ticks);
        i = closeIdx + ticks;
        continue;
      }
      out += closeSeq;
      i += ticks;
      continue;
    }

    // 检测行内 $$...$$
    if (ch === "$" && content[i + 1] === "$" && !isOddBackslashesBefore(content, i)) {
      let closeIdx = -1;
      for (let j = i + 2; j + 1 < len; j++) {
        if (content[j] === "$" && content[j + 1] === "$" && !isOddBackslashesBefore(content, j)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 2) {
        const body = content.slice(i + 2, closeIdx);
        out += "$$" + escapeUnescapedPipes(body) + "$$";
        i = closeIdx + 2;
        continue;
      }
      out += "$$";
      i += 2;
      continue;
    }

    // 检测单 $...$：遵循 Pandoc/TeX 定界规则（开后无空白、闭前无空白且闭后非数字）
    if (ch === "$" && !isOddBackslashesBefore(content, i)) {
      const nextCh = content[i + 1];
      if (nextCh === undefined || isWhitespace(nextCh)) {
        out += ch;
        i += 1;
        continue;
      }

      let closeIdx = -1;
      let restartAt = -1;
      for (let j = i + 1; j < len; j++) {
        if (content[j] === "`" && !isOddBackslashesBefore(content, j)) {
          // 跨过反引号内联代码不视为合法数学公式
          break;
        }
        if (content[j] !== "$" || isOddBackslashesBefore(content, j)) continue;
        if (content[j + 1] === "$") {
          // 遇到 $$ 说明前面单个 $ 未闭合（如货币 $10 后接 $$...$$）
          restartAt = j;
          break;
        }
        const prevCh = content[j - 1];
        const afterCh = content[j + 1];
        const canClose = !isWhitespace(prevCh) && !isAsciiDigit(afterCh);
        if (canClose) {
          closeIdx = j;
          break;
        }
        // 无法闭合当前 $（例如前为空白 `| $` 或后跟数字 `$20`），若其自身可作新开界，说明前一个 $ 是裸货币符
        if (afterCh !== undefined && !isWhitespace(afterCh)) {
          restartAt = j;
          break;
        }
      }

      if (closeIdx > i + 1) {
        const body = content.slice(i + 1, closeIdx);
        out += "$" + escapeUnescapedPipes(body) + "$";
        i = closeIdx + 1;
        continue;
      }
      if (restartAt > i) {
        out += content.slice(i, restartAt);
        i = restartAt;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function escapeTableMathPipes(markdown: string): string {
  if (!markdown.includes("|") || !markdown.includes("$")) return markdown;

  const lines = markdown.split("\n");
  const result = lines.slice();
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i]!;
    const { prefix, depth, content } = splitBlockquotePrefix(rawLine);

    const fenceMatch = FENCE_RE.exec(content);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const char = marker[0] as "`" | "~";
      if (fenceChar === null) {
        fenceChar = char;
        fenceLen = marker.length;
      } else if (char === fenceChar && marker.length >= fenceLen && content.trim() === marker) {
        fenceChar = null;
        fenceLen = 0;
      }
      i += 1;
      continue;
    }

    if (fenceChar !== null) {
      i += 1;
      continue;
    }

    if (i + 1 < lines.length && content.includes("|")) {
      const next = splitBlockquotePrefix(lines[i + 1]!);
      if (next.depth === depth && isTableDelimiterRow(next.content)) {
        result[i] = prefix + escapeMathPipesInRow(content);
        let j = i + 2;
        while (j < lines.length) {
          const row = splitBlockquotePrefix(lines[j]!);
          if (
            row.depth !== depth ||
            row.content.trim() === "" ||
            FENCE_RE.test(row.content) ||
            !row.content.includes("|")
          ) {
            break;
          }
          result[j] = row.prefix + escapeMathPipesInRow(row.content);
          j += 1;
        }
        i = j;
        continue;
      }
    }

    i += 1;
  }

  return result.join("\n");
}
