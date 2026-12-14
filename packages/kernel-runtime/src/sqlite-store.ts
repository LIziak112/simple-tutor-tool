/**
 * Layer 1 Production SQLite Persistence Store (better-sqlite3 + schema.sql)
 *
 * Persists every normalized table from `schema.sql` inside atomic SQLite
 * transactions (`BEGIN IMMEDIATE` / WAL / FOREIGN KEYS ON) and supports full
 * crash/process-restart hydration back into TransactionalKernelEngine & V2RuntimeSubsystems.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type {
  ActorContext,
  ActorOpaqueId,
  AttemptAnchor,
  CandidateVerdictDraft,
  CompiledSpec,
  ContentItem,
  Fact,
  FactId,
  KernelCommand,
  NamespaceId,
  NodeId,
  OperationId,
  OutboxEntry,
  PrincipalId,
  RunAnchor,
  RunId,
  SpecDocument,
  StartRunSpecInput,
  TelemetryEventInput,
} from '@learning-kernel/core';
import { TransactionalKernelEngine, type KernelEngineOptions } from './kernel-engine.js';
import { V2RuntimeSubsystems, type EvalJobRecord } from './v2a-subsystems.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveSchemaSqlPath(): string {
  const candidates = [
    path.join(__dirname, 'schema.sql'),
    path.join(__dirname, '..', 'src', 'schema.sql'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`schema.sql not found in: ${candidates.join(', ')}`);
}

type SqlValue = string | number | null;
type EngineSnapshot = ReturnType<TransactionalKernelEngine['exportPersistenceSnapshot']>;
type SubsystemSnapshot = ReturnType<V2RuntimeSubsystems['exportPersistenceSnapshot']>;
const FAR_FUTURE = '2099-12-31T23:59:59.000Z';
const EPOCH = '2026-01-01T00:00:00.000Z';

export class SqliteKernelStore {
  public readonly db: Database.Database;
  public readonly databasePath: string;

  constructor(databasePath: string) {
    this.databasePath = databasePath;
    this.db = new Database(databasePath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 5000');

    const schemaSql = fs.readFileSync(resolveSchemaSqlPath(), 'utf8');
    this.db.exec(schemaSql);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kernel_meta_counters (
        counter_key TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS erased_runs_queue (
        run_id TEXT PRIMARY KEY,
        namespace_id TEXT NOT NULL,
        queued INTEGER NOT NULL DEFAULT 1
      );
    `);
  }

  private persisted = new Map<string, Map<string, readonly SqlValue[]>>();
  private telemetryIds = new Map<EngineSnapshot['telemetryEvents'][number], number | bigint>();
  private readonly jsonCache = new WeakMap<object, string>();

  private json(value: object): string {
    const cached = this.jsonCache.get(value);
    if (cached !== undefined) return cached;
    const json = JSON.stringify(value);
    this.jsonCache.set(value, json);
    return json;
  }

  /** Atomically persist changed normalized rows and optional writes in the same SQLite database. */
  persist(engine: TransactionalKernelEngine, subsystems?: V2RuntimeSubsystems, writeCompanion?: () => void): void {
    const snap = engine.exportPersistenceSnapshot();
    const subSnap = subsystems?.exportPersistenceSnapshot();
    const changes = this.normalizedRows(snap, subSnap);
    const nextTelemetryIds = new Map(this.telemetryIds);
    this.db.transaction(() => {
      for (const { table, columns, keyCount, rows } of [...changes].reverse()) {
        const previous = this.persisted.get(table);
        if (!previous) continue;
        const where = columns.split(', ', keyCount).map(column => column + ' = ?').join(' AND ');
        const remove = this.db.prepare('DELETE FROM ' + table + ' WHERE ' + where);
        for (const [key, old] of previous) {
          if (!rows.has(key)) remove.run(...old.slice(0, keyCount));
        }
      }

      for (const { table, columns, keyCount, rows } of changes) {
        const previous = this.persisted.get(table);
        const names = columns.split(', ');
        const keys = names.slice(0, keyCount).join(', ');
        const updated = names.slice(keyCount).map(column => column + ' = excluded.' + column).join(', ');
        const upsert = this.db.prepare('INSERT INTO ' + table + ' (' + columns + ') VALUES (' +
          names.map(() => '?').join(', ') + ') ON CONFLICT(' + keys + ') DO UPDATE SET ' + updated);
        for (const [key, values] of rows) {
          const old = previous?.get(key);
          if (!old || values.some((value, index) => value !== old[index])) upsert.run(...values);
        }
      }

      const liveEvents = new Set(snap.telemetryEvents);
      const removeEvent = this.db.prepare('DELETE FROM telemetry_events WHERE event_id = ?');
      for (const [event, id] of this.telemetryIds) {
        if (liveEvents.has(event)) continue;
        removeEvent.run(id);
        nextTelemetryIds.delete(event);
      }
      const addEvent = this.db.prepare(`
        INSERT INTO telemetry_events (namespace_id, run_id, node_id, event_type, client_at, recorded_at, expires_at, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const event of liveEvents) {
        if (nextTelemetryIds.has(event)) continue;
        const result = addEvent.run(event.namespaceId, event.runId, event.nodeId ?? null, event.eventType,
          event.clientAt, event.recordedAt, FAR_FUTURE, this.json(event.payload));
        nextTelemetryIds.set(event, result.lastInsertRowid);
      }

      const upsertCounter = this.db.prepare(`
        INSERT INTO kernel_meta_counters (counter_key, value) VALUES (?, ?)
        ON CONFLICT(counter_key) DO UPDATE SET value = excluded.value WHERE excluded.value > kernel_meta_counters.value
      `);
      upsertCounter.run('idCounter', snap.idCounter);
      upsertCounter.run('outboxSeqCounter', snap.outboxSeqCounter);
      if (subSnap) {
        upsertCounter.run('jobCounter', subSnap.jobCounter);
        upsertCounter.run('execCounter', subSnap.execCounter);
      }
      writeCompanion?.();
    }).immediate();

    for (const { table, rows } of changes) this.persisted.set(table, rows);
    this.telemetryIds = nextTelemetryIds;
  }

  private normalizedRows(snap: EngineSnapshot, subSnap?: SubsystemSnapshot) {
    const changes: Array<{ table: string; columns: string; keyCount: number; rows: Map<string, readonly SqlValue[]> }> = [];
    function add<T>(table: string, columns: string, keyCount: number, items: Iterable<T>, fields: (item: T) => readonly SqlValue[]) {
      const rows = new Map<string, readonly SqlValue[]>();
      for (const item of items) {
        const values = fields(item);
        rows.set(JSON.stringify(values.slice(0, keyCount)), values);
      }
      changes.push({ table, columns, keyCount, rows });
    }

    add('content_items', 'namespace_id, item_id, version, schema_version, kind, visibility, owner_principal_id, payload_json, created_at',
      3, snap.contentItems, x => [x.namespaceId, x.itemId, x.version, x.schemaVersion, x.kind, x.visibility, x.ownerPrincipalId, this.json(x), x.createdAt]);
    add('compiled_specs', 'namespace_id, spec_id, version, ephemeral, integrity_digest, spec_json, ref_count, compiled_at',
      3, snap.compiledSpecs, x => [x.namespaceId, x.specId, x.version, Number(x.ephemeral), x.integrityDigest, this.json(x), 0, x.compiledAt]);
    add('principal_bindings', 'namespace_id, actor_opaque_id, principal_id, tombstoned_at, created_at', 2,
      snap.principalBindings, x => [x.namespaceId, x.actorOpaqueId, x.principalId, null, EPOCH]);
    add('runs', 'run_id, namespace_id, schema_version, spec_id, spec_version, spec_integrity_digest, learner_id, learner_opaque_id, cohort_id, rollup_rule_version, policy_revision, deadline_revision, status, run_json, next_run_seq, created_at',
      1, snap.runs, ({ anchor: a, status, nextRunSeq }) => [a.runId, a.namespaceId, a.schemaVersion, a.specId, a.specVersion, a.specIntegrityDigest,
        a.learnerId, a.learnerOpaqueId, a.cohortId ?? null, a.rollupRuleVersion, a.policyRevision, a.deadlineRevision, status, this.json(a), nextRunSeq, a.createdAt]);
    add('attempts', 'attempt_id, run_id, node_id, sequence, created_at', 1,
      snap.attempts, x => [x.attemptId, x.runId, x.nodeId, x.sequence, x.createdAt]);
    add('facts', 'fact_id, run_id, run_seq, kind, node_id, attempt_id, operation_id, execution_id, fact_json, recorded_at', 1,
      snap.facts, x => [x.factId, x.runId, x.runSeq, x.kind, 'nodeId' in x ? x.nodeId ?? null : null,
        'attemptId' in x ? x.attemptId ?? null : null, x.operationId, null, this.json(x), x.recordedAt]);
    add('start_run_idempotency', 'namespace_id, actor_id, operation_id, payload_hash, run_id, expires_at', 3,
      snap.startRunIdem, x => [x.namespaceId, x.actorId, x.operationId, x.payloadHash, x.runId, FAR_FUTURE]);
    add('command_idempotency', 'run_id, operation_id, payload_hash, fact_id, expires_at', 2,
      snap.cmdIdem, x => [x.runId, x.operationId, x.payloadHash, x.factId, FAR_FUTURE]);
    add('outbox', 'outbox_seq, namespace_id, run_id, kind, entry_json, recorded_at, expires_at', 1, snap.outbox,
      ({ seq, entry }) => [seq, entry.namespaceId, entry.kind === 'fact' ? entry.fact.runId : ('runId' in entry.event ? entry.event.runId : null),
        entry.kind, this.json(entry), entry.recordedAt, FAR_FUTURE]);

    if (subSnap) {
      const runs = new Set(snap.runs.map(r => r.anchor.runId));
      add('eval_jobs', 'job_id, run_id, node_id, attempt_id, trigger_delivery_id, watermark_run_seq, status, execution_id, attempts, payload_json, created_at', 1,
        subSnap.jobs.filter(job => runs.has(job.runId)),
        j => [j.jobId, j.runId, j.nodeId, j.attemptId, j.triggerDeliveryId, j.deliveryWatermarkRunSeq, j.status,
          j.executionId ?? null, j.attempts, JSON.stringify(j), EPOCH]);
      const queued = new Map(subSnap.erasedRunQueue.map(q => [q.runId, q.namespaceId]));
      const erased = new Set([...subSnap.erasedRuns, ...queued.keys()]);
      add('erased_runs_queue', 'run_id, namespace_id, queued', 1, erased, id => [id, queued.get(id) ?? '', Number(queued.has(id))]);
    }
    return changes;
  }

  /** Hydrate engine & V2 subsystem state from the persisted SQLite tables. */
  hydrate(engine: TransactionalKernelEngine, subsystems?: V2RuntimeSubsystems): void {
    const contentItems = (this.db.prepare('SELECT payload_json FROM content_items').all() as { payload_json: string }[]).map(
      (r) => JSON.parse(r.payload_json) as ContentItem
    );
    const compiledSpecs = (this.db.prepare('SELECT spec_json FROM compiled_specs').all() as { spec_json: string }[]).map(
      (r) => JSON.parse(r.spec_json) as CompiledSpec
    );
    const principalBindings = (
      this.db.prepare('SELECT namespace_id, principal_id, actor_opaque_id FROM principal_bindings WHERE principal_id IS NOT NULL').all() as {
        namespace_id: NamespaceId;
        principal_id: PrincipalId;
        actor_opaque_id: ActorOpaqueId;
      }[]
    ).map((r) => ({ namespaceId: r.namespace_id, principalId: r.principal_id, actorOpaqueId: r.actor_opaque_id }));

    const runs = (
      this.db.prepare('SELECT run_json, next_run_seq, status FROM runs').all() as {
        run_json: string;
        next_run_seq: number;
        status: 'active' | 'settled' | 'erasing';
      }[]
    ).map((r) => ({
      anchor: JSON.parse(r.run_json) as RunAnchor,
      nextRunSeq: r.next_run_seq,
      status: r.status,
    }));

    const attempts = (
      this.db.prepare('SELECT attempt_id, run_id, node_id, sequence, created_at FROM attempts ORDER BY sequence ASC').all() as {
        attempt_id: string;
        run_id: RunId;
        node_id: NodeId;
        sequence: number;
        created_at: string;
      }[]
    ).map(
      (r): AttemptAnchor => ({
        attemptId: r.attempt_id as AttemptAnchor['attemptId'],
        runId: r.run_id,
        nodeId: r.node_id,
        sequence: r.sequence,
        createdAt: r.created_at,
      })
    );

    const facts = (this.db.prepare('SELECT fact_json FROM facts ORDER BY run_seq ASC').all() as { fact_json: string }[]).map(
      (r) => JSON.parse(r.fact_json) as Fact
    );

    const startRunIdem = (
      this.db.prepare('SELECT namespace_id, actor_id, operation_id, payload_hash, run_id FROM start_run_idempotency').all() as {
        namespace_id: NamespaceId;
        actor_id: PrincipalId;
        operation_id: OperationId;
        payload_hash: string;
        run_id: RunId;
      }[]
    ).map((r) => ({
      namespaceId: r.namespace_id,
      actorId: r.actor_id,
      operationId: r.operation_id,
      payloadHash: r.payload_hash,
      runId: r.run_id,
    }));

    const cmdIdem = (
      this.db.prepare('SELECT run_id, operation_id, payload_hash, fact_id FROM command_idempotency').all() as {
        run_id: RunId;
        operation_id: OperationId;
        payload_hash: string;
        fact_id: FactId;
      }[]
    ).map((r) => ({
      runId: r.run_id,
      operationId: r.operation_id,
      payloadHash: r.payload_hash,
      factId: r.fact_id,
    }));

    const outbox = (
      this.db.prepare('SELECT outbox_seq, entry_json FROM outbox ORDER BY outbox_seq ASC').all() as {
        outbox_seq: number;
        entry_json: string;
      }[]
    ).map((r) => ({ seq: r.outbox_seq, entry: JSON.parse(r.entry_json) as OutboxEntry }));

    const telemetryRows = (
      this.db
        .prepare('SELECT event_id, namespace_id, run_id, node_id, event_type, client_at, recorded_at, payload_json FROM telemetry_events ORDER BY event_id ASC')
        .all() as {
        event_id: number;
        namespace_id: NamespaceId;
        run_id: RunId;
        node_id: NodeId | null;
        event_type: string;
        client_at: string;
        recorded_at: string;
        payload_json: string;
      }[]
    );
    const telemetryEvents = telemetryRows.map((r) => ({
      namespaceId: r.namespace_id,
      runId: r.run_id,
      ...(r.node_id !== null ? { nodeId: r.node_id } : {}),
      eventType: r.event_type,
      clientAt: r.client_at,
      recordedAt: r.recorded_at,
      payload: JSON.parse(r.payload_json) as Readonly<Record<string, unknown>>,
    }));

    this.telemetryIds = new Map(telemetryEvents.map((event, index) => [event, telemetryRows[index]!.event_id]));

    const maxNumericSuffix = (ids: readonly string[]): number => {
      let max = 0;
      for (const id of ids) {
        const m = /_(\d+)$/.exec(id);
        if (m) {
          const n = Number(m[1]);
          if (Number.isSafeInteger(n) && n > max) max = n;
        }
      }
      return max;
    };

    const persistedCounters = new Map<string, number>();
    for (const row of this.db.prepare('SELECT counter_key, value FROM kernel_meta_counters').all() as { counter_key: string; value: number }[]) {
      persistedCounters.set(row.counter_key, row.value);
    }

    const maxExistingId = maxNumericSuffix([
      ...runs.map((r) => r.anchor.runId),
      ...runs.map((r) => r.anchor.learnerOpaqueId),
      ...attempts.map((a) => a.attemptId),
      ...facts.map((f) => f.factId),
      ...principalBindings.map((b) => b.actorOpaqueId),
    ]);
    const sqliteOutboxSeq = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='outbox'").pluck().get();
    const maxOutboxSeq = outbox.reduce((m, o) => Math.max(m, o.seq), Math.max(
      persistedCounters.get('outboxSeqCounter') ?? 0, typeof sqliteOutboxSeq === 'number' ? sqliteOutboxSeq : 0,
    ));
    const idCounter = Math.max(
      persistedCounters.get('idCounter') ?? 0,
      maxExistingId,
      runs.length + attempts.length + facts.length + principalBindings.length + 100
    );

    engine.hydrateFromPersistenceSnapshot({
      contentItems,
      compiledSpecs,
      principalBindings,
      runs,
      attempts,
      facts,
      startRunIdem,
      cmdIdem,
      outbox,
      telemetryEvents,
      pendingEvals: [],
      idCounter,
      outboxSeqCounter: maxOutboxSeq,
    });

    if (subsystems) {
      const jobs = (this.db.prepare('SELECT payload_json FROM eval_jobs').all() as { payload_json: string }[]).map(
        (r) => JSON.parse(r.payload_json) as EvalJobRecord
      );
      const committedExecutionIds = jobs.filter((j) => j.status === 'completed' && j.executionId).map((j) => j.executionId!);
      const erasedRows = this.db
        .prepare('SELECT run_id, namespace_id, queued FROM erased_runs_queue')
        .all() as { run_id: RunId; namespace_id: NamespaceId; queued: number }[];
      const erasedRuns = erasedRows.map((r) => r.run_id);
      const erasedRunQueue = erasedRows
        .filter((r) => r.queued === 1)
        .map((r) => ({ namespaceId: r.namespace_id, runId: r.run_id }));
      const maxJobId = maxNumericSuffix(jobs.map((j) => j.jobId));
      const maxExecId = maxNumericSuffix(committedExecutionIds);
      subsystems.hydrateFromPersistenceSnapshot({
        jobs,
        committedExecutionIds,
        erasedRuns,
        erasedRunQueue,
        jobCounter: Math.max(persistedCounters.get('jobCounter') ?? 0, maxJobId, jobs.length + 100),
        execCounter: Math.max(persistedCounters.get('execCounter') ?? 0, maxExecId, jobs.length + 100),
      });
    }
    this.persisted = new Map(this.normalizedRows(
      engine.exportPersistenceSnapshot(), subsystems?.exportPersistenceSnapshot(),
    ).map(({ table, rows }) => [table, rows]));
  }

  /** Run SQLite integrity_check and foreign_key_check. */
  verifyIntegrity(): { integrity: string; foreignKeyViolations: number } {
    const ic = this.db.pragma('integrity_check', { simple: true }) as string;
    const fk = this.db.pragma('foreign_key_check') as unknown[];
    return { integrity: ic, foreignKeyViolations: fk.length };
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Production convenience facade combining TransactionalKernelEngine, V2RuntimeSubsystems,
 * and SqliteKernelStore with automatic startup hydration and atomic post-write persistence.
 */
export class PersistentSqliteKernel {
  public readonly store: SqliteKernelStore;
  public readonly engine: TransactionalKernelEngine;
  public readonly subsystems: V2RuntimeSubsystems;
  private committing = false;

  constructor(options: KernelEngineOptions & { readonly databasePath: string }) {
    this.engine = new TransactionalKernelEngine(options);
    this.subsystems = new V2RuntimeSubsystems(this.engine);
    try {
      this.store = new SqliteKernelStore(options.databasePath);
      try {
        this.store.hydrate(this.engine, this.subsystems);
      } catch (error) {
        this.store.close();
        throw error;
      }
    } catch (error) {
      this.engine.close();
      throw error;
    }
  }

  async putContentItem(actor: ActorContext, item: ContentItem) {
    return this.withCommitVisiblePersistence(() => this.engine.putContentItem(actor, item));
  }

  async registerSpec(actor: ActorContext, doc: SpecDocument) {
    return this.withCommitVisiblePersistence(() => this.engine.registerSpec(actor, doc));
  }

  async publishCompiledBatch(
    actor: ActorContext,
    input: { readonly items: readonly ContentItem[]; readonly specs: readonly SpecDocument[] },
    writeCompanion?: (value: { readonly specs: readonly CompiledSpec[]; readonly insertedItemCount: number }) => void,
  ) {
    return this.withCommitVisiblePersistence(
      () => this.engine.publishCompiledBatch(actor, input),
      writeCompanion
        ? (res) => {
            if (res.ok) writeCompanion(res.value);
          }
        : undefined,
    );
  }

  withCommitVisiblePersistence<T extends { readonly ok: boolean }>(fn: () => T | Promise<T>, writeCompanion?: (result: T) => void): Promise<T> {
    return this.engine._withWriteLock('__persist__', async () => {
      if (this.committing) throw new Error('A persistent write cannot open a nested transaction.');
      const rollback = this.captureRollback();
      this.committing = true;
      this.engine._setDeferOutboxWakeup(true);
      try {
        const result = await fn();
        if (result.ok) this.store.persist(this.engine, this.subsystems, writeCompanion && (() => writeCompanion(result)));
        else rollback();
        return result;
      } catch (error) {
        rollback();
        throw error;
      } finally {
        this.committing = false;
        this.engine._setDeferOutboxWakeup(false);
        this.engine._flushPendingOutboxWakeups();
      }
    });
  }

  private captureRollback(): () => void {
    const preEngine = this.engine.exportPersistenceSnapshot();
    const preSubsystems = this.subsystems.exportPersistenceSnapshot();
    return () => {
      this.engine.hydrateFromPersistenceSnapshot(preEngine);
      this.subsystems.hydrateFromPersistenceSnapshot(preSubsystems);
      this.engine._discardPendingOutboxWakeups();
    };
  }

  withSynchronousPersistence<T>(fn: () => T): T {
    return this.engine._withSyncWriteLock(() => {
      if (this.committing) throw new Error('A persistent write cannot open a nested transaction.');
      const rollback = this.captureRollback();
      try {
        const result = fn();
        this.store.persist(this.engine, this.subsystems);
        return result;
      } catch (error) {
        rollback();
        throw error;
      }
    });
  }

  async startRun(input: Parameters<TransactionalKernelEngine['startRun']>[0]) {
    return this.withCommitVisiblePersistence(() => this.engine.startRun(input));
  }

  async executeCommand(actor: ActorContext, command: KernelCommand) {
    return this.withCommitVisiblePersistence(() => this.engine.executeCommand(actor, command));
  }

  async recordTelemetry(actor: ActorContext, events: readonly TelemetryEventInput[]) {
    return this.withCommitVisiblePersistence(() => this.engine.recordTelemetry(actor, events));
  }

  enqueueEvalJob(input: Parameters<V2RuntimeSubsystems['enqueueEvalJob']>[0]) {
    return this.withSynchronousPersistence(() => this.subsystems.enqueueEvalJob(input));
  }

  leaseJob(jobId: string) {
    return this.withSynchronousPersistence(() => this.subsystems.leaseJob(jobId));
  }

  async commitJobResult(jobId: string, executionId: string, drafts: readonly CandidateVerdictDraft[]) {
    return this.withCommitVisiblePersistence(() => this.subsystems.commitJobResult(jobId, executionId, drafts));
  }

  async eraseRun(namespaceId: NamespaceId, runId: RunId, operationId: OperationId) {
    return this.withCommitVisiblePersistence(() => this.subsystems.eraseRun(namespaceId, runId, operationId));
  }

  async runBackgroundErasureBatch(batchSize = 500) {
    const result = await this.withCommitVisiblePersistence(async () => ({
      ok: true,
      value: await this.subsystems.runBackgroundErasureBatch(batchSize),
    }));
    return result.value;
  }

  close(): void {
    this.store.close();
    this.engine.close();
  }
}
