import fs from 'node:fs';
import Database from 'better-sqlite3';
import { z } from 'zod';
import {
  computeJcsDigest,
  type ActorOpaqueId,
  type NamespaceId,
  type OutboxEnvelopeV2,
  type RunId,
  type VersionedDigest,
} from '@learning-kernel/core';
import type {
  AuthoritativeStoreParticipant,
  ErasureLedgerRecord,
  RebuildableProjectionParticipant,
} from '@ownclass/authority-store';
import { ExplorationTrailViewSchema } from './tool-and-trail.js';

const SCHEMA_SQL = `
-- === AUTHORITATIVE SUBSET (Backed up, restored, force-erased; NEVER cleared as projection) ===
CREATE TABLE IF NOT EXISTS memory_user_overrides (
  memory_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  origin_erasure_seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('user_edit', 'user_delete_tombstone')),
  edited_content TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, learner_opaque_id, memory_id)
);

CREATE TABLE IF NOT EXISTS chat_session_transcripts (
  transcript_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  origin_erasure_seq INTEGER NOT NULL,
  content_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, learner_opaque_id, transcript_id)
);

CREATE INDEX IF NOT EXISTS idx_cst_created_id
  ON chat_session_transcripts(created_at, transcript_id);

CREATE INDEX IF NOT EXISTS idx_cst_transcript_id
  ON chat_session_transcripts(transcript_id);

CREATE INDEX IF NOT EXISTS idx_cst_ns_learner_created
  ON chat_session_transcripts(namespace_id, learner_opaque_id, created_at DESC);

CREATE TABLE IF NOT EXISTS exploration_trails (
  trail_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  origin_erasure_seq INTEGER NOT NULL,
  trail_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, learner_opaque_id, trail_id)
);

CREATE TABLE IF NOT EXISTS asset_pin_ledger (
  namespace_id TEXT NOT NULL DEFAULT 'default',
  artifact_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  pinned_by_run_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  PRIMARY KEY (namespace_id, artifact_id, revision, pinned_by_run_id)
);

CREATE TABLE IF NOT EXISTS study_schedule_records (
  schedule_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  schedule_time_zone TEXT NOT NULL,
  study_day_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('scheduled', 'completed', 'skipped')),
  bury_siblings INTEGER NOT NULL DEFAULT 1,
  origin_erasure_seq INTEGER NOT NULL,
  PRIMARY KEY (namespace_id, learner_opaque_id, schedule_id)
);

CREATE TABLE IF NOT EXISTS experiment_assignments (
  experiment_id TEXT NOT NULL,
  assignment_unit_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  variant_group TEXT NOT NULL CHECK (variant_group IN ('control', 'canary')),
  policy_version TEXT NOT NULL,
  origin_erasure_seq INTEGER NOT NULL,
  assigned_at_ms INTEGER NOT NULL,
  PRIMARY KEY (namespace_id, experiment_id, assignment_unit_id)
);

-- === REBUILDABLE PROJECTIONS (Cleared & rebuilt deterministically on restoreIncarnation change) ===
CREATE TABLE IF NOT EXISTS memory_auto_projections (
  memory_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  origin_erasure_seq INTEGER NOT NULL,
  content TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, learner_opaque_id, memory_id)
);

CREATE TABLE IF NOT EXISTS skill_execution_traces (
  trace_id TEXT NOT NULL,
  experiment_id TEXT,
  assignment_unit_id TEXT,
  namespace_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  origin_erasure_seq INTEGER NOT NULL,
  outcome_score REAL NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, trace_id)
);

CREATE TABLE IF NOT EXISTS cognitive_projection_cursors (
  namespace_id TEXT PRIMARY KEY,
  last_cursor TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const transcriptOwnerRow = z.object({ namespace_id: z.string(), learner_opaque_id: z.string() });
const transcriptWorkRow = transcriptOwnerRow.extend({
  transcript_id: z.string(),
  content_json: z.string(),
  created_at: z.string(),
});
const transcriptRecordRow = z.object({
  transcript_id: z.string(),
  content_json: z.string(),
  created_at: z.string(),
});
const explorationTrailRow = z.object({
  trail_id: z.string(),
  trail_json: z.string(),
});

function warnCorruptCognitiveRow(details: {
  readonly table: 'chat_session_transcripts' | 'exploration_trails';
  readonly reason: 'invalid_row' | 'invalid_json' | 'schema_mismatch';
  readonly namespaceId: string;
  readonly learnerOpaqueId: string;
  readonly recordId: string;
}): void {
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'cognitive_store_deserialization_failed',
      ...details,
    }),
  );
}

/**
 * Deterministic stable memoryId so user overrides & delete tombstones hit accurately after rebuild.
 */
export function computeDeterministicMemoryId(input: {
  readonly namespaceId: NamespaceId;
  readonly learnerOpaqueId: ActorOpaqueId;
  readonly sourceKind: 'kernel_fact' | 'chat_session';
  readonly sourceRefId: string;
  readonly extractorRuleId: string;
}): VersionedDigest {
  return computeJcsDigest({
    namespaceId: input.namespaceId,
    learnerOpaqueId: input.learnerOpaqueId,
    sourceKind: input.sourceKind,
    sourceRefId: input.sourceRefId,
    extractorRuleId: input.extractorRuleId,
  });
}

export interface ResolvedMemoryItem {
  readonly memoryId: VersionedDigest;
  readonly content: string;
  readonly userEdited: boolean;
}

type RunErasureContext = {
  readonly runIds: readonly RunId[];
  readonly attemptRefs?: readonly string[];
  readonly legacyMemoryIds?: readonly VersionedDigest[];
};

export class SqliteCognitiveStore {
  public readonly dbPath: string;
  private db: Database.Database;
  private preRestoreBackupPath: string | null = null;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.db = Database.openManagedDatabase(dbPath, 'normal');
    try {
      this.ensureSchema();
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  getDb(): Database.Database {
    return this.db;
  }

  private ensureSchema(): void {
    this.db.exec(SCHEMA_SQL);
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('memory_auto_projections') WHERE name = 'source_run_id'").get()) {
      this.db.exec('ALTER TABLE memory_auto_projections ADD COLUMN source_run_id TEXT');
    }
  }

  private runImmediate<T>(fn: (db: Database.Database) => T): T {
    return this.db.transaction(() => fn(this.db)).immediate();
  }

  /** Consumes OutboxEnvelopeV2 directly to upsert deterministic memory_auto_projections. */
  ingestOutboxV2Batch(entries: readonly OutboxEnvelopeV2[], extractorRuleId = 'rule.fact_summary.v1'): { readonly appliedThroughCursor: string } {
    let lastCursor = '';
    this.runImmediate((db) => {
      for (const entry of entries) {
        lastCursor = entry.cursor;
        if (entry.kind === 'fact') {
          const memoryId = computeDeterministicMemoryId({
            namespaceId: entry.namespaceId,
            learnerOpaqueId: entry.runContext.learnerOpaqueId,
            sourceKind: 'kernel_fact',
            sourceRefId: entry.fact.factId,
            extractorRuleId,
          });
          db.prepare(
            `INSERT INTO memory_auto_projections
              (memory_id, namespace_id, learner_opaque_id, origin_erasure_seq, content, updated_at, source_run_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(namespace_id, learner_opaque_id, memory_id) DO UPDATE SET
              content = excluded.content, updated_at = excluded.updated_at, source_run_id = excluded.source_run_id`
          ).run(
            memoryId,
            entry.namespaceId,
            entry.runContext.learnerOpaqueId,
            entry.runContext.authorityErasureSeq,
            `derived:${entry.fact.kind}:${entry.fact.factId}`,
            entry.recordedAt,
            entry.runContext.runId,
          );
        } else if (entry.kind === 'run_erased') {
          this.eraseRuns(db, entry.namespaceId, { runIds: [entry.runId] });
        } else if (entry.kind === 'learner_erased') {
          db.prepare(
            'DELETE FROM memory_auto_projections WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?'
          ).run(entry.namespaceId, entry.learnerOpaqueId, entry.erasedThroughSeq);
          db.prepare(
            'DELETE FROM skill_execution_traces WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?'
          ).run(entry.namespaceId, entry.learnerOpaqueId, entry.erasedThroughSeq);
        }
      }
    });
    return { appliedThroughCursor: lastCursor };
  }

  applyUserMemoryOverride(input: {
    readonly memoryId: VersionedDigest;
    readonly namespaceId: NamespaceId;
    readonly learnerOpaqueId: ActorOpaqueId;
    readonly originErasureSeq: number;
    readonly kind: 'user_edit' | 'user_delete_tombstone';
    readonly editedContent?: string;
    readonly updatedAt: string;
  }): void {
    this.runImmediate((db) => {
      db.prepare(
        `INSERT INTO memory_user_overrides
          (memory_id, namespace_id, learner_opaque_id, origin_erasure_seq, kind, edited_content, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(namespace_id, learner_opaque_id, memory_id) DO UPDATE SET
           kind = excluded.kind,
           edited_content = excluded.edited_content,
           updated_at = excluded.updated_at`
      ).run(
        input.memoryId,
        input.namespaceId,
        input.learnerOpaqueId,
        input.originErasureSeq,
        input.kind,
        input.editedContent ?? null,
        input.updatedAt
      );
    });
  }

  getProjectedMemoryOrigin(namespaceId: NamespaceId, learnerOpaqueId: ActorOpaqueId, memoryId: VersionedDigest) {
    const row = z.object({ origin_erasure_seq: z.number().int().nonnegative() }).optional().parse(
      this.db.prepare(`SELECT origin_erasure_seq FROM memory_auto_projections
        WHERE namespace_id = ? AND learner_opaque_id = ? AND memory_id = ?`).get(namespaceId, learnerOpaqueId, memoryId),
    );
    return row?.origin_erasure_seq;
  }

  saveChatTranscript(input: {
    readonly transcriptId: string;
    readonly namespaceId: NamespaceId;
    readonly learnerOpaqueId: ActorOpaqueId;
    readonly originErasureSeq: number;
    readonly content: unknown;
    readonly createdAt: string;
  }): void {
    this.runImmediate((db) => {
      db.prepare(
        `INSERT INTO chat_session_transcripts
          (transcript_id, namespace_id, learner_opaque_id, origin_erasure_seq, content_json, createdAt_col)
          VALUES (?, ?, ?, ?, ?, ?)`
          .replace('createdAt_col', 'created_at') +
          ' ON CONFLICT(namespace_id, learner_opaque_id, transcript_id) DO UPDATE SET content_json = excluded.content_json'
      ).run(
        input.transcriptId,
        input.namespaceId,
        input.learnerOpaqueId,
        input.originErasureSeq,
        JSON.stringify(input.content),
        input.createdAt
      );
    });
  }

  listChatTranscripts(namespaceId: NamespaceId, learnerOpaqueId: ActorOpaqueId): readonly string[] {
    const rows = this.db
      .prepare('SELECT transcript_id FROM chat_session_transcripts WHERE namespace_id = ? AND learner_opaque_id = ? ORDER BY transcript_id ASC')
      .all(namespaceId, learnerOpaqueId) as { transcript_id: string }[];
    return rows.map((r) => r.transcript_id);
  }

  updateChatTranscript(input: { namespaceId: NamespaceId; learnerOpaqueId: ActorOpaqueId; transcriptId: string; content: unknown }): boolean {
    return this.runImmediate(db => db.prepare(`UPDATE chat_session_transcripts SET content_json = ?
      WHERE namespace_id = ? AND learner_opaque_id = ? AND transcript_id = ?`)
      .run(JSON.stringify(input.content), input.namespaceId, input.learnerOpaqueId, input.transcriptId).changes > 0);
  }

  getChatTranscript(
    namespaceId: NamespaceId,
    learnerOpaqueId: ActorOpaqueId,
    transcriptId: string
  ): { readonly transcriptId: string; readonly content: unknown; readonly createdAt: string } | null {
    const rawRow = this.db
      .prepare(
        'SELECT transcript_id, content_json, created_at FROM chat_session_transcripts WHERE namespace_id = ? AND learner_opaque_id = ? AND transcript_id = ?'
      )
      .get(namespaceId, learnerOpaqueId, transcriptId);
    if (rawRow === undefined) return null;
    const parsedRow = transcriptRecordRow.safeParse(rawRow);
    if (!parsedRow.success) {
      warnCorruptCognitiveRow({
        table: 'chat_session_transcripts',
        reason: 'invalid_row',
        namespaceId,
        learnerOpaqueId,
        recordId: transcriptId,
      });
      return null;
    }
    try {
      const content: unknown = JSON.parse(parsedRow.data.content_json);
      return {
        transcriptId: parsedRow.data.transcript_id,
        content,
        createdAt: parsedRow.data.created_at,
      };
    } catch {
      warnCorruptCognitiveRow({
        table: 'chat_session_transcripts',
        reason: 'invalid_json',
        namespaceId,
        learnerOpaqueId,
        recordId: parsedRow.data.transcript_id,
      });
      return null;
    }
  }

  listChatTranscriptRecords(
    namespaceId: NamespaceId,
    learnerOpaqueId: ActorOpaqueId,
    prefix?: string
  ): readonly { readonly transcriptId: string; readonly content: unknown; readonly createdAt: string }[] {
    const rows = prefix
      ? this.db
          .prepare(
            "SELECT transcript_id, content_json, created_at FROM chat_session_transcripts WHERE namespace_id = ? AND learner_opaque_id = ? AND transcript_id LIKE ? ESCAPE '\\' ORDER BY created_at DESC"
          )
          .all(namespaceId, learnerOpaqueId, `${prefix.replace(/[\\%_]/g, '\\$&')}%`)
      : this.db
          .prepare(
            'SELECT transcript_id, content_json, created_at FROM chat_session_transcripts WHERE namespace_id = ? AND learner_opaque_id = ? ORDER BY created_at DESC'
          )
          .all(namespaceId, learnerOpaqueId);
    const out: { readonly transcriptId: string; readonly content: unknown; readonly createdAt: string }[] = [];
    for (const rawRow of rows) {
      const parsedRow = transcriptRecordRow.safeParse(rawRow);
      if (!parsedRow.success) {
        warnCorruptCognitiveRow({
          table: 'chat_session_transcripts',
          reason: 'invalid_row',
          namespaceId,
          learnerOpaqueId,
          recordId: '<unknown>',
        });
        continue;
      }
      try {
        const content: unknown = JSON.parse(parsedRow.data.content_json);
        out.push({
          transcriptId: parsedRow.data.transcript_id,
          content,
          createdAt: parsedRow.data.created_at,
        });
      } catch {
        warnCorruptCognitiveRow({
          table: 'chat_session_transcripts',
          reason: 'invalid_json',
          namespaceId,
          learnerOpaqueId,
          recordId: parsedRow.data.transcript_id,
        });
      }
    }
    return out;
  }

  listAiTaskQueueHeaders(namespaceId: NamespaceId, learnerOpaqueId: ActorOpaqueId, prefix: string) {
    const escaped = `${prefix.replace(/[\\%_]/g, '\\$&')}%`;
    const rawRows = this.db
      .prepare(
        `SELECT
           transcript_id AS transcriptId,
           CASE WHEN json_valid(content_json) = 1 AND json_type(content_json) = 'object' THEN 1 ELSE 0 END AS isValidObject,
           CASE WHEN json_valid(content_json) = 1 AND json_type(content_json) = 'object' THEN json_extract(content_json, '$.kind') ELSE NULL END AS kind,
           CASE WHEN json_valid(content_json) = 1 AND json_type(content_json) = 'object' THEN json_extract(content_json, '$.task.status') ELSE NULL END AS taskStatus,
           CASE WHEN json_valid(content_json) = 1 AND json_type(content_json) = 'object' THEN json_extract(content_json, '$.task.channel') ELSE NULL END AS taskChannel,
           CASE WHEN json_valid(content_json) = 1 AND json_type(content_json) = 'object' THEN json_extract(content_json, '$.task.replyDeliveredAt') ELSE NULL END AS taskReplyDeliveredAt,
           CASE WHEN json_valid(content_json) = 1 AND json_type(content_json) = 'object' THEN json_extract(content_json, '$.leaseExpiresAt') ELSE NULL END AS taskLeaseExpiresAt,
           CASE WHEN json_valid(content_json) = 1 AND json_type(content_json) = 'object' THEN json_extract(content_json, '$.status') ELSE NULL END AS rootStatus,
           CASE WHEN json_valid(content_json) = 1 AND json_type(content_json) = 'object' THEN json_extract(content_json, '$.replyDeliveredAt') ELSE NULL END AS rootReplyDeliveredAt,
           CASE WHEN json_valid(content_json) = 1 AND json_type(content_json) = 'object' THEN json_extract(content_json, '$.openedAt') ELSE NULL END AS rootOpenedAt,
           CASE
             WHEN json_valid(content_json) = 1 AND json_type(content_json) = 'object' AND (
               json_type(content_json, '$.prompt') IS NOT NULL OR
               json_type(content_json, '$.resultText') IS NOT NULL
             ) THEN 1
             ELSE 0
           END AS hasPrompt
         FROM chat_session_transcripts
         WHERE namespace_id = ? AND learner_opaque_id = ? AND transcript_id LIKE ? ESCAPE '\\'`,
      )
      .all(namespaceId, learnerOpaqueId, escaped) as Array<Record<string, unknown>>;

    const asStrOrNull = (val: unknown): string | null => (typeof val === 'string' ? val : null);
    const out: Array<{
      readonly transcriptId: string; readonly kind: string | null; readonly taskStatus: string | null;
      readonly taskChannel: string | null; readonly taskReplyDeliveredAt: string | null;
      readonly taskLeaseExpiresAt: string | null; readonly rootStatus: string | null;
      readonly rootReplyDeliveredAt: string | null; readonly rootOpenedAt: string | null; readonly hasPrompt: number;
    }> = [];

    for (const row of rawRows) {
      const transcriptId = typeof row['transcriptId'] === 'string' ? row['transcriptId'] : null;
      if (!transcriptId) {
        warnCorruptCognitiveRow({
          table: 'chat_session_transcripts',
          reason: 'invalid_row',
          namespaceId,
          learnerOpaqueId,
          recordId: '<unknown>',
        });
        continue;
      }
      if (row['isValidObject'] !== 1) {
        warnCorruptCognitiveRow({
          table: 'chat_session_transcripts',
          reason: 'invalid_json',
          namespaceId,
          learnerOpaqueId,
          recordId: transcriptId,
        });
        continue;
      }
      out.push({
        transcriptId,
        kind: asStrOrNull(row['kind']),
        taskStatus: asStrOrNull(row['taskStatus']),
        taskChannel: asStrOrNull(row['taskChannel']),
        taskReplyDeliveredAt: asStrOrNull(row['taskReplyDeliveredAt']),
        taskLeaseExpiresAt: asStrOrNull(row['taskLeaseExpiresAt']),
        rootStatus: asStrOrNull(row['rootStatus']),
        rootReplyDeliveredAt: asStrOrNull(row['rootReplyDeliveredAt']),
        rootOpenedAt: asStrOrNull(row['rootOpenedAt']),
        hasPrompt: row['hasPrompt'] === 1 ? 1 : 0,
      });
    }
    return out;
  }

  findChatTranscriptOwner(transcriptId: string) {
    const row = transcriptOwnerRow.safeParse(this.db.prepare(`SELECT namespace_id, learner_opaque_id FROM chat_session_transcripts
      WHERE transcript_id = ? LIMIT 1`).get(transcriptId));
    return row.success ? { namespaceId: row.data.namespace_id, learnerOpaqueId: row.data.learner_opaque_id } : null;
  }

  listChatTranscriptWork(filters: readonly { kind: string; statePath: string; states: readonly string[]; channel?: string }[],
    after: { createdAt: string; transcriptId: string } | null) {
    const rows = this.db.prepare(`SELECT namespace_id, learner_opaque_id, transcript_id, content_json, created_at
      FROM chat_session_transcripts
      WHERE (? IS NULL OR (created_at, transcript_id) > (?, ?))
        AND CASE
          WHEN json_valid(content_json) = 1 THEN EXISTS (
            SELECT 1 FROM json_each(?) f WHERE json_extract(content_json, '$.kind') = json_extract(f.value, '$.kind')
            AND (json_extract(f.value, '$.channel') IS NULL OR json_extract(content_json, '$.task.channel') = json_extract(f.value, '$.channel'))
            AND json_extract(content_json, json_extract(f.value, '$.statePath')) IN (SELECT value FROM json_each(f.value, '$.states'))
          )
          ELSE 0
        END
      ORDER BY created_at, transcript_id LIMIT 32`)
      .all(after?.createdAt ?? null, after?.createdAt ?? null, after?.transcriptId ?? null, JSON.stringify(filters));
    const out: {
      namespaceId: string;
      learnerOpaqueId: string;
      transcriptId: string;
      createdAt: string;
      content: unknown;
    }[] = [];
    for (const rawRow of rows) {
      const parsedRow = transcriptWorkRow.safeParse(rawRow);
      if (!parsedRow.success) {
        warnCorruptCognitiveRow({
          table: 'chat_session_transcripts',
          reason: 'invalid_row',
          namespaceId: '<unknown>',
          learnerOpaqueId: '<unknown>',
          recordId: '<unknown>',
        });
        continue;
      }
      const row = parsedRow.data;
      try {
        const content: unknown = JSON.parse(row.content_json);
        out.push({
          namespaceId: row.namespace_id,
          learnerOpaqueId: row.learner_opaque_id,
          transcriptId: row.transcript_id,
          createdAt: row.created_at,
          content,
        });
      } catch {
        warnCorruptCognitiveRow({
          table: 'chat_session_transcripts',
          reason: 'invalid_json',
          namespaceId: row.namespace_id,
          learnerOpaqueId: row.learner_opaque_id,
          recordId: row.transcript_id,
        });
      }
    }
    return out;
  }

  saveExplorationTrail(input: {
    readonly namespaceId: NamespaceId;
    readonly learnerOpaqueId: ActorOpaqueId;
    readonly originErasureSeq: number;
    readonly trail: unknown;
    readonly updatedAt: string;
  }): ReturnType<typeof ExplorationTrailViewSchema.parse> {
    const parsed = ExplorationTrailViewSchema.parse(input.trail);
    this.runImmediate((db) => {
      db.prepare(
        `INSERT INTO exploration_trails
          (trail_id, namespace_id, learner_opaque_id, origin_erasure_seq, trail_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(namespace_id, learner_opaque_id, trail_id) DO UPDATE SET
           trail_json = excluded.trail_json,
           updated_at = excluded.updated_at`
      ).run(
        parsed.trailId,
        input.namespaceId,
        input.learnerOpaqueId,
        input.originErasureSeq,
        JSON.stringify(parsed),
        input.updatedAt
      );
    });
    return parsed;
  }

  listExplorationTrails(
    namespaceId: NamespaceId,
    learnerOpaqueId: ActorOpaqueId
  ): readonly ReturnType<typeof ExplorationTrailViewSchema.parse>[] {
    const rows = this.db
      .prepare('SELECT trail_id, trail_json FROM exploration_trails WHERE namespace_id = ? AND learner_opaque_id = ? ORDER BY trail_id ASC')
      .all(namespaceId, learnerOpaqueId);
    const out: ReturnType<typeof ExplorationTrailViewSchema.parse>[] = [];
    for (const rawRow of rows) {
      const parsedRow = explorationTrailRow.safeParse(rawRow);
      if (!parsedRow.success) {
        warnCorruptCognitiveRow({
          table: 'exploration_trails',
          reason: 'invalid_row',
          namespaceId,
          learnerOpaqueId,
          recordId: '<unknown>',
        });
        continue;
      }
      let rawTrail: unknown;
      try {
        rawTrail = JSON.parse(parsedRow.data.trail_json);
      } catch {
        warnCorruptCognitiveRow({
          table: 'exploration_trails',
          reason: 'invalid_json',
          namespaceId,
          learnerOpaqueId,
          recordId: parsedRow.data.trail_id,
        });
        continue;
      }
      const validated = ExplorationTrailViewSchema.safeParse(rawTrail);
      if (!validated.success) {
        warnCorruptCognitiveRow({
          table: 'exploration_trails',
          reason: 'schema_mismatch',
          namespaceId,
          learnerOpaqueId,
          recordId: parsedRow.data.trail_id,
        });
        continue;
      }
      out.push(validated.data);
    }
    return out;
  }

  getProjectionCursor(namespaceId: NamespaceId): string {
    const row = this.db
      .prepare('SELECT last_cursor FROM cognitive_projection_cursors WHERE namespace_id = ?')
      .get(namespaceId) as { last_cursor: string } | undefined;
    return row?.last_cursor ?? 'seq:0';
  }

  setProjectionCursor(namespaceId: NamespaceId, cursor: string, updatedAt: string): void {
    this.runImmediate((db) => {
      db.prepare(
        `INSERT INTO cognitive_projection_cursors (namespace_id, last_cursor, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(namespace_id) DO UPDATE SET last_cursor = excluded.last_cursor, updated_at = excluded.updated_at`
      ).run(namespaceId, cursor, updatedAt);
    });
  }

  /** Merges memory_auto_projections with authoritative memory_user_overrides (hides tombstones, overlays user edits). */
  queryResolvedMemories(namespaceId: NamespaceId, learnerOpaqueId: ActorOpaqueId): readonly ResolvedMemoryItem[] {
    const autos = this.db
      .prepare('SELECT memory_id, content FROM memory_auto_projections WHERE namespace_id = ? AND learner_opaque_id = ? ORDER BY memory_id ASC')
      .all(namespaceId, learnerOpaqueId) as { memory_id: string; content: string }[];
    const overrides = new Map<string, { kind: 'user_edit' | 'user_delete_tombstone'; edited_content: string | null }>();
    const ovRows = this.db
      .prepare('SELECT memory_id, kind, edited_content FROM memory_user_overrides WHERE namespace_id = ? AND learner_opaque_id = ?')
      .all(namespaceId, learnerOpaqueId) as {
      memory_id: string;
      kind: 'user_edit' | 'user_delete_tombstone';
      edited_content: string | null;
    }[];
    for (const o of ovRows) overrides.set(o.memory_id, o);

    const out: ResolvedMemoryItem[] = [];
    for (const a of autos) {
      const ov = overrides.get(a.memory_id);
      if (ov?.kind === 'user_delete_tombstone') continue;
      if (ov?.kind === 'user_edit' && ov.edited_content !== null) {
        out.push({ memoryId: a.memory_id as VersionedDigest, content: ov.edited_content, userEdited: true });
      } else {
        out.push({ memoryId: a.memory_id as VersionedDigest, content: a.content, userEdited: false });
      }
    }
    return out;
  }

  pinAssetForRun(input: {
    readonly namespaceId?: NamespaceId;
    readonly artifactId: string;
    readonly revision: number;
    readonly runId: RunId;
    readonly contentHash: VersionedDigest;
  }): void {
    const ns = input.namespaceId ?? ('default' as NamespaceId);
    this.runImmediate((db) => {
      db.prepare(
        `INSERT OR IGNORE INTO asset_pin_ledger (namespace_id, artifact_id, revision, pinned_by_run_id, content_hash)
         VALUES (?, ?, ?, ?, ?)`
      ).run(ns, input.artifactId, input.revision, input.runId, input.contentHash);
    });
  }

  releasePinsForRun(runId: RunId, namespaceId?: NamespaceId): { readonly unpinnedAssets: readonly { readonly artifactId: string; readonly revision: number }[] } {
    return this.runImmediate((db) => {
      const affected = (
        namespaceId
          ? db.prepare('SELECT DISTINCT namespace_id, artifact_id, revision FROM asset_pin_ledger WHERE namespace_id = ? AND pinned_by_run_id = ?').all(namespaceId, runId)
          : db.prepare('SELECT DISTINCT namespace_id, artifact_id, revision FROM asset_pin_ledger WHERE pinned_by_run_id = ?').all(runId)
      ) as { namespace_id: string; artifact_id: string; revision: number }[];
      if (namespaceId) {
        db.prepare('DELETE FROM asset_pin_ledger WHERE namespace_id = ? AND pinned_by_run_id = ?').run(namespaceId, runId);
      } else {
        db.prepare('DELETE FROM asset_pin_ledger WHERE pinned_by_run_id = ?').run(runId);
      }

      const unpinnedAssets: { artifactId: string; revision: number }[] = [];
      for (const a of affected) {
        const remaining = db
          .prepare('SELECT COUNT(*) AS c FROM asset_pin_ledger WHERE namespace_id = ? AND artifact_id = ? AND revision = ?')
          .get(a.namespace_id, a.artifact_id, a.revision) as { c: number };
        if (remaining.c === 0) {
          unpinnedAssets.push({ artifactId: a.artifact_id, revision: a.revision });
        }
      }
      return { unpinnedAssets };
    });
  }

  getAssetPinCount(artifactId: string, revision: number, namespaceId?: NamespaceId): { readonly count: number; readonly contentHash?: string } {
    const row = (
      namespaceId
        ? this.db
            .prepare('SELECT COUNT(*) AS c, MAX(content_hash) AS h FROM asset_pin_ledger WHERE namespace_id = ? AND artifact_id = ? AND revision = ?')
            .get(namespaceId, artifactId, revision)
        : this.db
            .prepare('SELECT COUNT(*) AS c, MAX(content_hash) AS h FROM asset_pin_ledger WHERE artifact_id = ? AND revision = ?')
            .get(artifactId, revision)
    ) as { c: number; h: string | null };
    return row.h ? { count: row.c, contentHash: row.h } : { count: row.c };
  }

  recordExperimentAssignment(input: {
    readonly experimentId: string;
    readonly assignmentUnitId: string;
    readonly namespaceId: NamespaceId;
    readonly learnerOpaqueId: ActorOpaqueId;
    readonly variantGroup: 'control' | 'canary';
    readonly policyVersion: string;
    readonly originErasureSeq: number;
    readonly assignedAtMs: number;
  }): void {
    this.runImmediate((db) => {
      db.prepare(
        `INSERT OR IGNORE INTO experiment_assignments
          (experiment_id, assignment_unit_id, namespace_id, learner_opaque_id, variant_group, policy_version, origin_erasure_seq, assigned_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        input.experimentId,
        input.assignmentUnitId,
        input.namespaceId,
        input.learnerOpaqueId,
        input.variantGroup,
        input.policyVersion,
        input.originErasureSeq,
        input.assignedAtMs
      );
    });
  }

  recordSkillTrace(input: {
    readonly traceId: string;
    readonly experimentId?: string;
    readonly assignmentUnitId?: string;
    readonly namespaceId: NamespaceId;
    readonly learnerOpaqueId: ActorOpaqueId;
    readonly originErasureSeq: number;
    readonly outcomeScore: number;
    readonly recordedAt: string;
  }): void {
    this.runImmediate((db) => {
      db.prepare(
        `INSERT INTO skill_execution_traces
          (trace_id, experiment_id, assignment_unit_id, namespace_id, learner_opaque_id, origin_erasure_seq, outcome_score, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(namespace_id, trace_id) DO UPDATE SET
           experiment_id = excluded.experiment_id,
           assignment_unit_id = excluded.assignment_unit_id,
           learner_opaque_id = excluded.learner_opaque_id,
           origin_erasure_seq = excluded.origin_erasure_seq,
           outcome_score = excluded.outcome_score,
           recorded_at = excluded.recorded_at`
      ).run(
        input.traceId,
        input.experimentId ?? null,
        input.assignmentUnitId ?? null,
        input.namespaceId,
        input.learnerOpaqueId,
        input.originErasureSeq,
        input.outcomeScore,
        input.recordedAt
      );
    });
  }

  getIttDenominatorAndStats(experimentId: string, namespaceId?: NamespaceId): {
    readonly totalAssigned: number;
    readonly totalStartedTraces: number;
    readonly dropoutRate: number;
  } {
    const assigned = (
      namespaceId
        ? (this.db
            .prepare('SELECT COUNT(*) AS c FROM experiment_assignments WHERE experiment_id = ? AND namespace_id = ?')
            .get(experimentId, namespaceId) as { c: number })
        : (this.db
            .prepare('SELECT COUNT(*) AS c FROM experiment_assignments WHERE experiment_id = ?')
            .get(experimentId) as { c: number })
    ).c;
    const started = (
      namespaceId
        ? (this.db
            .prepare('SELECT COUNT(DISTINCT assignment_unit_id) AS c FROM skill_execution_traces WHERE experiment_id = ? AND namespace_id = ?')
            .get(experimentId, namespaceId) as { c: number })
        : (this.db
            .prepare('SELECT COUNT(DISTINCT assignment_unit_id) AS c FROM skill_execution_traces WHERE experiment_id = ?')
            .get(experimentId) as { c: number })
    ).c;
    const dropoutRate = assigned === 0 ? 1 : (assigned - started) / assigned;
    return { totalAssigned: assigned, totalStartedTraces: started, dropoutRate };
  }

  clearRebuildableProjections(): void {
    this.runImmediate((db) => {
      db.exec('DELETE FROM memory_auto_projections; DELETE FROM skill_execution_traces; DELETE FROM cognitive_projection_cursors;');
    });
  }

  private eraseRuns(db: Database.Database, namespaceId: NamespaceId, context: RunErasureContext): void {
    if (context.runIds.length === 0) return;
    const runIds = JSON.stringify(context.runIds);
    const attemptRefs = JSON.stringify([...context.runIds, ...(context.attemptRefs ?? [])]);
    const legacyIds = JSON.stringify(context.legacyMemoryIds ?? []);
    db.prepare('DELETE FROM asset_pin_ledger WHERE namespace_id = ? AND pinned_by_run_id IN (SELECT value FROM json_each(?))')
      .run(namespaceId, runIds);
    db.prepare(`DELETE FROM chat_session_transcripts WHERE namespace_id = @namespaceId AND json_valid(content_json)
      AND (json_extract(content_json, '$.runId') IN (SELECT value FROM json_each(@runIds))
        OR json_extract(content_json, '$.attemptId') IN (SELECT value FROM json_each(@attemptRefs))
        OR json_extract(content_json, '$.task.attemptId') IN (SELECT value FROM json_each(@attemptRefs))
        OR json_extract(content_json, '$.snapshot.attemptId') IN (SELECT value FROM json_each(@attemptRefs)))`)
      .run({ namespaceId, runIds, attemptRefs });
    db.prepare(`DELETE FROM exploration_trails AS trail WHERE namespace_id = ? AND EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(trail.trail_json) THEN trail.trail_json ELSE '{}' END, '$.entries') AS entry
      WHERE json_extract(entry.value, '$.runId') IN (SELECT value FROM json_each(?)))`).run(namespaceId, runIds);
    db.prepare(`DELETE FROM memory_user_overrides AS override WHERE namespace_id = ?
      AND (memory_id IN (SELECT value FROM json_each(?)) OR EXISTS (
        SELECT 1 FROM memory_auto_projections AS projection WHERE projection.namespace_id = override.namespace_id
          AND projection.learner_opaque_id = override.learner_opaque_id AND projection.memory_id = override.memory_id
          AND projection.source_run_id IN (SELECT value FROM json_each(?))))`).run(namespaceId, legacyIds, runIds);
    db.prepare(`DELETE FROM memory_auto_projections WHERE namespace_id = ?
      AND (source_run_id IN (SELECT value FROM json_each(?)) OR memory_id IN (SELECT value FROM json_each(?)))`)
      .run(namespaceId, runIds, legacyIds);
  }

  forceApplyErasure(record: ErasureLedgerRecord, context?: RunErasureContext): void {
    this.runImmediate((db) => {
      if (record.scope.scope === 'run') {
        this.eraseRuns(db, record.namespaceId, context ?? { runIds: [record.scope.runId] });
      } else {
        const ns = record.namespaceId;
        const opq = record.scope.learnerOpaqueId;
        const seq = record.scope.erasedThroughSeq;
        const projectedRuns = db.prepare(`SELECT DISTINCT source_run_id FROM memory_auto_projections
          WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ? AND source_run_id IS NOT NULL`)
          .pluck().all(ns, opq, seq) as RunId[];
        this.eraseRuns(db, ns, { ...context, runIds: [...new Set([...(context?.runIds ?? []), ...projectedRuns])] });
        db.prepare('DELETE FROM memory_user_overrides WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?').run(ns, opq, seq);
        db.prepare('DELETE FROM chat_session_transcripts WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?').run(ns, opq, seq);
        db.prepare('DELETE FROM exploration_trails WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?').run(ns, opq, seq);
        db.prepare('DELETE FROM study_schedule_records WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?').run(ns, opq, seq);
        db.prepare('DELETE FROM experiment_assignments WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?').run(ns, opq, seq);
        db.prepare('DELETE FROM memory_auto_projections WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?').run(ns, opq, seq);
        db.prepare('DELETE FROM skill_execution_traces WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?').run(ns, opq, seq);
      }
    });
  }

  backupToFile(targetPath: string): void {
    if (fs.existsSync(targetPath)) fs.rmSync(targetPath, { force: true });
    this.db.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
  }

  asAuthoritativeRecoveryParticipant(
    backupResolver: (backupId: string) => string,
    resolveErasureContext?: (record: ErasureLedgerRecord) => RunErasureContext,
  ): AuthoritativeStoreParticipant {
    return {
      storeId: 'cognitive.db:authoritative',
      restoreFromBackup: (backupId: string) => {
        this.preRestoreBackupPath = null;
        const src = backupResolver(backupId);
        if (this.db.memory || this.dbPath === ':memory:') throw new Error('Cannot file-restore in-memory cognitive.db');
        const rollback = `${this.dbPath}.pre-restore.bak`;
        this.backupToFile(rollback);
        this.preRestoreBackupPath = rollback;
        let activeClosed = false;
        try {
          this.db = Database.atomicReplaceDbFile({
            targetDbPath: this.dbPath,
            sourceFilePath: src,
            activeDb: this.db,
            closeActive: () => {
              if (this.db.open) this.db.close();
              activeClosed = true;
            },
            profile: 'normal',
          });
          this.ensureSchema();
        } catch (err) {
          if (!activeClosed) {
            fs.rmSync(rollback, { force: true });
            this.preRestoreBackupPath = null;
          }
          throw err;
        }
      },
      rollbackRestore: () => {
        if (!this.preRestoreBackupPath) return;
        const rollbackPath = this.preRestoreBackupPath;
        if (!fs.existsSync(rollbackPath)) throw new Error('Cognitive rollback snapshot is missing.');
        this.db = Database.atomicReplaceDbFile({
          targetDbPath: this.dbPath,
          sourceFilePath: rollbackPath,
          activeDb: this.db,
          profile: 'normal',
        });
        this.ensureSchema();
        fs.rmSync(rollbackPath, { force: true });
        this.preRestoreBackupPath = null;
      },
      forceApplyErasure: (record: ErasureLedgerRecord) => {
        this.forceApplyErasure(record, resolveErasureContext?.(record));
      },
    };
  }

  asProjectionRecoveryParticipant(
    replayOutboxFn: (cursor: string) => Promise<readonly OutboxEnvelopeV2[]> | readonly OutboxEnvelopeV2[]
  ): RebuildableProjectionParticipant {
    return {
      projectionId: 'cognitive.db:projections',
      clearAndRebuild: async ({ frozenSnapshotCursor }) => {
        this.clearRebuildableProjections();
        const entries = await replayOutboxFn(frozenSnapshotCursor);
        const { appliedThroughCursor } = this.ingestOutboxV2Batch(entries);
        const maxCursorByNs = new Map<NamespaceId, string>();
        for (const e of entries) {
          maxCursorByNs.set(e.namespaceId, e.cursor);
        }
        const nowIso = new Date().toISOString();
        for (const [ns, cur] of maxCursorByNs.entries()) {
          this.setProjectionCursor(ns, cur, nowIso);
        }
        return { reconciled: true, appliedThroughCursor: appliedThroughCursor || frozenSnapshotCursor };
      },
    };
  }

  close(): void {
    if (this.db.open) this.db.close();
    if (this.preRestoreBackupPath && fs.existsSync(this.preRestoreBackupPath)) {
      fs.rmSync(this.preRestoreBackupPath, { force: true });
    }
    this.preRestoreBackupPath = null;
  }
}
