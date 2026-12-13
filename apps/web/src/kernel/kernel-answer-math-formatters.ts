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

const BARE_LATEX_CMD_RE = /\\[a-zA-Z]+/;
const BARE_SUPER_RE = /(?<![A-Za-z0-9_\\])[A-Za-z\d)\]}]+\^(?:\{[^{}\n]+\}|[+-]?[A-Za-z\d]+)/;
const BARE_SUB_RE = /(?<![A-Za-z0-9_\\])[A-Za-z]_(?:\{[^{}\n]+\}|\d+|[ijknmxyab](?![A-Za-z0-9_]))/;
const CURRENCY_PREFIX_RE = /^\$\d[\d,]*(?:\.\d+)?/;
const INLINE_CODE_PREFIX_RE = /^`+[^`\n]*?`+/;
const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]/;
const MIXED_MATH_CANDIDATE_RE =
  /(?:\\[a-zA-Z]+(?:\s*\{(?:[^{}\n]|\{[^{}\n]*\})*\})*|(?<![A-Za-z0-9_\\])[A-Za-z\d)\]}]+\^(?:\{[^{}\n]+\}|[+-]?[A-Za-z\d]+)|(?<![A-Za-z0-9_\\])[A-Za-z]_(?:\{[^{}\n]+\}|\d+|[ijknmxyab](?![A-Za-z0-9_]))|\d+(?:\.\d+)?|(?<![A-Za-z0-9_\\])[A-Za-z](?![A-Za-z0-9_])|[+\-*/=<>()[\]])(?:[ \t]*(?:\\[a-zA-Z]+(?:\s*\{(?:[^{}\n]|\{[^{}\n]*\})*\})*|(?<![A-Za-z0-9_\\])[A-Za-z\d)\]}]+\^(?:\{[^{}\n]+\}|[+-]?[A-Za-z\d]+)|(?<![A-Za-z0-9_\\])[A-Za-z]_(?:\{[^{}\n]+\}|\d+|[ijknmxyab](?![A-Za-z0-9_]))|\d+(?:\.\d+)?|(?<![A-Za-z0-9_\\])[A-Za-z](?![A-Za-z0-9_])|[+\-*/=<>()[\]]))*/g;

function hasBareLatexMarker(segment: string): boolean {
  return BARE_LATEX_CMD_RE.test(segment) || BARE_SUPER_RE.test(segment) || BARE_SUB_RE.test(segment);
}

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
      const currMatch = CURRENCY_PREFIX_RE.exec(text.slice(i));
      if (currMatch) {
        const afterNum = i + currMatch[0].length;
        if (text[afterNum] !== '$') {
          const nextDollar = findUnescapedSameLineDollar(text, afterNum);
          const between = nextDollar >= 0 ? text.slice(afterNum, nextDollar) : '';
          const afterNextDollar = nextDollar >= 0 ? text[nextDollar + 1] : undefined;
          const looksLikeSecondCurrencyOrProse =
            nextDollar < 0 ||
            (afterNextDollar !== undefined && /\d/.test(afterNextDollar)) ||
            CJK_OR_FULLWIDTH_RE.test(between) ||
            /\b[a-zA-Z]{2,}\b/.test(between.replace(/\\[a-zA-Z]+/g, ''));
          if (looksLikeSecondCurrencyOrProse) {
            pushPlain(i);
            tokens.push({ protected: true, value: currMatch[0] });
            i = afterNum;
            plainStart = i;
            continue;
          }
        }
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

function isStandalonePureMathSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed || trimmed.includes('\n')) return false;
  if (CJK_OR_FULLWIDTH_RE.test(trimmed)) return false;
  const withoutCommands = trimmed.replace(/\\[a-zA-Z]+/g, ' ');
  return !/(?<![A-Za-z\\])[A-Za-z]{2,}(?![A-Za-z])/.test(withoutCommands);
}

function wrapMixedBareLatexSegment(segment: string): string {
  if (!hasBareLatexMarker(segment)) return segment;
  MIXED_MATH_CANDIDATE_RE.lastIndex = 0;
  return segment.replace(MIXED_MATH_CANDIDATE_RE, (candidate) => {
    if (!hasBareLatexMarker(candidate)) return candidate;
    const lead = /^\s*/.exec(candidate)?.[0] ?? '';
    const trail = /\s*$/.exec(candidate)?.[0] ?? '';
    const core = candidate.slice(lead.length, candidate.length - trail.length);
    return core ? `${lead}$${core}$${trail}` : candidate;
  });
}

/**
 * Idempotent display-side bare-LaTeX wrapper for student & reference answers:
 * Wraps bare LaTeX expressions (`\frac{1}{2}`, `\sqrt{3}`, `x^2 + y_1`, `\alpha`, `\le`)
 * in `$...$` for `<RichMarkdown />` without corrupting existing `$...$` / `$$...$$`,
 * inline/fenced backticks, ordinary prose, or currency amounts like `$19.99` to `$49.99`.
 */
export function mathifyAnswerText(text: string): string {
  if (!text || !text.trim()) return text;
  const tokens = tokenizeProtectedMathAndCode(text);
  if (tokens.length === 1 && tokens[0] && !tokens[0].protected) {
    const raw = tokens[0].value;
    if (!hasBareLatexMarker(raw)) return raw;
    if (isStandalonePureMathSegment(raw)) {
      const lead = /^\s*/.exec(raw)?.[0] ?? '';
      const trail = /\s*$/.exec(raw)?.[0] ?? '';
      const core = raw.slice(lead.length, raw.length - trail.length);
      return `${lead}$${core}$${trail}`;
    }
  }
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
