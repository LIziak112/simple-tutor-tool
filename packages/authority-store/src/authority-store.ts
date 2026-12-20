import crypto from 'node:crypto';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { z } from 'zod';
import type { ActorOpaqueId, NamespaceId, PrincipalId, RunId, VersionedDigest } from '@ownclass/l0';

export type ErasureScope =
  | { readonly scope: 'run'; readonly runId: RunId }
  | { readonly scope: 'subject'; readonly learnerOpaqueId: ActorOpaqueId; readonly erasedThroughSeq: number };

export interface ErasurePurgeAck {
  readonly eraseOpId: string;
  readonly scope: ErasureScope;
  readonly participantId: string;
  readonly purgedAtMs: number;
}

export interface ErasureLedgerRecord {
  readonly erasureSeq: number;
  readonly eraseOpId: string;
  readonly namespaceId: NamespaceId;
  readonly scope: ErasureScope;
  readonly requiredParticipants: readonly string[];
  readonly acceptedAtMs: number;
}

const recoveryOperationSchema = z.object({
  operationId: z.string().uuid(),
  backupId: z.string().min(1),
  status: z.enum(['in_progress', 'rollback_failed']),
  startedAtMs: z.number().int(),
});
export type IncompleteRecoveryOperation = z.infer<typeof recoveryOperationSchema>;

export interface ToolInvocationRecord {
  readonly invocationId: string;
  readonly restoreIncarnation: number;
  readonly principalId: PrincipalId;
  readonly turnId: string;
  readonly exactToolId: string;
  readonly exactVersion: string;
  readonly argsDigest: VersionedDigest;
  readonly expiresAtMs: number;
  readonly status: 'prepared' | 'consumed' | 'uncertain_requires_reconcile';
  readonly consumedAtMs?: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS restore_incarnations (
  incarnation INTEGER PRIMARY KEY AUTOINCREMENT,
  backup_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS recovery_operations (
  operation_id TEXT PRIMARY KEY,
  backup_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'rollback_failed', 'restored', 'rolled_back')),
  started_at_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_single_incomplete_recovery
  ON recovery_operations ((1)) WHERE status IN ('in_progress', 'rollback_failed');

CREATE TABLE IF NOT EXISTS erasure_ledger (
  erasure_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  erase_op_id TEXT NOT NULL UNIQUE,
  namespace_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('run', 'subject')),
  run_id TEXT,
  learner_opaque_id TEXT,
  erased_through_seq INTEGER,
  required_participants_json TEXT NOT NULL,
  accepted_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_erasure_ns_subject
  ON erasure_ledger(namespace_id, learner_opaque_id, scope_kind);
CREATE INDEX IF NOT EXISTS idx_erasure_ns_run
  ON erasure_ledger(namespace_id, run_id, scope_kind);

CREATE TABLE IF NOT EXISTS replica_registry (
  grant_token TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  run_id TEXT,
  learner_opaque_id TEXT NOT NULL,
  generation_seq INTEGER NOT NULL,
  participant_id TEXT NOT NULL,
  granted_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_replica_ns_learner
  ON replica_registry(namespace_id, learner_opaque_id, generation_seq);
CREATE INDEX IF NOT EXISTS idx_replica_ns_run
  ON replica_registry(namespace_id, run_id);

CREATE TABLE IF NOT EXISTS purge_acks (
  erase_op_id TEXT NOT NULL REFERENCES erasure_ledger(erase_op_id),
  participant_id TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  purged_at_ms INTEGER NOT NULL,
  PRIMARY KEY (erase_op_id, participant_id)
);

CREATE TABLE IF NOT EXISTS tool_invocation_consumptions (
  invocation_id TEXT PRIMARY KEY,
  restore_incarnation INTEGER NOT NULL,
  principal_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  exact_tool_id TEXT NOT NULL,
  exact_version TEXT NOT NULL,
  args_digest TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('prepared', 'consumed', 'uncertain_requires_reconcile')),
  consumed_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tool_incarnation
  ON tool_invocation_consumptions(restore_incarnation, status);

CREATE TABLE IF NOT EXISTS run_erasure_origins (
  run_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  origin_erasure_seq INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (namespace_id, run_id)
);
CREATE INDEX IF NOT EXISTS idx_run_origins_ns_learner
  ON run_erasure_origins(namespace_id, learner_opaque_id);
CREATE INDEX IF NOT EXISTS idx_run_origins_run_id
  ON run_erasure_origins(run_id);

CREATE TABLE IF NOT EXISTS erased_subject_owners (
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  owner_key_hash TEXT NOT NULL,
  PRIMARY KEY (namespace_id, learner_opaque_id)
);
`;

export class SqliteAuthorityStore {
  public readonly dbPath: string;
  private readonly nowMs: () => number;
  private db: Database.Database | null;
  private readonly reopenListeners = new Set<(db: Database.Database) => void>();

  constructor(dbPath: string, nowMs = () => Date.now()) {
    this.dbPath = dbPath;
    this.nowMs = nowMs;
    this.db = Database.openManagedDatabase(dbPath, 'authority_full');
    try {
      this.initializeSchema();
    } catch (err) {
      this.close();
      throw err;
    }
  }

  private initializeSchema(): void {
    const db = this.requireDb();
    db.exec(SCHEMA_SQL);
    this.ensureCompositeRunOriginsPk();
    const existing = db.prepare('SELECT MAX(incarnation) AS m FROM restore_incarnations').get() as {
      m: number | null;
    };
    if (!existing.m) {
      db
        .prepare('INSERT INTO restore_incarnations (backup_id, created_at_ms) VALUES (?, ?)')
        .run('initial', this.nowMs());
    }
    Database.assertManagedDatabasePragmas(db, 'authority_full');
    for (const listener of this.reopenListeners) {
      listener(db);
    }
  }

  private ensureCompositeRunOriginsPk(): void {
    const db = this.requireDb();
    const cols = db.pragma('table_info(run_erasure_origins)') as { name: string; pk: number }[];
    const pkCols = cols
      .filter((col) => col.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((col) => col.name);
    if (pkCols.length === 2 && pkCols[0] === 'namespace_id' && pkCols[1] === 'run_id') {
      return;
    }
    Database.runForeignKeySafeTableRebuild(db, (tx) => {
      tx.exec(`
        CREATE TABLE run_erasure_origins_migrated (
          run_id TEXT NOT NULL,
          namespace_id TEXT NOT NULL,
          learner_opaque_id TEXT NOT NULL,
          origin_erasure_seq INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL,
          PRIMARY KEY (namespace_id, run_id)
        );
        INSERT OR IGNORE INTO run_erasure_origins_migrated
          (run_id, namespace_id, learner_opaque_id, origin_erasure_seq, created_at_ms)
        SELECT run_id, namespace_id, learner_opaque_id, origin_erasure_seq, created_at_ms
        FROM run_erasure_origins;
        DROP TABLE run_erasure_origins;
        ALTER TABLE run_erasure_origins_migrated RENAME TO run_erasure_origins;
        CREATE INDEX IF NOT EXISTS idx_run_origins_ns_learner
          ON run_erasure_origins(namespace_id, learner_opaque_id);
        CREATE INDEX IF NOT EXISTS idx_run_origins_run_id
          ON run_erasure_origins(run_id);
      `);
    });
  }

  getDb(): Database.Database {
    return this.requireDb();
  }

  get isOpen(): boolean {
    return Boolean(this.db && this.db.open);
  }

  onDatabaseReopened(listener: (db: Database.Database) => void): () => void {
    this.reopenListeners.add(listener);
    return () => {
      this.reopenListeners.delete(listener);
    };
  }

  private requireDb(): Database.Database {
    if (!this.db || !this.db.open) {
      throw new Error('AUTHORITY_UNAVAILABLE');
    }
    return this.db;
  }

  private runImmediate<T>(fn: (db: Database.Database) => T): T {
    const db = this.requireDb();
    return db.transaction(() => fn(db)).immediate();
  }

  getIncompleteRecovery(): IncompleteRecoveryOperation | null {
    const row: unknown = this.requireDb().prepare(
      `SELECT operation_id AS operationId, backup_id AS backupId, status, started_at_ms AS startedAtMs
       FROM recovery_operations WHERE status IN ('in_progress', 'rollback_failed') LIMIT 1`
    ).get();
    return row === undefined ? null : recoveryOperationSchema.parse(row);
  }

  /** Commit the fence before advancing incarnation or mutating any participant. */
  beginRecovery(backupId: string, nowMs: number): string {
    return this.runImmediate((db) => {
      if (this.getIncompleteRecovery()) throw new Error('Recovery already in progress or halted after failed rollback.');
      const operationId = crypto.randomUUID();
      db.prepare(
        `INSERT INTO recovery_operations (operation_id, backup_id, status, started_at_ms)
         VALUES (?, ?, 'in_progress', ?)`
      ).run(operationId, backupId, nowMs);
      return operationId;
    });
  }

  completeRecovery(operationId: string, outcome: 'restored' | 'rolled_back'): void {
    this.runImmediate((db) => {
      const result = db.prepare(
        "UPDATE recovery_operations SET status = ? WHERE operation_id = ? AND status = 'in_progress'"
      ).run(outcome, operationId);
      if (result.changes !== 1) throw new Error('Recovery completion did not match an active operation.');
    });
  }

  markRecoveryRollbackFailed(operationId: string): void {
    this.runImmediate((db) => {
      const result = db.prepare(
        "UPDATE recovery_operations SET status = 'rollback_failed' WHERE operation_id = ? AND status = 'in_progress'"
      ).run(operationId);
      if (result.changes !== 1) throw new Error('Recovery failure did not match an active operation.');
    });
  }

  getRecoveryIdentity(): string {
    const db = this.requireDb();
    db.exec('CREATE TABLE IF NOT EXISTS recovery_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), identity TEXT NOT NULL)');
    db.prepare('INSERT OR IGNORE INTO recovery_identity (singleton, identity) VALUES (1, ?)').run(crypto.randomUUID());
    const row = z.object({ identity: z.string().uuid() }).parse(db.prepare('SELECT identity FROM recovery_identity WHERE singleton=1').get());
    return row.identity;
  }

  backupToFile(targetPath: string): void {
    if (fs.existsSync(targetPath)) fs.rmSync(targetPath, { force: true });
    this.getRecoveryIdentity();
    this.requireDb().exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
  }

  /**
   * WAL-safe atomic replacement of authority.db with automatic rollback and dynamic handle rebind.
   */
  restoreFromFile(sourceFilePath: string): void {
    const currentDb = this.requireDb();
    if (currentDb.memory) {
      throw new Error('Cannot file-restore in-memory authority.db');
    }
    const rollbackPath = `${this.dbPath}.pre-restore.bak`;
    this.backupToFile(rollbackPath);
    let activeClosed = false;
    try {
      this.db = Database.atomicReplaceDbFile({
        targetDbPath: this.dbPath,
        sourceFilePath,
        activeDb: currentDb,
        closeActive: () => {
          if (this.db && this.db.open) this.db.close();
          this.db = null;
          activeClosed = true;
        },
        profile: 'authority_full',
      });
      this.initializeSchema();
      if (fs.existsSync(rollbackPath)) fs.rmSync(rollbackPath, { force: true });
    } catch (err) {
      if (!activeClosed) {
        if (fs.existsSync(rollbackPath)) fs.rmSync(rollbackPath, { force: true });
        throw err;
      }
      if (fs.existsSync(rollbackPath)) {
        this.db = Database.atomicReplaceDbFile({
          targetDbPath: this.dbPath,
          sourceFilePath: rollbackPath,
          activeDb: this.db,
          closeActive: () => {
            if (this.db && this.db.open) this.db.close();
            this.db = null;
          },
          profile: 'authority_full',
        });
        this.initializeSchema();
        fs.rmSync(rollbackPath, { force: true });
      }
      throw err;
    }
  }

  getLatestErasureSeq(): number {
    const row = this.requireDb()
      .prepare('SELECT COALESCE(MAX(erasure_seq), 0) AS s1, COALESCE(MAX(erased_through_seq), 0) AS s2 FROM erasure_ledger')
      .get() as { s1: number; s2: number };
    return Math.max(row.s1, row.s2);
  }

  /** Permanently stamp a Run's immutable originErasureSeq at creation time within its namespace. */
  recordRunOriginErasureSeq(input: {
    readonly runId: RunId;
    readonly namespaceId: NamespaceId;
    readonly learnerOpaqueId: ActorOpaqueId;
    readonly originErasureSeq?: number;
    readonly nowMs?: number;
  }): number {
    return this.runImmediate((db) => {
      const existing = db
        .prepare('SELECT origin_erasure_seq FROM run_erasure_origins WHERE namespace_id = ? AND run_id = ?')
        .get(input.namespaceId, input.runId) as { origin_erasure_seq: number } | undefined;
      if (existing) return existing.origin_erasure_seq;
      const maxRow = db
        .prepare('SELECT COALESCE(MAX(erasure_seq), 0) AS s1, COALESCE(MAX(erased_through_seq), 0) AS s2 FROM erasure_ledger')
        .get() as { s1: number; s2: number };
      const computedSeq = Math.max(maxRow.s1, maxRow.s2) + 1;
      const originSeq =
        input.originErasureSeq !== undefined && Number.isSafeInteger(input.originErasureSeq) && input.originErasureSeq >= 0
          ? input.originErasureSeq
          : computedSeq;
      db.prepare(
        `INSERT INTO run_erasure_origins (run_id, namespace_id, learner_opaque_id, origin_erasure_seq, created_at_ms)
         VALUES (?, ?, ?, ?, ?)`
      ).run(input.runId, input.namespaceId, input.learnerOpaqueId, originSeq, input.nowMs ?? this.nowMs());
      return originSeq;
    });
  }

  getRunOriginErasureSeq(runId: RunId, namespaceId?: NamespaceId): number | undefined {
    const db = this.requireDb();
    const row = (
      namespaceId !== undefined
        ? db
            .prepare('SELECT origin_erasure_seq FROM run_erasure_origins WHERE namespace_id = ? AND run_id = ?')
            .get(namespaceId, runId)
        : db
            .prepare('SELECT MIN(origin_erasure_seq) AS origin_erasure_seq FROM run_erasure_origins WHERE run_id = ?')
            .get(runId)
    ) as { origin_erasure_seq: number | null } | undefined;
    return typeof row?.origin_erasure_seq === 'number' ? row.origin_erasure_seq : undefined;
  }

  rememberErasedSubjectOwner(namespaceId: NamespaceId, learnerOpaqueId: ActorOpaqueId, ownerKeyHash: string): void {
    this.runImmediate(db => {
      db.prepare(`INSERT OR IGNORE INTO erased_subject_owners (namespace_id, learner_opaque_id, owner_key_hash)
        VALUES (?, ?, ?)`).run(namespaceId, learnerOpaqueId, ownerKeyHash);
      if (this.getErasedSubjectOwner(namespaceId, learnerOpaqueId) !== ownerKeyHash) {
        throw new Error('Erased subject owner does not match the authority ledger.');
      }
    });
  }

  getErasedSubjectOwner(namespaceId: NamespaceId, learnerOpaqueId: ActorOpaqueId): string | undefined {
    const value = this.requireDb().prepare(`SELECT owner_key_hash FROM erased_subject_owners
      WHERE namespace_id = ? AND learner_opaque_id = ?`).pluck().get(namespaceId, learnerOpaqueId);
    return value === undefined ? undefined : z.string().regex(/^[0-9a-f]{64}$/).parse(value);
  }

  listRunOrigins(namespaceId: NamespaceId, learnerOpaqueId: ActorOpaqueId): readonly { runId: RunId; originErasureSeq: number }[] {
    return this.requireDb().prepare(`SELECT run_id AS runId, origin_erasure_seq AS originErasureSeq
      FROM run_erasure_origins WHERE namespace_id = ? AND learner_opaque_id = ?`).all(namespaceId, learnerOpaqueId) as {
      runId: RunId; originErasureSeq: number;
    }[];
  }

  isRunErased(input: { namespaceId: NamespaceId; runId: RunId; learnerOpaqueId: ActorOpaqueId; originErasureSeq: number }): boolean {
    return Boolean(this.requireDb().prepare(`SELECT 1 FROM erasure_ledger WHERE namespace_id = ?
      AND ((scope_kind = 'run' AND run_id = ?)
        OR (scope_kind = 'subject' AND learner_opaque_id = ? AND erased_through_seq >= ?)) LIMIT 1`)
      .get(input.namespaceId, input.runId, input.learnerOpaqueId, input.originErasureSeq));
  }

  getRunTombstone(namespaceId: NamespaceId, runId: RunId, learnerOpaqueId: ActorOpaqueId) {
    const row = z.object({ scope_kind: z.enum(['run', 'subject']), erased_through_seq: z.number().nullable() }).optional().parse(
      this.requireDb().prepare(`SELECT ledger.scope_kind, ledger.erased_through_seq
        FROM run_erasure_origins AS origin JOIN erasure_ledger AS ledger ON ledger.namespace_id = origin.namespace_id
        WHERE origin.namespace_id = ? AND origin.run_id = ? AND origin.learner_opaque_id = ?
          AND ((ledger.scope_kind = 'run' AND ledger.run_id = origin.run_id)
            OR (ledger.scope_kind = 'subject' AND ledger.learner_opaque_id = origin.learner_opaque_id
              AND ledger.erased_through_seq >= origin.origin_erasure_seq))
        ORDER BY ledger.erased_through_seq DESC LIMIT 1`).get(namespaceId, runId, learnerOpaqueId),
    );
    if (row?.scope_kind === 'run') return { kind: 'run_erased' as const, runId };
    if (row?.scope_kind === 'subject' && row.erased_through_seq !== null) {
      return { kind: 'subject_erased' as const, learnerOpaqueId, erasedThroughSeq: row.erased_through_seq };
    }
  }

  getCurrentIncarnation(): number {
    const db = this.requireDb();
    const row = db.prepare('SELECT MAX(incarnation) AS m FROM restore_incarnations').get() as { m: number | null };
    return row.m ?? 1;
  }

  issueNextIncarnation(backupId: string, nowMs: number): number {
    return this.runImmediate((db) => {
      const info = db
        .prepare('INSERT INTO restore_incarnations (backup_id, created_at_ms) VALUES (?, ?)')
        .run(backupId, nowMs);
      return Number(info.lastInsertRowid);
    });
  }

  /**
   * Atomically checks erasure ledger and registers 4-tuple (ns, runId, learnerOpaqueId, generationSeq).
   * Fail-closed when authority.db is unavailable.
   */
  grantReplicaAccess(input: {
    readonly namespaceId: NamespaceId;
    readonly runId?: RunId;
    readonly learnerOpaqueId: ActorOpaqueId;
    readonly generationSeq: number;
    readonly participantId: string;
    readonly nowMs: number;
  }):
    | { readonly granted: true; readonly grantToken: string }
    | { readonly granted: false; readonly reason: 'SCOPE_ALREADY_ERASED' | 'AUTHORITY_UNAVAILABLE' } {
    try {
      return this.runImmediate((db) => {
        const subjectErased = db
          .prepare(
            `SELECT 1 FROM erasure_ledger
             WHERE namespace_id = ? AND scope_kind = 'subject'
               AND learner_opaque_id = ? AND erased_through_seq >= ?
             LIMIT 1`
          )
          .get(input.namespaceId, input.learnerOpaqueId, input.generationSeq);
        if (subjectErased) {
          return { granted: false as const, reason: 'SCOPE_ALREADY_ERASED' as const };
        }

        if (input.runId) {
          const runErased = db
            .prepare(
              `SELECT 1 FROM erasure_ledger
               WHERE namespace_id = ? AND scope_kind = 'run' AND run_id = ?
               LIMIT 1`
            )
            .get(input.namespaceId, input.runId);
          if (runErased) {
            return { granted: false as const, reason: 'SCOPE_ALREADY_ERASED' as const };
          }
        }

        const grantToken = `grant_${crypto.randomBytes(12).toString('hex')}`;
        db.prepare(
          `INSERT INTO replica_registry
            (grant_token, namespace_id, run_id, learner_opaque_id, generation_seq, participant_id, granted_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          grantToken,
          input.namespaceId,
          input.runId ?? null,
          input.learnerOpaqueId,
          input.generationSeq,
          input.participantId,
          input.nowMs
        );
        return { granted: true as const, grantToken };
      });
    } catch {
      return { granted: false, reason: 'AUTHORITY_UNAVAILABLE' };
    }
  }

  /**
   * Sole monotonic issuer of erasureSeq.
   * For scope='subject', RequiredParticipants unions direct learner replicas AND all child Run replicas <= erasedThroughSeq.
   * For scope='run', RequiredParticipants filters ONLY run_id = scope.runId (never touching sibling runs).
   */
  acceptErasure(input: {
    readonly eraseOpId: string;
    readonly namespaceId: NamespaceId;
    readonly scope: ErasureScope;
    readonly baselineParticipants?: readonly string[];
    readonly nowMs: number;
  }): {
    readonly status: 'accepted';
    readonly issuedErasureSeq: number;
    readonly requiredParticipants: readonly string[];
  } {
    return this.runImmediate((db) => {
      const existing = db
        .prepare('SELECT erasure_seq, required_participants_json FROM erasure_ledger WHERE erase_op_id = ?')
        .get(input.eraseOpId) as { erasure_seq: number; required_participants_json: string } | undefined;
      if (existing) {
        return {
          status: 'accepted' as const,
          issuedErasureSeq: existing.erasure_seq,
          requiredParticipants: JSON.parse(existing.required_participants_json) as readonly string[],
        };
      }

      const participantSet = new Set<string>(input.baselineParticipants ?? []);
      if (input.scope.scope === 'subject') {
        const rows = db
          .prepare(
            `SELECT DISTINCT participant_id FROM replica_registry
             WHERE namespace_id = ? AND learner_opaque_id = ? AND generation_seq <= ?`
          )
          .all(input.namespaceId, input.scope.learnerOpaqueId, input.scope.erasedThroughSeq) as {
          participant_id: string;
        }[];
        for (const r of rows) participantSet.add(r.participant_id);
      } else {
        const rows = db
          .prepare(
            `SELECT DISTINCT participant_id FROM replica_registry
             WHERE namespace_id = ? AND run_id = ?`
          )
          .all(input.namespaceId, input.scope.runId) as { participant_id: string }[];
        for (const r of rows) participantSet.add(r.participant_id);
      }

      const requiredParticipants = Array.from(participantSet).sort();
      const info = db
        .prepare(
          `INSERT INTO erasure_ledger
            (erase_op_id, namespace_id, scope_kind, run_id, learner_opaque_id, erased_through_seq, required_participants_json, accepted_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.eraseOpId,
          input.namespaceId,
          input.scope.scope,
          input.scope.scope === 'run' ? input.scope.runId : null,
          input.scope.scope === 'subject' ? input.scope.learnerOpaqueId : null,
          input.scope.scope === 'subject' ? input.scope.erasedThroughSeq : null,
          JSON.stringify(requiredParticipants),
          input.nowMs
        );

      return {
        status: 'accepted' as const,
        issuedErasureSeq: Number(info.lastInsertRowid),
        requiredParticipants,
      };
    });
  }

  recordPurgeAck(ack: ErasurePurgeAck): void {
    this.runImmediate((db) => {
      db.prepare(
        `INSERT OR IGNORE INTO purge_acks (erase_op_id, participant_id, scope_json, purged_at_ms)
         VALUES (?, ?, ?, ?)`
      ).run(ack.eraseOpId, ack.participantId, JSON.stringify(ack.scope), ack.purgedAtMs);
    });
  }

  getErasureStatus(eraseOpId: string): {
    readonly status: 'Purged' | 'Pending' | 'NotFound';
    readonly requiredParticipants: readonly string[];
    readonly ackedParticipants: readonly string[];
    readonly missingParticipants: readonly string[];
  } {
    const db = this.requireDb();
    const row = db
      .prepare('SELECT required_participants_json FROM erasure_ledger WHERE erase_op_id = ?')
      .get(eraseOpId) as { required_participants_json: string } | undefined;
    if (!row) {
      return { status: 'NotFound', requiredParticipants: [], ackedParticipants: [], missingParticipants: [] };
    }
    const required = JSON.parse(row.required_participants_json) as string[];
    const ackRows = db
      .prepare('SELECT participant_id FROM purge_acks WHERE erase_op_id = ?')
      .all(eraseOpId) as { participant_id: string }[];
    const ackSet = new Set(ackRows.map((r) => r.participant_id));
    const missing = required.filter((p) => !ackSet.has(p));
    return {
      status: missing.length === 0 ? 'Purged' : 'Pending',
      requiredParticipants: required,
      ackedParticipants: Array.from(ackSet).sort(),
      missingParticipants: missing,
    };
  }

  listAllErasures(): readonly ErasureLedgerRecord[] {
    const db = this.requireDb();
    const rows = db
      .prepare(
        `SELECT erasure_seq, erase_op_id, namespace_id, scope_kind, run_id, learner_opaque_id, erased_through_seq, required_participants_json, accepted_at_ms
         FROM erasure_ledger ORDER BY erasure_seq ASC`
      )
      .all() as {
      erasure_seq: number;
      erase_op_id: string;
      namespace_id: string;
      scope_kind: 'run' | 'subject';
      run_id: string | null;
      learner_opaque_id: string | null;
      erased_through_seq: number | null;
      required_participants_json: string;
      accepted_at_ms: number;
    }[];
    for (const r of rows) if (r.scope_kind !== "run" && r.scope_kind !== "subject") throw new Error("INVALID_SCOPE");
    return rows.map((r) => ({
      erasureSeq: r.erasure_seq,
      eraseOpId: r.erase_op_id,
      namespaceId: r.namespace_id as NamespaceId,
      scope:
        r.scope_kind === 'run'
          ? { scope: 'run', runId: r.run_id as RunId }
          : {
              scope: 'subject',
              learnerOpaqueId: r.learner_opaque_id as ActorOpaqueId,
              erasedThroughSeq: r.erased_through_seq ?? 0,
            },
      requiredParticipants: JSON.parse(r.required_participants_json) as readonly string[],
      acceptedAtMs: r.accepted_at_ms,
    }));
  }

  /**
   * Prepare a single-use confirmed tool invocation bound to current restoreIncarnation.
   */
  prepareToolInvocation(input: {
    readonly invocationId: string;
    readonly principalId: PrincipalId;
    readonly turnId: string;
    readonly exactToolId: string;
    readonly exactVersion: string;
    readonly argsDigest: VersionedDigest;
    readonly expiresAtMs: number;
  }): ToolInvocationRecord {
    return this.runImmediate((db) => {
      const incRow = db.prepare('SELECT MAX(incarnation) AS m FROM restore_incarnations').get() as { m: number };
      const restoreIncarnation = incRow.m;
      db.prepare(
        `INSERT INTO tool_invocation_consumptions
          (invocation_id, restore_incarnation, principal_id, turn_id, exact_tool_id, exact_version, args_digest, expires_at_ms, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'prepared')`
      ).run(
        input.invocationId,
        restoreIncarnation,
        input.principalId,
        input.turnId,
        input.exactToolId,
        input.exactVersion,
        input.argsDigest,
        input.expiresAtMs
      );
      return {
        ...input,
        restoreIncarnation,
        status: 'prepared' as const,
      };
    });
  }

  /**
   * Atomically claims single-use consumption BEFORE external side-effect execution (At-Most-Once).
   */
  claimToolInvocation(input: {
    readonly invocationId: string;
    readonly principalId: PrincipalId;
    readonly exactToolId: string;
    readonly exactVersion: string;
    readonly argsDigest: VersionedDigest;
    readonly nowMs: number;
  }):
    | { readonly status: 'claimed'; readonly restoreIncarnation: number }
    | { readonly status: 'already_consumed' }
    | { readonly status: 'uncertain_requires_reconcile' }
    | { readonly status: 'invalidated_by_restore' }
    | { readonly status: 'denied_or_expired' } {
    return this.runImmediate((db) => {
      const currentInc = (db.prepare('SELECT MAX(incarnation) AS m FROM restore_incarnations').get() as { m: number })
        .m;
      const row = db
        .prepare('SELECT * FROM tool_invocation_consumptions WHERE invocation_id = ?')
        .get(input.invocationId) as
        | {
            invocation_id: string;
            restore_incarnation: number;
            principal_id: string;
            exact_tool_id: string;
            exact_version: string;
            args_digest: string;
            expires_at_ms: number;
            status: 'prepared' | 'consumed' | 'uncertain_requires_reconcile';
          }
        | undefined;
      if (!row) return { status: 'denied_or_expired' as const };
      if (row.status === 'consumed') return { status: 'already_consumed' as const };
      if (row.status === 'uncertain_requires_reconcile') return { status: 'uncertain_requires_reconcile' as const };
      if (row.restore_incarnation !== currentInc) return { status: 'invalidated_by_restore' as const };
      if (
        row.principal_id !== input.principalId ||
        row.exact_tool_id !== input.exactToolId ||
        row.exact_version !== input.exactVersion ||
        row.args_digest !== input.argsDigest ||
        input.nowMs > row.expires_at_ms
      ) {
        return { status: 'denied_or_expired' as const };
      }

      db.prepare(
        `UPDATE tool_invocation_consumptions SET status = 'uncertain_requires_reconcile', consumed_at_ms = ? WHERE invocation_id = ?`
      ).run(input.nowMs, input.invocationId);
      return { status: 'claimed' as const, restoreIncarnation: currentInc };
    });
  }

  markToolInvocationConsumed(invocationId: string, nowMs: number): void {
    this.runImmediate((db) => {
      db.prepare(
        `UPDATE tool_invocation_consumptions SET status = 'consumed', consumed_at_ms = ? WHERE invocation_id = ?`
      ).run(nowMs, invocationId);
    });
  }

  checkpointWal(): void {
    if (this.db && this.db.open) {
      this.db.pragma('wal_checkpoint(TRUNCATE)');
    }
  }

  close(): void {
    if (this.db && this.db.open) {
      this.db.close();
    }
    this.db = null;
  }
}
