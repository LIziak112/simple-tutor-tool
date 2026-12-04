/**
 * Layer 1 Normalized In-Memory State Tables & Snapshot Pack/Unpack Collaborator
 *
 * Mirrors the exact normalized relational tables of `schema.sql` (`content_items`,
 * `compiled_specs`, `principal_bindings`, `runs`, `attempts`, `facts`, `start_run_idempotency`,
 * `command_idempotency`, `outbox`, `telemetry_events`) and handles deterministic snapshot
 * hydration/export for `SqliteKernelStore`.
 */
import type {
  ActorOpaqueId,
  AttemptAnchor,
  AttemptId,
  CompiledSpec,
  ContentItem,
  DeliveryFact,
  DeliveryId,
  Fact,
  FactId,
  FactSnapshot,
  LifecycleEvent,
  NamespaceId,
  NodeId,
  ObservationFact,
  OperationId,
  OutboxEntry,
  PrincipalId,
  PublicContentItem,
  Result,
  RunAnchor,
  RunId,
  VerdictFact,
  VerdictTarget,
} from '@learning-kernel/core';

export interface RunTableRecord {
  anchor: RunAnchor;
  nextRunSeq: number;
  status: 'active' | 'settled' | 'erasing';
}

export interface TelemetryTableRow {
  readonly namespaceId: NamespaceId;
  readonly runId: RunId;
  readonly nodeId?: NodeId;
  readonly eventType: string;
  readonly clientAt: string;
  readonly recordedAt: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface KernelPersistenceSnapshot {
  readonly contentItems: ContentItem[];
  readonly compiledSpecs: CompiledSpec[];
  readonly principalBindings: {
    namespaceId: NamespaceId;
    principalId: PrincipalId;
    actorOpaqueId: ActorOpaqueId;
  }[];
  readonly runs: RunTableRecord[];
  readonly attempts: AttemptAnchor[];
  readonly facts: Fact[];
  readonly startRunIdem: {
    namespaceId: NamespaceId;
    actorId: PrincipalId;
    operationId: OperationId;
    payloadHash: string;
    runId: RunId;
  }[];
  readonly cmdIdem: {
    runId: RunId;
    operationId: OperationId;
    payloadHash: string;
    factId: FactId;
  }[];
  readonly outbox: { seq: number; entry: OutboxEntry }[];
  readonly telemetryEvents: TelemetryTableRow[];
  readonly pendingEvals: { runId: RunId; deliveryIds: DeliveryId[] }[];
  readonly idCounter: number;
  readonly outboxSeqCounter: number;
}

export function kernelErr<T>(
  code: import('@learning-kernel/core').KernelErrorCode,
  message: string,
  retryable = false,
  details?: Readonly<Record<string, unknown>>,
): Result<T> {
  return {
    ok: false,
    error: { code, message, retryable, ...(details !== undefined ? { details } : {}) },
  };
}

export function kernelOk<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function stripRestrictedAssets(item: ContentItem): PublicContentItem {
  const { restrictedAssets: _removed, ...pub } = item;
  return pub;
}

export function verdictTargetKey(t: VerdictTarget): string {
  if (t.scope === 'slot') {
    return JSON.stringify(['slot', t.deliveryId, t.slotId, t.unitId, t.objectiveId ?? null]);
  }
  return JSON.stringify(['attempt_joint', t.attemptId, t.deliveryWatermarkRunSeq, t.unitId, t.objectiveId ?? null]);
}

export class KernelStateTables {
  readonly contentItems = new Map<string, ContentItem>();
  readonly compiledSpecs = new Map<string, CompiledSpec>();
  readonly principalBindings = new Map<string, ActorOpaqueId>();
  readonly runs = new Map<RunId, RunTableRecord>();
  readonly attemptsByRun = new Map<RunId, AttemptAnchor[]>();
  readonly factsByRun = new Map<RunId, Fact[]>();
  readonly factById = new Map<FactId, Fact>();
  readonly pendingEvals = new Map<RunId, Set<DeliveryId>>();
  readonly startRunIdem = new Map<string, { payloadHash: string; runId: RunId }>();
  readonly cmdIdem = new Map<string, { payloadHash: string; factId: FactId }>();
  readonly outbox: { seq: number; entry: OutboxEntry }[] = [];
  readonly telemetryEvents: TelemetryTableRow[] = [];
  readonly wakeupHandlers = new Set<{
    readonly namespaces: ReadonlySet<NamespaceId>;
    readonly handler: (cursor: string) => void;
  }>();

  idCounter = 0;
  restoreIncarnation: number;
  useIncarnationPrefix: boolean;
  outboxSeqCounter = 0;
  private deferWakeups = 0;
  private committedOutboxSeq: number | undefined;
  private pendingWakeups: { ns: NamespaceId; cursor: string }[] = [];

  constructor(restoreIncarnation = 1, useIncarnationPrefix?: boolean) {
    this.restoreIncarnation = restoreIncarnation;
    this.useIncarnationPrefix = useIncarnationPrefix ?? restoreIncarnation > 1;
  }

  nextId(prefix: string): string {
    this.idCounter += 1;
    return this.useIncarnationPrefix
      ? `i${this.restoreIncarnation}:${prefix}_${this.idCounter}`
      : `${prefix}_${this.idCounter}`;
  }

  getOrCreateOpaqueId(ns: NamespaceId, principalId: PrincipalId): ActorOpaqueId {
    const key = `${ns}|${principalId}`;
    let opq = this.principalBindings.get(key);
    if (!opq) {
      opq = this.nextId('opq') as ActorOpaqueId;
      this.principalBindings.set(key, opq);
    }
    return opq;
  }

  ensurePrincipalOpaqueId(
    namespaceId: NamespaceId,
    principalId: PrincipalId,
  ): { readonly actorOpaqueId: ActorOpaqueId; readonly created: boolean } {
    const key = `${namespaceId}|${principalId}`;
    const existing = this.principalBindings.get(key);
    if (existing) return { actorOpaqueId: existing, created: false };
    return { actorOpaqueId: this.getOrCreateOpaqueId(namespaceId, principalId), created: true };
  }

  setDeferOutboxWakeup(defer: boolean): void {
    if (defer && this.deferWakeups === 0) this.committedOutboxSeq = this.outboxSeqCounter;
    this.deferWakeups += defer ? 1 : -1;
    if (this.deferWakeups === 0) this.committedOutboxSeq = undefined;
  }

  discardPendingOutboxWakeups(): void {
    this.pendingWakeups = [];
  }

  flushPendingOutboxWakeups(): void {
    if (this.deferWakeups > 0) return;
    const batch = this.pendingWakeups;
    this.pendingWakeups = [];
    for (const item of batch) {
      this.notifyOutbox(item.ns, item.cursor);
    }
  }

  notifyOutbox(ns: NamespaceId, cursor: string): void {
    if (this.deferWakeups > 0) {
      this.pendingWakeups.push({ ns, cursor });
      return;
    }
    for (const sub of this.wakeupHandlers) {
      if (!sub.namespaces.has(ns)) continue;
      try {
        sub.handler(cursor);
      } catch {
        /* Subscriber error cannot roll back committed state. */
      }
    }
  }

  appendOutboxFact(ns: NamespaceId, fact: Fact): string {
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

  appendLifecycleOutbox(namespaceId: NamespaceId, recordedAt: string, event: LifecycleEvent): string {
    this.outboxSeqCounter += 1;
    const cursor = `seq:${this.outboxSeqCounter}`;
    const entry: OutboxEntry = {
      schemaVersion: 1,
      cursor,
      namespaceId,
      recordedAt,
      kind: 'lifecycle',
      event,
    };
    this.outbox.push({ seq: this.outboxSeqCounter, entry });
    this.notifyOutbox(namespaceId, cursor);
    return cursor;
  }

  purgeRunRows(runIds: ReadonlySet<string>, namespaceId?: NamespaceId): number {
    for (const runId of this.runs.keys()) {
      if (!runIds.has(runId)) continue;
      for (const fact of this.factsByRun.get(runId) ?? []) this.factById.delete(fact.factId);
      this.factsByRun.delete(runId);
      this.attemptsByRun.delete(runId);
      this.pendingEvals.delete(runId);
      this.runs.delete(runId);
    }
    for (const [key, entry] of this.startRunIdem) {
      if (!this.runs.has(entry.runId) && (!namespaceId || key.startsWith(`${namespaceId}|`))) {
        this.startRunIdem.delete(key);
      }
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
      if (
        item.entry.kind === 'fact' &&
        runIds.has(item.entry.fact.runId) &&
        (!namespaceId || item.entry.namespaceId === namespaceId)
      ) {
        continue;
      }
      this.outbox[nextOutbox++] = item;
    }
    const removed = this.outbox.length - nextOutbox;
    this.outbox.length = nextOutbox;
    return removed;
  }

  hydrateSnapshot(
    runId: RunId,
    nowIso: string,
  ): {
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
    for (const a of attempts) (attemptsByNode[a.nodeId] ??= []).push(a);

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
      } else if (f.target.scope === 'slot') {
        (verdictsByDelivery[f.target.deliveryId] ??= []).push(f);
      } else {
        (jointVerdictsByAttempt[f.target.attemptId] ??= []).push(f);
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
        now: nowIso,
      },
      publicItems,
      restrictedAssets,
    };
  }

  collectPublicItemsForSpec(namespaceId: NamespaceId, spec: CompiledSpec): readonly PublicContentItem[] {
    const seen = new Set<string>();
    const publicItems: PublicContentItem[] = [];
    const collectItem = (itemId: string, version: string) => {
      const refKey = `${itemId}@${version}`;
      if (seen.has(refKey)) return;
      seen.add(refKey);
      const item = this.contentItems.get(`${namespaceId}|${refKey}`);
      if (item) publicItems.push(stripRestrictedAssets(item));
    };
    for (const node of spec.nodes) {
      for (const mref of node.materialRefs) collectItem(mref.itemId, mref.version);
      for (const slot of node.slots) {
        if (slot.itemRef) collectItem(slot.itemRef.itemId, slot.itemRef.version);
      }
    }
    return publicItems;
  }

  *readRunAnchors(namespaceId: NamespaceId, learnerId?: string): IterableIterator<RunAnchor> {
    for (const { anchor, status } of this.runs.values()) {
      if (status !== 'erasing' && anchor.namespaceId === namespaceId && (learnerId === undefined || anchor.learnerId === learnerId)) {
        yield anchor;
      }
    }
  }

  readRunTelemetry(namespaceId: NamespaceId, runIds: ReadonlySet<RunId>): ReadonlyMap<RunId, readonly Readonly<TelemetryTableRow>[]> {
    const eventsByRun = new Map<RunId, TelemetryTableRow[]>();
    for (const event of this.telemetryEvents) {
      if (event.namespaceId !== namespaceId || !runIds.has(event.runId)) continue;
      const events = eventsByRun.get(event.runId) ?? [];
      events.push(event);
      eventsByRun.set(event.runId, events);
    }
    return eventsByRun;
  }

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

  exportSnapshot(): KernelPersistenceSnapshot {
    return {
      contentItems: Array.from(this.contentItems.values()),
      compiledSpecs: Array.from(this.compiledSpecs.values()),
      principalBindings: Array.from(this.principalBindings.entries()).map(([k, actorOpaqueId]) => {
        const idx = k.indexOf('|');
        return { namespaceId: k.slice(0, idx) as NamespaceId, principalId: k.slice(idx + 1) as PrincipalId, actorOpaqueId };
      }),
      runs: Array.from(this.runs.values(), (r) => ({ ...r })),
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

  hydrateFromSnapshot(snap: KernelPersistenceSnapshot): void {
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
    for (const a of snap.attempts) this.attemptsByRun.get(a.runId)?.push(a);
    for (const f of snap.facts) {
      this.factsByRun.get(f.runId)?.push(f);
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
    for (const o of snap.outbox) this.outbox.push({ seq: o.seq, entry: o.entry });
    this.telemetryEvents.length = 0;
    for (const t of snap.telemetryEvents) this.telemetryEvents.push(t);
    this.idCounter = snap.idCounter;
    this.outboxSeqCounter = snap.outboxSeqCounter;
  }
}
