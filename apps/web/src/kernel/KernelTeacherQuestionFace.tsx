/**
 * Read-only original-question face subcomponents for `KernelTeacherQuestionCard`.
 * Reuses single-source helpers from `@tutor/contract`, `@tutor/md-dsl`, `choice-comparison`,
 * `OrderingSlotInput`, and `slot-input-renderers` to keep 1:1 `data-question-ink-anchor` parity
 * across all 10 question types without parallel parsing or duplicated visual primitives.
 */
import type { DeliveryPayload } from '@learning-kernel/core';
import { optionIndexToLetter, type PublicItemDto } from '@ownclass/web-sdk';
import {
  type QuestionType,
  questionTypeSchema,
  type StudentAnswer,
  studentAnswerFromScalar,
  type TeacherAttemptDetailData,
} from '@tutor/contract';
import { countStemBlankMarkers, mathifyAiReferenceAnswer } from '@tutor/md-dsl';
import { Check, X } from 'lucide-react';
import type { DirectiveFillState } from '@/features/markdown/directives/session-context';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import {
  TeacherComparisonVerdictTag,
  teacherComparisonSurfaceClass,
} from '@/features/question-display/views/choice-comparison';
import { parseFillDraftValues } from './kernel-attempt-formatters.js';
import { KernelFinalAnswerInput } from './KernelFinalAnswerInput.js';
import type { MatchingInput } from './MatchingSlotInput.js';
import {
  buildOrderingSlotModel,
  type OrderingInputData,
} from './OrderingSlotInput.js';
import { questionInkAnchor } from './question-ink-anchors.js';
import { resolveScalarSlotInputProps } from './slot-input-renderers.js';

type QuestionMetaRow = TeacherAttemptDetailData['questions'][number];

const JUDGE_TYPES = new Set(['judge', 'true-false']);

const QUESTION_TYPE_ALIASES: Readonly<Record<string, QuestionType>> = {
  'single-choice': 'choice',
  'multi-choice': 'multi',
  'multiple-choice': 'multi',
  'true-false': 'judge',
  'short-answer': 'response',
  short_answer: 'response',
  essay: 'response',
  open: 'response',
};

export function normalizeTeacherQuestionType(rawType: string): QuestionType | null {
  const candidate = QUESTION_TYPE_ALIASES[rawType] ?? rawType;
  const parsed = questionTypeSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function isTeacherJudgeQuestion(type: string): boolean {
  return JUDGE_TYPES.has(type);
}

export interface ResolvedTeacherSlotAnswer {
  readonly status: 'unsubmitted' | 'explicit_blank' | 'answered';
  readonly structured: StudentAnswer | null;
  readonly rawScalar: string;
}

/**
 * Single source of truth for a slot's effective student answer on the teacher card:
 * strictly derives from the latest `DeliveryFact` via `@tutor/contract`'s `studentAnswerFromScalar`
 * (covering all 10 `QuestionType`s), never leaking stale pre-amendment `questionMetaRow.answer`.
 */
export function resolveTeacherSlotAnswer(input: {
  readonly hasDelivery: boolean;
  readonly rawPayload: DeliveryPayload | undefined;
  readonly effectiveType: string;
}): ResolvedTeacherSlotAnswer {
  if (!input.hasDelivery) {
    return { status: 'unsubmitted', structured: null, rawScalar: '' };
  }
  const payload =
    input.rawPayload?.kind === 'reuse_delivery'
      ? input.rawPayload.frozenPayload
      : input.rawPayload;
  if (payload?.kind === 'explicit_blank') {
    return { status: 'explicit_blank', structured: null, rawScalar: '' };
  }
  if (payload?.kind === 'scalar') {
    const rawScalar =
      typeof payload.value === 'string'
        ? payload.value
        : Array.isArray(payload.value)
          ? payload.value.join(',')
          : String(payload.value ?? '');
    const canonicalType = normalizeTeacherQuestionType(input.effectiveType);
    const scalarForParse =
      canonicalType === 'multi' &&
      typeof payload.value === 'string' &&
      !payload.value.trim().startsWith('{')
        ? payload.value.replace(/[，、]/g, ',')
        : payload.value;
    const structured = canonicalType
      ? studentAnswerFromScalar(canonicalType, scalarForParse)
      : null;
    return {
      status: 'answered',
      structured,
      rawScalar,
    };
  }
  return {
    status: 'answered',
    structured: null,
    rawScalar: '',
  };
}

export function resolveTeacherInlineFillState(
  effectiveType: string,
  stemMd: string,
  resolvedAnswer: ResolvedTeacherSlotAnswer,
): { readonly inlineBlankCount: number; readonly fillState: DirectiveFillState | undefined } {
  const inlineBlankCount = effectiveType === 'fill' ? countStemBlankMarkers(stemMd) : 0;
  if (inlineBlankCount <= 0) {
    return { inlineBlankCount: 0, fillState: undefined };
  }

  let values: readonly string[] = [];
  if (resolvedAnswer.status === 'answered') {
    if (resolvedAnswer.structured?.kind === 'fill') {
      values = resolvedAnswer.structured.values;
    } else if (resolvedAnswer.rawScalar.trim().length > 0) {
      values = parseFillDraftValues(resolvedAnswer.rawScalar, inlineBlankCount);
    }
  }
  return {
    inlineBlankCount,
    fillState: {
      values: Array.from({ length: inlineBlankCount }, (_, idx) => values[idx] ?? ''),
      disabled: true,
      onChange: () => {},
    },
  };
}

function toJudgeBoolean(value: boolean | string | null | undefined): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase();
    if (norm === 'true' || norm === '对' || norm === '正确') return true;
    if (norm === 'false' || norm === '错' || norm === '错误') return false;
  }
  return null;
}

export function TeacherJudgeComparisonFace({
  anchorSourceItem,
  resolvedAnswer,
  referenceAnswers,
}: {
  readonly anchorSourceItem: PublicItemDto | undefined;
  readonly resolvedAnswer: ResolvedTeacherSlotAnswer;
  readonly referenceAnswers: QuestionMetaRow['answers'] | undefined;
}) {
  const picked =
    resolvedAnswer.status === 'answered'
      ? toJudgeBoolean(
          resolvedAnswer.structured?.kind === 'judge'
            ? resolvedAnswer.structured.value
            : resolvedAnswer.rawScalar,
        )
      : null;
  const correct =
    referenceAnswers?.kind === 'judge' ? toJudgeBoolean(referenceAnswers.value) : null;
  const hasCorrectRef = correct !== null;

  const entries = [
    { value: true, token: 'true', label: '对', Icon: Check },
    { value: false, token: 'false', label: '错', Icon: X },
  ] as const;

  return (
    <div className="flex gap-3" role="group" aria-label="判断选项对照">
      {entries.map(({ value, token, label, Icon }) => {
        const state = {
          isPicked: picked === value,
          isCorrect: correct === value,
          hasCorrectRef,
        };
        return (
          <div
            key={token}
            data-question-ink-anchor={
              anchorSourceItem ? questionInkAnchor(anchorSourceItem, 'option', token) : undefined
            }
            className={`flex min-h-12 flex-1 items-center justify-between gap-2 rounded-lg border px-3.5 py-2 text-sm font-medium ${teacherComparisonSurfaceClass(
              state,
              'border-border bg-card',
            )}`}
          >
            <span className="flex items-center gap-2 text-base">
              <Icon
                aria-hidden
                className={`size-4 shrink-0 ${state.isPicked || state.isCorrect ? '' : 'opacity-45'}`}
              />
              <span>{label}</span>
            </span>
            <TeacherComparisonVerdictTag state={state} />
          </div>
        );
      })}
    </div>
  );
}

export function TeacherMatchingComparisonFace({
  matching,
  anchorSourceItem,
  resolvedAnswer,
  referenceAnswers,
}: {
  readonly matching: MatchingInput;
  readonly anchorSourceItem: PublicItemDto | undefined;
  readonly resolvedAnswer: ResolvedTeacherSlotAnswer;
  readonly referenceAnswers: QuestionMetaRow['answers'] | undefined;
}) {
  const studentPairs =
    resolvedAnswer.status === 'answered' && resolvedAnswer.structured?.kind === 'matching'
      ? resolvedAnswer.structured.pairs
      : {};
  const correctPairs =
    referenceAnswers?.kind === 'matching' ? referenceAnswers.pairs : null;
  const hasCorrectRef = correctPairs !== null;

  const optionById = new Map(
    matching.pool.options.map((opt, idx) => [
      opt.id,
      { ...opt, letter: optionIndexToLetter(idx) },
    ]),
  );

  const studentSlotsByOption = new Map<string, number[]>();
  for (const s of matching.slots) {
    const chosenId = studentPairs[s.id];
    if (chosenId && optionById.has(chosenId)) {
      const list = studentSlotsByOption.get(chosenId) ?? [];
      list.push(s.ordinal);
      studentSlotsByOption.set(chosenId, list);
    }
  }

  return (
    <div className="space-y-3" data-slot="teacher-matching-face">
      <div
        role="region"
        aria-label="配对候选项池"
        className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/55 p-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="font-semibold text-foreground">配对候选项池</span>
          <span>共 {matching.pool.options.length} 个候选项</span>
        </div>
        <ol className="space-y-2">
          {matching.pool.options.map((opt, idx) => {
            const letter = optionIndexToLetter(idx);
            const studentOrdinals = studentSlotsByOption.get(opt.id) ?? [];
            const isPicked = studentOrdinals.length > 0;
            return (
              <li
                key={opt.id}
                data-option-id={opt.id}
                data-question-ink-anchor={
                  anchorSourceItem
                    ? questionInkAnchor(anchorSourceItem, 'option', opt.id)
                    : undefined
                }
                className={`flex items-start gap-3 rounded-lg border px-3 py-2 text-sm leading-relaxed ${
                  isPicked
                    ? 'border-primary/40 bg-[var(--surface-selected)]/60'
                    : 'border-[var(--border-hairline)] bg-card'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md text-xs font-semibold ${
                    isPicked
                      ? 'bg-primary text-primary-foreground'
                      : 'border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground'
                  }`}
                >
                  {letter}
                </span>
                <div className="min-w-0 flex-1 text-foreground">
                  <RichMarkdown source={opt.text} className="[&_p]:my-0" />
                </div>
                {isPicked ? (
                  <span className="shrink-0 rounded-md border border-primary/30 bg-card px-2 py-0.5 text-[11px] font-medium text-primary tabular-nums">
                    学生填入：第 {studentOrdinals.join('、')} 空
                  </span>
                ) : null}
              </li>
            );
          })}
        </ol>
      </div>

      <div className="space-y-2" role="region" aria-label="逐空配对题面">
        {matching.slots.map((mSlot) => {
          const chosenId = studentPairs[mSlot.id];
          const chosenOpt = chosenId ? optionById.get(chosenId) : undefined;
          const refId = correctPairs ? correctPairs[mSlot.id] : undefined;
          const refOpt = refId ? optionById.get(refId) : undefined;
          const isPicked = Boolean(chosenOpt);
          const isCorrect = Boolean(hasCorrectRef && chosenId && refId && chosenId === refId);
          const state = { isCorrect, isPicked, hasCorrectRef };

          return (
            <div
              key={mSlot.id}
              data-slot-id={mSlot.id}
              data-question-ink-anchor={
                anchorSourceItem
                  ? questionInkAnchor(anchorSourceItem, 'slot', mSlot.id)
                  : undefined
              }
              className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-sm ${teacherComparisonSurfaceClass(
                state,
                'border-border bg-card',
              )}`}
            >
              <div className="flex min-w-0 flex-1 items-start gap-2">
                {chosenOpt ? (
                  <>
                    <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded bg-[var(--surface-subtle)] text-xs font-semibold text-foreground">
                      {chosenOpt.letter}
                    </span>
                    <RichMarkdown
                      source={`第 ${mSlot.ordinal} 空 = ${chosenOpt.text}`}
                      className="min-w-0 flex-1 text-foreground [&_p]:my-0"
                    />
                  </>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    第 {mSlot.ordinal} 空 · 未选择配对项
                  </span>
                )}
              </div>
              <TeacherComparisonVerdictTag
                state={state}
                labels={{
                  correctAndPicked: '配对正确',
                  wrongPick: refOpt ? `标准：选项 ${refOpt.letter}` : '配对有误',
                  neutralPick: '学生已配对',
                }}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function TeacherOrderingComparisonFace({
  ordering,
  anchorSourceItem,
  resolvedAnswer,
  referenceAnswers,
}: {
  readonly ordering: OrderingInputData;
  readonly anchorSourceItem: PublicItemDto | undefined;
  readonly resolvedAnswer: ResolvedTeacherSlotAnswer;
  readonly referenceAnswers: QuestionMetaRow['answers'] | undefined;
}) {
  const orderingScalar =
    resolvedAnswer.status === 'answered'
      ? resolvedAnswer.rawScalar ||
        (resolvedAnswer.structured?.kind === 'ordering'
          ? JSON.stringify(resolvedAnswer.structured)
          : '')
      : '';
  const model = buildOrderingSlotModel(ordering, orderingScalar);
  if (!model || model.invalidFixedPosition) return null;

  const { movable, fixed, positions, byId, parsedAssignment } = model;
  const placedMovableIds = new Set(parsedAssignment.values());
  const unplacedCandidates = movable.filter((c) => !placedMovableIds.has(c.id));
  const primaryRefOrder =
    referenceAnswers?.kind === 'ordering' ? referenceAnswers.sequence : null;
  const hasCorrectRef = Boolean(primaryRefOrder && primaryRefOrder.length > 0);

  const optionAnchor = (id: string) =>
    anchorSourceItem ? questionInkAnchor(anchorSourceItem, 'option', id) : undefined;
  const slotAnchor = (position: number) =>
    anchorSourceItem ? questionInkAnchor(anchorSourceItem, 'slot', String(position)) : undefined;

  return (
    <div className="space-y-3" data-slot="teacher-ordering-face">
      <section aria-label="目标排序序列" className="space-y-2">
        <ol className="list-decimal space-y-2 pl-6">
          {positions.map((position) => {
            const fixedItem = fixed.get(position);
            const refIdAtPos = primaryRefOrder?.[position - 1];
            if (fixedItem) {
              return (
                <li
                  key={fixedItem.id}
                  data-item-id={fixedItem.id}
                  data-question-ink-anchor={optionAnchor(fixedItem.id)}
                  data-question-ink-fallback-anchor={slotAnchor(position)}
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/60 px-3 py-2 text-sm"
                >
                  <span className="text-xs font-semibold text-muted-foreground">
                    第 {position} 位 · 固定项
                  </span>
                  <RichMarkdown source={fixedItem.text} className="mt-1 [&_p]:my-0" />
                </li>
              );
            }

            const chosenId = parsedAssignment.get(position);
            const candidate = chosenId ? byId.get(chosenId) : undefined;
            if (!candidate) {
              return (
                <li
                  key={`empty-${position}`}
                  data-question-ink-anchor={slotAnchor(position)}
                  className="rounded-lg border border-dashed border-[var(--border-control)] bg-card px-3 py-2 text-xs text-muted-foreground"
                >
                  第 {position} 位 · 未填入
                </li>
              );
            }

            const isCorrectPos = Boolean(hasCorrectRef && refIdAtPos === candidate.id);
            const state = { isCorrect: isCorrectPos, isPicked: true, hasCorrectRef };
            return (
              <li
                key={candidate.id}
                data-item-id={candidate.id}
                data-question-ink-anchor={optionAnchor(candidate.id)}
                data-question-ink-fallback-anchor={slotAnchor(position)}
                className={`rounded-lg border px-3 py-2 text-sm ${teacherComparisonSurfaceClass(
                  state,
                  'border-border bg-card',
                )}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    第 {position} 位 · 学生排入
                  </span>
                  <TeacherComparisonVerdictTag
                    state={state}
                    labels={{
                      correctAndPicked: '位置正确',
                      wrongPick: refIdAtPos ? '位置有误' : '超出序列',
                      neutralPick: '学生已排入',
                    }}
                  />
                </div>
                <RichMarkdown source={candidate.text} className="mt-1 [&_p]:my-0" />
              </li>
            );
          })}
        </ol>
      </section>

      {unplacedCandidates.length > 0 ? (
        <section
          aria-label="未选排序候选项"
          className="space-y-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-3"
        >
          <p className="text-xs font-semibold text-muted-foreground">
            未选候选项（{unplacedCandidates.length} 项）
          </p>
          <ul className="space-y-1.5">
            {unplacedCandidates.map((cand) => (
              <li
                key={cand.id}
                data-item-id={cand.id}
                data-question-ink-anchor={optionAnchor(cand.id)}
                className="rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2 text-sm text-muted-foreground"
              >
                <RichMarkdown source={cand.text} className="[&_p]:my-0" />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

export function TeacherScalarSlotFace({
  nodeId,
  slotId,
  effectiveType,
  anchorSourceItem,
  wordMin,
  wordMax,
  resolvedAnswer,
}: {
  readonly nodeId: string;
  readonly slotId: string;
  readonly effectiveType: string;
  readonly anchorSourceItem: PublicItemDto;
  readonly wordMin?: number | undefined;
  readonly wordMax?: number | undefined;
  readonly resolvedAnswer: ResolvedTeacherSlotAnswer;
}) {
  const rawValue =
    resolvedAnswer.status === 'answered'
      ? resolvedAnswer.rawScalar ||
        (resolvedAnswer.structured?.kind === 'final'
          ? resolvedAnswer.structured.finalAnswer
          : resolvedAnswer.structured?.kind === 'response'
            ? resolvedAnswer.structured.body
            : resolvedAnswer.structured?.kind === 'fill'
              ? (resolvedAnswer.structured.values[0] ?? '')
              : '')
      : '';
  const spec = resolveScalarSlotInputProps({
    idPrefix: 'grade-slot-face',
    nodeId,
    slotId,
    questionType: effectiveType,
    rawValue,
    item: anchorSourceItem,
    wordMin,
    wordMax,
    unwrapHandwrittenLegacy: true,
  });
  const showMathPreview =
    !spec.multiline && spec.displayValue.trim().length > 0 && /[\\$^_]/.test(spec.displayValue);

  return (
    <div className="space-y-1.5">
      <KernelFinalAnswerInput
        id={spec.id}
        label={spec.label}
        value={spec.displayValue}
        disabled
        onChange={() => {}}
        hintId={spec.hintId}
        hintText={spec.hintText}
        multiline={spec.multiline}
        rows={4}
        allowMathKeyboard={false}
        placeholder={spec.placeholder}
        inkAnchor={spec.inkAnchor}
      />
      {showMathPreview ? (
        <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 px-3 py-1.5 text-sm text-foreground">
          <RichMarkdown
            source={mathifyAiReferenceAnswer(spec.displayValue)}
            className="min-w-0 [&_p]:my-0"
          />
        </div>
      ) : null}
    </div>
  );
}
