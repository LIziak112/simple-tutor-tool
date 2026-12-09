/**
 * OwnClass v3 触感槽位输入渲染器注册表（`createReactSlotInputRegistry`）
 *
 * - 对齐 `@tutor/contract` 权威题型：`multi`、`choice`、`judge`、`fill`、`response`、`solve`、`apply`、`find-error`。
 * - 题干已含 `[[...]]` 原位挖空的 `fill` 题自动隐藏底部重复填空框；无原位挖空的 `fill` 题与解答题最终结论槽接入 `KernelFinalAnswerInput`（支持本地零 CDN `MathLive` 公式键盘）。
 * - 含 `ownclass.ink` 的手写/解答题在最终结论下方默认展开 `KernelFormalInkWorkspace`。
 */
import {
  optionIndexToLetter,
  SlotInputRegistry,
  type PublicItemDto,
  type PublicRunSpec,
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
      return;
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

export interface OwnClassSlotInputContext extends SlotInputRenderContext {
  readonly meta: SlotInputRenderContext['meta'] & {
    readonly matching?: MatchingInput | undefined;
    readonly inlineBlankCount?: number | undefined;
    readonly formalInk?: FormalInkSlotMountProps | undefined;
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
        const sortedPairs = [...nextPairs].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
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

  // 1. 单选题触感选项卡片
  registry.register({
    id: 'ownclass.input.choice',
    priority: 100,
    matches: (ctx) =>
      (ctx.meta.questionType === 'choice' ||
        ctx.meta.questionType === 'single-choice') &&
      ctx.meta.options.length > 0,
    render: (ctx) => {
      const selected = ctx.value.trim().toUpperCase();
      const groupName = `choice-${ctx.nodeId}-${ctx.slot.slotId}`;
      return (
        <fieldset className="space-y-2">
          <legend className="sr-only">题目 {ctx.nodeId} 单选题选项</legend>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {ctx.meta.options.map((optText, idx) => {
              const letter = optionIndexToLetter(idx);
              const active = selected === letter;
              return (
                <label
                  key={`${groupName}:${letter}`}
                  data-question-ink-anchor={ctx.item ? optionInkAnchor(ctx.item, ctx.meta.options, idx) : undefined}
                  className={`group flex min-h-[50px] cursor-pointer items-start gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors focus-within:ring-2 focus-within:ring-ring/35 ${
                    ctx.disabled ? 'cursor-not-allowed opacity-60' : ''
                  } ${
                    active
                      ? 'border-primary bg-[var(--surface-selected)] shadow-2xs'
                      : 'border-[var(--border-control)] bg-card hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]'
                  }`}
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
                  <span
                    aria-hidden="true"
                    className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md text-xs font-semibold transition-colors ${
                      active
                        ? 'bg-primary text-primary-foreground'
                        : 'border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground group-hover:text-foreground'
                    }`}
                  >
                    {letter}
                  </span>
                  <div className="min-w-0 flex-1 text-sm leading-relaxed text-foreground">
                    <RichMarkdown source={optText} />
                  </div>
                </label>
              );
            })}
          </div>
        </fieldset>
      );
    },
  });

  // 2. 多选题触感选项卡片
  registry.register({
    id: 'ownclass.input.multi-choice',
    priority: 100,
    matches: (ctx) =>
      (ctx.meta.questionType === 'multi' ||
        ctx.meta.questionType === 'multi-choice' ||
        ctx.meta.questionType === 'multiple-choice') &&
      ctx.meta.options.length > 0,
    render: (ctx) => {
      const selectedSet = new Set(
        ctx.value
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean)
      );
      return (
        <fieldset className="space-y-2">
          <legend className="text-[11px] font-medium tracking-wide text-muted-foreground">
            多选题 · 可选择多项
          </legend>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {ctx.meta.options.map((optText, idx) => {
              const letter = optionIndexToLetter(idx);
              const active = selectedSet.has(letter);
              return (
                <label
                  key={`${ctx.nodeId}:${ctx.slot.slotId}:${letter}`}
                  data-question-ink-anchor={ctx.item ? optionInkAnchor(ctx.item, ctx.meta.options, idx) : undefined}
                  className={`group flex min-h-[50px] cursor-pointer items-start gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors focus-within:ring-2 focus-within:ring-ring/35 ${
                    ctx.disabled ? 'cursor-not-allowed opacity-60' : ''
                  } ${
                    active
                      ? 'border-primary bg-[var(--surface-selected)] shadow-2xs'
                      : 'border-[var(--border-control)] bg-card hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]'
                  }`}
                >
                  <input
                    type="checkbox"
                    value={letter}
                    checked={active}
                    disabled={ctx.disabled}
                    onChange={() =>
                      ctx.onChange(toggleMultiChoiceValue(ctx.value, letter))
                    }
                    className="sr-only"
                  />
                  <span
                    aria-hidden="true"
                    className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md text-xs font-semibold transition-colors ${
                      active
                        ? 'bg-primary text-primary-foreground'
                        : 'border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground group-hover:text-foreground'
                    }`}
                  >
                    {letter}
                  </span>
                  <div className="min-w-0 flex-1 text-sm leading-relaxed text-foreground">
                    <RichMarkdown source={optText} />
                  </div>
                </label>
              );
            })}
          </div>
        </fieldset>
      );
    },
  });

  // 3. 判断题触感选项卡片
  registry.register({
    id: 'ownclass.input.judge',
    priority: 100,
    matches: (ctx) =>
      ctx.meta.questionType === 'judge' ||
      ctx.meta.questionType === 'true-false',
    render: (ctx) => {
      const normalized = ctx.value.trim().toLowerCase();
      const groupName = `judge-${ctx.nodeId}-${ctx.slot.slotId}`;
      const choices = [
        { val: 'true', label: '正确', symbol: '✓' },
        { val: 'false', label: '错误', symbol: '✕' },
      ] as const;
      return (
        <fieldset className="max-w-md">
          <legend className="sr-only">题目 {ctx.nodeId} 判断题</legend>
          <div className="grid grid-cols-2 gap-3">
            {choices.map((c) => {
              const active = normalized === c.val;
              return (
                <label
                  key={c.val}
                  data-question-ink-anchor={ctx.item ? questionInkAnchor(ctx.item, 'option', c.val) : undefined}
                  className={`flex min-h-[46px] cursor-pointer items-center justify-center gap-2 rounded-xl border px-4 text-sm font-medium transition-colors focus-within:ring-2 focus-within:ring-ring/35 ${
                    ctx.disabled ? 'cursor-not-allowed opacity-60' : ''
                  } ${
                    active
                      ? 'border-primary bg-[var(--surface-selected)] text-foreground shadow-2xs'
                      : 'border-[var(--border-control)] bg-card text-muted-foreground hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:text-foreground'
                  }`}
                >
                  <input
                    type="radio"
                    name={groupName}
                    value={c.val}
                    checked={active}
                    disabled={ctx.disabled}
                    onChange={() => ctx.onChange(c.val)}
                    className="sr-only"
                  />
                  <span aria-hidden="true" className="text-base">
                    {c.symbol}
                  </span>
                  <span>{c.label}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
      );
    },
  });

  // 4. 填空题：题干已含 `[[...]]` 原位挖空时隐藏底部重复框；无原位挖空时保留底部输入并支持公式键盘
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
          placeholder="输入填空答案（支持随手写或切换公式键盘）"
          inkAnchor={ctx.item ? questionInkAnchor(ctx.item, 'slot', ctx.slot.slotId) : undefined}
        />
      );
    },
  });

  // 5. 解答/简答/应用/纠错作答区：最终结论槽接入 KernelFinalAnswerInput，并在下方默认展开正式手写答题纸
  registry.register({
    id: 'ownclass.input.long-text',
    priority: 80,
    matches: (ctx) => LONG_TEXT_TYPES.has(ctx.meta.questionType),
    render: (ctx: OwnClassSlotInputContext) => {
      const inputId = `slot-${ctx.nodeId}-${ctx.slot.slotId}`;
      const hintId = `${inputId}-hint`;
      const charCount = ctx.value.trim().length;
      const isHandwrittenFinal = FINAL_ANSWER_HANDWRITTEN_TYPES.has(ctx.meta.questionType);
      const rangeHint =
        ctx.meta.wordMin !== undefined && ctx.meta.wordMax !== undefined
          ? `建议 ${ctx.meta.wordMin}–${ctx.meta.wordMax} 字`
          : ctx.meta.wordMin !== undefined
            ? `不少于 ${ctx.meta.wordMin} 字`
            : ctx.meta.wordMax !== undefined
              ? `不超过 ${ctx.meta.wordMax} 字`
              : null;
      const hintText = `已输入 ${charCount} 字${rangeHint ? ` · ${rangeHint}` : ''}`;

      return (
        <div className="space-y-3">
          <KernelFinalAnswerInput
            id={inputId}
            label={isHandwrittenFinal ? '最终答案（完整推导过程可在下方正式手写区书写）' : '文字结论 / 作答区'}
            value={ctx.value}
            disabled={ctx.disabled}
            onChange={ctx.onChange}
            hintId={hintId}
            hintText={hintText}
            multiline
            rows={isHandwrittenFinal ? 2 : 3}
            placeholder={
              isHandwrittenFinal
                ? '填写最终结论（如 3/2 或 x = 2），也可切换公式键盘输入'
                : '在此输入文字结论（下方正式手写区可直接落笔书写过程）…'
            }
            inkAnchor={ctx.item ? questionInkAnchor(ctx.item, 'slot', ctx.slot.slotId) : undefined}
          />
          {ctx.meta.formalInk ? (
            <KernelFormalInkWorkspace {...ctx.meta.formalInk} />
          ) : null}
        </div>
      );
    },
  });

  // 6. 标量兜底输入区（支持切换公式键盘，若槽位绑定 ownclass.ink 同样默认展开正式手写区）
  registry.register({
    id: 'ownclass.input.scalar-fallback',
    priority: 0,
    matches: () => true,
    render: (ctx: OwnClassSlotInputContext) => {
      const inputId = `slot-${ctx.nodeId}-${ctx.slot.slotId}`;
      const slotLabel =
        ctx.slot.slotId === 'response'
          ? '填写答案'
          : `填写答案（${ctx.slot.slotId}）`;
      return (
        <div className="space-y-3">
          <KernelFinalAnswerInput
            id={inputId}
            label={slotLabel}
            value={ctx.value}
            disabled={ctx.disabled}
            onChange={ctx.onChange}
            placeholder="输入数值、表达式或简短答案（如 0.5、1/2）"
            inkAnchor={ctx.item ? questionInkAnchor(ctx.item, 'slot', ctx.slot.slotId) : undefined}
          />
          {ctx.meta.formalInk ? (
            <KernelFormalInkWorkspace {...ctx.meta.formalInk} />
          ) : null}
        </div>
      );
    },
  });

  return registry;
}
