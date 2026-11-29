-- Learning Kernel v2.7 Layer 1 Physical Schema (SQLite 3.40+ · Single-Process WAL)
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS content_items (
  namespace_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  version TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  kind TEXT NOT NULL,
  visibility TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, item_id, version)
);

CREATE TABLE IF NOT EXISTS compiled_specs (
  namespace_id TEXT NOT NULL,
  spec_id TEXT NOT NULL,
  version TEXT NOT NULL,
  ephemeral INTEGER NOT NULL,
  integrity_digest TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  ref_count INTEGER NOT NULL DEFAULT 0,
  compiled_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, spec_id, version)
);
CREATE INDEX IF NOT EXISTS idx_compiled_specs_digest
  ON compiled_specs(namespace_id, integrity_digest);

-- Actor indirection table: enables O(1) compliance tombstone without scanning facts
CREATE TABLE IF NOT EXISTS principal_bindings (
  namespace_id TEXT NOT NULL,
  actor_opaque_id TEXT NOT NULL,
  principal_id TEXT,
  tombstoned_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, actor_opaque_id),
  UNIQUE (namespace_id, principal_id)
);

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  spec_id TEXT NOT NULL,
  spec_version TEXT NOT NULL,
  spec_integrity_digest TEXT NOT NULL,
  learner_id TEXT NOT NULL,
  learner_opaque_id TEXT NOT NULL,
  cohort_id TEXT,
  rollup_rule_version INTEGER NOT NULL,
  policy_revision INTEGER NOT NULL DEFAULT 1,
  deadline_revision INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'settled' | 'erasing'
  run_json TEXT NOT NULL,
  next_run_seq INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_ns_learner ON runs(namespace_id, learner_id);

CREATE TABLE IF NOT EXISTS attempts (
  attempt_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (run_id, node_id, sequence)
);

CREATE TABLE IF NOT EXISTS facts (
  fact_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  run_seq INTEGER NOT NULL,
  kind TEXT NOT NULL, -- 'delivery' | 'observation' | 'verdict'
  node_id TEXT,
  attempt_id TEXT,
  operation_id TEXT NOT NULL,
  execution_id TEXT,
  fact_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE (run_id, run_seq)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_facts_execution_id
  ON facts(execution_id) WHERE execution_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_facts_run_kind ON facts(run_id, kind);

-- Dual-domain idempotency ledgers (with TTL cleanup column)
CREATE TABLE IF NOT EXISTS start_run_idempotency (
  namespace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  run_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, actor_id, operation_id)
);

CREATE TABLE IF NOT EXISTS command_idempotency (
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (run_id, operation_id)
);

-- Unified transactional outbox (AUTOINCREMENT guarantees deleted seqs are never reused)
CREATE TABLE IF NOT EXISTS outbox (
  outbox_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  namespace_id TEXT NOT NULL,
  run_id TEXT,
  kind TEXT NOT NULL, -- 'fact' | 'lifecycle'
  entry_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_ns_seq ON outbox(namespace_id, outbox_seq);

-- Async EvalJob queue with Fencing Token (execution_id)
CREATE TABLE IF NOT EXISTS eval_jobs (
  job_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  trigger_delivery_id TEXT NOT NULL,
  watermark_run_seq INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', -- 'queued' | 'leased' | 'completed' | 'failed_retryable' | 'failed_permanent'
  execution_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Physically isolated TTL telemetry table (never enters facts or outbox)
CREATE TABLE IF NOT EXISTS telemetry_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  namespace_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT,
  event_type TEXT NOT NULL,
  client_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_telemetry_run ON telemetry_events(run_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_telemetry_ttl ON telemetry_events(expires_at);
