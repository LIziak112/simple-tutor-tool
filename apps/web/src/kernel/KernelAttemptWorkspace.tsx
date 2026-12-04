/**
 * OwnClass v3 Student Attempt Workspace (v11 Focus Cabin + Pluggable Slot Inputs + Dynamic Tool Mounts)
 *
 * - FocusCabinHeader + QuestionPillStrip top chrome (eliminating redundant 224px left rail)
 * - Automatic 42% / 58% desktop split workbench when reading materials exist (`nodeSpec.materialRefs.length > 0`),
 *   and centered max-w-[880px] focus card for standalone questions
 * - Preserves custom tool placement and server-projected command availability.
 * - Zero transform / filter / backdrop-filter / contain on any ancestor of handwriting canvases
 */
import type {
  ActorOpaqueId,
  ArtifactRef,
  AttemptId,
  DeliveryId,
  KernelCommand,
  SlotId,
  NamespaceId,
  NodeId,
  OperationId,
  PrincipalId,
  ProjectedView,
  RunId,
  VerdictTarget,
} from '@learning-kernel/core';
import { KERNEL_ID_PATTERN } from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import {
  parseQuestionSlotMeta,
  ToolActivationController,
  type ToolPlacementConfig,
  type ToolPlacementOverride,
} from '@ownclass/web-sdk';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { FocusCabinHeader } from '@/components/patterns/FocusCabinHeader';
import {
  type QuestionPillItem,
  type QuestionPillStatus,
  QuestionPillStrip,
} from '@/components/patterns/QuestionPillStrip';
import { SelectionTutorPopover } from '@/components/patterns/SelectionTutorPopover';
import { BlockHost } from './BlockHost.js';
import {
  HostProjectionGate,
  makeHostProjectionContext,
} from './host-projection-gate.js';
import { getBrowserOfflineStore } from './indexeddb-offline-adapter.js';
import { encodeKernelInkDraftString, type KernelInkDoc, serializeKernelInkDoc } from './KernelInkPad.js';
import { KernelInkViewer, submittedInkLocator } from './KernelInkViewer.js';
import { parseFrozenKernelInkDraft } from '@tutor/contract';
import {
  KernelMaterialInkFrame,
  KernelMaterialInkOverlay,
  KernelMaterialInkToolbar,
  MaterialInkController,
} from './KernelMaterialInkPanel.js';
import {
  createReactBlockRegistry,
  createReactToolMountRegistry,
  type KernelToolExtra,
} from './react-registries.js';
import { createReactSlotInputRegistry, readMatchingInput } from './slot-input-renderers.js';
import { fixedOrderingScalar, readOrderingInput } from './OrderingSlotInput.js';
import { formatQuestionAnswers, kernelInkDocSchema, matchingAnswersSchema, orderingAnswersSchema, parseKernelInkDraftString, releasedKernelReviewSchema } from '@tutor/contract';
import { flushStoredScratchpad, KernelSealedScratchpad, useStudentSubmittedEvidence } from './KernelScratchpadPanel.js';
import { ToolMountHost, ToolSurfaceHost } from './ToolMountHost.js';
import { useAnswerDrafts, type AnswerDraftSlot } from './use-answer-drafts.js';

export interface KernelAttemptWorkspaceProps {
  readonly runId: RunId;
  readonly namespaceId?: NamespaceId | undefined;
  readonly principalId?: PrincipalId | undefined;
  readonly learnerOpaqueId?: ActorOpaqueId | undefined;
  readonly originErasureSeq?: number | undefined;
  readonly authContextEpoch?: number | undefined;
  readonly spec: PublicRunSpec;
  readonly publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>;
  readonly client: OwnClassKernelClient;
  readonly toolPlacement?: ToolPlacementConfig | undefined;
  readonly readOnly?: boolean | undefined;
  readonly initialView?: ProjectedView | undefined;
  readonly releasedOrderingReferences?: unknown;
  readonly releasedReviews?: unknown;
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

function unwrapLegacyAnswerValue(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'boolean') return String(raw);
  if (typeof raw === 'number') return String(raw);
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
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

const structuredReferenceSchema = z.union([matchingAnswersSchema, orderingAnswersSchema]);

function formatFeedbackAssetMarkdown(raw: unknown, labels?: NonNullable<Parameters<typeof formatQuestionAnswers>[1]>['labels']): string {
  const unwrapped = typeof raw === 'boolean' ? String(raw) : unwrapLegacyAnswerValue(raw);
  if (unwrapped.startsWith('{')) {
    try {
      const parsed = structuredReferenceSchema.safeParse(JSON.parse(unwrapped));
      if (parsed.success) {
        return formatQuestionAnswers(parsed.data, labels ? { labels } : undefined);
      }
    } catch {
      // Ordinary markdown can also start with a brace.
    }
  }
  const norm = unwrapped.trim().toLowerCase();
  if (norm === 'true') return '正确';
  if (norm === 'false') return '错误';
  return unwrapped;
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

const kernelIdSchema = <T extends string>() =>
  z.custom<T>(value => typeof value === 'string' && KERNEL_ID_PATTERN.test(value));
const localInkDoc: z.ZodType<KernelInkDoc> = kernelInkDocSchema;
const slotId = kernelIdSchema<SlotId>();
const operationId = kernelIdSchema<OperationId>();
const attemptIntent = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('start_new'), expectedAttemptCount: z.number().int().nonnegative() }),
  z.object({ mode: z.literal('continue'), attemptId: kernelIdSchema<AttemptId>() }),
]);
const formalInkRef: z.ZodType<ArtifactRef> = z.object({
  schemaVersion: z.literal(1), revision: z.number().int().positive(),
  artifactId: kernelIdSchema<ArtifactRef['artifactId']>(), driverId: z.literal('ownclass.ink'),
  driverVersion: z.string(), mimeType: z.string(),
  contentHash: z.custom<ArtifactRef['contentHash']>(value =>
    typeof value === 'string' && /^sha256:jcs-v1:[a-f0-9]{64}$/.test(value)),
});
type SubmitCommand = Extract<KernelCommand, { readonly kind: 'submit_delivery' }>;
const localInkDraft = z.union([localInkDoc, formalInkRef]);
const amendments = z.record(z.string(), kernelIdSchema<DeliveryId>()).optional();
const submissionJournal = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('prepared'), operationId, attemptIntent, amendments,
    entries: z.array(z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('scalar'), slotId, value: z.string() }),
      z.object({ kind: z.literal('ink'), slotId, value: localInkDoc }),
      z.object({ kind: z.literal('artifact_ref'), slotId, ref: formalInkRef }),
    ])).min(1),
  }),
  z.object({
    state: z.literal('frozen'), operationId, attemptIntent, amendments,
    entries: z.array(z.object({
      slotId,
      payload: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('scalar'), value: z.string() }),
        z.object({ kind: z.literal('artifact_ref'), ref: formalInkRef }),
      ]),
    })).min(1),
  }),
]);
type SubmissionJournal = z.infer<typeof submissionJournal>;

function draftStorageKey(scope: string, kind: 'scalar' | 'ink' | 'submission', key: string) {
  return `ownclass:formal-answer:v1:${JSON.stringify([scope, kind, key])}`;
}

function readLocalDraft<T>(key: string, schema: z.ZodType<T>): T | undefined {
  const raw = window.localStorage.getItem(key);
  return raw === null ? undefined : schema.parse(JSON.parse(raw));
}

export function KernelAttemptWorkspace(props: KernelAttemptWorkspaceProps) {
  const contextIdentity = JSON.stringify([
    props.namespaceId, props.principalId, props.authContextEpoch ?? 1, props.runId,
    props.initialView?.projectionVersion?.restoreIncarnation ?? 1,
  ]);
  const localScope = props.namespaceId && props.principalId ? contextIdentity : undefined;
  return <AttemptWorkspace key={contextIdentity} {...props} localScope={localScope} />;
}

function AttemptWorkspace({
  runId,
  namespaceId,
  principalId,
  learnerOpaqueId,
  originErasureSeq,
  authContextEpoch,
  spec,
  publicItems,
  client,
  toolPlacement,
  readOnly = false,
  initialView,
  releasedOrderingReferences,
  releasedReviews,
  onCommandComplete,
  headerTitle,
  headerSubtitle,
  backHref = '/s/home',
  backLabel = '返回首页',
  localScope,
}: KernelAttemptWorkspaceProps & { readonly localScope: string | undefined }) {
  const [view, setView] = useState<ProjectedView | null>(() =>
    initialView?.runId === runId ? initialView : null
  );
  const [reviewUpdate, setReviewUpdate] = useState<unknown>();
  const reviewData = useMemo(() => releasedKernelReviewSchema.safeParse(reviewUpdate ?? releasedReviews), [reviewUpdate, releasedReviews]);
  const orderingReferences = useMemo(() => z.record(z.string(), orderingAnswersSchema).safeParse(releasedOrderingReferences), [releasedOrderingReferences]);
  const scratchFlushers = useRef(new Map<string, () => Promise<boolean>>());
  const deliveryIds = spec.nodes.flatMap(({ nodeId }) =>
    view?.nodes?.[nodeId]?.attempts?.at(-1)?.deliveries.map((delivery) => delivery.factId) ?? []);
  const submittedEvidence = useStudentSubmittedEvidence(runId,
    readOnly || deliveryIds.length > 0 ? JSON.stringify(deliveryIds) : null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const inFlightLocksRef = useRef<Set<string>>(new Set());
  const pendingOpIds = useRef<Map<string, OperationId>>(new Map());
  const projectionGateRef = useRef<HostProjectionGate>(new HostProjectionGate());
  async function saveOrderingReview(nodeId: NodeId, target: Extract<VerdictTarget, { scope: 'slot' }>, revision: number, outcome: 'correct' | 'incorrect') {
    const key = 'ordering-self:' + nodeId;
    if (!view?.nodes?.[nodeId]?.allowedCommands.includes('record_verdict') || inFlightLocksRef.current.has(key)) return;
    inFlightLocksRef.current.add(key);
    setPendingKeys(prev => new Set(prev).add(key));
    setErrorMsg(null);

    const attemptKey = [key, target.deliveryId, revision, outcome].join(':');
    const opId = pendingOpIds.current.get(attemptKey) ?? makeStableOpId('self');
    pendingOpIds.current.set(attemptKey, opId);
    try {
      const result = await client.executeCommand(runId, {
        kind: 'record_verdict', action: 'assert', runId, operationId: opId, lane: 'self',
        target, expectedRevision: revision, outcome,
      });
      if (result.ok) {
        pendingOpIds.current.delete(attemptKey);
        if (mounted.current && acceptServerProjection(result.value.view)) onCommandComplete?.();
      }
      const refreshed = await client.getBootstrap(runId);
      if (!mounted.current) return;
      if (refreshed.ok) setReviewUpdate(refreshed.value.historicalReview);
      if (!result.ok || !refreshed.ok) setErrorMsg('自评回执读取失败，请重试。');
    } catch {
      if (mounted.current) setErrorMsg('自评回执读取失败，请重试。');
    } finally {
      inFlightLocksRef.current.delete(key);
      if (mounted.current) setPendingKeys(prev => new Set([...prev].filter(value => value !== key)));
    }
  }

  const failedDraftWrites = useRef(new Map<string, string>());
  const frozenInMemory = useRef(new Map<NodeId, Extract<SubmissionJournal, { state: 'frozen' }>>());
  const [draftReceipt, setDraftReceipt] = useState<'loading' | 'ready' | 'saved' | 'read_error' | 'write_error'>('loading');
  const [draftReadAttempt, retryDraftRead] = useState(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const guard = (event: BeforeUnloadEvent) => {
      if (failedDraftWrites.current.size === 0 && frozenInMemory.current.size === 0) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', guard);
    return () => {
      mounted.current = false;
      window.removeEventListener('beforeunload', guard);
    };
  }, []);

  const contextIdentity = `${namespaceId ?? 'default'}|${principalId ?? 'current_actor'}|${authContextEpoch ?? 1}|${runId}`;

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
    return true;
  };
  const activeRunIdRef = useRef<RunId>(runId);
  const prevContextIdentityRef = useRef<string | null>(null);

  const [scalarDrafts, setScalarDrafts] = useState<Record<string, string>>(() =>
    initialView?.runId === runId ? extractScalarDraftsFromView(initialView) : {}
  );
  const [inkDrafts, setInkDrafts] = useState<Record<string, KernelInkDoc>>({});
  const [frozenInk, setFrozenInk] = useState<Record<string, ArtifactRef | undefined>>({});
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

  const [activeMaterialCaptureKey, setActiveMaterialCaptureKey] = useState<string | null>(null);
  const materialInkControllers = useMemo(() => {
    const controllers = new Map<string, MaterialInkController>();
    if (!namespaceId || !principalId || !learnerOpaqueId || originErasureSeq === undefined ||
      !spec.nodes.some(node => node.materialRefs.length > 0)) return controllers;
    const materialInkStore = getBrowserOfflineStore();
    if (!materialInkStore) return controllers;

    for (const node of spec.nodes) {
      for (const ref of node.materialRefs) {
        const key = `${ref.itemId}@${ref.version}`;
        if (controllers.has(key)) continue;
        controllers.set(key, new MaterialInkController({
          namespaceId,
          principalId,
          origin: { runId, learnerOpaqueId, originErasureSeq },
          frozenMaterialKey: key,
          offlineStore: materialInkStore,
          readOnly,
        }));
      }
    }
    return controllers;
  }, [namespaceId, principalId, learnerOpaqueId, originErasureSeq, readOnly, runId, spec.nodes]);

  useEffect(() => {
    setActiveMaterialCaptureKey(null);
    for (const controller of materialInkControllers.values()) void controller.hydrate();
    return () => {
      for (const controller of materialInkControllers.values()) controller.dispose();
    };
  }, [materialInkControllers]);

  const toolController = useMemo(() => new ToolActivationController(SHARED_TOOL_REGISTRY), []);
  const registeredToolIds = useMemo(
    () => SHARED_TOOL_REGISTRY.listAll().map((t) => t.toolId),
    []
  );
  const effectivePlacement = useMemo(
    () => buildToolPlacement(toolPlacement, toolMode, registeredToolIds),
    [registeredToolIds, toolMode, toolPlacement]
  );

  useEffect(() => {
    if (prevContextIdentityRef.current === contextIdentity) return;
    prevContextIdentityRef.current = contextIdentity;
    activeRunIdRef.current = runId;

    setErrorMsg(null);
    setPendingKeys(new Set());
    inFlightLocksRef.current.clear();
    pendingOpIds.current.clear();
    projectionGateRef.current.resetAll();
    setInkDrafts({});
    setFrozenInk({});
    setCompanionDrafts({});
    setQuotedExcerpt(null);
    setActiveNodeId(spec.nodes[0]?.nodeId);
    toolController.resetAll();

    if (initialView?.runId === runId) {
      acceptServerProjection(initialView);
      setScalarDrafts(extractScalarDraftsFromView(initialView));
    } else {
      setView(null);
      setScalarDrafts({});
    }
  }, [contextIdentity, initialView, runId, spec.nodes, toolController]);

  useEffect(() => {
    if (initialView?.runId === runId) return;
    const ac = new AbortController();
    void (async () => {
      try {
        const res = await client.getView(runId, ac.signal);
        if (ac.signal.aborted || activeRunIdRef.current !== runId) return;
        if (res.ok) {
          if (acceptServerProjection(res.value)) {
            const hydrated = extractScalarDraftsFromView(res.value);
            setScalarDrafts((prev) => ({ ...hydrated, ...prev }));
          }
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

  const handleToolModeChange = (nextMode: ToolPresetMode) => {
    setToolMode(nextMode);
    if (nextMode === 'hidden') {
      toolController.resetAll();
      setActiveMaterialCaptureKey(null);
    }
  };

  useEffect(() => {
    if (readOnly || !localScope) {
      setDraftReceipt('ready');
      return;
    }
    try {
      const scalars: Record<string, string> = {};
      const inks: Record<string, KernelInkDoc> = {};
      const frozen: Record<string, ArtifactRef> = {};
      for (const node of spec.nodes) {
        for (const slot of node.slots) {
          const key = `${node.nodeId}:${slot.slotId}`;
          if (slot.acceptKinds.includes('scalar')) {
            const value = readLocalDraft(draftStorageKey(localScope, 'scalar', key), z.string());
            if (value !== undefined) scalars[key] = value;
          }
          if (slot.artifactDriverId === 'ownclass.ink' && slot.acceptKinds.includes('artifact_ref')) {
            const doc = readLocalDraft(draftStorageKey(localScope, 'ink', key), localInkDraft);
            if (doc && 'artifactId' in doc) frozen[key] = doc;
            else if (doc) inks[key] = doc;
          }
        }
      }
      setScalarDrafts(prev => ({ ...prev, ...scalars }));
      setInkDrafts(inks);
      setFrozenInk(frozen);
      setDraftReceipt(Object.keys(scalars).length || Object.keys(inks).length ? 'saved' : 'ready');
    } catch {
      setDraftReceipt('read_error');
    }
  }, [draftReadAttempt, localScope, readOnly, spec.nodes]);

  const cloudDrafts = useAnswerDrafts(client, runId);
  const previousCloudNode = useRef<NodeId>(undefined);
  const draftReady = draftReceipt !== 'loading' && draftReceipt !== 'read_error';
  function cloudSlot(nodeId: NodeId, slot: PublicRunSpec['nodes'][number]['slots'][number], kind: 'scalar' | 'ink'): AnswerDraftSlot | undefined {
    if (!localScope || readOnly) return;
    const key = `${nodeId}:${slot.slotId}`;
    const commands = view?.nodes?.[nodeId]?.allowedCommands;
    const item = slot.itemRef && publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`);
    const canSave = !view?.deadlinePassed && Boolean(commands?.includes('submit_delivery') || commands?.includes('amend_delivery'));
    return {
      key: kind + ':' + key,
      nodeId,
      slotId: kind === 'ink' && slot.acceptKinds.includes('scalar') ? slot.slotId + '__ink' : slot.slotId,
      canSave,
      normalize: value => {
        if (kind === 'scalar') return unwrapLegacyAnswerValue(value);
        const ref = parseFrozenKernelInkDraft(value);
        return ref ? JSON.stringify({ kind: 'frozen_ink_draft_v1', ref: formalInkRef.parse(ref) }) : value;
      },
      readLocal: () => {
        const storageKey = draftStorageKey(localScope, kind, key);
        if (kind === 'scalar') return readLocalDraft(storageKey, z.string()) ?? (canSave ? fixedOrderingScalar(item) : undefined);
        const doc = readLocalDraft(storageKey, localInkDraft);
        if (doc && 'artifactId' in doc) return JSON.stringify({ kind: 'frozen_ink_draft_v1', ref: doc });
        return doc ? encodeKernelInkDraftString(doc) || null : undefined;
      },
      apply: value => {
        if (kind === 'scalar') {
          const scalar = unwrapLegacyAnswerValue(value);
          setScalarDrafts(current => ({ ...current, [key]: scalar }));
          storeDraft('scalar', key, scalar);
        } else {
          const frozen = parseFrozenKernelInkDraft(value);
          const ref = frozen && formalInkRef.parse(frozen);
          setFrozenInk(current => ({ ...current, [key]: ref }));
          const doc = parseKernelInkDraftString(value) ?? { engine: 'ink-kit', logicalWidth: 1000, strokes: [] };
          setInkDrafts(current => ({ ...current, [key]: doc }));
          storeDraft('ink', key, ref ?? doc);
        }
      },
    };
  }
  useEffect(() => {
    if (!view || !activeNodeId || !draftReady) return;
    const previous = previousCloudNode.current;
    previousCloudNode.current = activeNodeId;
    if (previous && previous !== activeNodeId) void cloudDrafts.flush(previous);
    const node = spec.nodes.find(candidate => candidate.nodeId === activeNodeId);
    for (const slot of node?.slots ?? []) {
      const kinds: ('scalar' | 'ink')[] = [];
      if (slot.acceptKinds.includes('scalar')) kinds.push('scalar');
      if (slot.acceptKinds.includes('artifact_ref') && slot.artifactDriverId === 'ownclass.ink') kinds.push('ink');
      for (const kind of kinds) {
        const entry = cloudSlot(activeNodeId, slot, kind);
        if (entry) void cloudDrafts.process(cloudDrafts.register(entry));
      }
    }
  }, [activeNodeId, client, draftReady, localScope, publicItems, readOnly, spec.nodes, view]);

  function storeDraft(kind: 'scalar' | 'ink', key: string, value: string | KernelInkDoc | ArtifactRef) {
    if (!localScope) return;
    const storageKey = draftStorageKey(localScope, kind, key);
    failedDraftWrites.current.set(storageKey, JSON.stringify(value));
    retryLocalDraftWrites();
  }

  function retryLocalDraftWrites() {
    try {
      for (const [key, json] of failedDraftWrites.current) {
        window.localStorage.setItem(key, json);
        failedDraftWrites.current.delete(key);
      }
      setDraftReceipt('saved');
    } catch {
      setDraftReceipt('write_error');
    }
  }

  function changeInkDraft(key: string, doc: KernelInkDoc) {
    const existing = inkDrafts[key];
    // InkPad also notifies on pointer moves when committed strokes have not changed.
    if (existing?.strokes === doc.strokes || (!existing && !doc.strokes.length)) return;
    if (frozenInk[key] && !doc.strokes.length) return;
    setFrozenInk(current => current[key] ? { ...current, [key]: undefined } : current);
    setInkDrafts(prev => ({ ...prev, [key]: doc }));
    storeDraft('ink', key, doc);
    const node = spec.nodes.find(candidate => candidate.slots.some(slot => `${candidate.nodeId}:${slot.slotId}` === key));
    const slot = node?.slots.find(candidate => `${node.nodeId}:${candidate.slotId}` === key);
    const cloud = node && slot && cloudSlot(node.nodeId, slot, 'ink');
    if (cloud) cloudDrafts.queue(cloud, encodeKernelInkDraftString(doc) || null);
  }

  const handleSubmitOrAmendNode = async (nodeSpec: PublicRunSpec['nodes'][number]) => {
    const nodeId = nodeSpec.nodeId;
    const lockKey = `submit:${nodeId}`;
    if (readOnly || !view || draftReceipt === 'loading' || draftReceipt === 'read_error' || inFlightLocksRef.current.has(lockKey)) return;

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
      if (!localScope) throw new Error('无法确认本机草稿所属的账号。');
      const journalKey = draftStorageKey(localScope, 'submission', nodeId);
      function clearJournal(submittedOperationId: OperationId) {
        if (readLocalDraft(journalKey, submissionJournal)?.operationId === submittedOperationId) {
          window.localStorage.removeItem(journalKey);
        }
      }
      let journal = frozenInMemory.current.get(nodeId) ?? readLocalDraft(journalKey, submissionJournal);
      if (journal && nodeView.attempts?.some(attempt =>
        attempt.deliveries.some(delivery => delivery.operationId === journal?.operationId))) {
        clearJournal(journal.operationId);
        frozenInMemory.current.delete(nodeId);
        onCommandComplete?.();
        return;
      }

      function persistJournal(record: SubmissionJournal) {
        try {
          window.localStorage.setItem(journalKey, JSON.stringify(record));
        } catch {
          throw new Error('提交记录未能存到本机，请重试。');
        }
      }

      if (!journal) {
        const draftSync = await cloudDrafts.flush(nodeId);
        if (draftSync.conflicted) throw new Error('请先选择本机或云端作答草稿。');
        if (view.deadlinePassed && draftSync.unsettled) throw new Error('只能补交已在截止前同步到云端的作答。');
      }
      const flushScratch = scratchFlushers.current.get(nodeId);
      const scratchConfirmed = await (flushScratch?.() ?? flushStoredScratchpad(capturedRunId, nodeId, localScope));
      if (!mounted.current) return;
      if (!scratchConfirmed && !window.confirm('本机演算纸尚未同步。继续提交只会封存云端已确认的演算纸，确定继续吗？')) return;

      if (!journal) {
        if (!mounted.current) return;
        if (failedDraftWrites.current.size) throw new Error('请先重试保存本机草稿。');
        const entries: Extract<SubmissionJournal, { state: 'prepared' }>['entries'] = [];
        const openAttemptId = nodeView.currentOpenAttemptId;
        const openAttempt = nodeView.attempts?.find(attempt => attempt.attemptId === openAttemptId);
        const amendedSlots = canAmend && openAttemptId ? nodeView.activeAmendTargetsBySlot : undefined;
        for (const slot of nodeSpec.slots) {
          if (openAttempt && !amendedSlots?.[slot.slotId] && openAttempt.deliveries.some(delivery =>
            delivery.entries.some(entry => entry.slotId === slot.slotId))) continue;
          const key = `${nodeId}:${slot.slotId}`;
          const cloudInk = cloudDrafts.valueAt('ink:' + key);
          const saved = parseFrozenKernelInkDraft(cloudInk);
          const ref = cloudInk === undefined ? frozenInk[key] : saved && formalInkRef.parse(saved);
          const doc = cloudInk === undefined ? inkDrafts[key] : parseKernelInkDraftString(cloudInk);
          if (ref && slot.artifactDriverId === ref.driverId && slot.acceptKinds.includes('artifact_ref')) {
            entries.push({ kind: 'artifact_ref', slotId: slot.slotId, ref });
          } else if (slot.artifactDriverId === 'ownclass.ink' && slot.acceptKinds.includes('artifact_ref') && doc &&
            doc.strokes.some(stroke => !stroke.deleted && stroke.points.length)) {
            entries.push({ kind: 'ink', slotId: slot.slotId, value: doc });
          } else if (slot.acceptKinds.includes('scalar')) {
            const ref = slot.itemRef;
            const item = ref ? publicItems.get(`${ref.itemId}@${ref.version}`) : undefined;
            const cloudScalar = cloudDrafts.valueAt('scalar:' + key);
            const value = fixedOrderingScalar(item) ?? (cloudScalar === undefined ? scalarDrafts[key] ?? '' : unwrapLegacyAnswerValue(cloudScalar));
            entries.push({ kind: 'scalar', slotId: slot.slotId, value });
          }
        }
        if (!entries.length) throw new Error('请先填写答案或完成手写作答后再提交。');
        journal = {
          state: 'prepared', operationId: makeStableOpId(amendedSlots ? 'amd' : 'sub'),
          amendments: amendedSlots,
          attemptIntent: openAttemptId ? { mode: 'continue', attemptId: openAttemptId }
            : { mode: 'start_new', expectedAttemptCount: nodeView.attemptCount },
          entries,
        };
        persistJournal(journal);
      }

      if (journal.state === 'prepared') {
        const entries: Extract<SubmissionJournal, { state: 'frozen' }>['entries'] = [];
        for (const entry of journal.entries) {
          if (entry.kind === 'scalar') {
            entries.push({ slotId: entry.slotId, payload: { kind: 'scalar', value: entry.value } });
          } else if (entry.kind === 'artifact_ref') {
            entries.push({ slotId: entry.slotId, payload: { kind: 'artifact_ref', ref: entry.ref } });
          } else {
            const rawContent = serializeKernelInkDoc(entry.value);
            if (!rawContent) throw new Error('待提交的手写稿为空。');
            const frozen = await client.freezeArtifact({ driverKey: 'ownclass.ink@1.0.0', rawContent, runId, nodeId });
            if (!mounted.current) return;
            if (!frozen.ok) {
              if (!frozen.error.retryable) clearJournal(journal.operationId);
              throw new Error(frozen.error.message);
            }
            entries.push({ slotId: entry.slotId, payload: { kind: 'artifact_ref', ref: frozen.value } });
          }
        }
        journal = { state: 'frozen', operationId: journal.operationId, attemptIntent: journal.attemptIntent, amendments: journal.amendments, entries };
        frozenInMemory.current.set(nodeId, journal);
      }
      if (frozenInMemory.current.has(nodeId)) {
        // Dispatch only after the exact command and references survive a page reload.
        persistJournal(journal);
        frozenInMemory.current.delete(nodeId);
      }
      const amended = journal.amendments;
      const command: SubmitCommand = {
        kind: 'submit_delivery', runId: capturedRunId, nodeId, operationId: journal.operationId,
        attemptIntent: journal.attemptIntent, entries: journal.entries.map(entry => {
          const prior = amended?.[entry.slotId];
          return prior ? { ...entry, amendsDeliveryId: prior } : entry;
        }),
      };
      const res = await client.executeCommand(capturedRunId, command);
      if (!res.ok && res.error.code === 'CONCURRENCY_CONFLICT') {
        const latest = await client.getView(capturedRunId);
        if (!mounted.current) return;
        if (latest.ok) {
          acceptServerProjection(latest.value);
          const latestNode = latest.value.nodes?.[nodeId];
          const attempts = latestNode?.attempts;
          const replayed = attempts?.some(attempt => attempt.deliveries.some(delivery => delivery.operationId === command.operationId));
          const intent = command.attemptIntent;
          if (replayed) {
            clearJournal(command.operationId);
            onCommandComplete?.();
            return;
          }
          if (latestNode && (intent.mode === 'start_new'
            ? latestNode.attemptCount > intent.expectedAttemptCount
            : attempts && !attempts.some(attempt => attempt.attemptId === intent.attemptId))) {
            clearJournal(command.operationId);
            setErrorMsg('检测到其他窗口已更新作答，请确认当前答案后重新提交。');
            return;
          }
        }
      } else if (res.ok || !res.error.retryable) {
        clearJournal(command.operationId);
      }
      if (!mounted.current) return;
      if (res.ok) {
        acceptServerProjection(res.value.view);
        onCommandComplete?.();
      } else {
        setErrorMsg(res.error.message);
        if (res.error.code === 'STATE_NOT_ALLOWED') {
          const latest = await client.getView(capturedRunId);
          if (mounted.current && latest.ok) acceptServerProjection(latest.value);
        }
      }
    } catch (err) {
      if (!mounted.current) return;
      setErrorMsg(err instanceof Error ? err.message : '提交请求异常。');
    } finally {
      inFlightLocksRef.current.delete(lockKey);
      if (mounted.current) {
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

  if (!readOnly && (draftReceipt === 'loading' || draftReceipt === 'read_error')) {
    return <div role="status" className="mx-auto max-w-3xl p-8 text-sm">
      {draftReceipt === 'loading' ? '正在读取本机草稿…' : (
        <button type="button" onClick={() => retryDraftRead(attempt => attempt + 1)}>本机草稿读取失败 · 重试</button>
      )}
    </div>;
  }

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
  const focusedInkKey =
    focusedSpec && focusedInkSlotId ? `${focusedSpec.nodeId}:${focusedInkSlotId}` : undefined;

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
    ...(focusedSpec ? { nodeId: focusedSpec.nodeId } : {}),
    ...(focusedInkKey && inkDrafts[focusedInkKey]
      ? { initialInkDoc: inkDrafts[focusedInkKey] }
      : {}),
    ...(focusedInkKey
      ? {
          onInkChange: (doc: KernelInkDoc) =>
            changeInkDraft(focusedInkKey, doc),
        }
      : {}),
  };

  const pillItems: QuestionPillItem[] = spec.nodes.map((nodeSpec, idx) => {
    const nv = view.nodes?.[nodeSpec.nodeId];
    const outcome = nv?.feedback?.verdictFields?.outcome;
    const hasSub = (nv?.attempts?.at(-1)?.deliveries?.length ?? 0) > 0;
    const hasLocalDraft = nodeSpec.slots.some((slot) => {
      const k = `${nodeSpec.nodeId}:${slot.slotId}`;
      const item = slot.itemRef && publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`);
      return Boolean(frozenInk[k] || (fixedOrderingScalar(item) ?? scalarDrafts[k]?.trim())) ||
        Boolean(inkDrafts[k]?.strokes.some(stroke => !stroke.deleted && stroke.points.length));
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

  const saveIndicator = readOnly
    ? ({ tone: 'readonly', label: '已交卷 · 只读' } as const)
    : pendingKeys.size > 0
      ? ({ tone: 'saving', label: '正在保存…' } as const)
      : draftReceipt === 'write_error' ? ({ tone: 'error', label: '本机草稿保存失败' } as const)
        : draftReceipt === 'saved' ? ({ tone: 'saved', label: '草稿已存到本机' } as const)
          : undefined;

  return (
    <div className="space-y-6">
      {draftReceipt === 'write_error' ? (
        <button type="button" onClick={retryLocalDraftWrites} className="text-sm underline">重试保存草稿</button>
      ) : null}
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

      {/* Main Focus Cabin Canvas (Zero transform / filter / backdrop-filter / contain) */}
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
            const reference = orderingReferences.success ? orderingReferences.data[nodeSpec.nodeId] : undefined;
            const selfReview = reviewData.success ? reviewData.data[nodeSpec.nodeId] : undefined;
            const ordering = reference ? readOrderingInput(primaryItem) : undefined;
            const delivered = ordering ? nodeView.attempts?.flatMap(attempt => attempt.deliveries).at(-1) : undefined;
            const inkSlot =
              nodeSpec.slots.find((s) => s.artifactDriverId === 'ownclass.ink') ?? primarySlot;
            const inkDraftKey = `${nodeSpec.nodeId}:${inkSlot.slotId}`;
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

            const toolCtx = {
              scopeKey: nodeSpec.nodeId,
              nodeId: nodeSpec.nodeId,
              slotDriverIds,
              readOnly: !canWrite,
              role: 'student' as const,
            };
            const annotationTargetId = 'question-annotation-target-' + nodeSpec.nodeId;
            const evidence = submittedEvidence.evidence?.get(nodeSpec.nodeId);
            const scratchEvidence = evidence?.scratchEvidence;
            const submittedInk = submittedInkLocator(evidence?.ink?.documentUrl, runId, nodeSpec.nodeId);
            const toolExtra: KernelToolExtra = {
              runId,
              client,
              annotationTargetId,
              annotationDraftScope: localScope,
              scratchScope: localScope,
              scratchBusy: pendingKeys.has('submit:' + nodeSpec.nodeId),
              onScratchSettling: (flush) => {
                if (flush) scratchFlushers.current.set(nodeSpec.nodeId, flush);
                else scratchFlushers.current.delete(nodeSpec.nodeId);
              },
              workspaceReadOnly: readOnly,
              nodeId: nodeSpec.nodeId,
              initialInkDoc: inkDrafts[inkDraftKey],
              companionDraft: companionDrafts[nodeSpec.nodeId],
              onInkChange: (doc) => changeInkDraft(inkDraftKey, doc),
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
                {/* Question Card Header */}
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

                <div id={annotationTargetId} className="relative space-y-4">
                  {/* Primary Question Stem */}
                  {stemItem ? (
                    <BlockHost
                      itemId={stemItem.itemId}
                      itemVersion={stemItem.version}
                      className="relative text-[15px] leading-[1.7] text-foreground"
                    >
                      {SHARED_BLOCK_REGISTRY.render({
                        item: stemItem,
                        mode: readOnly ? 'readonly' : 'interactive',
                      })}
                    </BlockHost>
                  ) : null}

                  {/* Pluggable Slot Inputs */}
                  {submittedInk && !canWrite ? (
                    <KernelInkViewer runId={runId} nodeId={nodeSpec.nodeId} artifactRef={submittedInk} client={client} />
                  ) : nodeSpec.slots.map(slot => {
                    const ref = frozenInk[`${nodeSpec.nodeId}:${slot.slotId}`];
                    return ref ? <KernelInkViewer key={slot.slotId} runId={runId} nodeId={nodeSpec.nodeId} artifactRef={ref} client={client} /> : null;
                  })}
                  <div className="space-y-4 pt-1">
                    {nodeSpec.slots
                      .filter((s) => s.acceptKinds.includes('scalar'))
                      .map((slot) => {
                        const draftKey = `${nodeSpec.nodeId}:${slot.slotId}`;
                        const slotItem = slot.itemRef
                          ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`)
                          : primaryItem;
                        const slotMeta = {
                          ...parseQuestionSlotMeta(slotItem),
                          matching: readMatchingInput(slotItem, nodeSpec.materialRefs, publicItems),
                        };
                        return (
                          <div key={slot.slotId} onBlur={() => void cloudDrafts.flush(nodeSpec.nodeId)}>
                            {SHARED_SLOT_INPUT_REGISTRY.render({
                              nodeId: nodeSpec.nodeId,
                              slot,
                              item: slotItem,
                              meta: slotMeta,
                              value: fixedOrderingScalar(slotItem) ?? scalarDrafts[draftKey] ?? '',
                              disabled: !canWrite || pendingKeys.has('submit:' + nodeSpec.nodeId),
                              onChange: (nextVal) => {
                                setScalarDrafts((prev) => ({ ...prev, [draftKey]: nextVal }));
                                storeDraft('scalar', draftKey, nextVal);
                                const cloud = cloudSlot(nodeSpec.nodeId, slot, 'scalar');
                                if (cloud) cloudDrafts.queue(cloud, nextVal);
                              },
                            })}
                          </div>
                        );
                      })}
                  </div>
                </div>

                {/* Block Overlay Tool Surface (Annotation Panel) */}
                <ToolSurfaceHost<KernelToolExtra>
                  mount="block-overlay"
                  registry={SHARED_TOOL_REGISTRY}
                  controller={toolController}
                  placement={effectivePlacement}
                  context={toolCtx}
                  extra={toolExtra}
                />

                <div className="space-y-4">
                  {/* Inline Tool Surface (InkPad Canvas) */}
                  <ToolSurfaceHost<KernelToolExtra>
                    mount="slot-inline"
                    registry={SHARED_TOOL_REGISTRY}
                    controller={toolController}
                    placement={effectivePlacement}
                    context={toolCtx}
                    extra={toolExtra}
                  />
                </div>

                {scratchEvidence && (readOnly || (nodeView.attempts?.at(-1)?.deliveries.length ?? 0) > 0) ? (
                  <KernelSealedScratchpad evidence={scratchEvidence} />
                ) : null}

                {idx === 0 && submittedEvidence.error ? (
                  <p role="status" className="text-xs text-muted-foreground">随交记录暂时无法读取。</p>
                ) : null}

                {!readOnly ? cloudDrafts.rows.filter(row => row.slot.nodeId === nodeSpec.nodeId && (row.conflict || row.status === 'error' || row.status === 'locked')).map(row => (
                  <div key={row.slot.key} className="space-y-1 rounded-md border p-2 text-xs">
                    <p role="status">{row.status === 'locked' ? '云端草稿已锁定，可恢复截止前保存的版本。'
                      : row.conflict ? '其他窗口已更新云端草稿，本机改动仍保留。' : '云端草稿同步失败，本机仍保留改动。'}</p>
                    <div className="flex flex-wrap gap-3">
                      {row.conflict ? <>
                        <button type="button" className="underline" onClick={() => cloudDrafts.resolve(row, 'cloud')}>采用云端稿</button>
                        {row.slot.canSave && row.status !== 'locked' ? (
                          <button type="button" className="underline" onClick={() => cloudDrafts.resolve(row, 'local')}>用本机稿覆盖云端</button>
                        ) : null}
                      </> : (
                        <button type="button" className="underline" onClick={() => void cloudDrafts.process(row)}>重试同步草稿</button>
                      )}
                    </div>
                  </div>
                )) : null}

                {ordering && reference && selfReview && delivered ? (
                  <section aria-label="排序自评" className="space-y-2 rounded-xl border border-[var(--border-hairline)] p-4">
                    <p className="font-medium">参考顺序</p>
                    <RichMarkdown source={formatQuestionAnswers(reference, {
                      labels: { item: id => ordering.orderingItems?.find(candidate => candidate.id === id)?.text ?? id },
                    })} />
                    {selfReview.selfReview ? <p role="status">已自评 {selfReview.selfReview.verdict === 'correct' ? '正确' : '错误'}</p> : null}
                    {selfReview.selfReviewAllowed && nodeView.allowedCommands.includes('record_verdict') ? (
                      <div className="flex flex-wrap gap-2">
                        {(['correct', 'incorrect'] as const).map(outcome => {
                          const key = 'ordering-self:' + nodeSpec.nodeId;
                          const revision = selfReview.selfReview?.revision ?? 0;
                          return (
                            <button key={outcome} type="button" disabled={pendingKeys.has(key)}
                              className="min-h-11 rounded-lg border border-[var(--border-control)] px-3 text-sm focus-visible:outline-2"
                              onClick={() => void saveOrderingReview(nodeSpec.nodeId, {
                                scope: 'slot', deliveryId: delivered.factId, slotId: primarySlot.slotId, unitId: 'auto_' + primarySlot.slotId,
                              }, revision, outcome)}>
                              {outcome === 'correct' ? '自评正确' : '自评错误'}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </section>
                ) : null}

                {/* Kernel-Projected Feedback & Reference Comparison */}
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
                      const entry = nodeView.attempts?.at(-1)?.deliveries.slice().reverse()
                        .flatMap(delivery => delivery.entries).find(candidate => candidate.slotId === primarySlot.slotId);
                      const payload = entry?.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry?.payload;
                      const matching = readMatchingInput(primaryItem, nodeSpec.materialRefs, publicItems);
                      const orderingItems = readOrderingInput(primaryItem)?.orderingItems;
                      const labels = {
                        slot: (id: string) => {
                          const slot = matching?.slots.find(candidate => candidate.id === id);
                          return slot ? `第 ${slot.ordinal} 空` : id;
                        },
                        option: (id: string) => matching?.pool.options.find(candidate => candidate.id === id)?.text ?? id,
                        item: (id: string) => orderingItems?.find(candidate => candidate.id === id)?.text ?? id,
                      };
                      const studentDisplay = payload?.kind === 'scalar'
                        ? formatFeedbackAssetMarkdown(payload.value, labels).trim() || '未作答'
                        : payload?.kind === 'artifact_ref' ? '手写作答' : '未作答';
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
                                  <RichMarkdown source={formatFeedbackAssetMarkdown(refEntry[1], labels)} />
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

                {/* Question Action Bar */}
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
                          : canAmend && nodeView.currentOpenAttemptId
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
                  className="min-w-0 space-y-3 rounded-xl border border-[var(--border-hairline)] bg-card p-5 text-sm leading-[1.75] shadow-[var(--card-shadow)] lg:sticky lg:top-18 lg:max-h-[calc(100dvh-6rem)] lg:overflow-y-auto"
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
                    if (!item) return null;
                    const material = SHARED_BLOCK_REGISTRY.render({
                      item,
                      mode: readOnly ? 'readonly' : 'interactive',
                    });
                    if (!matCtrl) {
                      return (
                        <BlockHost key={matKey} itemId={item.itemId} itemVersion={item.version}>
                          {material}
                        </BlockHost>
                      );
                    }
                    return (
                      <div key={matKey} className="space-y-2.5">
                        <KernelMaterialInkToolbar
                          controller={matCtrl}
                          captureActive={captureActive}
                          onToggleCapture={() =>
                            setActiveMaterialCaptureKey((prev) => prev === matKey ? null : matKey)
                          }
                          readOnly={readOnly}
                          hidden={!readOnly && toolMode === 'hidden'}
                        />
                        <KernelMaterialInkFrame controller={matCtrl}>
                          <BlockHost
                            itemId={item.itemId}
                            itemVersion={item.version}
                            renderOverlay={(surface) => (
                              <KernelMaterialInkOverlay
                                controller={matCtrl}
                                captureActive={captureActive}
                                readOnly={readOnly}
                                surface={surface}
                              />
                            )}
                          >
                            {material}
                          </BlockHost>
                        </KernelMaterialInkFrame>
                      </div>
                    );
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
