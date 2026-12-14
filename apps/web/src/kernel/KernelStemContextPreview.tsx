/**
 * 全屏手写与独立演草纸的结构化题干对照视图（`C-D1`）：
 * - 完整展示题干正文、单选/多选格式化选项（`A. ...`）、配对题空位提示与候选项池、
 *   排序题候选项与已固定锚点项标记、以及开放论述题（`response`）字数范围要求；
 * - 严格只读取公开题面载荷（`PublicItem`），零未公布答案或解析剧透风险。
 */
import {
  optionIndexToLetter,
  type parseQuestionSlotMeta,
  type PublicRunSpec,
  type RunBootstrapData,
} from '@ownclass/web-sdk';
import { stripDuplicateChoiceOptionsFromStem } from '@tutor/md-dsl';
import type { ReactNode } from 'react';
import { DirectiveSessionProvider } from '@/features/markdown/directives/session-context';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { OPTION_CARD_TYPES } from './kernel-attempt-formatters.js';
import { readOrderingInput } from './OrderingSlotInput.js';
import { readMatchingInput } from './slot-input-renderers.js';

type SpecNode = PublicRunSpec['nodes'][number];
type PublicItem = RunBootstrapData['publicItems'][number];
type PublicItemMap = ReadonlyMap<string, PublicItem>;
type ParsedSlotMeta = ReturnType<typeof parseQuestionSlotMeta>;

function formatWordRangeHint(
  wordMin: number | undefined,
  wordMax: number | undefined,
): string | null {
  if (wordMin !== undefined && wordMax !== undefined) {
    return `字数要求：建议 ${wordMin}–${wordMax} 字`;
  }
  if (wordMin !== undefined) {
    return `字数要求：不少于 ${wordMin} 字`;
  }
  if (wordMax !== undefined) {
    return `字数要求：不超过 ${wordMax} 字`;
  }
  return null;
}

function readSlotPromptText(slot: unknown): string | null {
  if (typeof slot !== 'object' || slot === null || Array.isArray(slot)) return null;
  const rec = slot as Record<string, unknown>;
  const prompt: unknown = rec['prompt'] ?? rec['label'];
  return typeof prompt === 'string' && prompt.trim().length > 0 ? prompt.trim() : null;
}

export interface KernelStemContextPreviewProps {
  readonly stemItem: PublicItem | undefined;
  readonly primaryItem: PublicItem | undefined;
  readonly materialRefs: SpecNode['materialRefs'];
  readonly publicItems: PublicItemMap;
  readonly meta: ParsedSlotMeta;
  readonly renderReadonlyStemBlock: (item: PublicItem) => ReactNode;
}

export function KernelStemContextPreview({
  stemItem,
  primaryItem,
  materialRefs,
  publicItems,
  meta,
  renderReadonlyStemBlock,
}: KernelStemContextPreviewProps) {
  if (!stemItem && !primaryItem) return null;

  const hasChoiceOptions =
    OPTION_CARD_TYPES.has(meta.questionType) && meta.options.length > 0;
  const matching = readMatchingInput(primaryItem, materialRefs, publicItems);
  const ordering = readOrderingInput(primaryItem);
  const wordRangeHint =
    meta.questionType === 'response' || meta.wordMin !== undefined || meta.wordMax !== undefined
      ? formatWordRangeHint(meta.wordMin, meta.wordMax)
      : null;

  return (
    <div data-slot="stem-context-preview" className="space-y-3 text-sm leading-relaxed text-foreground">
      {stemItem ? (
        <DirectiveSessionProvider fill={null}>
          {renderReadonlyStemBlock(
            hasChoiceOptions &&
              meta.options.length >= 2 &&
              typeof stemItem.publicPayload === 'object' &&
              stemItem.publicPayload !== null &&
              !Array.isArray(stemItem.publicPayload) &&
              typeof (stemItem.publicPayload as Record<string, unknown>)['stemMd'] === 'string'
              ? {
                  ...stemItem,
                  publicPayload: {
                    ...(stemItem.publicPayload as Record<string, unknown>),
                    options: undefined,
                    stemMd: stripDuplicateChoiceOptionsFromStem(
                      (stemItem.publicPayload as Record<string, unknown>)['stemMd'] as string,
                      meta.options,
                    ),
                  },
                }
              : stemItem,
          )}
        </DirectiveSessionProvider>
      ) : null}

      {hasChoiceOptions ? (
        <ul aria-label="选择题选项对照" className="space-y-1.5 pl-1">
          {meta.options.map((optText, idx) => {
            const letter = optionIndexToLetter(idx);
            return (
              <li key={`${letter}-${idx}`} className="flex items-baseline gap-2">
                <span className="shrink-0 font-mono font-semibold text-foreground">
                  {letter}.
                </span>
                <div className="min-w-0 flex-1 [&_p]:my-0">
                  <RichMarkdown source={optText} />
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}

      {matching ? (
        <div
          aria-label="配对题空位与候选项对照"
          className="space-y-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40 p-3 text-xs"
        >
          {matching.slots.length > 0 ? (
            <div className="space-y-1">
              <p className="font-semibold text-foreground">
                待配对空位（共 {matching.slots.length} 空）
              </p>
              <ul className="flex flex-wrap gap-2">
                {matching.slots.map((mSlot) => {
                  const promptText = readSlotPromptText(mSlot);
                  return (
                    <li
                      key={mSlot.id}
                      className="rounded-md border border-[var(--border-hairline)] bg-card px-2 py-1 text-foreground"
                    >
                      <span className="font-medium tabular-nums">第 {mSlot.ordinal} 空</span>
                      {promptText ? <span>：{promptText}</span> : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
          {matching.pool.options.length > 0 ? (
            <div className="space-y-1">
              <p className="font-semibold text-foreground">
                候选项池（{matching.pool.allowRepeat ? '可重复选用' : '每项限选一次'}）
              </p>
              <ol className="space-y-1">
                {matching.pool.options.map((opt, idx) => {
                  const letter = optionIndexToLetter(idx);
                  return (
                    <li key={opt.id} className="flex items-baseline gap-2">
                      <span className="shrink-0 font-mono font-semibold text-foreground">
                        {letter}.
                      </span>
                      <div className="min-w-0 flex-1 [&_p]:my-0">
                        <RichMarkdown source={opt.text} />
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
          ) : null}
        </div>
      ) : null}

      {ordering?.orderingItems && ordering.orderingItems.length > 0 ? (
        <div
          aria-label="排序题候选项对照"
          className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40 p-3 text-xs"
        >
          <p className="font-semibold text-foreground">
            排序项列表
            {ordering.sortableCount !== undefined ? `（需排入 ${ordering.sortableCount} 项）` : ''}
          </p>
          <ul className="space-y-1.5">
            {ordering.orderingItems.map((item, idx) => (
              <li key={item.id} className="flex flex-wrap items-baseline gap-2">
                <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                  {idx + 1}.
                </span>
                {item.fixedPosition !== null ? (
                  <span className="shrink-0 rounded bg-[var(--surface-selected)] px-1.5 py-0.5 text-[11px] font-semibold text-primary tabular-nums">
                    已固定：第 {item.fixedPosition} 位
                  </span>
                ) : null}
                <div className="min-w-0 flex-1 [&_p]:my-0">
                  <RichMarkdown source={item.text} />
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {wordRangeHint ? (
        <p
          data-slot="stem-preview-word-range"
          className="text-xs font-medium text-muted-foreground"
        >
          {wordRangeHint}
        </p>
      ) : null}
    </div>
  );
}
