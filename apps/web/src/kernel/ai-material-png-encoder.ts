import { AI_MATERIAL_PNG_MAX_BYTES, type AiMaterialKind } from '@tutor/contract';
import {
  type ChoiceStemOptionLike,
  stripDuplicateChoiceOptionsFromStem,
} from '@tutor/md-dsl';
import { canvasToPngBlob } from '@/features/ink/engine/canvas-png';
import { drawCanvasStroke } from '@/features/ink/engine/canvas-stroke';

export type AiCaptureErrorCode =
  | 'CANVAS_UNAVAILABLE'
  | 'RASTER_FAILED'
  | 'SIZE_EXCEEDED'
  | 'PAGE_LIMIT_EXCEEDED'
  | 'FLUSH_FAILED';

export class AiCaptureError extends Error {
  readonly code: AiCaptureErrorCode;
  readonly kind?: AiMaterialKind | undefined;

  constructor(
    code: AiCaptureErrorCode,
    message: string,
    options?: { readonly kind?: AiMaterialKind | undefined; readonly cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AiCaptureError';
    this.code = code;
    this.kind = options?.kind;
  }
}

export interface RasterPoint {
  readonly x: number;
  readonly y: number;
}

export interface RasterStroke {
  readonly tool: 'pen' | 'highlighter';
  readonly color: string;
  readonly weight: number;
  readonly points: readonly RasterPoint[];
}

export interface QuestionStemContext {
  readonly headerTitle: string;
  readonly stemText: string;
}

export interface MaterialPageSliceSpec {
  readonly kind: AiMaterialKind;
  readonly pageIndex: number;
  readonly totalPages: number;
  readonly logicalWidth: number;
  readonly sliceStartY: number;
  readonly sliceHeight: number;
  readonly headerBandHeight: number;
  readonly strokeYOffset: number;
  readonly strokes: readonly RasterStroke[];
  readonly stemContext: QuestionStemContext | null;
}

export interface RasterizedPngSlice {
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly pngBase64: string;
  readonly byteSize: number;
}

const PNG_MAGIC = [137, 80, 78, 71, 13, 10, 26, 10] as const;
const SYSTEM_FONT = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
const PAPER_BG_HEX = '#F1EFE9';

const KIND_LABELS: Readonly<Record<AiMaterialKind, string>> = {
  annotation: '题面圈画',
  draft: '演算草稿',
  formal_ink: '正式手写',
};

export const FORBIDDEN_CONTEXT_SELECTORS = [
  '[data-ai-capture-exclude="true"]',
  '[data-slot="node-feedback-spoiler"]',
  '[data-slot="node-hint-spoiler"]',
  '[data-slot="fill-blanks-comparison"]',
  '[data-slot="response-variants"]',
  '[data-slot="feedback-release-notice"]',
  '[data-slot="ai-companion-dock-rail"]',
  '[data-slot="ai-companion-floating-drawer"]',
  '[data-slot="ai-link-share-box"]',
  '[data-slot="correction-spoiler-panel"]',
  '[data-slot="kernel-attempt-result-summary"]',
  '[data-slot="grading-rubric-pane"]',
  'section[aria-label="排序自评"]',
  'section[aria-label="对照自评"]',
  'section[aria-label="开放题量表评定"]',
] as const;

export function isInsideForbiddenAiCaptureSubtree(node: Element, boundary: Element): boolean {
  let cur: Element | null = node;
  while (cur && cur !== boundary) {
    for (const sel of FORBIDDEN_CONTEXT_SELECTORS) {
      if (cur.matches(sel)) return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function extractReadableTextWithTex(root: Element, boundary: Element): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const val = node.nodeValue;
      if (val) parts.push(val);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (isInsideForbiddenAiCaptureSubtree(el, boundary)) return;
    if (el.classList.contains('katex')) {
      const tex = el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
      if (tex) {
        parts.push(` $${tex}$ `);
        return;
      }
    }
    if (el.classList.contains('katex-html')) return;
    for (let child = el.firstChild; child !== null; child = child.nextSibling) walk(child);
  };
  walk(root);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function normalizeManualStemText(
  rawStemText: string | undefined,
  structuredOptions?: readonly ChoiceStemOptionLike[] | undefined,
): string {
  if (!rawStemText) return '';
  const deduped =
    structuredOptions && structuredOptions.length >= 2
      ? stripDuplicateChoiceOptionsFromStem(rawStemText, structuredOptions)
      : rawStemText;
  return deduped.replace(/\s+/g, ' ').trim();
}

export function extractVisibleQuestionStemContext(
  questionId: string,
  explicitStemText?: string | undefined,
  structuredOptions?: readonly ChoiceStemOptionLike[] | undefined,
): QuestionStemContext | null {
  const manualText = normalizeManualStemText(explicitStemText, structuredOptions);
  if (typeof document === 'undefined') {
    return manualText ? { headerTitle: `题目 ${questionId}`, stemText: manualText } : null;
  }

  let cardEl: Element | null = null;
  const candidates = document.querySelectorAll('[data-question-id]');
  for (let i = 0; i < candidates.length; i += 1) {
    const el = candidates[i];
    if (el && el.getAttribute('data-question-id') === questionId) {
      cardEl = el;
      break;
    }
  }

  if (!cardEl) {
    return manualText ? { headerTitle: `题目 ${questionId}`, stemText: manualText } : null;
  }

  const headerNode = cardEl.querySelector('[data-slot="question-header"]');
  const rawHeader =
    headerNode && !isInsideForbiddenAiCaptureSubtree(headerNode, cardEl)
      ? (headerNode.querySelector('p')?.textContent ?? '').replace(/\s+/g, ' ').trim()
      : '';
  const headerTitle = rawHeader || `题目 ${questionId}`;
  if (manualText) return { headerTitle, stemText: manualText };

  const explicitStemContainer = cardEl.querySelector('[data-slot="question-stem"]');
  const searchRoot =
    explicitStemContainer && !isInsideForbiddenAiCaptureSubtree(explicitStemContainer, cardEl)
      ? explicitStemContainer
      : cardEl;

  const stemFragments: string[] = [];
  const markdownNodes = searchRoot.querySelectorAll('.rich-markdown');
  for (let i = 0; i < markdownNodes.length; i += 1) {
    const md = markdownNodes[i];
    if (!md || isInsideForbiddenAiCaptureSubtree(md, cardEl)) continue;
    const extracted = extractReadableTextWithTex(md, cardEl);
    if (extracted) stemFragments.push(extracted);
    if (stemFragments.join(' ').length >= 360) break;
  }

  const rawJoined =
    structuredOptions && structuredOptions.length >= 2
      ? stripDuplicateChoiceOptionsFromStem(stemFragments.join('\n'), structuredOptions)
      : stemFragments.join(' ');
  const stemText = rawJoined.replace(/\s+/g, ' ').slice(0, 360).trim();
  if (!rawHeader && !stemText) return null;
  return { headerTitle, stemText };
}

function wrapFixedLines(text: string, maxCharsPerLine: number, maxLines: number): readonly string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const lines: string[] = [];
  let cursor = 0;
  while (cursor < cleaned.length && lines.length < maxLines) {
    const slice = cleaned.slice(cursor, cursor + maxCharsPerLine);
    cursor += maxCharsPerLine;
    if (lines.length === maxLines - 1 && cursor < cleaned.length) {
      lines.push(`${slice.slice(0, Math.max(1, slice.length - 1))}…`);
      break;
    }
    lines.push(slice);
  }
  return lines;
}

export function computeStemHeaderBandHeight(
  kind: AiMaterialKind,
  stemContext: QuestionStemContext | null,
): number {
  if (!stemContext) return 0;
  if (kind !== 'annotation') return 44;
  const lineCount = stemContext.stemText ? wrapFixedLines(stemContext.stemText, 48, 4).length : 0;
  return 48 + lineCount * 22;
}

function drawStemContextHeader2d(
  ctx: CanvasRenderingContext2D,
  spec: MaterialPageSliceSpec,
  scale: number,
  pixelWidth: number,
): void {
  if (!spec.stemContext) return;
  const pageTag = spec.totalPages > 1 ? ` · 第 ${spec.pageIndex + 1}/${spec.totalPages} 页` : '';
  const titleLine = `${spec.stemContext.headerTitle} · ${KIND_LABELS[spec.kind]}${pageTag}`;

  if (spec.sliceStartY === 0 && spec.headerBandHeight > 0) {
    const padX = Math.round(16 * scale);
    const boxY = Math.round(8 * scale);
    const boxH = Math.max(Math.round(28 * scale), Math.round((spec.headerBandHeight - 12) * scale));
    const boxW = Math.max(20, pixelWidth - padX * 2);
    ctx.save();
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(padX, boxY, boxW, boxH);
    ctx.fillStyle = '#334155';
    ctx.fillRect(padX, boxY, Math.max(2, Math.round(4 * scale)), boxH);
    ctx.fillStyle = '#0F172A';
    ctx.font = `600 ${Math.max(10, Math.round(13 * scale))}px ${SYSTEM_FONT}`;
    ctx.fillText(titleLine, padX + Math.round(12 * scale), boxY + Math.round(18 * scale));
    if (spec.kind === 'annotation' && spec.stemContext.stemText) {
      const lines = wrapFixedLines(spec.stemContext.stemText, 48, 4);
      ctx.fillStyle = '#334155';
      ctx.font = `400 ${Math.max(10, Math.round(14 * scale))}px ${SYSTEM_FONT}`;
      lines.forEach((line, idx) => {
        ctx.fillText(line, padX + Math.round(12 * scale), boxY + Math.round((40 + idx * 22) * scale));
      });
    }
    ctx.restore();
    return;
  }

  if (spec.pageIndex > 0) {
    ctx.save();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.fillRect(0, 0, pixelWidth, Math.round(26 * scale));
    ctx.fillStyle = '#475569';
    ctx.font = `600 ${Math.max(9, Math.round(12 * scale))}px ${SYSTEM_FONT}`;
    ctx.fillText(titleLine, Math.round(14 * scale), Math.round(17 * scale));
    ctx.restore();
  }
}

function readPngHeaderFromBytes(
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | null {
  if (bytes.byteLength < 33) return null;
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return null;
  }
  const ihdrLen =
    (((bytes[8] ?? 0) << 24) |
      ((bytes[9] ?? 0) << 16) |
      ((bytes[10] ?? 0) << 8) |
      (bytes[11] ?? 0)) >>>
    0;
  if (
    ihdrLen !== 13 ||
    bytes[12] !== 73 || // 'I'
    bytes[13] !== 72 || // 'H'
    bytes[14] !== 68 || // 'D'
    bytes[15] !== 82    // 'R'
  ) {
    return null;
  }
  const width =
    (((bytes[16] ?? 0) << 24) |
      ((bytes[17] ?? 0) << 16) |
      ((bytes[18] ?? 0) << 8) |
      (bytes[19] ?? 0)) >>>
    0;
  const height =
    (((bytes[20] ?? 0) << 24) |
      ((bytes[21] ?? 0) << 16) |
      ((bytes[22] ?? 0) << 8) |
      (bytes[23] ?? 0)) >>>
    0;
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  const chunkSize = 0x8000;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkSize));
    chunks.push(String.fromCharCode.apply(null, Array.from(slice)));
  }
  return btoa(chunks.join(''));
}

export async function renderMaterialPageSliceToPng(
  spec: MaterialPageSliceSpec,
  maxBytes: number,
): Promise<RasterizedPngSlice> {
  if (typeof document === 'undefined') {
    throw new AiCaptureError(
      'CANVAS_UNAVAILABLE',
      '当前环境缺少浏览器画布支持，无法生成手写笔迹截图。',
      { kind: spec.kind },
    );
  }
  const effectiveBudget = Math.min(AI_MATERIAL_PNG_MAX_BYTES, maxBytes);
  if (effectiveBudget < 128) {
    throw new AiCaptureError(
      'SIZE_EXCEEDED',
      '手写截图总大小已超出 8MB 上限，请减少勾选图层后重试。',
      { kind: spec.kind },
    );
  }

  let scale = 1;
  const yShift = spec.strokeYOffset - spec.sliceStartY;

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const pixelWidth = Math.max(2, Math.min(4096, Math.round(spec.logicalWidth * scale)));
    const pixelHeight = Math.max(2, Math.min(4096, Math.round(spec.sliceHeight * scale)));
    const canvas = document.createElement('canvas');
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    } catch (err) {
      canvas.width = 0;
      canvas.height = 0;
      throw new AiCaptureError(
        'CANVAS_UNAVAILABLE',
        '手写截图画布初始化失败，请重试或改用纯文字提问。',
        { kind: spec.kind, cause: err },
      );
    }
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      throw new AiCaptureError(
        'CANVAS_UNAVAILABLE',
        '当前浏览器无法分配 2D 截图画布，请重试或下载材料后手动发送。',
        { kind: spec.kind },
      );
    }

    let pngBlob: Blob;
    try {
      ctx.fillStyle = PAPER_BG_HEX;
      ctx.fillRect(0, 0, pixelWidth, pixelHeight);
      drawStemContextHeader2d(ctx, spec, scale, pixelWidth);

      const pixels = { x: scale, y: scale, minimumDotRadius: 1 };
      for (const stroke of spec.strokes) {
        if (stroke.points.length === 0) continue;
        const points =
          yShift === 0
            ? stroke.points
            : stroke.points.map((pt) => ({ x: pt.x, y: pt.y + yShift }));
        drawCanvasStroke(
          ctx,
          {
            points,
            color: stroke.color,
            width: Math.max(1 / scale, stroke.weight),
            tool: stroke.tool,
          },
          pixels,
        );
      }

      pngBlob = await canvasToPngBlob(canvas);
    } catch (err) {
      throw new AiCaptureError(
        'RASTER_FAILED',
        '导出手写笔迹 PNG 图像失败，请重试或改用纯文字提问。',
        { kind: spec.kind, cause: err },
      );
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }

    const bytes = new Uint8Array(await pngBlob.arrayBuffer());
    const pngInfo = readPngHeaderFromBytes(bytes);
    if (!pngInfo || (pngInfo.width === 1 && pngInfo.height === 1)) {
      throw new AiCaptureError(
        'RASTER_FAILED',
        '手写笔迹截图生成失败（图像内容损坏或退化为空白像素），请重试。',
        { kind: spec.kind },
      );
    }
    if (bytes.byteLength <= effectiveBudget) {
      return {
        pixelWidth: pngInfo.width,
        pixelHeight: pngInfo.height,
        pngBase64: encodeBytesToBase64(bytes),
        byteSize: bytes.byteLength,
      };
    }
    scale *= 0.72;
  }

  throw new AiCaptureError(
    'SIZE_EXCEEDED',
    '单张手写笔迹截图超出 2MB 体积上限，请减少勾选图层后重试。',
    { kind: spec.kind },
  );
}
