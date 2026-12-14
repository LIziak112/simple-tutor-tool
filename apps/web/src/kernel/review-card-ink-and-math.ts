/**
 * 复盘卡片 LaTeX 可读数学文本转换与按 `[localScope, runId, nodeId]` 严格隔离的手写笔迹收集器（`B-D5` / `C-M5`）。
 */
import type { RunId } from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import { INK_PAPER_HEIGHT_MAX, type NoteDoc, noteDocSchema } from '@tutor/contract';
import { z } from 'zod';
import { paddedStrokeBoxesOf, unionOfBoxes } from '@/features/ink/engine/bounds';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';
import { QUESTION_INK_SIZE, readAnnotationDraft, storedInkSchema } from './kernel-annotation-model.js';
import { parseStoredScratchpadVersion, scratchDraftKey } from './scratchpad-doc-repair.js';

export interface ReviewCardVectorPoint {
  readonly x: number;
  readonly y: number;
}

export interface ReviewCardVectorStroke {
  readonly tool: 'pen' | 'highlighter';
  readonly color: string;
  readonly weight: number;
  readonly points: readonly ReviewCardVectorPoint[];
}

export interface ReviewCardInkPanel {
  readonly kind: 'formal_ink' | 'annotation' | 'scratchpad' | 'correction_pad';
  readonly label: string;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly strokes: readonly ReviewCardVectorStroke[];
  readonly scope?: {
    readonly localScope: string;
    readonly runId: string;
    readonly nodeId: string;
  } | undefined;
}

export interface ValidatedReviewInkScope {
  readonly localScope: string;
  readonly namespaceId: string;
  readonly principalId: string;
  readonly runId: string;
}

const GREEK_AND_SYMBOL_MAP: Readonly<Record<string, string>> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'θ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', neq: '≠', ne: '≠', approx: '≈', equiv: '≡',
  times: '×', div: '÷', pm: '±', mp: '∓', cdot: '·', infty: '∞', partial: '∂',
  to: '→', rightarrow: '→', Rightarrow: '⇒', leftarrow: '←', Leftarrow: '⇐',
  leftrightarrow: '↔', Leftrightarrow: '⇔', in: '∈', notin: '∉',
  subset: '⊂', subseteq: '⊆', cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅',
  forall: '∀', exists: '∃', therefore: '∴', because: '∵',
  angle: '∠', triangle: '△', perp: '⊥', parallel: '∥', degree: '°', circ: '°',
};

const SUPERSCRIPT_MAP: Readonly<Record<string, string>> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴',
  '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹', '+': '⁺', '-': '⁻', n: 'ⁿ',
};
const SUBSCRIPT_MAP: Readonly<Record<string, string>> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄',
  '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉', '+': '₊', '-': '₋',
};

const CLOSED_SPOILER_DIRECTIVES: ReadonlySet<string> = new Set([
  'answer',
  'solution',
  'hint',
  'variant',
]);

const CODE_FENCE_LINE_RE = /^\s*(`{3,}|~{3,})/;
const DIRECTIVE_OPEN_LINE_RE =
  /^\s*(:{3,})([A-Za-z][A-Za-z0-9_-]*)(?:\[[^\]\n]*\])?(?:\{[^}\n]*\})?\s*$/;
const DIRECTIVE_CLOSE_LINE_RE = /^\s*(:{3,})\s*$/;

function encodeAlphaIndex(idx: number): string {
  let n = idx;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

export interface FormatReviewCardMathOptions {
  readonly stripSpoilers?: boolean | undefined;
  readonly stripFold?: boolean | undefined;
}

/**
 * 在进入 Canvas 文本格式化前剥离闭合剧透容器指令块（`:::answer`、`:::solution`、`:::hint`、`:::variant`
 * 以及未公布态下的 `:::fold`），完整支持 `:{3,}` 嵌套深度且不误伤围栏代码块内的 `:::`。
 */
export function stripClosedDirectiveBlocksForReviewCard(
  raw: string,
  options?: FormatReviewCardMathOptions,
): string {
  if (!raw) return '';
  const stripSpoilers = options?.stripSpoilers ?? true;
  const stripFold = options?.stripFold ?? false;

  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const outLines: string[] = [];
  const directiveStack: Array<{ readonly colonCount: number; readonly hidden: boolean }> = [];
  let activeFenceChar: string | null = null;
  let activeFenceLen = 0;

  const isHidden = () => directiveStack.some((frame) => frame.hidden);

  for (const line of lines) {
    const fenceMatch = CODE_FENCE_LINE_RE.exec(line);
    if (!activeFenceChar) {
      if (fenceMatch?.[1]) {
        activeFenceChar = fenceMatch[1][0] ?? '`';
        activeFenceLen = fenceMatch[1].length;
        if (!isHidden()) outLines.push(line);
        continue;
      }
    } else {
      if (!isHidden()) outLines.push(line);
      if (
        fenceMatch?.[1] &&
        fenceMatch[1][0] === activeFenceChar &&
        fenceMatch[1].length >= activeFenceLen &&
        line.slice(fenceMatch[0].length).trim().length === 0
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }

    const openMatch = DIRECTIVE_OPEN_LINE_RE.exec(line);
    if (openMatch?.[1] && openMatch[2]) {
      const colonCount = openMatch[1].length;
      const name = openMatch[2].toLowerCase();
      const selfHidden =
        (stripSpoilers && CLOSED_SPOILER_DIRECTIVES.has(name)) ||
        (stripFold && name === 'fold');
      directiveStack.push({ colonCount, hidden: isHidden() || selfHidden });
      continue;
    }

    const closeMatch = DIRECTIVE_CLOSE_LINE_RE.exec(line);
    if (closeMatch?.[1]) {
      const closeColons = closeMatch[1].length;
      if (directiveStack.length > 0) {
        let matchedIdx = -1;
        for (let k = directiveStack.length - 1; k >= 0; k -= 1) {
          const frame = directiveStack[k]!;
          if (frame.colonCount > closeColons) break;
          if (frame.colonCount === closeColons) {
            matchedIdx = k;
            break;
          }
        }
        if (matchedIdx >= 0) {
          directiveStack.length = matchedIdx;
        } else if (directiveStack[directiveStack.length - 1]!.colonCount <= closeColons) {
          directiveStack.pop();
        }
      }
      continue;
    }

    if (!isHidden()) {
      outLines.push(line);
    }
  }

  return outLines.join('\n');
}

function readBalancedGroup(src: string, openPos: number, openCh: string, closeCh: string) {
  if (src[openPos] !== openCh) return null;
  let depth = 1;
  for (let i = openPos + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\') { i += 1; continue; }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return { content: src.slice(openPos + 1, i), nextPos: i + 1 };
    }
  }
  return null;
}

function mapDigits(raw: string, dict: Readonly<Record<string, string>>): string | null {
  let out = '';
  for (const ch of raw) {
    const mapped = dict[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out || null;
}

export function convertLatexCommandsToReadableText(input: string, convertSuperSub = true): string {
  let text = input.replace(/\\left\s*/g, '').replace(/\\right\s*/g, '');
  for (let pass = 0; pass < 6; pass += 1) {
    let changed = false;
    let out = '';
    let i = 0;
    while (i < text.length) {
      if (text[i] === '\\') {
        const cmdMatch = /^\\([A-Za-z]+)/.exec(text.slice(i));
        if (cmdMatch?.[1]) {
          const cmd = cmdMatch[1];
          let cursor = i + cmdMatch[0].length;
          while (cursor < text.length && text[cursor] === ' ') cursor += 1;
          if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
            const num = readBalancedGroup(text, cursor, '{', '}');
            if (num) {
              let c2 = num.nextPos;
              while (c2 < text.length && text[c2] === ' ') c2 += 1;
              const den = readBalancedGroup(text, c2, '{', '}');
              if (den) {
                out += `(${convertLatexCommandsToReadableText(num.content, convertSuperSub)})/(${convertLatexCommandsToReadableText(den.content, convertSuperSub)})`;
                i = den.nextPos; changed = true; continue;
              }
            }
          }
          if (cmd === 'sqrt') {
            let rootPrefix = '';
            if (text[cursor] === '[') {
              const deg = readBalancedGroup(text, cursor, '[', ']');
              if (deg) {
                rootPrefix = mapDigits(deg.content.trim(), SUPERSCRIPT_MAP) ?? `[${deg.content.trim()}]`;
                cursor = deg.nextPos;
                while (cursor < text.length && text[cursor] === ' ') cursor += 1;
              }
            }
            const rad = readBalancedGroup(text, cursor, '{', '}');
            if (rad) {
              out += `${rootPrefix}√(${convertLatexCommandsToReadableText(rad.content, convertSuperSub)})`;
              i = rad.nextPos; changed = true; continue;
            }
          }
          if (cmd === 'text' || cmd === 'mathrm' || cmd === 'mathbf' || cmd === 'mathit') {
            const grp = readBalancedGroup(text, cursor, '{', '}');
            if (grp) { out += grp.content; i = grp.nextPos; changed = true; continue; }
          }
          const sym = GREEK_AND_SYMBOL_MAP[cmd];
          if (sym) { out += sym; i += cmdMatch[0].length; changed = true; continue; }
        }
      }
      out += text[i];
      i += 1;
    }
    text = out;
    if (!changed) break;
  }
  text = text.replace(/\^\s*\{?\s*°\s*\}?/g, '°');
  if (convertSuperSub) {
    text = text
      .replace(/\^\{([0-9+-]+|n)\}/g, (f, inner: string) => mapDigits(inner, SUPERSCRIPT_MAP) ?? f)
      .replace(/\^([0-9])/g, (f, d: string) => mapDigits(d, SUPERSCRIPT_MAP) ?? f)
      .replace(/_\{([0-9+-]+)\}/g, (f, inner: string) => mapDigits(inner, SUBSCRIPT_MAP) ?? f)
      .replace(/_([0-9])/g, (f, d: string) => mapDigits(d, SUBSCRIPT_MAP) ?? f);
  }
  return text;
}

export function formatMathMarkdownForReviewCard(
  raw: string,
  options?: FormatReviewCardMathOptions,
): string {
  if (!raw) return '';
  const directiveCleaned = stripClosedDirectiveBlocksForReviewCard(raw, options);

  const fencedCodeSlots = new Map<string, string>();
  const inlineCodeSlots = new Map<string, string>();
  const ESCAPED_DOLLAR_TOKEN = '\uE002DLR\uE003';

  const withProtectedFences = directiveCleaned.replace(
    /(`{3,}|~{3,})[^\n]*\n?([\s\S]*?)\1/g,
    (_block, _fence: string, code: string) => {
      const token = `\uE000F${encodeAlphaIndex(fencedCodeSlots.size)}\uE001`;
      fencedCodeSlots.set(token, code.replace(/^\n+|\n+$/g, ''));
      return `\n${token}\n`;
    },
  );

  const withProtectedInlineCode = withProtectedFences.replace(
    /(`+)([^\n`]+?)\1/g,
    (_span, _ticks: string, code: string) => {
      const token = `\uE000C${encodeAlphaIndex(inlineCodeSlots.size)}\uE001`;
      inlineCodeSlots.set(token, code);
      return token;
    },
  );

  const withProtectedDollars = withProtectedInlineCode.replace(
    /(?<!\\)\\\$/g,
    ESCAPED_DOLLAR_TOKEN,
  );

  const normalized = withProtectedDollars
    .replace(/\$\$([\s\S]*?)\$\$/g, (_m, inner: string) => convertLatexCommandsToReadableText(inner.trim(), true))
    .replace(/\$([^$\n]+)\$/g, (_m, inner: string) => convertLatexCommandsToReadableText(inner, true))
    .replace(/\\\(([\s\S]*?)\\\)/g, (_m, inner: string) => convertLatexCommandsToReadableText(inner, true))
    .replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner: string) => convertLatexCommandsToReadableText(inner.trim(), true))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => (alt.trim() ? `[图：${alt.trim()}]` : '[图片]'))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/\[\[[^\]]*\]\]/g, '____');

  const readable = convertLatexCommandsToReadableText(normalized, true)
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd())
    .join('\n');

  const restored = readable
    .replace(/\uE002DLR\uE003/g, () => '$')
    .replace(/\uE000C[A-Z]+\uE001/g, (tok) => inlineCodeSlots.get(tok) ?? '')
    .replace(/\uE000F[A-Z]+\uE001/g, (tok) => fencedCodeSlots.get(tok) ?? '');

  return restored
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseValidatedReviewInkScope(
  localScope: string | null | undefined,
  expectedRunId: string | null | undefined,
): ValidatedReviewInkScope | null {
  if (typeof localScope !== 'string' || !localScope.startsWith('[')) return null;
  if (typeof expectedRunId !== 'string' || expectedRunId.trim().length === 0) return null;
  try {
    const tuple: unknown = JSON.parse(localScope);
    if (!Array.isArray(tuple) || tuple.length < 5) return null;
    const [ns, principal, epoch, scopeRunId, incarnation] = tuple;
    if (
      typeof ns !== 'string' || !ns.trim() || ns === 'undefined' || ns === 'null' ||
      typeof principal !== 'string' || !principal.trim() ||
      principal === 'undefined' || principal === 'null' || principal === 'anonymous' || principal === 'guest' ||
      typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1 ||
      typeof scopeRunId !== 'string' || scopeRunId !== expectedRunId ||
      typeof incarnation !== 'number' || !Number.isSafeInteger(incarnation) || incarnation < 1
    ) {
      return null;
    }
    return { localScope, namespaceId: ns, principalId: principal, runId: scopeRunId };
  } catch {
    return null;
  }
}

const looseFormalInkSchema = z.object({
  logicalWidth: z.number().positive().optional(),
  width: z.number().positive().optional(),
  strokes: z.array(
    z.object({
      tool: z.string().optional(),
      color: z.string().optional(),
      weight: z.number().positive().optional(),
      width: z.number().positive().optional(),
      deleted: z.boolean().optional(),
      points: z.array(z.object({ x: z.number(), y: z.number() })),
    }),
  ),
});

const storedCorrectionEnvelopeSchema = z.object({
  envelopeVersion: z.literal(1),
  document: noteDocSchema,
});

function toVectorStrokes(
  rawStrokes: readonly {
    readonly tool?: string | undefined;
    readonly color?: string | undefined;
    readonly weight?: number | undefined;
    readonly width?: number | undefined;
    readonly deleted?: boolean | undefined;
    readonly points: readonly { readonly x: number; readonly y: number }[];
  }[],
): { readonly strokes: ReviewCardVectorStroke[]; readonly maxY: number } {
  const strokes: ReviewCardVectorStroke[] = [];
  for (const s of rawStrokes) {
    if (s.deleted === true || s.points.length === 0) continue;
    const pts: ReviewCardVectorPoint[] = [];
    for (const pt of s.points) {
      if (Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        pts.push({ x: pt.x, y: pt.y });
      }
    }
    if (pts.length > 0) {
      strokes.push({
        tool: s.tool === 'highlighter' ? 'highlighter' : 'pen',
        color: typeof s.color === 'string' && s.color.trim() ? s.color : '#1f2328',
        weight: typeof s.weight === 'number' ? s.weight : (typeof s.width === 'number' ? s.width : 2.5),
        points: pts,
      });
    }
  }
  const maxY = unionOfBoxes(paddedStrokeBoxesOf(strokes))?.maxY ?? 0;
  return { strokes, maxY };
}

export interface CollectReviewInkOptions {
  readonly localScope?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly nodeId?: string | null | undefined;
  readonly slotIds?: readonly string[] | undefined;
  readonly sealedScratchDoc?: NoteDoc | null | undefined;
  readonly submittedInkRef?: { readonly driverId: string; readonly artifactId: string; readonly revision: number } | undefined;
  readonly client?: OwnClassKernelClient | undefined;
  readonly explicitPanels?: readonly ReviewCardInkPanel[] | undefined;
}

export async function collectAccountScopedReviewInkPanels(
  opts: CollectReviewInkOptions,
): Promise<ReviewCardInkPanel[]> {
  const panels: ReviewCardInkPanel[] = [];
  const validated = parseValidatedReviewInkScope(opts.localScope, opts.runId);
  const nodeId = typeof opts.nodeId === 'string' && opts.nodeId.trim() ? opts.nodeId.trim() : null;

  for (const panel of opts.explicitPanels ?? []) {
    if (panel.strokes.length === 0) continue;
    if (panel.scope) {
      if (
        !validated || !nodeId ||
        panel.scope.localScope !== validated.localScope ||
        panel.scope.runId !== validated.runId ||
        panel.scope.nodeId !== nodeId
      ) continue;
    } else if ((opts.localScope !== undefined || opts.runId !== undefined) && !validated) {
      continue;
    }
    panels.push(panel);
  }
  if (!validated || !nodeId) return panels;

  const scopeTag = { localScope: validated.localScope, runId: validated.runId, nodeId };
  const slotSet = new Set<string>(opts.slotIds && opts.slotIds.length > 0 ? opts.slotIds : ['main']);
  for (const entry of inkDraftVault.listEntriesByPrefix('ownclass:formal-answer:v1:')) {
    try {
      const t: unknown = JSON.parse(entry.suffix);
      if (Array.isArray(t) && t[0] === validated.localScope && t[1] === 'ink' && typeof t[2] === 'string' && t[2].startsWith(`${nodeId}:`)) {
        slotSet.add(t[2].slice(nodeId.length + 1));
      }
    } catch { /* ignore */ }
  }

  let foundFormal = false;
  for (const slotId of slotSet) {
    const raw = inkDraftVault.readSync(`ownclass:formal-answer:v1:${JSON.stringify([validated.localScope, 'ink', `${nodeId}:${slotId}`])}`);
    if (!raw) continue;
    try {
      const parsed = looseFormalInkSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        const { strokes, maxY } = toVectorStrokes(parsed.data.strokes);
        if (strokes.length > 0) {
          foundFormal = true;
          panels.push({
            kind: 'formal_ink', label: '正式手写作答',
            logicalWidth: parsed.data.logicalWidth ?? parsed.data.width ?? 1000,
            logicalHeight: Math.min(INK_PAPER_HEIGHT_MAX, Math.max(260, Math.ceil(maxY + 48))),
            strokes, scope: scopeTag,
          });
        }
      }
    } catch { /* ignore */ }
  }
  if (!foundFormal && opts.submittedInkRef && opts.client) {
    try {
      const res = await opts.client.renderArtifact({ ...opts.submittedInkRef, runId: validated.runId as RunId, nodeId });
      const parsed = res.ok ? looseFormalInkSchema.safeParse(res.value.representation) : null;
      if (parsed?.success) {
        const { strokes, maxY } = toVectorStrokes(parsed.data.strokes);
        if (strokes.length > 0) {
          panels.push({
            kind: 'formal_ink', label: '正式手写作答',
            logicalWidth: parsed.data.logicalWidth ?? parsed.data.width ?? 1000,
            logicalHeight: Math.min(INK_PAPER_HEIGHT_MAX, Math.max(260, Math.ceil(maxY + 48))),
            strokes, scope: scopeTag,
          });
        }
      }
    } catch { /* ignore */ }
  }

  const rawAnn = inkDraftVault.readSync(`ownclass:question-ink:v1:${JSON.stringify([validated.localScope, validated.runId, nodeId])}`);
  let foundAnn = false;
  if (rawAnn) {
    try {
      const parsedAnn = storedInkSchema.safeParse(JSON.parse(rawAnn));
      if (parsedAnn.success) {
        const draft = parsedAnn.data.pending?.draft ?? parsedAnn.data.confirmed;
        const { strokes, maxY } = toVectorStrokes(draft.strokes);
        if (strokes.length > 0) {
          foundAnn = true;
          panels.push({
            kind: 'annotation', label: '题面圈画笔迹', logicalWidth: QUESTION_INK_SIZE,
            logicalHeight: Math.min(INK_PAPER_HEIGHT_MAX, Math.max(240, Math.ceil(maxY + 48))), strokes, scope: scopeTag,
          });
        }
      }
    } catch { /* ignore */ }
  }
  if (!foundAnn && opts.client) {
    try {
      const annRes = await opts.client.getNodeAnnotation(validated.runId as RunId, nodeId);
      if (annRes.ok) {
        const remote = readAnnotationDraft(annRes.value, nodeId);
        if (remote.kind === 'native') {
          const { strokes, maxY } = toVectorStrokes(remote.strokes);
          if (strokes.length > 0) {
            panels.push({
              kind: 'annotation', label: '题面圈画笔迹', logicalWidth: QUESTION_INK_SIZE,
              logicalHeight: Math.min(INK_PAPER_HEIGHT_MAX, Math.max(240, Math.ceil(maxY + 48))), strokes, scope: scopeTag,
            });
          }
        } else if (remote.kind === 'historical') {
          const { strokes } = toVectorStrokes(remote.document.strokes);
          if (strokes.length > 0) {
            panels.push({
              kind: 'annotation', label: '题面圈画笔迹',
              logicalWidth: remote.document.baseWidth, logicalHeight: remote.document.baseHeight,
              strokes, scope: scopeTag,
            });
          }
        }
      }
    } catch { /* ignore */ }
  }

  let scratchDoc: NoteDoc | null = opts.sealedScratchDoc ?? null;
  if (!scratchDoc || scratchDoc.ink.strokes.length === 0) {
    const rawScratch = inkDraftVault.readSync(scratchDraftKey(validated.localScope, nodeId));
    const parsedScratch = rawScratch ? parseStoredScratchpadVersion(rawScratch) : null;
    if (parsedScratch) scratchDoc = parsedScratch.version.document;
  }
  if (scratchDoc && scratchDoc.ink.strokes.length > 0) {
    const { strokes, maxY } = toVectorStrokes(scratchDoc.ink.strokes);
    if (strokes.length > 0) {
      panels.push({
        kind: 'scratchpad', label: '演算草稿笔迹', logicalWidth: scratchDoc.ink.width,
        logicalHeight: Math.min(scratchDoc.paperHeightLogical, Math.max(240, Math.ceil(maxY + 48))),
        strokes, scope: scopeTag,
      });
    }
  }

  const rawCorr = inkDraftVault.readSync(`ownclass:correction-pad:v1:${JSON.stringify([validated.namespaceId, validated.principalId, validated.runId, nodeId])}`);
  if (rawCorr) {
    try {
      const json: unknown = JSON.parse(rawCorr);
      const env = storedCorrectionEnvelopeSchema.safeParse(json);
      const doc = env.success ? env.data.document : (noteDocSchema.safeParse(json).data ?? null);
      if (doc && doc.ink.strokes.length > 0) {
        const { strokes, maxY } = toVectorStrokes(doc.ink.strokes);
        if (strokes.length > 0) {
          panels.push({
            kind: 'correction_pad', label: '订正演算笔迹', logicalWidth: doc.ink.width,
            logicalHeight: Math.min(doc.paperHeightLogical, Math.max(240, Math.ceil(maxY + 48))),
            strokes, scope: scopeTag,
          });
        }
      }
    } catch { /* ignore */ }
  }
  return panels;
}
