/**
 * 判分归一化：答案文本的标准化与判断题写法归一。
 *
 * 归一化管线：
 * 1. NFKC 规格化（全角→半角、兼容字符折叠）；
 * 2. 剥除成对的 LaTeX 行内/块级数学定界符 \(...\) 与 \[...\] 及细空格 \, \; \: \!；
 * 3. 去掉全部空白；
 * 4. 形近负号与连字符（U+2010–U+2014、U+2212、U+FE63、U+FF0D）统一映射为半角 -；
 * 5. 去掉 $ 与具备控制序列词边界的 \left / \right（保留 \leftarrow 等命令）；
 * 6. 首尾 trim。
 */

/** 形近负号与连字符集合（含 U+2010–U+2012 连字符、en/em dash、数学减号及全角变体） */
const MINUS_LIKE = /[\u2010-\u2014\u2212\uFE63\uFF0D]/g;

/** LaTeX 细空格控制符（避开已转义的 \\） */
const LATEX_THIN_SPACE_RE = /(\\\\)|\\[,;:!]/g;

/** \left 与 \right 定界修饰符（带字母词边界保护，避免误剥 \leftarrow / \rightarrow 等命令） */
const LATEX_LEFT_RIGHT_RE = /(\\\\)|\\(?:left|right)(?![a-zA-Z])/g;

function findUnescapedDelimiter(
  s: string,
  fromIndex: number,
  targetChar: ")" | "]",
): number {
  let i = fromIndex;
  while (i + 1 < s.length) {
    if (s[i] === "\\") {
      if (s[i + 1] === "\\") {
        i += 2;
        continue;
      }
      if (s[i + 1] === targetChar) return i;
      i += 2;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * 线性 O(N) 剥除成对的 \(...\) 与 \[...\] 数学定界符；孤立或失配的定界符保持原样。
 * 通过单调前进的闭合游标缓存避免大量未闭合 \( / \[ 退化为二次扫描。
 */
function stripPairedLatexDelimiters(s: string): string {
  if (!s.includes("\\")) return s;
  let out = "";
  let nextCloseParen = -1; // -1=未探测, -2=后续已无 \)
  let nextCloseBracket = -1; // -1=未探测, -2=后续已无 \]
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\\" && i + 1 < s.length) {
      const next = s[i + 1];
      if (next === "\\") {
        out += "\\\\";
        i += 2;
        continue;
      }
      if (next === "(" && nextCloseParen !== -2) {
        if (nextCloseParen < i + 2) {
          const found = findUnescapedDelimiter(
            s,
            Math.max(i + 2, nextCloseParen),
            ")",
          );
          nextCloseParen = found === -1 ? -2 : found;
        }
        if (nextCloseParen >= i + 2) {
          out += s.slice(i + 2, nextCloseParen);
          i = nextCloseParen + 2;
          nextCloseParen = -1;
          continue;
        }
      } else if (next === "[" && nextCloseBracket !== -2) {
        if (nextCloseBracket < i + 2) {
          const found = findUnescapedDelimiter(
            s,
            Math.max(i + 2, nextCloseBracket),
            "]",
          );
          nextCloseBracket = found === -1 ? -2 : found;
        }
        if (nextCloseBracket >= i + 2) {
          out += s.slice(i + 2, nextCloseBracket);
          i = nextCloseBracket + 2;
          nextCloseBracket = -1;
          continue;
        }
      }
      out += s.slice(i, i + 2);
      i += 2;
      continue;
    }
    out += s[i];
    i += 1;
  }
  return out;
}

/**
 * 归一化答案文本。null/undefined 入参按空串处理。
 */
export function normalize(input: string | null | undefined): string {
  let t = String(input ?? "");
  t = t.normalize("NFKC");
  t = stripPairedLatexDelimiters(t);
  t = t.replace(LATEX_THIN_SPACE_RE, (_m, pair: string | undefined) => pair ?? "");
  t = t.replace(/\s+/g, "");
  t = t.replace(MINUS_LIKE, "-");
  t = t.split("$").join("");
  t = t.replace(
    LATEX_LEFT_RIGHT_RE,
    (_m, pair: string | undefined) => pair ?? "",
  );
  return t.trim();
}

/** 判断题「正确」写法全集（比较在 normalize + toUpperCase 之后） */
const JUDGE_TRUE = ["正确", "对", "√", "✓", "✔", "T", "TRUE", "是"];

/** 判断题「错误」写法全集 */
const JUDGE_FALSE = ["错误", "错", "×", "✗", "✘", "F", "FALSE", "否"];

/**
 * 判断题写法归一化：
 * 把「对/√/✓/✔/T/TRUE/是」归一为 "正确"、「错/×/✗/✘/F/FALSE/否」归一为 "错误"；
 * 空串或不在全集内的写法返回 null（无法自动判定）。
 */
export function judgeOf(text: string): "正确" | "错误" | null {
  const n = normalize(text).toUpperCase();
  if (!n) return null;
  if (JUDGE_TRUE.includes(n)) return "正确";
  if (JUDGE_FALSE.includes(n)) return "错误";
  return null;
}
