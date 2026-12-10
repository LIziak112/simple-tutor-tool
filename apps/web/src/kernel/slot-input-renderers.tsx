/**
 * OwnClass v3 触感槽位输入渲染器注册表（1:1 对齐 V2 `5fe76b9` 原版题型输入）
 *
 * - 单选/多选：`flex flex-col gap-1.5` 单列全宽（`16px`，纯数字加点转义，无多选顶部说明小字）；
 * - 判断题：全宽双大钮 `对` / `错`（配合 `judgeDisplayStemOf` 将题干末尾 `[[]]` / `:blank` 替换为 `（　）`）；
 * - 计算/应用/纠错（`solve / apply / find-error`）：`最终答案` + `[普通输入 | 数学键盘]` + 单行 `h-11` `<input type="text">`；
 * - 开放论述（`response`）：保留多行 `<textarea>` 且不挂数学键盘切换。
 */
import {
  optionIndexToLetter,
  type PublicItemDto,
  type PublicRunSpec,
  SlotInputRegistry,
  type SlotInputRenderContext,
  toggleMultiChoiceValue,
} from '@ownclass/web-sdk';
import {
  type KernelInkDoc,
  type MatchingOptionsStudent,
  type MatchingSlot,
  materialPublicSchema,
  questionPublicSchema,
  studentAnswerFromScalar,
} from '@tutor/contract';
import { expandSelectionIds, processor } from '@tutor/md-dsl';
import { Check, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { KernelFinalAnswerInput } from './KernelFinalAnswerInput.js';
import { KernelFormalInkWorkspace } from './KernelFormalInkWorkspace.js';
import { OrderingSlotInput } from './OrderingSlotInput.js';
import { optionInkAnchor, questionInkAnchor } from './question-ink-anchors.js';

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

const FINAL_ANSWER_HANDWRITTEN_TYPES = new Set([
  'solve',
  'apply',
  'find-error',
]);

const INLINE_BLANK_RE = /\[\[[^[\]]*\]\]/g;
const JUDGE_TAIL_BLANK_RE = /\s*(?:\[\[\]\]|:blank(?:\[[^\]]*\])?(?:\{[^}]*\})?)\s*$/;
const PURE_NUMBER_DOT_OPTION_RE = /^(\s*\d+)\.(\s*)$/;

/** 判断题题干显示形态：尾部 `[[]]` 或空白 `:blank` 替换为 `（　）`（对齐 V2 `judgeDisplayStemOf`）。 */
export function judgeDisplayStemOf(stemMd: string): string {
  return stemMd.replace(JUDGE_TAIL_BLANK_RE, '（　）');
}

function escapeChoiceOptionSource(text: string): string {
  return text.replace(PURE_NUMBER_DOT_OPTION_RE, '$1\\.$2');
}

interface AstNodeLike {
  readonly type?: string;
  readonly name?: string;
  readonly value?: unknown;
  readonly children?: readonly AstNodeLike[];
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/** 精确统计题干非数学/代码环境内的 `[[...]]` / `:blank` 原位挖空数量（跳过 `$[[1,2]]$` 等公式记号）。 */
export function countInlineStemBlanks(stemMd: string): number {
  if (!stemMd.includes('[[') && !stemMd.includes(':blank')) return 0;
  const root = processor.parse(stemMd) as AstNodeLike;
  let count = 0;
  const walk = (node: AstNodeLike): void => {
    const t = node.type;
    if (t === 'math' || t === 'inlineMath' || t === 'code' || t === 'inlineCode') {
      return;
    }
    if (t === 'textDirective' && node.name === 'blank') {
      count += 1;
      return;
    }
    if (t === 'text' && typeof node.value === 'string' && node.value.includes('[[')) {
      INLINE_BLANK_RE.lastIndex = 0;
      const matches = node.value.match(INLINE_BLANK_RE);
      if (matches) count += matches.length;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child);
    }
  };
  walk(root);
  return count;
}

function readStemMdFromItem(item: PublicItemDto | undefined): string {
  const payload = item?.publicPayload;
  if (!isPlainObject(payload)) return '';
  return typeof payload['stemMd'] === 'string' ? payload['stemMd'] : '';
}

export interface MatchingInput {
  readonly pool: MatchingOptionsStudent;
  readonly slots: readonly MatchingSlot[];
}

export interface FormalInkSlotMountProps {
  readonly draftKey: string;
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

function summarizePlainPreview(md: string, maxChars = 68): string {
  const oneLine = md.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, maxChars - 1)}…`;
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
    render: (ctx) => <OrderingSlotInput {...ctx} />,
  });

  registry.register({
    id: 'ownclass.input.matching',
    priority: 110,
    matches: (ctx: OwnClassSlotInputContext) => (ctx.meta.matching?.slots.length ?? 0) > 0,
    render: (ctx: OwnClassSlotInputContext) => {
      const matching = ctx.meta.matching;
      if (!matching) return null;
      const { slots: matchingSlots, pool: { options: matchingOptions, allowRepeat: matchingAllowRepeat } } = matching;
      const answer = studentAnswerFromScalar('matching', ctx.value);
      const pairs = new Map(Object.entries(answer?.pairs ?? {}));
      const optionById = new Map(matchingOptions.map((o, idx) => [o.id, { ...o, letter: optionIndexToLetter(idx) }]));
      const slotOrdinalById = new Map(matchingSlots.map((s) => [s.id, s.ordinal]));

      const assignedSlotsByOptionId = new Map<string, string[]>();
      for (const s of matchingSlots) {
        const chosen = pairs.get(s.id);
        if (chosen && optionById.has(chosen)) {
          const list = assignedSlotsByOptionId.get(chosen) ?? [];
          list.push(s.id);
          assignedSlotsByOptionId.set(chosen, list);
        }
      }

      const filledCount = matchingSlots.filter((s) => {
        const chosen = pairs.get(s.id);
        return Boolean(chosen && optionById.has(chosen));
      }).length;

      const handleSelectSlot = (targetSlotId: string, nextOptionId: string) => {
        const nextPairs = new Map(pairs);
        if (!nextOptionId) {
          nextPairs.delete(targetSlotId);
        } else {
          if (!matchingAllowRepeat) {
            for (const [existingSlot, existingOpt] of nextPairs) {
              if (existingSlot !== targetSlotId && existingOpt === nextOptionId) {
                nextPairs.delete(existingSlot);
              }
            }
          }
          nextPairs.set(targetSlotId, nextOptionId);
        }
        const sortedPairs = [...nextPairs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        ctx.onChange(sortedPairs.length ? JSON.stringify({ kind: 'matching', pairs: Object.fromEntries(sortedPairs) }) : '');
      };

      const handleClearAll = () => {
        ctx.onChange('');
      };

      return (
        <div className="space-y-4" data-slot-renderer="ownclass.input.matching">
          <div
            role="region"
            aria-label="配对候选项池"
            className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-foreground">
                  候选项池（共 {matchingOptions.length} 项）
                </span>
                <span className="rounded-md border border-[var(--border-hairline)] bg-card px-2 py-0.5 text-[11px] text-muted-foreground">
                  {matchingAllowRepeat ? '可重复选用' : '每项限选一次'}
                </span>
              </div>
              <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
                <span>
                  已配对 {filledCount} / {matchingSlots.length} 空
                </span>
                {filledCount > 0 && !ctx.disabled ? (
                  <button
                    type="button"
                    onClick={handleClearAll}
                    className="min-h-11 rounded-md border border-[var(--border-control)] bg-card px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                  >
                    清空全部
                  </button>
                ) : null}
              </div>
            </div>

            <ol className="space-y-2">
              {matchingOptions.map((opt, idx) => {
                const letter = optionIndexToLetter(idx);
                const boundSlotIds = assignedSlotsByOptionId.get(opt.id) ?? [];
                const isUsed = boundSlotIds.length > 0;
                const boundLabel = boundSlotIds
                  .map((sid) => `第 ${slotOrdinalById.get(sid) ?? sid} 空`)
                  .join('、');
                return (
                  <li
                    key={opt.id}
                    data-option-id={opt.id}
                    data-question-ink-anchor={ctx.item ? questionInkAnchor(ctx.item, 'option', opt.id) : undefined}
                    className={`flex items-start gap-3 rounded-lg border px-3 py-2.5 text-sm leading-relaxed transition-colors ${
                      isUsed
                        ? 'border-primary/45 bg-[var(--surface-selected)]/70'
                        : 'border-[var(--border-hairline)] bg-card'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md text-xs font-semibold ${
                        isUsed
                          ? 'bg-primary text-primary-foreground'
                          : 'border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground'
                      }`}
                    >
                      {letter}
                    </span>
                    <div className="min-w-0 flex-1 text-foreground">
                      <RichMarkdown source={opt.text} />
                    </div>
                    {isUsed ? (
                      <span className="shrink-0 rounded-md border border-primary/30 bg-card px-2 py-0.5 text-[11px] font-medium text-primary tabular-nums">
                        已选：{boundLabel}
                      </span>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          </div>

          <fieldset className="space-y-2.5">
            <legend className="text-xs font-semibold text-foreground">
              逐空选择配对项
            </legend>
            <div className="space-y-2.5">
              {matchingSlots.map((mSlot) => {
                const selectId = `match-${ctx.nodeId}-${ctx.slot.slotId}-${mSlot.id}`;
                const chosenId = pairs.get(mSlot.id) ?? '';
                const chosenMeta = chosenId ? optionById.get(chosenId) : undefined;

                return (
                  <div
                    key={mSlot.id}
                    data-question-ink-anchor={ctx.item ? questionInkAnchor(ctx.item, 'slot', mSlot.id) : undefined}
                    className={`space-y-2 rounded-xl border p-3 transition-colors ${
                      chosenMeta
                        ? 'border-primary/50 bg-[var(--surface-selected)]/40'
                        : 'border-[var(--border-control)] bg-card'
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-2.5">
                      <label
                        htmlFor={selectId}
                        className="inline-flex min-w-[4.5rem] shrink-0 items-center rounded-md bg-[var(--surface-subtle)] px-2.5 py-1 text-xs font-semibold text-foreground tabular-nums"
                      >
                        第 {mSlot.ordinal} 空
                      </label>
                      <select
                        id={selectId}
                        aria-label={`第 ${mSlot.ordinal} 空配对选择`}
                        disabled={ctx.disabled}
                        value={chosenMeta ? chosenId : ''}
                        onChange={(e) => handleSelectSlot(mSlot.id, e.target.value)}
                        className="min-h-11 min-w-0 flex-1 rounded-lg border border-[var(--border-control)] bg-card px-3 py-1.5 text-sm text-foreground shadow-2xs transition-colors focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30 disabled:opacity-60"
                      >
                        <option value="">— 请选择候选项 —</option>
                        {matchingOptions.map((opt, idx) => {
                          const letter = optionIndexToLetter(idx);
                          const boundSlots = assignedSlotsByOptionId.get(opt.id) ?? [];
                          const otherSlot = matchingAllowRepeat ? undefined : boundSlots.find((id) => id !== mSlot.id);
                          const otherSlotOrdinal = otherSlot === undefined ? undefined : slotOrdinalById.get(otherSlot);
                          const suffix = otherSlotOrdinal === undefined ? '' : `（已选入第 ${otherSlotOrdinal} 空）`;
                          return (
                            <option
                              key={opt.id}
                              value={opt.id}
                              disabled={otherSlot !== undefined}
                            >
                              {letter}. {summarizePlainPreview(opt.text)}{suffix}
                            </option>
                          );
                        })}
                      </select>
                      {chosenMeta && !ctx.disabled ? (
                        <button
                          type="button"
                          aria-label={`清空第 ${mSlot.ordinal} 空`}
                          onClick={() => handleSelectSlot(mSlot.id, '')}
                          className="min-h-11 shrink-0 rounded-lg border border-[var(--border-control)] bg-card px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                        >
                          清空
                        </button>
                      ) : null}
                    </div>

                    {chosenMeta ? (
                      <div className="rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2 text-xs leading-relaxed text-foreground">
                        <span className="mr-1.5 font-mono font-semibold text-primary">
                          {chosenMeta.letter}.
                        </span>
                        <RichMarkdown source={chosenMeta.text} className="inline [&_p]:inline" />
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </fieldset>
        </div>
      );
    },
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
      const inlineCount = ctx.meta.inlineBlankCount ?? countInlineStemBlanks(readStemMdFromItem(ctx.item));
      if (inlineCount > 0) {
        return null;
      }
      const inputId = `slot-${ctx.nodeId}-${ctx.slot.slotId}`;
      return (
        <KernelFinalAnswerInput
          id={inputId}
          label="填空答案"
          value={ctx.value}
          disabled={ctx.disabled}
          onChange={ctx.onChange}
          placeholder="填写填空答案（如计算结果）"
          inkAnchor={ctx.item ? questionInkAnchor(ctx.item, 'slot', ctx.slot.slotId) : undefined}
        />
      );
    },
  });

  // 5. 计算/应用/纠错（单行 h-11 最终答案 + 双段切换）与文字论述 response（多行 textarea 无数学键盘）
  registry.register({
    id: 'ownclass.input.long-text',
    priority: 80,
    matches: (ctx) => LONG_TEXT_TYPES.has(ctx.meta.questionType),
    render: (ctx: OwnClassSlotInputContext) => {
      const inputId = `slot-${ctx.nodeId}-${ctx.slot.slotId}`;
      const isHandwrittenFinal = FINAL_ANSWER_HANDWRITTEN_TYPES.has(ctx.meta.questionType);
      const rangeHint =
        !isHandwrittenFinal && ctx.meta.wordMin !== undefined && ctx.meta.wordMax !== undefined
          ? `建议 ${ctx.meta.wordMin}–${ctx.meta.wordMax} 字`
          : !isHandwrittenFinal && ctx.meta.wordMin !== undefined
            ? `不少于 ${ctx.meta.wordMin} 字`
            : !isHandwrittenFinal && ctx.meta.wordMax !== undefined
              ? `不超过 ${ctx.meta.wordMax} 字`
              : undefined;
      const hintId = rangeHint ? `${inputId}-hint` : undefined;

      return (
        <div className="space-y-3">
          {ctx.meta.formalInk ? (
            <KernelFormalInkWorkspace {...ctx.meta.formalInk} />
          ) : null}
          <KernelFinalAnswerInput
            id={inputId}
            label={isHandwrittenFinal ? '最终答案' : '作答内容'}
            value={ctx.value}
            disabled={ctx.disabled}
            onChange={ctx.onChange}
            hintId={hintId}
            hintText={rangeHint}
            multiline={!isHandwrittenFinal}
            rows={4}
            allowMathKeyboard={isHandwrittenFinal}
            placeholder={
              isHandwrittenFinal
                ? '填写最终答案（如计算结果）'
                : '输入作答内容…'
            }
            inkAnchor={ctx.item ? questionInkAnchor(ctx.item, 'slot', ctx.slot.slotId) : undefined}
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
      const inputId = `slot-${ctx.nodeId}-${ctx.slot.slotId}`;
      const slotLabel =
        ctx.slot.slotId === 'response'
          ? '最终答案'
          : `填写答案（${ctx.slot.slotId}）`;
      return (
        <div className="space-y-3">
          {ctx.meta.formalInk ? (
            <KernelFormalInkWorkspace {...ctx.meta.formalInk} />
          ) : null}
          <KernelFinalAnswerInput
            id={inputId}
            label={slotLabel}
            value={ctx.value}
            disabled={ctx.disabled}
            onChange={ctx.onChange}
            placeholder="填写最终答案（如计算结果）"
            inkAnchor={ctx.item ? questionInkAnchor(ctx.item, 'slot', ctx.slot.slotId) : undefined}
          />
        </div>
      );
    },
  });

  return registry;
}
