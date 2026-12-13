import { AI_MATERIAL_PNG_MAX_BYTES, type AiMaterialKind } from '@tutor/contract';
import {
  encodeRgbPixelsToPng,
  readPngHeaderFromBase64,
  uint8ToBase64,
} from './pure-png-codec.js';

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

const SYSTEM_FONT = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
const PAPER_BG_HEX = '#F1EFE9';
const PAPER_BG_RGB = [241, 239, 233] as const;
const CARD_BG_RGB = [255, 255, 255] as const;
const ACCENT_RGB = [51, 65, 85] as const;

const KIND_LABELS: Readonly<Record<AiMaterialKind, string>> = {
  annotation: '题面圈画',
  draft: '演算草稿',
  formal_ink: '正式手写',
};

const INITIAL_JSDOM_GET_CONTEXT =
  typeof navigator !== 'undefined' &&
  /jsdom/i.test(navigator.userAgent) &&
  typeof HTMLCanvasElement !== 'undefined'
    ? HTMLCanvasElement.prototype.getContext
    : null;

const INITIAL_JSDOM_TO_DATA_URL =
  typeof navigator !== 'undefined' &&
  /jsdom/i.test(navigator.userAgent) &&
  typeof HTMLCanvasElement !== 'undefined'
    ? HTMLCanvasElement.prototype.toDataURL
    : null;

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

export function extractVisibleQuestionStemContext(
  questionId: string,
  explicitStemText?: string | undefined,
): QuestionStemContext | null {
  const manualText = explicitStemText?.replace(/\s+/g, ' ').trim() ?? '';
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

  const stemText = stemFragments.join(' ').slice(0, 360).trim();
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

function parseCssColorRgba(raw: string): readonly [number, number, number, number] {
  const hex = /^#([0-9a-fA-F]{3,8})$/.exec(raw.trim())?.[1];
  if (hex) {
    if (hex.length === 3 || hex.length === 4) {
      return [
        Number.parseInt(hex[0] ?? '0', 16) * 17,
        Number.parseInt(hex[1] ?? '0', 16) * 17,
        Number.parseInt(hex[2] ?? '0', 16) * 17,
        hex.length === 4 ? (Number.parseInt(hex[3] ?? 'f', 16) * 17) / 255 : 1,
      ];
    }
    if (hex.length === 6 || hex.length === 8) {
      return [
        Number.parseInt(hex.slice(0, 2), 16),
        Number.parseInt(hex.slice(2, 4), 16),
        Number.parseInt(hex.slice(4, 6), 16),
        hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1,
      ];
    }
  }
  return [31, 35, 40, 1];
}

function rasterizeSliceSoftwarePng(
  spec: MaterialPageSliceSpec,
  scale: number,
): RasterizedPngSlice {
  const width = Math.max(2, Math.min(4096, Math.round(spec.logicalWidth * scale)));
  const height = Math.max(2, Math.min(4096, Math.round(spec.sliceHeight * scale)));
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < rgb.length; i += 3) {
    rgb[i] = PAPER_BG_RGB[0];
    rgb[i + 1] = PAPER_BG_RGB[1];
    rgb[i + 2] = PAPER_BG_RGB[2];
  }

  const headerEnd = Math.min(height, Math.max(0, Math.round((spec.headerBandHeight - spec.sliceStartY) * scale)));
  if (headerEnd > 4) {
    const padX = Math.min(width - 2, Math.max(4, Math.round(16 * scale)));
    const boxBottom = Math.max(2, headerEnd - Math.round(6 * scale));
    for (let y = 2; y < boxBottom; y += 1) {
      const rowStart = y * width;
      for (let x = padX; x < width - padX; x += 1) {
        const c = x < padX + Math.max(2, Math.round(4 * scale)) ? ACCENT_RGB : CARD_BG_RGB;
        const p = (rowStart + x) * 3;
        rgb[p] = c[0];
        rgb[p + 1] = c[1];
        rgb[p + 2] = c[2];
      }
    }
  }

  for (const stroke of spec.strokes) {
    const pts = stroke.points;
    if (pts.length === 0) continue;
    const [cr, cg, cb, ca] = parseCssColorRgba(stroke.color);
    const alpha = Math.max(0, Math.min(1, (stroke.tool === 'highlighter' ? 0.38 : 1) * ca));
    if (alpha <= 0) continue;
    const inv = 1 - alpha;
    const radius = Math.max(0.75, (stroke.weight * scale) / 2);
    const rSq = radius * radius;

    const stampDot = (cx: number, cy: number): void => {
      const x0 = Math.max(0, Math.floor(cx - radius));
      const x1 = Math.min(width - 1, Math.ceil(cx + radius));
      const y0 = Math.max(0, Math.floor(cy - radius));
      const y1 = Math.min(height - 1, Math.ceil(cy + radius));
      for (let y = y0; y <= y1; y += 1) {
        const dy = y - cy;
        for (let x = x0; x <= x1; x += 1) {
          const dx = x - cx;
          if (dx * dx + dy * dy <= rSq) {
            const p = (y * width + x) * 3;
            rgb[p] = Math.round((rgb[p] ?? 0) * inv + cr * alpha);
            rgb[p + 1] = Math.round((rgb[p + 1] ?? 0) * inv + cg * alpha);
            rgb[p + 2] = Math.round((rgb[p + 2] ?? 0) * inv + cb * alpha);
          }
        }
      }
    };

    const segs = Math.max(1, pts.length - 1);
    for (let si = 0; si < segs; si += 1) {
      const a = pts[si];
      const b = pts[pts.length === 1 ? 0 : si + 1];
      if (!a || !b) continue;
      const ax = a.x * scale;
      const ay = (a.y + spec.strokeYOffset - spec.sliceStartY) * scale;
      const bx = b.x * scale;
      const by = (b.y + spec.strokeYOffset - spec.sliceStartY) * scale;
      const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / Math.max(0.75, radius * 0.6)));
      for (let st = 0; st <= steps; st += 1) {
        const t = st / steps;
        stampDot(ax + (bx - ax) * t, ay + (by - ay) * t);
      }
    }
  }

  const pngBytes = encodeRgbPixelsToPng(rgb, width, height);
  return {
    pixelWidth: width,
    pixelHeight: height,
    pngBase64: uint8ToBase64(pngBytes),
    byteSize: pngBytes.byteLength,
  };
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

function isUnmockedJsdomCanvas(canvas: HTMLCanvasElement): boolean {
  return (
    INITIAL_JSDOM_GET_CONTEXT !== null &&
    INITIAL_JSDOM_TO_DATA_URL !== null &&
    canvas.getContext === INITIAL_JSDOM_GET_CONTEXT &&
    canvas.toDataURL === INITIAL_JSDOM_TO_DATA_URL &&
    !('mock' in canvas.getContext) &&
    !('mock' in canvas.toDataURL)
  );
}

export function renderMaterialPageSliceToPng(
  spec: MaterialPageSliceSpec,
  maxBytes: number,
): RasterizedPngSlice {
  if (typeof document === 'undefined') {
    throw new AiCaptureError('CANVAS_UNAVAILABLE', '当前环境缺少浏览器画布支持，无法生成手写笔迹截图。', { kind: spec.kind });
  }
  const effectiveBudget = Math.min(AI_MATERIAL_PNG_MAX_BYTES, maxBytes);
  if (effectiveBudget < 128) {
    throw new AiCaptureError('SIZE_EXCEEDED', '手写截图总大小已超出 8MB 上限，请减少勾选图层后重试。', { kind: spec.kind });
  }

  let scale = 1;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const pixelWidth = Math.max(2, Math.min(4096, Math.round(spec.logicalWidth * scale)));
    const pixelHeight = Math.max(2, Math.min(4096, Math.round(spec.sliceHeight * scale)));
    const canvas = document.createElement('canvas');

    if (isUnmockedJsdomCanvas(canvas)) {
      const soft = rasterizeSliceSoftwarePng(spec, scale);
      if (soft.byteSize <= effectiveBudget) return soft;
      scale *= 0.72;
      continue;
    }

    canvas.width = pixelWidth;
    canvas.height = pixelHeight;

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    } catch (err) {
      canvas.width = 0;
      canvas.height = 0;
      throw new AiCaptureError('CANVAS_UNAVAILABLE', '手写截图画布初始化失败，请重试或改用纯文字提问。', { kind: spec.kind, cause: err });
    }
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      throw new AiCaptureError('CANVAS_UNAVAILABLE', '当前浏览器无法分配 2D 截图画布，请重试或下载材料后手动发送。', { kind: spec.kind });
    }

    ctx.fillStyle = PAPER_BG_HEX;
    ctx.fillRect(0, 0, pixelWidth, pixelHeight);
    drawStemContextHeader2d(ctx, spec, scale, pixelWidth);

    for (const stroke of spec.strokes) {
      const first = stroke.points[0];
      if (!first) continue;
      const firstY = (first.y + spec.strokeYOffset - spec.sliceStartY) * scale;
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = stroke.color;
      ctx.fillStyle = stroke.color;
      ctx.lineWidth = Math.max(1, stroke.weight * scale);
      ctx.globalAlpha = stroke.tool === 'highlighter' ? 0.38 : 1;
      if (stroke.points.length === 1) {
        ctx.beginPath();
        ctx.arc(first.x * scale, firstY, Math.max(1, (stroke.weight * scale) / 2), 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(first.x * scale, firstY);
        for (let i = 1; i < stroke.points.length; i += 1) {
          const pt = stroke.points[i];
          if (pt) ctx.lineTo(pt.x * scale, (pt.y + spec.strokeYOffset - spec.sliceStartY) * scale);
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    let dataUrl = '';
    try {
      dataUrl = canvas.toDataURL('image/png');
    } catch (err) {
      canvas.width = 0;
      canvas.height = 0;
      throw new AiCaptureError('RASTER_FAILED', '导出手写笔迹 PNG 图像失败，请重试或改用纯文字提问。', { kind: spec.kind, cause: err });
    }
    canvas.width = 0;
    canvas.height = 0;

    const prefix = 'data:image/png;base64,';
    if (!dataUrl.startsWith(prefix)) {
      throw new AiCaptureError('RASTER_FAILED', '手写笔迹导出格式异常（非有效 PNG 数据），请重试。', { kind: spec.kind });
    }
    const base64Body = dataUrl.slice(prefix.length).trim();
    const pngInfo = readPngHeaderFromBase64(base64Body);
    if (!pngInfo || (pngInfo.width === 1 && pngInfo.height === 1)) {
      throw new AiCaptureError('RASTER_FAILED', '手写笔迹截图生成失败（图像内容损坏或退化为空白像素），请重试。', { kind: spec.kind });
    }
    if (pngInfo.byteSize <= effectiveBudget) {
      return { pixelWidth: pngInfo.width, pixelHeight: pngInfo.height, pngBase64: base64Body, byteSize: pngInfo.byteSize };
    }
    scale *= 0.72;
  }

  throw new AiCaptureError('SIZE_EXCEEDED', '单张手写笔迹截图超出 2MB 体积上限，请减少勾选图层后重试。', { kind: spec.kind });
}
