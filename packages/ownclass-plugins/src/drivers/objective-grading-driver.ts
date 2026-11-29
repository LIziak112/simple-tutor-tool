/**
 * OwnClass Objective Grading Driver (Kernel v2.7 EvaluatorDriver SPI)
 *
 * Production integration backed directly by `@tutor/grading` (`grade`,
 * `assertValidatorCoverage`) and `@tutor/contract` (`Question`, `StudentAnswer`,
 * `studentAnswerSchema`). Honors every OwnClass grading rule, including:
 * - Exact auto-graded types: `judge` / `choice` / `multi` / `solve` / `apply` / `find-error`
 * - Rubric/manual-only types (`fill` / `matching` / `ordering` / `response`) -> returns null (pending manual/self review)
 */
import type {
  CandidateVerdictDraft,
  ContentItem,
  EvalJobPayload,
  EvaluatorDriver,
  NodeSpec,
  Result,
  SlotId,
  SlotSpec,
} from '@learning-kernel/core';
import {
  type Question,
  type StudentAnswer,
  studentAnswerSchema,
} from '@tutor/contract';
import { assertValidatorCoverage, grade } from '@tutor/grading';

function coerceStudentAnswer(question: Question, rawValue: unknown): StudentAnswer | undefined {
  if (rawValue === undefined || rawValue === null) return undefined;

  // 1. If already a structured JSON StudentAnswer (or JSON-encoded string), validate directly
  if (typeof rawValue === 'string' && rawValue.trim().startsWith('{')) {
    try {
      const parsed = studentAnswerSchema.safeParse(JSON.parse(rawValue));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through to scalar coercion
    }
  } else if (typeof rawValue === 'object' && !Array.isArray(rawValue)) {
    const parsed = studentAnswerSchema.safeParse(rawValue);
    if (parsed.success) return parsed.data;
  }

  // 2. Coerce simple scalar / string[] payloads into canonical @tutor/contract StudentAnswer shapes
  switch (question.type) {
    case 'judge':
      return { kind: 'judge', value: String(rawValue) };
    case 'choice': {
      const trimmed = String(rawValue).trim();
      if (trimmed.length === 0) return undefined;
      if (/^-?\d+$/.test(trimmed)) return { kind: 'choice', index: Number(trimmed) };
      const upper = trimmed.toUpperCase();
      if (/^[A-Z]$/.test(upper)) return { kind: 'choice', index: upper.charCodeAt(0) - 65 };
      return undefined;
    }
    case 'multi': {
      const rawArr = Array.isArray(rawValue)
        ? rawValue
        : String(rawValue)
            .split(',')
            .map((v) => v.trim())
            .filter((v) => v.length > 0);
      const indexes = rawArr
        .map((v) => {
          const s = String(v).trim().toUpperCase();
          if (s.length === 0) return Number.NaN;
          if (/^[A-Z]$/.test(s)) return s.charCodeAt(0) - 65;
          return /^-?\d+$/.test(s) ? Number(s) : Number.NaN;
        })
        .filter((n) => Number.isInteger(n));
      return { kind: 'multi', indexes };
    }
    case 'fill': {
      const blanks = Array.isArray(rawValue) ? rawValue.map(String) : [String(rawValue)];
      return { kind: 'fill', values: blanks };
    }
    case 'solve':
    case 'apply':
    case 'find-error':
      return { kind: 'final', finalAnswer: String(rawValue) };
    default:
      return undefined;
  }
}

export class OwnClassObjectiveGradingDriver implements EvaluatorDriver {
  public readonly driverId = 'ownclass.objective-grading';
  public readonly version = '1.0.0';
  public readonly producesLane = 'auto';

  constructor() {
    // Fail-fast startup check from @tutor/grading ensuring every exact question type has a validator
    assertValidatorCoverage();
  }

  validateBinding(
    _target: SlotSpec | NodeSpec,
    _itemsBySlot: Readonly<Record<SlotId, ContentItem>>,
    _materialItems: readonly ContentItem[]
  ): Result<void> {
    return { ok: true, value: undefined };
  }

  async evaluate(job: EvalJobPayload): Promise<Result<readonly CandidateVerdictDraft[]>> {
    const drafts: CandidateVerdictDraft[] = [];

    for (const [slotId, chain] of Object.entries(job.deliveryChainBySlot)) {
      const latest = chain.at(-1);
      if (!latest) continue;
      const entry = latest.entries.find((e) => e.slotId === slotId);
      if (!entry) continue;

      const restricted = job.restrictedAssetsBySlot[slotId as SlotId] ?? {};
      const question = restricted['question'] as Question | undefined;
      if (!question) continue;

      const payload = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
      const studentAnswer =
        payload && payload.kind === 'scalar' ? coerceStudentAnswer(question, payload.value) : undefined;

      // Delegate 100% of grading logic to the real @tutor/grading engine
      const verdict = grade(question, studentAnswer);
      if (verdict === null) {
        // Rubric / manual-only (e.g. `fill` or ungraded subjective) -> emit no auto verdict
        continue;
      }

      drafts.push({
        slotId: slotId as SlotId,
        unitId: `auto_${slotId}`,
        outcome: verdict ? 'correct' : 'incorrect',
        score: verdict ? 1 : 0,
        diagnosticTags: verdict ? [] : [`wrong_${question.type}`],
      });
    }

    return { ok: true, value: drafts };
  }
}
