export function ensurePortalV22Schema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tombstone_key_index(
      ns TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      PRIMARY KEY(ns, key_hash)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS spaces_v22(
      space_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('personal','class','shared_library')),
      owner_principal_id TEXT REFERENCES principals(id),
      title TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS admin_principals(
      principal_id TEXT PRIMARY KEY REFERENCES principals(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS disabled_principals(
      principal_id TEXT PRIMARY KEY REFERENCES principals(id),
      disabled_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS space_member_profiles(
      space_id TEXT NOT NULL,
      principal_id TEXT NOT NULL REFERENCES principals(id),
      display_name TEXT NOT NULL,
      local_login_name TEXT,
      archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
      link_enabled INTEGER NOT NULL DEFAULT 1 CHECK(link_enabled IN (0,1)),
      password_enabled INTEGER NOT NULL DEFAULT 1 CHECK(password_enabled IN (0,1)),
      note TEXT NOT NULL DEFAULT '',
      ai_policy_override TEXT,
      PRIMARY KEY(space_id, principal_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS space_settings_v22(
      space_id TEXT PRIMARY KEY,
      ai_settings_json TEXT,
      practice_feedback_json TEXT,
      capability_profile_json TEXT,
      course_meta_json TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS system_settings_v22(
      setting_key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS principal_prefs_v22(
      principal_id TEXT PRIMARY KEY REFERENCES principals(id),
      ink_profiles_json TEXT NOT NULL DEFAULT '[]',
      registered_devices_json TEXT NOT NULL DEFAULT '[]',
      ai_prompts_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ai_connections_v22(
      conn_id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      principal_id TEXT NOT NULL REFERENCES principals(id),
      label TEXT NOT NULL,
      base_url TEXT NOT NULL,
      model_name TEXT NOT NULL,
      api_key_ciphertext TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS media_public_assets(
      asset_id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      media_key TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      visibility_slot TEXT NOT NULL CHECK(visibility_slot IN ('public','restricted')),
      entity_id TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS cognitive_records_v22(
      record_id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('learning_report','attempt_review','teacher_rubric_proposal','student_companion')),
      run_id TEXT,
      author_role TEXT NOT NULL,
      body_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS run_lineage(
      run_id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      parent_entity_id TEXT NOT NULL,
      source_run_id TEXT,
      attempt_ordinal INTEGER NOT NULL CHECK(attempt_ordinal >= 1),
      rollup_policy TEXT NOT NULL DEFAULT 'latest_attempt'
    ) STRICT;
    CREATE TABLE IF NOT EXISTS slot_self_reviews(
      review_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_seq INTEGER NOT NULL REFERENCES causal_events(seq),
      run_id TEXT NOT NULL,
      slot INTEGER NOT NULL,
      attempt_seq INTEGER NOT NULL REFERENCES causal_events(seq),
      bp INTEGER NOT NULL CHECK(bp >= 0 AND bp <= 10000)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS slot_reflections(
      reflection_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_seq INTEGER NOT NULL REFERENCES causal_events(seq),
      run_id TEXT NOT NULL,
      slot INTEGER NOT NULL,
      stuck_at TEXT NOT NULL,
      error_cause TEXT NOT NULL,
      note_text TEXT NOT NULL
    ) STRICT;
  `);
}
