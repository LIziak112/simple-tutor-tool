/**
 * 演草纸矢量文档非破坏性自愈修复（`repairNoteDoc`）与云端同步终态拒绝分级：
 * - 过滤非有限点坐标（`NaN` / `Infinity`），夹紧越界坐标、线宽与透明度；
 * - 剔除零点畸形空笔画，均匀抽稀单笔或全稿超限点数，完整保留学生有效笔迹轨迹；
 * - 区分 403 / 409(DRAFT_LOCKED) 权限封存终态（`denied_access`）与 413 / 422 / 400 内容超限终态（`denied_content`）；
 * - `parseStoredScratchpadVersion` 优先直通 `storedScratchVersionSchema.safeParse`，仅在未受信脏数据越界时才回退调用 `repairNoteDoc`。
 */
import {
  INK_LOGICAL_WIDTH,
  type InkDeletedStroke,
  inkRenderingSchema,
  inkStrokeIdSchema,
  NOTE_COORD_MAX_X,
  NOTE_COORD_MAX_Y,
  NOTE_MAX_DELETED_POINTS,
  NOTE_MAX_POINTS_PER_STROKE,
  NOTE_MAX_TOTAL_POINTS,
  NOTE_PAPER_HEIGHT_DEFAULT,
  NOTE_PAPER_HEIGHT_MAX,
  type NoteBackground,
  type NoteDoc,
  noteDocSchema,
  writeKernelScratchDraftSchema,
} from '@tutor/contract';
import { z } from 'zod';

export type ScratchpadDeniedKind = 'denied_access' | 'denied_content';

export const scratchpadDeniedKindSchema = z.enum(['denied_access', 'denied_content']);

export const storedScratchVersionSchema = z.object({
  revision: z.number().int().nonnegative(),
  document: noteDocSchema,
  mutationId: writeKernelScratchDraftSchema.shape.mutationId.optional(),
  deniedReason: scratchpadDeniedKindSchema.optional(),
});

export type StoredScratchVersion = z.infer<typeof storedScratchVersionSchema>;

export const BLANK_SCRATCHPAD_DOC: NoteDoc = {
  version: 1,
  ink: { width: INK_LOGICAL_WIDTH, strokes: [] },
  paperHeightLogical: 400,
  background: 'grid',
};

const MIN_STROKE_WEIGHT = 0.25;
const MAX_STROKE_WEIGHT = 120;
const DEFAULT_STROKE_WEIGHT = 2.5;
const RGBA_FN_RE = /^(rgba|hsla)\(\s*([^,]+)\s*,\s*([^,]+)\s*,\s*([^,]+)\s*,\s*([^)]+)\s*\)$/i;

export function scratchDraftKey(scope: string, nodeId: string): string {
  return 'ownclass:scratchpad:v1:' + JSON.stringify([scope, nodeId]);
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function repairCssColorAlpha(rawColor: unknown): { readonly color: string; readonly changed: boolean } {
  if (typeof rawColor !== 'string' || rawColor.trim().length === 0) {
    return { color: '#1f2328', changed: true };
  }
  const trimmed = rawColor.trim();
  const match = RGBA_FN_RE.exec(trimmed);
  if (!match) {
    return { color: trimmed, changed: trimmed !== rawColor };
  }
  const fn = match[1] ?? 'rgba';
  const c1 = match[2] ?? '0';
  const c2 = match[3] ?? '0';
  const c3 = match[4] ?? '0';
  const rawAlpha = Number(match[5]);
  if (Number.isFinite(rawAlpha) && rawAlpha >= 0 && rawAlpha <= 1) {
    return { color: trimmed, changed: trimmed !== rawColor };
  }
  const safeAlpha = Number.isFinite(rawAlpha) ? clamp(rawAlpha, 0, 1) : 1;
  return {
    color: `${fn}(${c1.trim()}, ${c2.trim()}, ${c3.trim()}, ${safeAlpha})`,
    changed: true,
  };
}

function repairStrokeRendering(rawRendering: unknown): {
  readonly rendering: NoteDoc['ink']['strokes'][number]['rendering'];
  readonly changed: boolean;
} {
  if (rawRendering === undefined) return { rendering: undefined, changed: false };
  const direct = inkRenderingSchema.safeParse(rawRendering);
  if (direct.success) return { rendering: direct.data, changed: false };
  if (!isPlainRecord(rawRendering)) return { rendering: undefined, changed: true };
  const candidate: Record<string, unknown> = { ...rawRendering };
  if ('opacity' in candidate) {
    const rawOp = Number(candidate['opacity']);
    candidate['opacity'] = Number.isFinite(rawOp) ? clamp(rawOp, 0.05, 1) : 1;
  }
  const repaired = inkRenderingSchema.safeParse(candidate);
  return { rendering: repaired.success ? repaired.data : undefined, changed: true };
}

interface CleanPoint {
  readonly x: number;
  readonly y: number;
  readonly p: number;
  readonly t: number;
}

function downsamplePoints(points: readonly CleanPoint[], maxCount: number): CleanPoint[] {
  if (points.length <= maxCount) return [...points];
  if (maxCount <= 0) return [];
  if (maxCount === 1) return [points[0]!];
  const out: CleanPoint[] = [];
  const lastIndex = points.length - 1;
  for (let i = 0; i < maxCount; i += 1) {
    const srcIdx = Math.min(lastIndex, Math.round((i * lastIndex) / (maxCount - 1)));
    out.push(points[srcIdx]!);
  }
  return out;
}

function sanitizePointList(
  rawPoints: unknown,
  perStrokeCap: number,
): {
  readonly points: CleanPoint[];
  readonly changed: boolean;
  readonly clampedPoints: number;
} {
  if (!Array.isArray(rawPoints)) {
    return { points: [], changed: true, clampedPoints: 0 };
  }
  const cleaned: CleanPoint[] = [];
  let changed = false;
  let clampedPoints = 0;
  for (const rawPt of rawPoints) {
    if (!isPlainRecord(rawPt)) {
      changed = true;
      clampedPoints += 1;
      continue;
    }
    const rawX = typeof rawPt['x'] === 'number' ? rawPt['x'] : Number.NaN;
    const rawY = typeof rawPt['y'] === 'number' ? rawPt['y'] : Number.NaN;
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
      changed = true;
      clampedPoints += 1;
      continue;
    }
    const x = clamp(rawX, 0, NOTE_COORD_MAX_X);
    const y = clamp(rawY, 0, NOTE_COORD_MAX_Y);
    const rawP = typeof rawPt['p'] === 'number' ? rawPt['p'] : Number.NaN;
    const p = Number.isFinite(rawP) ? clamp(rawP, 0, 1) : 0.5;
    const rawT = typeof rawPt['t'] === 'number' ? rawPt['t'] : Number.NaN;
    const t = Number.isFinite(rawT) && rawT >= 0 ? rawT : 0;
    if (x !== rawX || y !== rawY || p !== rawP || t !== rawT) {
      changed = true;
      clampedPoints += 1;
    }
    cleaned.push({ x, y, p, t });
  }
  if (cleaned.length > perStrokeCap) {
    const excess = cleaned.length - perStrokeCap;
    return {
      points: downsamplePoints(cleaned, perStrokeCap),
      changed: true,
      clampedPoints: clampedPoints + excess,
    };
  }
  return { points: cleaned, changed, clampedPoints };
}

export interface RepairNoteDocResult {
  readonly doc: NoteDoc;
  readonly repaired: boolean;
  readonly droppedStrokes: number;
  readonly clampedPoints: number;
}

export interface RepairNoteDocOptions {
  readonly maxPointsPerStroke?: number | undefined;
  readonly maxTotalPoints?: number | undefined;
  readonly maxDeletedPoints?: number | undefined;
}

export function repairNoteDoc(
  rawInput: unknown,
  options?: RepairNoteDocOptions,
): RepairNoteDocResult {
  const maxPerStroke = clamp(
    Math.floor(options?.maxPointsPerStroke ?? NOTE_MAX_POINTS_PER_STROKE),
    2,
    NOTE_MAX_POINTS_PER_STROKE,
  );
  const maxTotal = clamp(
    Math.floor(options?.maxTotalPoints ?? NOTE_MAX_TOTAL_POINTS),
    10,
    NOTE_MAX_TOTAL_POINTS,
  );
  const maxDeleted = clamp(
    Math.floor(options?.maxDeletedPoints ?? NOTE_MAX_DELETED_POINTS),
    0,
    NOTE_MAX_DELETED_POINTS,
  );

  if (!isPlainRecord(rawInput)) {
    return { doc: BLANK_SCRATCHPAD_DOC, repaired: true, droppedStrokes: 0, clampedPoints: 0 };
  }

  let repaired = rawInput['version'] !== 1;
  const rawBg = rawInput['background'];
  const background: NoteBackground =
    rawBg === 'white' || rawBg === 'grid' || rawBg === 'line' ? rawBg : 'grid';
  if (rawBg !== undefined && rawBg !== background) repaired = true;

  const rawHeight = rawInput['paperHeightLogical'];
  let paperHeightLogical = NOTE_PAPER_HEIGHT_DEFAULT;
  if (typeof rawHeight === 'number' && Number.isFinite(rawHeight)) {
    const rounded = clamp(Math.round(rawHeight), 1, NOTE_PAPER_HEIGHT_MAX);
    if (rounded !== rawHeight) repaired = true;
    paperHeightLogical = rounded;
  } else if (rawHeight !== undefined) {
    repaired = true;
  }

  const rawInk = isPlainRecord(rawInput['ink']) ? rawInput['ink'] : null;
  if (!rawInk) {
    return {
      doc: { version: 1, ink: { width: INK_LOGICAL_WIDTH, strokes: [] }, paperHeightLogical, background },
      repaired: true,
      droppedStrokes: 0,
      clampedPoints: 0,
    };
  }
  if (rawInk['width'] !== INK_LOGICAL_WIDTH) repaired = true;

  const seenIds = new Set<string>();
  let droppedStrokes = 0;
  let clampedPoints = 0;

  const rawStrokes = Array.isArray(rawInk['strokes']) ? rawInk['strokes'] : [];
  if (!Array.isArray(rawInk['strokes'])) repaired = true;

  const liveStrokes: NoteDoc['ink']['strokes'] = [];
  for (const rawStroke of rawStrokes) {
    if (!isPlainRecord(rawStroke)) {
      repaired = true;
      droppedStrokes += 1;
      continue;
    }
    const pts = sanitizePointList(rawStroke['points'], maxPerStroke);
    clampedPoints += pts.clampedPoints;
    if (pts.changed) repaired = true;
    if (pts.points.length === 0) {
      repaired = true;
      droppedStrokes += 1;
      continue;
    }
    const tool = rawStroke['tool'] === 'highlighter' ? 'highlighter' : 'pen';
    if (rawStroke['tool'] !== tool) repaired = true;

    const colorRes = repairCssColorAlpha(rawStroke['color']);
    if (colorRes.changed) repaired = true;

    const rawWeight = typeof rawStroke['weight'] === 'number' ? rawStroke['weight'] : Number.NaN;
    const weight =
      Number.isFinite(rawWeight) && rawWeight > 0
        ? clamp(rawWeight, MIN_STROKE_WEIGHT, MAX_STROKE_WEIGHT)
        : DEFAULT_STROKE_WEIGHT;
    if (weight !== rawWeight) repaired = true;

    const renderingRes = repairStrokeRendering(rawStroke['rendering']);
    if (renderingRes.changed) repaired = true;

    let validId: string | undefined;
    if (rawStroke['id'] !== undefined) {
      const idCheck = inkStrokeIdSchema.safeParse(rawStroke['id']);
      if (idCheck.success && !seenIds.has(idCheck.data)) {
        validId = idCheck.data;
        seenIds.add(validId);
      } else {
        repaired = true;
      }
    }

    const rawStarted = rawStroke['startedAt'];
    const startedAt =
      typeof rawStarted === 'number' && Number.isInteger(rawStarted) && rawStarted > 0
        ? rawStarted
        : undefined;
    if (rawStarted !== undefined && startedAt === undefined) repaired = true;

    const rawPointer = rawStroke['pointer'];
    const pointer =
      rawPointer === 'pen' || rawPointer === 'touch' || rawPointer === 'mouse'
        ? rawPointer
        : undefined;
    if (rawPointer !== undefined && pointer === undefined) repaired = true;

    liveStrokes.push({
      tool,
      color: colorRes.color,
      weight,
      points: pts.points,
      ...(renderingRes.rendering ? { rendering: renderingRes.rendering } : {}),
      ...(validId ? { id: validId } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(pointer !== undefined ? { pointer } : {}),
    });
  }

  let totalLivePoints = liveStrokes.reduce((sum, s) => sum + s.points.length, 0);
  if (totalLivePoints > maxTotal) {
    repaired = true;
    const excessBefore = totalLivePoints - maxTotal;
    clampedPoints += excessBefore;
    if (liveStrokes.length > maxTotal) {
      const trimmedStrokes = liveStrokes.slice(0, maxTotal).map((s) => ({
        ...s,
        points: downsamplePoints(s.points, 1),
      }));
      droppedStrokes += liveStrokes.length - trimmedStrokes.length;
      liveStrokes.length = 0;
      liveStrokes.push(...trimmedStrokes);
    } else {
      const ratio = maxTotal / totalLivePoints;
      let remainingBudget = maxTotal;
      for (let i = 0; i < liveStrokes.length; i += 1) {
        const stroke = liveStrokes[i]!;
        const strokesLeft = liveStrokes.length - i;
        const minNeededAfter = strokesLeft - 1;
        const minForThis = stroke.points.length >= 2 && remainingBudget - minNeededAfter >= 2 ? 2 : 1;
        const target = clamp(
          Math.floor(stroke.points.length * ratio),
          minForThis,
          Math.max(1, remainingBudget - minNeededAfter),
        );
        const nextPts = downsamplePoints(stroke.points, target);
        liveStrokes[i] = { ...stroke, points: nextPts };
        remainingBudget -= nextPts.length;
      }
    }
    totalLivePoints = liveStrokes.reduce((sum, s) => sum + s.points.length, 0);
  }

  let deletedStrokes: InkDeletedStroke[] | undefined;
  if (rawInk['deleted'] !== undefined) {
    if (!Array.isArray(rawInk['deleted']) || maxDeleted <= 0) {
      repaired = true;
    } else {
      const parsedDeleted: InkDeletedStroke[] = [];
      let fallbackIdx = 0;
      for (const rawDel of rawInk['deleted']) {
        if (!isPlainRecord(rawDel)) {
          repaired = true;
          continue;
        }
        const pts = sanitizePointList(rawDel['points'], maxPerStroke);
        if (pts.changed) repaired = true;
        clampedPoints += pts.clampedPoints;
        if (pts.points.length === 0) {
          repaired = true;
          continue;
        }
        const idParsed = inkStrokeIdSchema.safeParse(rawDel['id']);
        let id = idParsed.success && !seenIds.has(idParsed.data) ? idParsed.data : '';
        if (!id) {
          repaired = true;
          do {
            fallbackIdx += 1;
            id = `repaired_del_${fallbackIdx}_${Date.now()}`.slice(0, 40);
          } while (seenIds.has(id));
        }
        seenIds.add(id);

        const rawDeletedAt = rawDel['deletedAt'];
        const deletedAt =
          typeof rawDeletedAt === 'number' && Number.isInteger(rawDeletedAt) && rawDeletedAt > 0
            ? rawDeletedAt
            : Date.now();
        if (deletedAt !== rawDeletedAt) repaired = true;

        const rawDeletedBy = rawDel['deletedBy'];
        const deletedBy =
          rawDeletedBy === 'eraser' || rawDeletedBy === 'clear' || rawDeletedBy === 'undo'
            ? rawDeletedBy
            : 'eraser';
        if (deletedBy !== rawDeletedBy) repaired = true;

        const colorRes = repairCssColorAlpha(rawDel['color']);
        const rawWeight = typeof rawDel['weight'] === 'number' ? rawDel['weight'] : Number.NaN;
        const weight =
          Number.isFinite(rawWeight) && rawWeight > 0
            ? clamp(rawWeight, MIN_STROKE_WEIGHT, MAX_STROKE_WEIGHT)
            : DEFAULT_STROKE_WEIGHT;

        parsedDeleted.push({
          id,
          tool: rawDel['tool'] === 'highlighter' ? 'highlighter' : 'pen',
          color: colorRes.color,
          weight,
          points: pts.points,
          deletedAt,
          deletedBy,
        });
      }
      let delPoints = parsedDeleted.reduce((sum, s) => sum + s.points.length, 0);
      while (delPoints > maxDeleted && parsedDeleted.length > 0) {
        const evicted = parsedDeleted.shift();
        if (evicted) {
          delPoints -= evicted.points.length;
          repaired = true;
        }
      }
      if (parsedDeleted.length > 0) {
        deletedStrokes = parsedDeleted;
      }
    }
  }

  const candidateDoc: NoteDoc = {
    version: 1,
    ink: {
      width: INK_LOGICAL_WIDTH,
      strokes: liveStrokes,
      ...(deletedStrokes && deletedStrokes.length > 0 ? { deleted: deletedStrokes } : {}),
    },
    paperHeightLogical,
    background,
  };

  const validated = noteDocSchema.safeParse(candidateDoc);
  if (validated.success) {
    return { doc: validated.data, repaired, droppedStrokes, clampedPoints };
  }
  return { doc: BLANK_SCRATCHPAD_DOC, repaired: true, droppedStrokes, clampedPoints };
}

/**
 * 针对云端 413 / 422 体积超限响应的主动瘦身修复：
 * 清空已擦除历史记录并对高密笔画做均匀抽稀，在完整保留全部在场手写笔画的前提下大幅压缩请求体积。
 */
export function trimOversizedNoteDoc(doc: NoteDoc): NoteDoc {
  return repairNoteDoc(doc, {
    maxPointsPerStroke: 160,
    maxTotalPoints: 60_000,
    maxDeletedPoints: 0,
  }).doc;
}

export function parseStoredScratchpadVersion(rawJson: string): {
  readonly version: StoredScratchVersion;
  readonly repaired: boolean;
} | null {
  try {
    const raw: unknown = JSON.parse(rawJson);
    if (!isPlainRecord(raw)) return null;
    const direct = storedScratchVersionSchema.safeParse(raw);
    if (direct.success) {
      return { version: direct.data, repaired: false };
    }
    const docRepair = repairNoteDoc(raw['document']);
    const candidate = {
      revision: typeof raw['revision'] === 'number' && Number.isInteger(raw['revision']) && raw['revision'] >= 0
        ? raw['revision']
        : 0,
      document: docRepair.doc,
      ...(typeof raw['mutationId'] === 'string' ? { mutationId: raw['mutationId'] } : {}),
      ...(raw['deniedReason'] === 'denied_access' || raw['deniedReason'] === 'denied_content'
        ? { deniedReason: raw['deniedReason'] }
        : {}),
    };
    const parsed = storedScratchVersionSchema.safeParse(candidate);
    if (!parsed.success) return null;
    return { version: parsed.data, repaired: docRepair.repaired };
  } catch {
    return null;
  }
}

export function classifyScratchpadHttpFailure(
  status: number,
  errorCode?: string | undefined,
): ScratchpadDeniedKind | 'conflict' | 'transient' {
  if (status === 403) return 'denied_access';
  if (status === 409) {
    return errorCode === 'DRAFT_LOCKED' ? 'denied_access' : 'conflict';
  }
  if (status === 413 || status === 422 || status === 400) {
    return 'denied_content';
  }
  return 'transient';
}
