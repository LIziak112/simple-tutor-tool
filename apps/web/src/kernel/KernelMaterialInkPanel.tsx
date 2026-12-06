import type { NamespaceId, PrincipalId } from '@learning-kernel/core';
import {
  type ActiveInkStrokeSnapshot,
  DEFAULT_INK_TOOLBAR,
  InkCanvasEngine,
  type InkKitStroke,
  type InkStrokePoint,
  type InkToolbarState,
  type PointerSample,
} from '@ownclass/ink-kit';
import type { BlockHostSurface, OfflineSaveResult, StoredDraftRecord } from '@ownclass/workspace-shell';
import { ScopeKeySchema, validateDraftWithApprovedCodec } from '@ownclass/workspace-shell/core';
import { kernelInkStrokeSchema } from '@tutor/contract';
import { z } from 'zod';
import { type ReactNode, useCallback, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { appliesOfflineTombstone, type BrowserIndexedDbOfflineStore } from './indexeddb-offline-adapter.js';
import type { KernelInkPreferences } from './use-kernel-ink-preferences.js';
import { drawInkStrokesOnCanvas } from '@/features/ink/engine/canvas-stroke';
import './material-ink.css';

type MaterialInkStore = Pick<BrowserIndexedDbOfflineStore, 'loadDraft' | 'saveDraft' | 'onTombstone'>;

const LOGICAL_WIDTH = 1000;
const LEGACY_LOGICAL_HEIGHT = 1000;
const MAX_CANVAS_HEIGHT = 4096;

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
  readonly kind: 'shared_material_ink_local_v3';
  readonly frozenMaterialKey: string;
  readonly cssWidth: number;
  readonly strokes: readonly InkKitStroke[];
  readonly updatedAtMs: number;
}

interface LegacyMaterialInk {
  readonly cssWidth: number | null;
  readonly strokes: readonly InkKitStroke[];
}

export interface MaterialInkSnapshot {
  readonly frozenMaterialKey: string;
  readonly strokes: readonly InkKitStroke[];
  readonly visibleStrokeCount: number;
  readonly activeStroke: ActiveInkStrokeSnapshot | null;
  readonly toolbar: InkToolbarState;
  readonly allowTouchDraw: boolean;
  readonly hydrated: boolean;
  readonly erased: boolean;
  readonly cssWidth: number | null;
  readonly localSaved: boolean;
  readonly localSavePending: boolean;
  readonly legacy: LegacyMaterialInk | null;
  readonly showLegacy: boolean;
  readonly localSaveError: string | null;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isLayoutWidth(width: unknown): width is number {
  return typeof width === 'number' && Number.isFinite(width) && width >= 1;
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
  private readonly origin: StoredDraftRecord['meta'];
  private readonly offlineStore: MaterialInkStore;
  private readonly readOnly: boolean;

  private hydrated = false;
  private erased = false;
  private unwatchTombstone: (() => void) | undefined;
  private cssWidth: number | null = null;
  private localSavePending = false;
  private legacy: LegacyMaterialInk | null = null;
  private showLegacy = false;
  private saveRevision = 0;
  private savedRevision = 0;
  private hasPersistedStrokes = false;
  private loadRevision = 0;
  private saveQueue = Promise.resolve();
  private localSaveError: string | null = null;
  private disposed = false;
  private userCustomizedToolbar = false;
  private penWidth = 2.5;
  private appliedProfileKey = 'default';
  private readonly listeners = new Set<() => void>();
  private snapshotCache: MaterialInkSnapshot;

  constructor(deps: {
    readonly namespaceId: NamespaceId;
    readonly principalId: PrincipalId;
    readonly origin: StoredDraftRecord['meta'];
    readonly frozenMaterialKey: string;
    readonly offlineStore: MaterialInkStore;
    readonly readOnly?: boolean;
  }) {
    this.namespaceId = deps.namespaceId;
    this.principalId = deps.principalId;
    this.origin = deps.origin;
    this.frozenMaterialKey = deps.frozenMaterialKey;
    this.offlineStore = deps.offlineStore;
    this.readOnly = deps.readOnly ?? false;
    this.engine = new InkCanvasEngine({
      toolbar: { ...DEFAULT_INK_TOOLBAR, color: '#C83E37', width: 2.5 },
      allowTouchDraw: false,
      deferEraseUntilPointerUp: true,
    });
    this.snapshotCache = this.computeSnapshot();
  }

  private localScopeKey(version: 1 | 2) {
    const safeKey = this.frozenMaterialKey.replace(/\|/g, '_');
    return ScopeKeySchema.parse(
      `mat_local_ink:v${version}|${this.namespaceId}|${this.principalId}|${this.origin.runId}|${safeKey}`
    );
  }

  private hasUnpersistedChange(): boolean {
    return (
      !this.disposed &&
      !this.erased &&
      this.savedRevision !== this.saveRevision &&
      (this.hasPersistedStrokes || this.engine.getVisibleStrokes().length > 0)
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
      allowTouchDraw: this.engine.getAllowTouchDraw(),
      hydrated: this.hydrated,
      erased: this.erased,
      cssWidth: this.cssWidth,
      localSaved:
        this.savedRevision === this.saveRevision &&
        this.localSaveError === null &&
        (this.hasPersistedStrokes || visibleStrokes.length === 0),
      localSavePending: this.localSavePending,
      legacy: this.legacy,
      showLegacy: this.showLegacy,
      localSaveError: this.localSaveError,
    };
  }

  hasUnsavedMemoryStrokes(): boolean {
    return this.localSaveError !== null && this.hasUnpersistedChange();
  }

  async prepareForPwaUpdate(): Promise<void> {
    if (this.readOnly || this.disposed || this.erased) return;
    await this.saveQueue;
    if (this.hasUnpersistedChange()) {
      throw new Error(this.localSaveError ?? '阅读材料圈画本机保存未完成，请保持页面打开并重试');
    }
  }

  getPenWidth(): number {
    return this.penWidth;
  }

  applyInkPreferences(prefs: Pick<KernelInkPreferences, 'profileKey' | 'allowTouchDraw' | 'materialInk'>): void {
    if (this.disposed) return;
    let changed = false;
    if (this.engine.getAllowTouchDraw() !== prefs.allowTouchDraw) {
      this.engine.setAllowTouchDraw(prefs.allowTouchDraw);
      changed = true;
    }
    if (this.appliedProfileKey !== prefs.profileKey) {
      this.appliedProfileKey = prefs.profileKey;
      if (!this.userCustomizedToolbar) {
        this.penWidth = prefs.materialInk.width;
        const cur = this.engine.getToolbar();
        this.engine.setToolbar({
          color: prefs.materialInk.color,
          ...(cur.activeTool === 'highlighter' ? {} : { width: prefs.materialInk.width }),
        });
        changed = true;
      }
    }
    if (changed) this.emit();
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
    this.disposed = false;
    this.unwatchTombstone ??= this.offlineStore.onTombstone(signal => {
      if (appliesOfflineTombstone(signal, this.origin)) this.clearErasedDraft();
    });
    if (this.hydrated) return;
    const revision = ++this.loadRevision;
    try {
      const [current, prior] = await Promise.allSettled([
        this.offlineStore.loadDraft(this.localScopeKey(2), this.origin, this.principalId),
        this.offlineStore.loadDraft(this.localScopeKey(1), this.origin, this.principalId),
      ]);
      if (this.disposed || revision !== this.loadRevision) return;
      if (prior.status === 'fulfilled') {
        const draft = prior.value?.draft;
        if (isPlainRecord(draft) && draft['frozenMaterialKey'] === this.frozenMaterialKey) {
          const kind = draft['kind'];
          const width = draft['cssWidth'];
          if (kind === 'shared_material_ink_local_v1' || kind === 'shared_material_ink_local_v2') {
            const strokes = parseMaterialStrokes(draft['strokes']).filter((stroke) => !stroke.deleted);
            if (strokes.length > 0) {
              this.legacy = {
                strokes,
                cssWidth: kind === 'shared_material_ink_local_v2' && isLayoutWidth(width) ? width : null,
              };
            }
          }
        }
      }
      if (current.status === 'rejected') throw current.reason;
      const draft = current.value?.draft;
      if (
        isPlainRecord(draft) &&
        draft['frozenMaterialKey'] === this.frozenMaterialKey &&
        draft['kind'] === 'shared_material_ink_local_v3' &&
        isLayoutWidth(draft['cssWidth'])
      ) {
        const strokes = z.array(kernelInkStrokeSchema).parse(draft['strokes']);
        this.engine.replaceStrokes(strokes);
        this.hasPersistedStrokes = strokes.some((s) => !s.deleted);
        this.savedRevision = this.saveRevision;
        if (strokes.length > 0) this.cssWidth = draft['cssWidth'];
      }
    } catch {
      if (this.disposed || revision !== this.loadRevision) return;
      this.localSaveError = '本机存储读取受限，当前材料圈画仅保留在内存中';
    }
    this.hydrated = true;
    this.emit();
  }

  freezeLayout(cssWidth: number): void {
    if (this.cssWidth !== null || !isLayoutWidth(cssWidth)) return;
    this.cssWidth = cssWidth;
    this.emit();
  }

  setLegacyPreview(visible: boolean): void {
    if (!this.legacy || this.showLegacy === visible) return;
    this.showLegacy = visible;
    this.emit();
  }

  setToolbar(patch: Partial<InkToolbarState>): void {
    if (this.readOnly) return;
    this.userCustomizedToolbar = true;
    if (patch.activeTool === 'pen' && patch.width !== undefined) {
      this.penWidth = patch.width;
    }
    this.engine.setToolbar(patch);
    this.emit();
  }

  commitStrokesMutation(): void {
    if (this.disposed || this.erased || this.readOnly || this.cssWidth === null) return;
    const revision = ++this.saveRevision;
    const allStrokes = this.engine.getStrokes();
    const codecCheck = validateDraftWithApprovedCodec(
      'codec.scratchpad_local.v1',
      { strokes: allStrokes },
      MATERIAL_INK_CODEC_BUDGET
    );
    if (!codecCheck.ok) {
      this.localSavePending = false;
      this.localSaveError = '材料圈画笔迹超出单篇容量上限，请适当擦除后继续。';
      this.emit();
      return;
    }
    const draft: StoredLocalMaterialInkEnvelope = {
      kind: 'shared_material_ink_local_v3',
      frozenMaterialKey: this.frozenMaterialKey,
      cssWidth: this.cssWidth,
      strokes: allStrokes,
      updatedAtMs: Date.now(),
    };
    this.localSavePending = true;
    this.localSaveError = null;
    this.emit();
    this.saveQueue = this.saveQueue.then(() => this.persistLocal(draft, revision));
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

  private async persistLocal(draft: StoredLocalMaterialInkEnvelope, revision: number): Promise<void> {
    if (this.erased) return;
    let result: OfflineSaveResult;
    try {
      result = await this.offlineStore.saveDraft({
        scopeKey: this.localScopeKey(2),
        draft,
        meta: this.origin,
      });
    } catch (error) {
      if (this.disposed || revision !== this.saveRevision) return;
      this.localSavePending = false;
      this.localSaveError =
        error instanceof Error && error.name === 'QuotaExceededError'
          ? '本机存储空间已满，当前材料圈画仅保留在内存中'
          : '本机存储写入失败，当前材料圈画仅保留在内存中';
      this.emit();
      return;
    }
    if (this.disposed || revision !== this.saveRevision) return;
    this.localSavePending = false;
    if (result.status === 'saved') {
      this.savedRevision = revision;
      this.hasPersistedStrokes = draft.strokes.some((s) => !s.deleted);
    } else {
      this.clearErasedDraft();
      return;
    }
    this.emit();
  }

  private clearErasedDraft(): void {
    this.erased = true;
    this.loadRevision += 1;
    this.saveRevision += 1;
    this.engine.replaceStrokes([]);
    this.hasPersistedStrokes = false;
    this.savedRevision = this.saveRevision;
    this.legacy = null;
    this.showLegacy = false;
    this.localSavePending = false;
    this.localSaveError = '该作答的本机材料圈画已擦除';
    this.emit();
  }

  dispose(): void {
    this.disposed = true;
    this.unwatchTombstone?.();
    this.unwatchTombstone = undefined;
    this.listeners.clear();
  }
}

function useMaterialInkSnapshot(controller: MaterialInkController): MaterialInkSnapshot {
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

  const legacyNotice = snap.legacy ? (
    <div className="space-y-1 text-xs text-muted-foreground">
      <p>旧稿仍保存在本机。原排版无法校验，预览位置仅供参考。</p>
      <button
        type="button"
        aria-pressed={snap.showLegacy}
        onClick={() => {
          if (captureActive) onToggleCapture();
          controller.setLegacyPreview(!snap.showLegacy);
        }}
        className="min-h-7 max-md:min-h-11 pointer-coarse:min-h-11 rounded-lg border px-2.5 py-1 text-xs text-foreground"
      >
        {snap.showLegacy ? '关闭旧稿预览' : '预览旧稿'}
      </button>
    </div>
  ) : null;

  if (hidden) return legacyNotice;

  let receipt = '仅保存在本机';
  if (snap.localSaveError) receipt = '本机草稿 · 未保存';
  else if (snap.localSavePending) receipt += ' · 保存中';
  else if (snap.localSaved && snap.visibleStrokeCount > 0 && !snap.activeStroke) receipt += ' · 已存';

  if (readOnly) {
    return (
      <>
        {snap.visibleStrokeCount > 0 ? (
          <div
            data-testid={`material-ink-readonly-badge-${controller.frozenMaterialKey}`}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/70 px-2.5 py-1.5 text-[11px] text-muted-foreground"
          >
            <span>本篇材料圈画（{snap.visibleStrokeCount} 笔）</span>
            <span className="font-medium text-foreground">仅保存在本机</span>
          </div>
        ) : null}
        {legacyNotice}
      </>
    );
  }

  return (
    <div className="space-y-2">
      {legacyNotice}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid={`material-ink-toggle-${controller.frozenMaterialKey}`}
            aria-pressed={captureActive}
            disabled={!snap.hydrated}
            onClick={() => {
              controller.setLegacyPreview(false);
              onToggleCapture();
            }}
            className={`min-h-7 max-md:min-h-11 pointer-coarse:min-h-11 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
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
              {receipt}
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
                      width: sw.tool === 'highlighter' ? 12 : controller.getPenWidth(),
                    })
                  }
                  className={`inline-flex min-h-6 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5 items-center gap-1 rounded-md border px-1.5 text-[11px] font-medium transition-colors ${
                    selected
                      ? 'border-foreground bg-card text-foreground shadow-2xs'
                      : 'border-transparent text-muted-foreground hover:bg-card/80 hover:text-foreground'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="size-2.5 rounded-full border border-black/15"
                    style={{ backgroundColor: `var(--material-ink-${sw.id}, ${sw.color})` }}
                  />
                  <span>{sw.label}</span>
                </button>
              );
            })}
            <button
              type="button"
              aria-pressed={snap.toolbar.activeTool === 'eraser'}
              onClick={() => controller.setToolbar({ activeTool: 'eraser', eraserRadiusPx: 18 })}
              className={`min-h-6 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5 rounded-md border px-2 text-[11px] font-medium transition-colors ${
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
              className="min-h-6 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-card hover:text-foreground"
            >
              撤销
            </button>
            <button
              type="button"
              onClick={() => controller.redo()}
              className="min-h-6 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-card hover:text-foreground"
            >
              重做
            </button>
            <button
              type="button"
              disabled={snap.visibleStrokeCount === 0}
              onClick={() => controller.clearAll()}
              className="min-h-6 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2.5 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-card hover:text-destructive disabled:opacity-40"
            >
              清空
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function KernelMaterialInkFrame({
  controller,
  children,
}: {
  readonly controller: MaterialInkController;
  readonly children: ReactNode;
}) {
  const { cssWidth, legacy, showLegacy } = useMaterialInkSnapshot(controller);
  const width = showLegacy ? legacy?.cssWidth : cssWidth;

  return (
    <div className="min-w-0 overflow-x-auto">
      <div className="material-ink-page" style={{ width: width ?? undefined }}>
        {children}
      </div>
    </div>
  );
}

function logicalHeightFor(rect: DOMRect): number {
  return rect.width > 0 ? (rect.height / rect.width) * LOGICAL_WIDTH : 0;
}

function freezeCanvasLayout(controller: MaterialInkController, canvas: HTMLCanvasElement, rect: DOMRect) {
  if (controller.getSnapshot().cssWidth !== null) return;
  // Computed CSS width excludes browser zoom and keeps the original subpixel line breaks.
  const width = getComputedStyle(canvas).width;
  const cssWidth = width.endsWith('px') ? Number.parseFloat(width) : rect.width;
  controller.freezeLayout(cssWidth);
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

  const repaint = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const canvasLogicalHeight = logicalHeightFor(rect);
    if (canvasLogicalHeight <= 0) return;
    const height = Math.min(MAX_CANVAS_HEIGHT, Math.ceil(canvasLogicalHeight));
    if (canvas.width !== LOGICAL_WIDTH) canvas.width = LOGICAL_WIDTH;
    if (canvas.height !== height) canvas.height = height;
    const snapshot = controller.getSnapshot();
    const legacy = snapshot.showLegacy ? snapshot.legacy : null;
    const style = getComputedStyle(canvas);
    const colors = new Map(MATERIAL_SWATCHES.map(({ id, color }) =>
      [color, style.getPropertyValue(`--material-ink-${id}`).trim() || color]
    ));
    const visible = legacy?.strokes ?? controller.engine.getVisibleStrokes();
    const active = legacy ? null : controller.engine.getActiveStroke();
    drawInkStrokesOnCanvas(
      canvas,
      visible.map((stroke) => ({ ...stroke, color: colors.get(stroke.color) ?? stroke.color })),
      active ? { ...active, color: colors.get(active.color) ?? active.color } : null,
      legacy?.cssWidth === null ? LEGACY_LOGICAL_HEIGHT : canvasLogicalHeight
    );
  }, [controller]);

  const layoutRev = surface?.currentLayoutRevision ?? 0;
  const interactive = captureActive && !readOnly && snap.hydrated && !snap.erased && !snap.showLegacy;
  const hasCanvas = interactive || snap.showLegacy || snap.visibleStrokeCount > 0 || snap.activeStroke !== null;

  useLayoutEffect(() => {
    if (hasCanvas) repaint();
  }, [hasCanvas, repaint, snap.strokes, snap.activeStroke, snap.showLegacy, layoutRev]);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(repaint);
    resize?.observe(canvas);
    const theme = new MutationObserver(repaint);
    theme.observe(document.documentElement, { attributeFilter: ['data-theme'] });
    return () => {
      resize?.disconnect();
      theme.disconnect();
      canvas.width = canvas.height = 0;
    };
  }, [hasCanvas, repaint]);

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
    const scale = rect.width > 0 ? LOGICAL_WIDTH / rect.width : 0;
    const pointerType =
      raw.pointerType === 'pen' || raw.pointerType === 'touch' ? raw.pointerType : 'mouse';
    return {
      pointerId: raw.pointerId,
      pointerType,
      x: Math.max(0, Math.min(LOGICAL_WIDTH, (raw.clientX - rect.left) * scale)),
      y: Math.max(0, Math.min(logicalHeightFor(rect), (raw.clientY - rect.top) * scale)),
      pressure: raw.pressure > 0 ? raw.pressure : 0.5,
      ...(raw.width !== undefined ? { contactWidth: raw.width } : {}),
      ...(raw.height !== undefined ? { contactHeight: raw.height } : {}),
      timestampMs: Date.now(),
    };
  };

  if (!hasCanvas) return null;

  return (
    <canvas
      ref={canvasRef}
      width={LOGICAL_WIDTH}
      aria-label="阅读材料自由圈画层"
      data-testid={`material-ink-canvas-${controller.frozenMaterialKey}`}
      data-capture-active={interactive ? 'true' : 'false'}
      data-active-stroke={snap.activeStroke ? 'true' : 'false'}
      data-stroke-count={String(snap.showLegacy ? snap.legacy?.strokes.length ?? 0 : snap.visibleStrokeCount)}
      data-legacy-preview={snap.showLegacy ? 'true' : undefined}
      className={`absolute inset-0 h-full w-full rounded-lg ${
        interactive
          ? `pointer-events-auto cursor-crosshair ${snap.allowTouchDraw ? 'touch-none' : 'touch-pan-y'} z-20 ring-1 ring-primary/35`
          : 'pointer-events-none z-10'
      }`}
      onPointerDown={(e) => {
        if (!interactive) return;
        const rect = e.currentTarget.getBoundingClientRect();
        if (logicalHeightFor(rect) <= 0) return;
        freezeCanvasLayout(controller, e.currentTarget, rect);
        const down = controller.engine.onPointerDown(toSample(rect, e));
        if (!down.accepted) return;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Synthetic test events may omit setPointerCapture
        }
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
        controller.notifyLivePointerFrame();
        repaint();
      }}
      onPointerUp={(e) => {
        if (!interactive) return;
        if (controller.engine.finishPointerGesture(e.pointerId)) {
          controller.commitStrokesMutation();
        } else {
          controller.notifyLivePointerFrame();
        }
        repaint();
      }}
      onPointerCancel={(e) => {
        controller.engine.onPointerCancel(e.pointerId);
        controller.notifyLivePointerFrame();
        repaint();
      }}
      onLostPointerCapture={(e) => {
        controller.engine.onPointerCancel(e.pointerId);
        controller.notifyLivePointerFrame();
        repaint();
      }}
    />
  );
}
