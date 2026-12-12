/**
 * @ownclass/ink-kit — Pure UI Ink Primitives Layer (P1-8 & PR #214 / PR-8 hardened)
 *
 * Architectural boundary: MUST NEVER depend on `@learning-kernel/*` or `@ownclass/cognitive-core`.
 */

export const INK_MIN_SAMPLE_DISTANCE_LOGICAL = 0.35;
export const MAX_DELETED_POINTS = 8_000;
const MAX_UNDO_POINTS_BUDGET = 200_000;

export interface InkStrokePoint {
  readonly x: number;
  readonly y: number;
  readonly pressure: number;
  readonly timestampMs: number;
}

export interface InkKitStroke {
  readonly strokeId: string;
  readonly tool: 'pen' | 'highlighter';
  readonly color: string;
  readonly width: number;
  readonly points: readonly InkStrokePoint[];
  readonly deleted?: boolean;
  readonly layoutRevision?: number;
}

export interface ActiveInkStrokeSnapshot {
  readonly strokeId: string;
  readonly tool: 'pen' | 'highlighter';
  readonly color: string;
  readonly width: number;
  readonly layoutRevision: number;
  readonly points: readonly InkStrokePoint[];
  readonly transientPoints: readonly InkStrokePoint[];
}

type FinishedInkGesture =
  | { readonly kind: 'stroke'; readonly stroke: InkKitStroke }
  | { readonly kind: 'erase' };

export interface PointerSample {
  readonly pointerId: number;
  readonly pointerType: 'pen' | 'touch' | 'mouse';
  readonly x: number;
  readonly y: number;
  readonly pressure: number;
  readonly contactWidth?: number;
  readonly contactHeight?: number;
  readonly timestampMs: number;
}

export interface PalmRejectionConfig {
  readonly rejectTouchWhenPenSeen: boolean;
  readonly maxTouchContactPx: number;
}

export const DEFAULT_PALM_REJECTION: PalmRejectionConfig = {
  rejectTouchWhenPenSeen: true,
  maxTouchContactPx: 32,
};

export interface InkToolbarState {
  readonly activeTool: 'pen' | 'highlighter' | 'eraser';
  readonly color: string;
  readonly width: number;
  readonly eraserRadiusPx: number;
}

export const DEFAULT_INK_TOOLBAR: InkToolbarState = {
  activeTool: 'pen',
  color: '#0F172A',
  width: 2.5,
  eraserRadiusPx: 12,
};

export function quantizeInkCoordinate(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function quantizeInkPressure(pressure: number): number {
  if (!Number.isFinite(pressure) || pressure <= 0) return 0.5;
  return Math.max(0.01, Math.min(1, Math.round(pressure * 100) / 100));
}

export function quantizeInkPoint(point: InkStrokePoint): InkStrokePoint {
  return {
    x: quantizeInkCoordinate(point.x),
    y: quantizeInkCoordinate(point.y),
    pressure: quantizeInkPressure(point.pressure),
    timestampMs: Number.isFinite(point.timestampMs) ? Math.round(point.timestampMs) : 0,
  };
}

export function dedupAndQuantizeStrokePoints(
  points: readonly InkStrokePoint[],
  minDistance = INK_MIN_SAMPLE_DISTANCE_LOGICAL,
): InkStrokePoint[] {
  if (points.length === 0) return [];
  const first = quantizeInkPoint(points[0]!);
  if (points.length === 1) return [first];
  const minDistSq = minDistance * minDistance;
  const out: InkStrokePoint[] = [first];
  let lastKept = first;
  for (let i = 1; i < points.length; i++) {
    const candidate = quantizeInkPoint(points[i]!);
    const dx = candidate.x - lastKept.x;
    const dy = candidate.y - lastKept.y;
    if (dx * dx + dy * dy >= minDistSq) {
      out.push(candidate);
      lastKept = candidate;
    }
  }
  return out;
}

/**
 * Evicts soft-deleted (`deleted: true`) strokes in FIFO order (oldest tombstones first)
 * whenever cumulative deleted point count exceeds `maxDeletedPoints`, preserving 100%
 * of active visible strokes untouched.
 */
export function evictDeletedInkStrokes<
  T extends { readonly strokeId?: string; readonly deleted?: boolean; readonly points: readonly unknown[] },
>(
  strokes: readonly T[],
  maxDeletedPoints = MAX_DELETED_POINTS,
  deletedSeqById?: ReadonlyMap<string, number>,
): T[] {
  let deletedPoints = 0;
  const deletedIndices: number[] = [];
  for (let i = 0; i < strokes.length; i++) {
    const s = strokes[i]!;
    if (s.deleted === true) {
      deletedPoints += s.points.length;
      deletedIndices.push(i);
    }
  }
  if (deletedPoints <= maxDeletedPoints || deletedIndices.length === 0) {
    return [...strokes];
  }
  if (deletedSeqById && deletedSeqById.size > 0) {
    deletedIndices.sort((a, b) => {
      const seqA = strokes[a]?.strokeId ? deletedSeqById.get(strokes[a]!.strokeId!) : undefined;
      const seqB = strokes[b]?.strokeId ? deletedSeqById.get(strokes[b]!.strokeId!) : undefined;
      const ordA = seqA ?? a;
      const ordB = seqB ?? b;
      return ordA !== ordB ? ordA - ordB : a - b;
    });
  }
  const evictedIdx = new Set<number>();
  for (const idx of deletedIndices) {
    if (deletedPoints <= maxDeletedPoints) break;
    deletedPoints -= strokes[idx]!.points.length;
    evictedIdx.add(idx);
  }
  return strokes.filter((_, idx) => !evictedIdx.has(idx));
}

function parseMaxStrokeSeq(strokes: readonly InkKitStroke[]): number {
  let max = 0;
  for (const s of strokes) {
    const m = /^stk_(\d+)$/.exec(s.strokeId);
    if (m && m[1]) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > max) max = n;
    }
  }
  return Math.max(max, strokes.length);
}

function countSnapshotPoints(strokes: readonly InkKitStroke[]): number {
  let sum = 0;
  for (const s of strokes) sum += s.points.length;
  return sum;
}

/**
 * Pure UI Ink Engine: palm rejection, live active-stroke capture with transient predicted points,
 * micro-jitter deduplication (< 0.35 logical px), coordinate quantization, press-gated tombstone
 * erasing with bounded MAX_DELETED_POINTS FIFO eviction, single-step undo across dual-segment splits,
 * and pointerCancel handling.
 */
export class InkCanvasEngine {
  private strokes: InkKitStroke[];
  private undoStack: InkKitStroke[][] = [];
  private redoStack: InkKitStroke[][] = [];
  private readonly deletedSeqById = new Map<string, number>();
  private deleteSeq = 0;
  private activeStroke: {
    readonly pointerId: number;
    strokeId: string;
    tool: 'pen' | 'highlighter';
    color: string;
    width: number;
    layoutRevision: number;
    points: InkStrokePoint[];
    transientPoints: InkStrokePoint[];
    undoPushedForGesture: boolean;
  } | null = null;
  private erasingGesture: { readonly pointerId: number; readonly pendingIds: Set<string> | null } | null = null;
  private seenPen = false;
  private strokeSeq: number;
  private toolbar: InkToolbarState;
  private readonly palmConfig: PalmRejectionConfig;
  private allowTouchDraw: boolean;
  private readonly deferEraseUntilPointerUp: boolean;
  private readonly maxHistory: number;
  private readonly maxDeletedPoints: number;
  private readonly minSampleDistance: number;
  private readonly minSampleDistanceSq: number;

  constructor(options?: {
    readonly initialStrokes?: readonly InkKitStroke[];
    readonly toolbar?: Partial<InkToolbarState>;
    readonly palmConfig?: Partial<PalmRejectionConfig>;
    readonly allowTouchDraw?: boolean;
    readonly deferEraseUntilPointerUp?: boolean;
    readonly maxHistory?: number;
    readonly maxDeletedPoints?: number;
    readonly minSampleDistance?: number;
  }) {
    this.maxDeletedPoints = Math.max(0, options?.maxDeletedPoints ?? MAX_DELETED_POINTS);
    this.minSampleDistance = Math.max(0, options?.minSampleDistance ?? INK_MIN_SAMPLE_DISTANCE_LOGICAL);
    this.minSampleDistanceSq = this.minSampleDistance * this.minSampleDistance;
    const normalizedInitial = (options?.initialStrokes ?? []).map((s) => ({
      ...s,
      points: dedupAndQuantizeStrokePoints(s.points, this.minSampleDistance),
    }));
    for (const s of normalizedInitial) {
      if (s.deleted) this.deletedSeqById.set(s.strokeId, ++this.deleteSeq);
    }
    this.strokes = evictDeletedInkStrokes(normalizedInitial, this.maxDeletedPoints, this.deletedSeqById);
    this.pruneDeletedSeqMap();
    this.strokeSeq = parseMaxStrokeSeq(this.strokes);
    this.toolbar = { ...DEFAULT_INK_TOOLBAR, ...(options?.toolbar ?? {}) };
    this.palmConfig = { ...DEFAULT_PALM_REJECTION, ...(options?.palmConfig ?? {}) };
    this.allowTouchDraw = options?.allowTouchDraw ?? true;
    this.deferEraseUntilPointerUp = options?.deferEraseUntilPointerUp ?? false;
    this.maxHistory = options?.maxHistory ?? 100;
  }

  private pruneDeletedSeqMap(): void {
    const presentDeleted = new Set<string>();
    for (const s of this.strokes) {
      if (s.deleted) presentDeleted.add(s.strokeId);
    }
    for (const id of [...this.deletedSeqById.keys()]) {
      if (!presentDeleted.has(id)) this.deletedSeqById.delete(id);
    }
  }

  private evictTombstones(): void {
    this.strokes = evictDeletedInkStrokes(this.strokes, this.maxDeletedPoints, this.deletedSeqById);
    this.pruneDeletedSeqMap();
  }

  getToolbar(): InkToolbarState {
    return this.toolbar;
  }

  setToolbar(patch: Partial<InkToolbarState>): void {
    this.toolbar = { ...this.toolbar, ...patch };
  }

  getAllowTouchDraw(): boolean {
    return this.allowTouchDraw;
  }

  setAllowTouchDraw(allow: boolean): void {
    this.allowTouchDraw = allow;
  }

  getStrokes(): readonly InkKitStroke[] {
    return this.strokes;
  }

  getVisibleStrokes(): readonly InkKitStroke[] {
    const pendingIds = this.erasingGesture?.pendingIds;
    return this.strokes.filter((s) => s.deleted !== true && !pendingIds?.has(s.strokeId));
  }

  getActiveStroke(): ActiveInkStrokeSnapshot | null {
    if (!this.activeStroke) return null;
    return {
      strokeId: this.activeStroke.strokeId,
      tool: this.activeStroke.tool,
      color: this.activeStroke.color,
      width: this.activeStroke.width,
      layoutRevision: this.activeStroke.layoutRevision,
      points: [...this.activeStroke.points],
      transientPoints: [...this.activeStroke.transientPoints],
    };
  }

  replaceStrokes(strokes: readonly InkKitStroke[]): void {
    if (this.activeStroke) return;
    this.deletedSeqById.clear();
    this.deleteSeq = 0;
    const normalized = strokes.map((s) => {
      if (s.deleted) this.deletedSeqById.set(s.strokeId, ++this.deleteSeq);
      return {
        ...s,
        points: dedupAndQuantizeStrokePoints(s.points, this.minSampleDistance),
      };
    });
    this.strokes = evictDeletedInkStrokes(normalized, this.maxDeletedPoints, this.deletedSeqById);
    this.pruneDeletedSeqMap();
    this.strokeSeq = Math.max(this.strokeSeq, parseMaxStrokeSeq(this.strokes));
  }

  isDrawing(): boolean {
    return this.activeStroke !== null;
  }

  canUndo(): boolean {
    return !this.erasingGesture?.pendingIds && this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return !this.erasingGesture?.pendingIds && this.redoStack.length > 0;
  }

  clear(): boolean {
    this.activeStroke = null;
    this.erasingGesture = null;
    if (!this.strokes.some((s) => !s.deleted)) return false;
    this.pushUndoSnapshot();
    this.strokes = this.strokes.map((s) => {
      if (s.deleted) return s;
      this.deletedSeqById.set(s.strokeId, ++this.deleteSeq);
      return { ...s, deleted: true };
    });
    this.evictTombstones();
    return true;
  }

  isPalmRejected(sample: PointerSample): boolean {
    if (sample.pointerType === 'pen') {
      this.seenPen = true;
      return false;
    }
    if (sample.pointerType === 'touch') {
      if (!this.allowTouchDraw) return true;
      if (this.palmConfig.rejectTouchWhenPenSeen && this.seenPen) return true;
      if (
        (sample.contactWidth !== undefined && sample.contactWidth > this.palmConfig.maxTouchContactPx) ||
        (sample.contactHeight !== undefined && sample.contactHeight > this.palmConfig.maxTouchContactPx)
      ) {
        return true;
      }
    }
    return false;
  }

  private pushUndoSnapshot(): void {
    this.undoStack.push(this.strokes.map((s) => ({ ...s, points: [...s.points] })));
    while (this.undoStack.length > this.maxHistory) {
      this.undoStack.shift();
    }
    let undoPoints = 0;
    for (const snap of this.undoStack) undoPoints += countSnapshotPoints(snap);
    while (this.undoStack.length > 1 && undoPoints > MAX_UNDO_POINTS_BUDGET) {
      const dropped = this.undoStack.shift();
      if (dropped) undoPoints -= countSnapshotPoints(dropped);
    }
    this.redoStack = [];
  }

  onPointerDown(sample: PointerSample, layoutRevision = 0): { readonly accepted: boolean; readonly erasedIds?: readonly string[] } {
    if (this.isPalmRejected(sample)) return { accepted: false };
    if (this.deferEraseUntilPointerUp && (this.activeStroke || this.erasingGesture)) {
      return { accepted: false };
    }

    if (this.toolbar.activeTool === 'eraser') {
      this.erasingGesture = {
        pointerId: sample.pointerId,
        pendingIds: this.deferEraseUntilPointerUp ? new Set() : null,
      };
      const erasedIds = this.eraseAt(sample.x, sample.y);
      return { accepted: true, erasedIds };
    }

    if (this.activeStroke && this.activeStroke.pointerId !== sample.pointerId) {
      return { accepted: false };
    }

    this.strokeSeq += 1;
    const firstPoint = quantizeInkPoint({
      x: sample.x,
      y: sample.y,
      pressure: sample.pressure,
      timestampMs: sample.timestampMs,
    });
    this.activeStroke = {
      pointerId: sample.pointerId,
      strokeId: `stk_${this.strokeSeq}`,
      tool: this.toolbar.activeTool,
      color: this.toolbar.color,
      width: this.toolbar.width,
      layoutRevision,
      points: [firstPoint],
      transientPoints: [],
      undoPushedForGesture: false,
    };
    return { accepted: true };
  }

  onPointerMove(
    sample: PointerSample,
    predictedSamples?: readonly PointerSample[]
  ): { readonly accepted: boolean; readonly erasedIds?: readonly string[] } {
    const isErasing = this.deferEraseUntilPointerUp
      ? this.erasingGesture !== null
      : this.toolbar.activeTool === 'eraser';
    if (isErasing) {
      if (this.erasingGesture?.pointerId !== sample.pointerId || this.isPalmRejected(sample)) {
        return { accepted: false };
      }
      return { accepted: true, erasedIds: this.eraseAt(sample.x, sample.y) };
    }
    if (!this.activeStroke || this.activeStroke.pointerId !== sample.pointerId) {
      return { accepted: false };
    }
    const nextPoint = quantizeInkPoint({
      x: sample.x,
      y: sample.y,
      pressure: sample.pressure,
      timestampMs: sample.timestampMs,
    });
    const prevPoint = this.activeStroke.points.at(-1);
    if (!prevPoint) {
      this.activeStroke.points.push(nextPoint);
    } else {
      const dx = nextPoint.x - prevPoint.x;
      const dy = nextPoint.y - prevPoint.y;
      if (dx * dx + dy * dy >= this.minSampleDistanceSq) {
        this.activeStroke.points.push(nextPoint);
      }
    }
    this.activeStroke.transientPoints = (predictedSamples ?? [])
      .filter((p) => p.pointerId === sample.pointerId)
      .map((p) =>
        quantizeInkPoint({
          x: p.x,
          y: p.y,
          pressure: p.pressure,
          timestampMs: p.timestampMs,
        }),
      );
    return { accepted: true };
  }

  onPointerUp(pointerId: number): InkKitStroke | null {
    const finished = this.finishPointerGesture(pointerId);
    return finished?.kind === 'stroke' ? finished.stroke : null;
  }

  finishPointerGesture(pointerId: number): FinishedInkGesture | null {
    if (this.erasingGesture?.pointerId === pointerId) {
      const { pendingIds } = this.erasingGesture;
      this.erasingGesture = null;
      return pendingIds?.size && this.commitErasedStrokes(pendingIds) ? { kind: 'erase' } : null;
    }
    if (!this.activeStroke || this.activeStroke.pointerId !== pointerId) return null;
    const finalized: InkKitStroke = {
      strokeId: this.activeStroke.strokeId,
      tool: this.activeStroke.tool,
      color: this.activeStroke.color,
      width: this.activeStroke.width,
      layoutRevision: this.activeStroke.layoutRevision,
      points: [...this.activeStroke.points],
    };
    if (!this.activeStroke.undoPushedForGesture) {
      this.pushUndoSnapshot();
    }
    this.strokes = [...this.strokes, finalized];
    this.activeStroke = null;
    return { kind: 'stroke', stroke: finalized };
  }

  onPointerCancel(pointerId: number): void {
    if (this.erasingGesture?.pointerId === pointerId) {
      this.erasingGesture = null;
    }
    if (this.activeStroke && this.activeStroke.pointerId === pointerId) {
      this.activeStroke = null;
    }
  }

  splitActiveStrokeOnLayoutShift(nextLayoutRevision: number, remappedResumePoint?: InkStrokePoint): InkKitStroke | null {
    if (!this.activeStroke) return null;
    if (!this.activeStroke.undoPushedForGesture) {
      this.pushUndoSnapshot();
      this.activeStroke.undoPushedForGesture = true;
    }
    const sealed: InkKitStroke = {
      strokeId: this.activeStroke.strokeId,
      tool: this.activeStroke.tool,
      color: this.activeStroke.color,
      width: this.activeStroke.width,
      layoutRevision: this.activeStroke.layoutRevision,
      points: [...this.activeStroke.points],
    };
    this.strokes = [...this.strokes, sealed];

    const lastPt = remappedResumePoint ? quantizeInkPoint(remappedResumePoint) : this.activeStroke.points.at(-1);
    this.strokeSeq += 1;
    this.activeStroke = {
      ...this.activeStroke,
      strokeId: `stk_${this.strokeSeq}`,
      layoutRevision: nextLayoutRevision,
      points: lastPt ? [lastPt] : [],
      transientPoints: [],
    };
    return sealed;
  }

  private readonly strokeBoundsCache = new WeakMap<
    InkKitStroke,
    { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number }
  >();

  private getStrokeBounds(s: InkKitStroke) {
    let box = this.strokeBoundsCache.get(s);
    if (!box) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of s.points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      box = { minX, minY, maxX, maxY };
      this.strokeBoundsCache.set(s, box);
    }
    return box;
  }

  private eraseAt(x: number, y: number): readonly string[] {
    const r = this.toolbar.eraserRadiusPx;
    const r2 = r * r;
    const hitIds: string[] = [];
    const pendingIds = this.erasingGesture?.pendingIds;
    for (const s of this.strokes) {
      if (s.deleted === true || pendingIds?.has(s.strokeId) || s.points.length === 0) continue;
      const box = this.getStrokeBounds(s);
      if (x + r < box.minX || x - r > box.maxX || y + r < box.minY || y - r > box.maxY) continue;
      const hit = s.points.some((p) => {
        const dx = p.x - x;
        const dy = p.y - y;
        return dx * dx + dy * dy <= r2;
      });
      if (hit) hitIds.push(s.strokeId);
    }
    if (hitIds.length === 0) return [];
    if (pendingIds) {
      for (const id of hitIds) pendingIds.add(id);
    } else {
      this.commitErasedStrokes(new Set(hitIds));
    }
    return hitIds;
  }

  private commitErasedStrokes(hitIds: ReadonlySet<string>): boolean {
    if (!this.strokes.some((s) => !s.deleted && hitIds.has(s.strokeId))) return false;
    this.pushUndoSnapshot();
    this.strokes = this.strokes.map((s) => {
      if (!hitIds.has(s.strokeId)) return s;
      if (!s.deleted) this.deletedSeqById.set(s.strokeId, ++this.deleteSeq);
      return { ...s, deleted: true };
    });
    this.evictTombstones();
    return true;
  }

  undo(): boolean {
    if (this.erasingGesture?.pendingIds) return false;
    if (this.activeStroke) {
      this.activeStroke = null;
    }
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push(this.strokes.map((s) => ({ ...s, points: [...s.points] })));
    this.strokes = evictDeletedInkStrokes(prev, this.maxDeletedPoints, this.deletedSeqById);
    this.pruneDeletedSeqMap();
    return true;
  }

  redo(): boolean {
    if (this.erasingGesture?.pendingIds) return false;
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push(this.strokes.map((s) => ({ ...s, points: [...s.points] })));
    this.strokes = evictDeletedInkStrokes(next, this.maxDeletedPoints, this.deletedSeqById);
    this.pruneDeletedSeqMap();
    return true;
  }
}
