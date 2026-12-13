/**
 * Pure display-side bare-LaTeX delimiter heuristic and lossless structured
 * multi-blank fill extraction / alignment helpers.
 */
import { questionAnswersSchema, studentAnswerFromScalar } from '@tutor/contract';

export interface StructuredFillBlankComparisonItem {
  readonly blankNo: number;
  readonly label: string;
  readonly rawStudentValue: string;
  readonly studentMarkdown: string;
  readonly referenceMarkdown: string | null;
}

const CURRENCY_PREFIX_RE = /^\$\d[\d,]*(?:\.\d+)?/;
const INLINE_CODE_PREFIX_RE = /^`+[^`\n]*?`+/;
const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]/;
const INLINE_MATH_SYNTAX_RE = /\\(?:[a-zA-Z]+|[,;:!% ])|[{}^_=+*<>]/;

function findUnescapedSameLineDollar(text: string, fromIndex: number): number {
  let idx = fromIndex;
  while (idx < text.length) {
    const ch = text[idx];
    if (ch === '\n') return -1;
    if (ch === '\\') {
      idx += 2;
      continue;
    }
    if (ch === '$') return idx;
    idx += 1;
  }
  return -1;
}

/**
 * Distinguishes standalone currency prefixes (`$19.99`, `$19.99 to $49.99`)
 * from valid paired inline math starting with a digit (`$10 \text{ cm}$`, `$5 \text{ 元}$`, `$2x + 1$`).
 */
export function isStandaloneCurrencyDollarAt(text: string, dollarIndex: number): number {
  const currMatch = CURRENCY_PREFIX_RE.exec(text.slice(dollarIndex));
  if (!currMatch) return 0;
  const afterNum = dollarIndex + currMatch[0].length;
  if (text[afterNum] === '$') return 0;

  const nextDollar = findUnescapedSameLineDollar(text, afterNum);
  if (nextDollar < 0) return currMatch[0].length;

  const between = text.slice(afterNum, nextDollar);
  if (INLINE_MATH_SYNTAX_RE.test(between)) return 0;

  const afterNextDollar = text[nextDollar + 1];
  const looksLikeSecondCurrencyOrProse =
    (afterNextDollar !== undefined && /\d/.test(afterNextDollar)) ||
    CJK_OR_FULLWIDTH_RE.test(between) ||
    /\b[a-zA-Z]{2,}\b/.test(between);
  return looksLikeSecondCurrencyOrProse ? currMatch[0].length : 0;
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
    if (text.startsWith('```', i)) {
      const close = text.indexOf('```', i + 3);
      const end = close >= 0 ? close + 3 : text.length;
      pushPlain(i);
      tokens.push({ protected: true, value: text.slice(i, end) });
      i = end;
      plainStart = i;
      continue;
    }
    if (text[i] === '`') {
      const codeMatch = INLINE_CODE_PREFIX_RE.exec(text.slice(i));
      if (codeMatch) {
        pushPlain(i);
        tokens.push({ protected: true, value: codeMatch[0] });
        i += codeMatch[0].length;
        plainStart = i;
        continue;
      }
    }
    if (text[i] === '\\' && (text[i + 1] === '$' || text[i + 1] === '`')) {
      pushPlain(i);
      tokens.push({ protected: true, value: text.slice(i, i + 2) });
      i += 2;
      plainStart = i;
      continue;
    }
    if (text.startsWith('\\[', i) || text.startsWith('\\(', i)) {
      const closer = text[i + 1] === '[' ? '\\]' : '\\)';
      const close = text.indexOf(closer, i + 2);
      if (close >= 0) {
        pushPlain(i);
        tokens.push({ protected: true, value: text.slice(i, close + 2) });
        i = close + 2;
        plainStart = i;
        continue;
      }
    }
    if (text.startsWith('$$', i)) {
      const close = text.indexOf('$$', i + 2);
      if (close >= 0) {
        pushPlain(i);
        tokens.push({ protected: true, value: text.slice(i, close + 2) });
        i = close + 2;
        plainStart = i;
        continue;
      }
    }
    if (text[i] === '$') {
      const currencyLen = isStandaloneCurrencyDollarAt(text, i);
      if (currencyLen > 0) {
        pushPlain(i);
        tokens.push({ protected: true, value: text.slice(i, i + currencyLen) });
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
  openCh: '{' | '[',
  closeCh: '}' | ']',
): number {
  if (line[start] !== openCh) return -1;
  let depth = 0;
  let idx = start;
  while (idx < line.length) {
    const ch = line[idx];
    if (ch === '\\') {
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
  if (line[start] !== '\\') return -1;
  const cmdMatch = /^\\[a-zA-Z]+/.exec(line.slice(start));
  if (!cmdMatch) return -1;
  let cur = start + cmdMatch[0].length;
  while (cur < line.length) {
    let k = cur;
    while (k < line.length && (line[k] === ' ' || line[k] === '\t')) k += 1;
    if (line[k] === '[') {
      const endOpt = consumeBalancedGroup(line, k, '[', ']');
      if (endOpt > k) {
        cur = endOpt;
        continue;
      }
    }
    if (line[k] === '{') {
      const endArg = consumeBalancedGroup(line, k, '{', '}');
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

function consumeScriptSuffix(line: string, start: number, allowAnyLetterSub: boolean): number {
  let cur = start;
  while (cur < line.length && (line[cur] === '^' || line[cur] === '_')) {
    const op = line[cur];
    const next = cur + 1;
    if (next >= line.length) break;
    if (line[next] === '{') {
      const endBrace = consumeBalancedGroup(line, next, '{', '}');
      if (endBrace > next) {
        cur = endBrace;
        continue;
      }
      break;
    }
    if (line[next] === '\\') {
      const endCmd = consumeLatexCommand(line, next);
      if (endCmd > next) {
        cur = endCmd;
        continue;
      }
      break;
    }
    if (op === '^') {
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

  if (ch === '\\') {
    const endCmd = consumeLatexCommand(line, pos);
    if (endCmd > pos) return { end: endCmd, isLatex: true };
    if (line[pos + 1] !== undefined && ',;:!% '.includes(line[pos + 1]!)) {
      return { end: pos + 2, isLatex: true };
    }
    return null;
  }

  const prevCh = pos > 0 ? (line[pos - 1] ?? '') : '';

  if (/\d/.test(ch) && !/[A-Za-z0-9_\\]/.test(prevCh)) {
    const numMatch = /^\d+(?:\.\d+)?/.exec(line.slice(pos));
    if (numMatch) {
      const afterNum = pos + numMatch[0].length;
      if (line[afterNum] === '^') {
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
      if (line[afterWord] === '^') {
        const afterSup = consumeScriptSuffix(line, afterWord, false);
        if (afterSup > afterWord) return { end: afterSup, isLatex: true };
      }
      if (word.length === 1 && line[afterWord] === '_') {
        const afterSub = consumeScriptSuffix(line, afterWord, false);
        if (afterSub > afterWord) return { end: afterSub, isLatex: true };
      }
      if (word.length === 1 && line[afterWord] !== '_' && !/\d/.test(line[afterWord] ?? '')) {
        return { end: afterWord, isLatex: false };
      }
      return null;
    }
  }

  if ('+-*/=<>()[]'.includes(ch)) {
    const afterOp = pos + 1;
    if ((ch === ')' || ch === ']') && line[afterOp] === '^') {
      const afterSup = consumeScriptSuffix(line, afterOp, false);
      if (afterSup > afterOp) return { end: afterSup, isLatex: true };
    }
    return { end: afterOp, isLatex: false };
  }

  return null;
}

function wrapBareLatexInLine(line: string): string {
  if (!line.includes('\\') && !line.includes('^') && !line.includes('_')) return line;
  let out = '';
  let i = 0;
  while (i < line.length) {
    const first = consumeMathAtom(line, i);
    if (!first) {
      out += line[i] ?? '';
      i += 1;
      continue;
    }
    const runStart = i;
    let runEnd = first.end;
    let hasLatex = first.isLatex;
    while (runEnd < line.length) {
      let k = runEnd;
      while (k < line.length && (line[k] === ' ' || line[k] === '\t')) k += 1;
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
  if (!segment.includes('\\') && !segment.includes('^') && !segment.includes('_')) return segment;
  return segment.split('\n').map(wrapBareLatexInLine).join('\n');
}

/**
 * Idempotent display-side bare-LaTeX wrapper for student & reference answers:
 * Wraps bare LaTeX expressions (`\frac{1}{2}`, `\sqrt[3]{2}`, `x^{\frac{1}{2}}`, `x^2 + y_1`)
 * in `$...$` for `<RichMarkdown />` without corrupting existing `$...$` / `$$...$$`,
 * inline/fenced backticks, ordinary prose, or currency amounts like `$19.99` to `$49.99`.
 */
export function mathifyAnswerText(text: string): string {
  if (!text || !text.trim()) return text;
  const tokens = tokenizeProtectedMathAndCode(text);
  return tokens
    .map((tok) => (tok.protected ? tok.value : wrapMixedBareLatexSegment(tok.value)))
    .join('');
}

export function parseBraceJsonRecord(str: string): Record<string, unknown> | null {
  const trimmed = str.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isScalarStringArray(
  val: unknown,
): val is readonly (string | number | boolean | null | undefined)[] {
  return (
    Array.isArray(val) &&
    val.every(
      (item) =>
        item === null ||
        item === undefined ||
        typeof item === 'string' ||
        typeof item === 'number' ||
        typeof item === 'boolean',
    )
  );
}

/**
 * Extracts structured per-blank string values from a student fill answer without
 * splitting on `，` or `；` (preserving Chinese commas/semicolons inside single blanks).
 */
export function extractStructuredFillBlanks(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return null;
  if (isScalarStringArray(raw)) {
    return raw.map((item) => String(item ?? ''));
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (isScalarStringArray(obj['values'])) {
      return obj['values'].map((item) => String(item ?? ''));
    }
    if (isScalarStringArray(obj['blanks'])) {
      return obj['blanks'].map((item) => String(item ?? ''));
    }
    return null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isScalarStringArray(parsed)) return parsed.map((item) => String(item ?? ''));
      } catch {
        return null;
      }
    }
    const obj = parseBraceJsonRecord(trimmed);
    return obj ? extractStructuredFillBlanks(obj) : null;
  }
  return null;
}

export function parseFillDraftValues(rawScalar: string, blankCount: number): string[] {
  const trimmed = rawScalar.trim();
  if (!trimmed) return Array.from({ length: blankCount }, () => '');
  const structured = extractStructuredFillBlanks(trimmed);
  if (structured) {
    return Array.from(
      { length: Math.max(blankCount, structured.length) },
      (_, idx) => structured[idx] ?? '',
    );
  }
  if (trimmed.startsWith('{')) {
    const parsed = studentAnswerFromScalar('fill', trimmed);
    if (parsed) {
      return Array.from(
        { length: Math.max(blankCount, parsed.values.length) },
        (_, idx) => parsed.values[idx] ?? '',
      );
    }
  }
  if (blankCount <= 1) return [rawScalar];
  return [rawScalar, ...Array.from({ length: blankCount - 1 }, () => '')];
}

export function serializeFillDraftValues(values: readonly string[]): string {
  if (values.every((v) => v === '')) return '';
  return JSON.stringify({ kind: 'fill', values: [...values] });
}

export function parseQuestionAnswersCandidate(candidate: unknown) {
  let obj: unknown = candidate;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const parsed = questionAnswersSchema.safeParse(obj);
  return parsed.success ? parsed.data : null;
}

/**
 * Builds per-blank aligned student vs reference items (`第 1 空`、`第 2 空`…)
 * whenever either student or reference fill payload has multiple blanks (`> 1`).
 */
export function buildStructuredFillComparison(
  studentRaw: unknown,
  referenceRaw: unknown,
): StructuredFillBlankComparisonItem[] | null {
  const studentBlanks = extractStructuredFillBlanks(studentRaw);
  const parsedRef = parseQuestionAnswersCandidate(referenceRaw);
  const refBlanks = parsedRef?.kind === 'fill' ? parsedRef.blanks : null;

  if (!studentBlanks && !refBlanks) return null;
  const fallbackSingleStudent =
    !studentBlanks && typeof studentRaw === 'string' && studentRaw.trim().length > 0 && refBlanks
      ? [studentRaw]
      : null;
  const effectiveStudent = studentBlanks ?? fallbackSingleStudent ?? [];
  const totalBlanks = Math.max(effectiveStudent.length, refBlanks?.length ?? 0);
  if (totalBlanks <= 1) return null;

  return Array.from({ length: totalBlanks }, (_, idx) => {
    const rawVal = effectiveStudent[idx] ?? '';
    const trimmed = rawVal.trim();
    const accepted = refBlanks?.[idx];
    return {
      blankNo: idx + 1,
      label: `第 ${idx + 1} 空`,
      rawStudentValue: rawVal,
      studentMarkdown: trimmed.length > 0 ? mathifyAnswerText(trimmed) : '未作答',
      referenceMarkdown:
        accepted && accepted.length > 0
          ? accepted.map((ans) => mathifyAnswerText(ans)).join(' 或 ')
          : null,
    };
  });
}
