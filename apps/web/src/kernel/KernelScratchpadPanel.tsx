/**
 * Per-Question Independent Scratchpad & Submission-Bound Sealed Evidence (PR #215)
 *
 * - Mounted on ANY writable question (including multiple-choice before selecting an option)
 *   completely independent from formal slot answers (`HostAnswerDraftPort`) and `submit_delivery`.
 * - Persists locally in `offlineDraftStore` (`codec.scratchpad_local.v1`) and confirms versioned
 *   snapshots (`v1`, `v2`...) via host `/api/v3/scratchpads/:runId/:nodeId`, rendering separate
 *   truthful receipts for local-saved vs cloud-confirmed `vN`.
 * - Seals the exact confirmed version (`status: 'sealed', boundVersion: v1`) on question/attempt
 *   submission, and renders read-only sealed `v1` on student result & teacher grading views
 *   without ever replacing sealed `v1` with later unsubmitted `v2` drafts.
 */
import type { ActorOpaqueId, NamespaceId, NodeId, PrincipalId, RunId } from '@learning-kernel/core';
import type { InkKitStroke, InkStrokePoint } from '@ownclass/ink-kit';
import type { OwnClassKernelClient, ScratchpadSealView } from '@ownclass/web-sdk';
import { ScopeKeySchema, validateDraftWithApprovedCodec } from '@ownclass/workspace-shell/core';
import { FileCheck2, FileWarning } from 'lucide-react';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { AnswerDraftOfflineStoragePort } from './indexeddb-offline-adapter.js';
import {
  drawInkStrokesOnCanvas,
  KernelInkPad,
  type KernelInkDoc,
} from './KernelInkPad.js';

const SCRATCHPAD_CODEC_BUDGET = {
  maxBytes: 512 * 1024,
  maxNodes: 80_000,
} as const;

export interface NodeScratchpadState {
  readonly nodeId: NodeId;
  readonly strokes: readonly InkKitStroke[];
  readonly localSaved: boolean;
  readonly localSavePending: boolean;
  readonly localSaveError: string | null;
  readonly confirmedVersion: number;
  readonly syncedSig: string;
  readonly syncPending: boolean;
  readonly syncOffline: boolean;
  readonly seal: ScratchpadSealView | null;
}

export interface RunScratchpadSnapshot {
  readonly nodes: Readonly<Record<string, NodeScratchpadState>>;
}

interface StoredLocalScratchpadEnvelope {
  readonly kind: 'question_scratchpad_local_v1';
  readonly nodeId: NodeId;
  readonly strokes: readonly InkKitStroke[];
  readonly confirmedVersion: number;
  readonly dirty: boolean;
  readonly updatedAtMs: number;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function parseScratchpadStrokes(raw: unknown): readonly InkKitStroke[] {
  if (!Array.isArray(raw)) return [];
  const out: InkKitStroke[] = [];
  for (const s of raw) {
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
      strokeId: typeof s['strokeId'] === 'string' ? s['strokeId'] : `scr_${out.length + 1}`,
      tool: s['tool'] === 'highlighter' ? 'highlighter' : 'pen',
      color: typeof s['color'] === 'string' && s['color'].length > 0 ? s['color'] : '#1C1B1A',
      width: typeof s['width'] === 'number' && Number.isFinite(s['width']) ? s['width'] : 2.5,
      points: pts,
      ...(s['deleted'] === true ? { deleted: true } : {}),
    });
  }
  return out;
}

function strokesSignature(strokes: readonly InkKitStroke[]): string {
  return JSON.stringify(strokes);
}

function makeScratchMutationId(nodeId: string): string {
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return `scr_${nodeId}_${rand}`;
}

export class HostScratchpadManager {
  private readonly namespaceId: NamespaceId;
  private readonly principalId: PrincipalId;
  private readonly runId: RunId;
  private readonly nodeIds: readonly NodeId[];
  private readonly client: OwnClassKernelClient;
  private readonly offlineStore: AnswerDraftOfflineStoragePort;
  private readonly isOnline: () => boolean;
  private readonly syncDebounceMs: number;
  private readonly readOnly: boolean;
  private readonly listeners = new Set<() => void>();
  private readonly abortController = new AbortController();

  private disposed = false;
  private nodes: Record<string, NodeScratchpadState> = {};
  private syncTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private syncInFlight = new Map<string, Promise<boolean>>();
  private snapshotCache: RunScratchpadSnapshot = { nodes: {} };

  constructor(input: {
    readonly namespaceId: NamespaceId;
    readonly principalId: PrincipalId;
    readonly runId: RunId;
    readonly nodeIds: readonly NodeId[];
    readonly client: OwnClassKernelClient;
    readonly offlineStore: AnswerDraftOfflineStoragePort;
    readonly isOnline?: () => boolean;
    readonly syncDebounceMs?: number;
    readonly readOnly?: boolean;
  }) {
    this.namespaceId = input.namespaceId;
    this.principalId = input.principalId;
    this.runId = input.runId;
    this.nodeIds = input.nodeIds;
    this.client = input.client;
    this.offlineStore = input.offlineStore;
    this.isOnline =
      input.isOnline ??
      (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
    this.syncDebounceMs = input.syncDebounceMs ?? 60;
    this.readOnly = input.readOnly ?? false;

    const initNodes: Record<string, NodeScratchpadState> = {};
    for (const nid of input.nodeIds) {
      initNodes[nid] = {
        nodeId: nid,
        strokes: [],
        localSaved: false,
        localSavePending: false,
        localSaveError: null,
        confirmedVersion: 0,
        syncedSig: strokesSignature([]),
        syncPending: false,
        syncOffline: false,
        seal: null,
      };
    }
    this.nodes = initNodes;
    this.snapshotCache = { nodes: this.nodes };
  }

  private localPrefix(): string {
    return `scratch_draft:v1|${this.namespaceId}|${this.principalId}|${this.runId}|`;
  }

  private localScopeKey(nodeId: NodeId) {
    return ScopeKeySchema.parse(`${this.localPrefix()}${nodeId}`);
  }

  private emit(): void {
    if (this.disposed) return;
    this.snapshotCache = { nodes: this.nodes };
    for (const fn of this.listeners) fn();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): RunScratchpadSnapshot => this.snapshotCache;

  async hydrate(): Promise<void> {
    if (this.disposed) return;

    const localByNode = new Map<string, StoredLocalScratchpadEnvelope>();
    if (!this.readOnly) {
      try {
        const rows = await this.offlineStore.listDraftsByPrefix(this.localPrefix());
        for (const rec of rows) {
          if (isPlainRecord(rec.draft) && rec.draft['kind'] === 'question_scratchpad_local_v1') {
            const env = rec.draft as unknown as StoredLocalScratchpadEnvelope;
            if (typeof env.nodeId === 'string') {
              localByNode.set(env.nodeId, env);
            }
          }
        }
      } catch {
        // Keep empty local map on unreadable storage
      }
    }

    const remoteRes = this.isOnline()
      ? await this.client.getRunScratchpads(this.runId, this.abortController.signal)
      : null;
    if (this.disposed) return;

    const remoteByNode = new Map<
      string,
      {
        readonly latestVersion: number;
        readonly latestStrokes: readonly InkKitStroke[];
        readonly seal: ScratchpadSealView | null;
      }
    >();
    if (remoteRes && remoteRes.ok && Array.isArray(remoteRes.value?.items)) {
      for (const item of remoteRes.value.items) {
        remoteByNode.set(item.nodeId, {
          latestVersion: item.latestVersion ?? 0,
          latestStrokes: parseScratchpadStrokes(item.latestStrokes),
          seal: item.seal,
        });
      }
    }

    const nextNodes: Record<string, NodeScratchpadState> = { ...this.nodes };
    const dirtyToSync: NodeId[] = [];

    for (const nid of this.nodeIds) {
      const existing = nextNodes[nid]!;
      // Preserve in-memory strokes if user already drew before hydrate finished
      if (existing.strokes.length > 0) {
        const rem = remoteByNode.get(nid);
        if (rem?.seal) {
          nextNodes[nid] = { ...existing, seal: rem.seal };
        }
        continue;
      }

      const loc = localByNode.get(nid);
      const rem = remoteByNode.get(nid);

      if (loc && loc.dirty) {
        const locStrokes = parseScratchpadStrokes(loc.strokes);
        const online = this.isOnline();
        nextNodes[nid] = {
          nodeId: nid,
          strokes: locStrokes,
          localSaved: true,
          localSavePending: false,
          localSaveError: null,
          confirmedVersion: Math.max(loc.confirmedVersion, rem?.latestVersion ?? 0),
          syncedSig: rem ? strokesSignature(rem.latestStrokes) : '',
          syncPending: online && !this.readOnly,
          syncOffline: !online,
          seal: rem?.seal ?? null,
        };
        if (online && !this.readOnly) {
          dirtyToSync.push(nid);
        }
      } else if (rem && (rem.latestStrokes.length > 0 || rem.seal !== null)) {
        const sig = strokesSignature(rem.latestStrokes);
        nextNodes[nid] = {
          nodeId: nid,
          strokes: rem.latestStrokes,
          localSaved: rem.latestStrokes.length > 0,
          localSavePending: false,
          localSaveError: null,
          confirmedVersion: rem.latestVersion,
          syncedSig: sig,
          syncPending: false,
          syncOffline: false,
          seal: rem.seal,
        };
      } else if (loc) {
        const locStrokes = parseScratchpadStrokes(loc.strokes);
        const sig = strokesSignature(locStrokes);
        nextNodes[nid] = {
          nodeId: nid,
          strokes: locStrokes,
          localSaved: locStrokes.length > 0,
          localSavePending: false,
          localSaveError: null,
          confirmedVersion: loc.confirmedVersion,
          syncedSig: sig,
          syncPending: false,
          syncOffline: false,
          seal: null,
        };
      }
    }

    this.nodes = nextNodes;
    this.emit();

    for (const nid of dirtyToSync) {
      this.scheduleServerSync(nid, 0);
    }
  }

  editScratchpad(nodeId: NodeId, doc: KernelInkDoc): void {
    if (this.disposed || this.readOnly) return;
    const prev = this.nodes[nodeId];
    if (!prev) return;

    const codecCheck = validateDraftWithApprovedCodec(
      'codec.scratchpad_local.v1',
      { strokes: doc.strokes },
      SCRATCHPAD_CODEC_BUDGET
    );
    if (!codecCheck.ok) {
      this.nodes = {
        ...this.nodes,
        [nodeId]: {
          ...prev,
          localSaveError: '演算纸笔迹超出单题容量上限，请适当擦除后继续。',
        },
      };
      this.emit();
      return;
    }

    const online = this.isOnline();
    const nextSig = strokesSignature(doc.strokes);
    const isDirty = nextSig !== prev.syncedSig;

    this.nodes = {
      ...this.nodes,
      [nodeId]: {
        ...prev,
        strokes: doc.strokes,
        localSavePending: true,
        localSaveError: null,
        syncPending: online && isDirty,
        syncOffline: !online && isDirty,
      },
    };
    this.emit();

    void this.persistLocal(nodeId, doc.strokes, isDirty);
  }

  private async persistLocal(
    nodeId: NodeId,
    strokes: readonly InkKitStroke[],
    dirty: boolean
  ): Promise<void> {
    const cur = this.nodes[nodeId];
    if (!cur || this.disposed) return;

    const env: StoredLocalScratchpadEnvelope = {
      kind: 'question_scratchpad_local_v1',
      nodeId,
      strokes,
      confirmedVersion: cur.confirmedVersion,
      dirty,
      updatedAtMs: Date.now(),
    };

    try {
      await this.offlineStore.saveDraft({
        scopeKey: this.localScopeKey(nodeId),
        draft: env,
        meta: {
          runId: this.runId,
          learnerOpaqueId: this.principalId as unknown as ActorOpaqueId,
          originErasureSeq: 0,
        },
      });
      if (this.disposed) return;
      const latest = this.nodes[nodeId];
      if (!latest) return;
      const latestDirty = strokesSignature(latest.strokes) !== latest.syncedSig;
      const online = this.isOnline();
      this.nodes = {
        ...this.nodes,
        [nodeId]: {
          ...latest,
          localSaved: true,
          localSavePending: false,
          localSaveError: null,
          syncOffline: !online && latestDirty,
        },
      };
      this.emit();

      if (latestDirty && online) {
        this.scheduleServerSync(nodeId, this.syncDebounceMs);
      }
    } catch {
      if (this.disposed) return;
      const latest = this.nodes[nodeId];
      if (!latest) return;
      this.nodes = {
        ...this.nodes,
        [nodeId]: {
          ...latest,
          localSavePending: false,
          localSaveError: '本机存储受限（仅保留在当前内存）',
          syncPending: false,
        },
      };
      this.emit();
    }
  }

  private scheduleServerSync(nodeId: NodeId, delayMs: number): void {
    if (this.disposed || this.readOnly) return;
    const prev = this.syncTimers.get(nodeId);
    if (prev !== undefined) clearTimeout(prev);
    if (delayMs <= 0) {
      this.syncTimers.delete(nodeId);
      void this.flushNodeToServer(nodeId);
      return;
    }
    const timer = setTimeout(() => {
      this.syncTimers.delete(nodeId);
      void this.flushNodeToServer(nodeId);
    }, delayMs);
    this.syncTimers.set(nodeId, timer);
  }

  async flushNodeToServer(nodeId: NodeId): Promise<boolean> {
    if (this.disposed || this.readOnly) return false;
    const existingFlight = this.syncInFlight.get(nodeId);
    if (existingFlight) return existingFlight;

    const run = (async (): Promise<boolean> => {
      while (!this.disposed) {
        const entry = this.nodes[nodeId];
        if (!entry) return true;
        const attemptedStrokes = entry.strokes;
        const attemptedSig = strokesSignature(attemptedStrokes);
        if (attemptedSig === entry.syncedSig) {
          if (entry.syncPending || entry.syncOffline) {
            this.nodes = {
              ...this.nodes,
              [nodeId]: { ...entry, syncPending: false, syncOffline: false },
            };
            this.emit();
          }
          return true;
        }
        if (!this.isOnline()) {
          this.nodes = {
            ...this.nodes,
            [nodeId]: { ...entry, syncPending: false, syncOffline: true },
          };
          this.emit();
          return false;
        }

        const res = await this.client.saveNodeScratchpad(
          {
            runId: this.runId,
            nodeId,
            mutationId: makeScratchMutationId(nodeId),
            strokes: attemptedStrokes,
          },
          this.abortController.signal
        );
        if (this.disposed) return false;
        const latest = this.nodes[nodeId];
        if (!latest) return false;

        if (!res.ok) {
          const offline = !this.isOnline() || res.error.retryable;
          this.nodes = {
            ...this.nodes,
            [nodeId]: {
              ...latest,
              syncPending: false,
              syncOffline: offline,
            },
          };
          this.emit();
          return false;
        }

        const nextVer = res.value.version;
        const latestSig = strokesSignature(latest.strokes);
        const clean = latestSig === attemptedSig;
        this.nodes = {
          ...this.nodes,
          [nodeId]: {
            ...latest,
            confirmedVersion: nextVer,
            syncedSig: attemptedSig,
            syncPending: !clean,
            syncOffline: false,
          },
        };
        this.emit();
        await this.persistLocal(nodeId, latest.strokes, !clean);
        if (clean) return true;
      }
      return false;
    })();

    this.syncInFlight.set(nodeId, run);
    try {
      return await run;
    } finally {
      this.syncInFlight.delete(nodeId);
    }
  }

  async flushAllDirtyToServer(): Promise<void> {
    if (this.disposed || this.readOnly || !this.isOnline()) return;
    await Promise.all(this.nodeIds.map((nid) => this.flushNodeToServer(nid)));
  }

  async flushAndSealNodeForSubmission(nodeId: NodeId): Promise<void> {
    if (this.disposed || this.readOnly) return;
    const prevTimer = this.syncTimers.get(nodeId);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
      this.syncTimers.delete(nodeId);
    }

    const entry = this.nodes[nodeId];
    if (!entry) return;
    const visibleStrokes = entry.strokes.filter((s) => !s.deleted && s.points.length > 0);
    const hasUnsynced = strokesSignature(entry.strokes) !== entry.syncedSig;

    let unverified = false;
    if (visibleStrokes.length > 0 && hasUnsynced) {
      const ok = await this.flushNodeToServer(nodeId);
      if (!ok) {
        unverified = true;
      }
    }

    const latestAfterFlush = this.nodes[nodeId];
    if (!latestAfterFlush) return;

    if (this.isOnline()) {
      await this.client
        .sealRunScratchpads(
          {
            runId: this.runId,
            nodeIds: [nodeId],
            ...(unverified ? { unverifiedNodeIds: [nodeId] } : {}),
            preserveExisting: false,
          },
          this.abortController.signal
        )
        .catch(() => {});
    }

    const boundVer =
      !unverified && visibleStrokes.length > 0 && latestAfterFlush.confirmedVersion > 0
        ? latestAfterFlush.confirmedVersion
        : null;
    const nextSeal: ScratchpadSealView = unverified
      ? { status: 'unverified', boundVersion: null, sealedStrokes: [], sealedAtMs: Date.now() }
      : boundVer !== null
        ? {
            status: 'sealed',
            boundVersion: boundVer,
            sealedStrokes: latestAfterFlush.strokes,
            sealedAtMs: Date.now(),
          }
        : { status: 'none', boundVersion: null, sealedStrokes: [], sealedAtMs: Date.now() };

    this.nodes = {
      ...this.nodes,
      [nodeId]: {
        ...latestAfterFlush,
        seal: nextSeal,
      },
    };
    this.emit();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortController.abort();
    for (const t of this.syncTimers.values()) clearTimeout(t);
    this.syncTimers.clear();
    this.listeners.clear();
  }
}

export function useRunScratchpadSnapshot(manager: HostScratchpadManager): RunScratchpadSnapshot {
  return useSyncExternalStore(manager.subscribe, manager.getSnapshot, manager.getSnapshot);
}

export function formatScratchpadReceipt(state: NodeScratchpadState | undefined): {
  readonly text: string;
  readonly tone: string;
} {
  if (!state) {
    return {
      text: '独立草稿 · 不计入正式答案',
      tone: 'border-[var(--border-hairline)] bg-card text-muted-foreground',
    };
  }
  if (state.localSaveError) {
    return {
      text: state.localSaveError,
      tone: 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]',
    };
  }
  if (state.localSavePending) {
    return {
      text: '正在保存至本机…',
      tone: 'border-[var(--border-hairline)] bg-card text-muted-foreground',
    };
  }
  const hasVisible = state.strokes.some((s) => !s.deleted && s.points.length > 0);
  const currentSig = strokesSignature(state.strokes);
  if (state.confirmedVersion > 0 && currentSig === state.syncedSig && hasVisible) {
    return {
      text: `本机已存 · 云端已确认 v${state.confirmedVersion}`,
      tone: 'border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success-fg)]',
    };
  }
  if (state.localSaved && hasVisible) {
    return {
      text: state.syncOffline ? '本机已存 · 离线待确认' : '本机已存 · 待云端确认',
      tone: 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]',
    };
  }
  return {
    text: '独立草稿 · 不计入正式答案',
    tone: 'border-[var(--border-hairline)] bg-card text-muted-foreground',
  };
}

export interface KernelScratchpadPanelProps {
  readonly nodeId: NodeId;
  readonly state: NodeScratchpadState | undefined;
  readonly inputEnabled: boolean;
  readonly onDocChange: (doc: KernelInkDoc) => void;
}

export function KernelScratchpadPanel({
  nodeId,
  state,
  inputEnabled,
  onDocChange,
}: KernelScratchpadPanelProps) {
  const receipt = formatScratchpadReceipt(state);
  const initialDoc: KernelInkDoc | undefined = state
    ? {
        engine: 'ink-kit',
        logicalWidth: 1000,
        strokes: state.strokes,
      }
    : undefined;

  return (
    <div data-testid={`scratchpad-panel-${nodeId}`} className="mt-2">
      <KernelInkPad
        inputEnabled={inputEnabled}
        initial={initialDoc}
        label={`第 ${nodeId} 题演算纸`}
        headingText="本题独立演算纸"
        logicalHeight={320}
        statusBadge={
          <span
            data-testid={`scratchpad-receipt-${nodeId}`}
            className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium tabular-nums ${receipt.tone}`}
          >
            {receipt.text}
          </span>
        }
        onDocChange={onDocChange}
      />
    </div>
  );
}

export interface KernelSealedScratchpadCardProps {
  readonly seal: ScratchpadSealView | null | undefined;
  readonly testId: string;
  readonly showNoneBadge?: boolean | undefined;
}

export function KernelSealedScratchpadCard({
  seal,
  testId,
  showNoneBadge = false,
}: KernelSealedScratchpadCardProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sealedStrokes = seal?.status === 'sealed' ? parseScratchpadStrokes(seal.sealedStrokes) : [];
  const visibleStrokes = sealedStrokes.filter((s) => !s.deleted && s.points.length > 0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || seal?.status !== 'sealed') return;
    drawInkStrokesOnCanvas(canvas, visibleStrokes, null, 320);
  }, [seal?.status, visibleStrokes]);

  if (!seal) return null;

  if (seal.status === 'none') {
    if (!showNoneBadge) return null;
    return (
      <div
        data-testid={testId}
        className="rounded-lg border border-dashed border-[var(--border-hairline)] bg-card px-3 py-2 text-xs text-muted-foreground"
      >
        随交演算纸：提交时未使用演算纸
      </div>
    );
  }

  if (seal.status === 'missing') {
    return (
      <div
        data-testid={testId}
        className="flex items-center gap-2 rounded-lg border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-3 py-2 text-xs text-[var(--status-danger-fg)]"
      >
        <FileWarning aria-hidden className="size-4 shrink-0" />
        <span>
          本题提交时曾绑定演算纸（v{seal.boundVersion ?? '?'}），但历史演算原稿缺失。
        </span>
      </div>
    );
  }

  if (seal.status === 'unverified') {
    return (
      <div
        data-testid={testId}
        className="flex items-center gap-2 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2 text-xs text-[var(--status-warning-fg)]"
      >
        <FileWarning aria-hidden className="size-4 shrink-0" />
        <span>
          本题提交时存在未完成云端确认的本机演算草稿（状态：未核验）。
        </span>
      </div>
    );
  }

  return (
    <div
      data-testid={testId}
      className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/55 p-3"
    >
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
          <FileCheck2 aria-hidden className="size-3.5 text-primary" />
          随交演算纸快照（已封存 v{seal.boundVersion} · {visibleStrokes.length} 笔）
        </span>
        <span className="text-[11px] text-muted-foreground">只读回看 · 不受后续草稿影响</span>
      </div>
      <div
        className="overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)]"
        style={{
          backgroundImage: 'radial-gradient(rgba(28, 27, 26, 0.085) 1px, transparent 1px)',
          backgroundSize: '18px 18px',
        }}
      >
        <canvas
          ref={canvasRef}
          width={1000}
          height={320}
          data-stroke-count={visibleStrokes.length}
          className="block h-44 w-full"
        />
      </div>
    </div>
  );
}
