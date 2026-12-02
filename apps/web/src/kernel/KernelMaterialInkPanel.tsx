import type { ActorOpaqueId, NamespaceId, PrincipalId, RunId } from '@learning-kernel/core';
import {
  type ActiveInkStrokeSnapshot,
  DEFAULT_INK_TOOLBAR,
  InkCanvasEngine,
  type InkKitStroke,
  type InkStrokePoint,
  type InkToolbarState,
  type PointerSample,
} from '@ownclass/ink-kit';
import type { BlockHostSurface } from '@ownclass/workspace-shell';
import { ScopeKeySchema, validateDraftWithApprovedCodec } from '@ownclass/workspace-shell/core';
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import type { AnswerDraftOfflineStoragePort } from './indexeddb-offline-adapter.js';
import { drawInkStrokesOnCanvas } from './KernelInkPad.js';

export const MATERIAL_OVERLAY_LOGICAL_HEIGHT = 1000;

const MATERIAL_INK_CODEC_BUDGET = {
  maxBytes: 256 * 1024,
  maxNodes: 60_000,
} as const;

const MATERIAL_SWATCHES: ReadonlyArray<{
  readonly id: string;
  readonly label: string;
  readonly color: string;
  readonly tool: InkToolbarState['activeTool'];
}> = [
  { id: 'red', label: '朱砂', color: '#C83E37', tool: 'pen' },
  { id: 'ink', label: '墨黑', color: '#1C1B1A', tool: 'pen' },
  { id: 'blue', label: '靛蓝', color: '#2563EB', tool: 'pen' },
  { id: 'yellow', label: '荧光黄', color: '#EAB308', tool: 'highlighter' },
];

interface StoredLocalMaterialInkEnvelope {
  readonly kind: 'shared_material_ink_local_v1';
  readonly frozenMaterialKey: string;
  readonly logicalWidth: 1000;
  readonly logicalHeight: typeof MATERIAL_OVERLAY_LOGICAL_HEIGHT;
  readonly strokes: readonly InkKitStroke[];
  readonly updatedAtMs: number;
}

export interface MaterialInkSnapshot {
  readonly frozenMaterialKey: string;
  readonly strokes: readonly InkKitStroke[];
  readonly visibleStrokeCount: number;
  readonly activeStroke: ActiveInkStrokeSnapshot | null;
  readonly toolbar: InkToolbarState;
  readonly hydrated: boolean;
  readonly localSaved: boolean;
  readonly localSaveError: string | null;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseMaterialStrokes(rawStrokes: unknown): readonly InkKitStroke[] {
  if (!Array.isArray(rawStrokes)) return [];
  const out: InkKitStroke[] = [];
  for (const s of rawStrokes) {
    if (!isPlainRecord(s) || !Array.isArray(s['points'])) continue;
    const pts: InkStrokePoint[] = [];
    for (const pt of s['points']) {
      if (!isPlainRecord(pt)) continue;
      const x = Number(pt['x']);
      const y = Number(pt['y']);
      const pressure = Number(pt['pressure'] ?? pt['p'] ?? 0.5);
      const timestampMs = Number(pt['timestampMs'] ?? pt['t'] ?? 0);
      if (
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(pressure) &&
        Number.isFinite(timestampMs)
      ) {
        pts.push({ x, y, pressure, timestampMs });
      }
    }
    if (pts.length === 0) continue;
    out.push({
      strokeId: typeof s['strokeId'] === 'string' ? s['strokeId'] : `matstk_${out.length + 1}`,
      tool: s['tool'] === 'highlighter' ? 'highlighter' : 'pen',
      color: typeof s['color'] === 'string' && s['color'].length > 0 ? s['color'] : '#C83E37',
      width: typeof s['width'] === 'number' && Number.isFinite(s['width']) ? s['width'] : 2.5,
      points: pts,
      ...(s['deleted'] === true ? { deleted: true } : {}),
    });
  }
  return out;
}

export class MaterialInkController {
  readonly engine: InkCanvasEngine;
  readonly frozenMaterialKey: string;
  private readonly namespaceId: NamespaceId;
  private readonly principalId: PrincipalId;
  private readonly runId: RunId;
  private readonly offlineStore: AnswerDraftOfflineStoragePort;
  private readonly readOnly: boolean;

  private hydrated = false;
  private localSaved = false;
  private localSaveError: string | null = null;
  private disposed = false;
  private readonly listeners = new Set<() => void>();
  private snapshotCache: MaterialInkSnapshot;

  constructor(deps: {
    readonly namespaceId: NamespaceId;
    readonly principalId: PrincipalId;
    readonly runId: RunId;
    readonly frozenMaterialKey: string;
    readonly offlineStore: AnswerDraftOfflineStoragePort;
    readonly readOnly?: boolean;
  }) {
    this.namespaceId = deps.namespaceId;
    this.principalId = deps.principalId;
    this.runId = deps.runId;
    this.frozenMaterialKey = deps.frozenMaterialKey;
    this.offlineStore = deps.offlineStore;
    this.readOnly = deps.readOnly ?? false;
    this.engine = new InkCanvasEngine({
      toolbar: { ...DEFAULT_INK_TOOLBAR, color: '#C83E37', width: 2.5 },
      allowTouchDraw: false,
    });
    this.snapshotCache = this.computeSnapshot();
  }

  private localScopeKey() {
    const safeKey = this.frozenMaterialKey.replace(/\|/g, '_');
    return ScopeKeySchema.parse(
      `mat_local_ink:v1|${this.namespaceId}|${this.principalId}|${this.runId}|${safeKey}`
    );
  }

  private computeSnapshot(): MaterialInkSnapshot {
    const strokes = this.engine.getStrokes();
    const visibleStrokes = this.engine.getVisibleStrokes();
    return {
      frozenMaterialKey: this.frozenMaterialKey,
      strokes,
      visibleStrokeCount: visibleStrokes.length,
      activeStroke: this.engine.getActiveStroke(),
      toolbar: this.engine.getToolbar(),
      hydrated: this.hydrated,
      localSaved: this.localSaved,
      localSaveError: this.localSaveError,
    };
  }

  notifyLivePointerFrame(): void {
    this.emit();
  }

  private emit(): void {
    if (this.disposed) return;
    this.snapshotCache = this.computeSnapshot();
    for (const fn of this.listeners) fn();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): MaterialInkSnapshot => this.snapshotCache;

  async hydrate(): Promise<void> {
    if (this.disposed) return;
    try {
      const rec = await this.offlineStore.loadDraft(this.localScopeKey());
      if (this.disposed) return;
      if (
        rec &&
        isPlainRecord(rec.draft) &&
        rec.draft['kind'] === 'shared_material_ink_local_v1' &&
        rec.draft['frozenMaterialKey'] === this.frozenMaterialKey
      ) {
        const parsed = parseMaterialStrokes(rec.draft['strokes']);
        if (this.engine.getVisibleStrokes().length === 0 && parsed.length > 0) {
          this.engine.replaceStrokes(parsed);
          this.localSaved = parsed.some((s) => !s.deleted);
        }
      }
      this.hydrated = true;
      this.emit();
    } catch {
      if (this.disposed) return;
      this.hydrated = true;
      this.localSaveError = '本机存储读取受限，当前材料圈画仅保留在内存中';
      this.emit();
    }
  }

  setToolbar(patch: Partial<InkToolbarState>): void {
    if (this.readOnly) return;
    this.engine.setToolbar(patch);
    this.emit();
  }

  commitStrokesMutation(): void {
    if (this.disposed || this.readOnly) return;
    const allStrokes = this.engine.getStrokes();
    const codecCheck = validateDraftWithApprovedCodec(
      'codec.scratchpad_local.v1',
      { strokes: allStrokes },
      MATERIAL_INK_CODEC_BUDGET
    );
    if (!codecCheck.ok) {
      this.localSaved = false;
      this.localSaveError = '材料圈画笔迹超出单篇容量上限，请适当擦除后继续。';
      this.emit();
      return;
    }
    this.emit();
    void this.persistLocal(allStrokes);
  }

  undo(): void {
    if (this.readOnly || !this.engine.undo()) return;
    this.commitStrokesMutation();
  }

  redo(): void {
    if (this.readOnly || !this.engine.redo()) return;
    this.commitStrokesMutation();
  }

  clearAll(): void {
    if (this.readOnly || this.engine.getVisibleStrokes().length === 0) return;
    this.engine.replaceStrokes([]);
    this.commitStrokesMutation();
  }

  private async persistLocal(strokes: readonly InkKitStroke[]): Promise<void> {
    const env: StoredLocalMaterialInkEnvelope = {
      kind: 'shared_material_ink_local_v1',
      frozenMaterialKey: this.frozenMaterialKey,
      logicalWidth: 1000,
      logicalHeight: MATERIAL_OVERLAY_LOGICAL_HEIGHT,
      strokes,
      updatedAtMs: Date.now(),
    };
    try {
      await this.offlineStore.saveDraft({
        scopeKey: this.localScopeKey(),
        draft: env,
        meta: {
          runId: this.runId,
          learnerOpaqueId: this.principalId as unknown as ActorOpaqueId,
          originErasureSeq: 0,
        },
      });
      if (this.disposed) return;
      this.localSaved = strokes.some((s) => !s.deleted);
      this.localSaveError = null;
      this.emit();
    } catch {
      if (this.disposed) return;
      this.localSaved = false;
      this.localSaveError = '本机存储空间已满，当前材料圈画仅保留在内存中';
      this.emit();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }
}

export function useMaterialInkSnapshot(controller: MaterialInkController): MaterialInkSnapshot {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}

export interface KernelMaterialInkToolbarProps {
  readonly controller: MaterialInkController;
  readonly captureActive: boolean;
  readonly onToggleCapture: () => void;
  readonly readOnly: boolean;
  readonly hidden?: boolean;
}

export function KernelMaterialInkToolbar({
  controller,
  captureActive,
  onToggleCapture,
  readOnly,
  hidden = false,
}: KernelMaterialInkToolbarProps) {
  const snap = useMaterialInkSnapshot(controller);

  if (hidden) return null;

  if (readOnly) {
    if (snap.visibleStrokeCount === 0) return null;
    return (
      <div
        data-testid={`material-ink-readonly-badge-${controller.frozenMaterialKey}`}
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/70 px-2.5 py-1.5 text-[11px] text-muted-foreground"
      >
        <span>本篇材料圈画（{snap.visibleStrokeCount} 笔）</span>
        <span className="font-medium text-foreground">仅保存在本机</span>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid={`material-ink-toggle-${controller.frozenMaterialKey}`}
            aria-pressed={captureActive}
            onClick={onToggleCapture}
            className={`min-h-7 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
              captureActive
                ? 'border-primary bg-primary text-primary-foreground shadow-2xs'
                : 'border-[var(--border-control)] bg-card text-foreground hover:bg-[var(--surface-hover)]'
            }`}
          >
            {captureActive ? '完成圈画' : '圈画材料'}
            {snap.visibleStrokeCount > 0 ? ` (${snap.visibleStrokeCount})` : ''}
          </button>
          {captureActive || snap.visibleStrokeCount > 0 ? (
            <span
              data-testid={`material-ink-local-notice-${controller.frozenMaterialKey}`}
              className="rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] text-muted-foreground"
            >
              仅保存在本机{snap.localSaved && snap.visibleStrokeCount > 0 ? ' · 已存' : ''}
            </span>
          ) : null}
        </div>
      </div>

      {snap.localSaveError ? (
        <div
          role="alert"
          className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-2.5 py-1.5 text-[11px] text-[var(--status-warning-fg)]"
        >
          {snap.localSaveError}
        </div>
      ) : null}

      {captureActive ? (
        <div
          role="toolbar"
          aria-label="阅读材料圈画工具栏"
          className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/75 px-2.5 py-1.5"
        >
          <div className="flex flex-wrap items-center gap-1">
            {MATERIAL_SWATCHES.map((sw) => {
              const selected = snap.toolbar.activeTool === sw.tool && snap.toolbar.color === sw.color;
              return (
                <button
                  key={sw.id}
                  type="button"
                  aria-label={sw.label}
                  aria-pressed={selected}
                  onClick={() =>
                    controller.setToolbar({
                      activeTool: sw.tool,
                      color: sw.color,
                      width: sw.tool === 'highlighter' ? 12 : 2.5,
                    })
                  }
                  className={`inline-flex h-6 items-center gap-1 rounded-md border px-1.5 text-[11px] font-medium transition-colors ${
                    selected
                      ? 'border-foreground bg-card text-foreground shadow-2xs'
                      : 'border-transparent text-muted-foreground hover:bg-card/80 hover:text-foreground'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="size-2.5 rounded-full border border-black/15"
                    style={{ backgroundColor: sw.color }}
                  />
                  <span>{sw.label}</span>
                </button>
              );
            })}
            <button
              type="button"
              aria-pressed={snap.toolbar.activeTool === 'eraser'}
              onClick={() => controller.setToolbar({ activeTool: 'eraser', eraserRadiusPx: 18 })}
              className={`h-6 rounded-md border px-2 text-[11px] font-medium transition-colors ${
                snap.toolbar.activeTool === 'eraser'
                  ? 'border-foreground bg-card text-foreground shadow-2xs'
                  : 'border-transparent text-muted-foreground hover:bg-card/80 hover:text-foreground'
              }`}
            >
              橡皮擦
            </button>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => controller.undo()}
              className="h-6 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-card hover:text-foreground"
            >
              撤销
            </button>
            <button
              type="button"
              onClick={() => controller.redo()}
              className="h-6 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-card hover:text-foreground"
            >
              重做
            </button>
            <button
              type="button"
              disabled={snap.visibleStrokeCount === 0}
              onClick={() => controller.clearAll()}
              className="h-6 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-card hover:text-destructive disabled:opacity-40"
            >
              清空
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export interface KernelMaterialInkOverlayProps {
  readonly controller: MaterialInkController;
  readonly captureActive: boolean;
  readonly readOnly: boolean;
  readonly surface?: BlockHostSurface;
}

export function KernelMaterialInkOverlay({
  controller,
  captureActive,
  readOnly,
  surface,
}: KernelMaterialInkOverlayProps) {
  const snap = useMaterialInkSnapshot(controller);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const eraserDirtyRef = useRef(false);

  const repaint = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    drawInkStrokesOnCanvas(
      canvas,
      controller.engine.getVisibleStrokes(),
      controller.engine.getActiveStroke(),
      MATERIAL_OVERLAY_LOGICAL_HEIGHT
    );
  }, [controller]);

  const layoutRev = surface?.currentLayoutRevision ?? 0;

  useEffect(() => {
    repaint();
  }, [repaint, snap.strokes, snap.activeStroke, layoutRev]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => repaint();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [repaint]);

  const toSample = (
    rect: DOMRect,
    raw: {
      readonly pointerId: number;
      readonly pointerType: string;
      readonly clientX: number;
      readonly clientY: number;
      readonly pressure: number;
      readonly width?: number;
      readonly height?: number;
    }
  ): PointerSample => {
    const normX = rect.width > 0 ? ((raw.clientX - rect.left) / rect.width) * 1000 : 0;
    const normY =
      rect.height > 0
        ? ((raw.clientY - rect.top) / rect.height) * MATERIAL_OVERLAY_LOGICAL_HEIGHT
        : 0;
    const pointerType =
      raw.pointerType === 'pen' || raw.pointerType === 'touch' ? raw.pointerType : 'mouse';
    return {
      pointerId: raw.pointerId,
      pointerType,
      x: Math.max(0, Math.min(1000, normX)),
      y: Math.max(0, Math.min(MATERIAL_OVERLAY_LOGICAL_HEIGHT, normY)),
      pressure: raw.pressure > 0 ? raw.pressure : 0.5,
      ...(raw.width !== undefined ? { contactWidth: raw.width } : {}),
      ...(raw.height !== undefined ? { contactHeight: raw.height } : {}),
      timestampMs: Date.now(),
    };
  };

  const interactive = captureActive && !readOnly;

  if (!interactive && snap.visibleStrokeCount === 0 && snap.activeStroke === null) {
    return null;
  }

  return (
    <canvas
      ref={canvasRef}
      width={1000}
      height={MATERIAL_OVERLAY_LOGICAL_HEIGHT}
      aria-label="阅读材料自由圈画层"
      data-testid={`material-ink-canvas-${controller.frozenMaterialKey}`}
      data-capture-active={interactive ? 'true' : 'false'}
      data-active-stroke={snap.activeStroke ? 'true' : 'false'}
      data-stroke-count={String(snap.visibleStrokeCount)}
      className={`absolute inset-0 h-full w-full rounded-lg ${
        interactive
          ? 'pointer-events-auto cursor-crosshair touch-pan-y z-20 ring-1 ring-primary/35'
          : 'pointer-events-none z-10'
      }`}
      onPointerDown={(e) => {
        if (!interactive) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const down = controller.engine.onPointerDown(toSample(rect, e));
        if (!down.accepted) return;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Synthetic test events may omit setPointerCapture
        }
        eraserDirtyRef.current = Boolean(down.erasedIds && down.erasedIds.length > 0);
        controller.notifyLivePointerFrame();
        repaint();
      }}
      onPointerMove={(e) => {
        if (!interactive) return;
        if (e.buttons === 0 && e.pointerType === 'mouse') return;
        const rect = e.currentTarget.getBoundingClientRect();
        const nativeEvt = e.nativeEvent as PointerEvent & {
          getPredictedEvents?: () => PointerEvent[];
        };
        const predicted =
          typeof nativeEvt.getPredictedEvents === 'function'
            ? nativeEvt.getPredictedEvents().map((pe) => toSample(rect, pe))
            : [];
        const moved = controller.engine.onPointerMove(toSample(rect, e), predicted);
        if (!moved.accepted) return;
        if (moved.erasedIds && moved.erasedIds.length > 0) {
          eraserDirtyRef.current = true;
        }
        controller.notifyLivePointerFrame();
        repaint();
      }}
      onPointerUp={(e) => {
        if (!interactive) return;
        const finalized = controller.engine.onPointerUp(e.pointerId);
        const erased = eraserDirtyRef.current;
        eraserDirtyRef.current = false;
        if (finalized || erased) {
          controller.commitStrokesMutation();
        } else {
          controller.notifyLivePointerFrame();
        }
        repaint();
      }}
      onPointerCancel={(e) => {
        if (!interactive) return;
        eraserDirtyRef.current = false;
        controller.engine.onPointerCancel(e.pointerId);
        controller.notifyLivePointerFrame();
        repaint();
      }}
    />
  );
}
