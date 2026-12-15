/**
 * OwnClass v3 触感槽位输入渲染器注册表（1:1 对齐 V2 `5fe76b9` 原版题型输入）
 *
 * - 单选/多选：`flex flex-col gap-1.5` 单列全宽（`16px`，纯数字加点转义，无多选顶部说明小字）；
 * - 判断题：全宽双大钮 `对` / `错`（配合 `judgeDisplayStemOf` 将题干末尾 `[[]]` / `:blank` 替换为 `（　）`）；
 * - 计算/应用/纠错（`solve / apply / find-error`）：`最终答案` + `[普通输入 | 数学键盘]` + 单行 `h-11` `<input type="text">`；
 * - 开放论述（`response`）：保留多行 `<textarea>`，支持实时字数统计（`countResponseWords`）与字数范围提示，不挂数学键盘切换。
 */
import type { RunId } from '@learning-kernel/core';
import {
  optionIndexToLetter,
  type PublicItemDto,
  type PublicRunSpec,
  SlotInputRegistry,
  type SlotInputRenderContext,
  toggleMultiChoiceValue,
} from '@ownclass/web-sdk';
import {
  countResponseWords,
  type KernelInkDoc,
  materialPublicSchema,
  questionPublicSchema,
} from '@tutor/contract';
import { countStemBlankMarkers, expandSelectionIds } from '@tutor/md-dsl';
import { Check, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { KernelFinalAnswerInput } from './KernelFinalAnswerInput.js';
import { KernelFormalInkWorkspace } from './KernelFormalInkWorkspace.js';
import {
  extractStructuredFillBlanks,
  unwrapLegacyAnswerValue,
} from './kernel-attempt-formatters.js';
import {
  type MatchingInput,
  MatchingSlotInput,
} from './MatchingSlotInput.js';
import { OrderingSlotInput } from './OrderingSlotInput.js';
import { optionInkAnchor, questionInkAnchor } from './question-ink-anchors.js';

export type { MatchingInput };

const LONG_TEXT_TYPES = new Set([
  'response',
  'solve',
  'apply',
  'find-error',
  'short-answer',
  'short_answer',
  'essay',
  'open',
]);

export const FINAL_ANSWER_HANDWRITTEN_TYPES = new Set([
  'solve',
  'apply',
  'find-error',
]);

const MULTILINE_RESPONSE_TYPES = new Set([
  'response',
  'short-answer',
  'short_answer',
  'essay',
  'open',
]);

const JUDGE_TAIL_BLANK_RE = /\s*(?:\[\[\]\]|:blank(?:\[[^\]]*\])?(?:\{[^}]*\})?)\s*$/;
const PURE_NUMBER_DOT_OPTION_RE = /^(\s*\d+)\.(\s*)$/;

/** 判断题题干显示形态：尾部 `[[]]` 或空白 `:blank` 替换为 `（　）`（对齐 V2 `judgeDisplayStemOf`）。 */
export function judgeDisplayStemOf(stemMd: string): string {
  return stemMd.replace(JUDGE_TAIL_BLANK_RE, '（　）');
}

function escapeChoiceOptionSource(text: string): string {
  return text.replace(PURE_NUMBER_DOT_OPTION_RE, '$1\\.$2');
}

function readStemMdFromItem(item: PublicItemDto | undefined): string {
  const payload = item?.publicPayload;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return '';
  const stem = (payload as Record<string, unknown>)['stemMd'];
  return typeof stem === 'string' ? stem : '';
}

export interface FormalInkSlotMountProps {
  readonly draftKey: string;
  readonly localScope?: string | undefined;
  readonly runId?: RunId | undefined;
  readonly inputEnabled: boolean;
  readonly initial?: KernelInkDoc | undefined;
  readonly onInkChange: (doc: KernelInkDoc) => void;
  readonly stemPreview?: ReactNode | undefined;
  readonly expanded?: boolean | undefined;
  readonly onExpandedChange?: ((expanded: boolean) => void) | undefined;
}

export interface ChoiceReviewComparisonMeta {
  readonly released: boolean;
  readonly pickedIndexes: readonly number[];
  readonly correctIndexes: readonly number[];
}

export interface OwnClassSlotInputContext extends SlotInputRenderContext {
  readonly runId?: RunId | undefined;
  readonly localScope?: string | undefined;
  readonly accountId?: string | null | undefined;
  readonly meta: SlotInputRenderContext['meta'] & {
    readonly matching?: MatchingInput | undefined;
    readonly inlineBlankCount?: number | undefined;
    readonly formalInk?: FormalInkSlotMountProps | undefined;
    readonly reviewComparison?: ChoiceReviewComparisonMeta | undefined;
  };
}

const matchingInputSchema = questionPublicSchema.pick({
  matchingOptions: true,
  matchingSlots: true,
  materialRefs: true,
});

export function readMatchingInput(
  item: PublicItemDto | undefined,
  materialRefs: PublicRunSpec['nodes'][number]['materialRefs'],
  publicItems: ReadonlyMap<string, PublicItemDto>,
): MatchingInput | undefined {
  if (item?.kind !== 'ownclass.question.matching') return undefined;
  const parsed = matchingInputSchema.safeParse(item.publicPayload);
  if (!parsed.success || !parsed.data.matchingOptions) return undefined;
  const { matchingOptions: pool, matchingSlots, materialRefs: questionRefs = [] } = parsed.data;
  if (matchingSlots) return { pool, slots: matchingSlots };

  const materials = new Map<string, readonly string[]>();
  for (const { itemId, version } of materialRefs) {
    const material = publicItems.get(`${itemId}@${version}`);
    if (material?.kind !== 'ownclass.material') continue;
    const projected = materialPublicSchema.safeParse(material.publicPayload);
    if (projected.success) materials.set(projected.data.id, projected.data.slots.map(({ id }) => id));
  }

  const selected = new Map<string, number>();
  for (const ref of questionRefs) {
    const orderedIds = materials.get(ref.material);
    if (!orderedIds) continue;
    const ids = ref.slots === undefined ? [] : expandSelectionIds(ref.slots, orderedIds);
    if (ref.slot !== undefined) ids.push(ref.slot);
    for (const id of ids) {
      const index = orderedIds.indexOf(id);
      if (index >= 0 && !selected.has(id)) selected.set(id, index + 1);
    }
  }
  return { pool, slots: [...selected].map(([id, ordinal]) => ({ id, ordinal })) };
}

export function formatResponseWordCountHint(
  text: string,
  wordMin?: number | undefined,
  wordMax?: number | undefined,
): string {
  const count = countResponseWords(text);
  const rangePart =
    wordMin !== undefined && wordMax !== undefined
      ? `建议 ${wordMin}–${wordMax} 字`
      : wordMin !== undefined
        ? `不少于 ${wordMin} 字`
        : wordMax !== undefined
          ? `不超过 ${wordMax} 字`
          : undefined;
  if (!rangePart) return `当前 ${count} 字`;
  if (count > 0 && wordMin !== undefined && count < wordMin) {
    return `当前 ${count} 字 · ${rangePart}（还差 ${wordMin - count} 字）`;
  }
  if (count > 0 && wordMax !== undefined && count > wordMax) {
    return `当前 ${count} 字 · ${rangePart}（超出 ${count - wordMax} 字）`;
  }
  return `当前 ${count} 字 · ${rangePart}`;
}

export interface ResolvedScalarSlotInputSpec {
  readonly id: string;
  readonly label: string;
  readonly displayValue: string;
  readonly placeholder: string;
  readonly multiline: boolean;
  readonly allowMathKeyboard: boolean;
  readonly hintId: string | undefined;
  readonly hintText: string | undefined;
  readonly inkAnchor: string | undefined;
}

/** Shared single-source field specification for student & teacher `<KernelFinalAnswerInput>` slots. */
export function resolveScalarSlotInputProps(input: {
  readonly idPrefix: string;
  readonly nodeId: string;
  readonly slotId: string;
  readonly questionType: string;
  readonly rawValue: string;
  readonly item: PublicItemDto | undefined;
  readonly wordMin?: number | undefined;
  readonly wordMax?: number | undefined;
  readonly unwrapHandwrittenLegacy?: boolean | undefined;
}): ResolvedScalarSlotInputSpec {
  const id = `${input.idPrefix}-${input.nodeId}-${input.slotId}`;
  const isFill = input.questionType === 'fill';
  const isHandwrittenFinal = FINAL_ANSWER_HANDWRITTEN_TYPES.has(input.questionType);
  const isMultilineResponse = !isFill && !isHandwrittenFinal && MULTILINE_RESPONSE_TYPES.has(input.questionType);

  let displayValue = input.rawValue;
  if (isFill) {
    const structuredBlanks = extractStructuredFillBlanks(input.rawValue);
    if (structuredBlanks && structuredBlanks.length === 1) {
      displayValue = structuredBlanks[0] ?? '';
    }
  } else if (isMultilineResponse || input.unwrapHandwrittenLegacy) {
    displayValue = unwrapLegacyAnswerValue(input.rawValue);
  }

  const label = isFill
    ? '填空答案'
    : isMultilineResponse
      ? '作答内容'
      : input.slotId === 'response' || isHandwrittenFinal
        ? '最终答案'
        : `填写答案（${input.slotId}）`;

  const placeholder = isFill
    ? '填写填空答案（如计算结果）'
    : isMultilineResponse
      ? '输入作答内容…'
      : '填写最终答案（如计算结果）';

  const hintText = isMultilineResponse
    ? formatResponseWordCountHint(displayValue, input.wordMin, input.wordMax)
    : undefined;
  const hintId = hintText ? `${id}-hint` : undefined;
  const allowMathKeyboard = isFill || isHandwrittenFinal || !LONG_TEXT_TYPES.has(input.questionType);

  return {
    id,
    label,
    displayValue,
    placeholder,
    multiline: isMultilineResponse,
    allowMathKeyboard,
    hintId,
    hintText,
    inkAnchor: input.item ? questionInkAnchor(input.item, 'slot', input.slotId) : undefined,
  };
}

function ChoiceOptionBody({
  letter,
  text,
  reviewBadge,
}: {
  readonly letter: string;
  readonly text: string;
  readonly reviewBadge?: { readonly text: string; readonly className: string } | null | undefined;
}) {
  return (
    <>
      <span className="w-5 shrink-0 text-center text-sm leading-7 font-semibold text-foreground">
        <span className="sr-only">选项</span> {letter}
      </span>
      <RichMarkdown
        source={escapeChoiceOptionSource(text)}
        className="question-markdown min-w-0 flex-1 text-base leading-[1.75] [&_p]:my-0"
      />
      {reviewBadge ? (
        <span className={`shrink-0 text-xs font-medium ${reviewBadge.className}`}>
          {reviewBadge.text}
        </span>
      ) : null}
    </>
  );
}

function resolveChoiceOptionReviewPresentation(
  idx: number,
  rc: ChoiceReviewComparisonMeta | undefined,
): {
  readonly toneClass: string;
  readonly badge: { readonly text: string; readonly className: string } | null;
} | null {
  if (!rc) return null;
  const isPicked = rc.pickedIndexes.includes(idx);
  const isCorrect = rc.released && rc.correctIndexes.includes(idx);
  if (isCorrect) {
    return {
      toneClass:
        'border-emerald-300 bg-emerald-50 dark:border-emerald-500/40 dark:bg-emerald-500/10',
      badge: {
        text: isPicked ? '正确项 · 你的选择' : '正确项',
        className: 'text-emerald-700 dark:text-emerald-300',
      },
    };
  }
  if (isPicked && rc.released) {
    return {
      toneClass:
        'border-red-300 bg-red-50 dark:border-red-500/40 dark:bg-red-500/10',
      badge: {
        text: '你的选择',
        className: 'text-red-700 dark:text-red-300',
      },
    };
  }
  if (isPicked) {
    return {
      toneClass: 'border-primary bg-primary/5',
      badge: {
        text: '你的选择',
        className: 'text-foreground',
      },
    };
  }
  return {
    toneClass: 'border-border bg-card',
    badge: null,
  };
}

function choiceOptionClassName(
  active: boolean,
  disabled: boolean,
  reviewToneClass?: string | undefined,
): string {
  if (reviewToneClass !== undefined) {
    return `flex min-h-11 w-full items-center gap-3 rounded-lg border px-3 py-2 text-left outline-none transition-colors ${
      disabled ? 'cursor-default' : 'cursor-pointer'
    } ${reviewToneClass}`;
  }
  return `flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-left outline-none transition-colors has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring ${
    disabled ? 'cursor-not-allowed opacity-60' : ''
  } ${
    active
      ? 'border-primary bg-primary/5 ring-1 ring-primary'
      : 'border-border bg-card hover:border-primary/40 hover:bg-accent/40'
  }`;
}

export function createReactSlotInputRegistry(): SlotInputRegistry<ReactNode> {
  const registry = new SlotInputRegistry<ReactNode>();

  registry.register({
    id: 'ownclass.input.ordering',
    priority: 110,
    matches: (ctx) => ctx.meta.questionType === 'ordering',
    render: (ctx: OwnClassSlotInputContext) => <OrderingSlotInput {...ctx} />,
  });

  registry.register({
    id: 'ownclass.input.matching',
    priority: 110,
    matches: (ctx: OwnClassSlotInputContext) =>
      ctx.meta.questionType === 'matching' ||
      ctx.item?.kind === 'ownclass.question.matching' ||
      ctx.meta.matching !== undefined,
    render: (ctx: OwnClassSlotInputContext) => <MatchingSlotInput ctx={ctx} />,
  });

  // 1. 单选题（V2 单列全宽 16px）
  registry.register({
    id: 'ownclass.input.choice',
    priority: 100,
    matches: (ctx) =>
      (ctx.meta.questionType === 'choice' ||
        ctx.meta.questionType === 'single-choice') &&
      ctx.meta.options.length > 0,
    render: (ctx: OwnClassSlotInputContext) => {
      const selected = ctx.value.trim().toUpperCase();
      const groupName = `choice-${ctx.nodeId}-${ctx.slot.slotId}`;
      return (
        <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="单选题选项">
          {ctx.meta.options.map((optText, idx) => {
            const letter = optionIndexToLetter(idx);
            const active = selected === letter;
            const reviewPres = resolveChoiceOptionReviewPresentation(idx, ctx.meta.reviewComparison);
            return (
              <label
                key={`${groupName}:${letter}`}
                data-question-ink-anchor={ctx.item ? optionInkAnchor(ctx.item, ctx.meta.options, idx) : undefined}
                className={choiceOptionClassName(active, ctx.disabled, reviewPres?.toneClass)}
              >
                <input
                  type="radio"
                  name={groupName}
                  value={letter}
                  checked={active}
                  disabled={ctx.disabled}
                  onChange={() => ctx.onChange(letter)}
                  className="sr-only"
                />
                <ChoiceOptionBody letter={letter} text={optText} reviewBadge={reviewPres?.badge} />
              </label>
            );
          })}
        </div>
      );
    },
  });

  // 2. 多选题（V2 单列全宽 16px，移除顶部说明小字）
  registry.register({
    id: 'ownclass.input.multi-choice',
    priority: 100,
    matches: (ctx) =>
      (ctx.meta.questionType === 'multi' ||
        ctx.meta.questionType === 'multi-choice' ||
        ctx.meta.questionType === 'multiple-choice') &&
      ctx.meta.options.length > 0,
    render: (ctx: OwnClassSlotInputContext) => {
      const selectedSet = new Set(
        ctx.value
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean),
      );
      return (
        <fieldset
          aria-label="多选题选项"
          className="m-0 flex flex-col gap-1.5 border-0 p-0"
        >
          {ctx.meta.options.map((optText, idx) => {
            const letter = optionIndexToLetter(idx);
            const active = selectedSet.has(letter);
            const reviewPres = resolveChoiceOptionReviewPresentation(idx, ctx.meta.reviewComparison);
            return (
              <label
                key={`${ctx.nodeId}:${ctx.slot.slotId}:${letter}`}
                data-question-ink-anchor={ctx.item ? optionInkAnchor(ctx.item, ctx.meta.options, idx) : undefined}
                className={choiceOptionClassName(active, ctx.disabled, reviewPres?.toneClass)}
              >
                <input
                  type="checkbox"
                  value={letter}
                  checked={active}
                  disabled={ctx.disabled}
                  onChange={() => ctx.onChange(toggleMultiChoiceValue(ctx.value, letter))}
                  className="sr-only"
                />
                <ChoiceOptionBody letter={letter} text={optText} reviewBadge={reviewPres?.badge} />
              </label>
            );
          })}
        </fieldset>
      );
    },
  });

  // 3. 判断题（V2 全宽双大钮 对 / 错）
  registry.register({
    id: 'ownclass.input.judge',
    priority: 100,
    matches: (ctx) =>
      ctx.meta.questionType === 'judge' ||
      ctx.meta.questionType === 'true-false',
    render: (ctx) => {
      const normalized = ctx.value.trim().toLowerCase();
      const groupName = `judge-${ctx.nodeId}-${ctx.slot.slotId}`;
      const labelClass = (selected: boolean) =>
        `flex min-h-12 flex-1 cursor-pointer items-center justify-center gap-2 rounded-lg border-2 text-base font-medium outline-none transition-colors has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring ${
          ctx.disabled ? 'cursor-not-allowed opacity-60' : ''
        } ${
          selected
            ? 'border-primary bg-primary/10 text-primary'
            : 'border-border bg-card text-foreground hover:bg-muted/60'
        }`;
      return (
        <div className="flex gap-3" role="radiogroup" aria-label="判断对错">
          <label
            data-question-ink-anchor={ctx.item ? questionInkAnchor(ctx.item, 'option', 'true') : undefined}
            className={labelClass(normalized === 'true')}
          >
            <input
              type="radio"
              name={groupName}
              aria-label="对"
              value="true"
              checked={normalized === 'true'}
              disabled={ctx.disabled}
              onChange={() => ctx.onChange('true')}
              className="sr-only"
            />
            <span className="flex items-center gap-2">
              <Check aria-hidden className={`size-5 ${normalized === 'true' ? '' : 'invisible'}`} />
              <span>对</span>
            </span>
          </label>
          <label
            data-question-ink-anchor={ctx.item ? questionInkAnchor(ctx.item, 'option', 'false') : undefined}
            className={labelClass(normalized === 'false')}
          >
            <input
              type="radio"
              name={groupName}
              aria-label="错"
              value="false"
              checked={normalized === 'false'}
              disabled={ctx.disabled}
              onChange={() => ctx.onChange('false')}
              className="sr-only"
            />
            <span className="flex items-center gap-2">
              <X aria-hidden className={`size-5 ${normalized === 'false' ? '' : 'invisible'}`} />
              <span>错</span>
            </span>
          </label>
        </div>
      );
    },
  });

  // 4. 填空题：题干已含 `[[...]]` 原位挖空时隐藏底部重复框；无原位挖空时保留底部单行输入并支持数学键盘
  registry.register({
    id: 'ownclass.input.fill',
    priority: 95,
    matches: (ctx) => ctx.meta.questionType === 'fill',
    render: (ctx: OwnClassSlotInputContext) => {
      const inlineCount = ctx.meta.inlineBlankCount ?? countStemBlankMarkers(readStemMdFromItem(ctx.item));
      if (inlineCount > 0) return null;
      const spec = resolveScalarSlotInputProps({
        idPrefix: 'slot',
        nodeId: ctx.nodeId,
        slotId: ctx.slot.slotId,
        questionType: 'fill',
        rawValue: ctx.value,
        item: ctx.item,
      });
      return (
        <KernelFinalAnswerInput
          id={spec.id}
          label={spec.label}
          value={spec.displayValue}
          disabled={ctx.disabled}
          onChange={ctx.onChange}
          placeholder={spec.placeholder}
          inkAnchor={spec.inkAnchor}
        />
      );
    },
  });

  // 5. 计算/应用/纠错（单行 h-11 最终答案 + 双段切换）与文字论述 response（多行 textarea + 实时字数统计）
  registry.register({
    id: 'ownclass.input.long-text',
    priority: 80,
    matches: (ctx) => LONG_TEXT_TYPES.has(ctx.meta.questionType),
    render: (ctx: OwnClassSlotInputContext) => {
      const spec = resolveScalarSlotInputProps({
        idPrefix: 'slot',
        nodeId: ctx.nodeId,
        slotId: ctx.slot.slotId,
        questionType: ctx.meta.questionType,
        rawValue: ctx.value,
        item: ctx.item,
        wordMin: ctx.meta.wordMin,
        wordMax: ctx.meta.wordMax,
      });
      return (
        <div className="space-y-3">
          {ctx.meta.formalInk ? (
            <KernelFormalInkWorkspace {...ctx.meta.formalInk} />
          ) : null}
          <KernelFinalAnswerInput
            id={spec.id}
            label={spec.label}
            value={spec.displayValue}
            disabled={ctx.disabled}
            onChange={ctx.onChange}
            hintId={spec.hintId}
            hintText={spec.hintText}
            multiline={spec.multiline}
            rows={4}
            allowMathKeyboard={spec.allowMathKeyboard}
            placeholder={spec.placeholder}
            inkAnchor={spec.inkAnchor}
          />
        </div>
      );
    },
  });

  // 6. 标量兜底输入区
  registry.register({
    id: 'ownclass.input.scalar-fallback',
    priority: 0,
    matches: () => true,
    render: (ctx: OwnClassSlotInputContext) => {
      const spec = resolveScalarSlotInputProps({
        idPrefix: 'slot',
        nodeId: ctx.nodeId,
        slotId: ctx.slot.slotId,
        questionType: ctx.meta.questionType,
        rawValue: ctx.value,
        item: ctx.item,
      });
      return (
        <div className="space-y-3">
          {ctx.meta.formalInk ? (
            <KernelFormalInkWorkspace {...ctx.meta.formalInk} />
          ) : null}
          <KernelFinalAnswerInput
            id={spec.id}
            label={spec.label}
            value={spec.displayValue}
            disabled={ctx.disabled}
            onChange={ctx.onChange}
            placeholder={spec.placeholder}
            inkAnchor={spec.inkAnchor}
          />
        </div>
      );
    },
  });

  return registry;
}
