/**
 * Unified `@ownclass/ink-kit` <-> `InkDoc` Paper Bridge (`P1-1` / `G5` `PaperEditor` Consolidation).
 *
 * Eliminates duplicate interactive stroke state, undo/redo history, palm rejection, micro-jitter
 * deduplication, and FIFO tombstone eviction by making `InkCanvasEngine` from `@ownclass/ink-kit`
 * the single handwriting state machine behind both `InkKitPaperPad` (Canvas 2D) and `HeadlessPaperPad`.
 */
import {
  DEFAULT_INK_TOOLBAR,
  InkCanvasEngine,
  type InkKitStroke,
  type InkStrokePoint as InkKitPoint,
  MAX_DELETED_POINTS,
  type PointerSample,
} from '@ownclass/ink-kit';
import type {
  InkDeletedStroke,
  InkProfileConfig,
  QuestionProcessFinish,
} from '@tutor/contract';
import { mintStrokeId } from './engine/history';
import { renderInkSnapshot } from './render-ink-snapshot';
import type { InkChangeReason, InkDoc, InkEngine } from './engine/ink-engine';
import {
  INK_ERASE_RADIUS,
  INK_HIGHLIGHTER,
  INK_LOGICAL_WIDTH,
  INK_PEN_COLORS,
  INK_PEN_SIZES,
  type InkInputMode,
  type InkPenColor,
  type InkPenSize,
  type InkStroke,
  type InkToolConfig,
  resolveToolSpec,
} from './engine/types';

interface DeletedTombstoneMeta {
  readonly deletedAt: number;
  readonly deletedBy: InkDeletedStroke['deletedBy'];
  readonly startedAt?: number | undefined;
  readonly pointer?: InkStroke['pointer'] | undefined;
  readonly rendering?: InkStroke['rendering'] | undefined;
}

interface StrokeExtraMeta {
  readonly startedAt?: number | undefined;
  readonly pointer?: InkStroke['pointer'] | undefined;
  readonly rendering?: InkStroke['rendering'] | undefined;
}

function toKitPoints(points: InkStroke['points']): InkKitPoint[] {
  return points.map((pt, idx) => ({
    x: pt.x,
    y: pt.y,
    pressure: pt.p ?? 0.5,
    timestampMs: pt.t ?? idx * 16,
  }));
}

function toDocPoints(points: readonly InkKitPoint[]): InkStroke['points'] {
  return points.map((pt) => ({
    x: pt.x,
    y: pt.y,
    p: pt.pressure,
    t: pt.timestampMs,
  }));
}

const VALID_WIRE_STROKE_ID_RE = /^[A-Za-z0-9_-]{8,40}$/;

function ensureWireStrokeId(
  kitStrokeId: string,
  wireIdByKitId: Map<string, string>,
): string {
  const existing = wireIdByKitId.get(kitStrokeId);
  if (existing) return existing;
  const resolved =
    !/^stk_\d+$/.test(kitStrokeId) && VALID_WIRE_STROKE_ID_RE.test(kitStrokeId)
      ? kitStrokeId
      : mintStrokeId();
  wireIdByKitId.set(kitStrokeId, resolved);
  return resolved;
}

function kitStrokeToDocStroke(
  stroke: InkKitStroke,
  extras: ReadonlyMap<string, StrokeExtraMeta>,
  wireIdByKitId: Map<string, string>,
): InkStroke {
  const meta = extras.get(stroke.strokeId);
  const wireId = ensureWireStrokeId(stroke.strokeId, wireIdByKitId);
  return {
    id: wireId,
    tool: stroke.tool,
    color: stroke.color,
    weight: stroke.width,
    points: toDocPoints(stroke.points),
    ...(meta?.startedAt !== undefined && meta.startedAt > 0 ? { startedAt: meta.startedAt } : {}),
    ...(meta?.pointer !== undefined ? { pointer: meta.pointer } : {}),
    ...(meta?.rendering !== undefined ? { rendering: meta.rendering } : {}),
  };
}

export interface InkKitPaperAdapter {
  readonly kitEngine: InkCanvasEngine;
  readonly imperativeEngine: InkEngine;
  isInputEnabled(): boolean;
  isScrollTool(): boolean;
  syncAllowTouchDraw(allowTouchDraw: boolean): void;
  recordPointerSampleDown(sample: PointerSample): boolean;
  recordPointerSampleMove(
    sample: PointerSample,
    predicted?: readonly PointerSample[],
  ): boolean;
  finishPointerSample(pointerId: number, finish?: QuestionProcessFinish): void;
  cancelPointerSample(pointerId: number): void;
}

export function createInkKitPaperAdapter(options: {
  readonly initial?: InkDoc | undefined;
  readonly maxDeletedPoints?: number | undefined;
  readonly allowTouchDraw: boolean;
  readonly initialColor: InkPenColor;
  readonly initialSize: InkPenSize;
  readonly initialInputMode: InkInputMode;
  readonly onChange: (
    doc: InkDoc,
    reason: InkChangeReason,
    finish?: QuestionProcessFinish,
  ) => void;
  readonly onVisualUpdate?: (() => void) | undefined;
}): InkKitPaperAdapter {
  const tombMetaById = new Map<string, DeletedTombstoneMeta>();
  const extraMetaById = new Map<string, StrokeExtraMeta>();
  const wireIdByKitId = new Map<string, string>();

  function parseDocToKitStrokes(doc: InkDoc | undefined): InkKitStroke[] {
    if (!doc || doc.engine !== 'atrament') return [];
    const active: InkKitStroke[] = doc.data.strokes.map((s) => {
      const strokeId = typeof s.id === 'string' && s.id.length > 0 ? s.id : mintStrokeId();
      wireIdByKitId.set(strokeId, strokeId);
      extraMetaById.set(strokeId, {
        startedAt: s.startedAt,
        pointer: s.pointer,
        rendering: s.rendering,
      });
      return {
        strokeId,
        tool: s.tool === 'highlighter' ? 'highlighter' : 'pen',
        color: s.color,
        width: s.weight,
        points: toKitPoints(s.points),
      };
    });
    const deleted: InkKitStroke[] = (doc.data.deleted ?? []).map((d) => {
      const strokeId = typeof d.id === 'string' && d.id.length > 0 ? d.id : mintStrokeId();
      wireIdByKitId.set(strokeId, d.id || strokeId);
      tombMetaById.set(strokeId, {
        deletedAt: d.deletedAt,
        deletedBy: d.deletedBy,
        startedAt: d.startedAt,
        pointer: d.pointer,
        rendering: d.rendering,
      });
      extraMetaById.set(strokeId, {
        startedAt: d.startedAt,
        pointer: d.pointer,
        rendering: d.rendering,
      });
      return {
        strokeId,
        tool: d.tool === 'highlighter' ? 'highlighter' : 'pen',
        color: d.color,
        width: d.weight,
        points: toKitPoints(d.points),
        deleted: true,
      };
    });
    return [...deleted, ...active];
  }

  let updatedAt =
    options.initial && options.initial.engine === 'atrament'
      ? options.initial.updatedAt
      : 0;
  let base: { color: InkPenColor; size: InkPenSize } = {
    color: options.initialColor,
    size: options.initialSize,
  };
  let currentTool: InkToolConfig = {
    type: 'pen',
    color: base.color,
    size: base.size,
  };
  let inputMode: InkInputMode = options.initialInputMode;
  let inputEnabled = true;
  let externalAllowTouch = options.allowTouchDraw;

  const kitEngine = new InkCanvasEngine({
    initialStrokes: parseDocToKitStrokes(options.initial),
    maxDeletedPoints: options.maxDeletedPoints ?? MAX_DELETED_POINTS,
    allowTouchDraw: options.allowTouchDraw || inputMode === 'finger',
    deferEraseUntilPointerUp: true,
    toolbar: {
      ...DEFAULT_INK_TOOLBAR,
      activeTool: 'pen',
      color: INK_PEN_COLORS[base.color],
      width: INK_PEN_SIZES[base.size],
      eraserRadiusPx: INK_ERASE_RADIUS,
    },
  });

  const listeners = new Set<
    (
      doc: InkDoc,
      reason: InkChangeReason,
      finish?: QuestionProcessFinish,
    ) => void
  >();

  function buildCurrentDoc(): Extract<InkDoc, { engine: 'atrament' }> {
    const strokes: InkStroke[] = [];
    const deleted: InkDeletedStroke[] = [];
    const now = Date.now();
    for (const s of kitEngine.getStrokes()) {
      const baseStroke = kitStrokeToDocStroke(s, extraMetaById, wireIdByKitId);
      if (s.deleted === true) {
        const meta = tombMetaById.get(s.strokeId) ?? {
          deletedAt: now,
          deletedBy: 'eraser' as const,
        };
        tombMetaById.set(s.strokeId, meta);
        deleted.push({
          ...baseStroke,
          id: baseStroke.id ?? ensureWireStrokeId(s.strokeId, wireIdByKitId),
          deletedAt: meta.deletedAt,
          deletedBy: meta.deletedBy,
        });
      } else {
        strokes.push(baseStroke);
      }
    }
    return {
      engine: 'atrament',
      version: 1,
      data: {
        width: INK_LOGICAL_WIDTH,
        strokes,
        ...(deleted.length > 0 ? { deleted } : {}),
      },
      updatedAt,
    };
  }

  function emit(
    reason: InkChangeReason,
    finish?: QuestionProcessFinish,
    explicitUpdatedAt?: number,
  ): void {
    updatedAt = explicitUpdatedAt ?? Date.now();
    const doc = buildCurrentDoc();
    options.onVisualUpdate?.();
    options.onChange(doc, reason, finish);
    for (const listener of listeners) {
      listener(doc, reason, finish);
    }
  }

  function stampNewlyDeleted(deletedBy: InkDeletedStroke['deletedBy']): void {
    const stamp = Date.now();
    const presentIds = new Set<string>();
    for (const s of kitEngine.getStrokes()) {
      presentIds.add(s.strokeId);
      if (s.deleted === true && !tombMetaById.has(s.strokeId)) {
        tombMetaById.set(s.strokeId, { deletedAt: stamp, deletedBy });
      }
    }
    for (const id of [...tombMetaById.keys()]) {
      if (!presentIds.has(id)) tombMetaById.delete(id);
    }
  }

  function updateEffectiveTouchFlag(): void {
    kitEngine.setAllowTouchDraw(externalAllowTouch || inputMode === 'finger');
  }

  function applyToolConfig(nextTool: InkToolConfig): void {
    const resolved = resolveToolSpec(nextTool, base);
    base = resolved.base;
    currentTool = nextTool;
    if (nextTool.type === 'eraser') {
      kitEngine.setToolbar({
        activeTool: 'eraser',
        eraserRadiusPx: INK_ERASE_RADIUS,
      });
    } else if (nextTool.type === 'highlighter') {
      kitEngine.setToolbar({
        activeTool: 'highlighter',
        color: INK_HIGHLIGHTER.color,
        width: INK_HIGHLIGHTER.weight,
      });
    } else if (nextTool.type === 'pen') {
      kitEngine.setToolbar({
        activeTool: 'pen',
        color: INK_PEN_COLORS[base.color],
        width: INK_PEN_SIZES[base.size],
      });
    }
    options.onVisualUpdate?.();
  }

  const imperativeEngine: InkEngine = {
    setProfile(cfg: InkProfileConfig) {
      base = { color: cfg.color, size: cfg.size };
      inputMode = cfg.inputMode;
      updateEffectiveTouchFlag();
      if (currentTool.type === 'pen') {
        kitEngine.setToolbar({
          activeTool: 'pen',
          color: INK_PEN_COLORS[base.color],
          width: INK_PEN_SIZES[base.size],
        });
      }
      options.onVisualUpdate?.();
    },
    getData: () => buildCurrentDoc(),
    setInputEnabled(enabled: boolean) {
      inputEnabled = enabled;
      if (!enabled && kitEngine.isDrawing()) {
        kitEngine.onPointerCancel(-1);
      }
      options.onVisualUpdate?.();
    },
    load(data: InkDoc) {
      if (data.engine !== 'atrament') return;
      tombMetaById.clear();
      extraMetaById.clear();
      wireIdByKitId.clear();
      const parsed = parseDocToKitStrokes(data);
      kitEngine.replaceStrokes(parsed);
      emit('load', undefined, data.updatedAt);
    },
    exportPng: async () => renderInkSnapshot(buildCurrentDoc()),
    undo() {
      const beforeActiveIds = new Set(
        kitEngine
          .getStrokes()
          .filter((s) => !s.deleted)
          .map((s) => s.strokeId),
      );
      if (!kitEngine.undo()) return;
      for (const id of beforeActiveIds) {
        const nowStroke = kitEngine.getStrokes().find((s) => s.strokeId === id);
        if (nowStroke?.deleted) {
          tombMetaById.set(id, { deletedAt: Date.now(), deletedBy: 'undo' });
        }
      }
      emit('undo');
    },
    redo() {
      if (!kitEngine.redo()) return;
      stampNewlyDeleted('eraser');
      emit('redo');
    },
    clear() {
      if (!kitEngine.clear()) return;
      stampNewlyDeleted('clear');
      emit('clear');
    },
    setTool(nextTool: InkToolConfig) {
      applyToolConfig(nextTool);
    },
    setInputMode(mode: InkInputMode) {
      inputMode = mode;
      updateEffectiveTouchFlag();
      options.onVisualUpdate?.();
    },
    on(_event, cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    canUndo: () => kitEngine.canUndo(),
    canRedo: () => kitEngine.canRedo(),
    destroy() {
      listeners.clear();
    },
  };

  return {
    kitEngine,
    imperativeEngine,
    isInputEnabled: () => inputEnabled,
    isScrollTool: () => currentTool.type === 'scroll',
    syncAllowTouchDraw(allowTouchDraw: boolean) {
      externalAllowTouch = allowTouchDraw;
      updateEffectiveTouchFlag();
    },
    recordPointerSampleDown(sample: PointerSample): boolean {
      if (!inputEnabled || currentTool.type === 'scroll') return false;
      const res = kitEngine.onPointerDown(sample);
      if (res.accepted) {
        options.onVisualUpdate?.();
      }
      return res.accepted;
    },
    recordPointerSampleMove(
      sample: PointerSample,
      predicted?: readonly PointerSample[],
    ): boolean {
      if (!inputEnabled || currentTool.type === 'scroll') return false;
      const res = kitEngine.onPointerMove(sample, predicted);
      if (res.accepted) {
        options.onVisualUpdate?.();
      }
      return res.accepted;
    },
    finishPointerSample(pointerId: number, finish?: QuestionProcessFinish) {
      const done = kitEngine.finishPointerGesture(pointerId);
      if (!done) {
        options.onVisualUpdate?.();
        return;
      }
      if (done.kind === 'erase') {
        stampNewlyDeleted('eraser');
        emit('erase', finish);
      } else {
        extraMetaById.set(done.stroke.strokeId, {
          startedAt: Date.now(),
        });
        emit('stroke', finish);
      }
    },
    cancelPointerSample(pointerId: number) {
      kitEngine.onPointerCancel(pointerId);
      options.onVisualUpdate?.();
    },
  };
}
