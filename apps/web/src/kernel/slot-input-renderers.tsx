import {
  decodeMatchingAnswerScalar,
  encodeMatchingAnswerScalar,
  optionIndexToLetter,
  SlotInputRegistry,
  toggleMultiChoiceValue,
} from '@ownclass/web-sdk';
import type { ReactNode } from 'react';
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

const FINAL_ANSWER_HANDWRITTEN_TYPES = new Set([
  'solve',
  'apply',
  'find-error',
]);

function summarizePlainPreview(md: string, maxChars = 68): string {
  const oneLine = md.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, maxChars - 1)}…`;
}

export function createReactSlotInputRegistry(): SlotInputRegistry<ReactNode> {
  const registry = new SlotInputRegistry<ReactNode>();

  registry.register({
    id: 'ownclass.input.matching',
    priority: 110,
    matches: (ctx) =>
      ctx.meta.questionType === 'matching' &&
      ctx.meta.matchingOptions.length > 0 &&
      ctx.meta.matchingSlots.length > 0,
    render: (ctx) => {
      const pairs = decodeMatchingAnswerScalar(ctx.value);
      const { matchingSlots, matchingOptions, matchingAllowRepeat } = ctx.meta;
      const optionById = new Map(matchingOptions.map((o, idx) => [o.id, { ...o, letter: optionIndexToLetter(idx) }]));
      const slotOrdinalById = new Map(matchingSlots.map((s) => [s.id, s.ordinal]));

      const assignedSlotsByOptionId = new Map<string, string[]>();
      for (const s of matchingSlots) {
        const chosen = pairs[s.id];
        if (chosen && optionById.has(chosen)) {
          const list = assignedSlotsByOptionId.get(chosen) ?? [];
          list.push(s.id);
          assignedSlotsByOptionId.set(chosen, list);
        }
      }

      const filledCount = matchingSlots.filter((s) => {
        const chosen = pairs[s.id];
        return Boolean(chosen && optionById.has(chosen));
      }).length;

      const handleSelectSlot = (targetSlotId: string, nextOptionId: string) => {
        const nextPairs: Record<string, string> = { ...pairs };
        if (!nextOptionId) {
          delete nextPairs[targetSlotId];
        } else {
          if (!matchingAllowRepeat) {
            for (const [existingSlot, existingOpt] of Object.entries(nextPairs)) {
              if (existingSlot !== targetSlotId && existingOpt === nextOptionId) {
                delete nextPairs[existingSlot];
              }
            }
          }
          nextPairs[targetSlotId] = nextOptionId;
        }
        ctx.onChange(encodeMatchingAnswerScalar(nextPairs));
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
                    className="rounded-md border border-[var(--border-control)] bg-card px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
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
                const chosenId = pairs[mSlot.id] ?? '';
                const chosenMeta = chosenId ? optionById.get(chosenId) : undefined;

                return (
                  <div
                    key={mSlot.id}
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
                        className="min-h-10 max-md:min-h-11 min-w-0 flex-1 rounded-lg border border-[var(--border-control)] bg-card px-3 py-1.5 text-sm text-foreground shadow-2xs transition-colors focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/30 disabled:opacity-60"
                      >
                        <option value="">— 请选择候选项 —</option>
                        {matchingOptions.map((opt, idx) => {
                          const letter = optionIndexToLetter(idx);
                          const boundSlots = assignedSlotsByOptionId.get(opt.id) ?? [];
                          const occupiedByOther =
                            !matchingAllowRepeat &&
                            boundSlots.some((sid) => sid !== mSlot.id);
                          const otherSlotOrdinal = occupiedByOther
                            ? slotOrdinalById.get(boundSlots.find((sid) => sid !== mSlot.id)!)
                            : undefined;
                          const suffix = occupiedByOther
                            ? `（已选入第 ${otherSlotOrdinal ?? ''} 空）`
                            : '';
                          return (
                            <option
                              key={opt.id}
                              value={opt.id}
                              disabled={occupiedByOther}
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
                          className="min-h-9 max-md:min-h-11 shrink-0 rounded-lg border border-[var(--border-control)] bg-card px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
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

  registry.register({
    id: 'ownclass.input.long-text',
    priority: 80,
    matches: (ctx) => LONG_TEXT_TYPES.has(ctx.meta.questionType),
    render: (ctx) => {
      const inputId = `slot-${ctx.nodeId}-${ctx.slot.slotId}`;
      const hintId = `${inputId}-hint`;
      const charCount = ctx.value.trim().length;
      const isHandwrittenFinal = FINAL_ANSWER_HANDWRITTEN_TYPES.has(
        ctx.meta.questionType
      );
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
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <label htmlFor={inputId} className="min-w-0 font-medium text-foreground">
              {isHandwrittenFinal
                ? '最终答案（推导过程请展开「手写作答」）'
                : '文字作答区'}
            </label>
            <span id={hintId} className="shrink-0 whitespace-nowrap tabular-nums">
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
                ? '填写最终结论（如 3/2 或 x = 2），完整过程可在手写板书写'
                : '在此输入完整文字解答…'
            }
            className="w-full resize-y rounded-xl border border-[var(--border-control)] bg-card px-3.5 py-2.5 text-sm leading-relaxed text-foreground shadow-2xs transition-colors placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/25 disabled:opacity-60"
          />
        </div>
      );
    },
  });

  registry.register({
    id: 'ownclass.input.scalar-fallback',
    priority: 0,
    matches: () => true,
    render: (ctx) => {
      const inputId = `slot-${ctx.nodeId}-${ctx.slot.slotId}`;
      const slotLabel =
        ctx.slot.slotId === 'response'
          ? '填写答案'
          : `填写答案（${ctx.slot.slotId}）`;
      return (
        <div className="space-y-1.5">
          <label
            htmlFor={inputId}
            className="block text-xs font-medium text-foreground"
          >
            {slotLabel}
          </label>
          <input
            id={inputId}
            type="text"
            disabled={ctx.disabled}
            value={ctx.value}
            onChange={(e) => ctx.onChange(e.target.value)}
            placeholder="输入数值、表达式或简短答案（如 0.5、1/2）"
            className="min-h-[42px] max-md:min-h-11 w-full rounded-xl border border-[var(--border-control)] bg-card px-3.5 py-2 text-sm text-foreground shadow-2xs transition-colors placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/25 disabled:opacity-60"
          />
        </div>
      );
    },
  });

  return registry;
}
