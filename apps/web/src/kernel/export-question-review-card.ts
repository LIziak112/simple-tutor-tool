/**
 * 单题复盘卡片本地高清白底 PNG 多页导出与剪贴板复制工具（`B-D5` / `C-M5` / `A-M3`）。
 */
import type { OwnClassKernelClient, ParsedQuestionMeta, PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import type { NoteDoc } from '@tutor/contract';
import { OPTION_CARD_TYPES } from './kernel-attempt-formatters.js';
import { readOrderingInput } from './OrderingSlotInput.js';
import {
  planReviewCardPages,
  REVIEW_CARD_MAX_CANVAS_HEIGHT_PX,
  REVIEW_CARD_PADDING,
  REVIEW_CARD_WIDTH,
  type ReviewCardPagePlan,
  type ReviewCardSectionSpec,
  renderPlannedPagesToBlobs,
  wrapFullParagraphLines,
} from './review-card-canvas-renderer.js';
import {
  collectAccountScopedReviewInkPanels,
  convertLatexCommandsToReadableText,
  formatMathMarkdownForReviewCard,
  type ReviewCardInkPanel,
  type ReviewCardVectorPoint,
  type ReviewCardVectorStroke,
  stripClosedDirectiveBlocksForReviewCard,
} from './review-card-ink-and-math.js';
import { readMatchingInput } from './slot-input-renderers.js';

export {
  collectAccountScopedReviewInkPanels,
  formatMathMarkdownForReviewCard,
  REVIEW_CARD_MAX_CANVAS_HEIGHT_PX,
  stripClosedDirectiveBlocksForReviewCard,
  type ReviewCardInkPanel,
  type ReviewCardPagePlan,
  type ReviewCardVectorPoint,
  type ReviewCardVectorStroke,
};

export interface QuestionReviewCardInput {
  readonly questionNo: number;
  readonly typeLabel: string;
  readonly stemMd: string;
  readonly structuredOptions?: readonly string[] | undefined;
  readonly studentAnswerText: string;
  readonly answersReleased?: boolean | undefined;
  readonly outcomeLabel?: string | null | undefined;
  readonly referenceAnswerText?: string | null | undefined;
  readonly solutionText?: string | null | undefined;
  readonly teacherCommentText?: string | null | undefined;
  readonly correctionNoteText?: string | null | undefined;
  readonly paperTitle?: string | null | undefined;
  readonly localScope?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly nodeId?: string | null | undefined;
  readonly slotIds?: readonly string[] | undefined;
  readonly sealedScratchDoc?: NoteDoc | null | undefined;
  readonly submittedInkRef?: { readonly driverId: string; readonly artifactId: string; readonly revision: number } | undefined;
  readonly client?: OwnClassKernelClient | undefined;
  readonly inkPanels?: readonly ReviewCardInkPanel[] | undefined;
  readonly maxPageHeightPx?: number | undefined;
  readonly pixelRatio?: number | undefined;
}

const SYSTEM_FONT = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';

export function buildStructuredReviewCardOptions(
  meta: ParsedQuestionMeta,
  primaryItem: RunBootstrapData['publicItems'][number] | undefined,
  materialRefs: PublicRunSpec['nodes'][number]['materialRefs'],
  publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>,
): string[] {
  if (OPTION_CARD_TYPES.has(meta.questionType) && meta.options.length > 0) {
    return meta.options.map((opt, idx) => `${String.fromCharCode(65 + idx)}. ${opt}`);
  }
  const matching = readMatchingInput(primaryItem, materialRefs, publicItems);
  if (matching) {
    return [
      ...matching.slots.map((s) => `配对第 ${s.ordinal} 空`),
      ...matching.pool.options.map((o) => `备选项 ${o.id}：${o.text}`),
    ];
  }
  const orderingItems = readOrderingInput(primaryItem)?.orderingItems;
  if (orderingItems && orderingItems.length > 0) {
    return orderingItems.map((it, idx) =>
      it.fixedPosition != null ? `${idx + 1}. ${it.text}（固定第 ${it.fixedPosition} 位）` : `• ${it.text}`,
    );
  }
  return [];
}

/** 将题面 Markdown / 填空槽位 / 行内公式简化为单行纯文本摘要 */
export function stripMarkdownForReviewCard(raw: string): string {
  if (!raw) return '';
  const ESCAPED_DOLLAR_TOKEN = '\uE002DLR\uE003';
  const cleaned = stripClosedDirectiveBlocksForReviewCard(raw, { stripSpoilers: true, stripFold: false })
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```\w*\n?|```/g, ' '))
    .replace(/(?<!\\)\\\$/g, ESCAPED_DOLLAR_TOKEN)
    .replace(/\$\$([\s\S]*?)\$\$/g, (_m, inner: string) => convertLatexCommandsToReadableText(inner, false))
    .replace(/\$([^$\n]+)\$/g, (_m, inner: string) => convertLatexCommandsToReadableText(inner, false))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[\[[^\]]*\]\]/g, '____');
  return convertLatexCommandsToReadableText(cleaned, false)
    .replace(/\uE002DLR\uE003/g, () => '$')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildReviewCardSections(
  ctx: CanvasRenderingContext2D,
  input: QuestionReviewCardInput,
  bodyMaxWidth: number,
): ReviewCardSectionSpec[] {
  const released = input.answersReleased !== false;
  const stemFormatOptions = { stripSpoilers: true, stripFold: !released };
  const stemFormatted = formatMathMarkdownForReviewCard(input.stemMd, stemFormatOptions);
  const optionLines = (input.structuredOptions ?? [])
    .map((opt) => formatMathMarkdownForReviewCard(opt, stemFormatOptions))
    .filter((opt) => opt.length > 0);
  const fullStemText =
    optionLines.length > 0 ? [stemFormatted, optionLines.join('\n')].filter(Boolean).join('\n\n') : stemFormatted;
  const safeOutcomeLabel = released ? (input.outcomeLabel?.trim() || null) : null;

  const sections: ReviewCardSectionSpec[] = [
    {
      kind: 'text',
      label: '题干内容',
      accent: '#334155',
      bg: '#f8fafc',
      lines: wrapFullParagraphLines(ctx, fullStemText, bodyMaxWidth),
    },
    {
      kind: 'text',
      label: safeOutcomeLabel ? `本人作答（${safeOutcomeLabel}）` : '本人作答',
      accent: safeOutcomeLabel ? '#b91c1c' : '#475569',
      bg: safeOutcomeLabel ? '#fef2f2' : '#f8fafc',
      lines: wrapFullParagraphLines(ctx, formatMathMarkdownForReviewCard(input.studentAnswerText, stemFormatOptions), bodyMaxWidth),
    },
  ];

  if (released && input.referenceAnswerText?.trim()) {
    sections.push({
      kind: 'text',
      label: '参考答案',
      accent: '#15803d',
      bg: '#f0fdf4',
      lines: wrapFullParagraphLines(
        ctx,
        formatMathMarkdownForReviewCard(input.referenceAnswerText, { stripSpoilers: false, stripFold: false }),
        bodyMaxWidth,
      ),
    });
  }

  if (released) {
    const solutionParts: string[] = [];
    if (input.solutionText?.trim()) {
      solutionParts.push(
        formatMathMarkdownForReviewCard(input.solutionText, { stripSpoilers: false, stripFold: false }),
      );
    }
    if (input.teacherCommentText?.trim()) {
      solutionParts.push(
        `教师评语：${formatMathMarkdownForReviewCard(input.teacherCommentText, { stripSpoilers: false, stripFold: false })}`,
      );
    }
    if (solutionParts.length > 0) {
      sections.push({
        kind: 'text',
        label: '解析与评语',
        accent: '#0369a1',
        bg: '#f0f9ff',
        lines: wrapFullParagraphLines(ctx, solutionParts.join('\n\n'), bodyMaxWidth),
      });
    }
  }

  if (input.correctionNoteText?.trim()) {
    sections.push({
      kind: 'text',
      label: '错因反思与订正笔记',
      accent: '#1d4ed8',
      bg: '#eff6ff',
      lines: wrapFullParagraphLines(
        ctx,
        formatMathMarkdownForReviewCard(input.correctionNoteText, { stripSpoilers: false, stripFold: false }),
        bodyMaxWidth,
      ),
    });
  }
  return sections;
}

export interface RenderedReviewCardResult {
  readonly blobs: readonly Blob[];
  readonly plans: readonly ReviewCardPagePlan[];
}

export async function renderQuestionReviewCardPagesWithPlan(
  input: QuestionReviewCardInput,
): Promise<RenderedReviewCardResult> {
  if (typeof document === 'undefined') return { blobs: [], plans: [] };
  const measureCanvas = document.createElement('canvas');
  let sections: ReviewCardSectionSpec[];
  try {
    const measureCtx = measureCanvas.getContext('2d');
    if (!measureCtx) return { blobs: [], plans: [] };
    measureCtx.font = `400 15px ${SYSTEM_FONT}`;
    sections = buildReviewCardSections(measureCtx, input, REVIEW_CARD_WIDTH - REVIEW_CARD_PADDING * 2 - 32);
  } finally {
    measureCanvas.width = 0;
    measureCanvas.height = 0;
  }

  const inkPanels = await collectAccountScopedReviewInkPanels({
    localScope: input.localScope,
    runId: input.runId,
    nodeId: input.nodeId,
    slotIds: input.slotIds,
    sealedScratchDoc: input.sealedScratchDoc,
    submittedInkRef: input.submittedInkRef,
    client: input.client,
    explicitPanels: input.inkPanels,
  });

  const dpr =
    input.pixelRatio !== undefined && Number.isFinite(input.pixelRatio) && input.pixelRatio > 0
      ? Math.min(2, Math.max(1, input.pixelRatio))
      : typeof window !== 'undefined'
        ? Math.min(2, Math.max(1, window.devicePixelRatio || 1))
        : 1;
  const maxCanvasHeightPx = Math.min(
    REVIEW_CARD_MAX_CANVAS_HEIGHT_PX,
    Math.max(600, input.maxPageHeightPx ?? REVIEW_CARD_MAX_CANVAS_HEIGHT_PX),
  );
  const plans = planReviewCardPages({ sections, inkPanels, dpr, maxCanvasHeightPx });

  const released = input.answersReleased !== false;
  const safeOutcomeLabel = released ? (input.outcomeLabel?.trim() || null) : null;
  const titlePrefix = input.paperTitle ? `${input.paperTitle} · ` : '';
  const headerTitle = `${titlePrefix}第 ${input.questionNo} 题（${input.typeLabel}）`;
  const statusSubtitle = safeOutcomeLabel
    ? `复盘状态：${safeOutcomeLabel}`
    : released
      ? '单题错因复盘卡'
      : '单题作答记录卡（答案待公布）';

  const blobs = await renderPlannedPagesToBlobs({
    plans, dpr, headerTitle, statusSubtitle, dateIso: new Date().toISOString().slice(0, 10),
  });
  return { blobs, plans };
}

export async function renderQuestionReviewCardPages(input: QuestionReviewCardInput): Promise<Blob[]> {
  const { blobs } = await renderQuestionReviewCardPagesWithPlan(input);
  return [...blobs];
}

export async function renderQuestionReviewCardBlob(input: QuestionReviewCardInput): Promise<Blob | null> {
  const pages = await renderQuestionReviewCardPages(input);
  return pages[0] ?? null;
}

export async function downloadQuestionReviewCardPages(
  input: QuestionReviewCardInput,
): Promise<{ readonly ok: boolean; readonly pageCount: number }> {
  const pages = await renderQuestionReviewCardPages(input);
  if (pages.length === 0 || typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return { ok: false, pageCount: 0 };
  }
  const urls: string[] = [];
  try {
    pages.forEach((blob, idx) => {
      const url = URL.createObjectURL(blob);
      urls.push(url);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download =
        pages.length === 1
          ? `question-${input.questionNo}-review-card.png`
          : `question-${input.questionNo}-review-card-p${idx + 1}.png`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    });
    return { ok: true, pageCount: pages.length };
  } finally {
    setTimeout(() => { for (const u of urls) URL.revokeObjectURL(u); }, 1000);
  }
}

export async function downloadQuestionReviewCardPng(input: QuestionReviewCardInput): Promise<boolean> {
  const res = await downloadQuestionReviewCardPages(input);
  return res.ok;
}

export interface CopyReviewCardClipboardResult {
  readonly ok: boolean;
  readonly pageCount: number;
  readonly reason?: 'clipboard_unsupported' | 'canvas_unavailable' | 'write_failed' | undefined;
}

export async function copyQuestionReviewCardPngToClipboard(
  input: QuestionReviewCardInput,
): Promise<CopyReviewCardClipboardResult> {
  if (
    typeof ClipboardItem === 'undefined' ||
    typeof navigator === 'undefined' ||
    typeof navigator.clipboard?.write !== 'function'
  ) {
    return { ok: false, pageCount: 0, reason: 'clipboard_unsupported' };
  }
  const pages = await renderQuestionReviewCardPages(input);
  const firstBlob = pages[0];
  if (!firstBlob) return { ok: false, pageCount: 0, reason: 'canvas_unavailable' };
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': firstBlob })]);
    return { ok: true, pageCount: pages.length };
  } catch {
    return { ok: false, pageCount: pages.length, reason: 'write_failed' };
  }
}

export function formatCopyReviewCardStatus(res: CopyReviewCardClipboardResult): string {
  if (res.ok) {
    return res.pageCount > 1
      ? `已复制第 1/${res.pageCount} 页复盘图到剪贴板（完整长卡请点击导出）`
      : '复盘图已复制到剪贴板';
  }
  if (res.reason === 'clipboard_unsupported') {
    return '当前浏览器暂不支持直接复制图片，请点击「导出复盘卡片」下载保存';
  }
  if (res.reason === 'canvas_unavailable') return '当前环境暂不支持离线画布导出';
  return '复制复盘图失败，请改用「导出复盘卡片」下载保存';
}
