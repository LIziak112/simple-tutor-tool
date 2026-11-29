-- Independent Never-Rollback Cross-Kernel Authority Schema (authority.db)
-- Single-writer SQLite WAL, all mutations run inside BEGIN IMMEDIATE.
-- NEVER rolled back when restoring older product backups.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS restore_incarnations (
  incarnation INTEGER PRIMARY KEY AUTOINCREMENT,
  backup_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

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
