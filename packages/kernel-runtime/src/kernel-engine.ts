/**
 * Layer 1 Transactional KernelEngine (v2.7 Phase 4)
 *
 * Implements:
 * - Single-process StartupExclusiveLock + SingleWriterQueue (withRunWriteLock)
 * - 19-Capability Guard + Namespace Isolation
 * - Dual-domain idempotency (startRun includes actor.learnerId; executeCommand re-projects with latest grant)
 * - Unforgeable isSelfAuthored via actorOpaqueId indirection (principal_bindings)
 * - Single-source revoke pre-lookup (prevents cross-lane spoofing)
 * - Cross-run reuse_delivery frozenPayload snapshot
 * - Independent recordTelemetry fast path (physically isolated from facts & outbox)
 * - Separate deadlineRevision vs policyRevision
 */
import type {
  ActorContext,
  ActorOpaqueId,
  ArtifactDriver,
  AttemptAnchor,
  AttemptId,
  Clock,
  CohortId,
  CohortSummary,
  CompiledSpec,
  ContentItem,
  CustomPolicyPlugin,
  DeliveryFact,
  DeliveryId,
  DirectDeliveryPayload,
  EvaluatorDriver,
  Fact,
  FactId,
  FactSnapshot,
  Guard,
  HostAnchor,
  KernelCommand,
  KernelEngine,
  KernelErrorCode,
  KernelGrant,
  NamespaceId,
  NodeId,
  ObjectiveId,
  ObservationFact,
  ObservationType,
  OperationId,
  OutboxEntry,
  PolicyBundle,
  PrincipalId,
  ProjectedView,
  PublicContentItem,
  Result,
  RollupPolicyConfig,
  RunAnchor,
  RunId,
  SlotDeliveryEntry,
  SpecDocument,
  SpecId,
  StartRunSpecInput,
  TelemetryEventInput,
  VerdictFact,
  VerdictOutcome,
  VerdictTarget,
} from '@learning-kernel/core';
import {
  DefaultProjectionPolicy,
  DefaultRollupPolicy,
  DefaultSpecCompiler,
  DefaultTransitionPolicy,
  computeJcsDigest,
  isFeedbackReleased,
  mergePolicyBundle,
} from '@learning-kernel/core';
import { SingleWriterQueue, StartupExclusiveLock } from './write-lock.js';

function err<T>(
  code: KernelErrorCode,
  message: string,
  retryable = false,
  details?: Readonly<Record<string, unknown>>
): Result<T> {
  return {
    ok: false,
    error: { code, message, retryable, ...(details !== undefined ? { details } : {}) },
  };
}

function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

function stripRestrictedAssets(item: ContentItem): PublicContentItem {
  const { restrictedAssets: _removed, ...pub } = item;
  return pub;
}

function targetKey(t: VerdictTarget): string {
  if (t.scope === 'slot') {
    return JSON.stringify(['slot', t.deliveryId, t.slotId, t.unitId, t.objectiveId ?? null]);
  }
  return JSON.stringify(['attempt_joint', t.attemptId, t.deliveryWatermarkRunSeq, t.unitId, t.objectiveId ?? null]);
}

export interface KernelEngineOptions {
  readonly restoreIncarnation?: number;
  readonly useIncarnationPrefix?: boolean;
  readonly databasePath?: string;
  readonly clock: Clock;
  readonly guard: Guard;
  readonly artifactDrivers?: ReadonlyMap<string, ArtifactDriver>;
  readonly evaluatorDrivers?: ReadonlyMap<string, EvaluatorDriver>;
  readonly policyPlugins?: ReadonlyMap<string, CustomPolicyPlugin>;
}

/**
 * In-process transactional state backing that mirrors the exact SQLite schema constraints
 * (UNIQUE(run_id, run_seq), UNIQUE(run_id, node_id, sequence), principal_bindings, telemetry_events, outbox).
 */
export class TransactionalKernelEngine implements KernelEngine {
  private readonly clock: Clock;
  private readonly guard: Guard;
  private readonly writeQueue = new SingleWriterQueue();
  private readonly startupLock: StartupExclusiveLock | undefined;
  private readonly artifactDrivers: ReadonlyMap<string, ArtifactDriver>;
  private readonly evaluatorDrivers: ReadonlyMap<string, EvaluatorDriver>;
  private readonly policyPlugins: ReadonlyMap<string, CustomPolicyPlugin>;
  private readonly rollupPolicy: DefaultRollupPolicy;
  private readonly transitionPolicy: DefaultTransitionPolicy;
  private readonly projectionPolicy = new DefaultProjectionPolicy();

  // Normalized tables mirroring schema.sql
  private readonly contentItems = new Map<string, ContentItem>();
  private readonly compiledSpecs = new Map<string, CompiledSpec>();
  private readonly principalBindings = new Map<string, ActorOpaqueId>(); // `${ns}|${principalId}` -> opaqueId
  private readonly runs = new Map<RunId, { anchor: RunAnchor; nextRunSeq: number; status: 'active' | 'settled' | 'erasing' }>();
  private readonly attemptsByRun = new Map<RunId, AttemptAnchor[]>();
  private readonly factsByRun = new Map<RunId, Fact[]>();
  private readonly factById = new Map<FactId, Fact>();
  private readonly pendingEvals = new Map<RunId, Set<DeliveryId>>();
  private readonly startRunIdem = new Map<string, { payloadHash: string; runId: RunId }>();
  private readonly cmdIdem = new Map<string, { payloadHash: string; factId: FactId }>();
  private readonly outbox: { seq: number; entry: OutboxEntry }[] = [];
  private readonly telemetryEvents: {
    namespaceId: NamespaceId;
    runId: RunId;
    nodeId?: NodeId;
    eventType: string;
    clientAt: string;
    recordedAt: string;
    payload: Readonly<Record<string, unknown>>;
  }[] = [];
  private readonly wakeupHandlers = new Set<{
    readonly namespaces: ReadonlySet<NamespaceId>;
    readonly handler: (cursor: string) => void;
  }>();
  private idCounter = 0;
  private restoreIncarnation = 1;
  private useIncarnationPrefix = false;
  private deferWakeups = 0;
  private committedOutboxSeq: number | undefined;
  private pendingWakeups: { ns: NamespaceId; cursor: string }[] = [];
  private outboxSeqCounter = 0;

  constructor(options: KernelEngineOptions) {
    this.clock = options.clock;
    this.restoreIncarnation = options.restoreIncarnation ?? 1;
    this.useIncarnationPrefix = options.useIncarnationPrefix ?? (this.restoreIncarnation > 1);
    this.guard = options.guard;
    this.artifactDrivers = options.artifactDrivers ?? new Map();
    this.evaluatorDrivers = options.evaluatorDrivers ?? new Map();
    this.policyPlugins = options.policyPlugins ?? new Map();
    this.rollupPolicy = new DefaultRollupPolicy(this.policyPlugins);
    this.transitionPolicy = new DefaultTransitionPolicy(this.policyPlugins);

    if (options.databasePath) {
      this.startupLock = new StartupExclusiveLock(options.databasePath);
      const lockRes = this.startupLock.acquire(this.clock.nowIso());
      if (!lockRes.ok) {
        throw new Error(lockRes.message);
      }
    }
  }

  close(): void {
    this.startupLock?.release();
  }

  /** Internal Layer 1 hooks for V2RuntimeSubsystems (never exposed to Layer 0 or external callers). */
  _nowIso(): string {
    return this.clock.nowIso();
  }

  _withWriteLock<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    return this.writeQueue.withRunWriteLock(key, fn);
  }

  _withSyncWriteLock<T>(fn: () => T): T {
    return this.writeQueue.withSyncWriteLock(fn);
  }

  _hasActiveRun(runId: RunId): boolean {
    const r = this.runs.get(runId);
    return Boolean(r && r.status === 'active');
  }

  _hasRecordedOperation(runId: RunId, operationId: OperationId): boolean {
    return this.cmdIdem.has(`${runId}|${operationId}`);
  }

  _markDeliveryPending(runId: RunId, deliveryId: DeliveryId, pending: boolean): void {
    const set = this.pendingEvals.get(runId);
    if (!set) return;
    if (pending) set.add(deliveryId);
    else set.delete(deliveryId);
  }

  _appendSystemVerdict(input: {
    readonly runId: RunId;
    readonly operationId: OperationId;
    readonly target: VerdictTarget;
    readonly lane: string;
    readonly outcome: VerdictFact['outcome'];
    readonly score?: number;
    readonly grade?: string;
    readonly diagnosticTags?: readonly string[];
    readonly rationale?: string;
    readonly executionId: string;
    readonly producer: { readonly driverId: string; readonly driverVersion: string };
  }): VerdictFact {
    const runRec = this.runs.get(input.runId)!;
    const tKey = targetKey(input.target);
    const existingFacts = (this.factsByRun.get(input.runId) ?? []).filter(
      (f): f is VerdictFact => f.kind === 'verdict' && targetKey(f.target) === tKey
    );
    const latestCas = existingFacts.reduce((m, f) => Math.max(m, f.casRevision), 0);
    const sysOpaque = this.getOrCreateOpaqueId(runRec.anchor.namespaceId, 'system_worker' as PrincipalId);
    const fact: VerdictFact = {
      envelopeVersion: 1,
      payloadVersion: 1,
      factId: this.nextId('vrd') as FactId,
      runSeq: runRec.nextRunSeq++,
      runId: input.runId,
      operationId: input.operationId,
      payloadHash: computeJcsDigest(input),
      actorOpaqueId: sysOpaque,
      actorKind: 'system',
      recordedAt: this.clock.nowIso(),
      kind: 'verdict',
      target: input.target,
      lane: input.lane,
      isSelfAuthored: false,
      action: 'assert',
      casRevision: latestCas + 1,
      expectedRevision: latestCas === 0 ? 'append_only' : latestCas,
      executionId: input.executionId,
      producer: input.producer,
      ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
      ...(input.score !== undefined ? { score: input.score } : {}),
      ...(input.grade !== undefined ? { grade: input.grade } : {}),
      ...(input.diagnosticTags ? { diagnosticTags: input.diagnosticTags } : {}),
      ...(input.rationale ? { rationale: input.rationale } : {}),
    };
    this.factsByRun.get(input.runId)!.push(fact);
    this.factById.set(fact.factId, fact);
    this.appendOutboxFact(runRec.anchor.namespaceId, fact);
    return fact;
  }

  _scanAndRecordExpiredDeadlines(): readonly { readonly runId: RunId; readonly deadlineRevision: number }[] {
    const fired: { runId: RunId; deadlineRevision: number }[] = [];
    const nowMs = Date.parse(this.clock.nowIso());
    for (const [runId, rec] of this.runs.entries()) {
      if (rec.status !== 'active') continue;
      if (rec.anchor.frozenPolicies.timing.mode !== 'hard_deadline') continue;
      const effIso =
        rec.anchor.runtimeOverrides.deadlineExtendedTo ??
        rec.anchor.frozenPolicies.timing.fixedDeadlineAt ??
        (rec.anchor.frozenPolicies.timing.limitSeconds
          ? new Date(Date.parse(rec.anchor.createdAt) + rec.anchor.frozenPolicies.timing.limitSeconds * 1000).toISOString()
          : undefined);
      if (!effIso) continue;
      const graceMs = (rec.anchor.frozenPolicies.timing.gracePeriodSeconds ?? 0) * 1000;
      if (nowMs < Date.parse(effIso) + graceMs) continue;

      // Strictly keyed on deadlineRevision (reviewReleased bumps policyRevision ONLY, never misfires!)
      const opId = `sys:deadline_expired:${runId}:${rec.anchor.deadlineRevision}` as OperationId;
      const idemKey = `${runId}|${opId}`;
      if (this.cmdIdem.has(idemKey)) continue;

      const sysOpaque = this.getOrCreateOpaqueId(rec.anchor.namespaceId, 'system_scanner' as PrincipalId);
      const obs: ObservationFact = {
        envelopeVersion: 1,
        payloadVersion: 1,
        factId: this.nextId('obs') as FactId,
        runSeq: rec.nextRunSeq++,
        runId,
        operationId: opId,
        payloadHash: computeJcsDigest({ runId, deadlineRevision: rec.anchor.deadlineRevision }),
        actorOpaqueId: sysOpaque,
        actorKind: 'system',
        recordedAt: this.clock.nowIso(),
        kind: 'observation',
        observationType: 'deadline_expired',
        meta: { deadlineRevision: rec.anchor.deadlineRevision, effectiveDeadline: effIso },
      };
      this.factsByRun.get(runId)!.push(obs);
      this.factById.set(obs.factId, obs);
      this.cmdIdem.set(idemKey, { payloadHash: obs.payloadHash, factId: obs.factId });
      this.appendOutboxFact(rec.anchor.namespaceId, obs);
      fired.push({ runId, deadlineRevision: rec.anchor.deadlineRevision });
    }
    return fired;
  }

  _markRunErasingStage1(
    namespaceId: NamespaceId,
    runId: RunId
  ): { readonly learnerId: PrincipalId; readonly cohortId?: CohortId } | undefined {
    const rec = this.runs.get(runId);
    if (!rec || rec.anchor.namespaceId !== namespaceId) return undefined;
    rec.status = 'erasing';
    return {
      learnerId: rec.anchor.learnerId,
      ...(rec.anchor.cohortId ? { cohortId: rec.anchor.cohortId } : {}),
    };
  }

  _eraseLearnerStage1(
    namespaceId: NamespaceId,
    learnerId: PrincipalId
  ): {
    readonly erasedRunIds: readonly RunId[];
    readonly affectedCohortIds: readonly CohortId[];
    readonly actorOpaqueId?: ActorOpaqueId;
  } {
    const erasedRunIds: RunId[] = [];
    const cohorts = new Set<CohortId>();
    for (const [rid, rec] of this.runs.entries()) {
      if (rec.anchor.namespaceId === namespaceId && rec.anchor.learnerId === learnerId) {
        rec.status = 'erasing';
        erasedRunIds.push(rid);
        if (rec.anchor.cohortId) cohorts.add(rec.anchor.cohortId);
      }
    }
    const key = `${namespaceId}|${learnerId}`;
    const actorOpaqueId = this.principalBindings.get(key);
    // O(1) Tombstone: remove principal -> opaqueId link in 1 map delete without scanning facts!
    this.principalBindings.delete(key);
    return {
      erasedRunIds,
      affectedCohortIds: [...cohorts],
      ...(actorOpaqueId ? { actorOpaqueId } : {}),
    };
  }

  _appendLifecycleOutbox(namespaceId: NamespaceId, event: import('@learning-kernel/core').LifecycleEvent): string {
    this.outboxSeqCounter += 1;
    const cursor = `seq:${this.outboxSeqCounter}`;
    const entry: OutboxEntry = {
      schemaVersion: 1,
      cursor,
      namespaceId,
      recordedAt: this.clock.nowIso(),
      kind: 'lifecycle',
      event,
    };
    this.outbox.push({ seq: this.outboxSeqCounter, entry });
    this.notifyOutbox(namespaceId, cursor);
    return cursor;
  }

  _purgeErasedRunStage2(runId: RunId, namespaceId = this.runs.get(runId)?.anchor.namespaceId): number {
    return this.purgeRunRows(new Set([runId]), namespaceId);
  }

  private purgeRunRows(runIds: ReadonlySet<string>, namespaceId?: NamespaceId): number {
    for (const runId of this.runs.keys()) {
      if (!runIds.has(runId)) continue;
      for (const fact of this.factsByRun.get(runId) ?? []) this.factById.delete(fact.factId);
      this.factsByRun.delete(runId);
      this.attemptsByRun.delete(runId);
      this.pendingEvals.delete(runId);
      this.runs.delete(runId);
    }
    for (const [key, entry] of this.startRunIdem) {
      if (!this.runs.has(entry.runId) && (!namespaceId || key.startsWith(`${namespaceId}|`))) this.startRunIdem.delete(key);
    }
    for (const key of this.cmdIdem.keys()) {
      if (runIds.has(key.slice(0, key.indexOf('|')))) this.cmdIdem.delete(key);
    }
    let nextTelemetry = 0;
    for (const event of this.telemetryEvents) {
      if (runIds.has(event.runId) && (!namespaceId || event.namespaceId === namespaceId)) continue;
      this.telemetryEvents[nextTelemetry++] = event;
    }
    this.telemetryEvents.length = nextTelemetry;

    let nextOutbox = 0;
    for (const item of this.outbox) {
      if (item.entry.kind === 'fact' && runIds.has(item.entry.fact.runId) && (!namespaceId || item.entry.namespaceId === namespaceId)) continue;
      this.outbox[nextOutbox++] = item;
    }
    const removed = this.outbox.length - nextOutbox;
    this.outbox.length = nextOutbox;
    return removed;
  }

  _settleRun(
    namespaceId: NamespaceId,
    runId: RunId
  ): Result<{ readonly settledAt: string; readonly summary: unknown }> {
    const rec = this.runs.get(runId);
    if (!rec || rec.anchor.namespaceId !== namespaceId || rec.status !== 'active') {
      return err('STATE_NOT_ALLOWED', 'Run is not active and cannot be settled.');
    }
    const { spec, snapshot, publicItems } = this.hydrateSnapshot(runId);
    const sysActor: ActorContext = {
      namespaceId,
      principalId: 'system_settler' as PrincipalId,
      principalKind: 'system',
      auditPurpose: 'settleRun',
    };
    const rollup = this.rollupPolicy.evaluateRun({ spec, publicItems, snapshot, actor: sysActor });
    const settledAt = this.clock.nowIso();
    rec.anchor = { ...rec.anchor, settledAt };
    rec.status = 'settled';
    return ok({ settledAt, summary: rollup });
  }

  _collectCohortStats(query: {
    readonly namespaceId: NamespaceId;
    readonly cohortId: CohortId;
    readonly specId: SpecId;
    readonly aggregationScope: 'exact_spec_version' | 'spec_major';
    readonly specVersionOrMajor: string;
    readonly maxDeadlineHoldbackHours?: number;
  }): {
    readonly resolvedLearners: number;
    readonly effectiveReleaseAt?: string;
    readonly latestCursor: string;
    readonly nodes: Record<
      NodeId,
      {
        readonly outcomeCounts: Record<VerdictOutcome, number>;
        readonly tagCounts: Record<string, number>;
      }
    >;
  } {
    const resolvedLearnersSet = new Set<PrincipalId>();
    const nodes: Record<
      NodeId,
      { readonly outcomeCounts: Record<VerdictOutcome, number>; readonly tagCounts: Record<string, number> }
    > = {} as never;
    let baseFixedDeadlineMs: number | undefined;
    let maxExtendedDeadlineMs: number | undefined;

    for (const [runId, rec] of this.runs.entries()) {
      if (rec.status === 'erasing') continue;
      const a = rec.anchor;
      if (a.namespaceId !== query.namespaceId || a.cohortId !== query.cohortId || a.specId !== query.specId) continue;
      if (query.aggregationScope === 'exact_spec_version') {
        if (a.specVersion !== query.specVersionOrMajor) continue;
      } else {
        const major = a.specVersion.split('.')[0];
        if (major !== query.specVersionOrMajor) continue;
      }

      if (a.frozenPolicies.timing.fixedDeadlineAt) {
        const ms = Date.parse(a.frozenPolicies.timing.fixedDeadlineAt);
        baseFixedDeadlineMs = baseFixedDeadlineMs === undefined ? ms : Math.max(baseFixedDeadlineMs, ms);
      }
      if (a.runtimeOverrides.deadlineExtendedTo) {
        const ms = Date.parse(a.runtimeOverrides.deadlineExtendedTo);
        maxExtendedDeadlineMs = maxExtendedDeadlineMs === undefined ? ms : Math.max(maxExtendedDeadlineMs, ms);
      }

      const { spec, snapshot, publicItems } = this.hydrateSnapshot(runId);
      const sysActor: ActorContext = {
        namespaceId: query.namespaceId,
        principalId: 'system_cohort' as PrincipalId,
        principalKind: 'system',
        auditPurpose: 'cohort',
      };
      const rollup = this.rollupPolicy.evaluateRun({ spec, publicItems, snapshot, actor: sysActor });
      const anyResolved = Object.values(rollup.nodes).some((nr) => nr.effective.status === 'resolved');
      if (!anyResolved) continue;
      resolvedLearnersSet.add(a.learnerId);

      for (const [nid, nr] of Object.entries(rollup.nodes) as [NodeId, typeof rollup.nodes[NodeId]][]) {
        if (nr.effective.status !== 'resolved' || !nr.effective.outcome) continue;
        const bucket = (nodes[nid] ??= {
          outcomeCounts: { correct: 0, incorrect: 0, partial: 0, incomplete: 0, uncertain: 0, unscorable: 0 },
          tagCounts: {},
        });
        const outcome = nr.effective.outcome;
        bucket.outcomeCounts[outcome] = (bucket.outcomeCounts[outcome] ?? 0) + 1;
        for (const t of nr.effective.diagnosticTags) {
          bucket.tagCounts[t] = (bucket.tagCounts[t] ?? 0) + 1;
        }
      }
    }

    let effectiveReleaseMs = baseFixedDeadlineMs;
    if (maxExtendedDeadlineMs !== undefined) {
      const capMs =
        baseFixedDeadlineMs !== undefined && query.maxDeadlineHoldbackHours !== undefined
          ? baseFixedDeadlineMs + query.maxDeadlineHoldbackHours * 3600 * 1000
          : maxExtendedDeadlineMs;
      const boundedExt = Math.min(maxExtendedDeadlineMs, capMs);
      effectiveReleaseMs = effectiveReleaseMs === undefined ? boundedExt : Math.max(effectiveReleaseMs, boundedExt);
    }

    return {
      resolvedLearners: resolvedLearnersSet.size,
      ...(effectiveReleaseMs !== undefined ? { effectiveReleaseAt: new Date(effectiveReleaseMs).toISOString() } : {}),
      latestCursor: `seq:${this.outboxSeqCounter}`,
      nodes,
    };
  }

  /** Diagnostic read-only counters for verification tests (not part of public data-plane API). */
  getDiagnostics(): { readonly factsCount: number; readonly outboxCount: number; readonly telemetryCount: number } {
    return {
      factsCount: this.factById.size,
      outboxCount: this.outbox.length,
      telemetryCount: this.telemetryEvents.length,
    };
  }

  setRestoreIncarnation(incarnation: number, enablePrefix = true): void {
    this.restoreIncarnation = incarnation;
    if (enablePrefix) this.useIncarnationPrefix = true;
  }

  getRestoreIncarnation(): number {
    return this.restoreIncarnation;
  }

  _setDeferOutboxWakeup(defer: boolean): void {
    if (defer && this.deferWakeups === 0) this.committedOutboxSeq = this.outboxSeqCounter;
    this.deferWakeups += defer ? 1 : -1;
    if (this.deferWakeups === 0) this.committedOutboxSeq = undefined;
  }

  _discardPendingOutboxWakeups(): void {
    this.pendingWakeups = [];
  }

  _flushPendingOutboxWakeups(): void {
    if (this.deferWakeups > 0) return;
    const batch = this.pendingWakeups;
    this.pendingWakeups = [];
    for (const item of batch) {
      this.notifyOutbox(item.ns, item.cursor);
    }
  }

  private notifyOutbox(ns: NamespaceId, cursor: string): void {
    if (this.deferWakeups > 0) {
      this.pendingWakeups.push({ ns, cursor });
      return;
    }
    for (const sub of this.wakeupHandlers) {
      if (!sub.namespaces.has(ns)) continue;
      try { sub.handler(cursor); } catch { /* One subscriber cannot undo a committed write. */ }
    }
  }

  private nextId(prefix: string): string {
    this.idCounter += 1;
    return this.useIncarnationPrefix
      ? `i${this.restoreIncarnation}:${prefix}_${this.idCounter}`
      : `${prefix}_${this.idCounter}`;
  }

  private getOrCreateOpaqueId(ns: NamespaceId, principalId: PrincipalId): ActorOpaqueId {
    const key = `${ns}|${principalId}`;
    let opq = this.principalBindings.get(key);
    if (!opq) {
      opq = this.nextId('opq') as ActorOpaqueId;
      this.principalBindings.set(key, opq);
    }
    return opq;
  }

  private appendOutboxFact(ns: NamespaceId, fact: Fact): string {
    this.outboxSeqCounter += 1;
    const cursor = `seq:${this.outboxSeqCounter}`;
    const entry: OutboxEntry = {
      schemaVersion: 1,
      cursor,
      namespaceId: ns,
      recordedAt: fact.recordedAt,
      kind: 'fact',
      fact,
    };
    this.outbox.push({ seq: this.outboxSeqCounter, entry });
    this.notifyOutbox(ns, cursor);
    return cursor;
  }

  private hydrateSnapshot(runId: RunId): {
    readonly spec: CompiledSpec;
    readonly snapshot: FactSnapshot;
    readonly publicItems: ReadonlyMap<string, PublicContentItem>;
    readonly restrictedAssets: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  } {
    const runRec = this.runs.get(runId)!;
    const spec = this.compiledSpecs.get(`${runRec.anchor.namespaceId}|${runRec.anchor.specId}@${runRec.anchor.specVersion}`)!;
    const attempts = this.attemptsByRun.get(runId) ?? [];
    const facts = this.factsByRun.get(runId) ?? [];

    const attemptsByNode: Record<NodeId, AttemptAnchor[]> = {} as Record<NodeId, AttemptAnchor[]>;
    for (const a of attempts) {
      (attemptsByNode[a.nodeId] ??= []).push(a);
    }

    const deliveriesByNode: Record<NodeId, DeliveryFact[]> = {} as Record<NodeId, DeliveryFact[]>;
    const stateObservationsByNode: Record<NodeId, ObservationFact[]> = {} as Record<NodeId, ObservationFact[]>;
    const runStateObservations: ObservationFact[] = [];
    const verdictsByDelivery: Record<DeliveryId, VerdictFact[]> = {} as Record<DeliveryId, VerdictFact[]>;
    const jointVerdictsByAttempt: Record<AttemptId, VerdictFact[]> = {} as Record<AttemptId, VerdictFact[]>;

    for (const f of facts) {
      if (f.kind === 'delivery') {
        (deliveriesByNode[f.nodeId] ??= []).push(f);
      } else if (f.kind === 'observation') {
        if (f.nodeId) (stateObservationsByNode[f.nodeId] ??= []).push(f);
        else runStateObservations.push(f);
      } else if (f.kind === 'verdict') {
        if (f.target.scope === 'slot') {
          (verdictsByDelivery[f.target.deliveryId] ??= []).push(f);
        } else {
          (jointVerdictsByAttempt[f.target.attemptId] ??= []).push(f);
        }
      }
    }

    const publicItems = new Map<string, PublicContentItem>();
    const restrictedAssets = new Map<string, Readonly<Record<string, unknown>>>();
    for (const node of spec.nodes) {
      const refs = [
        ...node.materialRefs,
        ...node.slots.filter((s) => s.itemRef !== undefined).map((s) => s.itemRef!),
      ];
      for (const r of refs) {
        const key = `${r.itemId}@${r.version}`;
        const item = this.contentItems.get(`${runRec.anchor.namespaceId}|${key}`);
        if (item) {
          publicItems.set(key, stripRestrictedAssets(item));
          if (item.restrictedAssets) restrictedAssets.set(key, item.restrictedAssets);
        }
      }
    }

    return {
      spec,
      snapshot: {
        run: runRec.anchor,
        attemptsByNode,
        deliveriesByNode,
        stateObservationsByNode,
        runStateObservations,
        verdictsByDelivery,
        jointVerdictsByAttempt,
        pendingEvalDeliveryIds: new Set(this.pendingEvals.get(runId) ?? []),
        now: this.clock.nowIso(),
      },
      publicItems,
      restrictedAssets,
    };
  }

  private projectForGrant(
    runId: RunId,
    actor: ActorContext,
    grant: KernelGrant,
    summaryBasis?: RollupPolicyConfig['summaryBasis']
  ): ProjectedView {
    const { spec, snapshot, publicItems, restrictedAssets } = this.hydrateSnapshot(runId);
    const input = { spec, publicItems, snapshot, actor };
    const transition = this.transitionPolicy.evaluate(input);
    const rollup = this.rollupPolicy.evaluateRun(input, summaryBasis);
    const { summary, ...baseView } = this.projectionPolicy.project(input, transition, rollup, grant, restrictedAssets);
    const { frozenPolicies, runtimeOverrides } = snapshot.run;
    // One unreleased contribution can be isolated by subtracting the published node results.
    const summaryReleased = summary !== undefined && (grant.capabilities.has('read:verdicts_raw') || spec.nodes.every(node =>
      (node.completionRole === 'optional_scaffold' && frozenPolicies.customPlugin === undefined) ||
      isFeedbackReleased(mergePolicyBundle(frozenPolicies, node.policyOverrides), transition.runCompleted, runtimeOverrides.reviewReleased)));
    const runRec = this.runs.get(runId);
    return {
      ...baseView,
      ...(summaryReleased ? { summary } : {}),
      projectionVersion: {
        restoreIncarnation: this.restoreIncarnation,
        runSeq: Math.max(0, (runRec?.nextRunSeq ?? 1) - 1),
        policyRevision: baseView.policyRevision,
        deadlineRevision: baseView.deadlineRevision,
        authContextEpoch: 1,
      },
    };
  }

  async putContentItem(actor: ActorContext, item: ContentItem): Promise<Result<void>> {
    const auth = await this.guard.authorize({
      actor,
      required: ['content:write'],
      resource: { namespaceId: item.namespaceId, item },
    });
    if (!auth.ok) return auth;

    return this.writeQueue.withRunWriteLock('__content__', () => {
      const key = `${item.namespaceId}|${item.itemId}@${item.version}`;
      if (this.contentItems.has(key)) {
        return err('CONCURRENCY_CONFLICT', `Immutable ContentItem "${key}" already exists.`);
      }
      this.contentItems.set(key, item);
      return ok(undefined);
    });
  }

  async registerSpec(actor: ActorContext, document: SpecDocument): Promise<Result<CompiledSpec>> {
    const referencedItemIds = document.nodes.flatMap((n) => [
      ...n.materialRefs.map((m) => m.itemId),
      ...n.slots.filter((s) => s.itemRef !== undefined).map((s) => s.itemRef!.itemId),
    ]);
    const auth = await this.guard.authorize({
      actor,
      required: ['spec:publish'],
      requireAssetDisclosure: (document.maxDisclosableAssetKeys?.length ?? 0) > 0,
      resource: { namespaceId: document.namespaceId, referencedItemIds },
    });
    if (!auth.ok) return auth;

    const nsItems = new Map<string, ContentItem>();
    for (const [k, v] of this.contentItems.entries()) {
      if (v.namespaceId === document.namespaceId) {
        nsItems.set(k.split('|')[1]!, v);
      }
    }
    const parentSpec = document.parentSpecRef
      ? this.compiledSpecs.get(`${document.namespaceId}|${document.parentSpecRef.specId}@${document.parentSpecRef.version}`)
      : undefined;

    const compiler = new DefaultSpecCompiler(this.clock.nowIso());
    const compiledRes = compiler.compileAndValidate(document, {
      ...(parentSpec ? { parentSpec } : {}),
      items: nsItems,
      artifactDrivers: this.artifactDrivers,
      evaluatorDrivers: this.evaluatorDrivers,
      policyPlugins: this.policyPlugins,
    });
    if (!compiledRes.ok) return compiledRes;

    return this.writeQueue.withRunWriteLock('__spec__', () => {
      const key = `${document.namespaceId}|${document.specId}@${document.version}`;
      if (this.compiledSpecs.has(key)) {
        return err('CONCURRENCY_CONFLICT', `Immutable Spec "${key}" already registered.`);
      }
      this.compiledSpecs.set(key, compiledRes.value);
      return ok(compiledRes.value);
    });
  }

  async startRun(input: {
    readonly actor: ActorContext;
    readonly operationId: OperationId;
    readonly spec: StartRunSpecInput;
    readonly policyOverrides?: Partial<PolicyBundle>;
    readonly cohortId?: CohortId;
    readonly hostAnchor?: HostAnchor;
  }): Promise<Result<{ readonly run: RunAnchor; readonly view: ProjectedView }>> {
    if (!input.actor.learnerId) {
      return err('VALIDATION_FAILED', 'actor.learnerId is required for startRun.');
    }
    const required: ('run:start' | 'spec:author_ad_hoc')[] =
      input.spec.kind === 'ad_hoc' ? ['run:start', 'spec:author_ad_hoc'] : ['run:start'];
    const auth = await this.guard.authorize({
      actor: input.actor,
      required,
      resource: {
        namespaceId: input.actor.namespaceId,
        ...(input.cohortId ? { cohortId: input.cohortId } : {}),
      },
    });
    if (!auth.ok) return auth;

    // P2-3: startRun payloadHash MUST include actor.learnerId!
    const payloadHash = computeJcsDigest({
      learnerId: input.actor.learnerId,
      spec: input.spec,
      policyOverrides: input.policyOverrides ?? null,
      cohortId: input.cohortId ?? null,
    });

    return this.writeQueue.withRunWriteLock('__start_run__', () => {
      const idemKey = `${input.actor.namespaceId}|${input.actor.principalId}|${input.operationId}`;
      const existing = this.startRunIdem.get(idemKey);
      if (existing) {
        const runRec = this.runs.get(existing.runId);
        if (!runRec || runRec.status === 'erasing') {
          return err('STATE_NOT_ALLOWED', 'The run associated with this operation was erased.');
        }
        if (existing.payloadHash !== payloadHash) {
          return err('IDEMPOTENCY_CONFLICT', 'operationId reused with a different startRun payload or learnerId.');
        }
        const view = this.projectForGrant(existing.runId, input.actor, auth.value);
        return ok({ run: runRec.anchor, view });
      }

      let compiled: CompiledSpec;
      if (input.spec.kind === 'registered') {
        const found = this.compiledSpecs.get(
          `${input.actor.namespaceId}|${input.spec.specId}@${input.spec.specVersion}`
        );
        if (!found) return err('VALIDATION_FAILED', 'Registered spec not found.');
        compiled = found;
      } else {
        const nsItems = new Map<string, ContentItem>();
        for (const [k, v] of this.contentItems.entries()) {
          if (v.namespaceId === input.actor.namespaceId) nsItems.set(k.split('|')[1]!, v);
        }
        const compiler = new DefaultSpecCompiler(this.clock.nowIso());
        const cRes = compiler.compileAndValidate(input.spec.document, {
          items: nsItems,
          artifactDrivers: this.artifactDrivers,
          evaluatorDrivers: this.evaluatorDrivers,
          policyPlugins: this.policyPlugins,
        });
        if (!cRes.ok) return cRes;
        compiled = cRes.value;
        this.compiledSpecs.set(`${compiled.namespaceId}|${compiled.specId}@${compiled.version}`, compiled);
      }

      const compiler = new DefaultSpecCompiler(this.clock.nowIso());
      const polRes = compiler.validateStartRunOverrides(compiled, input.policyOverrides);
      if (!polRes.ok) return polRes;

      const runId = this.nextId('run') as RunId;
      const learnerOpaqueId = this.getOrCreateOpaqueId(input.actor.namespaceId, input.actor.learnerId!);
      const anchor: RunAnchor = {
        schemaVersion: 1,
        namespaceId: input.actor.namespaceId,
        runId,
        specId: compiled.specId,
        specVersion: compiled.version,
        specIntegrityDigest: compiled.integrityDigest,
        learnerId: input.actor.learnerId!,
        learnerOpaqueId,
        ...(input.cohortId ? { cohortId: input.cohortId } : {}),
        ...(input.hostAnchor ? { hostAnchor: input.hostAnchor } : {}),
        frozenPolicies: polRes.value,
        rollupRuleVersion: 1,
        policyRevision: 1,
        deadlineRevision: 1,
        runtimeOverrides: { reviewReleased: false },
        createdAt: this.clock.nowIso(),
      };

      this.runs.set(runId, { anchor, nextRunSeq: 1, status: 'active' });
      this.attemptsByRun.set(runId, []);
      this.factsByRun.set(runId, []);
      this.pendingEvals.set(runId, new Set());
      this.startRunIdem.set(idemKey, { payloadHash, runId });

      const view = this.projectForGrant(runId, input.actor, auth.value);
      return ok({ run: anchor, view });
    });
  }

  async executeCommand(
    actor: ActorContext,
    command: KernelCommand
  ): Promise<Result<{ readonly fact: Fact; readonly view: ProjectedView }>> {
    const runRecPre = this.runs.get(command.runId);
    if (!runRecPre || runRecPre.status !== 'active') {
      return err('STATE_NOT_ALLOWED', `Run "${command.runId}" is not active.`);
    }

    // Phase 1 (outside write tx): resolve capability & single-source revoke lane lookup
    let requiredCap: 'delivery:write' | 'observation:write' | 'verdict:assert' | 'verdict:revoke' | 'run:toggle_review' | 'run:extend_deadline';
    let verdictLaneCheck: { readonly action: 'assert' | 'revoke'; readonly lane: string } | undefined;
    let observationTypeCheck: ObservationType | undefined;
    let resolvedRevokedFact: VerdictFact | undefined;

    if (command.kind === 'submit_delivery') {
      requiredCap = 'delivery:write';
    } else if (command.kind === 'record_observation') {
      requiredCap = 'observation:write';
      observationTypeCheck = command.observationType;
    } else if (command.kind === 'record_verdict' && command.action === 'assert') {
      requiredCap = 'verdict:assert';
      verdictLaneCheck = { action: 'assert', lane: command.lane };
    } else if (command.kind === 'record_verdict' && command.action === 'revoke') {
      requiredCap = 'verdict:revoke';
      const orig = this.factById.get(command.revokedFactId);
      if (!orig || orig.kind !== 'verdict' || orig.runId !== command.runId) {
        return err('VALIDATION_FAILED', `Revoked fact "${command.revokedFactId}" not found in run.`);
      }
      resolvedRevokedFact = orig;
      // Single-source revoke anti-spoofing: Guard checks the REAL lane of revokedFactId!
      verdictLaneCheck = { action: 'revoke', lane: orig.lane };
    } else {
      requiredCap = command.patch.deadlineExtendedTo !== undefined ? 'run:extend_deadline' : 'run:toggle_review';
    }

    const auth = await this.guard.authorize({
      actor,
      required: [requiredCap],
      ...(verdictLaneCheck ? { verdictLaneCheck } : {}),
      ...(observationTypeCheck ? { observationTypeCheck } : {}),
      resource: { namespaceId: runRecPre.anchor.namespaceId, run: runRecPre.anchor },
    });
    if (!auth.ok) return auth;

    const payloadHash = computeJcsDigest(command);

    // Phase 2 (inside withRunWriteLock serial write transaction)
    return this.writeQueue.withRunWriteLock(command.runId, () => {
      const idemKey = `${command.runId}|${command.operationId}`;
      const existing = this.cmdIdem.get(idemKey);
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          return err('IDEMPOTENCY_CONFLICT', 'operationId reused with different command payload.');
        }
        const fact = this.factById.get(existing.factId)!;
        // Re-project with caller's CURRENT grant (Check #11: revoked permission takes effect immediately)
        const view = this.projectForGrant(command.runId, actor, auth.value);
        return ok({ fact, view });
      }

      const runRec = this.runs.get(command.runId)!;
      const { spec, snapshot, publicItems } = this.hydrateSnapshot(command.runId);
      const transition = this.transitionPolicy.evaluate({ spec, publicItems, snapshot, actor });
      const actorOpaqueId = this.getOrCreateOpaqueId(runRec.anchor.namespaceId, actor.principalId);
      const now = this.clock.nowIso();

      let newFact: Fact;

      if (command.kind === 'submit_delivery') {
        const nodeState = transition.nodes[command.nodeId];
        if (!nodeState || !nodeState.unlocked) {
          return err('STATE_NOT_ALLOWED', `Node "${command.nodeId}" is not unlocked.`);
        }
        const hasAmend = command.entries.some((e) => e.amendsDeliveryId !== undefined);
        const neededCmd = hasAmend ? 'amend_delivery' : 'submit_delivery';
        if (!nodeState.allowedCommands.includes(neededCmd)) {
          return err('STATE_NOT_ALLOWED', `Command "${neededCmd}" not allowed on node "${command.nodeId}".`);
        }

        const attempts = this.attemptsByRun.get(command.runId)!;
        const nodeAttempts = attempts.filter((a) => a.nodeId === command.nodeId);
        let attemptId: AttemptId;

        if (command.attemptIntent.mode === 'start_new') {
          if (nodeAttempts.length !== command.attemptIntent.expectedAttemptCount) {
            return err(
              'CONCURRENCY_CONFLICT',
              `expectedAttemptCount=${command.attemptIntent.expectedAttemptCount} stale; current=${nodeAttempts.length}`,
              true
            );
          }
          attemptId = this.nextId('att') as AttemptId;
          attempts.push({
            attemptId,
            runId: command.runId,
            nodeId: command.nodeId,
            sequence: nodeAttempts.length + 1,
            createdAt: now,
          });
        } else {
          const targetAttemptId = command.attemptIntent.attemptId;
          const found = nodeAttempts.find((a) => a.attemptId === targetAttemptId);
          if (!found) return err('CONCURRENCY_CONFLICT', 'Target attemptId does not exist.');
          attemptId = found.attemptId;
        }

        // P1-3: Freeze DirectDeliveryPayload snapshot for reuse_delivery entries
        const frozenEntries: SlotDeliveryEntry[] = [];
        for (const entry of command.entries) {
          if (entry.payload.kind === 'reuse_delivery') {
            const reusePayload = entry.payload;
            const srcFact = this.factById.get(reusePayload.sourceDeliveryId);
            if (!srcFact || srcFact.kind !== 'delivery') {
              return err('VALIDATION_FAILED', 'reuse_delivery sourceDeliveryId not found.');
            }
            const srcRun = this.runs.get(srcFact.runId);
            if (!srcRun || srcRun.anchor.learnerId !== runRec.anchor.learnerId) {
              return err('UNAUTHORIZED', 'reuse_delivery cannot cross learners.');
            }
            const srcSlot = srcFact.entries.find((e) => e.slotId === reusePayload.sourceSlotId);
            if (!srcSlot) return err('VALIDATION_FAILED', 'reuse_delivery sourceSlotId not found.');
            const resolvedDirect: DirectDeliveryPayload =
              srcSlot.payload.kind === 'reuse_delivery'
                ? srcSlot.payload.frozenPayload!
                : srcSlot.payload;
            frozenEntries.push({
              ...entry,
              payload: { ...entry.payload, frozenPayload: resolvedDirect },
            });
          } else {
            frozenEntries.push(entry);
          }
        }

        const deliveryId = this.nextId('del') as DeliveryId;
        const runSeq = runRec.nextRunSeq++;
        newFact = {
          envelopeVersion: 1,
          payloadVersion: 1,
          factId: deliveryId,
          runSeq,
          runId: command.runId,
          operationId: command.operationId,
          payloadHash,
          actorOpaqueId,
          actorKind: actor.principalKind,
          recordedAt: now,
          kind: 'delivery',
          nodeId: command.nodeId,
          attemptId,
          entries: frozenEntries,
          ...(command.clientElapsedMs !== undefined ? { clientElapsedMs: command.clientElapsedMs } : {}),
          isPostReveal: nodeState.revealed,
        };
      } else if (command.kind === 'record_observation') {
        const runSeq = runRec.nextRunSeq++;
        newFact = {
          envelopeVersion: 1,
          payloadVersion: 1,
          factId: this.nextId('obs') as FactId,
          runSeq,
          runId: command.runId,
          operationId: command.operationId,
          payloadHash,
          actorOpaqueId,
          actorKind: actor.principalKind,
          recordedAt: now,
          kind: 'observation',
          ...(command.nodeId ? { nodeId: command.nodeId } : {}),
          ...(command.attemptId ? { attemptId: command.attemptId } : {}),
          observationType: command.observationType,
          meta: command.meta,
        };
      } else if (command.kind === 'record_verdict') {
        const target = command.action === 'revoke' ? resolvedRevokedFact!.target : command.target;
        const lane = command.action === 'revoke' ? resolvedRevokedFact!.lane : command.lane;
        const tKey = targetKey(target);
        const existingFacts = (this.factsByRun.get(command.runId) ?? []).filter(
          (f): f is VerdictFact => f.kind === 'verdict' && targetKey(f.target) === tKey
        );
        const latestCas = existingFacts.reduce((m, f) => Math.max(m, f.casRevision), 0);

        if (command.expectedRevision !== 'append_only' && command.expectedRevision !== latestCas) {
          return err(
            'CONCURRENCY_CONFLICT',
            `CAS mismatch: expected=${command.expectedRevision}, actual=${latestCas}`,
            true
          );
        }

        // A5: Unforgeable isSelfAuthored computed strictly inside write transaction
        const isSelfAuthored = actorOpaqueId === runRec.anchor.learnerOpaqueId;
        const runSeq = runRec.nextRunSeq++;
        newFact = {
          envelopeVersion: 1,
          payloadVersion: 1,
          factId: this.nextId('vrd') as FactId,
          runSeq,
          runId: command.runId,
          operationId: command.operationId,
          payloadHash,
          actorOpaqueId,
          actorKind: actor.principalKind,
          recordedAt: now,
          kind: 'verdict',
          target,
          lane,
          isSelfAuthored,
          action: command.action,
          casRevision: latestCas + 1,
          expectedRevision: command.expectedRevision,
          ...(command.action === 'assert'
            ? {
                outcome: command.outcome,
                ...(command.score !== undefined ? { score: command.score } : {}),
                ...(command.grade !== undefined ? { grade: command.grade } : {}),
                ...(command.diagnosticTags !== undefined ? { diagnosticTags: command.diagnosticTags } : {}),
                ...(command.rationale !== undefined ? { rationale: command.rationale } : {}),
              }
            : {
                revokedFactId: command.revokedFactId,
                ...(command.rationale !== undefined ? { rationale: command.rationale } : {}),
              }),
        };
      } else {
        // update_runtime_override (separates deadlineRevision from policyRevision!)
        if (command.expectedPolicyRevision !== runRec.anchor.policyRevision) {
          return err('CONCURRENCY_CONFLICT', 'Stale expectedPolicyRevision.', true);
        }
        const changingDeadline = command.patch.deadlineExtendedTo !== undefined;
        if (changingDeadline) {
          if (
            command.expectedDeadlineRevision === undefined ||
            command.expectedDeadlineRevision !== runRec.anchor.deadlineRevision
          ) {
            return err('CONCURRENCY_CONFLICT', 'Stale or missing expectedDeadlineRevision.', true);
          }
        }
        runRec.anchor = {
          ...runRec.anchor,
          policyRevision: runRec.anchor.policyRevision + 1,
          deadlineRevision: changingDeadline ? runRec.anchor.deadlineRevision + 1 : runRec.anchor.deadlineRevision,
          runtimeOverrides: {
            reviewReleased: command.patch.reviewReleased ?? runRec.anchor.runtimeOverrides.reviewReleased,
            ...(command.patch.deadlineExtendedTo !== undefined
              ? { deadlineExtendedTo: command.patch.deadlineExtendedTo }
              : runRec.anchor.runtimeOverrides.deadlineExtendedTo !== undefined
                ? { deadlineExtendedTo: runRec.anchor.runtimeOverrides.deadlineExtendedTo }
                : {}),
          },
        };
        const runSeq = runRec.nextRunSeq++;
        newFact = {
          envelopeVersion: 1,
          payloadVersion: 1,
          factId: this.nextId('obs') as FactId,
          runSeq,
          runId: command.runId,
          operationId: command.operationId,
          payloadHash,
          actorOpaqueId,
          actorKind: actor.principalKind,
          recordedAt: now,
          kind: 'observation',
          observationType: changingDeadline ? 'deadline_extended' : 'review_toggle',
          meta: { ...command.patch },
        };
      }

      this.factsByRun.get(command.runId)!.push(newFact);
      this.factById.set(newFact.factId, newFact);
      this.cmdIdem.set(idemKey, { payloadHash, factId: newFact.factId });
      this.appendOutboxFact(runRec.anchor.namespaceId, newFact);

      const view = this.projectForGrant(command.runId, actor, auth.value);
      return ok({ fact: newFact, view });
    });
  }

  /** Physically isolated TTL telemetry fast-path: skips hydration, never enters facts/outbox. */
  async recordTelemetry(
    actor: ActorContext,
    events: readonly TelemetryEventInput[]
  ): Promise<Result<{ readonly acceptedCount: number }>> {
    const auth = await this.guard.authorize({
      actor,
      required: ['observation:write'],
      resource: { namespaceId: actor.namespaceId },
    });
    if (!auth.ok) return auth;

    return this.writeQueue.withRunWriteLock('__telemetry__', () => {
      const recordedAt = this.clock.nowIso();
      let acceptedCount = 0;
      for (const ev of events) {
        const run = this.runs.get(ev.runId);
        if (!run || run.status === 'erasing' || run.anchor.namespaceId !== actor.namespaceId) continue;
        this.telemetryEvents.push({
          namespaceId: actor.namespaceId,
          runId: ev.runId,
          ...(ev.nodeId ? { nodeId: ev.nodeId } : {}),
          eventType: ev.eventType,
          clientAt: ev.clientAt,
          recordedAt,
          payload: ev.payload,
        });
        acceptedCount += 1;
      }
      return ok({ acceptedCount });
    });
  }

  async getView(
    actor: ActorContext,
    runId: RunId,
    options?: { readonly summaryBasis?: RollupPolicyConfig['summaryBasis'] }
  ): Promise<Result<ProjectedView>> {
    return this._withWriteLock(runId, async () => {
      const runRec = this.runs.get(runId);
      if (!runRec || runRec.status === 'erasing') return err('VALIDATION_FAILED', `Run "${runId}" not found.`);
      const auth = await this.guard.authorize({
        actor,
        required: ['read:run_status'],
        resource: { namespaceId: runRec.anchor.namespaceId, run: runRec.anchor },
      });
      if (!auth.ok) return auth;

      if (
        options?.summaryBasis &&
        options.summaryBasis !== runRec.anchor.frozenPolicies.rollup.summaryBasis &&
        !runRec.anchor.frozenPolicies.rollup.allowQuerySummaryBasisSwitch &&
        !auth.value.capabilities.has('read:verdicts_raw')
      ) {
        return err('UNAUTHORIZED', 'Switching summaryBasis is forbidden.');
      }

      return ok(this.projectForGrant(runId, actor, auth.value, options?.summaryBasis));
    });
  }

  async queryRunObservations(
    actor: ActorContext,
    query: {
      readonly runId: RunId;
      readonly nodeId?: NodeId;
      readonly types?: readonly ObservationType[];
      readonly cursor?: string;
      readonly limit: number;
    }
  ): Promise<Result<{ readonly observations: readonly ObservationFact[]; readonly nextCursor?: string }>> {
    const runRec = this.runs.get(query.runId);
    if (!runRec) return err('VALIDATION_FAILED', 'Run not found.');
    const auth = await this.guard.authorize({
      actor,
      required: ['read:observations'],
      resource: { namespaceId: runRec.anchor.namespaceId, run: runRec.anchor },
    });
    if (!auth.ok) return auth;

    const obs = (this.factsByRun.get(query.runId) ?? [])
      .filter((f): f is ObservationFact => f.kind === 'observation')
      .filter((o) => (!query.nodeId || o.nodeId === query.nodeId))
      .filter((o) => (!query.types || query.types.includes(o.observationType)))
      .slice(0, query.limit);
    return ok({ observations: obs });
  }

  async queryLearnerFacts(
    actor: ActorContext,
    filter: {
      readonly learnerId: PrincipalId;
      readonly objectiveIds?: readonly ObjectiveId[];
      readonly since?: string;
      readonly cursor?: string;
      readonly limit: number;
    }
  ): Promise<Result<{ readonly facts: readonly Fact[]; readonly nextCursor?: string }>> {
    const auth = await this.guard.authorize({
      actor,
      required: ['read:learner_history'],
      resource: { namespaceId: actor.namespaceId },
    });
    if (!auth.ok) return auth;

    const out: Fact[] = [];
    for (const [runId, rec] of this.runs.entries()) {
      if (rec.anchor.namespaceId === actor.namespaceId && rec.anchor.learnerId === filter.learnerId) {
        out.push(...(this.factsByRun.get(runId) ?? []));
      }
    }
    return ok({ facts: out.slice(0, filter.limit) });
  }

  async pollOutboxSince(
    actor: ActorContext,
    query: { readonly cursor?: string; readonly limit: number }
  ): Promise<Result<{ readonly entries: readonly OutboxEntry[]; readonly nextCursor: string }>> {
    const auth = await this.guard.authorize({
      actor,
      required: ['read:outbox'],
      resource: { namespaceId: actor.namespaceId },
    });
    if (!auth.ok) return auth;

    const afterSeq = query.cursor ? Number(query.cursor.replace('seq:', '')) : 0;
    const allowedNs = new Set(auth.value.readableNamespaces ?? []);
    const matched = this.readOutboxSlice({ afterSeq })
      .filter((o) => allowedNs.has(o.entry.namespaceId))
      .filter((o) => !(o.entry.kind === 'fact' && this.runs.get(o.entry.fact.runId)?.status === 'erasing'))
      .slice(0, query.limit);
    const nextCursor = matched.length > 0 ? matched[matched.length - 1]!.entry.cursor : query.cursor ?? 'seq:0';
    return ok({ entries: matched.map((m) => m.entry), nextCursor });
  }

  async subscribeOutboxWakeup(
    actor: ActorContext,
    handler: (latestCursor: string) => void
  ): Promise<Result<() => void>> {
    const auth = await this.guard.authorize({
      actor,
      required: ['read:outbox'],
      resource: { namespaceId: actor.namespaceId },
    });
    if (!auth.ok) return auth;

    const sub = { namespaces: new Set(auth.value.readableNamespaces ?? []), handler };
    this.wakeupHandlers.add(sub);
    return ok(() => {
      this.wakeupHandlers.delete(sub);
    });
  }

  async getCohortSummary(
    actor: ActorContext,
    query: {
      readonly cohortId: CohortId;
      readonly specId: SpecId;
      readonly aggregationScope: 'exact_spec_version' | 'spec_major';
      readonly specVersionOrMajor: string;
      readonly stricterTier?: 'tier_standard' | 'tier_strict' | 'tier_high';
      readonly onlyAfterDeadline?: boolean;
    }
  ): Promise<Result<CohortSummary>> {
    const auth = await this.guard.authorize({
      actor,
      required: ['read:cohort_summary'],
      resource: { namespaceId: actor.namespaceId, cohortId: query.cohortId },
    });
    if (!auth.ok) return auth;
    return err('PRIVACY_THRESHOLD_UNMET', 'Cohort summary frozen-bucket projector is scheduled for V2-A.');
  }

  /**
   * Kernel v2.8 O(1) targeted read-only bootstrap for a single authorized run.
   *
   * 1. Authorizes via `getView(actor, runId)` first (tenant isolation, learner ownership,
   *    erasure, and blind projection).
   * 2. Performs O(1) direct Map lookups for ONLY the run's `CompiledSpec` and referenced
   *    `ContentItem`s (never calling `exportPersistenceSnapshot()`).
   * 3. Strips `restrictedAssets` via `stripRestrictedAssets()` before returning.
   */
  async getAuthorizedRunBootstrap(
    actor: ActorContext,
    runId: RunId
  ): Promise<
    Result<{
      readonly runId: RunId;
      readonly spec: CompiledSpec;
      readonly publicItems: readonly PublicContentItem[];
      readonly view: ProjectedView;
    }>
  > {
    return this._withWriteLock(runId, async () => {
      const viewRes = await this.getView(actor, runId);
      if (!viewRes.ok) return viewRes;

      const runRec = this.runs.get(runId);
      if (!runRec) {
        return err('VALIDATION_FAILED', `Run "${runId}" not found.`);
      }
      const spec = this.compiledSpecs.get(
        `${runRec.anchor.namespaceId}|${runRec.anchor.specId}@${runRec.anchor.specVersion}`
      );
      if (!spec) {
        return err('VALIDATION_FAILED', `CompiledSpec not found for run "${runId}".`);
      }

      const seen = new Set<string>();
      const publicItems: PublicContentItem[] = [];
      const collectItem = (itemId: string, version: string) => {
        const refKey = `${itemId}@${version}`;
        if (seen.has(refKey)) return;
        seen.add(refKey);
        const item = this.contentItems.get(`${runRec.anchor.namespaceId}|${refKey}`);
        if (item) {
          publicItems.push(stripRestrictedAssets(item));
        }
      };

      for (const node of spec.nodes) {
        for (const mref of node.materialRefs) collectItem(mref.itemId, mref.version);
        for (const slot of node.slots) {
          if (slot.itemRef) collectItem(slot.itemRef.itemId, slot.itemRef.version);
        }
      }

      return ok({
        runId,
        spec,
        publicItems,
        view: viewRes.value,
      });
    });
  }

  /** @internal Export normalized state mirroring schema.sql for SqliteKernelStore persistence. */
  /** P0-3 / P1-3: O(1) authoritative A5 opaque ID lookup/creation aligned with startRun. */
  getPrincipalOpaqueId(namespaceId: NamespaceId, principalId: PrincipalId): ActorOpaqueId | undefined {
    return this.principalBindings.get(`${namespaceId}|${principalId}`);
  }

  ensurePrincipalOpaqueId(namespaceId: NamespaceId, principalId: PrincipalId): { readonly actorOpaqueId: ActorOpaqueId; readonly created: boolean } {
    const key = `${namespaceId}|${principalId}`;
    const existing = this.principalBindings.get(key);
    if (existing) return { actorOpaqueId: existing, created: false };
    const createdId = this.getOrCreateOpaqueId(namespaceId, principalId);
    return { actorOpaqueId: createdId, created: true };
  }

  /** P1-3: O(1) targeted RunAnchor lookup without full snapshot clone. */
  getRunAnchor(runId: RunId): RunAnchor | undefined {
    return this.runs.get(runId)?.anchor;
  }

  *readRunAnchors(namespaceId: NamespaceId, learnerId?: string): IterableIterator<RunAnchor> {
    for (const { anchor, status } of this.runs.values()) {
      if (status !== 'erasing' && anchor.namespaceId === namespaceId && (learnerId === undefined || anchor.learnerId === learnerId)) yield anchor;
    }
  }

  async readRunReviewEvidence(actor: ActorContext, runId: RunId) {
    return this._withWriteLock(runId, async () => {
      const run = this.runs.get(runId);
      if (!run || run.status === 'erasing') return err<readonly (VerdictFact | ObservationFact)[]>('UNAUTHORIZED', 'Run evidence is unavailable.');
      const auth = await this.guard.authorize({ actor, required: ['read:outbox', 'read:verdicts_raw'],
        resource: { namespaceId: run.anchor.namespaceId, run: run.anchor } });
      if (!auth.ok) return auth;
      return ok<readonly (VerdictFact | ObservationFact)[]>((this.factsByRun.get(runId) ?? []).filter((fact): fact is VerdictFact | ObservationFact => fact.kind === 'verdict'
        || (fact.kind === 'observation' && fact.observationType === 'hint' && fact.nodeId !== undefined)));
    });
  }

  readRunTelemetry(namespaceId: NamespaceId, runIds: ReadonlySet<RunId>): ReadonlyMap<RunId, readonly Readonly<(typeof this.telemetryEvents)[number]>[]> {
    const eventsByRun = new Map<RunId, typeof this.telemetryEvents>();
    for (const event of this.telemetryEvents) {
      if (event.namespaceId !== namespaceId || !runIds.has(event.runId)) continue;
      const events = eventsByRun.get(event.runId) ?? [];
      events.push(event);
      eventsByRun.set(event.runId, events);
    }
    return eventsByRun;
  }

  /** P1-3: O(delta) outbox slice without full snapshot clone. */
  readOutboxSlice(options?: { readonly namespaceId?: NamespaceId; readonly afterSeq?: number }): readonly { readonly seq: number; readonly entry: OutboxEntry }[] {
    const afterSeq = options?.afterSeq ?? 0;
    const ns = options?.namespaceId;
    const throughSeq = this.committedOutboxSeq ?? this.outboxSeqCounter;
    const out: { readonly seq: number; readonly entry: OutboxEntry }[] = [];
    for (const o of this.outbox) {
      if (o.seq > throughSeq) break;
      if (o.seq <= afterSeq) continue;
      if (ns && o.entry.namespaceId !== ns) continue;
      out.push({ seq: o.seq, entry: o.entry });
    }
    return out;
  }

  /** P1-2: Authority-driven forced erasure of in-memory kernel runs/facts/outbox (caller persists to sqlite). */
  forceEraseForAuthority(input: {
    readonly namespaceId: NamespaceId;
    readonly scope: { readonly scope: 'run'; readonly runId: RunId } | {
      readonly scope: 'subject'; readonly learnerOpaqueId: ActorOpaqueId; readonly erasedThroughSeq: number;
    };
    readonly runOriginErasureSeq?: (runId: RunId) => number | undefined;
    readonly knownSubjectRunIds?: readonly RunId[];
  }): readonly RunId[] {
    const targetRunIds = new Set<RunId>();
    if (input.scope.scope === 'run') {
      const rec = this.runs.get(input.scope.runId);
      if (!rec || rec.anchor.namespaceId === input.namespaceId) {
        targetRunIds.add(input.scope.runId);
      }
    } else {
      for (const runId of input.knownSubjectRunIds ?? []) {
        if (!this.runs.has(runId)) targetRunIds.add(runId);
      }
      let retainedRun = false;
      for (const [rid, rec] of this.runs.entries()) {
        if (rec.anchor.namespaceId === input.namespaceId && rec.anchor.learnerOpaqueId === input.scope.learnerOpaqueId) {
          if ((input.runOriginErasureSeq?.(rid) ?? 0) <= input.scope.erasedThroughSeq) targetRunIds.add(rid);
          else retainedRun = true;
        }
      }
      if (!retainedRun) {
        for (const [key, opaqueId] of this.principalBindings) {
          if (key.startsWith(`${input.namespaceId}|`) && opaqueId === input.scope.learnerOpaqueId) this.principalBindings.delete(key);
        }
      }
    }
    this.purgeRunRows(targetRunIds, input.namespaceId);
    for (let i = this.outbox.length - 1; i >= 0; i--) {
      const entry = this.outbox[i]?.entry;
      if (entry?.kind !== 'lifecycle' || entry.namespaceId !== input.namespaceId) continue;
      if ('runId' in entry.event && targetRunIds.has(entry.event.runId)) this.outbox.splice(i, 1);
      else if ('erasedRunIds' in entry.event && entry.event.erasedRunIds.some(rid => targetRunIds.has(rid))) this.outbox.splice(i, 1);
    }
    return Array.from(targetRunIds);
  }

  exportPersistenceSnapshot() {
    return {
      contentItems: Array.from(this.contentItems.values()),
      compiledSpecs: Array.from(this.compiledSpecs.values()),
      principalBindings: Array.from(this.principalBindings.entries()).map(([k, actorOpaqueId]) => {
        const idx = k.indexOf('|');
        return { namespaceId: k.slice(0, idx) as NamespaceId, principalId: k.slice(idx + 1) as PrincipalId, actorOpaqueId };
      }),
      runs: Array.from(this.runs.values(), r => ({ ...r })),
      attempts: Array.from(this.attemptsByRun.values()).flat(),
      facts: Array.from(this.factsByRun.values()).flat(),
      startRunIdem: Array.from(this.startRunIdem.entries()).map(([k, v]) => {
        const parts = k.split('|');
        return {
          namespaceId: parts[0] as NamespaceId,
          actorId: parts[1] as PrincipalId,
          operationId: parts.slice(2).join('|') as OperationId,
          payloadHash: v.payloadHash,
          runId: v.runId,
        };
      }),
      cmdIdem: Array.from(this.cmdIdem.entries()).map(([k, v]) => {
        const idx = k.indexOf('|');
        return {
          runId: k.slice(0, idx) as RunId,
          operationId: k.slice(idx + 1) as OperationId,
          payloadHash: v.payloadHash,
          factId: v.factId,
        };
      }),
      outbox: this.outbox.map((o) => ({ seq: o.seq, entry: o.entry })),
      telemetryEvents: this.telemetryEvents.slice(),
      pendingEvals: Array.from(this.pendingEvals, ([runId, deliveryIds]) => ({ runId, deliveryIds: [...deliveryIds] })),
      idCounter: this.idCounter,
      outboxSeqCounter: this.outboxSeqCounter,
    };
  }

  /** @internal Hydrate engine state from SqliteKernelStore on process restart. */
  hydrateFromPersistenceSnapshot(snap: ReturnType<TransactionalKernelEngine['exportPersistenceSnapshot']>): void {
    this.contentItems.clear();
    for (const item of snap.contentItems) {
      this.contentItems.set(`${item.namespaceId}|${item.itemId}@${item.version}`, item);
    }
    this.compiledSpecs.clear();
    for (const spec of snap.compiledSpecs) {
      this.compiledSpecs.set(`${spec.namespaceId}|${spec.specId}@${spec.version}`, spec);
    }
    this.principalBindings.clear();
    for (const b of snap.principalBindings) {
      this.principalBindings.set(`${b.namespaceId}|${b.principalId}`, b.actorOpaqueId);
    }
    this.runs.clear();
    this.attemptsByRun.clear();
    this.factsByRun.clear();
    this.factById.clear();
    this.pendingEvals.clear();
    for (const r of snap.runs) {
      this.runs.set(r.anchor.runId, { anchor: r.anchor, nextRunSeq: r.nextRunSeq, status: r.status });
      this.attemptsByRun.set(r.anchor.runId, []);
      this.factsByRun.set(r.anchor.runId, []);
      this.pendingEvals.set(r.anchor.runId, new Set());
    }
    for (const pending of snap.pendingEvals) this.pendingEvals.set(pending.runId, new Set(pending.deliveryIds));
    for (const a of snap.attempts) {
      const list = this.attemptsByRun.get(a.runId);
      if (list) list.push(a);
    }
    for (const f of snap.facts) {
      const list = this.factsByRun.get(f.runId);
      if (list) list.push(f);
      this.factById.set(f.factId, f);
    }
    this.startRunIdem.clear();
    for (const s of snap.startRunIdem) {
      this.startRunIdem.set(`${s.namespaceId}|${s.actorId}|${s.operationId}`, { payloadHash: s.payloadHash, runId: s.runId });
    }
    this.cmdIdem.clear();
    for (const c of snap.cmdIdem) {
      this.cmdIdem.set(`${c.runId}|${c.operationId}`, { payloadHash: c.payloadHash, factId: c.factId });
    }
    this.outbox.length = 0;
    for (const o of snap.outbox) {
      this.outbox.push({ seq: o.seq, entry: o.entry });
    }
    this.telemetryEvents.length = 0;
    for (const t of snap.telemetryEvents) {
      this.telemetryEvents.push(t);
    }
    this.idCounter = snap.idCounter;
    this.outboxSeqCounter = snap.outboxSeqCounter;
  }
}
