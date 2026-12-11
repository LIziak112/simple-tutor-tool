/**
 * 单题复盘卡片本地高清白底 PNG 导出工具（原生离线 <canvas> 2D 绘制，零外部字体或 CDN 请求）。
 */

export interface QuestionReviewCardInput {
  readonly questionNo: number;
  readonly typeLabel: string;
  readonly stemMd: string;
  readonly studentAnswerText: string;
  readonly outcomeLabel?: string | null | undefined;
  readonly referenceAnswerText?: string | null | undefined;
  readonly correctionNoteText?: string | null | undefined;
  readonly paperTitle?: string | null | undefined;
}

const CARD_WIDTH = 760;
const CARD_PADDING = 40;
const SECTION_GAP = 18;
const SYSTEM_FONT = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';

/** 将题面 Markdown / 填空槽位 / 行内公式简化为适合 Canvas 排版的纯文本摘要 */
export function stripMarkdownForReviewCard(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```\w*\n?|```/g, ' '))
    .replace(/\$\$([\s\S]*?)\$\$/g, '$1')
    .replace(/\$([^$\n]+)\$/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[\[[^\]]+\]\]/g, '____')
    .replace(/\s+/g, ' ')
    .trim();
}

function wrapParagraphLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const cleaned = text.trim() || '—';
  const lines: string[] = [];
  let current = '';

  for (const ch of cleaned) {
    const candidate = current + ch;
    if (ctx.measureText(candidate).width > maxWidth && current.length > 0) {
      lines.push(current);
      if (lines.length >= maxLines) {
        const last = lines[maxLines - 1] ?? '';
        lines[maxLines - 1] = `${last.slice(0, Math.max(1, last.length - 1))}…`;
        return lines;
      }
      current = ch;
    } else {
      current = candidate;
    }
  }
  if (current.length > 0 && lines.length < maxLines) {
    lines.push(current);
  }
  return lines.length > 0 ? lines : ['—'];
}

interface CardSectionBlock {
  readonly label: string;
  readonly accent: string;
  readonly bg: string;
  readonly lines: readonly string[];
}

/** 渲染高清白底复盘卡片 PNG Blob；若测试/无头环境不支持 2D Canvas 则安全返回 null */
export async function renderQuestionReviewCardBlob(
  input: QuestionReviewCardInput,
): Promise<Blob | null> {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    return null;
  }

  const innerWidth = CARD_WIDTH - CARD_PADDING * 2;
  const bodyMaxWidth = innerWidth - 32;
  ctx.font = `400 15px ${SYSTEM_FONT}`;

  const sections: CardSectionBlock[] = [
    {
      label: '题干摘要',
      accent: '#334155',
      bg: '#f8fafc',
      lines: wrapParagraphLines(ctx, stripMarkdownForReviewCard(input.stemMd), bodyMaxWidth, 6),
    },
    {
      label: input.outcomeLabel ? `本人作答（${input.outcomeLabel}）` : '本人作答',
      accent: '#b91c1c',
      bg: '#fef2f2',
      lines: wrapParagraphLines(ctx, stripMarkdownForReviewCard(input.studentAnswerText), bodyMaxWidth, 3),
    },
  ];

  if (input.referenceAnswerText && input.referenceAnswerText.trim().length > 0) {
    sections.push({
      label: '参考答案',
      accent: '#15803d',
      bg: '#f0fdf4',
      lines: wrapParagraphLines(ctx, stripMarkdownForReviewCard(input.referenceAnswerText), bodyMaxWidth, 4),
    });
  }

  if (input.correctionNoteText && input.correctionNoteText.trim().length > 0) {
    sections.push({
      label: '错因反思与订正笔记',
      accent: '#1d4ed8',
      bg: '#eff6ff',
      lines: wrapParagraphLines(ctx, input.correctionNoteText, bodyMaxWidth, 6),
    });
  }

  const lineHeight = 23;
  const headerHeight = 64;
  const footerHeight = 34;
  const blocksHeight = sections.reduce(
    (sum, sec) => sum + 44 + sec.lines.length * lineHeight + SECTION_GAP,
    0,
  );
  const totalHeight = CARD_PADDING * 2 + headerHeight + blocksHeight + footerHeight;
  const dpr = typeof window !== 'undefined' ? Math.min(2, Math.max(1, window.devicePixelRatio || 1)) : 2;

  canvas.width = Math.round(CARD_WIDTH * dpr);
  canvas.height = Math.round(totalHeight * dpr);
  ctx.scale(dpr, dpr);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, CARD_WIDTH, totalHeight);
  ctx.strokeStyle = '#e2e8f0';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, CARD_WIDTH - 2, totalHeight - 2);

  let cursorY = CARD_PADDING;
  ctx.fillStyle = '#0f172a';
  ctx.font = `700 22px ${SYSTEM_FONT}`;
  const titlePrefix = input.paperTitle ? `${input.paperTitle} · ` : '';
  ctx.fillText(`${titlePrefix}第 ${input.questionNo} 题（${input.typeLabel}）`, CARD_PADDING, cursorY + 24);

  ctx.fillStyle = '#64748b';
  ctx.font = `400 13px ${SYSTEM_FONT}`;
  ctx.fillText(
    input.outcomeLabel ? `复盘状态：${input.outcomeLabel}` : '单题错因复盘卡',
    CARD_PADDING,
    cursorY + 48,
  );
  cursorY += headerHeight;

  for (const sec of sections) {
    const boxHeight = 40 + sec.lines.length * lineHeight;
    ctx.fillStyle = sec.bg;
    ctx.fillRect(CARD_PADDING, cursorY, innerWidth, boxHeight);
    ctx.fillStyle = sec.accent;
    ctx.fillRect(CARD_PADDING, cursorY, 4, boxHeight);

    ctx.font = `600 13px ${SYSTEM_FONT}`;
    ctx.fillText(sec.label, CARD_PADDING + 16, cursorY + 22);

    ctx.fillStyle = '#0f172a';
    ctx.font = `400 15px ${SYSTEM_FONT}`;
    sec.lines.forEach((line, idx) => {
      ctx.fillText(line, CARD_PADDING + 16, cursorY + 46 + idx * lineHeight);
    });

    cursorY += boxHeight + SECTION_GAP;
  }

  ctx.fillStyle = '#94a3b8';
  ctx.font = `400 12px ${SYSTEM_FONT}`;
  ctx.fillText(`OwnClass 复盘卡片 · 导出时间 ${new Date().toISOString().slice(0, 10)}`, CARD_PADDING, cursorY + 18);

  try {
    return await new Promise<Blob | null>((resolve) => {
      if (typeof canvas.toBlob !== 'function') {
        resolve(null);
        return;
      }
      canvas.toBlob((blob) => resolve(blob), 'image/png');
    });
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** 触发浏览器下载单题复盘卡片 PNG */
export async function downloadQuestionReviewCardPng(
  input: QuestionReviewCardInput,
): Promise<boolean> {
  const blob = await renderQuestionReviewCardBlob(input);
  if (!blob || typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return false;
  }
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `question-${input.questionNo}-review-card.png`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return true;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
