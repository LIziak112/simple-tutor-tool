import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import {
  learningContextSchema,
  MEMO_ANCHOR_NONE,
  memoAnchorSchema,
  memoDeviceSchema,
  memoSchema,
  memoSourceSchema,
  normalizeMemoTags,
  type MemoAnchor,
  type MemoDevice,
} from '@tutor/contract';
import { z } from 'zod';

const hostMemoMetadataEnvelopeSchema = z
  .object({
    clientId: z.unknown().optional(),
    seq: z.unknown().optional(),
    parentMemoSeq: z.unknown().optional(),
    context: z.unknown().optional(),
    deviceId: z.unknown().optional(),
    anchor: z.unknown().optional(),
    sourceUnavailable: z.unknown().optional(),
    tags: z.unknown().optional(),
    device: z.unknown().optional(),
    source: z.unknown().optional(),
    recordedAt: z.unknown().optional(),
  })
  .passthrough();

const hostMemoMigrationRowSchema = z
  .object({
    memo_id: z.string().min(1),
    namespace_id: z.string().min(1),
    owner_principal_id: z.string().min(1),
    tags_json: z.string(),
    created_at: z.string().min(1),
    memo_seq: z.number().int().positive().nullable(),
    origin_erasure_seq: z.number().int().nonnegative(),
    recorded_at_utc: z.string().nullable(),
  })
  .strict();
type HostMemoMigrationRow = z.infer<typeof hostMemoMigrationRowSchema>;

const hostMemoClientKeyStateSchema = z.enum(['pending', 'active', 'deleted', 'erased']);
const hostMemoClientKeyRowSchema = z
  .object({
    client_id_hash: z.string().regex(/^[0-9a-f]{64}$/),
    owner_key_hash: z.string().regex(/^[0-9a-f]{64}$/),
    memo_id: z.string().nullable(),
    memo_seq: z.number().int().positive(),
    origin_erasure_seq: z.number().int().nonnegative(),
    state: hostMemoClientKeyStateSchema,
  })
  .strict();
type HostMemoClientKey = z.infer<typeof hostMemoClientKeyRowSchema>;

type HostMemoClientReservation =
  | { readonly kind: 'existing'; readonly key: HostMemoClientKey }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'reserved'; readonly memoSeq: number };

const hostMemoSeqRowSchema = z.object({ last_seq: z.number().int().positive() }).strict();
const hostMemoOwnerSequenceRowSchema = z
  .object({
    owner_key_hash: z.string().regex(/^[0-9a-f]{64}$/),
    last_seq: z.number().int().nonnegative(),
  })
  .strict();
const hostMemoTargetRowSchema = z.object({ memo_id: z.string().min(1) }).strict();
const tableInfoRowSchema = z.object({ name: z.string().min(1) }).passthrough();
const tableSqlRowSchema = z.object({ sql: z.string() }).optional();

export interface HostMemoMetadata {
  readonly clientId: string | null;
  readonly seq: number | null;
  readonly parentMemoSeq: number | null;
  readonly context: z.infer<typeof learningContextSchema> | null;
  readonly deviceId: string | null;
  readonly anchor: MemoAnchor;
  readonly sourceUnavailable: true | undefined;
  readonly tags: readonly string[];
  readonly device: MemoDevice;
  readonly source: z.infer<typeof memoSourceSchema>;
  readonly recordedAt: string;
}

export interface AuthorityDatabaseProvider {
  readonly dbPath: string;
  getDb(): Database.Database;
  onDatabaseReopened?: (listener: (db: Database.Database) => void) => () => void;
}

type HostMemoErasureReport = {
  readonly removedMemoCount: number;
  readonly removedMemoShareCount: number;
};

const HOST_MEMO_CLIENT_KEY_COLUMNS_SQL = `
  client_id_hash TEXT PRIMARY KEY,
  owner_key_hash TEXT NOT NULL,
  memo_id TEXT,
  memo_seq INTEGER NOT NULL CHECK (memo_seq > 0),
  origin_erasure_seq INTEGER NOT NULL CHECK (origin_erasure_seq >= 0),
  state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'deleted', 'erased'))
`;

const HOST_MEMO_CLIENT_KEY_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_host_memo_client_owner
  ON host_memo_client_keys(owner_key_hash, origin_erasure_seq, state);
CREATE UNIQUE INDEX IF NOT EXISTS idx_host_memo_client_active_memo
  ON host_memo_client_keys(memo_id) WHERE memo_id IS NOT NULL;
`;

const HOST_MEMO_STATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS host_memo_client_keys (${HOST_MEMO_CLIENT_KEY_COLUMNS_SQL});
${HOST_MEMO_CLIENT_KEY_INDEXES_SQL}
CREATE TABLE IF NOT EXISTS host_memo_owner_sequences (
  owner_key_hash TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL CHECK (last_seq >= 0)
);
`;

function ensureHostMemoStateSchema(db: Database.Database): void {
  db.exec(HOST_MEMO_STATE_SCHEMA_SQL);
  const existing = tableSqlRowSchema.parse(
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'host_memo_client_keys'").get(),
  );
  if (existing && !existing.sql.includes("'pending'")) {
    Database.runForeignKeySafeTableRebuild(db, (tx) => {
      tx.exec(`
        CREATE TABLE host_memo_client_keys_v2 (${HOST_MEMO_CLIENT_KEY_COLUMNS_SQL});
        INSERT INTO host_memo_client_keys_v2 (client_id_hash, owner_key_hash, memo_id, memo_seq, origin_erasure_seq, state)
          SELECT client_id_hash, owner_key_hash, memo_id, memo_seq, origin_erasure_seq, state
          FROM host_memo_client_keys;
        DROP TABLE host_memo_client_keys;
        ALTER TABLE host_memo_client_keys_v2 RENAME TO host_memo_client_keys;
        ${HOST_MEMO_CLIENT_KEY_INDEXES_SQL}
      `);
    });
  }
}

function sha256(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function hostMemoOwnerKeyHash(namespaceId: string, principalId: string): string {
  return sha256(`${namespaceId}\0${principalId}`);
}

function hostMemoClientIdHash(clientId: string): string {
  return sha256(clientId);
}

export function nextHostMemoOriginErasureSeq(latestErasureSeq: number): number {
  if (!Number.isInteger(latestErasureSeq) || latestErasureSeq < 0) {
    throw new Error('Memo erasure watermark is invalid.');
  }
  return latestErasureSeq + 1;
}

function memoStateRank(state: HostMemoClientKey['state']): number {
  switch (state) {
    case 'pending':
      return 0;
    case 'active':
      return 1;
    case 'deleted':
      return 2;
    case 'erased':
      return 3;
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

/**
 * Content-free memo idempotency and sequence authority. Its tables live in the
 * monotonic live authority database, sharing the single in-process `authority_full`
 * handle with `SqliteAuthorityStore` so reopen/close events remain 100% synchronized.
 */
export class HostMemoDurabilityStore {
  public readonly dbPath: string;
  private ownedDb: Database.Database | null;
  private readonly resolveDb: () => Database.Database;
  private unsubscribeReopen: (() => void) | undefined;

  constructor(source: string | AuthorityDatabaseProvider) {
    if (typeof source === 'string') {
      this.dbPath = source;
      const opened = Database.openManagedDatabase(source, 'authority_full');
      this.ownedDb = opened;
      this.resolveDb = () => {
        if (!this.ownedDb || !this.ownedDb.open) throw new Error('AUTHORITY_UNAVAILABLE');
        return this.ownedDb;
      };
      try {
        ensureHostMemoStateSchema(opened);
      } catch (err) {
        opened.close();
        this.ownedDb = null;
        throw err;
      }
      return;
    }

    this.dbPath = source.dbPath;
    this.ownedDb = null;
    this.resolveDb = () => source.getDb();
    ensureHostMemoStateSchema(this.resolveDb());
    this.unsubscribeReopen = source.onDatabaseReopened?.((reopenedDb) => {
      ensureHostMemoStateSchema(reopenedDb);
    });
  }

  getDb(): Database.Database {
    return this.resolveDb();
  }

  close(): void {
    this.unsubscribeReopen?.();
    this.unsubscribeReopen = undefined;
    if (this.ownedDb && this.ownedDb.open) this.ownedDb.close();
    this.ownedDb = null;
  }

  readClientKey(clientId: string): HostMemoClientKey | null {
    return readHostMemoClientKey(this.resolveDb(), clientId);
  }

  reserveClientKey(input: {
    readonly clientId: string;
    readonly ownerKeyHash: string;
    readonly memoId: string;
    readonly originErasureSeq: number;
    readonly hasCommittedMemo?: (memoId: string) => boolean;
  }): HostMemoClientReservation {
    const db = this.resolveDb();
    return db.transaction((): HostMemoClientReservation => {
      const existing = readHostMemoClientKey(db, input.clientId);
      if (existing !== null) {
        if (existing.owner_key_hash !== input.ownerKeyHash) return { kind: 'conflict' };
        if (existing.state === 'deleted' || existing.state === 'erased') return { kind: 'stale' };
        if (existing.state === 'pending') {
          if (existing.memo_id !== null && input.hasCommittedMemo?.(existing.memo_id)) {
            db.prepare("UPDATE host_memo_client_keys SET state = 'active' WHERE client_id_hash = ?")
              .run(existing.client_id_hash);
            return { kind: 'existing', key: { ...existing, state: 'active' } };
          }
          db.prepare(
            `UPDATE host_memo_client_keys
             SET memo_id = ?, origin_erasure_seq = ?, state = 'pending'
             WHERE client_id_hash = ?`,
          ).run(input.memoId, input.originErasureSeq, existing.client_id_hash);
          return { kind: 'reserved', memoSeq: existing.memo_seq };
        }
        if (existing.memo_id === null) return { kind: 'stale' };
        return { kind: 'existing', key: existing };
      }
      const memoSeq = allocateHostMemoSequence(db, input.ownerKeyHash);
      recordHostMemoClientKey(db, {
        clientId: input.clientId,
        ownerKeyHash: input.ownerKeyHash,
        memoId: input.memoId,
        memoSeq,
        originErasureSeq: input.originErasureSeq,
        state: 'pending',
      });
      return { kind: 'reserved', memoSeq };
    }).immediate();
  }

  confirmClientKey(clientId: string, memoId: string): void {
    const db = this.resolveDb();
    db.prepare(
      `UPDATE host_memo_client_keys
       SET state = 'active'
       WHERE client_id_hash = ? AND memo_id = ? AND state = 'pending'`,
    ).run(hostMemoClientIdHash(clientId), memoId);
  }

  releasePendingClientKey(clientId: string, memoId: string): void {
    const db = this.resolveDb();
    db.prepare(
      `DELETE FROM host_memo_client_keys
       WHERE client_id_hash = ? AND memo_id = ? AND state = 'pending'`,
    ).run(hostMemoClientIdHash(clientId), memoId);
  }

  allocateOwnerSequence(ownerKeyHash: string): number {
    const db = this.resolveDb();
    return db.transaction(() => allocateHostMemoSequence(db, ownerKeyHash)).immediate();
  }

  tombstoneDeletedMemo(memoId: string): void {
    const db = this.resolveDb();
    db.transaction(() => tombstoneDeletedHostMemo(db, memoId)).immediate();
  }

  eraseOwnerThrough(ownerKeyHash: string, erasedThroughSeq: number): void {
    const db = this.resolveDb();
    db.transaction(() => {
      db.prepare(
        `UPDATE host_memo_client_keys
         SET memo_id = NULL, state = 'erased'
         WHERE owner_key_hash = ? AND origin_erasure_seq <= ?`,
      ).run(ownerKeyHash, erasedThroughSeq);
    }).immediate();
  }

  /**
   * Imports live state only during startup/legacy backfill. Recovery passes false so a
   * rollbackable snapshot can never strengthen or overwrite this monotonic authority state.
   */
  reconcileBusinessDb(businessDb: Database.Database, importLiveState: boolean): void {
    const db = this.resolveDb();
    ensureHostMemoSchema(businessDb);
    const businessKeys = z.array(hostMemoClientKeyRowSchema).parse(
      businessDb
        .prepare(
          `SELECT client_id_hash, owner_key_hash, memo_id, memo_seq, origin_erasure_seq, state
           FROM host_memo_client_keys`,
        )
        .all(),
    );
    const businessOwners = z.array(hostMemoOwnerSequenceRowSchema).parse(
      businessDb.prepare('SELECT owner_key_hash, last_seq FROM host_memo_owner_sequences').all(),
    );
    const hasMemoInBusiness = businessDb.prepare('SELECT 1 FROM host_memos WHERE memo_id = ?');

    if (importLiveState) {
      db.transaction(() => {
        const readKey = db.prepare(
          `SELECT client_id_hash, owner_key_hash, memo_id, memo_seq, origin_erasure_seq, state
           FROM host_memo_client_keys WHERE client_id_hash = ?`,
        );
        const insertKey = db.prepare(
          `INSERT INTO host_memo_client_keys
           (client_id_hash, owner_key_hash, memo_id, memo_seq, origin_erasure_seq, state)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        const updateKey = db.prepare(
          `UPDATE host_memo_client_keys SET memo_id = ?, memo_seq = ?, state = ? WHERE client_id_hash = ?`,
        );
        const upsertOwner = db.prepare(
          `INSERT INTO host_memo_owner_sequences (owner_key_hash, last_seq)
           VALUES (?, ?)
           ON CONFLICT(owner_key_hash) DO UPDATE
           SET last_seq = MAX(host_memo_owner_sequences.last_seq, excluded.last_seq)`,
        );
        for (const owner of businessOwners) {
          upsertOwner.run(owner.owner_key_hash, owner.last_seq);
        }
        for (const key of businessKeys) {
          const existing = hostMemoClientKeyRowSchema.optional().parse(readKey.get(key.client_id_hash));
          if (existing === undefined) {
            if (key.state === 'pending' && (key.memo_id === null || !hasMemoInBusiness.get(key.memo_id))) {
              continue;
            }
            const resolvedState = key.state === 'pending' ? 'active' : key.state;
            insertKey.run(
              key.client_id_hash,
              key.owner_key_hash,
              resolvedState === 'active' ? key.memo_id : null,
              key.memo_seq,
              key.origin_erasure_seq,
              resolvedState,
            );
            continue;
          }
          if (existing.owner_key_hash !== key.owner_key_hash) continue;
          const state = memoStateRank(existing.state) >= memoStateRank(key.state) ? existing.state : key.state;
          updateKey.run(
            state === 'active' || state === 'pending' ? existing.memo_id ?? key.memo_id : null,
            Math.max(existing.memo_seq, key.memo_seq),
            state,
            key.client_id_hash,
          );
        }

        const pendingDurable = z.array(hostMemoClientKeyRowSchema).parse(
          db
            .prepare(
              `SELECT client_id_hash, owner_key_hash, memo_id, memo_seq, origin_erasure_seq, state
               FROM host_memo_client_keys WHERE state = 'pending'`,
            )
            .all(),
        );
        const promotePending = db.prepare("UPDATE host_memo_client_keys SET state = 'active' WHERE client_id_hash = ?");
        const deletePending = db.prepare("DELETE FROM host_memo_client_keys WHERE client_id_hash = ? AND state = 'pending'");
        for (const key of pendingDurable) {
          if (key.memo_id !== null && hasMemoInBusiness.get(key.memo_id)) {
            promotePending.run(key.client_id_hash);
          } else {
            deletePending.run(key.client_id_hash);
          }
        }
      }).immediate();
    }

    const durableKeys = z.array(hostMemoClientKeyRowSchema).parse(
      db
        .prepare(
          `SELECT client_id_hash, owner_key_hash, memo_id, memo_seq, origin_erasure_seq, state
           FROM host_memo_client_keys`,
        )
        .all(),
    );
    const durableOwners = z.array(hostMemoOwnerSequenceRowSchema).parse(
      db.prepare('SELECT owner_key_hash, last_seq FROM host_memo_owner_sequences').all(),
    );
    const businessKeyByHash = new Map(businessKeys.map((key) => [key.client_id_hash, key]));
    const shareTable = tableInfoRowSchema.optional().parse(
      businessDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_memo_shares'").get(),
    );

    businessDb.transaction(() => {
      const insertProjectionKey = businessDb.prepare(
        `INSERT OR IGNORE INTO host_memo_client_keys
         (client_id_hash, owner_key_hash, memo_id, memo_seq, origin_erasure_seq, state)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const updateProjectionKey = businessDb.prepare(
        `UPDATE host_memo_client_keys
         SET memo_id = ?, memo_seq = ?, origin_erasure_seq = ?, state = ?
         WHERE client_id_hash = ? AND owner_key_hash = ?`,
      );
      const deleteProjectionPending = businessDb.prepare(
        `DELETE FROM host_memo_client_keys WHERE client_id_hash = ? AND owner_key_hash = ?`,
      );
      const deleteMemo = businessDb.prepare('DELETE FROM host_memos WHERE memo_id = ?');
      const deleteShares = shareTable === undefined ? null : businessDb.prepare('DELETE FROM host_memo_shares WHERE memo_id = ?');
      const updateMemoSequence = businessDb.prepare(
        'UPDATE host_memos SET memo_seq = ? WHERE memo_id = ? AND (memo_seq IS NULL OR memo_seq <> ?)',
      );
      const upsertOwner = businessDb.prepare(
        `INSERT INTO host_memo_owner_sequences (owner_key_hash, last_seq)
         VALUES (?, ?)
         ON CONFLICT(owner_key_hash) DO UPDATE
         SET last_seq = MAX(host_memo_owner_sequences.last_seq, excluded.last_seq)`,
      );

      for (const key of durableKeys) {
        const projected = businessKeyByHash.get(key.client_id_hash);
        if (projected !== undefined && projected.owner_key_hash !== key.owner_key_hash) continue;

        if (key.state === 'pending') {
          if (key.memo_id !== null && hasMemoInBusiness.get(key.memo_id)) {
            if (projected === undefined) {
              insertProjectionKey.run(key.client_id_hash, key.owner_key_hash, key.memo_id, key.memo_seq, key.origin_erasure_seq, 'active');
            } else {
              updateProjectionKey.run(key.memo_id, key.memo_seq, key.origin_erasure_seq, 'active', key.client_id_hash, key.owner_key_hash);
            }
            updateMemoSequence.run(key.memo_seq, key.memo_id, key.memo_seq);
          } else if (projected !== undefined) {
            deleteProjectionPending.run(key.client_id_hash, key.owner_key_hash);
          }
          continue;
        }

        if (projected === undefined) {
          insertProjectionKey.run(
            key.client_id_hash,
            key.owner_key_hash,
            key.state === 'active' ? key.memo_id : null,
            key.memo_seq,
            key.origin_erasure_seq,
            key.state,
          );
        }

        if (key.state !== 'active') {
          const targetMemoId = projected?.memo_id ?? null;
          if (targetMemoId !== null) {
            deleteShares?.run(targetMemoId);
            deleteMemo.run(targetMemoId);
          }
          updateProjectionKey.run(null, key.memo_seq, key.origin_erasure_seq, key.state, key.client_id_hash, key.owner_key_hash);
          continue;
        }

        if (projected?.memo_id != null && key.memo_id !== null && projected.memo_id !== key.memo_id) {
          deleteShares?.run(projected.memo_id);
          deleteMemo.run(projected.memo_id);
        }
        updateProjectionKey.run(key.memo_id, key.memo_seq, key.origin_erasure_seq, key.state, key.client_id_hash, key.owner_key_hash);
        if (key.memo_id !== null) {
          updateMemoSequence.run(key.memo_seq, key.memo_id, key.memo_seq);
        }
      }
      for (const owner of durableOwners) {
        upsertOwner.run(owner.owner_key_hash, owner.last_seq);
      }
    }).immediate();
  }
}

export function canonicalMemoIso(value: string | null | undefined, fallback: string): string {
  const primaryMs = value === null || value === undefined ? Number.NaN : Date.parse(value);
  if (Number.isFinite(primaryMs)) return new Date(primaryMs).toISOString();
  const fallbackMs = Date.parse(fallback);
  if (Number.isFinite(fallbackMs)) return new Date(fallbackMs).toISOString();
  throw new Error('Stored memo timestamp is invalid.');
}

export function readHostMemoMetadata(raw: string, createdAt: string): HostMemoMetadata {
  let decoded: unknown = null;
  try {
    decoded = JSON.parse(raw);
  } catch {
    decoded = null;
  }
  const legacyTags = z.array(z.string()).safeParse(decoded);
  const envelope = hostMemoMetadataEnvelopeSchema.safeParse(decoded);
  const value = envelope.success ? envelope.data : {};
  const tags = z.array(z.string()).safeParse(legacyTags.success ? legacyTags.data : value.tags);
  const clientId = z.uuid().safeParse(value.clientId);
  const seq = z.number().int().positive().safeParse(value.seq);
  const parentMemoSeq = z.number().int().positive().nullable().safeParse(value.parentMemoSeq);
  const context = learningContextSchema.nullable().safeParse(value.context);
  const deviceId = z.uuid().nullable().safeParse(value.deviceId);
  const anchor = memoAnchorSchema.safeParse(value.anchor);
  const device = memoDeviceSchema.safeParse(value.device);
  const source = memoSourceSchema.safeParse(value.source);
  const recordedAt = z.string().min(1).safeParse(value.recordedAt);
  return {
    clientId: clientId.success ? clientId.data : null,
    seq: seq.success ? seq.data : null,
    parentMemoSeq: parentMemoSeq.success ? parentMemoSeq.data : null,
    context: context.success ? context.data : null,
    deviceId: deviceId.success ? deviceId.data : null,
    anchor: anchor.success ? anchor.data : MEMO_ANCHOR_NONE,
    sourceUnavailable: memoSchema.shape.sourceUnavailable.safeParse(value.sourceUnavailable).data,
    tags: normalizeMemoTags(tags.success ? tags.data : []),
    device: device.success ? device.data : 'desktop',
    source: source.success ? source.data : 'self',
    recordedAt: canonicalMemoIso(recordedAt.success ? recordedAt.data : null, createdAt),
  };
}

function addHostMemoColumns(db: Database.Database): void {
  const columns = new Set(
    z.array(tableInfoRowSchema).parse(db.prepare('PRAGMA table_info(host_memos)').all()).map((row) => row.name),
  );
  if (columns.size === 0) {
    throw new Error('host_memos must exist before memo state schema initialization.');
  }
  if (!columns.has('memo_seq')) db.exec('ALTER TABLE host_memos ADD COLUMN memo_seq INTEGER');
  if (!columns.has('origin_erasure_seq')) {
    db.exec('ALTER TABLE host_memos ADD COLUMN origin_erasure_seq INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.has('recorded_at_utc')) db.exec('ALTER TABLE host_memos ADD COLUMN recorded_at_utc TEXT');
}

function nextUnusedSequence(reserved: ReadonlySet<number>, used: ReadonlySet<number>, start: number): number {
  let candidate = start;
  while (reserved.has(candidate) || used.has(candidate)) candidate += 1;
  return candidate;
}

function backfillHostMemoRows(db: Database.Database): void {
  const rows = z.array(hostMemoMigrationRowSchema).parse(
    db
      .prepare(
        `SELECT memo_id, namespace_id, owner_principal_id, tags_json, created_at,
                memo_seq, origin_erasure_seq, recorded_at_utc
         FROM host_memos
         ORDER BY namespace_id ASC, owner_principal_id ASC, created_at ASC, memo_id ASC`,
      )
      .all(),
  );
  const byOwner = new Map<string, HostMemoMigrationRow[]>();
  for (const row of rows) {
    const ownerHash = hostMemoOwnerKeyHash(row.namespace_id, row.owner_principal_id);
    const ownerRows = byOwner.get(ownerHash);
    if (ownerRows === undefined) byOwner.set(ownerHash, [row]);
    else ownerRows.push(row);
  }

  const updateMemo = db.prepare('UPDATE host_memos SET memo_seq = ?, recorded_at_utc = ? WHERE memo_id = ?');
  const insertClientKey = db.prepare(
    `INSERT OR IGNORE INTO host_memo_client_keys
     (client_id_hash, owner_key_hash, memo_id, memo_seq, origin_erasure_seq, state)
     VALUES (?, ?, ?, ?, ?, 'active')`,
  );
  const upsertOwnerSequence = db.prepare(
    `INSERT INTO host_memo_owner_sequences (owner_key_hash, last_seq)
     VALUES (?, ?)
     ON CONFLICT(owner_key_hash) DO UPDATE
     SET last_seq = MAX(host_memo_owner_sequences.last_seq, excluded.last_seq)`,
  );

  for (const [ownerHash, ownerRows] of byOwner) {
    const parsedRows = ownerRows.map((row) => ({
      row,
      metadata: readHostMemoMetadata(row.tags_json, row.created_at),
    }));
    const reserved = new Set<number>();
    for (const entry of parsedRows) {
      const preferred = entry.row.memo_seq ?? entry.metadata.seq;
      if (preferred !== null) reserved.add(preferred);
    }
    const used = new Set<number>();
    let nextCandidate = 1;
    let lastSequence = 0;
    for (const entry of parsedRows) {
      const preferred = entry.row.memo_seq ?? entry.metadata.seq;
      const sequence =
        preferred !== null && !used.has(preferred)
          ? preferred
          : nextUnusedSequence(reserved, used, nextCandidate);
      used.add(sequence);
      nextCandidate = Math.max(nextCandidate, sequence + 1);
      lastSequence = Math.max(lastSequence, sequence);
      const recordedAt = canonicalMemoIso(entry.row.recorded_at_utc ?? entry.metadata.recordedAt, entry.row.created_at);
      if (entry.row.memo_seq !== sequence || entry.row.recorded_at_utc !== recordedAt) {
        updateMemo.run(sequence, recordedAt, entry.row.memo_id);
      }
      const legacyClientId = z.uuid().safeParse(entry.row.memo_id);
      const clientId = entry.metadata.clientId ?? (legacyClientId.success ? legacyClientId.data : `legacy-memo:${entry.row.memo_id}`);
      insertClientKey.run(hostMemoClientIdHash(clientId), ownerHash, entry.row.memo_id, sequence, entry.row.origin_erasure_seq);
    }
    upsertOwnerSequence.run(ownerHash, lastSequence);
  }
}

function hasIncompleteHostMemoRows(db: Database.Database): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM host_memos AS memo
         WHERE memo_seq IS NULL OR recorded_at_utc IS NULL
            OR NOT EXISTS (SELECT 1 FROM host_memo_client_keys AS client_key WHERE client_key.memo_id = memo.memo_id)
         LIMIT 1`,
      )
      .get() !== undefined
  );
}

export function backfillPendingHostMemoRows(db: Database.Database): void {
  if (!hasIncompleteHostMemoRows(db)) return;
  if (db.inTransaction) {
    backfillHostMemoRows(db);
  } else {
    db.transaction(() => backfillHostMemoRows(db)).immediate();
  }
}

export function ensureHostMemoSchema(db: Database.Database): void {
  addHostMemoColumns(db);
  ensureHostMemoStateSchema(db);
  backfillPendingHostMemoRows(db);
}

function readHostMemoClientKey(db: Database.Database, clientId: string): HostMemoClientKey | null {
  return (
    hostMemoClientKeyRowSchema.optional().parse(
      db
        .prepare(
          `SELECT client_id_hash, owner_key_hash, memo_id, memo_seq, origin_erasure_seq, state
           FROM host_memo_client_keys WHERE client_id_hash = ?`,
        )
        .get(hostMemoClientIdHash(clientId)),
    ) ?? null
  );
}

function allocateHostMemoSequence(db: Database.Database, ownerKeyHash: string): number {
  return hostMemoSeqRowSchema.parse(
    db
      .prepare(
        `INSERT INTO host_memo_owner_sequences (owner_key_hash, last_seq)
         VALUES (?, 1)
         ON CONFLICT(owner_key_hash) DO UPDATE
         SET last_seq = host_memo_owner_sequences.last_seq + 1
         RETURNING last_seq`,
      )
      .get(ownerKeyHash),
  ).last_seq;
}

export function recordHostMemoOwnerSequenceAtLeast(
  db: Database.Database,
  ownerKeyHash: string,
  memoSeq: number,
): void {
  db.prepare(
    `INSERT INTO host_memo_owner_sequences (owner_key_hash, last_seq)
     VALUES (?, ?)
     ON CONFLICT(owner_key_hash) DO UPDATE
     SET last_seq = MAX(host_memo_owner_sequences.last_seq, excluded.last_seq)`,
  ).run(ownerKeyHash, memoSeq);
}

function recordHostMemoClientKey(
  db: Database.Database,
  input: {
    readonly clientId: string;
    readonly ownerKeyHash: string;
    readonly memoId: string;
    readonly memoSeq: number;
    readonly originErasureSeq: number;
    readonly state: 'pending' | 'active';
  },
): void {
  db.prepare(
    `INSERT INTO host_memo_client_keys
     (client_id_hash, owner_key_hash, memo_id, memo_seq, origin_erasure_seq, state)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(client_id_hash) DO UPDATE SET
       memo_id = excluded.memo_id,
       memo_seq = excluded.memo_seq,
       origin_erasure_seq = excluded.origin_erasure_seq,
       state = excluded.state
     WHERE host_memo_client_keys.owner_key_hash = excluded.owner_key_hash
       AND host_memo_client_keys.state IN ('pending', 'active')`,
  ).run(
    hostMemoClientIdHash(input.clientId),
    input.ownerKeyHash,
    input.memoId,
    input.memoSeq,
    input.originErasureSeq,
    input.state,
  );
}

export function recordActiveHostMemoClientKey(
  db: Database.Database,
  input: {
    readonly clientId: string;
    readonly ownerKeyHash: string;
    readonly memoId: string;
    readonly memoSeq: number;
    readonly originErasureSeq: number;
  },
): void {
  recordHostMemoClientKey(db, { ...input, state: 'active' });
}

export function tombstoneDeletedHostMemo(db: Database.Database, memoId: string): void {
  db.prepare(
    `UPDATE host_memo_client_keys
     SET memo_id = NULL, state = 'deleted'
     WHERE memo_id = ? AND state IN ('active', 'pending')`,
  ).run(memoId);
}

export function eraseHostMemosForSubject(
  db: Database.Database,
  durability: HostMemoDurabilityStore,
  input: {
    readonly namespaceId: string;
    readonly principalId: string;
    readonly erasedThroughSeq: number;
    readonly importLiveState: boolean;
  },
): HostMemoErasureReport {
  durability.reconcileBusinessDb(db, input.importLiveState);
  const ownerHash = hostMemoOwnerKeyHash(input.namespaceId, input.principalId);
  durability.eraseOwnerThrough(ownerHash, input.erasedThroughSeq);
  return db.transaction(() => {
    const targets = z.array(hostMemoTargetRowSchema).parse(
      db
        .prepare(
          `SELECT memo_id FROM host_memos
           WHERE namespace_id = ? AND owner_principal_id = ? AND origin_erasure_seq <= ?`,
        )
        .all(input.namespaceId, input.principalId, input.erasedThroughSeq),
    );
    db.prepare(
      `UPDATE host_memo_client_keys
       SET memo_id = NULL, state = 'erased'
       WHERE owner_key_hash = ? AND origin_erasure_seq <= ?`,
    ).run(ownerHash, input.erasedThroughSeq);
    let removedMemoShareCount = 0;
    if (targets.length > 0) {
      const placeholders = targets.map(() => '?').join(', ');
      removedMemoShareCount = db
        .prepare(
          `DELETE FROM host_memo_shares
           WHERE namespace_id = ? AND owner_principal_id = ? AND memo_id IN (${placeholders})`,
        )
        .run(input.namespaceId, input.principalId, ...targets.map((target) => target.memo_id)).changes;
    }
    const removedMemoCount = db
      .prepare(
        `DELETE FROM host_memos
         WHERE namespace_id = ? AND owner_principal_id = ? AND origin_erasure_seq <= ?`,
      )
      .run(input.namespaceId, input.principalId, input.erasedThroughSeq).changes;
    return { removedMemoCount, removedMemoShareCount };
  }).immediate();
}

const knownTablesByDb = new WeakMap<Database.Database, Set<string>>();

export function registerInitializedSqliteTables(db: Database.Database, tables: readonly string[]): void {
  let set = knownTablesByDb.get(db);
  if (!set) {
    set = new Set<string>();
    knownTablesByDb.set(db, set);
  }
  for (const table of tables) {
    set.add(table);
  }
}

export function hasCachedSqliteTable(db: Database.Database, tableName: string): boolean {
  let set = knownTablesByDb.get(db);
  if (set?.has(tableName)) return true;
  const exists = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
  if (exists) {
    if (!set) {
      set = new Set<string>();
      knownTablesByDb.set(db, set);
    }
    set.add(tableName);
  }
  return exists;
}
