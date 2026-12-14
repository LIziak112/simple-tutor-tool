/**
 * Layer 1 Transactional KernelEngine (v2.7 Phase 4)
 *
 * Implements:
 * - Single-process StartupExclusiveLock + SingleWriterQueue (withRunWriteLock)
 * - 19-Capability Guard + Namespace Isolation
 * - Dual-domain idempotency (startRun includes actor.learnerId; executeCommand re-projects with latest grant)
 * - Single-source revoke pre-lookup (prevents cross-lane spoofing)
 * - Independent recordTelemetry fast path (physically isolated from facts & outbox)
 */
import type {
  ActorContext,
  ActorOpaqueId,
  ArtifactDriver,
  Clock,
  CohortId,
  CohortSummary,
  CompiledSpec,
  ContentItem,
  CustomPolicyPlugin,
  DeliveryId,
  EvaluatorDriver,
  Fact,
  Guard,
  HostAnchor,
  ItemId,
  ItemVersion,
  KernelCommand,
  KernelEngine,
  KernelGrant,
  LifecycleEvent,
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
  SpecDocument,
  SpecId,
  SpecVersion,
  StartRunSpecInput,
  TelemetryEventInput,
  VerdictFact,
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
import {
  type CohortStatsQuery,
  type ForceEraseAuthorityInput,
  type SystemVerdictInput,
  appendSystemVerdictOp,
  collectCohortStatsOp,
  eraseLearnerStage1Op,
  executeCommandWriteTxOp,
  forceEraseForAuthorityOp,
  markRunErasingStage1Op,
  scanAndRecordExpiredDeadlinesOp,
  settleRunOp,
} from './kernel-lifecycle-ops.js';
import {
  type KernelPersistenceSnapshot,
  KernelStateTables,
  type TelemetryTableRow,
  kernelErr,
  kernelOk,
} from './kernel-state-tables.js';
import { SingleWriterQueue, StartupExclusiveLock } from './write-lock.js';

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
  private readonly tables: KernelStateTables;

  constructor(options: KernelEngineOptions) {
    this.clock = options.clock;
    this.tables = new KernelStateTables(options.restoreIncarnation ?? 1, options.useIncarnationPrefix);
    this.guard = options.guard;
    this.artifactDrivers = options.artifactDrivers ?? new Map();
    this.evaluatorDrivers = options.evaluatorDrivers ?? new Map();
    this.policyPlugins = options.policyPlugins ?? new Map();
    this.rollupPolicy = new DefaultRollupPolicy(this.policyPlugins);
    this.transitionPolicy = new DefaultTransitionPolicy(this.policyPlugins);

    if (options.databasePath) {
      this.startupLock = new StartupExclusiveLock(options.databasePath);
      const lockRes = this.startupLock.acquire(this.clock.nowIso());
      if (!lockRes.ok) throw new Error(lockRes.message);
    }
  }

  close(): void {
    this.startupLock?.release();
  }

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
    const r = this.tables.runs.get(runId);
    return Boolean(r && r.status === 'active');
  }

  _hasRecordedOperation(runId: RunId, operationId: OperationId): boolean {
    return this.tables.cmdIdem.has(`${runId}|${operationId}`);
  }

  _markDeliveryPending(runId: RunId, deliveryId: DeliveryId, pending: boolean): void {
    const set = this.tables.pendingEvals.get(runId);
    if (!set) return;
    if (pending) set.add(deliveryId);
    else set.delete(deliveryId);
  }

  _appendSystemVerdict(input: SystemVerdictInput): VerdictFact {
    return appendSystemVerdictOp(this.tables, this.clock.nowIso(), input);
  }

  _scanAndRecordExpiredDeadlines(): readonly { readonly runId: RunId; readonly deadlineRevision: number }[] {
    return scanAndRecordExpiredDeadlinesOp(this.tables, this.clock.nowIso());
  }

  _markRunErasingStage1(
    namespaceId: NamespaceId,
    runId: RunId,
  ): { readonly learnerId: PrincipalId; readonly cohortId?: CohortId } | undefined {
    return markRunErasingStage1Op(this.tables, namespaceId, runId);
  }

  _eraseLearnerStage1(namespaceId: NamespaceId, learnerId: PrincipalId) {
    return eraseLearnerStage1Op(this.tables, namespaceId, learnerId);
  }

  _appendLifecycleOutbox(namespaceId: NamespaceId, event: LifecycleEvent): string {
    return this.tables.appendLifecycleOutbox(namespaceId, this.clock.nowIso(), event);
  }

  _purgeErasedRunStage2(runId: RunId, namespaceId = this.tables.runs.get(runId)?.anchor.namespaceId): number {
    return this.tables.purgeRunRows(new Set([runId]), namespaceId);
  }

  _settleRun(
    namespaceId: NamespaceId,
    runId: RunId,
  ): Result<{ readonly settledAt: string; readonly summary: unknown }> {
    return settleRunOp(this.tables, this.rollupPolicy, this.clock.nowIso(), namespaceId, runId);
  }

  _collectCohortStats(query: CohortStatsQuery) {
    return collectCohortStatsOp(this.tables, this.rollupPolicy, this.clock.nowIso(), query);
  }

  getDiagnostics(): { readonly factsCount: number; readonly outboxCount: number; readonly telemetryCount: number } {
    return {
      factsCount: this.tables.factById.size,
      outboxCount: this.tables.outbox.length,
      telemetryCount: this.tables.telemetryEvents.length,
    };
  }

  setRestoreIncarnation(incarnation: number, enablePrefix = true): void {
    this.tables.restoreIncarnation = incarnation;
    if (enablePrefix) this.tables.useIncarnationPrefix = true;
  }

  getRestoreIncarnation(): number {
    return this.tables.restoreIncarnation;
  }

  _setDeferOutboxWakeup(defer: boolean): void {
    this.tables.setDeferOutboxWakeup(defer);
  }

  _discardPendingOutboxWakeups(): void {
    this.tables.discardPendingOutboxWakeups();
  }

  _flushPendingOutboxWakeups(): void {
    this.tables.flushPendingOutboxWakeups();
  }

  private projectForGrant(
    runId: RunId,
    actor: ActorContext,
    grant: KernelGrant,
    summaryBasis?: RollupPolicyConfig['summaryBasis'],
  ): ProjectedView {
    const { spec, snapshot, publicItems, restrictedAssets } = this.tables.hydrateSnapshot(runId, this.clock.nowIso());
    const input = { spec, publicItems, snapshot, actor };
    const transition = this.transitionPolicy.evaluate(input);
    const rollup = this.rollupPolicy.evaluateRun(input, summaryBasis);
    const { summary, ...baseView } = this.projectionPolicy.project(input, transition, rollup, grant, restrictedAssets);
    const { frozenPolicies, runtimeOverrides } = snapshot.run;
    const summaryReleased =
      summary !== undefined &&
      (grant.capabilities.has('read:verdicts_raw') ||
        spec.nodes.every(
          (node) =>
            (node.completionRole === 'optional_scaffold' && frozenPolicies.customPlugin === undefined) ||
            isFeedbackReleased(
              mergePolicyBundle(frozenPolicies, node.policyOverrides),
              transition.runCompleted,
              runtimeOverrides.reviewReleased,
            ),
        ));
    const runRec = this.tables.runs.get(runId);
    return {
      ...baseView,
      ...(summaryReleased ? { summary } : {}),
      projectionVersion: {
        restoreIncarnation: this.tables.restoreIncarnation,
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
      if (this.tables.contentItems.has(key)) {
        return kernelErr('CONCURRENCY_CONFLICT', `Immutable ContentItem "${key}" already exists.`);
      }
      this.tables.contentItems.set(key, item);
      return kernelOk(undefined);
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
    for (const [k, v] of this.tables.contentItems.entries()) {
      if (v.namespaceId === document.namespaceId) nsItems.set(k.split('|')[1]!, v);
    }
    const parentSpec = document.parentSpecRef
      ? this.tables.compiledSpecs.get(`${document.namespaceId}|${document.parentSpecRef.specId}@${document.parentSpecRef.version}`)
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
      if (this.tables.compiledSpecs.has(key)) {
        return kernelErr('CONCURRENCY_CONFLICT', `Immutable Spec "${key}" already registered.`);
      }
      this.tables.compiledSpecs.set(key, compiledRes.value);
      return kernelOk(compiledRes.value);
    });
  }

  async publishCompiledBatch(
    actor: ActorContext,
    input: {
      readonly items: readonly ContentItem[];
      readonly specs: readonly SpecDocument[];
    },
  ): Promise<Result<{ readonly specs: readonly CompiledSpec[]; readonly insertedItemCount: number }>> {
    const dedupedItems = new Map<string, ContentItem>();
    for (const item of input.items) {
      const key = `${item.namespaceId}|${item.itemId}@${item.version}`;
      if (dedupedItems.has(key)) continue;
      const auth = await this.guard.authorize({
        actor,
        required: ['content:write'],
        resource: { namespaceId: item.namespaceId, item },
      });
      if (!auth.ok) return auth;
      dedupedItems.set(key, item);
    }

    for (const document of input.specs) {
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
    }

    return this.writeQueue.withRunWriteLock('__publish_batch__', () => {
      const stagedItems: [string, ContentItem][] = [];
      for (const [key, item] of dedupedItems) {
        if (this.tables.contentItems.has(key)) continue;
        stagedItems.push([key, item]);
      }

      const candidateItemsByNs = new Map<NamespaceId, Map<string, ContentItem>>();
      const getNsItems = (ns: NamespaceId): Map<string, ContentItem> => {
        let map = candidateItemsByNs.get(ns);
        if (!map) {
          map = new Map<string, ContentItem>();
          for (const [k, v] of this.tables.contentItems.entries()) {
            if (v.namespaceId === ns) map.set(k.split('|')[1]!, v);
          }
          for (const [k, v] of stagedItems) {
            if (v.namespaceId === ns) map.set(k.split('|')[1]!, v);
          }
          candidateItemsByNs.set(ns, map);
        }
        return map;
      };

      const stagedSpecs = new Map<string, CompiledSpec>();
      const compiledList: CompiledSpec[] = [];
      const compiler = new DefaultSpecCompiler(this.clock.nowIso());

      for (const document of input.specs) {
        const specKey = `${document.namespaceId}|${document.specId}@${document.version}`;
        if (this.tables.compiledSpecs.has(specKey) || stagedSpecs.has(specKey)) {
          return kernelErr('CONCURRENCY_CONFLICT', `Immutable Spec "${specKey}" already registered.`);
        }
        const parentKey = document.parentSpecRef
          ? `${document.namespaceId}|${document.parentSpecRef.specId}@${document.parentSpecRef.version}`
          : undefined;
        const parentSpec = parentKey
          ? (stagedSpecs.get(parentKey) ?? this.tables.compiledSpecs.get(parentKey))
          : undefined;
        const compiledRes = compiler.compileAndValidate(document, {
          ...(parentSpec ? { parentSpec } : {}),
          items: getNsItems(document.namespaceId),
          artifactDrivers: this.artifactDrivers,
          evaluatorDrivers: this.evaluatorDrivers,
          policyPlugins: this.policyPlugins,
        });
        if (!compiledRes.ok) return compiledRes;
        stagedSpecs.set(specKey, compiledRes.value);
        compiledList.push(compiledRes.value);
      }

      for (const [key, item] of stagedItems) {
        this.tables.contentItems.set(key, item);
      }
      for (const [specKey, compiled] of stagedSpecs) {
        this.tables.compiledSpecs.set(specKey, compiled);
      }
      return kernelOk({ specs: compiledList, insertedItemCount: stagedItems.length });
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
      return kernelErr('VALIDATION_FAILED', 'actor.learnerId is required for startRun.');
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

    const payloadHash = computeJcsDigest({
      learnerId: input.actor.learnerId,
      spec: input.spec,
      policyOverrides: input.policyOverrides ?? null,
      cohortId: input.cohortId ?? null,
    });

    return this.writeQueue.withRunWriteLock('__start_run__', () => {
      const idemKey = `${input.actor.namespaceId}|${input.actor.principalId}|${input.operationId}`;
      const existing = this.tables.startRunIdem.get(idemKey);
      if (existing) {
        const runRec = this.tables.runs.get(existing.runId);
        if (!runRec || runRec.status === 'erasing') {
          return kernelErr('STATE_NOT_ALLOWED', 'The run associated with this operation was erased.');
        }
        if (existing.payloadHash !== payloadHash) {
          return kernelErr('IDEMPOTENCY_CONFLICT', 'operationId reused with a different startRun payload or learnerId.');
        }
        const view = this.projectForGrant(existing.runId, input.actor, auth.value);
        return kernelOk({ run: runRec.anchor, view });
      }

      let compiled: CompiledSpec;
      if (input.spec.kind === 'registered') {
        const found = this.tables.compiledSpecs.get(
          `${input.actor.namespaceId}|${input.spec.specId}@${input.spec.specVersion}`,
        );
        if (!found) return kernelErr('VALIDATION_FAILED', 'Registered spec not found.');
        compiled = found;
      } else {
        const nsItems = new Map<string, ContentItem>();
        for (const [k, v] of this.tables.contentItems.entries()) {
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
        this.tables.compiledSpecs.set(`${compiled.namespaceId}|${compiled.specId}@${compiled.version}`, compiled);
      }

      const compiler = new DefaultSpecCompiler(this.clock.nowIso());
      const polRes = compiler.validateStartRunOverrides(compiled, input.policyOverrides);
      if (!polRes.ok) return polRes;

      const runId = this.tables.nextId('run') as RunId;
      const learnerOpaqueId = this.tables.getOrCreateOpaqueId(input.actor.namespaceId, input.actor.learnerId!);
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

      this.tables.runs.set(runId, { anchor, nextRunSeq: 1, status: 'active' });
      this.tables.attemptsByRun.set(runId, []);
      this.tables.factsByRun.set(runId, []);
      this.tables.pendingEvals.set(runId, new Set());
      this.tables.startRunIdem.set(idemKey, { payloadHash, runId });

      const view = this.projectForGrant(runId, input.actor, auth.value);
      return kernelOk({ run: anchor, view });
    });
  }

  async executeCommand(
    actor: ActorContext,
    command: KernelCommand,
  ): Promise<Result<{ readonly fact: Fact; readonly view: ProjectedView }>> {
    const runRecPre = this.tables.runs.get(command.runId);
    if (!runRecPre || runRecPre.status !== 'active') {
      return kernelErr('STATE_NOT_ALLOWED', `Run "${command.runId}" is not active.`);
    }

    let requiredCap:
      | 'delivery:write'
      | 'observation:write'
      | 'verdict:assert'
      | 'verdict:revoke'
      | 'run:toggle_review'
      | 'run:extend_deadline';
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
      const orig = this.tables.factById.get(command.revokedFactId);
      if (!orig || orig.kind !== 'verdict' || orig.runId !== command.runId) {
        return kernelErr('VALIDATION_FAILED', `Revoked fact "${command.revokedFactId}" not found in run.`);
      }
      resolvedRevokedFact = orig;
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

    return this.writeQueue.withRunWriteLock(command.runId, () => {
      const idemKey = `${command.runId}|${command.operationId}`;
      const existing = this.tables.cmdIdem.get(idemKey);
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          return kernelErr('IDEMPOTENCY_CONFLICT', 'operationId reused with different command payload.');
        }
        const fact = this.tables.factById.get(existing.factId)!;
        const view = this.projectForGrant(command.runId, actor, auth.value);
        return kernelOk({ fact, view });
      }

      const factRes = executeCommandWriteTxOp({
        tables: this.tables,
        transitionPolicy: this.transitionPolicy,
        nowIso: this.clock.nowIso(),
        actor,
        command,
        payloadHash,
        ...(resolvedRevokedFact ? { resolvedRevokedFact } : {}),
      });
      if (!factRes.ok) return factRes;

      const view = this.projectForGrant(command.runId, actor, auth.value);
      return kernelOk({ fact: factRes.value, view });
    });
  }

  async recordTelemetry(
    actor: ActorContext,
    events: readonly TelemetryEventInput[],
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
        const run = this.tables.runs.get(ev.runId);
        if (!run || run.status === 'erasing' || run.anchor.namespaceId !== actor.namespaceId) continue;
        this.tables.telemetryEvents.push({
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
      return kernelOk({ acceptedCount });
    });
  }

  async getView(
    actor: ActorContext,
    runId: RunId,
    options?: { readonly summaryBasis?: RollupPolicyConfig['summaryBasis'] },
  ): Promise<Result<ProjectedView>> {
    return this._withWriteLock(runId, async () => {
      const runRec = this.tables.runs.get(runId);
      if (!runRec || runRec.status === 'erasing') return kernelErr('VALIDATION_FAILED', `Run "${runId}" not found.`);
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
        return kernelErr('UNAUTHORIZED', 'Switching summaryBasis is forbidden.');
      }

      return kernelOk(this.projectForGrant(runId, actor, auth.value, options?.summaryBasis));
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
    },
  ): Promise<Result<{ readonly observations: readonly ObservationFact[]; readonly nextCursor?: string }>> {
    const runRec = this.tables.runs.get(query.runId);
    if (!runRec) return kernelErr('VALIDATION_FAILED', 'Run not found.');
    const auth = await this.guard.authorize({
      actor,
      required: ['read:observations'],
      resource: { namespaceId: runRec.anchor.namespaceId, run: runRec.anchor },
    });
    if (!auth.ok) return auth;

    const obs = (this.tables.factsByRun.get(query.runId) ?? [])
      .filter((f): f is ObservationFact => f.kind === 'observation')
      .filter((o) => !query.nodeId || o.nodeId === query.nodeId)
      .filter((o) => !query.types || query.types.includes(o.observationType))
      .slice(0, query.limit);
    return kernelOk({ observations: obs });
  }

  async queryLearnerFacts(
    actor: ActorContext,
    filter: {
      readonly learnerId: PrincipalId;
      readonly objectiveIds?: readonly ObjectiveId[];
      readonly since?: string;
      readonly cursor?: string;
      readonly limit: number;
    },
  ): Promise<Result<{ readonly facts: readonly Fact[]; readonly nextCursor?: string }>> {
    const auth = await this.guard.authorize({
      actor,
      required: ['read:learner_history'],
      resource: { namespaceId: actor.namespaceId },
    });
    if (!auth.ok) return auth;

    const hasRawVerdicts = auth.value.capabilities.has('read:verdicts_raw');
    const nowIso = this.clock.nowIso();
    const out: Fact[] = [];
    for (const [runId, rec] of this.tables.runs.entries()) {
      if (rec.status === 'erasing') continue;
      if (rec.anchor.namespaceId !== actor.namespaceId || rec.anchor.learnerId !== filter.learnerId) continue;
      const runFacts = this.tables.factsByRun.get(runId) ?? [];
      if (hasRawVerdicts) {
        out.push(...runFacts);
        continue;
      }
      const { spec, snapshot, publicItems } = this.tables.hydrateSnapshot(runId, nowIso);
      const transition = this.transitionPolicy.evaluate({ spec, publicItems, snapshot, actor });
      const nodeById = new Map(spec.nodes.map((n) => [n.nodeId, n] as const));
      for (const fact of runFacts) {
        if (fact.kind !== 'verdict') {
          out.push(fact);
          continue;
        }
        const delId = fact.target.scope === 'slot' ? fact.target.deliveryId : fact.target.triggerDeliveryId;
        const delFact = this.tables.factById.get(delId);
        const targetNodeId = delFact?.kind === 'delivery' ? delFact.nodeId : undefined;
        const targetNode = targetNodeId !== undefined ? nodeById.get(targetNodeId) : undefined;
        const policy = mergePolicyBundle(rec.anchor.frozenPolicies, targetNode?.policyOverrides);
        if (
          !isFeedbackReleased(policy, transition.runCompleted, rec.anchor.runtimeOverrides.reviewReleased) ||
          (targetNodeId !== undefined &&
            policy.feedback.mode === 'run_summary_only' &&
            policy.feedback.allowPerNodeBreakdown === false)
        ) {
          continue;
        }
        out.push(fact);
      }
    }
    return kernelOk({ facts: out.slice(0, filter.limit) });
  }

  async pollOutboxSince(
    actor: ActorContext,
    query: { readonly cursor?: string; readonly limit: number },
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
      .filter((o) => !(o.entry.kind === 'fact' && this.tables.runs.get(o.entry.fact.runId)?.status === 'erasing'))
      .slice(0, query.limit);
    const nextCursor = matched.length > 0 ? matched[matched.length - 1]!.entry.cursor : query.cursor ?? 'seq:0';
    return kernelOk({ entries: matched.map((m) => m.entry), nextCursor });
  }

  async subscribeOutboxWakeup(
    actor: ActorContext,
    handler: (latestCursor: string) => void,
  ): Promise<Result<() => void>> {
    const auth = await this.guard.authorize({
      actor,
      required: ['read:outbox'],
      resource: { namespaceId: actor.namespaceId },
    });
    if (!auth.ok) return auth;

    const sub = { namespaces: new Set(auth.value.readableNamespaces ?? []), handler };
    this.tables.wakeupHandlers.add(sub);
    return kernelOk(() => {
      this.tables.wakeupHandlers.delete(sub);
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
    },
  ): Promise<Result<CohortSummary>> {
    const auth = await this.guard.authorize({
      actor,
      required: ['read:cohort_summary'],
      resource: { namespaceId: actor.namespaceId, cohortId: query.cohortId },
    });
    if (!auth.ok) return auth;
    return kernelErr('PRIVACY_THRESHOLD_UNMET', 'Cohort summary frozen-bucket projector is scheduled for V2-A.');
  }

  async getAuthorizedRunBootstrap(
    actor: ActorContext,
    runId: RunId,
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

      const runRec = this.tables.runs.get(runId);
      if (!runRec) return kernelErr('VALIDATION_FAILED', `Run "${runId}" not found.`);
      const spec = this.tables.compiledSpecs.get(
        `${runRec.anchor.namespaceId}|${runRec.anchor.specId}@${runRec.anchor.specVersion}`,
      );
      if (!spec) return kernelErr('VALIDATION_FAILED', `CompiledSpec not found for run "${runId}".`);

      return kernelOk({
        runId,
        spec,
        publicItems: this.tables.collectPublicItemsForSpec(runRec.anchor.namespaceId, spec),
        view: viewRes.value,
      });
    });
  }

  getPrincipalOpaqueId(namespaceId: NamespaceId, principalId: PrincipalId): ActorOpaqueId | undefined {
    return this.tables.principalBindings.get(`${namespaceId}|${principalId}`);
  }

  ensurePrincipalOpaqueId(
    namespaceId: NamespaceId,
    principalId: PrincipalId,
  ): { readonly actorOpaqueId: ActorOpaqueId; readonly created: boolean } {
    return this.tables.ensurePrincipalOpaqueId(namespaceId, principalId);
  }

  getRunAnchor(runId: RunId): RunAnchor | undefined {
    return this.tables.runs.get(runId)?.anchor;
  }

  getContentItem(namespaceId: NamespaceId, itemId: ItemId, version: ItemVersion): ContentItem | undefined {
    return this.tables.contentItems.get(`${namespaceId}|${itemId}@${version}`);
  }

  getCompiledSpec(namespaceId: NamespaceId, specId: SpecId, specVersion: SpecVersion): CompiledSpec | undefined {
    return this.tables.compiledSpecs.get(`${namespaceId}|${specId}@${specVersion}`);
  }

  readRunAnchors(namespaceId: NamespaceId, learnerId?: string): IterableIterator<RunAnchor> {
    return this.tables.readRunAnchors(namespaceId, learnerId);
  }

  async readRunReviewEvidence(actor: ActorContext, runId: RunId) {
    return this._withWriteLock(runId, async () => {
      const run = this.tables.runs.get(runId);
      if (!run || run.status === 'erasing') {
        return kernelErr<readonly (VerdictFact | ObservationFact)[]>('UNAUTHORIZED', 'Run evidence is unavailable.');
      }
      const auth = await this.guard.authorize({
        actor,
        required: ['read:outbox', 'read:verdicts_raw'],
        resource: { namespaceId: run.anchor.namespaceId, run: run.anchor },
      });
      if (!auth.ok) return auth;
      return kernelOk<readonly (VerdictFact | ObservationFact)[]>(
        (this.tables.factsByRun.get(runId) ?? []).filter(
          (fact): fact is VerdictFact | ObservationFact =>
            fact.kind === 'verdict' ||
            (fact.kind === 'observation' && fact.observationType === 'hint' && fact.nodeId !== undefined),
        ),
      );
    });
  }

  readRunTelemetry(
    namespaceId: NamespaceId,
    runIds: ReadonlySet<RunId>,
  ): ReadonlyMap<RunId, readonly Readonly<TelemetryTableRow>[]> {
    return this.tables.readRunTelemetry(namespaceId, runIds);
  }

  readOutboxSlice(options?: {
    readonly namespaceId?: NamespaceId;
    readonly afterSeq?: number;
  }): readonly { readonly seq: number; readonly entry: OutboxEntry }[] {
    return this.tables.readOutboxSlice(options);
  }

  forceEraseForAuthority(input: ForceEraseAuthorityInput): readonly RunId[] {
    return forceEraseForAuthorityOp(this.tables, input);
  }

  exportPersistenceSnapshot(): KernelPersistenceSnapshot {
    return this.tables.exportSnapshot();
  }

  hydrateFromPersistenceSnapshot(snap: KernelPersistenceSnapshot): void {
    this.tables.hydrateFromSnapshot(snap);
  }
}
