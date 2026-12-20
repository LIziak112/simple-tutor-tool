/** 仅识别真实TeX命令；注释和已转义反斜线不能参与配对。 */
export function sizedMathDelimiters(value: string) {
  const commands: { name: "left" | "right"; start: number; end: number }[] = [];
  let depth = 0;
  let unmatchedRight = false;
  for (let index = 0; index < value.length; index++) {
    if (value[index] === "%") {
      const newline = value.indexOf("\n", index);
      if (newline < 0) break;
      index = newline;
    } else if (value[index] === "\\") {
      const start = index;
      index++;
      if (!/[a-zA-Z]/.test(value[index] ?? "")) continue;
      while (/[a-zA-Z]/.test(value[index + 1] ?? "")) index++;
      const name = value.slice(start + 1, index + 1);
      if (name !== "left" && name !== "right") continue;
      commands.push({ name, start, end: index + 1 });
      if (name === "left") depth++;
      else if (depth > 0) depth--;
      else unmatchedRight = true;
    }
  }
  return {
    commands,
    depth,
    unmatchedRight,
    unbalanced: depth > 0 || unmatchedRight,
  };
}

/** 历史显示降级只移除伸缩尺寸命令，不猜测数值、运算符或缺失括号。 */
export function simplifySizedMathDelimiters(value: string): string | null {
  const { commands, unbalanced } = sizedMathDelimiters(value);
  if (!unbalanced) return null;
  let result = value;
  for (const command of [...commands].reverse()) {
    let end = command.end;
    while (/\s/.test(value[end] ?? "")) end++;
    if (value[end] === ".") end++;
    else end = command.end;
    result = result.slice(0, command.start) + result.slice(end);
  }
  return result;
}

const CURRENCY_PREFIX_RE = /^\$\d[\d,]*(?:\.\d+)?/;
const INLINE_CODE_PREFIX_RE = /^`+[^`\n]*?`+/;
const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]/;
const INLINE_MATH_SYNTAX_RE = /\\(?:[a-zA-Z]+|[,;:!% ])|[{}^_=+*<>]/;

function findUnescapedSameLineDollar(text: string, fromIndex: number): number {
  let idx = fromIndex;
  while (idx < text.length) {
    const ch = text[idx];
    if (ch === "\n") return -1;
    if (ch === "\\") {
      idx += 2;
      continue;
    }
    if (ch === "$") return idx;
    idx += 1;
  }
  return -1;
}

function opensPairedMathAt(text: string, dollarIndex: number): boolean {
  const afterOpen = text[dollarIndex + 1];
  if (afterOpen === undefined) return false;
  if (afterOpen === "$") {
    const closeDisplay = text.indexOf("$$", dollarIndex + 2);
    return closeDisplay > dollarIndex + 2;
  }
  if (/\s/.test(afterOpen)) return false;
  const closeInline = findUnescapedSameLineDollar(text, dollarIndex + 1);
  if (closeInline <= dollarIndex + 1) return false;
  if (/\s/.test(text[closeInline - 1] ?? "")) return false;
  const inner = text.slice(dollarIndex + 1, closeInline);
  return (
    INLINE_MATH_SYNTAX_RE.test(inner) ||
    /[/-]/.test(inner) ||
    /^[A-Za-z]$/.test(inner)
  );
}

/**
 * 区分独立美元金额前缀（`$19.99`、`$19.99 to $49.99`、`$10 $\frac{1}{2}$`）与以数字开头的成对行内公式（`$10 \text{ cm}$`、`$2x + 1$`）。
 */
export function isStandaloneCurrencyDollarAt(
  text: string,
  dollarIndex: number,
): number {
  const currMatch = CURRENCY_PREFIX_RE.exec(text.slice(dollarIndex));
  if (!currMatch) return 0;
  const afterNum = dollarIndex + currMatch[0].length;
  if (text[afterNum] === "$") return 0;

  const nextDollar = findUnescapedSameLineDollar(text, afterNum);
  if (nextDollar < 0) return currMatch[0].length;

  const between = text.slice(afterNum, nextDollar);
  if (INLINE_MATH_SYNTAX_RE.test(between)) return 0;

  const afterNextDollar = text[nextDollar + 1];
  const looksLikeSecondCurrencyOrProse =
    (afterNextDollar !== undefined && /\d/.test(afterNextDollar)) ||
    CJK_OR_FULLWIDTH_RE.test(between) ||
    /\b[a-zA-Z]{2,}\b/.test(between);
  if (looksLikeSecondCurrencyOrProse) return currMatch[0].length;

  // 若金额后仅隔空白/标点紧跟一个自闭合的 $...$ 或 $$...$$ 公式（如 mathify 第一遍产出的 "$10 $\frac{1}{2}$"），
  // 且金额与该开定界符之间既无紧贴变量名（排除 "$2x$"）也无算术减除号（排除 "$10 - x$" / "$10/3$"），则仍识别为独立金额以保证严格幂等。
  if (
    !/^[A-Za-z_(]/.test(between) &&
    !/[/-]/.test(between) &&
    opensPairedMathAt(text, nextDollar)
  ) {
    return currMatch[0].length;
  }
  return 0;
}

interface MathScanToken {
  readonly protected: boolean;
  readonly value: string;
}

function tokenizeProtectedMathAndCode(text: string): MathScanToken[] {
  const tokens: MathScanToken[] = [];
  let plainStart = 0;
  let i = 0;

  const pushPlain = (end: number) => {
    if (end > plainStart) {
      tokens.push({ protected: false, value: text.slice(plainStart, end) });
    }
  };

  while (i < text.length) {
    if (text.startsWith("```", i)) {
      const close = text.indexOf("```", i + 3);
      const end = close >= 0 ? close + 3 : text.length;
      pushPlain(i);
      tokens.push({ protected: true, value: text.slice(i, end) });
      i = end;
      plainStart = i;
      continue;
    }
    if (text[i] === "`") {
      const codeMatch = INLINE_CODE_PREFIX_RE.exec(text.slice(i));
      if (codeMatch) {
        pushPlain(i);
        tokens.push({ protected: true, value: codeMatch[0] });
        i += codeMatch[0].length;
        plainStart = i;
        continue;
      }
    }
    if (text[i] === "\\" && (text[i + 1] === "$" || text[i + 1] === "`")) {
      pushPlain(i);
      tokens.push({ protected: true, value: text.slice(i, i + 2) });
      i += 2;
      plainStart = i;
      continue;
    }
    if (text.startsWith("\\[", i) || text.startsWith("\\(", i)) {
      const closer = text[i + 1] === "[" ? "\\]" : "\\)";
      const close = text.indexOf(closer, i + 2);
      if (close >= 0) {
        pushPlain(i);
        tokens.push({ protected: true, value: text.slice(i, close + 2) });
        i = close + 2;
        plainStart = i;
        continue;
      }
    }
    if (text.startsWith("$$", i)) {
      const close = text.indexOf("$$", i + 2);
      if (close >= 0) {
        pushPlain(i);
        tokens.push({ protected: true, value: text.slice(i, close + 2) });
        i = close + 2;
        plainStart = i;
        continue;
      }
    }
    if (text[i] === "$") {
      const currencyLen = isStandaloneCurrencyDollarAt(text, i);
      if (currencyLen > 0) {
        pushPlain(i);
        tokens.push({
          protected: true,
          value: text.slice(i, i + currencyLen),
        });
        i += currencyLen;
        plainStart = i;
        continue;
      }
      const close = findUnescapedSameLineDollar(text, i + 1);
      if (close > i + 1) {
        pushPlain(i);
        tokens.push({ protected: true, value: text.slice(i, close + 1) });
        i = close + 1;
        plainStart = i;
        continue;
      }
    }
    i += 1;
  }
  pushPlain(text.length);
  return tokens;
}

function consumeBalancedGroup(
  line: string,
  start: number,
  openCh: "{" | "[",
  closeCh: "}" | "]",
): number {
  if (line[start] !== openCh) return -1;
  let depth = 0;
  let idx = start;
  while (idx < line.length) {
    const ch = line[idx];
    if (ch === "\\") {
      idx += 2;
      continue;
    }
    if (ch === openCh) {
      depth += 1;
    } else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return idx + 1;
    }
    idx += 1;
  }
  return -1;
}

function consumeLatexCommand(line: string, start: number): number {
  if (line[start] !== "\\") return -1;
  const cmdMatch = /^\\[a-zA-Z]+/.exec(line.slice(start));
  if (!cmdMatch) return -1;
  let cur = start + cmdMatch[0].length;
  while (cur < line.length) {
    let k = cur;
    while (k < line.length && (line[k] === " " || line[k] === "\t")) k += 1;
    if (line[k] === "[") {
      const endOpt = consumeBalancedGroup(line, k, "[", "]");
      if (endOpt > k) {
        cur = endOpt;
        continue;
      }
    }
    if (line[k] === "{") {
      const endArg = consumeBalancedGroup(line, k, "{", "}");
      if (endArg > k) {
        cur = endArg;
        continue;
      }
    }
    const afterScripts = consumeScriptSuffix(line, cur, true);
    if (afterScripts > cur) {
      cur = afterScripts;
      continue;
    }
    break;
  }
  return cur;
}

function consumeScriptSuffix(
  line: string,
  start: number,
  allowAnyLetterSub: boolean,
): number {
  let cur = start;
  while (cur < line.length && (line[cur] === "^" || line[cur] === "_")) {
    const op = line[cur];
    const next = cur + 1;
    if (next >= line.length) break;
    if (line[next] === "{") {
      const endBrace = consumeBalancedGroup(line, next, "{", "}");
      if (endBrace > next) {
        cur = endBrace;
        continue;
      }
      break;
    }
    if (line[next] === "\\") {
      const endCmd = consumeLatexCommand(line, next);
      if (endCmd > next) {
        cur = endCmd;
        continue;
      }
      break;
    }
    if (op === "^") {
      const supMatch = /^[+-]?[A-Za-z\d]+/.exec(line.slice(next));
      if (supMatch) {
        cur = next + supMatch[0].length;
        continue;
      }
      break;
    }
    const subRe = allowAnyLetterSub
      ? /^(?:\d+|[A-Za-z](?![A-Za-z0-9_]))/
      : /^(?:\d+|[ijknmxyab](?![A-Za-z0-9_]))/;
    const subMatch = subRe.exec(line.slice(next));
    if (subMatch) {
      cur = next + subMatch[0].length;
      continue;
    }
    break;
  }
  return cur;
}

function consumeMathAtom(
  line: string,
  pos: number,
): { readonly end: number; readonly isLatex: boolean } | null {
  const ch = line[pos];
  if (!ch) return null;

  if (ch === "\\") {
    const endCmd = consumeLatexCommand(line, pos);
    if (endCmd > pos) return { end: endCmd, isLatex: true };
    if (line[pos + 1] !== undefined && ",;:!% ".includes(line[pos + 1]!)) {
      return { end: pos + 2, isLatex: true };
    }
    return null;
  }

  const prevCh = pos > 0 ? (line[pos - 1] ?? "") : "";

  if (/\d/.test(ch) && !/[A-Za-z0-9_\\]/.test(prevCh)) {
    const numMatch = /^\d+(?:\.\d+)?/.exec(line.slice(pos));
    if (numMatch) {
      const afterNum = pos + numMatch[0].length;
      if (line[afterNum] === "^") {
        const afterSup = consumeScriptSuffix(line, afterNum, false);
        if (afterSup > afterNum) return { end: afterSup, isLatex: true };
      }
      return { end: afterNum, isLatex: false };
    }
  }

  if (/[A-Za-z]/.test(ch) && !/[A-Za-z_\\]/.test(prevCh)) {
    const wordMatch = /^[A-Za-z]+/.exec(line.slice(pos));
    if (wordMatch) {
      const word = wordMatch[0];
      const afterWord = pos + word.length;
      if (line[afterWord] === "^") {
        const afterSup = consumeScriptSuffix(line, afterWord, false);
        if (afterSup > afterWord) return { end: afterSup, isLatex: true };
      }
      if (word.length === 1 && line[afterWord] === "_") {
        const afterSub = consumeScriptSuffix(line, afterWord, false);
        if (afterSub > afterWord) return { end: afterSub, isLatex: true };
      }
      if (
        word.length === 1 &&
        line[afterWord] !== "_" &&
        !/\d/.test(line[afterWord] ?? "")
      ) {
        return { end: afterWord, isLatex: false };
      }
      return null;
    }
  }

  if ("+-*/=<>()[]".includes(ch)) {
    const afterOp = pos + 1;
    if ((ch === ")" || ch === "]") && line[afterOp] === "^") {
      const afterSup = consumeScriptSuffix(line, afterOp, false);
      if (afterSup > afterOp) return { end: afterSup, isLatex: true };
    }
    return { end: afterOp, isLatex: false };
  }

  return null;
}

function wrapBareLatexInLine(line: string): string {
  if (!line.includes("\\") && !line.includes("^") && !line.includes("_")) {
    return line;
  }
  let out = "";
  let i = 0;
  while (i < line.length) {
    const first = consumeMathAtom(line, i);
    if (!first) {
      out += line[i] ?? "";
      i += 1;
      continue;
    }
    const runStart = i;
    let runEnd = first.end;
    let hasLatex = first.isLatex;
    while (runEnd < line.length) {
      let k = runEnd;
      while (k < line.length && (line[k] === " " || line[k] === "\t")) k += 1;
      if (k >= line.length) break;
      const next = consumeMathAtom(line, k);
      if (!next) break;
      runEnd = next.end;
      if (next.isLatex) hasLatex = true;
    }
    const candidate = line.slice(runStart, runEnd);
    out += hasLatex ? `$${candidate}$` : candidate;
    i = runEnd;
  }
  return out;
}

function wrapMixedBareLatexSegment(segment: string): string {
  if (
    !segment.includes("\\") &&
    !segment.includes("^") &&
    !segment.includes("_")
  ) {
    return segment;
  }
  return segment.split("\n").map(wrapBareLatexInLine).join("\n");
}

/**
 * 显示侧幂等裸 LaTeX 包裹（学生答案与参考答案共用单源）：
 * 将裸 LaTeX（`\frac{1}{2}`、`\sqrt[3]{2}`、`x^{\frac{1}{2}}`、`x^2 + y_1`）包裹为 `$...$`，
 * 同时完整保留已有 `$...$` / `$$...$$`、反引号代码、普通英文/标识符（`user_id`）及金额（`$19.99`）。
 */
export function mathifyAnswerText(text: string): string {
  if (!text || !text.trim()) return text;
  const tokens = tokenizeProtectedMathAndCode(text);
  return tokens
    .map((tok) =>
      tok.protected ? tok.value : wrapMixedBareLatexSegment(tok.value),
    )
    .join("");
}

export function mathifyAiReferenceAnswer(text: string): string {
  return mathifyAnswerText(text);
}
