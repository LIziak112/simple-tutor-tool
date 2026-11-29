/**
 * OwnClass v3 Student Attempt Workspace (Hardened Editorial UI + Pluggable Slot Inputs + Dynamic Tool Mounts)
 *
 * Hardened (Subagent #7 Remediation):
 * - Preserves custom `toolPlacement` overrides across all registered tools when toggling `toolMode`.
 * - Calls `toolController.resetAll()` on `runId` transition and when switching `toolMode` to `'hidden'`.
 * - Synchronous `inFlightLocksRef` mutex prevents rapid double-submits.
 * - Hydrates `scalarDrafts` from latest `view` deliveries without overwriting user edits or wiping on parent re-renders.
 * - Full WAI-ARIA landmarks (`<nav>`, `role="group"`, `aria-pressed`, `aria-current`, `role="alert"`).
 * - Computes `focusedCanWrite` for `pageHeaderContext.readOnly` and supports `exactOptionalPropertyTypes`.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import type {
  ArtifactRef,
  NamespaceId,
  NodeId,
  OperationId,
  PrincipalId,
  ProjectedView,
  RunId,
  SlotDeliveryEntry,
} from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import {
  ToolActivationController,
  parseQuestionSlotMeta,
  type ToolPlacementConfig,
  type ToolPlacementOverride,
} from '@ownclass/web-sdk';
import { serializeKernelInkDoc, type KernelInkDoc } from './KernelInkPad.js';
import {
  createReactBlockRegistry,
  createReactToolMountRegistry,
  type KernelToolExtra,
} from './react-registries.js';
import { createReactSlotInputRegistry } from './slot-input-renderers.js';
import { ToolMountHost, ToolSurfaceHost } from './ToolMountHost.js';
import { HostFrozenSubmissionQueue, HostProjectionGate, makeHostProjectionContext } from './host-projection-gate.js';
import { SelectionTutorPopover } from '@/components/patterns/SelectionTutorPopover';
import { BlockHost } from './BlockHost.js';

export interface KernelAttemptWorkspaceProps {
  readonly runId: RunId;
  readonly namespaceId?: NamespaceId | undefined;
  readonly principalId?: PrincipalId | undefined;
  readonly authContextEpoch?: number | undefined;
  readonly spec: PublicRunSpec;
  readonly publicItems: ReadonlyMap<string, RunBootstrapData['publicItems'][number]>;
  readonly client: OwnClassKernelClient;
  readonly toolPlacement?: ToolPlacementConfig | undefined;
  readonly readOnly?: boolean | undefined;
  readonly initialView?: ProjectedView | undefined;
  readonly onCommandComplete?: (() => void) | undefined;
}

type ToolPresetMode = 'block-header' | 'page-header' | 'hidden';

const SHARED_BLOCK_REGISTRY = createReactBlockRegistry();
const SHARED_TOOL_REGISTRY = createReactToolMountRegistry();
const SHARED_SLOT_INPUT_REGISTRY = createReactSlotInputRegistry();

function makeStableOpId(prefix: string): OperationId {
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}` as OperationId;
}

function formatOutcomeBadge(outcome: unknown): { readonly label: string; readonly tone: string } | null {
  if (outcome === 'correct') {
    return { label: '回答正确', tone: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' };
  }
  if (outcome === 'incorrect') {
    return { label: '需要订正', tone: 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300' };
  }
  if (typeof outcome === 'string' && outcome.length > 0) {
    return { label: outcome, tone: 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300' };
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
        const payload = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
        if (payload?.kind === 'scalar' && payload.value !== undefined && payload.value !== null) {
          seeded[key] = String(payload.value);
        }
      }
    }
  }
  return seeded;
}

export function KernelAttemptWorkspace({
  runId,
  namespaceId,
  principalId,
  authContextEpoch,
  spec,
  publicItems,
  client,
  toolPlacement,
  readOnly = false,
  initialView,
  onCommandComplete,
}: KernelAttemptWorkspaceProps) {
  const [view, setView] = useState<ProjectedView | null>(() => (initialView?.runId === runId ? initialView : null));
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const inFlightLocksRef = useRef<Set<string>>(new Set());
  const pendingOpIds = useRef<Map<string, OperationId>>(new Map());
  const projectionGateRef = useRef<HostProjectionGate>(new HostProjectionGate());
  const frozenQueueRef = useRef<HostFrozenSubmissionQueue>(new HostFrozenSubmissionQueue());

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
  const [activeNodeId, setActiveNodeId] = useState<NodeId | undefined>(() => spec.nodes[0]?.nodeId);
  const mainColumnRef = useRef<HTMLElement>(null);
  const [quotedExcerpt, setQuotedExcerpt] = useState<{ readonly nodeId: NodeId; readonly text: string } | null>(null);
  const [companionDrafts, setCompanionDrafts] = useState<Record<string, { readonly text: string; readonly seq: number }>>({});
  const companionSeqRef = useRef(0);
  const [toolMode, setToolMode] = useState<ToolPresetMode>(() => inferInitialToolMode(toolPlacement));

  const toolController = useMemo(() => new ToolActivationController(SHARED_TOOL_REGISTRY), []);
  const registeredToolIds = useMemo(() => SHARED_TOOL_REGISTRY.listAll().map((t) => t.toolId), []);
  const effectivePlacement = useMemo(
    () => buildToolPlacement(toolPlacement, toolMode, registeredToolIds),
    [registeredToolIds, toolMode, toolPlacement]
  );

  // Reset per-run/per-principal local state whenever context identity transitions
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
      setScalarDrafts(extractScalarDraftsFromView(initialView));
    } else {
      setView(null);
      setScalarDrafts({});
    }
  }, [contextIdentity, initialView, runId, spec.nodes, toolController]);

  // Fetch view if not already supplied via initialView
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
      const existingPlan = frozenQueueRef.current.getPlan(lockKey);
      if (existingPlan.mode === 'replay_existing_frozen') {
        const replayRes = await client.executeCommand(capturedRunId, existingPlan.record.command);
        if (activeRunIdRef.current !== capturedRunId) return;
        if (replayRes.ok) {
          frozenQueueRef.current.clearCommitted(lockKey, existingPlan.record.operationId);
          pendingOpIds.current.delete(lockKey);
          acceptServerProjection(replayRes.value.view);
          onCommandComplete?.();
        } else {
          if (!replayRes.error.retryable) {
            frozenQueueRef.current.clearCommitted(lockKey, existingPlan.record.operationId);
            pendingOpIds.current.delete(lockKey);
          }
          setErrorMsg(replayRes.error.message);
        }
        return;
      }

      let primaryFrozenRef: ArtifactRef | undefined;
      const entries: SlotDeliveryEntry[] = [];
      for (const slot of nodeSpec.slots) {
        const draftKey = `${nodeId}:${slot.slotId}`;
        const inkDoc = inkDrafts[draftKey];
        const acceptsInk = slot.artifactDriverId === 'ownclass.ink' && slot.acceptKinds.includes('artifact_ref');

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
          const val = scalarDrafts[draftKey] ?? '';
          entries.push({ slotId: slot.slotId, payload: { kind: 'scalar', value: val } });
        }
      }

      if (entries.length === 0) {
        setErrorMsg('请先填写答案或完成手写作答后再提交。');
        return;
      }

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
            : ({ mode: 'start_new', expectedAttemptCount: nodeView.attempts?.length ?? 0 } as const),
        entries,
      };
      frozenQueueRef.current.stageFrozenSubmission({
        scopeKey: lockKey,
        operationId: opId,
        ...(primaryFrozenRef ? { frozenArtifactRef: primaryFrozenRef } : {}),
        command: submitCmd,
        nowMs: Date.now(),
      });
      const res = await client.executeCommand(capturedRunId, submitCmd);

      if (activeRunIdRef.current !== capturedRunId) return;
      if (res.ok) {
        frozenQueueRef.current.clearCommitted(lockKey, opId);
        pendingOpIds.current.delete(lockKey);
        acceptServerProjection(res.value.view);
        onCommandComplete?.();
      } else {
        if (!res.error.retryable) {
          frozenQueueRef.current.clearCommitted(lockKey, opId);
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
      <div className="mx-auto flex min-h-[60vh] max-w-3xl items-center justify-center p-8 text-sm text-muted-foreground">
        {errorMsg ? `加载失败：${errorMsg}` : '正在加载作答工作区…'}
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
    focusedSpec?.slots.find((s) => s.artifactDriverId === 'ownclass.ink')?.slotId ?? focusedSpec?.slots[0]?.slotId;
  const focusedInkKey = focusedSpec && focusedInkSlotId ? `${focusedSpec.nodeId}:${focusedInkSlotId}` : undefined;

  const pageHeaderContext = {
    scopeKey: focusedSpec?.nodeId ?? 'page',
    ...(focusedSpec ? { nodeId: focusedSpec.nodeId, companionDraft: companionDrafts[focusedSpec.nodeId] } : {}),
    slotDriverIds: focusedSpec
      ? focusedSpec.slots.map((s) => s.artifactDriverId).filter((d): d is string => typeof d === 'string')
      : [],
    readOnly: readOnly || !focusedCanWrite,
    role: 'student' as const,
  };
  const pageHeaderExtra: KernelToolExtra = {
    runId,
    client,
    ...(focusedSpec ? { nodeId: focusedSpec.nodeId } : {}),
    ...(focusedInkKey && inkDrafts[focusedInkKey] ? { initialInkDoc: inkDrafts[focusedInkKey] } : {}),
    ...(focusedInkKey
      ? { onInkChange: (doc: KernelInkDoc) => setInkDrafts((prev) => ({ ...prev, [focusedInkKey]: doc })) }
      : {}),
  };

  return (
    <div className="space-y-5">
      {/* Sticky Frosted Workspace Topbar */}
      <header className="rounded-xl border border-border bg-card shadow-[0_1px_2px_rgba(0,0,0,0.03)]">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex w-full min-w-0 max-w-full items-center gap-3 sm:w-auto sm:flex-1">
            <Link
              to="/s/home"
              className="shrink-0 whitespace-nowrap rounded-lg border border-border/80 px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              ← 返回首页
            </Link>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h1 className="whitespace-nowrap text-sm font-semibold tracking-tight sm:text-base">作答工作区</h1>
                <span className="min-w-0 max-w-full break-all rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                  {spec.specId}@{spec.version}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                <span>进度 {submittedCount} / {spec.nodes.length}</span>
                {view.summary ? (
                  <span className="font-medium text-foreground">
                    · 达标题数 {view.summary.numerator} / {view.summary.denominator}
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            {/* User-controllable Dynamic Tool Anchor Switcher */}
            <div
              role="group"
              aria-label="工具栏位置"
              className="inline-flex items-center rounded-lg border border-border/80 bg-muted/40 p-0.5 text-[11px]"
            >
              {(
                [
                  ['block-header', '题头工具'],
                  ['page-header', '顶栏工具'],
                  ['hidden', '隐藏工具'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={toolMode === mode}
                  onClick={() => handleToolModeChange(mode)}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                    toolMode === mode
                      ? 'bg-background text-foreground shadow-xs'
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
        </div>
      </header>

      <div className="lg:grid lg:grid-cols-[224px_minmax(0,1fr)] lg:items-start lg:gap-6">
        {/* Left Sticky Question Navigator Rail */}
        <aside className="mb-6 lg:sticky lg:top-20 lg:mb-0">
          <nav
            aria-label="题目导航"
            className="rounded-2xl border border-border/80 bg-card p-4 shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="text-xs font-semibold tracking-wide text-muted-foreground">题目导航</span>
              <span className="text-[11px] text-muted-foreground tabular-nums">
                {submittedCount}/{spec.nodes.length}
              </span>
            </div>
            <div className="grid grid-cols-5 gap-2 lg:grid-cols-4">
              {spec.nodes.map((nodeSpec, idx) => {
                const nv = view.nodes?.[nodeSpec.nodeId];
                const outcome = nv?.feedback?.verdictFields?.outcome;
                const hasSub = (nv?.attempts?.at(-1)?.deliveries?.length ?? 0) > 0;
                const isFocused = focusedSpec?.nodeId === nodeSpec.nodeId;
                const statusText =
                  outcome === 'correct'
                    ? '回答正确'
                    : outcome === 'incorrect'
                      ? '待订正'
                      : hasSub
                        ? '已提交'
                        : '未作答';
                const tone =
                  outcome === 'correct'
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : outcome === 'incorrect'
                      ? 'border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                      : hasSub
                        ? 'border-primary/40 bg-primary/10 text-primary'
                        : 'border-border/80 bg-background text-muted-foreground hover:border-foreground/30 hover:text-foreground';
                return (
                  <a
                    key={nodeSpec.nodeId}
                    href={`#node-${nodeSpec.nodeId}`}
                    aria-label={`第 ${idx + 1} 题（${statusText}）`}
                    aria-current={isFocused ? 'location' : undefined}
                    onClick={() => setActiveNodeId(nodeSpec.nodeId)}
                    className={`flex h-9 items-center justify-center rounded-lg border text-xs font-semibold tabular-nums transition-all ${tone} ${
                      isFocused ? 'ring-2 ring-primary/40 ring-offset-1 ring-offset-card' : ''
                    }`}
                  >
                    {String(idx + 1).padStart(2, '0')}
                  </a>
                );
              })}
            </div>
            <div className="mt-4 flex flex-wrap gap-x-3 gap-y-1.5 border-t border-border/60 pt-3 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="h-2 w-2 rounded-full bg-emerald-500" />正确</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="h-2 w-2 rounded-full bg-rose-500" />待订正</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="h-2 w-2 rounded-full bg-primary" />已交</span>
              <span className="inline-flex items-center gap-1"><i aria-hidden="true" className="h-2 w-2 rounded-full bg-border" />未做</span>
            </div>
          </nav>
        </aside>

        {/* Main Reading & Answering Column */}
        <main ref={mainColumnRef} className="space-y-6">
          {quotedExcerpt ? (
            <div
              role="region"
              aria-label="旁路摘录提示"
              className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3 text-xs leading-relaxed"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-semibold text-primary">
                  已摘录题面片段（可对照下方提示或手写演算）
                </p>
                <blockquote className="border-l-2 border-primary/40 pl-2.5 text-muted-foreground">
                  {quotedExcerpt.text}
                </blockquote>
              </div>
              <button
                type="button"
                onClick={() => setQuotedExcerpt(null)}
                className="min-h-8 rounded-lg border border-border bg-card px-2.5 text-xs text-muted-foreground hover:text-foreground"
              >
                收起摘录
              </button>
            </div>
          ) : null}
          {errorMsg ? (
            <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
              {errorMsg}
            </div>
          ) : null}

          {spec.nodes.map((nodeSpec, idx) => {
            const nodeView = view.nodes?.[nodeSpec.nodeId];
            if (!nodeView) return null;
            const primarySlot = nodeSpec.slots[0];
            if (!primarySlot) return null;
            const primaryItem = primarySlot.itemRef
              ? publicItems.get(`${primarySlot.itemRef.itemId}@${primarySlot.itemRef.version}`)
              : undefined;
            const meta = parseQuestionSlotMeta(primaryItem);
            const inkSlot = nodeSpec.slots.find((s) => s.artifactDriverId === 'ownclass.ink') ?? primarySlot;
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
              nodeId: nodeSpec.nodeId,
              initialInkDoc: inkDrafts[inkDraftKey],
              companionDraft: companionDrafts[nodeSpec.nodeId],
              onInkChange: (doc) => setInkDrafts((prev) => ({ ...prev, [inkDraftKey]: doc })),
            };

            // Strip duplicate options list from stem display when interactive option cards will render below
            const hasOptionCards =
              (meta.questionType === 'choice' ||
                meta.questionType === 'single-choice' ||
                meta.questionType === 'multi' ||
                meta.questionType === 'multi-choice' ||
                meta.questionType === 'multiple-choice') &&
              meta.options.length > 0;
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

            return (
              <section
                id={`node-${nodeSpec.nodeId}`}
                data-question-id={nodeSpec.nodeId}
                key={nodeSpec.nodeId}
                onFocusCapture={() => setActiveNodeId(nodeSpec.nodeId)}
                onClick={() => setActiveNodeId(nodeSpec.nodeId)}
                className={`scroll-mt-24 space-y-5 rounded-2xl border bg-card p-6 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-all ${
                  isFocused ? 'border-primary/40 ring-1 ring-primary/15' : 'border-border/80'
                }`}
              >
                {/* Question Card Header */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 pb-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex h-7 min-w-[28px] items-center justify-center rounded-lg bg-foreground px-2 text-xs font-semibold text-background tabular-nums">
                      {String(idx + 1).padStart(2, '0')}
                    </span>
                    <span className="rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                      {meta.questionType}
                    </span>
                    {meta.difficulty !== undefined ? (
                      <span className="rounded-md bg-muted/70 px-2 py-0.5 text-[11px] text-muted-foreground">
                        难度 {meta.difficulty}
                      </span>
                    ) : null}
                    {meta.knowledge.slice(0, 3).map((tag) => (
                      <span
                        key={tag}
                        className="rounded-md border border-border/70 px-2 py-0.5 text-[11px] text-muted-foreground"
                      >
                        {tag}
                      </span>
                    ))}
                    {outcomeBadge ? (
                      <span className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${outcomeBadge.tone}`}>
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

                {/* Associated Reading Materials (wrapped in Plane 3 BlockHost) */}
                {nodeSpec.materialRefs.length > 0 ? (
                  <div className="space-y-3 rounded-xl border-l-2 border-primary/50 bg-muted/30 px-4 py-3.5 text-sm leading-relaxed">
                    {nodeSpec.materialRefs.map((mref) => {
                      const item = publicItems.get(`${mref.itemId}@${mref.version}`);
                      return item ? (
                        <BlockHost
                          key={`${mref.itemId}@${mref.version}`}
                          itemId={item.itemId}
                          itemVersion={item.version}
                        >
                          {SHARED_BLOCK_REGISTRY.render({ item, mode: readOnly ? 'readonly' : 'interactive' })}
                        </BlockHost>
                      ) : null;
                    })}
                  </div>
                ) : null}

                {/* Primary Question Stem (wrapped in Plane 3 BlockHost) */}
                {stemItem ? (
                  <BlockHost
                    itemId={stemItem.itemId}
                    itemVersion={stemItem.version}
                    className="relative text-[15px] leading-relaxed text-foreground"
                  >
                    {SHARED_BLOCK_REGISTRY.render({ item: stemItem, mode: readOnly ? 'readonly' : 'interactive' })}
                  </BlockHost>
                ) : null}

                {/* Floating / Overlay Tool Surface (e.g., Annotation Panel) */}
                <ToolSurfaceHost<KernelToolExtra>
                  mount="block-overlay"
                  registry={SHARED_TOOL_REGISTRY}
                  controller={toolController}
                  placement={effectivePlacement}
                  context={toolCtx}
                  extra={toolExtra}
                />

                {/* Pluggable Slot Inputs */}
                <div className="space-y-4 pt-1">
                  {nodeSpec.slots
                    .filter((s) => s.acceptKinds.includes('scalar'))
                    .map((slot) => {
                      const draftKey = `${nodeSpec.nodeId}:${slot.slotId}`;
                      const slotItem = slot.itemRef
                        ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`)
                        : primaryItem;
                      const slotMeta = parseQuestionSlotMeta(slotItem);
                      return (
                        <div key={slot.slotId}>
                          {SHARED_SLOT_INPUT_REGISTRY.render({
                            nodeId: nodeSpec.nodeId,
                            slot,
                            item: slotItem,
                            meta: slotMeta,
                            value: scalarDrafts[draftKey] ?? '',
                            disabled: !canWrite,
                            onChange: (nextVal) => setScalarDrafts((prev) => ({ ...prev, [draftKey]: nextVal })),
                          })}
                        </div>
                      );
                    })}

                  {/* Inline Tool Surface (e.g., InkPad / Excalidraw Canvas) */}
                  <ToolSurfaceHost<KernelToolExtra>
                    mount="slot-inline"
                    registry={SHARED_TOOL_REGISTRY}
                    controller={toolController}
                    placement={effectivePlacement}
                    context={toolCtx}
                    extra={toolExtra}
                  />
                </div>

                {/* Kernel-Projected Feedback & Unlocked Hints */}
                {nodeView.feedback ? (
                  <div className="space-y-1.5 rounded-xl border border-border/70 bg-muted/35 p-4 text-xs leading-relaxed">
                    {nodeView.feedback.verdictFields?.outcome ? (
                      <div className="font-semibold text-foreground">
                        判定结果：{String(nodeView.feedback.verdictFields.outcome)}
                      </div>
                    ) : null}
                    {nodeView.feedback.assets
                      ? Object.entries(nodeView.feedback.assets).map(([k, v]) => (
                          <div key={k} className="text-muted-foreground">
                            <span className="font-medium text-foreground">{k}：</span>
                            <span>{typeof v === 'string' ? v : JSON.stringify(v)}</span>
                          </div>
                        ))
                      : null}
                  </div>
                ) : null}

                {/* Action Bar */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-4">
                  <div className="text-[11px] text-muted-foreground">
                    {canWrite ? '支持反复修订，提交后由内核即时判分或进入教师批改' : '本题当前为只读状态'}
                  </div>
                  <div className="flex items-center gap-2.5">
                    {canHint ? (
                      <button
                        type="button"
                        disabled={pendingKeys.has(`hint:${nodeSpec.nodeId}`)}
                        onClick={() => void handleRequestHint(nodeSpec.nodeId)}
                        className="min-h-[44px] rounded-xl border border-border/80 bg-background px-4 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                      >
                        查看下一条提示
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={!canWrite || pendingKeys.has(`submit:${nodeSpec.nodeId}`)}
                      onClick={() => void handleSubmitOrAmendNode(nodeSpec)}
                      className="min-h-[44px] rounded-xl bg-primary px-5 text-xs font-semibold text-primary-foreground shadow-xs transition-opacity hover:opacity-95 disabled:opacity-50"
                    >
                      {pendingKeys.has(`submit:${nodeSpec.nodeId}`)
                        ? '提交中…'
                        : !canSubmit && canAmend
                          ? '提交修订'
                          : '提交本题'}
                    </button>
                  </div>
                </div>
              </section>
            );
          })}
          <SelectionTutorPopover
            containerRef={mainColumnRef}
            disabled={readOnly}
            allowAskTutor={
              !readOnly &&
              toolMode !== 'hidden' &&
              effectivePlacement['ownclass.ai_companion']?.enabled !== false
            }
            onAskTutor={({ selectedText, questionId }) => {
              const targetNode = (questionId as NodeId | undefined) ?? activeNodeId ?? spec.nodes[0]?.nodeId;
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
    </div>
  );
}
