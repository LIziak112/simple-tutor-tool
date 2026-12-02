import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { computeJcsDigest, type ActorOpaqueId, type NamespaceId, type NodeId, type RunId, type SlotId } from '@learning-kernel/core';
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

CREATE TABLE IF NOT EXISTS annotation_idempotency (
  scope_key TEXT PRIMARY KEY,
  last_mutation_id TEXT NOT NULL,
  last_payload_hash TEXT NOT NULL,
  last_revision INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS slot_answer_drafts (
  scope_key TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  frozen_item_key TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  origin_erasure_seq INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  payload_schema_version INTEGER NOT NULL,
  draft_value TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slot_draft_ns_learner
  ON slot_answer_drafts(namespace_id, learner_opaque_id, origin_erasure_seq);
CREATE INDEX IF NOT EXISTS idx_slot_draft_ns_run
  ON slot_answer_drafts(namespace_id, learner_opaque_id, run_id);

CREATE TABLE IF NOT EXISTS slot_answer_draft_idempotency (
  scope_key TEXT PRIMARY KEY,
  last_mutation_id TEXT NOT NULL,
  last_payload_hash TEXT NOT NULL,
  last_revision INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS question_scratchpad_versions (
  scope_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  origin_erasure_seq INTEGER NOT NULL,
  mutation_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  strokes_json TEXT NOT NULL,
  stroke_count INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (scope_key, version)
);
CREATE INDEX IF NOT EXISTS idx_scratch_ver_ns_learner
  ON question_scratchpad_versions(namespace_id, learner_opaque_id, origin_erasure_seq);
CREATE INDEX IF NOT EXISTS idx_scratch_ver_ns_run
  ON question_scratchpad_versions(namespace_id, run_id);

CREATE TABLE IF NOT EXISTS question_scratchpad_seals (
  scope_key TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  origin_erasure_seq INTEGER NOT NULL,
  status TEXT NOT NULL,
  bound_version INTEGER,
  seal_source TEXT NOT NULL,
  sealed_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scratch_seal_ns_learner
  ON question_scratchpad_seals(namespace_id, learner_opaque_id, origin_erasure_seq);
CREATE INDEX IF NOT EXISTS idx_scratch_seal_ns_run
  ON question_scratchpad_seals(namespace_id, run_id);
`;

export type SaveAnnotationResult =
  | { readonly status: 'saved'; readonly newRevision: number; readonly replayed: boolean }
  | { readonly status: 'idempotency_conflict' }
  | { readonly status: 'revision_conflict'; readonly latestRevision: number };

export interface SlotDraftRecord {
  readonly nodeId: NodeId;
  readonly frozenItemKey: string;
  readonly slotId: SlotId;
  readonly revision: number;
  readonly payloadSchemaVersion: number;
  readonly draft: string;
  readonly updatedAtMs: number;
}

export type SaveSlotDraftResult =
  | {
      readonly status: 'saved';
      readonly newRevision: number;
      readonly replayed: boolean;
      readonly updatedAtMs: number;
    }
  | { readonly status: 'idempotency_conflict' }
  | {
      readonly status: 'revision_conflict';
      readonly latestRevision: number;
      readonly latestDraft: string;
      readonly latestUpdatedAtMs: number;
    };

export type ScratchpadSealStatus = 'sealed' | 'none' | 'missing' | 'unverified';

export interface ScratchpadSealRecordView {
  readonly status: ScratchpadSealStatus;
  readonly boundVersion: number | null;
  readonly sealedStrokes: readonly unknown[];
  readonly sealedAtMs: number;
}

export interface RunScratchpadItemView {
  readonly nodeId: NodeId;
  readonly latestVersion?: number;
  readonly latestStrokes?: readonly unknown[];
  readonly updatedAtMs?: number;
  readonly seal: ScratchpadSealRecordView | null;
}

export type SaveScratchpadVersionResult =
  | {
      readonly status: 'saved';
      readonly version: number;
      readonly strokeCount: number;
      readonly replayed: boolean;
      readonly updatedAtMs: number;
    }
  | { readonly status: 'idempotency_conflict' };

function countVisibleStrokes(strokes: readonly unknown[]): number {
  let count = 0;
  for (const s of strokes) {
    if (
      typeof s === 'object' &&
      s !== null &&
      !Array.isArray(s) &&
      Reflect.get(s, 'deleted') !== true &&
      Array.isArray(Reflect.get(s, 'points')) &&
      (Reflect.get(s, 'points') as unknown[]).length > 0
    ) {
      count += 1;
    }
  }
  return count;
}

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
    readonly mutationId: string;
    readonly payloadSchemaVersion: number;
    readonly draft: unknown;
    readonly nowMs: number;
  }): SaveAnnotationResult {
    const payloadHash = computeJcsDigest({
      payloadSchemaVersion: input.payloadSchemaVersion,
      draft: input.draft,
    });

    return this.runImmediate((db) => {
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

      const existing = db
        .prepare('SELECT revision, draft_json, updated_at_ms FROM node_annotations WHERE scope_key = ?')
        .get(input.scopeKey) as { revision: number; draft_json: string; updated_at_ms: number } | undefined;
      const currentRev = existing?.revision ?? 0;

      if (input.expectedRevision !== currentRev) {
        return { status: 'revision_conflict' as const, latestRevision: currentRev };
      }

      const nextRev = currentRev + 1;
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
        JSON.stringify(input.draft),
        input.nowMs
      );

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

  getAnnotation(scopeKey: string): { readonly revision: number; readonly draft: unknown; readonly updatedAtMs: number } | undefined {
    const row = this.db
      .prepare('SELECT revision, draft_json, updated_at_ms FROM node_annotations WHERE scope_key = ?')
      .get(scopeKey) as { revision: number; draft_json: string; updated_at_ms: number } | undefined;
    if (!row) return undefined;
    return { revision: row.revision, draft: JSON.parse(row.draft_json), updatedAtMs: row.updated_at_ms };
  }

  saveSlotDraft(input: {
    readonly scopeKey: string;
    readonly namespaceId: NamespaceId;
    readonly learnerOpaqueId: ActorOpaqueId;
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly frozenItemKey: string;
    readonly slotId: SlotId;
    readonly originErasureSeq: number;
    readonly expectedRevision: number;
    readonly mutationId: string;
    readonly payloadSchemaVersion: number;
    readonly draft: string;
    readonly nowMs: number;
  }): SaveSlotDraftResult {
    const payloadHash = computeJcsDigest({
      payloadSchemaVersion: input.payloadSchemaVersion,
      draft: input.draft,
    });

    return this.runImmediate((db) => {
      const idem = db
        .prepare(
          'SELECT last_mutation_id, last_payload_hash, last_revision FROM slot_answer_draft_idempotency WHERE scope_key = ?'
        )
        .get(input.scopeKey) as
        | { last_mutation_id: string; last_payload_hash: string; last_revision: number }
        | undefined;

      const existing = db
        .prepare('SELECT revision, draft_value, updated_at_ms FROM slot_answer_drafts WHERE scope_key = ?')
        .get(input.scopeKey) as { revision: number; draft_value: string; updated_at_ms: number } | undefined;

      if (idem && idem.last_mutation_id === input.mutationId) {
        if (idem.last_payload_hash === payloadHash) {
          return {
            status: 'saved' as const,
            newRevision: idem.last_revision,
            replayed: true,
            updatedAtMs: existing?.updated_at_ms ?? input.nowMs,
          };
        }
        return { status: 'idempotency_conflict' as const };
      }

      const currentRev = existing?.revision ?? 0;
      if (input.expectedRevision !== currentRev) {
        return {
          status: 'revision_conflict' as const,
          latestRevision: currentRev,
          latestDraft: existing?.draft_value ?? '',
          latestUpdatedAtMs: existing?.updated_at_ms ?? 0,
        };
      }

      const nextRev = currentRev + 1;
      db.prepare(
        `INSERT INTO slot_answer_drafts
          (scope_key, namespace_id, learner_opaque_id, run_id, node_id, frozen_item_key, slot_id, origin_erasure_seq, revision, payload_schema_version, draft_value, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           revision = excluded.revision,
           payload_schema_version = excluded.payload_schema_version,
           draft_value = excluded.draft_value,
           updated_at_ms = excluded.updated_at_ms`
      ).run(
        input.scopeKey,
        input.namespaceId,
        input.learnerOpaqueId,
        input.runId,
        input.nodeId,
        input.frozenItemKey,
        input.slotId,
        input.originErasureSeq,
        nextRev,
        input.payloadSchemaVersion,
        input.draft,
        input.nowMs
      );

      db.prepare(
        `INSERT INTO slot_answer_draft_idempotency (scope_key, last_mutation_id, last_payload_hash, last_revision)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           last_mutation_id = excluded.last_mutation_id,
           last_payload_hash = excluded.last_payload_hash,
           last_revision = excluded.last_revision`
      ).run(input.scopeKey, input.mutationId, payloadHash, nextRev);

      return {
        status: 'saved' as const,
        newRevision: nextRev,
        replayed: false,
        updatedAtMs: input.nowMs,
      };
    });
  }

  listRunSlotDrafts(
    namespaceId: NamespaceId,
    learnerOpaqueId: ActorOpaqueId,
    runId: RunId
  ): readonly SlotDraftRecord[] {
    const rows = this.db
      .prepare(
        `SELECT node_id, frozen_item_key, slot_id, revision, payload_schema_version, draft_value, updated_at_ms
         FROM slot_answer_drafts
         WHERE namespace_id = ? AND learner_opaque_id = ? AND run_id = ?
         ORDER BY updated_at_ms ASC`
      )
      .all(namespaceId, learnerOpaqueId, runId) as {
      node_id: string;
      frozen_item_key: string;
      slot_id: string;
      revision: number;
      payload_schema_version: number;
      draft_value: string;
      updated_at_ms: number;
    }[];

    return rows.map((row) => ({
      nodeId: row.node_id as NodeId,
      frozenItemKey: row.frozen_item_key,
      slotId: row.slot_id as SlotId,
      revision: row.revision,
      payloadSchemaVersion: row.payload_schema_version,
      draft: row.draft_value,
      updatedAtMs: row.updated_at_ms,
    }));
  }

  saveScratchpadVersion(input: {
    readonly scopeKey: string;
    readonly namespaceId: NamespaceId;
    readonly learnerOpaqueId: ActorOpaqueId;
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly originErasureSeq: number;
    readonly mutationId: string;
    readonly strokes: readonly unknown[];
    readonly nowMs: number;
  }): SaveScratchpadVersionResult {
    const payloadHash = computeJcsDigest({ strokes: input.strokes });
    const strokeCount = countVisibleStrokes(input.strokes);

    return this.runImmediate((db) => {
      const sameMut = db
        .prepare(
          `SELECT version, payload_hash, stroke_count, updated_at_ms
           FROM question_scratchpad_versions
           WHERE scope_key = ? AND mutation_id = ?
           LIMIT 1`
        )
        .get(input.scopeKey, input.mutationId) as
        | { version: number; payload_hash: string; stroke_count: number; updated_at_ms: number }
        | undefined;

      if (sameMut) {
        if (sameMut.payload_hash === payloadHash) {
          return {
            status: 'saved' as const,
            version: sameMut.version,
            strokeCount: sameMut.stroke_count,
            replayed: true,
            updatedAtMs: sameMut.updated_at_ms,
          };
        }
        return { status: 'idempotency_conflict' as const };
      }

      const latest = db
        .prepare(
          `SELECT version, payload_hash, stroke_count, updated_at_ms
           FROM question_scratchpad_versions
           WHERE scope_key = ?
           ORDER BY version DESC
           LIMIT 1`
        )
        .get(input.scopeKey) as
        | { version: number; payload_hash: string; stroke_count: number; updated_at_ms: number }
        | undefined;

      if (latest && latest.payload_hash === payloadHash) {
        return {
          status: 'saved' as const,
          version: latest.version,
          strokeCount: latest.stroke_count,
          replayed: true,
          updatedAtMs: latest.updated_at_ms,
        };
      }

      const nextVer = (latest?.version ?? 0) + 1;
      db.prepare(
        `INSERT INTO question_scratchpad_versions
          (scope_key, version, namespace_id, learner_opaque_id, run_id, node_id, origin_erasure_seq, mutation_id, payload_hash, strokes_json, stroke_count, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        input.scopeKey,
        nextVer,
        input.namespaceId,
        input.learnerOpaqueId,
        input.runId,
        input.nodeId,
        input.originErasureSeq,
        input.mutationId,
        payloadHash,
        JSON.stringify(input.strokes),
        strokeCount,
        input.nowMs
      );

      return {
        status: 'saved' as const,
        version: nextVer,
        strokeCount,
        replayed: false,
        updatedAtMs: input.nowMs,
      };
    });
  }

  sealNodeScratchpad(input: {
    readonly scopeKey: string;
    readonly namespaceId: NamespaceId;
    readonly learnerOpaqueId: ActorOpaqueId;
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly originErasureSeq: number;
    readonly sealSource: string;
    readonly forceUnverified?: boolean;
    readonly preserveExisting?: boolean;
    readonly nowMs: number;
  }): { readonly status: 'sealed' | 'none' | 'unverified'; readonly boundVersion: number | null } {
    return this.runImmediate((db) => {
      if (input.preserveExisting) {
        const prev = db
          .prepare('SELECT status, bound_version FROM question_scratchpad_seals WHERE scope_key = ?')
          .get(input.scopeKey) as { status: string; bound_version: number | null } | undefined;
        if (prev) {
          return {
            status: (prev.status === 'sealed' || prev.status === 'unverified' ? prev.status : 'none') as
              | 'sealed'
              | 'none'
              | 'unverified',
            boundVersion: prev.bound_version,
          };
        }
      }

      let status: 'sealed' | 'none' | 'unverified' = 'none';
      let boundVersion: number | null = null;

      if (input.forceUnverified) {
        status = 'unverified';
        boundVersion = null;
      } else {
        const latest = db
          .prepare(
            `SELECT version, stroke_count
             FROM question_scratchpad_versions
             WHERE scope_key = ?
             ORDER BY version DESC
             LIMIT 1`
          )
          .get(input.scopeKey) as { version: number; stroke_count: number } | undefined;

        if (latest && latest.stroke_count > 0) {
          status = 'sealed';
          boundVersion = latest.version;
        } else {
          status = 'none';
          boundVersion = null;
        }
      }

      db.prepare(
        `INSERT INTO question_scratchpad_seals
          (scope_key, namespace_id, learner_opaque_id, run_id, node_id, origin_erasure_seq, status, bound_version, seal_source, sealed_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           status = excluded.status,
           bound_version = excluded.bound_version,
           seal_source = excluded.seal_source,
           sealed_at_ms = excluded.sealed_at_ms`
      ).run(
        input.scopeKey,
        input.namespaceId,
        input.learnerOpaqueId,
        input.runId,
        input.nodeId,
        input.originErasureSeq,
        status,
        boundVersion,
        input.sealSource,
        input.nowMs
      );

      return { status, boundVersion };
    });
  }

  listRunScratchpads(input: {
    readonly namespaceId: NamespaceId;
    readonly learnerOpaqueId: ActorOpaqueId;
    readonly runId: RunId;
    readonly nodeIds: readonly NodeId[];
    readonly includeUnsealedLatest: boolean;
  }): readonly RunScratchpadItemView[] {
    return input.nodeIds.map((nodeId) => {
      const scopeKey = `${input.namespaceId}|${input.learnerOpaqueId}|${input.runId}|${nodeId}`;
      const sealRow = this.db
        .prepare(
          'SELECT status, bound_version, sealed_at_ms FROM question_scratchpad_seals WHERE scope_key = ?'
        )
        .get(scopeKey) as
        | { status: string; bound_version: number | null; sealed_at_ms: number }
        | undefined;

      let seal: ScratchpadSealRecordView | null = null;
      if (sealRow) {
        if (sealRow.status === 'sealed' && sealRow.bound_version !== null) {
          const boundRow = this.db
            .prepare(
              'SELECT strokes_json FROM question_scratchpad_versions WHERE scope_key = ? AND version = ?'
            )
            .get(scopeKey, sealRow.bound_version) as { strokes_json: string } | undefined;
          if (!boundRow) {
            seal = {
              status: 'missing',
              boundVersion: sealRow.bound_version,
              sealedStrokes: [],
              sealedAtMs: sealRow.sealed_at_ms,
            };
          } else {
            seal = {
              status: 'sealed',
              boundVersion: sealRow.bound_version,
              sealedStrokes: JSON.parse(boundRow.strokes_json) as readonly unknown[],
              sealedAtMs: sealRow.sealed_at_ms,
            };
          }
        } else {
          seal = {
            status: sealRow.status === 'unverified' ? 'unverified' : 'none',
            boundVersion: null,
            sealedStrokes: [],
            sealedAtMs: sealRow.sealed_at_ms,
          };
        }
      }

      if (!input.includeUnsealedLatest) {
        return { nodeId, seal };
      }

      const latestRow = this.db
        .prepare(
          `SELECT version, strokes_json, updated_at_ms
           FROM question_scratchpad_versions
           WHERE scope_key = ?
           ORDER BY version DESC
           LIMIT 1`
        )
        .get(scopeKey) as
        | { version: number; strokes_json: string; updated_at_ms: number }
        | undefined;

      return {
        nodeId,
        latestVersion: latestRow?.version ?? 0,
        latestStrokes: latestRow
          ? (JSON.parse(latestRow.strokes_json) as readonly unknown[])
          : [],
        updatedAtMs: latestRow?.updated_at_ms ?? 0,
        seal,
      };
    });
  }

  applyErasure(record: ErasureLedgerRecord): number {
    return this.runImmediate((db) => {
      if (record.scope.scope === 'run') {
        const scopes = db
          .prepare('SELECT scope_key FROM node_annotations WHERE namespace_id = ? AND run_id = ?')
          .all(record.namespaceId, record.scope.runId) as { scope_key: string }[];
        for (const s of scopes) {
          db.prepare('DELETE FROM annotation_idempotency WHERE scope_key = ?').run(s.scope_key);
        }
        const draftScopes = db
          .prepare('SELECT scope_key FROM slot_answer_drafts WHERE namespace_id = ? AND run_id = ?')
          .all(record.namespaceId, record.scope.runId) as { scope_key: string }[];
        for (const s of draftScopes) {
          db.prepare('DELETE FROM slot_answer_draft_idempotency WHERE scope_key = ?').run(s.scope_key);
        }
        const info = db
          .prepare('DELETE FROM node_annotations WHERE namespace_id = ? AND run_id = ?')
          .run(record.namespaceId, record.scope.runId);
        const draftInfo = db
          .prepare('DELETE FROM slot_answer_drafts WHERE namespace_id = ? AND run_id = ?')
          .run(record.namespaceId, record.scope.runId);
        const scrVerInfo = db
          .prepare('DELETE FROM question_scratchpad_versions WHERE namespace_id = ? AND run_id = ?')
          .run(record.namespaceId, record.scope.runId);
        const scrSealInfo = db
          .prepare('DELETE FROM question_scratchpad_seals WHERE namespace_id = ? AND run_id = ?')
          .run(record.namespaceId, record.scope.runId);
        return info.changes + draftInfo.changes + scrVerInfo.changes + scrSealInfo.changes;
      } else {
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
        const draftScopes = db
          .prepare(
            'SELECT scope_key FROM slot_answer_drafts WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?'
          )
          .all(record.namespaceId, record.scope.learnerOpaqueId, record.scope.erasedThroughSeq) as {
          scope_key: string;
        }[];
        for (const s of draftScopes) {
          db.prepare('DELETE FROM slot_answer_draft_idempotency WHERE scope_key = ?').run(s.scope_key);
        }
        const info = db
          .prepare(
            'DELETE FROM node_annotations WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?'
          )
          .run(record.namespaceId, record.scope.learnerOpaqueId, record.scope.erasedThroughSeq);
        const draftInfo = db
          .prepare(
            'DELETE FROM slot_answer_drafts WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?'
          )
          .run(record.namespaceId, record.scope.learnerOpaqueId, record.scope.erasedThroughSeq);
        const scrVerInfo = db
          .prepare(
            'DELETE FROM question_scratchpad_versions WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?'
          )
          .run(record.namespaceId, record.scope.learnerOpaqueId, record.scope.erasedThroughSeq);
        const scrSealInfo = db
          .prepare(
            'DELETE FROM question_scratchpad_seals WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?'
          )
          .run(record.namespaceId, record.scope.learnerOpaqueId, record.scope.erasedThroughSeq);
        return info.changes + draftInfo.changes + scrVerInfo.changes + scrSealInfo.changes;
      }
    });
  }

  backupToFile(targetPath: string): void {
    if (fs.existsSync(targetPath)) fs.rmSync(targetPath, { force: true });
    this.db.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
  }

  asRecoveryParticipant(backupResolver: (backupId: string) => string): AuthoritativeStoreParticipant {
    return {
      storeId: 'annotation.db',
      restoreFromBackup: (backupId: string) => {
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
