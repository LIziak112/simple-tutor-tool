import type { NamespaceId, PrincipalId, RunId } from '@learning-kernel/core';
import {
  type ActiveInkStrokeSnapshot,
  DEFAULT_INK_TOOLBAR,
  InkCanvasEngine,
  type InkKitStroke,
  type InkStrokePoint,
  type InkToolbarState,
} from '@ownclass/ink-kit';
import type { OfflineSaveResult, StoredDraftRecord } from '@ownclass/workspace-shell';
import { ScopeKeySchema, validateDraftWithApprovedCodec } from '@ownclass/workspace-shell/core';
import { kernelInkStrokeSchema } from '@tutor/contract';
import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import {
  MATERIAL_HIGHLIGHTER_COLOR,
  MATERIAL_HIGHLIGHTER_WIDTH,
  MATERIAL_PEN_COLOR_BY_INK_COLOR,
  MATERIAL_PEN_WIDTH_BY_SIZE,
  materialColorToInkPenColor,
  materialWidthToInkPenSize,
  type SharedAnnotationBrushPreset,
  updateSharedAnnotationBrushPreset,
} from '@/features/ink/annotation-brush-preset-store';
import {
  type MaterialInkLiveIssue,
  setMaterialInkLiveStatus,
} from './annotation-sync-registry.js';
import { appliesOfflineTombstone, type BrowserIndexedDbOfflineStore } from './indexeddb-offline-adapter.js';
import type { KernelInkPreferences } from './use-kernel-ink-preferences.js';

export type MaterialInkStore = Pick<BrowserIndexedDbOfflineStore, 'loadDraft' | 'saveDraft' | 'onTombstone'>;

const MATERIAL_INK_CODEC_BUDGET = {
  maxBytes: 256 * 1024,
  maxNodes: 60_000,
} as const;

export const MATERIAL_SWATCHES: ReadonlyArray<{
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

export interface LegacyMaterialInk {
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

export function isLayoutWidth(width: unknown): width is number {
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

function deriveStructuredMaterialInkIssue(
  snap: MaterialInkSnapshot,
  readOnly: boolean,
): MaterialInkLiveIssue | null {
  if (readOnly || snap.erased) return null;
  if (snap.localSaveError !== null) {
    return { state: 'failed', reason: '阅读材料圈画本机保存未完成' };
  }
  if (snap.localSavePending) {
    return { state: 'pending', reason: '阅读材料圈画正在写入本机' };
  }
  if (snap.localSaved && snap.visibleStrokeCount > 0 && snap.activeStroke === null) {
    return { state: 'local_only' };
  }
  return null;
}

export class MaterialInkController {
  readonly engine: InkCanvasEngine;
  readonly frozenMaterialKey: string;
  readonly namespaceId: NamespaceId;
  readonly principalId: PrincipalId;
  readonly runId: RunId;
  readonly nodeIds: readonly string[];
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
  private appliedSharedPresetSeq = 0;
  private readonly listeners = new Set<() => void>();
  private snapshotCache: MaterialInkSnapshot;

  constructor(deps: {
    readonly namespaceId: NamespaceId;
    readonly principalId: PrincipalId;
    readonly origin: StoredDraftRecord['meta'];
    readonly frozenMaterialKey: string;
    readonly offlineStore: MaterialInkStore;
    readonly readOnly?: boolean;
    readonly nodeIds?: readonly string[] | undefined;
  }) {
    this.namespaceId = deps.namespaceId;
    this.principalId = deps.principalId;
    this.runId = deps.origin.runId;
    this.origin = deps.origin;
    this.frozenMaterialKey = deps.frozenMaterialKey;
    this.offlineStore = deps.offlineStore;
    this.readOnly = deps.readOnly ?? false;
    this.nodeIds = deps.nodeIds ? [...deps.nodeIds] : [];
    this.engine = new InkCanvasEngine({
      toolbar: { ...DEFAULT_INK_TOOLBAR, color: '#C83E37', width: 2.5 },
      allowTouchDraw: false,
      deferEraseUntilPointerUp: true,
    });
    this.snapshotCache = this.computeSnapshot();
    this.publishStructuredEvidenceStatus();
  }

  private publishStructuredEvidenceStatus(): void {
    if (this.nodeIds.length === 0) return;
    if (this.disposed) {
      setMaterialInkLiveStatus(this.runId, this.frozenMaterialKey, this.nodeIds, null);
      return;
    }
    const issue = deriveStructuredMaterialInkIssue(this.snapshotCache, this.readOnly);
    setMaterialInkLiveStatus(this.runId, this.frozenMaterialKey, this.nodeIds, issue);
  }

  private localScopeKey(version: 1 | 2) {
    const safeKey = this.frozenMaterialKey.replace(/\|/g, '_');
    return ScopeKeySchema.parse(
      `mat_local_ink:v${version}|${this.namespaceId}|${this.principalId}|${this.origin.runId}|${safeKey}`,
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

  applySharedBrushPreset(preset: SharedAnnotationBrushPreset): void {
    if (this.disposed || this.readOnly || !preset.customized) return;
    if (preset.updatedAtSeq <= this.appliedSharedPresetSeq) return;
    this.appliedSharedPresetSeq = preset.updatedAtSeq;
    this.userCustomizedToolbar = true;
    const nextPenWidth = MATERIAL_PEN_WIDTH_BY_SIZE[preset.size];
    this.penWidth = nextPenWidth;
    if (preset.tool === 'eraser') {
      this.engine.setToolbar({ activeTool: 'eraser', eraserRadiusPx: 18 });
    } else if (preset.tool === 'highlighter') {
      this.engine.setToolbar({
        activeTool: 'highlighter',
        color: MATERIAL_HIGHLIGHTER_COLOR,
        width: MATERIAL_HIGHLIGHTER_WIDTH,
      });
    } else {
      this.engine.setToolbar({
        activeTool: 'pen',
        color: MATERIAL_PEN_COLOR_BY_INK_COLOR[preset.color],
        width: nextPenWidth,
      });
    }
    this.emit();
  }

  notifyLivePointerFrame(): void {
    this.emit();
  }

  private emit(): void {
    if (this.disposed) return;
    this.snapshotCache = this.computeSnapshot();
    this.publishStructuredEvidenceStatus();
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
    this.unwatchTombstone ??= this.offlineStore.onTombstone((signal) => {
      if (appliesOfflineTombstone(signal, this.origin)) this.clearErasedDraft();
    });
    if (this.hydrated) {
      this.publishStructuredEvidenceStatus();
      return;
    }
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
        if (strokes.some((s) => !s.deleted)) {
          this.cssWidth = draft['cssWidth'];
        }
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

  setToolbar(patch: Partial<InkToolbarState>, broadcastPreset = true): void {
    if (this.readOnly) return;
    this.userCustomizedToolbar = true;
    if (patch.activeTool === 'pen' && patch.width !== undefined) {
      this.penWidth = patch.width;
    } else if (patch.width !== undefined && this.engine.getToolbar().activeTool === 'pen' && patch.activeTool === undefined) {
      this.penWidth = patch.width;
    }
    this.engine.setToolbar(patch);
    if (broadcastPreset) {
      const tb = this.engine.getToolbar();
      const mappedColor = materialColorToInkPenColor(tb.color);
      const updated = updateSharedAnnotationBrushPreset(
        {
          tool: tb.activeTool,
          ...(mappedColor ? { color: mappedColor } : {}),
          size: materialWidthToInkPenSize(this.penWidth),
        },
        this.runId,
      );
      this.appliedSharedPresetSeq = updated.updatedAtSeq;
    }
    this.emit();
  }

  /**
   * 外部指针打断（`pointercancel` / `lostpointercapture` / `window.blur`）安全收笔：
   * 若当前正在绘制非橡皮笔段且已采集 `>= 2` 个有效采样点，按真实已收采样落盘防丢笔；
   * 否则（1 点误触或橡皮擦被打断）干净取消，绝不误删已有笔迹。
   */
  commitOrCancelInterruptedPointer(pointerId: number): boolean {
    const active = this.engine.getActiveStroke();
    if (active && active.points.length >= 2) {
      if (this.engine.finishPointerGesture(pointerId)) {
        this.commitStrokesMutation();
        return true;
      }
    }
    this.engine.onPointerCancel(pointerId);
    this.notifyLivePointerFrame();
    return false;
  }

  commitStrokesMutation(envelopeCssWidthOverride?: number): void {
    if (this.disposed || this.erased || this.readOnly) return;
    const effectiveCssWidth = envelopeCssWidthOverride ?? this.cssWidth;
    if (effectiveCssWidth === null) return;
    const revision = ++this.saveRevision;
    const allStrokes = this.engine.getStrokes();
    const codecCheck = validateDraftWithApprovedCodec(
      'codec.scratchpad_local.v1',
      { strokes: allStrokes },
      MATERIAL_INK_CODEC_BUDGET,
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
      cssWidth: effectiveCssWidth,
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
    this.commitStrokesMutation(this.cssWidth ?? 1);
  }

  redo(): void {
    if (this.readOnly || !this.engine.redo()) return;
    this.commitStrokesMutation(this.cssWidth ?? 1);
  }

  clearAll(): void {
    if (this.readOnly || this.engine.getVisibleStrokes().length === 0) return;
    const previousCssWidth = this.cssWidth ?? 1;
    this.engine.replaceStrokes([]);
    this.cssWidth = null;
    this.commitStrokesMutation(previousCssWidth);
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
    this.cssWidth = null;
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
    this.publishStructuredEvidenceStatus();
    this.unwatchTombstone?.();
    this.unwatchTombstone = undefined;
    this.listeners.clear();
  }
}

export function useMaterialInkSnapshot(controller: MaterialInkController): MaterialInkSnapshot {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}
