import type Database from 'better-sqlite3';

export function getKvPref<T>(db: Database.Database, ns: string, scope: string, key: string, fallback: T): T {
  const row = db
    .prepare('SELECT value_json FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?')
    .get(ns, scope, key) as { value_json: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return fallback;
  }
}

export function setKvPref(db: Database.Database, ns: string, scope: string, key: string, value: unknown, nowIso: string): void {
  db.prepare(
    `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(ns, scope, key, JSON.stringify(value), nowIso);
}
