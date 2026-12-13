/**
 * Cohesive matching question slot input component and plain-text `<option>` preview normalizer.
 */
import { optionIndexToLetter, type PublicItemDto, type SlotInputRenderContext } from '@ownclass/web-sdk';
import {
  type MatchingOptionsStudent,
  type MatchingSlot,
  studentAnswerFromScalar,
} from '@tutor/contract';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { questionInkAnchor } from './question-ink-anchors.js';

export interface MatchingInput {
  readonly pool: MatchingOptionsStudent;
  readonly slots: readonly MatchingSlot[];
}

export interface MatchingSlotRenderContext extends SlotInputRenderContext {
  readonly item?: PublicItemDto | undefined;
  readonly meta: SlotInputRenderContext['meta'] & {
    readonly matching?: MatchingInput | undefined;
  };
}

const CURRENCY_TOKEN_RE = /^\$\d[\d,]*(?:\.\d+)?/;
const INLINE_CODE_SPAN_RE = /`+([^`\n]+?)`+/g;
const ESCAPED_PUNCT_RE = /\\([\\`*_~[\]()$])/g;
const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]/;

function findUnescapedDollar(text: string, fromIndex: number): number {
  let idx = fromIndex;
  while (idx < text.length) {
    if (text[idx] === '\n') return -1;
    if (text[idx] === '\\') {
      idx += 2;
      continue;
    }
    if (text[idx] === '$') return idx;
    idx += 1;
  }
  return -1;
}

function stripBasicMathPreservingCurrency(input: string): string {
  let text = input
    .replace(/\$\$([\s\S]+?)\$\$/g, '$1')
    .replace(/\\\(([\s\S]+?)\\\)/g, '$1')
    .replace(/\\\[([\s\S]+?)\\\]/g, '$1');

  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '$') {
      const curr = CURRENCY_TOKEN_RE.exec(text.slice(i));
      if (curr) {
        const after = i + curr[0].length;
        if (text[after] !== '$') {
          const nextDollar = findUnescapedDollar(text, after);
          const between = nextDollar >= 0 ? text.slice(after, nextDollar) : '';
          const afterNext = nextDollar >= 0 ? text[nextDollar + 1] : undefined;
          const isCurrency =
            nextDollar < 0 ||
            (afterNext !== undefined && /\d/.test(afterNext)) ||
            CJK_OR_FULLWIDTH_RE.test(between) ||
            /\b[a-zA-Z]{2,}\b/.test(between.replace(/\\[a-zA-Z]+/g, ''));
          if (isCurrency) {
            out += curr[0];
            i = after;
            continue;
          }
        }
      }
      const close = findUnescapedDollar(text, i + 1);
      if (close > i + 1) {
        out += text.slice(i + 1, close);
        i = close + 1;
        continue;
      }
    }
    out += text[i] ?? '';
    i += 1;
  }
  return out;
}

/**
 * Normalizes Markdown option source into single-line plain text for native `<option>` elements:
 * strips inline Markdown (`**bold**`, `*em*`, `` `code` ``, links, basic math delimiters)
 * while preserving currency `$` (e.g. `$19.99` to `$49.99`) and full-width spaces (`\u3000`).
 */
export function summarizePlainPreview(md: string, maxChars = 68): string {
  const stash: string[] = [];
  const hold = (val: string): string => {
    const idx = stash.push(val) - 1;
    return `\uE000${idx}\uE001`;
  };

  let working = md.replace(INLINE_CODE_SPAN_RE, (_m, inner: string) => hold(inner));
  working = working.replace(ESCAPED_PUNCT_RE, (_m, ch: string) => hold(ch));
  working = stripBasicMathPreservingCurrency(working);
  working = working
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '$1')
    .replace(/(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, '$1');

  working = working.replace(/\uE000(\d+)\uE001/g, (_m, idxStr: string) => stash[Number(idxStr)] ?? '');

  // Collapse only ASCII whitespace so full-width ideographic spaces (\u3000) remain intact.
  const oneLine = working
    .replace(/[ \t\r\n\f\v]+/g, ' ')
    .replace(/^[ \t\r\n\f\v]+|[ \t\r\n\f\v]+$/g, '');

  const chars = Array.from(oneLine);
  if (chars.length <= maxChars) return oneLine;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

export function MatchingSlotInput({ ctx }: { readonly ctx: MatchingSlotRenderContext }) {
  const matching = ctx.meta.matching;
  if (!matching || matching.slots.length === 0 || matching.pool.options.length === 0) {
    return (
      <p
        role="alert"
        data-slot-renderer="ownclass.input.matching-empty"
        className="rounded-xl border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-4 py-3 text-sm text-[var(--status-warning-fg)]"
      >
        当前配对题缺少可用的空位配置，暂无法作答，请联系老师检查题目与关联材料空位。
      </p>
    );
  }

  const {
    slots: matchingSlots,
    pool: { options: matchingOptions, allowRepeat: matchingAllowRepeat },
  } = matching;
  const answer = studentAnswerFromScalar('matching', ctx.value);
  const pairs = new Map(Object.entries(answer?.pairs ?? {}));
  const optionById = new Map(
    matchingOptions.map((o, idx) => [o.id, { ...o, letter: optionIndexToLetter(idx) }]),
  );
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
    ctx.onChange(
      sortedPairs.length
        ? JSON.stringify({ kind: 'matching', pairs: Object.fromEntries(sortedPairs) })
        : '',
    );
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
        <legend className="text-xs font-semibold text-foreground">逐空选择配对项</legend>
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
                      const otherSlot = matchingAllowRepeat
                        ? undefined
                        : boundSlots.find((id) => id !== mSlot.id);
                      const otherSlotOrdinal =
                        otherSlot === undefined ? undefined : slotOrdinalById.get(otherSlot);
                      const suffix =
                        otherSlotOrdinal === undefined ? '' : `（已选入第 ${otherSlotOrdinal} 空）`;
                      return (
                        <option key={opt.id} value={opt.id} disabled={otherSlot !== undefined}>
                          {letter}. {summarizePlainPreview(opt.text)}
                          {suffix}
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
}
