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

  /** Atomically persist all normalized engine & V2 subsystem tables to SQLite. */
  persist(engine: TransactionalKernelEngine, subsystems?: V2RuntimeSubsystems): void {
    const snap = engine.exportPersistenceSnapshot();
    const subSnap = subsystems?.exportPersistenceSnapshot();
    const farFuture = '2099-12-31T23:59:59.000Z';

    const tx = this.db.transaction(() => {
      // Clear & upsert inside a single atomic BEGIN IMMEDIATE transaction.
      // Deleting in FK-safe order ensures erased runs cascade cleanly.
      this.db.exec(`
        DELETE FROM eval_jobs;
        DELETE FROM command_idempotency;
        DELETE FROM facts;
        DELETE FROM attempts;
        DELETE FROM runs;
        DELETE FROM start_run_idempotency;
        DELETE FROM principal_bindings;
        DELETE FROM compiled_specs;
        DELETE FROM content_items;
        DELETE FROM outbox;
        DELETE FROM telemetry_events;
      `);

      const insItem = this.db.prepare(`
        INSERT INTO content_items (namespace_id, item_id, version, schema_version, kind, visibility, owner_principal_id, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const item of snap.contentItems) {
        insItem.run(
          item.namespaceId,
          item.itemId,
          item.version,
          item.schemaVersion,
          item.kind,
          item.visibility,
          item.ownerPrincipalId,
          JSON.stringify(item),
          item.createdAt
        );
      }

      const insSpec = this.db.prepare(`
        INSERT INTO compiled_specs (namespace_id, spec_id, version, ephemeral, integrity_digest, spec_json, ref_count, compiled_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?)
      `);
      for (const spec of snap.compiledSpecs) {
        insSpec.run(
          spec.namespaceId,
          spec.specId,
          spec.version,
          spec.ephemeral ? 1 : 0,
          spec.integrityDigest,
          JSON.stringify(spec),
          spec.compiledAt
        );
      }

      const insBinding = this.db.prepare(`
        INSERT INTO principal_bindings (namespace_id, actor_opaque_id, principal_id, tombstoned_at, created_at)
        VALUES (?, ?, ?, NULL, ?)
      `);
      for (const b of snap.principalBindings) {
        insBinding.run(b.namespaceId, b.actorOpaqueId, b.principalId, '2026-01-01T00:00:00.000Z');
      }

      const insRun = this.db.prepare(`
        INSERT INTO runs (run_id, namespace_id, schema_version, spec_id, spec_version, spec_integrity_digest, learner_id, learner_opaque_id, cohort_id, rollup_rule_version, policy_revision, deadline_revision, status, run_json, next_run_seq, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const r of snap.runs) {
        insRun.run(
          r.anchor.runId,
          r.anchor.namespaceId,
          r.anchor.schemaVersion,
          r.anchor.specId,
          r.anchor.specVersion,
          r.anchor.specIntegrityDigest,
          r.anchor.learnerId,
          r.anchor.learnerOpaqueId,
          r.anchor.cohortId ?? null,
          r.anchor.rollupRuleVersion,
          r.anchor.policyRevision,
          r.anchor.deadlineRevision,
          r.status,
          JSON.stringify(r.anchor),
          r.nextRunSeq,
          r.anchor.createdAt
        );
      }

      const insAttempt = this.db.prepare(`
        INSERT INTO attempts (attempt_id, run_id, node_id, sequence, created_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const a of snap.attempts) {
        insAttempt.run(a.attemptId, a.runId, a.nodeId, a.sequence, a.createdAt);
      }

      const insFact = this.db.prepare(`
        INSERT INTO facts (fact_id, run_id, run_seq, kind, node_id, attempt_id, operation_id, execution_id, fact_json, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const f of snap.facts) {
        const nodeId = 'nodeId' in f ? (f.nodeId ?? null) : null;
        const attemptId = 'attemptId' in f ? (f.attemptId ?? null) : null;
        insFact.run(
          f.factId,
          f.runId,
          f.runSeq,
          f.kind,
          nodeId,
          attemptId,
          f.operationId,
          null,
          JSON.stringify(f),
          f.recordedAt
        );
      }

      const insStartIdem = this.db.prepare(`
        INSERT INTO start_run_idempotency (namespace_id, actor_id, operation_id, payload_hash, run_id, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const s of snap.startRunIdem) {
        insStartIdem.run(s.namespaceId, s.actorId, s.operationId, s.payloadHash, s.runId, farFuture);
      }

      const insCmdIdem = this.db.prepare(`
        INSERT INTO command_idempotency (run_id, operation_id, payload_hash, fact_id, expires_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const c of snap.cmdIdem) {
        insCmdIdem.run(c.runId, c.operationId, c.payloadHash, c.factId, farFuture);
      }

      const insOutbox = this.db.prepare(`
        INSERT INTO outbox (outbox_seq, namespace_id, run_id, kind, entry_json, recorded_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const o of snap.outbox) {
        const ns = o.entry.namespaceId;
        const rid = o.entry.kind === 'fact' ? o.entry.fact.runId : ('runId' in o.entry.event ? o.entry.event.runId : null);
        const recAt = o.entry.recordedAt;
        insOutbox.run(o.seq, ns, rid, o.entry.kind, JSON.stringify(o.entry), recAt, farFuture);
      }

      const insTel = this.db.prepare(`
        INSERT INTO telemetry_events (namespace_id, run_id, node_id, event_type, client_at, recorded_at, expires_at, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const t of snap.telemetryEvents) {
        insTel.run(t.namespaceId, t.runId, t.nodeId ?? null, t.eventType, t.clientAt, t.recordedAt, farFuture, JSON.stringify(t.payload));
      }

      if (subSnap) {
        const insJob = this.db.prepare(`
          INSERT INTO eval_jobs (job_id, run_id, node_id, attempt_id, trigger_delivery_id, watermark_run_seq, status, execution_id, attempts, payload_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const j of subSnap.jobs) {
          if (!snap.runs.some((r) => r.anchor.runId === j.runId)) continue;
          insJob.run(
            j.jobId,
            j.runId,
            j.nodeId,
            j.attemptId,
            j.triggerDeliveryId,
            j.deliveryWatermarkRunSeq,
            j.status,
            j.executionId ?? null,
            j.attempts,
            JSON.stringify(j),
            '2026-01-01T00:00:00.000Z'
          );
        }

        // Persist erased run set & Stage-2 pending deletion queue so restart never drops pending erasures
        this.db.exec('DELETE FROM erased_runs_queue;');
        const insErased = this.db.prepare(
          'INSERT OR REPLACE INTO erased_runs_queue (run_id, namespace_id, queued) VALUES (?, ?, ?)'
        );
        const queuedByRun = new Map<string, string>();
        for (const q of subSnap.erasedRunQueue) {
          queuedByRun.set(q.runId, q.namespaceId);
        }
        for (const rid of subSnap.erasedRuns) {
          const qNs = queuedByRun.get(rid);
          insErased.run(rid, qNs ?? '', qNs !== undefined ? 1 : 0);
        }
        for (const q of subSnap.erasedRunQueue) {
          insErased.run(q.runId, q.namespaceId, 1);
        }
      }

      // Persist monotonic high-water counters so row erasure + restart can never rewind IDs
      const upsertCounter = this.db.prepare(`
        INSERT INTO kernel_meta_counters (counter_key, value) VALUES (?, ?)
        ON CONFLICT(counter_key) DO UPDATE SET value = MAX(kernel_meta_counters.value, excluded.value)
      `);
      upsertCounter.run('idCounter', snap.idCounter);
      if (subSnap) {
        upsertCounter.run('jobCounter', subSnap.jobCounter);
        upsertCounter.run('execCounter', subSnap.execCounter);
      }
    });

    tx.immediate();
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

    const telemetryEvents = (
      this.db
        .prepare('SELECT namespace_id, run_id, node_id, event_type, client_at, recorded_at, payload_json FROM telemetry_events ORDER BY event_id ASC')
        .all() as {
        namespace_id: NamespaceId;
        run_id: RunId;
        node_id: NodeId | null;
        event_type: string;
        client_at: string;
        recorded_at: string;
        payload_json: string;
      }[]
    ).map((r) => ({
      namespaceId: r.namespace_id,
      runId: r.run_id,
      ...(r.node_id !== null ? { nodeId: r.node_id } : {}),
      eventType: r.event_type,
      clientAt: r.client_at,
      recordedAt: r.recorded_at,
      payload: JSON.parse(r.payload_json) as Readonly<Record<string, unknown>>,
    }));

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
    const maxOutboxSeq = outbox.reduce((m, o) => Math.max(m, o.seq), 0);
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

  constructor(options: KernelEngineOptions & { readonly databasePath: string }) {
    this.engine = new TransactionalKernelEngine(options);
    this.subsystems = new V2RuntimeSubsystems(this.engine);
    this.store = new SqliteKernelStore(options.databasePath);
    this.store.hydrate(this.engine, this.subsystems);
  }

  async putContentItem(actor: ActorContext, item: ContentItem) {
    const res = await this.engine.putContentItem(actor, item);
    if (res.ok) this.store.persist(this.engine, this.subsystems);
    return res;
  }

  async registerSpec(actor: ActorContext, doc: SpecDocument) {
    const res = await this.engine.registerSpec(actor, doc);
    if (res.ok) this.store.persist(this.engine, this.subsystems);
    return res;
  }

  private async withCommitVisiblePersistence<T extends { readonly ok: boolean }>(fn: () => Promise<T>): Promise<T> {
    const preEngine = this.engine.exportPersistenceSnapshot();
    const preSubsystems = this.subsystems.exportPersistenceSnapshot();
    this.engine._setDeferOutboxWakeup(true);
    try {
      const res = await fn();
      if (res.ok) {
        this.store.persist(this.engine, this.subsystems);
        this.engine._flushPendingOutboxWakeups();
      }
      return res;
    } catch (err) {
      // P-A4: Roll back in-memory outbox & state on SQLite persist failure so uncommitted facts are NEVER visible
      this.engine.hydrateFromPersistenceSnapshot(preEngine);
      this.subsystems.hydrateFromPersistenceSnapshot(preSubsystems);
      throw err;
    } finally {
      this.engine._setDeferOutboxWakeup(false);
    }
  }

  async startRun(input: Parameters<TransactionalKernelEngine['startRun']>[0]) {
    return this.withCommitVisiblePersistence(() => this.engine.startRun(input));
  }

  async executeCommand(actor: ActorContext, command: KernelCommand) {
    return this.withCommitVisiblePersistence(() => this.engine.executeCommand(actor, command));
  }

  async recordTelemetry(actor: ActorContext, events: readonly TelemetryEventInput[]) {
    const res = await this.engine.recordTelemetry(actor, events);
    if (res.ok) this.store.persist(this.engine, this.subsystems);
    return res;
  }

  enqueueEvalJob(input: Parameters<V2RuntimeSubsystems['enqueueEvalJob']>[0]) {
    const job = this.subsystems.enqueueEvalJob(input);
    this.store.persist(this.engine, this.subsystems);
    return job;
  }

  leaseJob(jobId: string) {
    const res = this.subsystems.leaseJob(jobId);
    this.store.persist(this.engine, this.subsystems);
    return res;
  }

  async commitJobResult(jobId: string, executionId: string, drafts: readonly CandidateVerdictDraft[]) {
    return this.withCommitVisiblePersistence(() => this.subsystems.commitJobResult(jobId, executionId, drafts));
  }

  async eraseRun(namespaceId: NamespaceId, runId: RunId, operationId: OperationId) {
    return this.withCommitVisiblePersistence(() => this.subsystems.eraseRun(namespaceId, runId, operationId));
  }

  async runBackgroundErasureBatch(batchSize = 500) {
    const res = await this.subsystems.runBackgroundErasureBatch(batchSize);
    this.store.persist(this.engine, this.subsystems);
    return res;
  }

  close(): void {
    this.store.close();
    this.engine.close();
  }
}
