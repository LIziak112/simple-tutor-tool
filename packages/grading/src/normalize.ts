/**
 * 判分归一化：答案文本的标准化与判断题写法归一。
 *
 * 归一化管线（严格幂等 normalize(normalize(x)) === normalize(x)）：
 * 1. NFKC 规格化（全角→半角、兼容字符折叠）；
 * 2. 双栈线性 O(N) 剥除任意嵌套的成对 LaTeX 定界符 \(...\) 与 \[...\]（保留跨型失配与未配对定界符）；
 * 3. 剥除细空格 \, \; \: \!、全部空白、$ 与带字母词边界的 \left / \right（保留 \leftarrow 等命令）；
 * 4. 形近负号与连字符（U+2010–U+2014、U+2212、U+FE63、U+FF0D）统一映射为半角 -；
 * 5. 若剥除空白或 $ 后暴露出新的成对 \(...\) / \[...\]，迭代至不动点（单调缩减，常规输入 1 遍完成）。
 */

const MINUS_LIKE_CODES = new Set<number>([
  0x2010,
  0x2011,
  0x2012,
  0x2013,
  0x2014,
  0x2212,
  0xfe63,
  0xff0d,
]);

/**
 * 双栈 O(N) 剥除成对的 \(...\) 与 \[...\] 数学定界符：
 * - 同类嵌套（如 \(\(1/2\)\)）与跨类嵌套（如 \(\[1/2\]\)）一次扫描全部配对剥除；
 * - 孤立或跨型失配的定界符（如 \(1+2、\(1+2\]）原样保留；
 * - 已转义的双反斜杠 \\ 不参与定界符配对。
 */
export function stripPairedLatexDelimiters(s: string): string {
  if (!s.includes("\\")) return s;
  const parenStack: number[] = [];
  const bracketStack: number[] = [];
  const skip = new Uint8Array(s.length);
  let matched = false;
  let i = 0;

  while (i < s.length) {
    if (s[i] === "\\" && i + 1 < s.length) {
      const next = s[i + 1];
      if (next === "\\") {
        i += 2;
        continue;
      }
      if (next === "(") {
        parenStack.push(i);
        i += 2;
        continue;
      }
      if (next === ")") {
        const open = parenStack.pop();
        if (open !== undefined) {
          skip[open] = 1;
          skip[open + 1] = 1;
          skip[i] = 1;
          skip[i + 1] = 1;
          matched = true;
        }
        i += 2;
        continue;
      }
      if (next === "[") {
        bracketStack.push(i);
        i += 2;
        continue;
      }
      if (next === "]") {
        const open = bracketStack.pop();
        if (open !== undefined) {
          skip[open] = 1;
          skip[open + 1] = 1;
          skip[i] = 1;
          skip[i + 1] = 1;
          matched = true;
        }
        i += 2;
        continue;
      }
      i += 2;
      continue;
    }
    i += 1;
  }

  if (!matched) return s;

  let out = "";
  let chunkStart = 0;
  for (let k = 0; k < s.length; k += 1) {
    if (skip[k] === 1) {
      if (k > chunkStart) out += s.slice(chunkStart, k);
      chunkStart = k + 1;
    }
  }
  if (chunkStart < s.length) out += s.slice(chunkStart);
  return out;
}

function isAsciiAlpha(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * 单遍 O(N) 清洗细空格、空白、$、形近负号与带词边界的 \left / \right（零全局可变正则状态）。
 */
function stripSyntaxAndNormalizeMinus(s: string): string {
  let out = "";
  let i = 0;
  const n = s.length;

  while (i < n) {
    const ch = s[i]!;
    if (ch === "$") {
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "\\") {
      const next = s[i + 1];
      if (next === "\\") {
        out += "\\\\";
        i += 2;
        continue;
      }
      if (next === "," || next === ";" || next === ":" || next === "!") {
        i += 2;
        continue;
      }
      if (s.startsWith("\\left", i) && !isAsciiAlpha(s[i + 5])) {
        i += 5;
        continue;
      }
      if (s.startsWith("\\right", i) && !isAsciiAlpha(s[i + 6])) {
        i += 6;
        continue;
      }
      out += "\\";
      i += 1;
      continue;
    }
    if (MINUS_LIKE_CODES.has(ch.charCodeAt(0))) {
      out += "-";
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function normalizePass(s: string): string {
  return stripSyntaxAndNormalizeMinus(stripPairedLatexDelimiters(s));
}

/**
 * 归一化答案文本。null/undefined 入参按空串处理。
 */
export function normalize(input: string | null | undefined): string {
  let t = normalizePass(String(input ?? "").normalize("NFKC"));
  while (t.includes("\\")) {
    const next = normalizePass(t);
    if (next === t) break;
    t = next;
  }
  return t;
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
