import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { computeJcsDigest, type ActorOpaqueId, type NamespaceId, type NodeId, type RunId } from '@learning-kernel/core';
import type { AuthoritativeStoreParticipant, ErasureLedgerRecord } from '@ownclass/authority-store';

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS node_annotations (
  scope_key TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  origin_erasure_seq INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  payload_schema_version INTEGER NOT NULL,
  draft_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ann_ns_learner
  ON node_annotations(namespace_id, learner_opaque_id, origin_erasure_seq);
CREATE INDEX IF NOT EXISTS idx_ann_ns_run
  ON node_annotations(namespace_id, run_id);

CREATE TABLE IF NOT EXISTS historical_node_annotations (
  scope_key TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('scratch','correction')),
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  origin_erasure_seq INTEGER NOT NULL,
  evidence_json TEXT NOT NULL,
  PRIMARY KEY(scope_key, phase)
);
CREATE INDEX IF NOT EXISTS idx_hann_run ON historical_node_annotations(namespace_id, run_id);
CREATE INDEX IF NOT EXISTS idx_hann_learner ON historical_node_annotations(namespace_id, learner_opaque_id, origin_erasure_seq);

-- Bounded idempotency window: retains ONLY the most recent successful mutation per scope_key.
-- A/A => saved_replayed; same key + different payload => idempotency_conflict; A/B/A => revision_conflict.
CREATE TABLE IF NOT EXISTS annotation_idempotency (
  scope_key TEXT PRIMARY KEY,
  last_mutation_id TEXT NOT NULL,
  last_payload_hash TEXT NOT NULL,
  last_revision INTEGER NOT NULL
);
`;

export type SaveAnnotationResult =
  | { readonly status: 'saved'; readonly newRevision: number; readonly replayed: boolean }
  | { readonly status: 'idempotency_conflict' }
  | { readonly status: 'revision_conflict'; readonly latestRevision: number }
  | { readonly status: 'draft_format_conflict' };

export interface VersionedAnnotationDraft {
  readonly payloadSchemaVersion: number;
  readonly draft: unknown;
}

export type MergeAnnotationDraftResult =
  | { readonly status: 'merged'; readonly draft: unknown }
  | { readonly status: 'draft_format_conflict' };

export class SqliteAnnotationStore {
  public readonly dbPath: string;
  private db: Database.Database;
  private preRestoreBackupPath: string | null = null;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.exec(SCHEMA_SQL);
  }

  private runImmediate<T>(fn: (db: Database.Database) => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn(this.db);
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      if (this.db.inTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }

  saveAnnotation(input: {
    readonly scopeKey: string;
    readonly namespaceId: NamespaceId;
    readonly learnerOpaqueId: ActorOpaqueId;
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly originErasureSeq: number;
    readonly expectedRevision: number;
    readonly initialRevision?: number;
    readonly mutationId: string;
    readonly payloadSchemaVersion: number;
    readonly draft: unknown;
    readonly mergeDraft?: (previous: VersionedAnnotationDraft) => MergeAnnotationDraftResult;
    readonly nowMs: number;
  }): SaveAnnotationResult {
    const payloadHash = computeJcsDigest({
      payloadSchemaVersion: input.payloadSchemaVersion,
      draft: input.draft,
    });

    return this.runImmediate((db) => {
      // 1. Check bounded idempotency window (last successful mutation only)
      const idem = db
        .prepare('SELECT last_mutation_id, last_payload_hash, last_revision FROM annotation_idempotency WHERE scope_key = ?')
        .get(input.scopeKey) as
        | { last_mutation_id: string; last_payload_hash: string; last_revision: number }
        | undefined;

      if (idem && idem.last_mutation_id === input.mutationId) {
        if (idem.last_payload_hash === payloadHash) {
          return { status: 'saved' as const, newRevision: idem.last_revision, replayed: true };
        }
        return { status: 'idempotency_conflict' as const };
      }

      // 2. CAS check on expectedRevision
      const existing = db
        .prepare('SELECT revision, payload_schema_version, draft_json FROM node_annotations WHERE scope_key = ?')
        .get(input.scopeKey) as { revision: number; payload_schema_version: number; draft_json: string } | undefined;
      const currentRev = existing?.revision ?? input.initialRevision ?? 0;

      if (input.expectedRevision !== currentRev) {
        return { status: 'revision_conflict' as const, latestRevision: currentRev };
      }

      const nextRev = currentRev + 1;
      // Mutation identity belongs to the original request. Merge only after CAS succeeds.
      const merged = existing && input.mergeDraft?.({
        payloadSchemaVersion: existing.payload_schema_version,
        draft: JSON.parse(existing.draft_json),
      });
      if (merged?.status === 'draft_format_conflict') return merged;
      const draft = merged ? merged.draft : input.draft;
      db.prepare(
        `INSERT INTO node_annotations
          (scope_key, namespace_id, learner_opaque_id, run_id, node_id, origin_erasure_seq, revision, payload_schema_version, draft_json, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           revision = excluded.revision,
           payload_schema_version = excluded.payload_schema_version,
           draft_json = excluded.draft_json,
           updated_at_ms = excluded.updated_at_ms`
      ).run(
        input.scopeKey,
        input.namespaceId,
        input.learnerOpaqueId,
        input.runId,
        input.nodeId,
        input.originErasureSeq,
        nextRev,
        input.payloadSchemaVersion,
        JSON.stringify(draft),
        input.nowMs
      );

      // Slide bounded idempotency window to this mutation (evicting prior mutationId)
      db.prepare(
        `INSERT INTO annotation_idempotency (scope_key, last_mutation_id, last_payload_hash, last_revision)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           last_mutation_id = excluded.last_mutation_id,
           last_payload_hash = excluded.last_payload_hash,
           last_revision = excluded.last_revision`
      ).run(input.scopeKey, input.mutationId, payloadHash, nextRev);

      return { status: 'saved' as const, newRevision: nextRev, replayed: false };
    });
  }

  /** The imported original is immutable and independent of the current writable head. */
  restoreHistoricalAnnotation(input: {
    readonly scopeKey: string;
    readonly namespaceId: string;
    readonly learnerOpaqueId: string;
    readonly runId: string;
    readonly phase: 'scratch' | 'correction';
    readonly originErasureSeq: number;
    readonly evidence: unknown;
  }): void {
    this.db.prepare(`INSERT OR IGNORE INTO historical_node_annotations
      (scope_key,phase,namespace_id,learner_opaque_id,run_id,origin_erasure_seq,evidence_json)
      VALUES (?,?,?,?,?,?,?)`).run(input.scopeKey, input.phase, input.namespaceId, input.learnerOpaqueId,
        input.runId, input.originErasureSeq, JSON.stringify(input.evidence));
  }

  getHistoricalAnnotation(scopeKey: string, phase: 'scratch' | 'correction'): unknown {
    const row: unknown = this.db.prepare('SELECT evidence_json FROM historical_node_annotations WHERE scope_key=? AND phase=?').get(scopeKey, phase);
    if (typeof row === 'object' && row !== null && 'evidence_json' in row && typeof row.evidence_json === 'string') {
      return JSON.parse(row.evidence_json);
    }
    if (row !== undefined) throw new Error('Invalid historical annotation storage row');
    return undefined;
  }

  getAnnotation(scopeKey: string): { readonly revision: number; readonly draft: unknown } | undefined {
    const row = this.db
      .prepare('SELECT revision, draft_json FROM node_annotations WHERE scope_key = ?')
      .get(scopeKey) as { revision: number; draft_json: string } | undefined;
    if (!row) return undefined;
    return { revision: row.revision, draft: JSON.parse(row.draft_json) };
  }

  applyErasure(record: ErasureLedgerRecord): number {
    return this.runImmediate((db) => {
      if (record.scope.scope === 'run') {
        this.db.prepare('DELETE FROM historical_node_annotations WHERE namespace_id=? AND run_id=?')
          .run(record.namespaceId, record.scope.runId);
        const scopes = db
          .prepare('SELECT scope_key FROM node_annotations WHERE namespace_id = ? AND run_id = ?')
          .all(record.namespaceId, record.scope.runId) as { scope_key: string }[];
        for (const s of scopes) {
          db.prepare('DELETE FROM annotation_idempotency WHERE scope_key = ?').run(s.scope_key);
        }
        const info = db
          .prepare('DELETE FROM node_annotations WHERE namespace_id = ? AND run_id = ?')
          .run(record.namespaceId, record.scope.runId);
        return info.changes;
      } else {
        this.db.prepare('DELETE FROM historical_node_annotations WHERE namespace_id=? AND learner_opaque_id=? AND origin_erasure_seq<=?')
          .run(record.namespaceId, record.scope.learnerOpaqueId, record.scope.erasedThroughSeq);
        const scopes = db
          .prepare(
            'SELECT scope_key FROM node_annotations WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?'
          )
          .all(record.namespaceId, record.scope.learnerOpaqueId, record.scope.erasedThroughSeq) as {
          scope_key: string;
        }[];
        for (const s of scopes) {
          db.prepare('DELETE FROM annotation_idempotency WHERE scope_key = ?').run(s.scope_key);
        }
        const info = db
          .prepare(
            'DELETE FROM node_annotations WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?'
          )
          .run(record.namespaceId, record.scope.learnerOpaqueId, record.scope.erasedThroughSeq);
        return info.changes;
      }
    });
  }

  backupToFile(targetPath: string): void {
    if (fs.existsSync(targetPath)) fs.rmSync(targetPath, { force: true });
    this.db.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
  }

  /** Continuous integration into ProductRecoveryCoordinator (Step 3 mandatory rule). */
  asRecoveryParticipant(backupResolver: (backupId: string) => string): AuthoritativeStoreParticipant {
    return {
      storeId: 'annotation.db',
      restoreFromBackup: (backupId: string) => {
        // Preparation can fail before mutation; never roll back using an earlier attempt's image.
        this.preRestoreBackupPath = null;
        const src = backupResolver(backupId);
        if (this.dbPath === ':memory:') throw new Error('Cannot file-restore in-memory annotation.db');
        const rollback = `${this.dbPath}.pre-restore.bak`;
        this.backupToFile(rollback);
        this.preRestoreBackupPath = rollback;
        this.db.close();
        for (const sfx of ['-wal', '-shm']) {
          if (fs.existsSync(`${this.dbPath}${sfx}`)) fs.rmSync(`${this.dbPath}${sfx}`, { force: true });
        }
        fs.copyFileSync(src, this.dbPath);
        this.db = new Database(this.dbPath);
        this.db.exec(SCHEMA_SQL);
      },
      rollbackRestore: () => {
        if (!this.preRestoreBackupPath) return;
        if (!fs.existsSync(this.preRestoreBackupPath)) throw new Error('Annotation rollback snapshot is missing.');
        this.db.close();
        fs.copyFileSync(this.preRestoreBackupPath, this.dbPath);
        this.db = new Database(this.dbPath);
        this.db.exec(SCHEMA_SQL);
        this.preRestoreBackupPath = null;
      },
      forceApplyErasure: (record: ErasureLedgerRecord) => {
        this.applyErasure(record);
      },
    };
  }

  close(): void {
    if (this.db.open) this.db.close();
  }
}
