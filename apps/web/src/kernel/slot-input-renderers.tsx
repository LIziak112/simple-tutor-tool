/**
 * OwnClass v3 Tactile Slot Input Renderers (`createReactSlotInputRegistry`)
 *
 * Hardened (Subagent #7 Remediation):
 * - Matches canonical `@tutor/contract` types: `multi`, `choice`, `judge`, `response`, `solve`, `apply`, `find-error`.
 * - Uses native `<input type="radio" className="sr-only" />` inside styled `<label>` cards for
 *   full WAI-ARIA arrow-key navigation & roving focus, plus `focus-within` / `focus-visible` rings.
 * - Proper `<label htmlFor={inputId}>` + `id={inputId}` + `aria-describedby` associations.
 * - Accurate placeholder distinction: final-answer cue for `solve`/`apply`/`find-error` vs prose cue for `response`.
 */
import type { ReactNode } from 'react';
import {
  SlotInputRegistry,
  optionIndexToLetter,
  toggleMultiChoiceValue,
} from '@ownclass/web-sdk';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';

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

const FINAL_ANSWER_HANDWRITTEN_TYPES = new Set(['solve', 'apply', 'find-error']);

export function createReactSlotInputRegistry(): SlotInputRegistry<ReactNode> {
  const registry = new SlotInputRegistry<ReactNode>();

  // 1. Single-Choice Tactile Option Cards (native radio inputs for full WAI-ARIA keyboard support)
  registry.register({
    id: 'ownclass.input.choice',
    priority: 100,
    matches: (ctx) =>
      (ctx.meta.questionType === 'choice' || ctx.meta.questionType === 'single-choice') &&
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
                  className={`group flex min-h-[52px] cursor-pointer items-start gap-3 rounded-xl border px-4 py-3 text-left transition-all focus-within:ring-2 focus-within:ring-primary focus-within:ring-offset-1 ${
                    ctx.disabled ? 'cursor-not-allowed opacity-60' : ''
                  } ${
                    active
                      ? 'border-primary bg-primary/[0.06] ring-1 ring-primary/30 shadow-xs'
                      : 'border-border/80 bg-background hover:border-foreground/30 hover:bg-muted/30'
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
                    className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-xs font-semibold transition-colors ${
                      active
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-muted text-muted-foreground group-hover:bg-foreground/10 group-hover:text-foreground'
                    }`}
                  >
                    {letter}
                  </span>
                  <div className="min-w-0 flex-1 text-sm leading-relaxed">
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

  // 2. Multi-Choice Tactile Option Cards (matches canonical `'multi'` + aliases)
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
          <legend className="text-[11px] font-medium tracking-wide text-muted-foreground">多选题 · 可选择多项</legend>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {ctx.meta.options.map((optText, idx) => {
              const letter = optionIndexToLetter(idx);
              const active = selectedSet.has(letter);
              return (
                <label
                  key={`${ctx.nodeId}:${ctx.slot.slotId}:${letter}`}
                  className={`group flex min-h-[52px] cursor-pointer items-start gap-3 rounded-xl border px-4 py-3 text-left transition-all focus-within:ring-2 focus-within:ring-primary focus-within:ring-offset-1 ${
                    ctx.disabled ? 'cursor-not-allowed opacity-60' : ''
                  } ${
                    active
                      ? 'border-primary bg-primary/[0.06] ring-1 ring-primary/30 shadow-xs'
                      : 'border-border/80 bg-background hover:border-foreground/30 hover:bg-muted/30'
                  }`}
                >
                  <input
                    type="checkbox"
                    value={letter}
                    checked={active}
                    disabled={ctx.disabled}
                    onChange={() => ctx.onChange(toggleMultiChoiceValue(ctx.value, letter))}
                    className="sr-only"
                  />
                  <span
                    aria-hidden="true"
                    className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-xs font-semibold transition-colors ${
                      active
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-muted text-muted-foreground group-hover:bg-foreground/10 group-hover:text-foreground'
                    }`}
                  >
                    {letter}
                  </span>
                  <div className="min-w-0 flex-1 text-sm leading-relaxed">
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

  // 3. True / False Judge Cards (native radio inputs)
  registry.register({
    id: 'ownclass.input.judge',
    priority: 100,
    matches: (ctx) => ctx.meta.questionType === 'judge' || ctx.meta.questionType === 'true-false',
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
                  className={`flex min-h-[48px] cursor-pointer items-center justify-center gap-2 rounded-xl border px-4 text-sm font-medium transition-all focus-within:ring-2 focus-within:ring-primary focus-within:ring-offset-1 ${
                    ctx.disabled ? 'cursor-not-allowed opacity-60' : ''
                  } ${
                    active
                      ? 'border-primary bg-primary/[0.06] text-foreground ring-1 ring-primary/30'
                      : 'border-border/80 bg-background text-muted-foreground hover:border-foreground/30 hover:text-foreground'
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
                  <span aria-hidden="true" className="text-base">{c.symbol}</span>
                  <span>{c.label}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
      );
    },
  });

  // 4. Long-Text / Response / Solve / Apply / Find-Error Editor
  registry.register({
    id: 'ownclass.input.long-text',
    priority: 80,
    matches: (ctx) => LONG_TEXT_TYPES.has(ctx.meta.questionType),
    render: (ctx) => {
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
      return (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <label htmlFor={inputId} className="font-medium">
              {isHandwrittenFinal ? '最终结论（详细推导请打开手写板）' : '文字作答区'}
            </label>
            <span id={hintId} className="tabular-nums">
              已输入 {charCount} 字{rangeHint ? ` · ${rangeHint}` : ''}
            </span>
          </div>
          <textarea
            id={inputId}
            aria-describedby={hintId}
            rows={isHandwrittenFinal ? 2 : 4}
            disabled={ctx.disabled}
            value={ctx.value}
            onChange={(e) => ctx.onChange(e.target.value)}
            placeholder={
              isHandwrittenFinal
                ? '仅填写最终答案（如 3/2 或 x = 2），推导过程请使用手写板'
                : '在此输入完整文字解答…'
            }
            className="w-full resize-y rounded-xl border border-border/80 bg-background px-4 py-3 text-sm leading-relaxed transition-colors placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/15 disabled:opacity-60"
          />
        </div>
      );
    },
  });

  // 5. Refined Fill / Numeric Scalar Fallback
  registry.register({
    id: 'ownclass.input.scalar-fallback',
    priority: 0,
    matches: () => true,
    render: (ctx) => {
      const inputId = `slot-${ctx.nodeId}-${ctx.slot.slotId}`;
      return (
        <div className="space-y-1.5">
          <label htmlFor={inputId} className="block text-[11px] font-medium text-muted-foreground">
            填写答案（槽位 {ctx.slot.slotId}）
          </label>
          <input
            id={inputId}
            type="text"
            disabled={ctx.disabled}
            value={ctx.value}
            onChange={(e) => ctx.onChange(e.target.value)}
            placeholder="输入数值、表达式或简短答案（如 0.5 / 1/2 / A）"
            className="min-h-[44px] w-full rounded-xl border border-border/80 bg-background px-4 py-2 text-sm transition-colors placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/15 disabled:opacity-60"
          />
        </div>
      );
    },
  });

  return registry;
}
