/**
 * Read-only original-question face subcomponents for `KernelTeacherQuestionCard`.
 * Ensures 100% 1:1 `data-question-ink-anchor` parity across all 10 question types
 * (`judge`, `choice`, `multi`, `fill`, `solve`, `apply`, `find-error`, `matching`, `ordering`, `response`)
 * so every annotation stroke drawn by the student renders in-place on the original question face.
 */
import { optionIndexToLetter, type PublicItemDto } from '@ownclass/web-sdk';
import {
  studentAnswerFromScalar,
  type TeacherAttemptDetailData,
} from '@tutor/contract';
import { processor, scanBlankMarkers } from '@tutor/md-dsl';
import { Check, X } from 'lucide-react';
import type { DirectiveFillState } from '@/features/markdown/directives/session-context';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import {
  extractStructuredFillBlanks,
  parseFillDraftValues,
  unwrapLegacyAnswerValue,
} from './kernel-attempt-formatters.js';
import { KernelFinalAnswerInput } from './KernelFinalAnswerInput.js';
import type { MatchingInput } from './MatchingSlotInput.js';
import {
  parseOrderingSlotAssignment,
  type readOrderingInput,
} from './OrderingSlotInput.js';
import { questionInkAnchor } from './question-ink-anchors.js';
import { formatResponseWordCountHint } from './slot-input-renderers.js';

type QuestionMetaRow = TeacherAttemptDetailData['questions'][number];
type OrderingInput = NonNullable<ReturnType<typeof readOrderingInput>>;

const FINAL_ANSWER_HANDWRITTEN_TYPES = new Set([
  'solve',
  'apply',
  'find-error',
]);

const JUDGE_TYPES = new Set(['judge', 'true-false']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isTeacherJudgeQuestion(type: string): boolean {
  return JUDGE_TYPES.has(type);
}

export function countTeacherStemInlineBlanks(stemMd: string): number {
  if (!stemMd.includes('[') && !stemMd.includes('&')) return 0;
  return scanBlankMarkers([processor.parse(stemMd)], { source: stemMd }).length;
}

export function resolveTeacherInlineFillState(
  effectiveType: string,
  stemMd: string,
  questionMetaRow: QuestionMetaRow | undefined,
  rawScalarValue: unknown,
): { readonly inlineBlankCount: number; readonly fillState: DirectiveFillState | undefined } {
  const inlineBlankCount =
    effectiveType === 'fill' ? countTeacherStemInlineBlanks(stemMd) : 0;
  if (inlineBlankCount <= 0) {
    return { inlineBlankCount: 0, fillState: undefined };
  }

  let values: readonly string[] = [];
  if (questionMetaRow?.answer?.kind === 'fill') {
    values = questionMetaRow.answer.values;
  } else if (typeof rawScalarValue === 'string' && rawScalarValue.trim().length > 0) {
    values = parseFillDraftValues(rawScalarValue, inlineBlankCount);
  }
  const normalized = Array.from({ length: inlineBlankCount }, (_, idx) => values[idx] ?? '');
  return {
    inlineBlankCount,
    fillState: {
      values: normalized,
      disabled: true,
      onChange: () => {},
    },
  };
}

function normalizeJudgeBoolean(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === 'true' || trimmed === '对' || trimmed === '正确') return true;
    if (trimmed === 'false' || trimmed === '错' || trimmed === '错误') return false;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isPlainRecord(parsed)) {
          return normalizeJudgeBoolean(parsed['value']);
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function resolveStudentJudgePick(
  questionMetaRow: QuestionMetaRow | undefined,
  rawScalarValue: unknown,
): boolean | null {
  if (questionMetaRow?.answer?.kind === 'judge') {
    const fromAnswer = normalizeJudgeBoolean(questionMetaRow.answer.value);
    if (fromAnswer !== null) return fromAnswer;
  }
  return normalizeJudgeBoolean(rawScalarValue);
}

function comparisonRowClass(state: {
  readonly isCorrect: boolean;
  readonly isPicked: boolean;
  readonly hasCorrectRef: boolean;
}): string {
  if (state.isCorrect) {
    return 'border-emerald-300 bg-emerald-50 dark:border-emerald-500/40 dark:bg-emerald-500/10';
  }
  if (state.isPicked) {
    return state.hasCorrectRef
      ? 'border-red-300 bg-red-50 dark:border-red-500/40 dark:bg-red-500/10'
      : 'border-sky-300 bg-sky-50 dark:border-sky-500/40 dark:bg-sky-500/10';
  }
  return 'border-border bg-card';
}

export function TeacherJudgeComparisonFace({
  anchorSourceItem,
  questionMetaRow,
  rawScalarValue,
}: {
  readonly anchorSourceItem: PublicItemDto | undefined;
  readonly questionMetaRow: QuestionMetaRow | undefined;
  readonly rawScalarValue: unknown;
}) {
  const picked = resolveStudentJudgePick(questionMetaRow, rawScalarValue);
  const correct =
    questionMetaRow?.answers?.kind === 'judge'
      ? normalizeJudgeBoolean(questionMetaRow.answers.value)
      : null;
  const hasCorrectRef = correct !== null;

  const entries = [
    { value: true, token: 'true', label: '对', Icon: Check },
    { value: false, token: 'false', label: '错', Icon: X },
  ] as const;

  return (
    <div className="flex gap-3" role="group" aria-label="判断选项对照">
      {entries.map(({ value, token, label, Icon }) => {
        const isPicked = picked === value;
        const isCorrect = correct === value;
        return (
          <div
            key={token}
            data-question-ink-anchor={
              anchorSourceItem ? questionInkAnchor(anchorSourceItem, 'option', token) : undefined
            }
            className={`flex min-h-12 flex-1 items-center justify-between gap-2 rounded-lg border px-3.5 py-2 text-sm font-medium ${comparisonRowClass({
              isCorrect,
              isPicked,
              hasCorrectRef,
            })}`}
          >
            <span className="flex items-center gap-2 text-base">
              <Icon
                aria-hidden
                className={`size-4 shrink-0 ${isPicked || isCorrect ? '' : 'opacity-45'}`}
              />
              <span>{label}</span>
            </span>
            {isCorrect ? (
              <span className="shrink-0 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                {isPicked ? '正确项 · 学生选择' : '正确项'}
              </span>
            ) : isPicked ? (
              <span
                className={`shrink-0 text-xs font-medium ${
                  hasCorrectRef
                    ? 'text-red-700 dark:text-red-300'
                    : 'text-sky-700 dark:text-sky-300'
                }`}
              >
                {hasCorrectRef ? '学生错选' : '学生选择'}
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function resolveStudentMatchingPairs(
  questionMetaRow: QuestionMetaRow | undefined,
  rawScalarValue: unknown,
): Readonly<Record<string, string>> {
  if (questionMetaRow?.answer?.kind === 'matching') {
    return questionMetaRow.answer.pairs;
  }
  if (typeof rawScalarValue === 'string' && rawScalarValue.trim().length > 0) {
    const parsed = studentAnswerFromScalar('matching', rawScalarValue);
    if (parsed) return parsed.pairs;
  }
  return {};
}

export function TeacherMatchingComparisonFace({
  matching,
  anchorSourceItem,
  questionMetaRow,
  rawScalarValue,
}: {
  readonly matching: MatchingInput;
  readonly anchorSourceItem: PublicItemDto | undefined;
  readonly questionMetaRow: QuestionMetaRow | undefined;
  readonly rawScalarValue: unknown;
}) {
  const studentPairs = resolveStudentMatchingPairs(questionMetaRow, rawScalarValue);
  const correctPairs =
    questionMetaRow?.answers?.kind === 'matching' ? questionMetaRow.answers.pairs : null;
  const hasCorrectRef = correctPairs !== null;

  const optionById = new Map(
    matching.pool.options.map((opt, idx) => [
      opt.id,
      { ...opt, letter: optionIndexToLetter(idx) },
    ]),
  );
  const slotOrdinalById = new Map(matching.slots.map((s) => [s.id, s.ordinal]));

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

          return (
            <div
              key={mSlot.id}
              data-slot-id={mSlot.id}
              data-question-ink-anchor={
                anchorSourceItem
                  ? questionInkAnchor(anchorSourceItem, 'slot', mSlot.id)
                  : undefined
              }
              className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-sm ${comparisonRowClass({
                isCorrect,
                isPicked,
                hasCorrectRef,
              })}`}
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="inline-flex shrink-0 items-center rounded-md bg-[var(--surface-subtle)] px-2.5 py-0.5 text-xs font-semibold text-foreground tabular-nums">
                  第 {slotOrdinalById.get(mSlot.id) ?? mSlot.ordinal} 空
                </span>
                <span className="text-foreground">
                  {chosenOpt ? `学生配对：选项 ${chosenOpt.letter}` : '学生未选配对项'}
                </span>
              </div>
              {hasCorrectRef ? (
                isCorrect ? (
                  <span className="shrink-0 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                    配对正确
                  </span>
                ) : (
                  <span className="shrink-0 text-xs font-medium text-red-700 dark:text-red-300">
                    {refOpt ? `标准配对：选项 ${refOpt.letter}` : '配对有误'}
                  </span>
                )
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function resolveOrderingScalarString(
  questionMetaRow: QuestionMetaRow | undefined,
  rawScalarValue: unknown,
): string {
  if (typeof rawScalarValue === 'string' && rawScalarValue.trim().length > 0) {
    return rawScalarValue;
  }
  if (questionMetaRow?.answer?.kind === 'ordering') {
    return JSON.stringify({
      kind: 'ordering',
      sequence: questionMetaRow.answer.sequence,
    });
  }
  return '';
}

export function TeacherOrderingComparisonFace({
  ordering,
  anchorSourceItem,
  questionMetaRow,
  rawScalarValue,
}: {
  readonly ordering: OrderingInput;
  readonly anchorSourceItem: PublicItemDto | undefined;
  readonly questionMetaRow: QuestionMetaRow | undefined;
  readonly rawScalarValue: unknown;
}) {
  const candidates = ordering.orderingItems ?? [];
  if (candidates.length === 0) return null;

  const movable = candidates.filter((c) => c.fixedPosition === null);
  const limit = Math.min(ordering.sortableCount ?? movable.length, movable.length);
  const fixed = new Map(
    candidates.flatMap((c) =>
      c.fixedPosition === null ? [] : [[c.fixedPosition, c] as const],
    ),
  );
  const positions = Array.from({ length: limit + fixed.size }, (_, i) => i + 1);
  if ([...fixed.keys()].some((pos) => pos > positions.length)) return null;

  const byId = new Map(movable.map((c) => [c.id, c]));
  const movableIdSet = new Set(byId.keys());
  const movablePositions = positions.filter((pos) => !fixed.has(pos));
  const rawStr = resolveOrderingScalarString(questionMetaRow, rawScalarValue);
  const assignedByPosition = parseOrderingSlotAssignment(
    rawStr,
    movablePositions,
    fixed,
    movableIdSet,
    limit,
  );
  const placedMovableIds = new Set(assignedByPosition.values());
  const unplacedCandidates = movable.filter((c) => !placedMovableIds.has(c.id));

  const primaryRefOrder =
    questionMetaRow?.answers?.kind === 'ordering' ? questionMetaRow.answers.sequence : null;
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
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-muted-foreground">
                      第 {position} 位 · 固定项
                    </span>
                  </div>
                  <RichMarkdown source={fixedItem.text} className="mt-1 [&_p]:my-0" />
                </li>
              );
            }

            const chosenId = assignedByPosition.get(position);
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
            return (
              <li
                key={candidate.id}
                data-item-id={candidate.id}
                data-question-ink-anchor={optionAnchor(candidate.id)}
                data-question-ink-fallback-anchor={slotAnchor(position)}
                className={`rounded-lg border px-3 py-2 text-sm ${comparisonRowClass({
                  isCorrect: isCorrectPos,
                  isPicked: true,
                  hasCorrectRef,
                })}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    第 {position} 位 · 学生排入
                  </span>
                  {hasCorrectRef ? (
                    isCorrectPos ? (
                      <span className="text-xs font-medium text-emerald-700 dark:text-emerald-300">
                        位置正确
                      </span>
                    ) : (
                      <span className="text-xs font-medium text-red-700 dark:text-red-300">
                        {refIdAtPos ? '位置有误' : '超出序列'}
                      </span>
                    )
                  ) : null}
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

function extractTeacherSlotRawInputValue(
  effectiveType: string,
  questionMetaRow: QuestionMetaRow | undefined,
  rawScalarValue: unknown,
): string {
  const rawStr = typeof rawScalarValue === 'string' ? rawScalarValue : '';
  if (effectiveType === 'fill') {
    if (questionMetaRow?.answer?.kind === 'fill' && questionMetaRow.answer.values.length === 1) {
      return questionMetaRow.answer.values[0] ?? '';
    }
    const blanks = extractStructuredFillBlanks(rawStr);
    if (blanks && blanks.length === 1) return blanks[0] ?? '';
    return rawStr;
  }
  if (FINAL_ANSWER_HANDWRITTEN_TYPES.has(effectiveType)) {
    if (rawStr) return unwrapLegacyAnswerValue(rawStr);
    if (questionMetaRow?.answer?.kind === 'response') return questionMetaRow.answer.body;
    return '';
  }
  if (rawStr) return unwrapLegacyAnswerValue(rawStr);
  if (questionMetaRow?.answer?.kind === 'response') return questionMetaRow.answer.body;
  return '';
}

export function TeacherScalarSlotFace({
  nodeId,
  slotId,
  effectiveType,
  anchorSourceItem,
  wordMin,
  wordMax,
  questionMetaRow,
  rawScalarValue,
}: {
  readonly nodeId: string;
  readonly slotId: string;
  readonly effectiveType: string;
  readonly anchorSourceItem: PublicItemDto;
  readonly wordMin?: number | undefined;
  readonly wordMax?: number | undefined;
  readonly questionMetaRow: QuestionMetaRow | undefined;
  readonly rawScalarValue: unknown;
}) {
  const inputId = `grade-slot-face-${nodeId}-${slotId}`;
  const isFill = effectiveType === 'fill';
  const isHandwrittenFinal = FINAL_ANSWER_HANDWRITTEN_TYPES.has(effectiveType);
  const isMultilineResponse =
    !isFill &&
    !isHandwrittenFinal &&
    (effectiveType === 'response' ||
      effectiveType === 'short-answer' ||
      effectiveType === 'short_answer' ||
      effectiveType === 'essay' ||
      effectiveType === 'open');
  const displayValue = extractTeacherSlotRawInputValue(
    effectiveType,
    questionMetaRow,
    rawScalarValue,
  );
  const label = isFill
    ? '填空答案'
    : isMultilineResponse
      ? '作答内容'
      : slotId === 'response' || isHandwrittenFinal
        ? '最终答案'
        : `填写答案（${slotId}）`;
  const hintText = isMultilineResponse
    ? formatResponseWordCountHint(displayValue, wordMin, wordMax)
    : undefined;
  const hintId = hintText ? `${inputId}-hint` : undefined;

  return (
    <KernelFinalAnswerInput
      id={inputId}
      label={label}
      value={displayValue}
      disabled
      onChange={() => {}}
      hintId={hintId}
      hintText={hintText}
      multiline={isMultilineResponse}
      rows={4}
      allowMathKeyboard={false}
      placeholder={
        isFill
          ? '填写填空答案（如计算结果）'
          : isMultilineResponse
            ? '输入作答内容…'
            : '填写最终答案（如计算结果）'
      }
      inkAnchor={questionInkAnchor(anchorSourceItem, 'slot', slotId)}
    />
  );
}
