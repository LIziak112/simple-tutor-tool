/**
 * @ownclass/ink-kit — Pure UI Ink Primitives Layer (P1-8 & PR #214 live-stroke hardened)
 *
 * Architectural boundary: MUST NEVER depend on `@learning-kernel/*` or `@ownclass/cognitive-core`.
 */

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

/**
 * Pure UI Ink Engine: palm rejection, live active-stroke capture with transient predicted points,
 * press-gated tombstone erasing, single-step undo across dual-segment splits, and pointerCancel handling.
 */
export class InkCanvasEngine {
  private strokes: InkKitStroke[];
  private undoStack: InkKitStroke[][] = [];
  private redoStack: InkKitStroke[][] = [];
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

  constructor(options?: {
    readonly initialStrokes?: readonly InkKitStroke[];
    readonly toolbar?: Partial<InkToolbarState>;
    readonly palmConfig?: Partial<PalmRejectionConfig>;
    readonly allowTouchDraw?: boolean;
    readonly deferEraseUntilPointerUp?: boolean;
    readonly maxHistory?: number;
  }) {
    this.strokes = (options?.initialStrokes ?? []).map((s) => ({ ...s, points: [...s.points] }));
    this.strokeSeq = parseMaxStrokeSeq(this.strokes);
    this.toolbar = { ...DEFAULT_INK_TOOLBAR, ...(options?.toolbar ?? {}) };
    this.palmConfig = { ...DEFAULT_PALM_REJECTION, ...(options?.palmConfig ?? {}) };
    this.allowTouchDraw = options?.allowTouchDraw ?? true;
    this.deferEraseUntilPointerUp = options?.deferEraseUntilPointerUp ?? false;
    this.maxHistory = options?.maxHistory ?? 100;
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
    this.strokes = strokes.map((s) => ({ ...s, points: [...s.points] }));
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
    this.strokes = this.strokes.map((s) => (s.deleted ? s : { ...s, deleted: true }));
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
    if (this.undoStack.length > this.maxHistory) this.undoStack.shift();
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
    this.activeStroke = {
      pointerId: sample.pointerId,
      strokeId: `stk_${this.strokeSeq}`,
      tool: this.toolbar.activeTool,
      color: this.toolbar.color,
      width: this.toolbar.width,
      layoutRevision,
      points: [{ x: sample.x, y: sample.y, pressure: sample.pressure, timestampMs: sample.timestampMs }],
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
    this.activeStroke.points.push({
      x: sample.x,
      y: sample.y,
      pressure: sample.pressure,
      timestampMs: sample.timestampMs,
    });
    this.activeStroke.transientPoints = (predictedSamples ?? [])
      .filter((p) => p.pointerId === sample.pointerId)
      .map((p) => ({
        x: p.x,
        y: p.y,
        pressure: p.pressure,
        timestampMs: p.timestampMs,
      }));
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

    const lastPt = remappedResumePoint ?? this.activeStroke.points.at(-1);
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

  private eraseAt(x: number, y: number): readonly string[] {
    const r2 = this.toolbar.eraserRadiusPx * this.toolbar.eraserRadiusPx;
    const hitIds: string[] = [];
    const pendingIds = this.erasingGesture?.pendingIds;
    for (const s of this.strokes) {
      if (s.deleted === true || pendingIds?.has(s.strokeId)) continue;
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
    this.strokes = this.strokes.map((s) => (hitIds.has(s.strokeId) ? { ...s, deleted: true } : s));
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
    this.strokes = prev;
    return true;
  }

  redo(): boolean {
    if (this.erasingGesture?.pendingIds) return false;
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push(this.strokes.map((s) => ({ ...s, points: [...s.points] })));
    this.strokes = next;
    return true;
  }
}
