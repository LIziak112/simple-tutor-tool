/**
 * Plane 3A Unified Question Freehand Ink Overlay & Text Annotation Panel (PR #211)
 *
 * - Provides native freehand drawing (`KernelQuestionInkOverlay`) directly over live question DOM
 *   (stem + interactive option/slot controls) inside `<BlockHost>` without screenshot-faking inputs.
 * - When inactive, `<canvas>` sets `pointer-events-none` so real radio/checkbox/text inputs stay
 *   directly clickable while freehand strokes remain crisply aligned on top.
 * - Persists `{ anchorTargetId, logicalWidth: 1000, marks, strokes }` orthogonally in local
 *   IndexedDB (`offlineDraftStore`) + `/api/v3/annotations/:runId/:nodeId` (`node_annotations` CAS)
 *   so text notes (`marks`) and freehand strokes (`strokes`) NEVER overwrite each other.
 * - Preserves BOTH local and remote versions on `revision_conflict` and emits zero Plane 1 deliveries.
 */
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
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import type { BlockHostSurface } from '@ownclass/workspace-shell';
import { ScopeKeySchema, validateDraftWithApprovedCodec } from '@ownclass/workspace-shell/core';
import { Eraser, Highlighter, PenLine, Redo2, Undo2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  type AnswerDraftOfflineStoragePort,
  getSharedOfflineDraftStore,
} from './indexeddb-offline-adapter.js';
import { drawInkStrokesOnCanvas } from './KernelInkPad.js';

export interface AnnotationMark {
  readonly id: string;
  readonly kind: 'highlight' | 'callout' | 'underline';
  readonly range: readonly [number, number];
  readonly note?: string;
}

export interface NodeAnnotationDoc {
  readonly anchorTargetId: string;
  readonly logicalWidth: 1000;
  readonly marks: readonly AnnotationMark[];
  readonly strokes: readonly InkKitStroke[];
}

export interface NodeAnnotationConflict {
  readonly localMarks: readonly AnnotationMark[];
  readonly localStrokes: readonly InkKitStroke[];
  readonly remoteRevision: number;
  readonly remoteMarks: readonly AnnotationMark[];
  readonly remoteStrokes: readonly InkKitStroke[];
}

export interface NodeAnnotationSnapshot {
  readonly marks: readonly AnnotationMark[];
  readonly strokes: readonly InkKitStroke[];
  readonly visibleStrokeCount: number;
  readonly activeStroke: ActiveInkStrokeSnapshot | null;
  readonly toolbar: InkToolbarState;
  readonly confirmedRevision: number;
  readonly localSaved: boolean;
  readonly syncPending: boolean;
  readonly syncOffline: boolean;
  readonly statusMsg: string | null;
  readonly conflict: NodeAnnotationConflict | null;
}

const QUESTION_INK_COLORS = [
  { hex: '#B91C1C', label: '朱红批注' },
  { hex: '#1D4ED8', label: '靛蓝圈注' },
  { hex: '#1C1B1A', label: '墨黑勾画' },
  { hex: '#D97706', label: '琥珀荧光' },
] as const;

const MARK_KIND_LABELS: Readonly<Record<AnnotationMark['kind'], string>> = {
  highlight: '荧光标记',
  callout: '重点批注',
  underline: '下划线',
};

const ANNOTATION_CODEC_BUDGET = {
  maxBytes: 512 * 1024,
  maxNodes: 80_000,
} as const;

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isValidMark(raw: unknown): raw is AnnotationMark {
  if (!isPlainRecord(raw)) return false;
  const range = raw['range'];
  return (
    typeof raw['id'] === 'string' &&
    (raw['kind'] === 'highlight' || raw['kind'] === 'callout' || raw['kind'] === 'underline') &&
    Array.isArray(range) &&
    range.length === 2 &&
    typeof range[0] === 'number' &&
    typeof range[1] === 'number' &&
    (raw['note'] === undefined || typeof raw['note'] === 'string')
  );
}

function parseStrokeList(rawStrokes: unknown): readonly InkKitStroke[] {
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
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(pressure) && Number.isFinite(timestampMs)) {
        pts.push({ x, y, pressure, timestampMs });
      }
    }
    if (pts.length === 0) continue;
    out.push({
      strokeId: typeof s['strokeId'] === 'string' ? s['strokeId'] : `qstk_${out.length + 1}`,
      tool: s['tool'] === 'highlighter' ? 'highlighter' : 'pen',
      color: typeof s['color'] === 'string' && s['color'].length > 0 ? s['color'] : '#B91C1C',
      width: typeof s['width'] === 'number' && Number.isFinite(s['width']) ? s['width'] : 2.5,
      points: pts,
      ...(s['deleted'] === true ? { deleted: true } : {}),
    });
  }
  return out;
}

export function parseNodeAnnotationDraft(
  raw: unknown,
  fallbackNodeId: string
): NodeAnnotationDoc {
  if (!isPlainRecord(raw)) {
    return { anchorTargetId: fallbackNodeId, logicalWidth: 1000, marks: [], strokes: [] };
  }
  const marksRaw = Array.isArray(raw['marks']) ? raw['marks'].filter(isValidMark) : [];
  const strokes = parseStrokeList(raw['strokes']);
  return {
    anchorTargetId:
      typeof raw['anchorTargetId'] === 'string' && raw['anchorTargetId'].length > 0
        ? raw['anchorTargetId']
        : fallbackNodeId,
    logicalWidth: 1000,
    marks: marksRaw,
    strokes,
  };
}

function docSignature(marks: readonly AnnotationMark[], strokes: readonly InkKitStroke[]): string {
  return JSON.stringify({ marks, strokes });
}

function makeMutationId(nodeId: string): string {
  const suffix =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return `ann_${nodeId}_${suffix}`;
}

interface StoredLocalAnnotationEnvelope {
  readonly kind: 'node_annotation_local_v1';
  readonly confirmedRevision: number;
  readonly dirty: boolean;
  readonly doc: NodeAnnotationDoc;
  readonly conflict?: NodeAnnotationConflict | null;
}

export class NodeAnnotationController {
  public readonly engine: InkCanvasEngine;
  private readonly namespaceId: NamespaceId;
  private readonly principalId: PrincipalId;
  private readonly runId: RunId;
  private readonly nodeId: string;
  private readonly client: OwnClassKernelClient;
  private readonly offlineStore: AnswerDraftOfflineStoragePort;
  private readonly isOnline: () => boolean;
  private readonly listeners = new Set<() => void>();
  private readonly abortController = new AbortController();

  private disposed = false;
  private marks: readonly AnnotationMark[] = [];
  private confirmedRevision = 0;
  private syncedSig = docSignature([], []);
  private localSaved = false;
  private syncPending = false;
  private syncOffline = false;
  private statusMsg: string | null = null;
  private conflict: NodeAnnotationConflict | null = null;
  private syncInFlight = false;
  private snapshotCache: NodeAnnotationSnapshot;

  constructor(input: {
    readonly namespaceId: NamespaceId;
    readonly principalId: PrincipalId;
    readonly runId: RunId;
    readonly nodeId: string;
    readonly client: OwnClassKernelClient;
    readonly offlineStore: AnswerDraftOfflineStoragePort;
    readonly isOnline?: () => boolean;
  }) {
    this.namespaceId = input.namespaceId;
    this.principalId = input.principalId;
    this.runId = input.runId;
    this.nodeId = input.nodeId;
    this.client = input.client;
    this.offlineStore = input.offlineStore;
    this.isOnline =
      input.isOnline ??
      (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
    this.engine = new InkCanvasEngine({
      toolbar: { ...DEFAULT_INK_TOOLBAR, color: '#B91C1C' },
      allowTouchDraw: false,
    });
    this.snapshotCache = this.computeSnapshot();
  }

  private localScopeKey() {
    return ScopeKeySchema.parse(
      `ann_draft:v1|${this.namespaceId}|${this.principalId}|${this.runId}|${this.nodeId}`
    );
  }

  private computeSnapshot(): NodeAnnotationSnapshot {
    const strokes = this.engine.getStrokes();
    const visibleStrokes = this.engine.getVisibleStrokes();
    return {
      marks: this.marks,
      strokes,
      visibleStrokeCount: visibleStrokes.length,
      activeStroke: this.engine.getActiveStroke(),
      toolbar: this.engine.getToolbar(),
      confirmedRevision: this.confirmedRevision,
      localSaved: this.localSaved,
      syncPending: this.syncPending,
      syncOffline: this.syncOffline,
      statusMsg: this.statusMsg,
      conflict: this.conflict,
    };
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

  getSnapshot = (): NodeAnnotationSnapshot => this.snapshotCache;

  notifyLivePointerFrame(): void {
    this.emit();
  }

  setToolbar(patch: Partial<InkToolbarState>): void {
    this.engine.setToolbar(patch);
    this.emit();
  }

  async hydrate(): Promise<void> {
    if (this.disposed) return;
    let localEnv: StoredLocalAnnotationEnvelope | undefined;
    try {
      const rec = await this.offlineStore.loadDraft(this.localScopeKey());
      if (rec && isPlainRecord(rec.draft) && rec.draft['kind'] === 'node_annotation_local_v1') {
        localEnv = rec.draft as unknown as StoredLocalAnnotationEnvelope;
      }
    } catch {
      // Ignore local read failure and fall back safely
    }

    const remoteRes = this.isOnline()
      ? await this.client.getNodeAnnotation(this.runId, this.nodeId, this.abortController.signal)
      : null;
    if (this.disposed) return;

    const remoteDoc =
      remoteRes && remoteRes.ok && remoteRes.value.draft !== null
        ? parseNodeAnnotationDraft(remoteRes.value.draft, this.nodeId)
        : null;
    const remoteRev = remoteRes && remoteRes.ok ? remoteRes.value.revision : 0;

    // Never clobber strokes/marks added by the user while hydrate was in flight
    const hasInMemoryEdits =
      this.marks.length > 0 || this.engine.getStrokes().length > 0;
    if (hasInMemoryEdits) {
      return;
    }

    if (localEnv && remoteDoc) {
      const localDoc = parseNodeAnnotationDraft(localEnv.doc, this.nodeId);
      const localSig = docSignature(localDoc.marks, localDoc.strokes);
      const remoteSig = docSignature(remoteDoc.marks, remoteDoc.strokes);

      if (!localEnv.dirty && !localEnv.conflict) {
        this.marks = remoteDoc.marks;
        this.engine.replaceStrokes(remoteDoc.strokes);
        this.confirmedRevision = remoteRev;
        this.syncedSig = remoteSig;
        this.localSaved = true;
        this.conflict = null;
      } else if (remoteRev > localEnv.confirmedRevision && remoteSig !== localSig) {
        this.marks = localDoc.marks;
        this.engine.replaceStrokes(localDoc.strokes);
        this.confirmedRevision = localEnv.confirmedRevision;
        this.syncedSig = remoteSig;
        this.localSaved = true;
        this.conflict = {
          localMarks: localDoc.marks,
          localStrokes: localDoc.strokes,
          remoteRevision: remoteRev,
          remoteMarks: remoteDoc.marks,
          remoteStrokes: remoteDoc.strokes,
        };
      } else {
        this.marks = localDoc.marks;
        this.engine.replaceStrokes(localDoc.strokes);
        this.confirmedRevision = Math.max(localEnv.confirmedRevision, remoteRev);
        this.syncedSig = remoteSig;
        this.localSaved = true;
        this.conflict = localEnv.conflict ?? null;
        if (localSig !== remoteSig && !this.conflict && this.isOnline()) {
          void this.persistAndSync(false);
        }
      }
    } else if (localEnv) {
      const localDoc = parseNodeAnnotationDraft(localEnv.doc, this.nodeId);
      this.marks = localDoc.marks;
      this.engine.replaceStrokes(localDoc.strokes);
      this.confirmedRevision = localEnv.confirmedRevision;
      this.syncedSig = localEnv.dirty ? '' : docSignature(localDoc.marks, localDoc.strokes);
      this.localSaved = true;
      this.syncOffline = localEnv.dirty && !this.isOnline();
      this.conflict = localEnv.conflict ?? null;
      if (localEnv.dirty && !this.conflict && this.isOnline()) {
        void this.persistAndSync(false);
      }
    } else if (remoteDoc) {
      this.marks = remoteDoc.marks;
      this.engine.replaceStrokes(remoteDoc.strokes);
      this.confirmedRevision = remoteRev;
      this.syncedSig = docSignature(remoteDoc.marks, remoteDoc.strokes);
      this.localSaved = true;
      void this.saveLocalOnly(false);
    }

    this.emit();
  }

  commitStrokesMutation(): void {
    if (this.disposed) return;
    if (this.conflict) {
      this.conflict = {
        ...this.conflict,
        localStrokes: this.engine.getStrokes(),
      };
    }
    this.statusMsg = null;
    this.emit();
    void this.persistAndSync(false);
  }

  async addMark(rawNote: string): Promise<boolean> {
    const trimmed = rawNote.trim();
    if (!trimmed || this.disposed) return false;
    const nextMarks: readonly AnnotationMark[] = [
      ...this.marks,
      {
        id: `m_${this.marks.length + 1}_${Date.now()}`,
        kind: 'callout',
        range: [0, trimmed.length],
        note: trimmed,
      },
    ];
    this.marks = nextMarks;
    if (this.conflict) {
      this.conflict = { ...this.conflict, localMarks: nextMarks };
    }
    this.emit();
    await this.persistAndSync(true);
    return true;
  }

  resolveConflictKeepLocal(): void {
    if (!this.conflict || this.disposed) return;
    this.confirmedRevision = this.conflict.remoteRevision;
    this.conflict = null;
    this.statusMsg = null;
    this.emit();
    void this.persistAndSync(true);
  }

  resolveConflictAcceptRemote(): void {
    if (!this.conflict || this.disposed) return;
    const remoteMarks = this.conflict.remoteMarks;
    const remoteStrokes = this.conflict.remoteStrokes;
    this.marks = remoteMarks;
    this.engine.replaceStrokes(remoteStrokes);
    this.confirmedRevision = this.conflict.remoteRevision;
    this.syncedSig = docSignature(remoteMarks, remoteStrokes);
    this.conflict = null;
    this.statusMsg = '已采用云端圈画与批注版本';
    this.emit();
    void this.saveLocalOnly(false);
  }

  private buildDoc(): NodeAnnotationDoc {
    return {
      anchorTargetId: this.nodeId,
      logicalWidth: 1000,
      marks: this.marks,
      strokes: this.engine.getStrokes(),
    };
  }

  private async saveLocalOnly(dirty: boolean): Promise<void> {
    const doc = this.buildDoc();
    const env: StoredLocalAnnotationEnvelope = {
      kind: 'node_annotation_local_v1',
      confirmedRevision: this.confirmedRevision,
      dirty,
      doc,
      ...(this.conflict ? { conflict: this.conflict } : {}),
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
      this.localSaved = true;
    } catch {
      this.statusMsg = '本机存储空间受限，当前圈画仅保留在内存中。';
    }
  }

  async persistAndSync(announceSaved: boolean): Promise<void> {
    if (this.disposed) return;
    const candidate = this.buildDoc();
    const check = validateDraftWithApprovedCodec(
      'codec.annotation_marks.v1',
      candidate,
      ANNOTATION_CODEC_BUDGET
    );
    if (!check.ok) {
      this.statusMsg = '题干圈画与批注超出单题容量上限，请精简后重试。';
      this.emit();
      return;
    }

    const currentSig = docSignature(candidate.marks, candidate.strokes);
    const isDirty = currentSig !== this.syncedSig;
    await this.saveLocalOnly(isDirty);
    if (this.disposed) return;

    if (!this.isOnline()) {
      this.syncOffline = isDirty;
      this.syncPending = false;
      if (announceSaved) this.statusMsg = '已保存至本机（离线待同步）';
      this.emit();
      return;
    }

    if (this.conflict || this.syncInFlight) {
      this.emit();
      return;
    }

    this.syncInFlight = true;
    this.syncPending = true;
    this.syncOffline = false;
    this.emit();

    try {
      while (!this.disposed && !this.conflict) {
        const docToSync = this.buildDoc();
        const attemptedSig = docSignature(docToSync.marks, docToSync.strokes);
        if (attemptedSig === this.syncedSig) {
          this.syncPending = false;
          if (announceSaved) this.statusMsg = '题干圈画与批注已保存';
          this.emit();
          break;
        }

        const res = await this.client.saveNodeAnnotation(
          {
            runId: this.runId,
            nodeId: this.nodeId,
            expectedRevision: this.confirmedRevision,
            mutationId: makeMutationId(this.nodeId),
            payloadSchemaVersion: 1,
            draft: docToSync,
          },
          this.abortController.signal
        );
        if (this.disposed) return;

        if (!res.ok) {
          this.syncPending = false;
          this.syncOffline = res.error.retryable || !this.isOnline();
          this.statusMsg = this.syncOffline
            ? '已保存至本机（离线待同步）'
            : `保存失败：${res.error.message}`;
          this.emit();
          break;
        }

        if (res.value.status === 'saved') {
          this.confirmedRevision = res.value.newRevision;
          this.syncedSig = attemptedSig;
          const latestSig = docSignature(this.marks, this.engine.getStrokes());
          const clean = latestSig === attemptedSig;
          await this.saveLocalOnly(!clean);
          if (clean) {
            this.syncPending = false;
            this.syncOffline = false;
            if (announceSaved) this.statusMsg = '题干圈画与批注已保存';
            this.emit();
            break;
          }
          continue;
        }

        if (res.value.status === 'revision_conflict') {
          const remoteDoc = parseNodeAnnotationDraft(res.value.latestDraft, this.nodeId);
          this.conflict = {
            localMarks: this.marks,
            localStrokes: this.engine.getStrokes(),
            remoteRevision: res.value.latestRevision,
            remoteMarks: remoteDoc.marks,
            remoteStrokes: remoteDoc.strokes,
          };
          this.syncPending = false;
          this.statusMsg = '检测到其他设备已更新本题圈画/批注，双方内容均已保留。';
          await this.saveLocalOnly(true);
          this.emit();
          break;
        }

        this.syncPending = false;
        this.statusMsg = '批注正在同步，请稍后重试。';
        this.emit();
        break;
      }
    } finally {
      this.syncInFlight = false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortController.abort();
    this.listeners.clear();
  }
}

export function useNodeAnnotationSnapshot(controller: NodeAnnotationController): NodeAnnotationSnapshot {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}

export interface KernelQuestionInkOverlayProps {
  readonly nodeId: string;
  readonly controller: NodeAnnotationController;
  readonly captureActive: boolean;
  readonly surface?: BlockHostSurface | undefined;
}

const QUESTION_OVERLAY_LOGICAL_HEIGHT = 1000;

export function KernelQuestionInkOverlay({
  nodeId,
  controller,
  captureActive,
  surface,
}: KernelQuestionInkOverlayProps) {
  const snap = useNodeAnnotationSnapshot(controller);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const eraserDirtyRef = useRef(false);

  const repaint = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    drawInkStrokesOnCanvas(
      canvas,
      controller.engine.getVisibleStrokes(),
      controller.engine.getActiveStroke(),
      QUESTION_OVERLAY_LOGICAL_HEIGHT
    );
  }, [controller]);

  const layoutRev = surface?.currentLayoutRevision ?? 0;

  useEffect(() => {
    repaint();
  }, [repaint, snap.strokes, snap.activeStroke, layoutRev]);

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
        ? ((raw.clientY - rect.top) / rect.height) * QUESTION_OVERLAY_LOGICAL_HEIGHT
        : 0;
    const pointerType =
      raw.pointerType === 'pen' || raw.pointerType === 'touch' ? raw.pointerType : 'mouse';
    return {
      pointerId: raw.pointerId,
      pointerType,
      x: normX,
      y: normY,
      pressure: raw.pressure > 0 ? raw.pressure : 0.5,
      ...(raw.width !== undefined ? { contactWidth: raw.width } : {}),
      ...(raw.height !== undefined ? { contactHeight: raw.height } : {}),
      timestampMs: Date.now(),
    };
  };

  if (!captureActive && snap.visibleStrokeCount === 0 && snap.activeStroke === null) {
    return (
      <canvas
        ref={canvasRef}
        width={1000}
        height={QUESTION_OVERLAY_LOGICAL_HEIGHT}
        aria-hidden="true"
        data-testid={`question-ink-canvas-${nodeId}`}
        data-capture-active="false"
        data-stroke-count="0"
        data-active-stroke="false"
        className="pointer-events-none absolute inset-0 z-10 h-full w-full opacity-0"
      />
    );
  }

  return (
    <canvas
      ref={canvasRef}
      width={1000}
      height={QUESTION_OVERLAY_LOGICAL_HEIGHT}
      aria-label={`第 ${nodeId} 题题面自由圈画层`}
      data-testid={`question-ink-canvas-${nodeId}`}
      data-capture-active={captureActive ? 'true' : 'false'}
      data-stroke-count={snap.visibleStrokeCount}
      data-active-stroke={snap.activeStroke ? 'true' : 'false'}
      onPointerDown={(e) => {
        if (!captureActive) return;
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
        if (!captureActive) return;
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
        if (!captureActive) return;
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
        if (!captureActive) return;
        eraserDirtyRef.current = false;
        controller.engine.onPointerCancel(e.pointerId);
        controller.notifyLivePointerFrame();
        repaint();
      }}
      className={`absolute inset-0 z-10 h-full w-full rounded-lg ${
        captureActive
          ? 'pointer-events-auto cursor-crosshair touch-pan-y ring-1 ring-primary/35'
          : 'pointer-events-none'
      }`}
    />
  );
}

export interface KernelAnnotationPanelProps {
  readonly runId: RunId;
  readonly nodeId: string;
  readonly client: OwnClassKernelClient;
  readonly controller?: NodeAnnotationController | undefined;
  readonly readOnly: boolean;
  readonly onClose: () => void;
}

export function KernelAnnotationPanel({
  runId,
  nodeId,
  client,
  controller: externalController,
  readOnly,
  onClose,
}: KernelAnnotationPanelProps) {
  const fallbackControllerRef = useRef<NodeAnnotationController | null>(null);
  if (!externalController && !fallbackControllerRef.current) {
    fallbackControllerRef.current = new NodeAnnotationController({
      namespaceId: 'default' as NamespaceId,
      principalId: 'current_actor' as PrincipalId,
      runId,
      nodeId,
      client,
      offlineStore: getSharedOfflineDraftStore(),
    });
  }
  const activeController = externalController ?? fallbackControllerRef.current!;

  useEffect(() => {
    if (externalController) return;
    const ctrl = fallbackControllerRef.current;
    if (!ctrl) return;
    void ctrl.hydrate();
    return () => {
      ctrl.dispose();
      fallbackControllerRef.current = null;
    };
  }, [externalController]);

  const snap = useNodeAnnotationSnapshot(activeController);
  const [noteText, setNoteText] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const handleAddMark = async () => {
    if (savingNote || readOnly || !noteText.trim()) return;
    setSavingNote(true);
    try {
      const ok = await activeController.addMark(noteText);
      if (ok) setNoteText('');
    } finally {
      setSavingNote(false);
    }
  };

  return (
    <div
      data-testid={`question-annotation-panel-${nodeId}`}
      className="mt-2 space-y-3 rounded-xl border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-[var(--status-warning-fg)]">
            题面自由圈画与批注
            {snap.visibleStrokeCount > 0 || snap.marks.length > 0
              ? `（圈画 ${snap.visibleStrokeCount} 笔 · 批注 ${snap.marks.length} 条）`
              : ''}
          </span>
          {!readOnly ? (
            <span className="rounded-md bg-card/85 px-2 py-0.5 text-[11px] text-muted-foreground">
              直接在上方题干与选项上运笔勾画，退出后即可点击选项
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="min-h-8 max-md:min-h-10 rounded-lg border border-[var(--border-control)] bg-card px-2.5 text-xs font-medium text-foreground hover:bg-[var(--surface-hover)]"
        >
          完成圈画
        </button>
      </div>

      {!readOnly ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-card/90 px-2.5 py-2">
          <div className="flex items-center gap-1" role="group" aria-label="圈画颜色">
            {QUESTION_INK_COLORS.map((swatch) => {
              const active =
                snap.toolbar.color.toLowerCase() === swatch.hex.toLowerCase() &&
                snap.toolbar.activeTool !== 'eraser';
              return (
                <button
                  key={swatch.hex}
                  type="button"
                  aria-label={swatch.label}
                  aria-pressed={active}
                  onClick={() =>
                    activeController.setToolbar({
                      color: swatch.hex,
                      activeTool:
                        swatch.hex === '#D97706'
                          ? 'highlighter'
                          : snap.toolbar.activeTool === 'eraser'
                            ? 'pen'
                            : snap.toolbar.activeTool,
                    })
                  }
                  className={`flex size-7 items-center justify-center rounded-md border transition-colors ${
                    active ? 'border-foreground bg-[var(--surface-subtle)] shadow-2xs' : 'border-transparent hover:bg-[var(--surface-hover)]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="size-3.5 rounded-full border border-black/20"
                    style={{ backgroundColor: swatch.hex }}
                  />
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(['pen', 'highlighter', 'eraser'] as const).map((tool) => (
              <button
                key={tool}
                type="button"
                aria-pressed={snap.toolbar.activeTool === tool}
                onClick={() => activeController.setToolbar({ activeTool: tool })}
                className={`inline-flex min-h-8 items-center gap-1 rounded-lg border px-2.5 py-1 font-medium transition-colors ${
                  snap.toolbar.activeTool === tool
                    ? 'border-primary bg-primary text-primary-foreground shadow-2xs'
                    : 'border-[var(--border-control)] bg-card text-foreground hover:bg-[var(--surface-hover)]'
                }`}
              >
                {tool === 'pen' ? (
                  <PenLine aria-hidden className="size-3.5" />
                ) : tool === 'highlighter' ? (
                  <Highlighter aria-hidden className="size-3.5" />
                ) : (
                  <Eraser aria-hidden className="size-3.5" />
                )}
                <span>{tool === 'pen' ? '画笔' : tool === 'highlighter' ? '荧光' : '橡皮'}</span>
              </button>
            ))}

            <button
              type="button"
              onClick={() => {
                if (activeController.engine.undo()) {
                  activeController.commitStrokesMutation();
                }
              }}
              className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-[var(--border-control)] bg-card px-2 py-1 text-foreground hover:bg-[var(--surface-hover)]"
            >
              <Undo2 aria-hidden className="size-3.5" />
              <span>撤销</span>
            </button>
            <button
              type="button"
              onClick={() => {
                if (activeController.engine.redo()) {
                  activeController.commitStrokesMutation();
                }
              }}
              className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-[var(--border-control)] bg-card px-2 py-1 text-foreground hover:bg-[var(--surface-hover)]"
            >
              <Redo2 aria-hidden className="size-3.5" />
              <span>重做</span>
            </button>
          </div>
        </div>
      ) : null}

      {snap.conflict ? (
        <div
          role="alert"
          data-testid={`annotation-conflict-${nodeId}`}
          className="space-y-2 rounded-lg border border-[var(--status-warning-border)] bg-card p-2.5 text-foreground"
        >
          <div className="font-semibold text-[var(--status-warning-fg)]">
            云端存在更新版本（v{snap.conflict.remoteRevision}），本机（{snap.conflict.localStrokes.filter((s) => !s.deleted).length} 笔 / {snap.conflict.localMarks.length} 条批注）与云端（{snap.conflict.remoteStrokes.filter((s) => !s.deleted).length} 笔 / {snap.conflict.remoteMarks.length} 条批注）均已保留：
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => activeController.resolveConflictKeepLocal()}
              className="min-h-8 rounded-md bg-primary px-2.5 py-1 text-[11px] font-semibold text-primary-foreground"
            >
              保留本机圈画与批注
            </button>
            <button
              type="button"
              onClick={() => activeController.resolveConflictAcceptRemote()}
              className="min-h-8 rounded-md border border-[var(--border-control)] bg-card px-2.5 py-1 text-[11px] font-semibold text-foreground"
            >
              采用云端版本
            </button>
          </div>
        </div>
      ) : null}

      {snap.marks.length > 0 ? (
        <ul className="space-y-1.5">
          {snap.marks.map((m) => (
            <li
              key={m.id}
              className="rounded-lg border border-[var(--border-hairline)] bg-card px-2.5 py-1.5 text-foreground"
            >
              <span className="mr-1.5 font-medium text-[var(--status-warning-fg)]">
                [{MARK_KIND_LABELS[m.kind] ?? m.kind}]
              </span>
              {m.note ?? ''}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground">
          可直接在题干与选项上圈画排除干扰项，或在下方补充审题文字备注（仅自己可见）。
        </p>
      )}

      {!readOnly ? (
        <div className="flex gap-2">
          <input
            type="text"
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
            placeholder="记下题干关键条件或审题提醒…"
            className="min-h-9 flex-1 rounded-lg border border-[var(--border-control)] bg-card px-3 py-1.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25"
          />
          <button
            type="button"
            disabled={savingNote || noteText.trim().length === 0}
            onClick={() => void handleAddMark()}
            className="min-h-9 shrink-0 rounded-lg bg-primary px-3.5 text-xs font-medium text-primary-foreground shadow-2xs disabled:opacity-50"
          >
            {savingNote ? '保存中…' : '保存批注'}
          </button>
        </div>
      ) : null}

      {snap.statusMsg ? (
        <div className="text-[11px] text-[var(--status-warning-fg)]">{snap.statusMsg}</div>
      ) : null}
    </div>
  );
}
