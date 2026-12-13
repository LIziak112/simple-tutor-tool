/**
 * 复盘卡片离线 2D Canvas 排版、`#F1EFE9` 纸面矢量笔迹绘制与 `<= 4096px` 多页切片渲染器（`B-D5` / `C-M5` / `A-M3`）。
 */
import type { ReviewCardInkPanel } from './review-card-ink-and-math.js';

export const REVIEW_CARD_WIDTH = 760;
export const REVIEW_CARD_PADDING = 40;
export const REVIEW_CARD_MAX_CANVAS_HEIGHT_PX = 4096;
export const REVIEW_PAPER_SURFACE_HEX = '#F1EFE9';
const SECTION_GAP = 16;
const LINE_HEIGHT = 23;
const HEADER_FIRST_HEIGHT = 64;
const HEADER_CONT_HEIGHT = 42;
const FOOTER_HEIGHT = 34;
const SYSTEM_FONT = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';

function measureLineWidth(ctx: CanvasRenderingContext2D, text: string): number {
  const measured = ctx.measureText(text).width;
  if (Number.isFinite(measured) && measured > 0) return measured;
  let fallback = 0;
  for (const ch of text) fallback += ch.charCodeAt(0) > 255 ? 15 : 8.5;
  return fallback;
}

/** 完整多段落折行（零行数硬截断，保留空行分段） */
export function wrapFullParagraphLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const cleaned = text.trim();
  if (!cleaned) return ['—'];
  const lines: string[] = [];
  for (const para of cleaned.split('\n')) {
    if (para.trim().length === 0) {
      if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
      continue;
    }
    let current = '';
    for (const ch of para) {
      const candidate = current + ch;
      if (measureLineWidth(ctx, candidate) > maxWidth && current.length > 0) {
        lines.push(current);
        current = ch;
      } else {
        current = candidate;
      }
    }
    if (current.length > 0) lines.push(current);
  }
  return lines.length > 0 ? lines : ['—'];
}

export interface ReviewCardSectionSpec {
  readonly kind: 'text';
  readonly label: string;
  readonly accent: string;
  readonly bg: string;
  readonly lines: readonly string[];
}

export interface ReviewCardInkSliceSpec {
  readonly kind: 'ink';
  readonly label: string;
  readonly accent: string;
  readonly panel: ReviewCardInkPanel;
  readonly logicalSliceStartY: number;
  readonly logicalSliceHeight: number;
  readonly renderedHeight: number;
}

type PageBlockItem = ReviewCardSectionSpec | ReviewCardInkSliceSpec;

export interface ReviewCardPagePlan {
  readonly pageIndex: number;
  readonly totalPages: number;
  readonly logicalHeight: number;
  readonly pixelHeight: number;
  readonly blocks: readonly PageBlockItem[];
}

function blockHeightOf(block: PageBlockItem): number {
  return block.kind === 'text' ? 40 + block.lines.length * LINE_HEIGHT : 44 + block.renderedHeight;
}

export function planReviewCardPages(input: {
  readonly sections: readonly ReviewCardSectionSpec[];
  readonly inkPanels: readonly ReviewCardInkPanel[];
  readonly dpr: number;
  readonly maxCanvasHeightPx: number;
}): ReviewCardPagePlan[] {
  const innerWidth = REVIEW_CARD_WIDTH - REVIEW_CARD_PADDING * 2;
  const inkRenderWidth = innerWidth - 32;
  const clampedMaxPx = Math.min(REVIEW_CARD_MAX_CANVAS_HEIGHT_PX, Math.max(600, input.maxCanvasHeightPx));
  const maxLogicalHeight = Math.max(420, Math.floor(clampedMaxPx / input.dpr));

  const pagesBlocks: PageBlockItem[][] = [[]];
  const currentAvail = (pageIdx: number): number => {
    const headerH = pageIdx === 0 ? HEADER_FIRST_HEIGHT : HEADER_CONT_HEIGHT;
    const used = (pagesBlocks[pageIdx] ?? []).reduce((s, b) => s + blockHeightOf(b) + SECTION_GAP, 0);
    return maxLogicalHeight - REVIEW_CARD_PADDING * 2 - headerH - FOOTER_HEIGHT - used;
  };

  for (const sec of input.sections) {
    let remainingLines = [...sec.lines];
    let isCont = false;
    while (remainingLines.length > 0) {
      let pageIdx = pagesBlocks.length - 1;
      let avail = currentAvail(pageIdx);
      if ((pagesBlocks[pageIdx]?.length ?? 0) > 0 && avail < 40 + LINE_HEIGHT + SECTION_GAP) {
        pagesBlocks.push([]);
        pageIdx = pagesBlocks.length - 1;
        avail = currentAvail(pageIdx);
      }
      const maxFit = Math.max(1, Math.floor((avail - 40 - SECTION_GAP) / LINE_HEIGHT));
      pagesBlocks[pageIdx]!.push({
        kind: 'text',
        label: isCont ? `${sec.label}（续）` : sec.label,
        accent: sec.accent,
        bg: sec.bg,
        lines: remainingLines.slice(0, maxFit),
      });
      remainingLines = remainingLines.slice(maxFit);
      isCont = true;
    }
  }

  for (const panel of input.inkPanels) {
    const scale = inkRenderWidth / Math.max(1, panel.logicalWidth);
    let cursorY = 0;
    let sliceIdx = 0;
    while (cursorY < panel.logicalHeight) {
      let pageIdx = pagesBlocks.length - 1;
      let avail = currentAvail(pageIdx);
      if ((pagesBlocks[pageIdx]?.length ?? 0) > 0 && avail < 44 + 120 + SECTION_GAP) {
        pagesBlocks.push([]);
        pageIdx = pagesBlocks.length - 1;
        avail = currentAvail(pageIdx);
      }
      const maxRenderedH = Math.max(120, avail - 44 - SECTION_GAP);
      const remLogical = panel.logicalHeight - cursorY;
      const renderedSliceH = Math.min(Math.ceil(remLogical * scale), maxRenderedH);
      const logicalSliceH = Math.min(remLogical, renderedSliceH / scale);
      pagesBlocks[pageIdx]!.push({
        kind: 'ink',
        label: sliceIdx > 0 ? `${panel.label}（续 ${sliceIdx + 1}）` : `${panel.label}（${panel.strokes.length} 笔）`,
        accent: '#64748b',
        panel,
        logicalSliceStartY: cursorY,
        logicalSliceHeight: logicalSliceH,
        renderedHeight: Math.round(logicalSliceH * scale),
      });
      cursorY += logicalSliceH;
      sliceIdx += 1;
    }
  }

  const totalPages = pagesBlocks.length;
  return pagesBlocks.map((blocks, pageIndex) => {
    const headerH = pageIndex === 0 ? HEADER_FIRST_HEIGHT : HEADER_CONT_HEIGHT;
    const contentH = blocks.reduce((sum, b) => sum + blockHeightOf(b) + SECTION_GAP, 0);
    const logicalHeight = Math.min(maxLogicalHeight, REVIEW_CARD_PADDING * 2 + headerH + contentH + FOOTER_HEIGHT);
    const pixelHeight = Math.min(clampedMaxPx, Math.round(logicalHeight * input.dpr));
    return { pageIndex, totalPages, logicalHeight, pixelHeight, blocks };
  });
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0 || typeof atob !== 'function') return null;
  try {
    const bin = atob(dataUrl.slice(commaIdx + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: 'image/png' });
  } catch {
    return null;
  }
}

async function exportCanvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  if (typeof canvas.toBlob === 'function') {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
    if (blob) return blob;
  }
  return typeof canvas.toDataURL === 'function' ? dataUrlToBlob(canvas.toDataURL('image/png')) : null;
}

function paintInkSlice(
  ctx: CanvasRenderingContext2D,
  slice: ReviewCardInkSliceSpec,
  x: number,
  y: number,
  width: number,
): void {
  const boxHeight = 44 + slice.renderedHeight;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(x, y, width, boxHeight);
  ctx.fillStyle = slice.accent;
  ctx.fillRect(x, y, 4, boxHeight);
  ctx.font = `600 13px ${SYSTEM_FONT}`;
  ctx.fillText(slice.label, x + 16, y + 22);

  const paperX = x + 16;
  const paperY = y + 32;
  const paperW = width - 32;
  const paperH = slice.renderedHeight;

  ctx.save();
  ctx.fillStyle = REVIEW_PAPER_SURFACE_HEX;
  ctx.fillRect(paperX, paperY, paperW, paperH);
  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = 1;
  ctx.strokeRect(paperX, paperY, paperW, paperH);
  ctx.beginPath();
  ctx.rect(paperX, paperY, paperW, paperH);
  ctx.clip();

  ctx.fillStyle = 'rgba(15, 23, 42, 0.10)';
  for (let gx = paperX + 20; gx < paperX + paperW; gx += 24) {
    for (let gy = paperY + 20; gy < paperY + paperH; gy += 24) {
      ctx.fillRect(gx, gy, 1.2, 1.2);
    }
  }

  const scale = paperW / Math.max(1, slice.panel.logicalWidth);
  for (const stroke of slice.panel.strokes) {
    if (stroke.points.length === 0) continue;
    ctx.save();
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = Math.max(1, stroke.weight * scale);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = stroke.tool === 'highlighter' ? 0.35 : 1;
    ctx.beginPath();
    const p0 = stroke.points[0]!;
    ctx.moveTo(paperX + p0.x * scale, paperY + (p0.y - slice.logicalSliceStartY) * scale);
    if (stroke.points.length === 1) {
      ctx.lineTo(paperX + p0.x * scale + 0.5, paperY + (p0.y - slice.logicalSliceStartY) * scale + 0.5);
    } else {
      for (let i = 1; i < stroke.points.length; i += 1) {
        const pt = stroke.points[i]!;
        ctx.lineTo(paperX + pt.x * scale, paperY + (pt.y - slice.logicalSliceStartY) * scale);
      }
    }
    ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}

export async function renderPlannedPagesToBlobs(params: {
  readonly plans: readonly ReviewCardPagePlan[];
  readonly dpr: number;
  readonly headerTitle: string;
  readonly statusSubtitle: string;
  readonly dateIso: string;
}): Promise<Blob[]> {
  if (typeof document === 'undefined') return [];
  const innerWidth = REVIEW_CARD_WIDTH - REVIEW_CARD_PADDING * 2;
  const blobs: Blob[] = [];

  for (const plan of params.plans) {
    const canvas = document.createElement('canvas');
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) return [];
      canvas.width = Math.round(REVIEW_CARD_WIDTH * params.dpr);
      canvas.height = plan.pixelHeight;
      ctx.scale(params.dpr, plan.pixelHeight / Math.max(1, plan.logicalHeight));

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, REVIEW_CARD_WIDTH, plan.logicalHeight);
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 2;
      ctx.strokeRect(1, 1, REVIEW_CARD_WIDTH - 2, plan.logicalHeight - 2);

      let cursorY = REVIEW_CARD_PADDING;
      if (plan.pageIndex === 0) {
        ctx.fillStyle = '#0f172a';
        ctx.font = `700 22px ${SYSTEM_FONT}`;
        ctx.fillText(params.headerTitle, REVIEW_CARD_PADDING, cursorY + 24);
        ctx.fillStyle = '#64748b';
        ctx.font = `400 13px ${SYSTEM_FONT}`;
        const suffix = plan.totalPages > 1 ? ` · 第 1 / ${plan.totalPages} 页` : '';
        ctx.fillText(`${params.statusSubtitle}${suffix}`, REVIEW_CARD_PADDING, cursorY + 48);
        cursorY += HEADER_FIRST_HEIGHT;
      } else {
        ctx.fillStyle = '#334155';
        ctx.font = `600 15px ${SYSTEM_FONT}`;
        ctx.fillText(`${params.headerTitle}（第 ${plan.pageIndex + 1} / ${plan.totalPages} 页）`, REVIEW_CARD_PADDING, cursorY + 22);
        cursorY += HEADER_CONT_HEIGHT;
      }

      for (const block of plan.blocks) {
        if (block.kind === 'text') {
          const boxHeight = 40 + block.lines.length * LINE_HEIGHT;
          ctx.fillStyle = block.bg;
          ctx.fillRect(REVIEW_CARD_PADDING, cursorY, innerWidth, boxHeight);
          ctx.fillStyle = block.accent;
          ctx.fillRect(REVIEW_CARD_PADDING, cursorY, 4, boxHeight);
          ctx.font = `600 13px ${SYSTEM_FONT}`;
          ctx.fillText(block.label, REVIEW_CARD_PADDING + 16, cursorY + 22);
          ctx.fillStyle = '#0f172a';
          ctx.font = `400 15px ${SYSTEM_FONT}`;
          block.lines.forEach((line, idx) => {
            if (line.length > 0) ctx.fillText(line, REVIEW_CARD_PADDING + 16, cursorY + 46 + idx * LINE_HEIGHT);
          });
          cursorY += boxHeight + SECTION_GAP;
        } else {
          paintInkSlice(ctx, block, REVIEW_CARD_PADDING, cursorY, innerWidth);
          cursorY += 44 + block.renderedHeight + SECTION_GAP;
        }
      }

      ctx.fillStyle = '#94a3b8';
      ctx.font = `400 12px ${SYSTEM_FONT}`;
      const footerPage = plan.totalPages > 1 ? ` · 第 ${plan.pageIndex + 1}/${plan.totalPages} 页` : '';
      ctx.fillText(`OwnClass 复盘卡片 · 导出时间 ${params.dateIso}${footerPage}`, REVIEW_CARD_PADDING, cursorY + 18);

      const blob = await exportCanvasToPngBlob(canvas);
      if (!blob) return [];
      blobs.push(blob);
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  return blobs;
}
