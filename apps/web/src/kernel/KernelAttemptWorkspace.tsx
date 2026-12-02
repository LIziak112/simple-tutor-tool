import type {
  ArtifactRef,
  ItemId,
  ItemVersion,
  NamespaceId,
  NodeId,
  OperationId,
  PrincipalId,
  ProjectedView,
  RunId,
  SlotDeliveryEntry,
  SlotId,
} from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import {
  parseQuestionSlotMeta,
  ToolActivationController,
  type ToolPlacementConfig,
  type ToolPlacementOverride,
} from '@ownclass/web-sdk';
import type { BlockHostSurface } from '@ownclass/workspace-shell';
import {
  deriveAnswerDraftSaveIndicator,
  type LeaseEpoch,
  LeaseEpochSchema,
  nextLeaseEpoch,
  resolveFrozenSlotItemKey,
  shouldProtectBeforeUnload,
} from '@ownclass/workspace-shell/core';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { FocusCabinHeader } from '@/components/patterns/FocusCabinHeader';
import {
  type QuestionPillItem,
  type QuestionPillStatus,
  QuestionPillStrip,
} from '@/components/patterns/QuestionPillStrip';
import { SelectionTutorPopover } from '@/components/patterns/SelectionTutorPopover';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { BlockHost } from './BlockHost.js';
import {
  HostAnswerDraftPort,
  type HostAnswerDraftSnapshot,
  makeInkDraftUiKey,
  toInkDraftSlotId,
} from './host-answer-draft-port.js';
import {
  type FrozenSubmissionPersistenceContext,
  HostFrozenSubmissionQueue,
  HostProjectionGate,
  makeHostProjectionContext,
} from './host-projection-gate.js';
import {
  type AnswerDraftOfflineStoragePort,
  getSharedOfflineDraftStore,
} from './indexeddb-offline-adapter.js';
import {
  KernelQuestionInkOverlay,
  NodeAnnotationController,
} from './KernelAnnotationPanel.js';
import {
  decodeKernelInkDraftString,
  encodeKernelInkDraftString,
  type KernelInkDoc,
  serializeKernelInkDoc,
} from './KernelInkPad.js';
import { KernelInkViewer } from './KernelInkViewer.js';
import {
  KernelMaterialInkOverlay,
  KernelMaterialInkToolbar,
  MaterialInkController,
} from './KernelMaterialInkPanel.js';
import {
  HostScratchpadManager,
  KernelSealedScratchpadCard,
  useRunScratchpadSnapshot,
} from './KernelScratchpadPanel.js';
import {
  createReactBlockRegistry,
  createReactToolMountRegistry,
  type KernelToolExtra,
} from './react-registries.js';
import { createReactSlotInputRegistry } from './slot-input-renderers.js';
import { ToolMountHost, ToolSurfaceHost } from './ToolMountHost.js';

export interface KernelAttemptWorkspaceProps {
  readonly runId: RunId;
  readonly namespaceId?: NamespaceId | undefined;
  readonly principalId?: PrincipalId | undefined;
  readonly authContextEpoch?: number | undefined;
  readonly spec: PublicRunSpec;
  readonly publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>;
  readonly client: OwnClassKernelClient;
  readonly offlineDraftStore?: AnswerDraftOfflineStoragePort | undefined;
  readonly isOnline?: (() => boolean) | undefined;
  readonly draftSyncDebounceMs?: number | undefined;
  readonly toolPlacement?: ToolPlacementConfig | undefined;
  readonly readOnly?: boolean | undefined;
  readonly initialView?: ProjectedView | undefined;
  readonly onCommandComplete?: (() => void) | undefined;
  readonly headerTitle?: string | undefined;
  readonly headerSubtitle?: ReactNode | undefined;
  readonly backHref?: string | undefined;
  readonly backLabel?: string | undefined;
}

type ToolPresetMode = 'block-header' | 'page-header' | 'hidden';

const SHARED_BLOCK_REGISTRY = createReactBlockRegistry();
const SHARED_TOOL_REGISTRY = createReactToolMountRegistry();
const SHARED_SLOT_INPUT_REGISTRY = createReactSlotInputRegistry();

function ConnectedQuestionInkOverlay({
  nodeId,
  controller,
  toolController,
  canWrite,
  surface,
}: {
  readonly nodeId: string;
  readonly controller: NodeAnnotationController;
  readonly toolController: ToolActivationController<ReactNode, KernelToolExtra>;
  readonly canWrite: boolean;
  readonly surface: BlockHostSurface;
}) {
  const subscribe = useCallback(
    (onStoreChange: () => void) => toolController.subscribeScope(nodeId, onStoreChange),
    [nodeId, toolController]
  );
  const getSnapshot = useCallback(
    () => toolController.isActive(nodeId, 'ownclass.annotation'),
    [nodeId, toolController]
  );
  const isAnnotationToolActive = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return (
    <KernelQuestionInkOverlay
      nodeId={nodeId}
      controller={controller}
      captureActive={canWrite && isAnnotationToolActive}
      surface={surface}
    />
  );
}

function ConnectedSealedScratchpadSlot({
  nodeId,
  manager,
}: {
  readonly nodeId: NodeId;
  readonly manager: HostScratchpadManager;
}) {
  const snap = useRunScratchpadSnapshot(manager);
  const seal = snap.nodes[nodeId]?.seal;
  if (!seal || seal.status === 'none') return null;
  return (
    <KernelSealedScratchpadCard
      seal={seal}
      testId={`sealed-scratchpad-${nodeId}`}
    />
  );
}

const KERNEL_QUESTION_TYPE_LABELS: Readonly<Record<string, string>> = {
  choice: '单选',
  'single-choice': '单选',
  multi: '多选',
  'multi-choice': '多选',
  'multiple-choice': '多选',
  judge: '判断',
  'true-false': '判断',
  fill: '填空',
  solve: '手写解答',
  apply: '应用题',
  'find-error': '找错题',
  findError: '找错题',
  response: '简答',
  matching: '连线配对',
  ordering: '排序',
};

const OPTION_CARD_TYPES = new Set([
  'choice',
  'single-choice',
  'multi',
  'multi-choice',
  'multiple-choice',
]);

const FEEDBACK_ASSET_LABELS: Readonly<Record<string, string>> = {
  answer: '参考答案',
  answers: '参考答案',
  correctAnswer: '参考答案',
  referenceAnswer: '参考答案',
  solution: '参考解析',
  explanation: '思路解析',
  hint: '思路提示',
  teacherComment: '老师评语',
};

function makeStableOpId(prefix: string): OperationId {
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}` as OperationId;
}

function formatOutcomeBadge(outcome: unknown): { readonly label: string; readonly tone: string } | null {
  if (outcome === 'correct') {
    return {
      label: '回答正确',
      tone: 'border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success-fg)]',
    };
  }
  if (outcome === 'incorrect') {
    return {
      label: '需要订正',
      tone: 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]',
    };
  }
  if (outcome === 'pending' || outcome === 'pending_review') {
    return {
      label: '待老师批改',
      tone: 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]',
    };
  }
  if (typeof outcome === 'string' && outcome.length > 0) {
    return {
      label: outcome,
      tone: 'border-[var(--status-info-border)] bg-[var(--status-info-bg)] text-[var(--status-info-fg)]',
    };
  }
  return null;
}

function inferInitialToolMode(base: ToolPlacementConfig | undefined): ToolPresetMode {
  if (!base) return 'block-header';
  const vals = Object.values(base);
  if (vals.length > 0 && vals.every((v) => v.enabled === false)) return 'hidden';
  if (vals.some((v) => v.enabled !== false && v.mount === 'page-header')) return 'page-header';
  return 'block-header';
}

function buildToolPlacement(
  base: ToolPlacementConfig | undefined,
  mode: ToolPresetMode,
  registeredIds: readonly string[]
): ToolPlacementConfig {
  const out: Record<string, ToolPlacementOverride> = {};
  const allIds = new Set([...registeredIds, ...Object.keys(base ?? {})]);
  for (const id of allIds) {
    const prev = base?.[id];
    if (mode === 'hidden') {
      out[id] = { ...(prev ?? {}), enabled: false };
    } else {
      out[id] = {
        ...(prev ?? {}),
        enabled: prev?.enabled ?? true,
        mount: mode,
      };
    }
  }
  return out;
}

function isStructuredContractJsonString(str: string): boolean {
  const trimmed = str.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const kind = Reflect.get(parsed, 'kind');
    return kind === 'matching' || kind === 'ordering';
  } catch {
    return false;
  }
}

function unwrapLegacyAnswerValue(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'boolean') return String(raw);
  if (typeof raw === 'number') return String(raw);
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (obj['kind'] === 'matching' || obj['kind'] === 'ordering') {
      return JSON.stringify(obj);
    }
    if (typeof obj['finalAnswer'] === 'string') return obj['finalAnswer'];
    if (typeof obj['content'] === 'string') return obj['content'];
    if (typeof obj['text'] === 'string') return obj['text'];
    if (typeof obj['value'] === 'string' || typeof obj['value'] === 'boolean' || typeof obj['value'] === 'number') {
      return String(obj['value']);
    }
    const arr = Array.isArray(obj['values']) ? obj['values'] : Array.isArray(obj['blanks']) ? obj['blanks'] : null;
    if (arr) return arr.map((item) => String(item ?? '')).join('，');
    return JSON.stringify(raw);
  }
  const str = String(raw);
  if (isStructuredContractJsonString(str)) {
    return str;
  }
  const trimmed = str.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return unwrapLegacyAnswerValue(parsed);
      }
    } catch {
      return str;
    }
  }
  return str;
}

function formatDraftPreviewText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '（空白）';
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const kind = Reflect.get(parsed, 'kind');
        const pairs = Reflect.get(parsed, 'pairs');
        if (kind === 'matching' && typeof pairs === 'object' && pairs !== null) {
          const entries = Object.entries(pairs as Record<string, unknown>)
            .filter(([, v]) => typeof v === 'string' && v.length > 0)
            .map(([k, v]) => `${k} → ${String(v)}`);
          return entries.length > 0 ? entries.join('，') : '（未配对）';
        }
        const seq = Reflect.get(parsed, 'sequence');
        if (kind === 'ordering' && Array.isArray(seq)) {
          return seq.length > 0 ? seq.map((v) => String(v)).join(' → ') : '（未排序）';
        }
      }
    } catch {
      return raw;
    }
  }
  return raw;
}

function formatInkDraftPreviewSummary(raw: string): string {
  const doc = decodeKernelInkDraftString(raw);
  if (!doc) return '（空白画布）';
  const visibleCount = doc.strokes.filter((s) => !s.deleted && s.points.length > 0).length;
  return visibleCount > 0 ? `共 ${visibleCount} 笔手写演算` : '（已清空画布）';
}

function formatFeedbackAssetMarkdown(raw: unknown): string {
  const unwrapped = typeof raw === 'boolean' ? String(raw) : unwrapLegacyAnswerValue(raw);
  const norm = unwrapped.trim().toLowerCase();
  if (norm === 'true') return '正确';
  if (norm === 'false') return '错误';
  return formatDraftPreviewText(unwrapped);
}

function extractScalarDraftsFromView(view: ProjectedView): Record<string, string> {
  const seeded: Record<string, string> = {};
  if (!view.nodes) return seeded;
  for (const [nodeId, nodeView] of Object.entries(view.nodes)) {
    const deliveries = nodeView.attempts?.at(-1)?.deliveries ?? [];
    for (let i = deliveries.length - 1; i >= 0; i--) {
      const d = deliveries[i];
      if (!d) continue;
      for (const entry of d.entries) {
        const key = `${nodeId}:${entry.slotId}`;
        if (key in seeded) continue;
        const payload =
          entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
        if (payload?.kind === 'scalar' && payload.value !== undefined && payload.value !== null) {
          seeded[key] = unwrapLegacyAnswerValue(payload.value);
        }
      }
    }
  }
  return seeded;
}

function extractInkArtifactRefsFromView(view: ProjectedView): Record<string, ArtifactRef> {
  const refs: Record<string, ArtifactRef> = {};
  if (!view.nodes) return refs;
  for (const [nodeId, nodeView] of Object.entries(view.nodes)) {
    const deliveries = nodeView.attempts?.at(-1)?.deliveries ?? [];
    for (let i = deliveries.length - 1; i >= 0; i--) {
      const d = deliveries[i];
      if (!d) continue;
      for (const entry of d.entries) {
        const key = `${nodeId}:${entry.slotId}`;
        if (key in refs) continue;
        const payload =
          entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
        if (payload?.kind === 'artifact_ref' && payload.ref.driverId === 'ownclass.ink') {
          refs[key] = payload.ref;
        }
      }
    }
  }
  return refs;
}

function buildFrozenSpecSignature(spec: PublicRunSpec): string {
  return `${spec.specId}@${spec.version}:${spec.nodes
    .map(
      (n) =>
        `${n.nodeId}[${n.slots.map((s) => `${s.slotId}=${resolveFrozenSlotItemKey(spec, s)}`).join(',')}]`
    )
    .join(';')}`;
}

export function KernelAttemptWorkspace({
  runId,
  namespaceId,
  principalId,
  authContextEpoch,
  spec,
  publicItems,
  client,
  offlineDraftStore,
  isOnline,
  draftSyncDebounceMs,
  toolPlacement,
  readOnly = false,
  initialView,
  onCommandComplete,
  headerTitle,
  headerSubtitle,
  backHref = '/s/home',
  backLabel = '返回首页',
}: KernelAttemptWorkspaceProps) {
  const [view, setView] = useState<ProjectedView | null>(() =>
    initialView?.runId === runId ? initialView : null
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const inFlightLocksRef = useRef<Set<string>>(new Set());
  const pendingOpIds = useRef<Map<string, OperationId>>(new Map());
  const projectionGateRef = useRef<HostProjectionGate>(new HostProjectionGate());
  const frozenQueueRef = useRef<HostFrozenSubmissionQueue>(new HostFrozenSubmissionQueue());
  const frozenHydrationPromiseRef = useRef<Promise<void>>(Promise.resolve());
  const leaseEpochRef = useRef<LeaseEpoch>(LeaseEpochSchema.parse(0));
  const draftPortRef = useRef<HostAnswerDraftPort | null>(null);

  const resolvedNamespace = (namespaceId ?? ('default' as NamespaceId)) as NamespaceId;
  const resolvedPrincipal = (principalId ?? ('current_actor' as PrincipalId)) as PrincipalId;
  const frozenSpecSignature = useMemo(() => buildFrozenSpecSignature(spec), [spec]);
  const contextIdentity = `${resolvedNamespace}|${resolvedPrincipal}|${authContextEpoch ?? 1}|${runId}|${frozenSpecSignature}`;

  const [draftSnapshot, setDraftSnapshot] = useState<HostAnswerDraftSnapshot>(() => ({
    hydration: readOnly ? 'ready' : 'loading',
    entries: {},
    storageAlert: null,
  }));

  const deliveryFallbacks = useMemo(
    () => (view ? extractScalarDraftsFromView(view) : {}),
    [view]
  );
  const submittedInkRefs = useMemo(
    () => (view ? extractInkArtifactRefsFromView(view) : {}),
    [view]
  );

  const acceptServerProjection = (nextView: ProjectedView): boolean => {
    const decision = projectionGateRef.current.acceptServerProjection({
      contextKey: makeHostProjectionContext({
        runId: nextView.runId,
        ...(namespaceId !== undefined ? { namespaceId } : {}),
        ...(principalId !== undefined ? { principalId } : {}),
      }),
      view: nextView,
      ...(authContextEpoch !== undefined ? { fallbackAuthEpoch: authContextEpoch } : {}),
    });
    if (!decision.accepted) return false;
    setView(nextView);
    draftPortRef.current?.applyServerDeliveryFallbacks(extractScalarDraftsFromView(nextView));
    return true;
  };
  const activeRunIdRef = useRef<RunId>(runId);
  const prevContextIdentityRef = useRef<string | null>(null);

  const [inkDrafts, setInkDrafts] = useState<Record<string, KernelInkDoc>>({});
  const [activeNodeId, setActiveNodeId] = useState<NodeId | undefined>(
    () => spec.nodes[0]?.nodeId
  );
  const mainColumnRef = useRef<HTMLElement>(null);
  const [quotedExcerpt, setQuotedExcerpt] = useState<{
    readonly nodeId: NodeId;
    readonly text: string;
  } | null>(null);
  const [companionDrafts, setCompanionDrafts] = useState<
    Record<string, { readonly text: string; readonly seq: number }>
  >({});
  const companionSeqRef = useRef(0);
  const [toolMode, setToolMode] = useState<ToolPresetMode>(() =>
    inferInitialToolMode(toolPlacement)
  );

  const toolController = useMemo(() => new ToolActivationController(SHARED_TOOL_REGISTRY), []);
  const registeredToolIds = useMemo(
    () => SHARED_TOOL_REGISTRY.listAll().map((t) => t.toolId),
    []
  );
  const effectivePlacement = useMemo(
    () => buildToolPlacement(toolPlacement, toolMode, registeredToolIds),
    [registeredToolIds, toolMode, toolPlacement]
  );

  const resolvedOfflineStore = useMemo(
    () => offlineDraftStore ?? getSharedOfflineDraftStore(),
    [offlineDraftStore]
  );

  const frozenPersistenceCtx = useMemo<FrozenSubmissionPersistenceContext>(
    () => ({
      store: resolvedOfflineStore,
      namespaceId: resolvedNamespace,
      principalId: resolvedPrincipal,
      runId,
    }),
    [resolvedNamespace, resolvedOfflineStore, resolvedPrincipal, runId]
  );

  // Shared Reading Material Local-Only Freehand Ink controllers (PR #216)
  const uniqueMaterialKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const node of spec.nodes) {
      for (const mref of node.materialRefs) {
        keys.add(`${mref.itemId}@${mref.version}`);
      }
    }
    return Array.from(keys);
  }, [spec.nodes]);
  const uniqueMaterialSig = uniqueMaterialKeys.join('|');
  const [activeMaterialCaptureKey, setActiveMaterialCaptureKey] = useState<string | null>(null);

  const materialInkControllers = useMemo(() => {
    const map = new Map<string, MaterialInkController>();
    for (const matKey of uniqueMaterialKeys) {
      map.set(
        matKey,
        new MaterialInkController({
          namespaceId: resolvedNamespace,
          principalId: resolvedPrincipal,
          runId,
          frozenMaterialKey: matKey,
          offlineStore: resolvedOfflineStore,
          readOnly,
        })
      );
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contextIdentity, uniqueMaterialSig, resolvedOfflineStore, readOnly]);

  useEffect(() => {
    setActiveMaterialCaptureKey(null);
    for (const ctrl of materialInkControllers.values()) {
      void ctrl.hydrate();
    }
    return () => {
      for (const ctrl of materialInkControllers.values()) {
        ctrl.dispose();
      }
    };
  }, [materialInkControllers]);

  // Per-node Question Freehand Ink + Text Note controllers (PR #211)
  const annotationControllers = useMemo(() => {
    const map = new Map<string, NodeAnnotationController>();
    for (const node of spec.nodes) {
      map.set(
        node.nodeId,
        new NodeAnnotationController({
          namespaceId: resolvedNamespace,
          principalId: resolvedPrincipal,
          runId,
          nodeId: node.nodeId,
          client,
          offlineStore: resolvedOfflineStore,
          ...(isOnline !== undefined ? { isOnline } : {}),
        })
      );
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contextIdentity, client, resolvedOfflineStore]);

  useEffect(() => {
    for (const ctrl of annotationControllers.values()) {
      void ctrl.hydrate();
    }
    return () => {
      for (const ctrl of annotationControllers.values()) {
        ctrl.dispose();
      }
    };
  }, [annotationControllers]);

  // Per-run Question Scratchpad & Submission Seal Manager (PR #215)
  const scratchpadManager = useMemo(
    () =>
      new HostScratchpadManager({
        namespaceId: resolvedNamespace,
        principalId: resolvedPrincipal,
        runId,
        nodeIds: spec.nodes.map((n) => n.nodeId),
        client,
        offlineStore: resolvedOfflineStore,
        ...(isOnline !== undefined ? { isOnline } : {}),
        ...(draftSyncDebounceMs !== undefined ? { syncDebounceMs: draftSyncDebounceMs } : {}),
        readOnly,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [contextIdentity, client, readOnly, resolvedOfflineStore]
  );

  useEffect(() => {
    void scratchpadManager.hydrate();
    const onOnline = () => {
      void scratchpadManager.flushAllDirtyToServer();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onOnline);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onOnline);
      }
      scratchpadManager.dispose();
    };
  }, [scratchpadManager]);

  useEffect(() => {
    if (prevContextIdentityRef.current === contextIdentity) return;
    prevContextIdentityRef.current = contextIdentity;
    activeRunIdRef.current = runId;

    setErrorMsg(null);
    setPendingKeys(new Set());
    inFlightLocksRef.current.clear();
    pendingOpIds.current.clear();
    frozenQueueRef.current.clearAll();
    projectionGateRef.current.resetAll();
    setInkDrafts({});
    setCompanionDrafts({});
    setQuotedExcerpt(null);
    setActiveNodeId(spec.nodes[0]?.nodeId);
    toolController.resetAll();

    if (initialView?.runId === runId) {
      acceptServerProjection(initialView);
    } else {
      setView(null);
    }
  }, [contextIdentity, initialView, runId, spec.nodes, toolController]);

  useEffect(() => {
    draftPortRef.current?.dispose();
    draftPortRef.current = null;
    const nextEpoch = nextLeaseEpoch(leaseEpochRef.current);
    leaseEpochRef.current = nextEpoch;

    if (readOnly) {
      frozenHydrationPromiseRef.current = Promise.resolve();
      setDraftSnapshot({
        hydration: 'ready',
        entries: {},
        storageAlert: null,
      });
      return;
    }

    const seededFallbacks =
      initialView?.runId === runId ? extractScalarDraftsFromView(initialView) : {};
    const port = new HostAnswerDraftPort({
      namespaceId: resolvedNamespace,
      principalId: resolvedPrincipal,
      runId,
      leaseEpoch: nextEpoch,
      spec,
      client,
      offlineStore: resolvedOfflineStore,
      onStateChange: (snap) => setDraftSnapshot(snap),
      ...(isOnline !== undefined ? { isOnline } : {}),
      ...(draftSyncDebounceMs !== undefined ? { syncDebounceMs: draftSyncDebounceMs } : {}),
    });
    draftPortRef.current = port;
    setDraftSnapshot(port.getSnapshot());

    frozenHydrationPromiseRef.current = frozenQueueRef.current.hydrateFromStore({
      store: resolvedOfflineStore,
      namespaceId: resolvedNamespace,
      principalId: resolvedPrincipal,
      runId,
    });
    void port.hydrate(seededFallbacks);

    const onWindowOnline = () => {
      void port.flushAllDirtyToServer();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onWindowOnline);
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onWindowOnline);
      }
      port.dispose();
      if (draftPortRef.current === port) {
        draftPortRef.current = null;
      }
    };
  }, [
    client,
    contextIdentity,
    draftSyncDebounceMs,
    initialView,
    isOnline,
    readOnly,
    resolvedNamespace,
    resolvedOfflineStore,
    resolvedPrincipal,
    runId,
    spec,
  ]);

  const protectUnload = !readOnly && shouldProtectBeforeUnload(draftSnapshot.entries);

  useEffect(() => {
    if (!protectUnload || typeof window === 'undefined') return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [protectUnload]);

  useEffect(() => {
    if (initialView?.runId === runId) return;
    const ac = new AbortController();
    void (async () => {
      try {
        const res = await client.getView(runId, ac.signal);
        if (ac.signal.aborted || activeRunIdRef.current !== runId) return;
        if (res.ok) {
          acceptServerProjection(res.value);
        } else {
          setErrorMsg(res.error.message);
        }
      } catch (err) {
        if (ac.signal.aborted || activeRunIdRef.current !== runId) return;
        setErrorMsg(err instanceof Error ? err.message : '加载作答工作区失败。');
      }
    })();
    return () => ac.abort();
  }, [client, initialView, runId]);

  const getSlotScalarValue = (nodeId: NodeId, slotId: SlotId): string => {
    const key = `${nodeId}:${slotId}`;
    if (!readOnly && key in draftSnapshot.entries) {
      return draftSnapshot.entries[key]!.value;
    }
    return deliveryFallbacks[key] ?? '';
  };

  const getSlotInkDoc = (nodeId: NodeId, slotId: SlotId): KernelInkDoc | undefined => {
    const inkUiKey = makeInkDraftUiKey(nodeId, slotId);
    if (!readOnly && inkUiKey in draftSnapshot.entries) {
      return decodeKernelInkDraftString(draftSnapshot.entries[inkUiKey]!.value);
    }
    return inkDrafts[`${nodeId}:${slotId}`];
  };

  const handleInkChange = (nodeId: NodeId, slotId: SlotId, doc: KernelInkDoc) => {
    const localKey = `${nodeId}:${slotId}`;
    setInkDrafts((prev) => ({ ...prev, [localKey]: doc }));
    draftPortRef.current?.editInkSlot(nodeId, slotId, encodeKernelInkDraftString(doc));
  };

  const handleToolModeChange = (nextMode: ToolPresetMode) => {
    setToolMode(nextMode);
    if (nextMode === 'hidden') {
      toolController.resetAll();
      setActiveMaterialCaptureKey(null);
    }
  };

  const handleSubmitOrAmendNode = async (nodeSpec: PublicRunSpec['nodes'][number]) => {
    const nodeId = nodeSpec.nodeId;
    const lockKey = `submit:${nodeId}`;
    if (readOnly || !view || inFlightLocksRef.current.has(lockKey)) return;

    const nodeView = view.nodes?.[nodeId];
    if (!nodeView) return;

    const canSubmit = nodeView.allowedCommands.includes('submit_delivery');
    const canAmend = nodeView.allowedCommands.includes('amend_delivery');
    if (!canSubmit && !canAmend) return;

    const capturedRunId = runId;
    inFlightLocksRef.current.add(lockKey);
    setPendingKeys((prev) => new Set(prev).add(lockKey));
    setErrorMsg(null);
    try {
      await frozenHydrationPromiseRef.current;
      if (activeRunIdRef.current !== capturedRunId) return;

      const existingPlan = frozenQueueRef.current.getPlan(lockKey);
      if (existingPlan.mode === 'replay_existing_frozen') {
        await scratchpadManager.flushAndSealNodeForSubmission(nodeId);
        const replayRes = await client.executeCommand(capturedRunId, existingPlan.record.command);
        if (activeRunIdRef.current !== capturedRunId) return;
        if (replayRes.ok) {
          frozenQueueRef.current.clearCommitted(
            lockKey,
            existingPlan.record.operationId,
            frozenPersistenceCtx
          );
          pendingOpIds.current.delete(lockKey);
          acceptServerProjection(replayRes.value.view);
          onCommandComplete?.();
        } else {
          if (!replayRes.error.retryable) {
            frozenQueueRef.current.clearCommitted(
              lockKey,
              existingPlan.record.operationId,
              frozenPersistenceCtx
            );
            pendingOpIds.current.delete(lockKey);
          }
          setErrorMsg(replayRes.error.message);
        }
        return;
      }

      let primaryFrozenRef: ArtifactRef | undefined;
      const entries: SlotDeliveryEntry[] = [];
      for (const slot of nodeSpec.slots) {
        const inkDoc = getSlotInkDoc(nodeId, slot.slotId);
        const acceptsInk =
          slot.artifactDriverId === 'ownclass.ink' && slot.acceptKinds.includes('artifact_ref');

        if (acceptsInk && inkDoc) {
          const rawInkPayload = serializeKernelInkDoc(inkDoc);
          if (rawInkPayload !== null) {
            const frozen = await client.freezeArtifact({
              driverKey: 'ownclass.ink@1.0.0',
              rawContent: rawInkPayload,
            });
            if (activeRunIdRef.current !== capturedRunId) return;
            if (!frozen.ok) {
              setErrorMsg(frozen.error.message);
              return;
            }
            const ref: ArtifactRef = frozen.value;
            if (!primaryFrozenRef) primaryFrozenRef = ref;
            entries.push({ slotId: slot.slotId, payload: { kind: 'artifact_ref', ref } });
            continue;
          }
        }

        if (slot.acceptKinds.includes('scalar')) {
          const val = getSlotScalarValue(nodeId, slot.slotId);
          entries.push({ slotId: slot.slotId, payload: { kind: 'scalar', value: val } });
        }
      }

      if (entries.length === 0) {
        setErrorMsg('请先填写答案或完成手写作答后再提交。');
        return;
      }

      await scratchpadManager.flushAndSealNodeForSubmission(nodeId);
      if (activeRunIdRef.current !== capturedRunId) return;

      let opId = pendingOpIds.current.get(lockKey);
      if (!opId) {
        opId = makeStableOpId(canSubmit ? 'sub' : 'amd');
        pendingOpIds.current.set(lockKey, opId);
      }

      const lastAttempt = nodeView.attempts?.at(-1);
      const submitCmd = {
        kind: 'submit_delivery' as const,
        operationId: opId,
        runId: capturedRunId,
        nodeId,
        attemptIntent:
          !canSubmit && canAmend && lastAttempt
            ? ({ mode: 'continue', attemptId: lastAttempt.attemptId } as const)
            : ({
                mode: 'start_new',
                expectedAttemptCount: nodeView.attempts?.length ?? 0,
              } as const),
        entries,
      };
      await frozenQueueRef.current.stageFrozenSubmissionDurable({
        scopeKey: lockKey,
        operationId: opId,
        ...(primaryFrozenRef ? { frozenArtifactRef: primaryFrozenRef } : {}),
        command: submitCmd,
        nowMs: Date.now(),
        persistence: frozenPersistenceCtx,
      });
      const res = await client.executeCommand(capturedRunId, submitCmd);

      if (activeRunIdRef.current !== capturedRunId) return;
      if (res.ok) {
        frozenQueueRef.current.clearCommitted(lockKey, opId, frozenPersistenceCtx);
        pendingOpIds.current.delete(lockKey);
        acceptServerProjection(res.value.view);
        onCommandComplete?.();
      } else {
        if (!res.error.retryable) {
          frozenQueueRef.current.clearCommitted(lockKey, opId, frozenPersistenceCtx);
          pendingOpIds.current.delete(lockKey);
        }
        setErrorMsg(res.error.message);
      }
    } catch (err) {
      if (activeRunIdRef.current !== capturedRunId) return;
      setErrorMsg(err instanceof Error ? err.message : '提交请求异常。');
    } finally {
      inFlightLocksRef.current.delete(lockKey);
      if (activeRunIdRef.current === capturedRunId) {
        setPendingKeys((prev) => {
          const next = new Set(prev);
          next.delete(lockKey);
          return next;
        });
      }
    }
  };

  const handleRequestHint = async (nodeId: NodeId) => {
    const lockKey = `hint:${nodeId}`;
    if (readOnly || inFlightLocksRef.current.has(lockKey)) return;
    const capturedRunId = runId;
    inFlightLocksRef.current.add(lockKey);
    setPendingKeys((prev) => new Set(prev).add(lockKey));
    try {
      let opId = pendingOpIds.current.get(lockKey);
      if (!opId) {
        opId = makeStableOpId('hint');
        pendingOpIds.current.set(lockKey, opId);
      }
      const res = await client.executeCommand(capturedRunId, {
        kind: 'record_observation',
        operationId: opId,
        runId: capturedRunId,
        nodeId,
        observationType: 'hint',
        meta: { source: 'student_workspace' },
      });
      if (activeRunIdRef.current !== capturedRunId) return;
      if (res.ok) {
        pendingOpIds.current.delete(lockKey);
        acceptServerProjection(res.value.view);
        onCommandComplete?.();
      } else {
        setErrorMsg(res.error.message);
      }
    } catch (err) {
      if (activeRunIdRef.current !== capturedRunId) return;
      setErrorMsg(err instanceof Error ? err.message : '获取提示异常。');
    } finally {
      inFlightLocksRef.current.delete(lockKey);
      if (activeRunIdRef.current === capturedRunId) {
        setPendingKeys((prev) => {
          const next = new Set(prev);
          next.delete(lockKey);
          return next;
        });
      }
    }
  };

  if (!view) {
    return (
      <div className="mx-auto flex min-h-[55vh] max-w-3xl items-center justify-center p-8 text-sm text-muted-foreground">
        {errorMsg ? `加载失败：${errorMsg}` : '正在打开练习工作区…'}
      </div>
    );
  }

  const submittedCount = spec.nodes.reduce((acc, n) => {
    const nv = view.nodes?.[n.nodeId];
    const hasDel = (nv?.attempts?.at(-1)?.deliveries?.length ?? 0) > 0;
    return acc + (hasDel ? 1 : 0);
  }, 0);

  const focusedSpec = spec.nodes.find((n) => n.nodeId === activeNodeId) ?? spec.nodes[0];
  const focusedNodeView = focusedSpec ? view.nodes?.[focusedSpec.nodeId] : undefined;
  const focusedCanWrite = Boolean(
    focusedNodeView &&
      (focusedNodeView.allowedCommands.includes('submit_delivery') ||
        focusedNodeView.allowedCommands.includes('amend_delivery'))
  );
  const focusedInkSlotId =
    focusedSpec?.slots.find((s) => s.artifactDriverId === 'ownclass.ink')?.slotId ??
    focusedSpec?.slots[0]?.slotId;
  const focusedInkDoc =
    focusedSpec && focusedInkSlotId
      ? getSlotInkDoc(focusedSpec.nodeId, focusedInkSlotId)
      : undefined;

  const pageHeaderContext = {
    scopeKey: focusedSpec?.nodeId ?? 'page',
    ...(focusedSpec
      ? { nodeId: focusedSpec.nodeId, companionDraft: companionDrafts[focusedSpec.nodeId] }
      : {}),
    slotDriverIds: focusedSpec
      ? focusedSpec.slots
          .map((s) => s.artifactDriverId)
          .filter((d): d is string => typeof d === 'string')
      : [],
    readOnly: readOnly || !focusedCanWrite,
    role: 'student' as const,
  };
  const pageHeaderExtra: KernelToolExtra = {
    runId,
    client,
    workspaceReadOnly: readOnly,
    scratchpadManager,
    ...(focusedSpec
      ? {
          nodeId: focusedSpec.nodeId,
          annotationController: annotationControllers.get(focusedSpec.nodeId),
        }
      : {}),
    ...(focusedInkDoc ? { initialInkDoc: focusedInkDoc } : {}),
    ...(focusedSpec && focusedInkSlotId
      ? {
          onInkChange: (doc: KernelInkDoc) =>
            handleInkChange(focusedSpec.nodeId, focusedInkSlotId, doc),
        }
      : {}),
  };

  const pillItems: QuestionPillItem[] = spec.nodes.map((nodeSpec, idx) => {
    const nv = view.nodes?.[nodeSpec.nodeId];
    const outcome = nv?.feedback?.verdictFields?.outcome;
    const hasSub = (nv?.attempts?.at(-1)?.deliveries?.length ?? 0) > 0;
    const hasLocalDraft = nodeSpec.slots.some((slot) => {
      const inkDoc = getSlotInkDoc(nodeSpec.nodeId, slot.slotId);
      const hasVisibleInk = Boolean(
        inkDoc?.strokes.some((s) => !s.deleted && s.points.length > 0)
      );
      return Boolean(getSlotScalarValue(nodeSpec.nodeId, slot.slotId).trim()) || hasVisibleInk;
    });
    const isFocused = focusedSpec?.nodeId === nodeSpec.nodeId;

    let status: QuestionPillStatus = 'empty';
    let statusText = '未作答';
    if (outcome === 'correct') {
      status = 'correct';
      statusText = '回答正确';
    } else if (outcome === 'incorrect') {
      status = 'incorrect';
      statusText = '待订正';
    } else if (hasSub) {
      status = 'submitted';
      statusText = '已提交';
    } else if (hasLocalDraft) {
      status = 'partial';
      statusText = '草稿已填';
    }

    return {
      id: nodeSpec.nodeId,
      index: idx,
      href: `#node-${nodeSpec.nodeId}`,
      ariaLabel: `第 ${idx + 1} 题（${statusText}）`,
      current: isFocused,
      status,
    };
  });

  const saveIndicator = deriveAnswerDraftSaveIndicator({
    readOnly,
    hasFormalSubmitInFlight: pendingKeys.size > 0,
    hydration: draftSnapshot.hydration,
    entries: draftSnapshot.entries,
  });

  return (
    <div className="space-y-6">
      <FocusCabinHeader
        title={headerTitle ?? '专注练习'}
        subtitle={
          <>
            {headerSubtitle ? <span>{headerSubtitle} · </span> : null}
            <span>
              已提交 {submittedCount} / {spec.nodes.length} 题
            </span>
            {view.summary ? (
              <span className="font-medium text-foreground">
                · 答对 {view.summary.numerator} / {view.summary.denominator}
              </span>
            ) : null}
          </>
        }
        backHref={backHref}
        backLabel={backLabel}
        saveStatus={saveIndicator}
        centerSlot={
          <QuestionPillStrip
            items={pillItems}
            onSelect={(id) => setActiveNodeId(id as NodeId)}
          />
        }
        actionsSlot={
          <div className="flex flex-wrap items-center gap-1.5">
            <div
              role="group"
              aria-label="工具栏位置"
              className="hidden items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] p-0.5 text-[11px] sm:inline-flex"
            >
              {(
                [
                  ['block-header', '题头工具'],
                  ['page-header', '顶栏工具'],
                  ['hidden', '简洁'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={toolMode === mode}
                  onClick={() => handleToolModeChange(mode)}
                  className={`rounded-md px-2 py-1 font-medium transition-colors ${
                    toolMode === mode
                      ? 'bg-card text-foreground shadow-2xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <ToolMountHost<KernelToolExtra>
              mount="page-header"
              registry={SHARED_TOOL_REGISTRY}
              controller={toolController}
              placement={effectivePlacement}
              context={pageHeaderContext}
              extra={pageHeaderExtra}
            />
          </div>
        }
        className="-mx-3 sm:-mx-6"
      />

      <main ref={mainColumnRef} className="space-y-6">
        {quotedExcerpt ? (
          <div
            role="region"
            aria-label="题面摘录提示"
            className="mx-auto flex max-w-[880px] flex-wrap items-start justify-between gap-3 rounded-xl border border-[var(--status-info-border)] bg-[var(--status-info-bg)] px-4 py-3 text-xs leading-relaxed"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <p className="font-semibold text-[var(--status-info-fg)]">
                已摘录题面片段（可对照下方提示或手写演算）
              </p>
              <blockquote className="border-l-2 border-[var(--status-info-border)] pl-2.5 text-muted-foreground">
                {quotedExcerpt.text}
              </blockquote>
            </div>
            <button
              type="button"
              onClick={() => setQuotedExcerpt(null)}
              className="min-h-8 rounded-lg border border-[var(--border-control)] bg-card px-2.5 text-xs text-muted-foreground hover:text-foreground"
            >
              收起摘录
            </button>
          </div>
        ) : null}

        {draftSnapshot.storageAlert ? (
          <div
            role="alert"
            data-testid="draft-storage-alert"
            className="mx-auto max-w-[880px] rounded-xl border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-4 py-3 text-xs font-medium text-[var(--status-warning-fg)]"
          >
            {draftSnapshot.storageAlert}
          </div>
        ) : null}

        {errorMsg ? (
          <div
            role="alert"
            className="mx-auto max-w-[880px] rounded-xl border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-4 py-3 text-xs font-medium text-[var(--status-danger-fg)]"
          >
            {errorMsg}
          </div>
        ) : null}

        {(() => {
          type IndexedNode = {
            readonly nodeSpec: PublicRunSpec['nodes'][number];
            readonly idx: number;
          };
          type NodeSegment = {
            readonly materialKey: string;
            readonly materialRefs: PublicRunSpec['nodes'][number]['materialRefs'];
            readonly items: IndexedNode[];
          };
          const segments: NodeSegment[] = [];
          spec.nodes.forEach((nodeSpec, idx) => {
            const materialKey = nodeSpec.materialRefs
              .map((r) => `${r.itemId}@${r.version}`)
              .join('|');
            const prev = segments.at(-1);
            if (materialKey.length > 0 && prev && prev.materialKey === materialKey) {
              prev.items.push({ nodeSpec, idx });
            } else {
              segments.push({
                materialKey,
                materialRefs: nodeSpec.materialRefs,
                items: [{ nodeSpec, idx }],
              });
            }
          });

          const renderQuestionNode = ({ nodeSpec, idx }: IndexedNode, inMaterialSplit: boolean) => {
            const nodeView = view.nodes?.[nodeSpec.nodeId];
            if (!nodeView) return null;
            const primarySlot = nodeSpec.slots[0];
            if (!primarySlot) return null;
            const primaryItem = primarySlot.itemRef
              ? publicItems.get(`${primarySlot.itemRef.itemId}@${primarySlot.itemRef.version}`)
              : undefined;
            const meta = parseQuestionSlotMeta(primaryItem);
            const inkSlot =
              nodeSpec.slots.find((s) => s.artifactDriverId === 'ownclass.ink') ?? primarySlot;
            const inkUiKey = makeInkDraftUiKey(nodeSpec.nodeId, inkSlot.slotId);
            const inkConflict =
              !readOnly && inkSlot.artifactDriverId === 'ownclass.ink'
                ? draftSnapshot.entries[inkUiKey]?.conflict ?? null
                : null;
            const submittedInkRef = submittedInkRefs[`${nodeSpec.nodeId}:${inkSlot.slotId}`];
            const slotDriverIds = nodeSpec.slots
              .map((s) => s.artifactDriverId)
              .filter((d): d is string => typeof d === 'string');
            const canSubmit = !readOnly && nodeView.allowedCommands.includes('submit_delivery');
            const canAmend = !readOnly && nodeView.allowedCommands.includes('amend_delivery');
            const canWrite = canSubmit || canAmend;
            const canHint = !readOnly && nodeView.allowedCommands.includes('request_hint');
            const isFocused = focusedSpec?.nodeId === nodeSpec.nodeId;
            const outcomeBadge = formatOutcomeBadge(nodeView.feedback?.verdictFields?.outcome);
            const typeLabel =
              KERNEL_QUESTION_TYPE_LABELS[meta.questionType] ?? meta.questionType ?? '题目';
            const annController = annotationControllers.get(nodeSpec.nodeId);

            const toolCtx = {
              scopeKey: nodeSpec.nodeId,
              nodeId: nodeSpec.nodeId,
              slotDriverIds,
              readOnly: !canWrite,
              role: 'student' as const,
            };
            const toolExtra: KernelToolExtra = {
              runId,
              client,
              workspaceReadOnly: readOnly,
              nodeId: nodeSpec.nodeId,
              annotationController: annController,
              scratchpadManager,
              initialInkDoc: getSlotInkDoc(nodeSpec.nodeId, inkSlot.slotId),
              companionDraft: companionDrafts[nodeSpec.nodeId],
              onInkChange: (doc) => handleInkChange(nodeSpec.nodeId, inkSlot.slotId, doc),
            };

            const hasOptionCards =
              OPTION_CARD_TYPES.has(meta.questionType) && meta.options.length > 0;
            const stemItem =
              primaryItem &&
              hasOptionCards &&
              typeof primaryItem.publicPayload === 'object' &&
              primaryItem.publicPayload !== null &&
              !Array.isArray(primaryItem.publicPayload)
                ? {
                    ...primaryItem,
                    publicPayload: {
                      ...(primaryItem.publicPayload as Record<string, unknown>),
                      options: undefined,
                    },
                  }
                : primaryItem;

            const hostItemId = (stemItem?.itemId ?? (nodeSpec.nodeId as unknown as ItemId)) as ItemId;
            const hostItemVersion = (stemItem?.version ?? ('1.0.0' as unknown as ItemVersion)) as ItemVersion;

            const cardElement = (
              <div
                className={`min-w-0 flex-1 space-y-5 rounded-xl border bg-card p-5 text-card-foreground shadow-[var(--card-shadow)] transition-colors sm:p-6 ${
                  inMaterialSplit ? 'w-full' : 'w-full max-w-[880px]'
                } ${
                  isFocused
                    ? 'border-[var(--border-strong)]'
                    : 'border-[var(--border-hairline)]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--border-hairline)] pb-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center rounded-md bg-[var(--surface-subtle)] px-2.5 py-1 text-xs font-semibold text-foreground tabular-nums">
                      第 {idx + 1} 题 · {typeLabel}
                    </span>
                    {meta.difficulty !== undefined ? (
                      <span className="rounded-md bg-[var(--surface-subtle)]/70 px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums">
                        难度 {meta.difficulty}
                      </span>
                    ) : null}
                    {meta.knowledge.slice(0, 3).map((tag) => (
                      <span
                        key={tag}
                        className="rounded-md border border-[var(--border-hairline)] px-2 py-0.5 text-[11px] text-muted-foreground"
                      >
                        #{tag}
                      </span>
                    ))}
                    {outcomeBadge ? (
                      <span
                        className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold ${outcomeBadge.tone}`}
                      >
                        {outcomeBadge.label}
                      </span>
                    ) : null}
                  </div>

                  <ToolMountHost<KernelToolExtra>
                    mount="block-header"
                    registry={SHARED_TOOL_REGISTRY}
                    controller={toolController}
                    placement={effectivePlacement}
                    context={toolCtx}
                    extra={toolExtra}
                  />
                </div>

                <BlockHost
                  itemId={hostItemId}
                  itemVersion={hostItemVersion}
                  className="relative space-y-4 text-[15px] leading-[1.7] text-foreground"
                  {...(annController
                    ? {
                        renderOverlay: (surface: BlockHostSurface) => (
                          <ConnectedQuestionInkOverlay
                            nodeId={nodeSpec.nodeId}
                            controller={annController}
                            toolController={toolController}
                            canWrite={canWrite}
                            surface={surface}
                          />
                        ),
                      }
                    : {})}
                >
                  {stemItem
                    ? SHARED_BLOCK_REGISTRY.render({
                        item: stemItem,
                        mode: readOnly ? 'readonly' : 'interactive',
                      })
                    : null}

                  <div className="space-y-4 pt-1">
                    {inkConflict ? (
                      <div
                        role="alert"
                        data-testid={`ink-draft-conflict-${nodeSpec.nodeId}-${inkSlot.slotId}`}
                        className="space-y-2.5 rounded-xl border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3.5 text-xs leading-relaxed text-foreground"
                      >
                        <div className="font-semibold text-[var(--status-warning-fg)]">
                          检测到其他设备已更新本题手写草稿（云端版本 v{inkConflict.remoteRevision}），双方笔迹均已完整保留：
                        </div>
                        <div className="grid gap-2 sm:grid-cols-2">
                          <div className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-card p-2.5">
                            <div className="text-[11px] font-semibold text-muted-foreground">
                              本机未同步手写草稿
                            </div>
                            <div className="break-words text-xs font-medium text-foreground">
                              {formatInkDraftPreviewSummary(inkConflict.localValue)}
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                draftPortRef.current?.resolveConflictKeepLocal(
                                  nodeSpec.nodeId,
                                  toInkDraftSlotId(inkSlot.slotId)
                                )
                              }
                              className="mt-1 min-h-8 rounded-md bg-primary px-2.5 py-1 text-[11px] font-semibold text-primary-foreground hover:bg-primary/90"
                            >
                              保留本机手写并同步
                            </button>
                          </div>
                          <div className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-card p-2.5">
                            <div className="text-[11px] font-semibold text-muted-foreground">
                              云端其他设备版本（v{inkConflict.remoteRevision}）
                            </div>
                            <div className="break-words text-xs font-medium text-foreground">
                              {formatInkDraftPreviewSummary(inkConflict.remoteValue)}
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                draftPortRef.current?.resolveConflictAcceptRemote(
                                  nodeSpec.nodeId,
                                  toInkDraftSlotId(inkSlot.slotId)
                                )
                              }
                              className="mt-1 min-h-8 rounded-md border border-[var(--border-control)] bg-card px-2.5 py-1 text-[11px] font-semibold text-foreground hover:bg-[var(--surface-hover)]"
                            >
                              采用云端手写版本
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : null}

                    {nodeSpec.slots
                      .filter((s) => s.acceptKinds.includes('scalar'))
                      .map((slot) => {
                        const draftKey = `${nodeSpec.nodeId}:${slot.slotId}`;
                        const slotEntry = draftSnapshot.entries[draftKey];
                        const conflict = !readOnly ? slotEntry?.conflict ?? null : null;
                        const slotItem = slot.itemRef
                          ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`)
                          : primaryItem;
                        const slotMeta = parseQuestionSlotMeta(slotItem);
                        return (
                          <div key={slot.slotId} className="space-y-3" data-anchor-id={`slot-${slot.slotId}`}>
                            {conflict ? (
                              <div
                                role="alert"
                                data-testid={`draft-conflict-${nodeSpec.nodeId}-${slot.slotId}`}
                                className="space-y-2.5 rounded-xl border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3.5 text-xs leading-relaxed text-foreground"
                              >
                                <div className="font-semibold text-[var(--status-warning-fg)]">
                                  检测到其他设备已更新本题草稿（云端版本 v{conflict.remoteRevision}），双方版本均已完整保留：
                                </div>
                                <div className="grid gap-2 sm:grid-cols-2">
                                  <div className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-card p-2.5">
                                    <div className="text-[11px] font-semibold text-muted-foreground">
                                      本机未同步草稿
                                    </div>
                                    <div className="break-words text-xs font-medium text-foreground">
                                      {formatDraftPreviewText(conflict.localValue)}
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        draftPortRef.current?.resolveConflictKeepLocal(
                                          nodeSpec.nodeId,
                                          slot.slotId
                                        )
                                      }
                                      className="mt-1 min-h-8 rounded-md bg-primary px-2.5 py-1 text-[11px] font-semibold text-primary-foreground hover:bg-primary/90"
                                    >
                                      保留本机草稿并同步
                                    </button>
                                  </div>
                                  <div className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-card p-2.5">
                                    <div className="text-[11px] font-semibold text-muted-foreground">
                                      云端其他设备版本（v{conflict.remoteRevision}）
                                    </div>
                                    <div className="break-words text-xs font-medium text-foreground">
                                      {formatDraftPreviewText(conflict.remoteValue)}
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        draftPortRef.current?.resolveConflictAcceptRemote(
                                          nodeSpec.nodeId,
                                          slot.slotId
                                        )
                                      }
                                      className="mt-1 min-h-8 rounded-md border border-[var(--border-control)] bg-card px-2.5 py-1 text-[11px] font-semibold text-foreground hover:bg-[var(--surface-hover)]"
                                    >
                                      采用云端版本
                                    </button>
                                  </div>
                                </div>
                              </div>
                            ) : null}

                            {SHARED_SLOT_INPUT_REGISTRY.render({
                              nodeId: nodeSpec.nodeId,
                              slot,
                              item: slotItem,
                              meta: slotMeta,
                              value: getSlotScalarValue(nodeSpec.nodeId, slot.slotId),
                              disabled: !canWrite,
                              onChange: (nextVal) =>
                                draftPortRef.current?.editSlot(
                                  nodeSpec.nodeId,
                                  slot.slotId,
                                  nextVal
                                ),
                            })}
                          </div>
                        );
                      })}
                  </div>
                </BlockHost>

                <ToolSurfaceHost<KernelToolExtra>
                  mount="block-overlay"
                  registry={SHARED_TOOL_REGISTRY}
                  controller={toolController}
                  placement={effectivePlacement}
                  context={toolCtx}
                  extra={toolExtra}
                />

                <div className="space-y-4">
                  <ToolSurfaceHost<KernelToolExtra>
                    mount="slot-inline"
                    registry={SHARED_TOOL_REGISTRY}
                    controller={toolController}
                    placement={effectivePlacement}
                    context={toolCtx}
                    extra={toolExtra}
                  />

                  {submittedInkRef && (readOnly || !canWrite) ? (
                    <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 p-3">
                      <KernelInkViewer
                        runId={runId}
                        artifactRef={submittedInkRef}
                        client={client}
                      />
                    </div>
                  ) : null}

                  {readOnly || !canWrite ? (
                    <ConnectedSealedScratchpadSlot
                      nodeId={nodeSpec.nodeId}
                      manager={scratchpadManager}
                    />
                  ) : null}
                </div>

                {nodeView.feedback ? (
                  <div className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/65 p-4 text-xs leading-relaxed">
                    {outcomeBadge ? (
                      <div className="flex items-center gap-2 font-semibold text-foreground">
                        <span>判分结果：</span>
                        <span
                          className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold ${outcomeBadge.tone}`}
                        >
                          {outcomeBadge.label}
                        </span>
                      </div>
                    ) : null}
                    {(() => {
                      const assets = nodeView.feedback?.assets ?? {};
                      const entries = Object.entries(assets);
                      const refEntry = entries.find(([k]) =>
                        k === 'answer' || k === 'answers' || k === 'correctAnswer' || k === 'referenceAnswer'
                      );
                      const otherEntries = entries.filter(([k]) => k !== refEntry?.[0]);
                      const studentRaw = getSlotScalarValue(nodeSpec.nodeId, primarySlot.slotId);
                      const studentDisplay = studentRaw.trim()
                        ? formatFeedbackAssetMarkdown(studentRaw)
                        : submittedInkRef
                          ? '已提交手写演算原稿'
                          : '未作答';
                      return (
                        <>
                          {refEntry ? (
                            <div className="grid gap-2.5 sm:grid-cols-2">
                              <div className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-foreground">
                                <div className="text-[11px] font-semibold text-muted-foreground">
                                  我的作答
                                </div>
                                <div className="text-sm font-medium leading-relaxed">
                                  <RichMarkdown source={studentDisplay} />
                                </div>
                              </div>
                              <div className="space-y-1 rounded-lg border border-[var(--status-success-border)] bg-[var(--status-success-bg)]/55 px-3 py-2.5 text-foreground">
                                <div className="text-[11px] font-semibold text-[var(--status-success-fg)]">
                                  {FEEDBACK_ASSET_LABELS[refEntry[0]] ?? '参考答案'}
                                </div>
                                <div className="text-sm font-medium leading-relaxed">
                                  <RichMarkdown source={formatFeedbackAssetMarkdown(refEntry[1])} />
                                </div>
                              </div>
                            </div>
                          ) : null}
                          {otherEntries.map(([k, v]) => (
                            <div
                              key={k}
                              className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-foreground"
                            >
                              <div className="text-[11px] font-semibold text-muted-foreground">
                                {FEEDBACK_ASSET_LABELS[k] ?? k}
                              </div>
                              <div className="text-sm leading-relaxed">
                                <RichMarkdown source={formatFeedbackAssetMarkdown(v)} />
                              </div>
                            </div>
                          ))}
                        </>
                      );
                    })()}
                  </div>
                ) : null}

                {!readOnly ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3.5">
                    <span className="text-xs text-muted-foreground">
                      {canWrite
                        ? '支持随时修改重交，保存后自动同步本轮结果'
                        : '本题已锁定提交'}
                    </span>
                    <div className="flex items-center gap-2">
                      {canHint ? (
                        <button
                          type="button"
                          disabled={pendingKeys.has(`hint:${nodeSpec.nodeId}`)}
                          onClick={() => void handleRequestHint(nodeSpec.nodeId)}
                          className="min-h-9 max-md:min-h-11 rounded-lg border border-[var(--border-control)] bg-card px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50"
                        >
                          查看思路提示
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={!canWrite || pendingKeys.has(`submit:${nodeSpec.nodeId}`)}
                        onClick={() => void handleSubmitOrAmendNode(nodeSpec)}
                        className="min-h-9 max-md:min-h-11 rounded-lg bg-primary px-4 text-xs font-semibold text-primary-foreground shadow-2xs transition-colors hover:bg-primary/90 disabled:opacity-50"
                      >
                        {pendingKeys.has(`submit:${nodeSpec.nodeId}`)
                          ? '正在保存…'
                          : !canSubmit && canAmend
                            ? '保存修改'
                            : '提交本题'}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            );

            return (
              <div
                id={`node-${nodeSpec.nodeId}`}
                data-question-id={nodeSpec.nodeId}
                key={nodeSpec.nodeId}
                onFocusCapture={() => setActiveNodeId(nodeSpec.nodeId)}
                onClick={() => setActiveNodeId(nodeSpec.nodeId)}
                className={
                  inMaterialSplit
                    ? 'scroll-mt-20 space-y-4'
                    : 'scroll-mt-20 flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-center'
                }
              >
                {cardElement}
                <ToolSurfaceHost<KernelToolExtra>
                  mount="floating-panel"
                  registry={SHARED_TOOL_REGISTRY}
                  controller={toolController}
                  placement={effectivePlacement}
                  context={toolCtx}
                  extra={toolExtra}
                  className={
                    inMaterialSplit
                      ? 'w-full'
                      : 'w-full shrink-0 lg:sticky lg:top-18 lg:w-[360px]'
                  }
                />
              </div>
            );
          };

          return segments.map((seg) => {
            const firstIdx = seg.items[0]?.idx ?? 0;
            if (seg.materialRefs.length === 0) {
              const solo = seg.items[0];
              return solo ? renderQuestionNode(solo, false) : null;
            }
            const rangeLabel =
              seg.items.length > 1
                ? `第 ${firstIdx + 1}–${(seg.items.at(-1)?.idx ?? firstIdx) + 1} 题共用材料`
                : `第 ${firstIdx + 1} 题阅读材料`;
            return (
              <section
                key={`mat-seg-${seg.items[0]?.nodeSpec.nodeId ?? firstIdx}`}
                className="space-y-4 lg:grid lg:grid-cols-[42fr_58fr] lg:items-start lg:gap-6 lg:space-y-0"
              >
                <aside
                  aria-label={rangeLabel}
                  className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-card p-5 text-sm leading-[1.75] shadow-[var(--card-shadow)] lg:sticky lg:top-18 lg:max-h-[calc(100dvh-6rem)] lg:overflow-y-auto"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-2.5">
                    <span className="rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 text-xs font-semibold text-foreground">
                      阅读材料
                    </span>
                    {seg.items.length > 1 ? (
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {rangeLabel}
                      </span>
                    ) : null}
                  </div>
                  {seg.materialRefs.map((mref) => {
                    const matKey = `${mref.itemId}@${mref.version}`;
                    const item = publicItems.get(matKey);
                    const matCtrl = materialInkControllers.get(matKey);
                    const captureActive =
                      !readOnly && toolMode !== 'hidden' && activeMaterialCaptureKey === matKey;
                    return item ? (
                      <div key={matKey} className="space-y-2.5">
                        {matCtrl ? (
                          <KernelMaterialInkToolbar
                            controller={matCtrl}
                            captureActive={captureActive}
                            onToggleCapture={() =>
                              setActiveMaterialCaptureKey((prev) =>
                                prev === matKey ? null : matKey
                              )
                            }
                            readOnly={readOnly}
                            hidden={!readOnly && toolMode === 'hidden'}
                          />
                        ) : null}
                        <BlockHost
                          itemId={item.itemId}
                          itemVersion={item.version}
                          className="relative"
                          {...(matCtrl
                            ? {
                                renderOverlay: (surface: BlockHostSurface) => (
                                  <KernelMaterialInkOverlay
                                    controller={matCtrl}
                                    captureActive={captureActive}
                                    readOnly={readOnly}
                                    surface={surface}
                                  />
                                ),
                              }
                            : {})}
                        >
                          {SHARED_BLOCK_REGISTRY.render({
                            item,
                            mode: readOnly ? 'readonly' : 'interactive',
                          })}
                        </BlockHost>
                      </div>
                    ) : null;
                  })}
                </aside>

                <div className="min-w-0 space-y-5">
                  {seg.items.map((entry) => renderQuestionNode(entry, true))}
                </div>
              </section>
            );
          });
        })()}

        <SelectionTutorPopover
          containerRef={mainColumnRef}
          disabled={readOnly}
          allowAskTutor={
            !readOnly &&
            toolMode !== 'hidden' &&
            effectivePlacement['ownclass.ai_companion']?.enabled !== false
          }
          onAskTutor={({ selectedText, questionId }) => {
            const targetNode =
              (questionId as NodeId | undefined) ?? activeNodeId ?? spec.nodes[0]?.nodeId;
            if (!targetNode) return;
            setActiveNodeId(targetNode);
            setQuotedExcerpt({ nodeId: targetNode, text: selectedText });
            companionSeqRef.current += 1;
            const seq = companionSeqRef.current;
            const formatted = `> ${selectedText.slice(0, 280)}\n\n针对这段题面内容，我想请教：`;
            setCompanionDrafts((prev) => ({
              ...prev,
              [targetNode]: { text: formatted, seq },
            }));
            toolController.activate(targetNode, 'ownclass.ai_companion');
          }}
        />
      </main>
    </div>
  );
}
