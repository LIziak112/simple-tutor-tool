/**
 * Lossless structured multi-blank fill extraction & alignment helpers,
 * delegating bare-LaTeX math delimiter wrapping to `@tutor/md-dsl`.
 */
import { questionAnswersSchema, studentAnswerFromScalar } from '@tutor/contract';
import {
  isStandaloneCurrencyDollarAt,
  mathifyAnswerText,
} from '@tutor/md-dsl';

export { isStandaloneCurrencyDollarAt, mathifyAnswerText };

export interface StructuredFillBlankComparisonItem {
  readonly blankNo: number;
  readonly label: string;
  readonly rawStudentValue: string;
  readonly studentMarkdown: string;
  readonly referenceMarkdown: string | null;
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
