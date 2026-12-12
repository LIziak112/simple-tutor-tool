import Database from 'better-sqlite3';
import { z } from 'zod';
import { ensureAssignmentSchema } from './assignment-schema.js';
import { publicStudentId } from './host-crypto-primitives.js';
import {
  ensureHostMemoSchema,
  hasCachedSqliteTable,
  registerInitializedSqliteTables,
} from './host-memo-store.js';
export { hasCachedSqliteTable, registerInitializedSqliteTables };

const kvPrefRowSchema = z.object({ value_json: z.string() }).optional();
const studentIdRowSchema = z.object({ student_id: z.string() });

export const CORRUPT_COURSE_ARCHIVED_AT_SENTINEL = '1970-01-01T00:00:00.000Z';
export const studentMetaKvSchema = z.object({ archived: z.boolean().optional() });
export const courseMetaKvSchema = z.object({ archivedAt: z.string().min(1).nullable().optional() });

const studentPasswordColumns = `
  student_id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  login_name TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(namespace_id, login_name)
`;

const studentPasswordTable = `CREATE TABLE IF NOT EXISTS host_student_passwords (${studentPasswordColumns})`;

const OUTER_TABLES = [
  'host_accounts',
  'host_courses',
  'host_students',
  'host_memos',
  'host_login_rate_limits',
  'host_kv_prefs',
  'host_student_passwords',
  'host_admin_accounts',
  'host_disabled_accounts',
] as const;

const OUTER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS host_accounts (
  account_id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('teacher', 'student')),
  username TEXT NOT NULL UNIQUE,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_host_accounts_ns_role ON host_accounts(namespace_id, role);

CREATE TABLE IF NOT EXISTS host_courses (
  course_id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0)
);
CREATE INDEX IF NOT EXISTS idx_host_courses_ns ON host_courses(namespace_id);

CREATE TABLE IF NOT EXISTS host_students (
  student_id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  login_token_hash TEXT NOT NULL UNIQUE,
  login_token_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_host_students_ns ON host_students(namespace_id);

CREATE TABLE IF NOT EXISTS host_memos (
  memo_id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  run_id TEXT,
  node_id TEXT,
  content TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_host_memos_owner ON host_memos(namespace_id, owner_principal_id);

CREATE TABLE IF NOT EXISTS host_login_rate_limits (
  scope_key TEXT PRIMARY KEY,
  failed_count INTEGER NOT NULL,
  first_failed_at_ms INTEGER NOT NULL,
  locked_until_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_host_login_rate_limits_locked_until ON host_login_rate_limits(locked_until_ms);

CREATE TABLE IF NOT EXISTS host_kv_prefs (
  namespace_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  pref_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, scope_id, pref_key)
);

${studentPasswordTable};

CREATE TABLE IF NOT EXISTS host_admin_accounts (
  account_id TEXT PRIMARY KEY,
  granted_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS host_disabled_accounts (
  account_id TEXT PRIMARY KEY,
  disabled_at TEXT NOT NULL
);
`;

const outerInitializedDbs = new WeakSet<Database.Database>();
const stageCInitializedDbs = new WeakSet<Database.Database>();
export function ensureOuterSchema(db: Database.Database, options?: { readonly force?: boolean }): void {
  if (!options?.force && outerInitializedDbs.has(db)) {
    return;
  }
  db.exec(OUTER_SCHEMA_SQL);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('host_courses') WHERE name = 'sort_order'").get()) {
    db.exec('ALTER TABLE host_courses ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0)');
  }
  const oldConstraint = db
    .prepare(
      `SELECT 1 FROM pragma_index_list('host_student_passwords') i
       WHERE i.[unique]=1 AND (SELECT group_concat(name) FROM pragma_index_info(i.name))='login_name'`,
    )
    .get();
  if (oldConstraint) {
    Database.runForeignKeySafeTableRebuild(db, (tx) => {
      tx.exec(`CREATE TABLE host_student_passwords_migrated (${studentPasswordColumns});
        INSERT INTO host_student_passwords_migrated(student_id,namespace_id,login_name,password_salt,password_hash,updated_at)
          SELECT student_id,namespace_id,login_name,password_salt,password_hash,updated_at FROM host_student_passwords;
        DROP TABLE host_student_passwords;
        ALTER TABLE host_student_passwords_migrated RENAME TO host_student_passwords;`);
    });
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_host_student_password_login ON host_student_passwords(login_name)');
  outerInitializedDbs.add(db);
  registerInitializedSqliteTables(db, OUTER_TABLES);
}

function ensureLibrarySchema(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS host_library_question_edits (
    namespace_id TEXT NOT NULL, unit_id TEXT NOT NULL, question_id TEXT NOT NULL,
    revision INTEGER NOT NULL, deleted_source TEXT,
    PRIMARY KEY(namespace_id, unit_id, question_id)
  );
  CREATE TABLE IF NOT EXISTS host_library_unit_companions (
    namespace_id TEXT NOT NULL, unit_id TEXT NOT NULL, lecture_id TEXT,
    PRIMARY KEY(namespace_id, unit_id)
  );`);
}

const STAGE_C_SENTINEL_TABLES = [
  'host_library_folders',
  'host_library_units',
  'host_library_lectures',
  'host_course_members',
  'host_course_items',
  'host_assignments',
  'host_memo_shares',
  'host_library_question_edits',
  'host_library_unit_companions',
  'host_memo_client_keys',
  'host_memo_owner_sequences',
  'host_assignment_policies',
  'host_assignment_units',
  'host_assignment_students',
  'host_assignment_batches',
  'host_learning_attempts',
  'host_learning_answer_drafts',
  'host_frozen_draft_ink',
  'host_wrong_practice_operations',
  'host_wrong_practice_sources',
  'host_assignment_question_origins',
  'host_assignment_specs',
] as const;

const STAGE_C_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS host_library_folders (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hlf_ns ON host_library_folders(namespace_id);

CREATE TABLE IF NOT EXISTS host_library_units (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  folder_id TEXT,
  spec_id TEXT NOT NULL,
  spec_version TEXT NOT NULL DEFAULT '1.0.0',
  title TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  question_count INTEGER NOT NULL DEFAULT 0,
  markdown TEXT NOT NULL,
  deleted_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hlu_ns ON host_library_units(namespace_id);

CREATE TABLE IF NOT EXISTS host_library_lectures (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  folder_id TEXT,
  kind TEXT NOT NULL DEFAULT 'lecture',
  title TEXT NOT NULL,
  markdown TEXT NOT NULL,
  deleted_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hll_ns ON host_library_lectures(namespace_id);

CREATE TABLE IF NOT EXISTS host_course_members (
  course_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, course_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_hcm_ns_student ON host_course_members(namespace_id, student_id);

CREATE TABLE IF NOT EXISTS host_course_items (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL,
  namespace_id TEXT NOT NULL,
  item_type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  title TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  visible INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_host_course_items_ns_course_order
  ON host_course_items(namespace_id, course_id, sort_order);

CREATE TABLE IF NOT EXISTS host_assignments (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  course_id TEXT,
  unit_id TEXT,
  spec_id TEXT NOT NULL,
  spec_version TEXT NOT NULL DEFAULT '1.0.0',
  title TEXT NOT NULL,
  due_at TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ha_ns ON host_assignments(namespace_id);
CREATE INDEX IF NOT EXISTS idx_ha_ns_course ON host_assignments(namespace_id, course_id);

CREATE TABLE IF NOT EXISTS host_memo_shares (
  namespace_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  memo_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  shared_at TEXT NOT NULL,
  PRIMARY KEY (namespace_id, owner_principal_id, memo_id)
);
CREATE INDEX IF NOT EXISTS idx_host_memo_shares_teacher
  ON host_memo_shares(namespace_id, teacher_id, owner_principal_id, shared_at);
`;

export function ensureStageCSchema(db: Database.Database, options?: { readonly force?: boolean }): void {
  if (!options?.force && stageCInitializedDbs.has(db)) {
    return;
  }
  ensureOuterSchema(db, options);
  db.exec(STAGE_C_SCHEMA_SQL);
  ensureHostMemoSchema(db);
  ensureAssignmentSchema(db);
  ensureLibrarySchema(db);
  stageCInitializedDbs.add(db);
  registerInitializedSqliteTables(db, STAGE_C_SENTINEL_TABLES);
}

export function resolveNamespaceStudentId(
  db: Database.Database,
  namespaceId: string,
  candidateId: string,
): string | null {
  const direct = studentIdRowSchema
    .optional()
    .parse(
      db
        .prepare('SELECT student_id FROM host_students WHERE student_id = ? AND namespace_id = ?')
        .get(candidateId, namespaceId),
    );
  if (direct) return direct.student_id;
  const rows = z
    .array(studentIdRowSchema)
    .parse(db.prepare('SELECT student_id FROM host_students WHERE namespace_id = ?').all(namespaceId));
  const matched = rows.find((r) => publicStudentId(r.student_id) === candidateId);
  return matched ? matched.student_id : null;
}

export function warnInvalidKvPref(details: {
  readonly namespaceId: string;
  readonly scopeId: string;
  readonly prefKey: string;
  readonly reason: 'invalid_row' | 'invalid_json' | 'schema_mismatch' | 'entry_invalid';
  readonly childKey?: string | undefined;
}): void {
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'host_kv_prefs_deserialization_failed',
      ...details,
    }),
  );
}

export interface ValidatedKvPrefFallbacks<T> {
  /** Returned when no row exists in `host_kv_prefs` for `(ns, scope, key)`. */
  readonly missing: T;
  /** Returned when a row exists in `host_kv_prefs` but fails JSON parse or Zod schema validation. */
  readonly invalid: T;
}

export function getValidatedKvPref<T>(
  db: Database.Database,
  ns: string,
  scope: string,
  key: string,
  schema: z.ZodType<T>,
  fallbacks: ValidatedKvPrefFallbacks<T>,
): T {
  const rawRow = db
    .prepare('SELECT value_json FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?')
    .get(ns, scope, key);
  if (rawRow === undefined) {
    return fallbacks.missing;
  }
  const row = kvPrefRowSchema.safeParse(rawRow);
  if (!row.success || !row.data) {
    warnInvalidKvPref({ namespaceId: ns, scopeId: scope, prefKey: key, reason: 'invalid_row' });
    return fallbacks.invalid;
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(row.data.value_json);
  } catch {
    warnInvalidKvPref({ namespaceId: ns, scopeId: scope, prefKey: key, reason: 'invalid_json' });
    return fallbacks.invalid;
  }
  const parsed = schema.safeParse(rawJson);
  if (!parsed.success) {
    warnInvalidKvPref({ namespaceId: ns, scopeId: scope, prefKey: key, reason: 'schema_mismatch' });
    return fallbacks.invalid;
  }
  return parsed.data;
}

/** Fail-closed student archive check: corrupt `student_meta` blocks student access (`archived: true`). */
export function isStudentArchivedKv(db: Database.Database, ns: string, studentId: string): boolean {
  const meta = getValidatedKvPref(db, ns, studentId, 'student_meta', studentMetaKvSchema, {
    missing: { archived: false },
    invalid: { archived: true },
  });
  return meta.archived === true;
}

/** Fail-closed parser for joined `student_meta` `value_json` columns (`null` = missing -> false; corrupt -> true). */
export function parseStudentArchivedJson(
  rawJson: string | null | undefined,
  context: { readonly namespaceId: string; readonly studentId: string },
): boolean {
  if (rawJson == null) return false;
  let value: unknown;
  try {
    value = JSON.parse(rawJson);
  } catch {
    warnInvalidKvPref({
      namespaceId: context.namespaceId,
      scopeId: context.studentId,
      prefKey: 'student_meta',
      reason: 'invalid_json',
    });
    return true;
  }
  const parsed = studentMetaKvSchema.safeParse(value);
  if (!parsed.success) {
    warnInvalidKvPref({
      namespaceId: context.namespaceId,
      scopeId: context.studentId,
      prefKey: 'student_meta',
      reason: 'schema_mismatch',
    });
    return true;
  }
  return parsed.data.archived === true;
}

/** Fail-closed course archive reader: corrupt `course_meta` treats course as archived for students while letting teacher views load. */
export function readCourseMetaKv(
  db: Database.Database,
  ns: string,
  courseId: string,
): { readonly archived: boolean; readonly archivedAt: string | null } {
  const meta = getValidatedKvPref(db, ns, courseId, 'course_meta', courseMetaKvSchema, {
    missing: { archivedAt: null },
    invalid: { archivedAt: CORRUPT_COURSE_ARCHIVED_AT_SENTINEL },
  });
  const archivedAt = typeof meta.archivedAt === 'string' && meta.archivedAt.length > 0 ? meta.archivedAt : null;
  return { archived: archivedAt !== null, archivedAt };
}

/** Fail-closed parser for joined `course_meta` `value_json` columns (`null` = missing -> false; corrupt -> true). */
export function parseCourseArchivedJson(
  rawJson: string | null | undefined,
  context: { readonly namespaceId: string; readonly courseId: string },
): boolean {
  if (rawJson == null) return false;
  let value: unknown;
  try {
    value = JSON.parse(rawJson);
  } catch {
    warnInvalidKvPref({
      namespaceId: context.namespaceId,
      scopeId: context.courseId,
      prefKey: 'course_meta',
      reason: 'invalid_json',
    });
    return true;
  }
  const parsed = courseMetaKvSchema.safeParse(value);
  if (!parsed.success) {
    warnInvalidKvPref({
      namespaceId: context.namespaceId,
      scopeId: context.courseId,
      prefKey: 'course_meta',
      reason: 'schema_mismatch',
    });
    return true;
  }
  return typeof parsed.data.archivedAt === 'string' && parsed.data.archivedAt.length > 0;
}

export interface ValidatedCourseItemParents {
  /** True when `course_item_parents` exists in DB and is not a plain JSON object -> student must fail-closed to `[]`. */
  readonly wholeInvalid: boolean;
  /** Sanitized UUID -> UUID | null map safe for teacher read/repair endpoints. */
  readonly teacherParents: Record<string, string | null>;
  /** Item IDs whose stored parent entry is malformed or points to a missing/non-section parent -> hidden from students. */
  readonly isolatedChildIds: ReadonlySet<string>;
}

export function readCourseItemParentsKv(
  db: Database.Database,
  ns: string,
  courseId: string,
  validSectionIds?: ReadonlySet<string>,
): ValidatedCourseItemParents {
  const rawRow = db
    .prepare("SELECT value_json FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = 'course_item_parents'")
    .get(ns, courseId);
  return parseCourseItemParentsRawRow(rawRow, ns, courseId, validSectionIds);
}

export function parseCourseItemParentsRawRow(
  rawRow: unknown,
  ns: string,
  courseId: string,
  validSectionIds?: ReadonlySet<string>,
): ValidatedCourseItemParents {
  if (rawRow === undefined) {
    return { wholeInvalid: false, teacherParents: {}, isolatedChildIds: new Set() };
  }
  const row = kvPrefRowSchema.safeParse(rawRow);
  if (!row.success || !row.data) {
    warnInvalidKvPref({ namespaceId: ns, scopeId: courseId, prefKey: 'course_item_parents', reason: 'invalid_row' });
    return { wholeInvalid: true, teacherParents: {}, isolatedChildIds: new Set() };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.data.value_json);
  } catch {
    warnInvalidKvPref({ namespaceId: ns, scopeId: courseId, prefKey: 'course_item_parents', reason: 'invalid_json' });
    return { wholeInvalid: true, teacherParents: {}, isolatedChildIds: new Set() };
  }
  const plainObj = z.record(z.string(), z.unknown()).safeParse(parsed);
  if (!plainObj.success) {
    warnInvalidKvPref({ namespaceId: ns, scopeId: courseId, prefKey: 'course_item_parents', reason: 'schema_mismatch' });
    return { wholeInvalid: true, teacherParents: {}, isolatedChildIds: new Set() };
  }

  const teacherParents: Record<string, string | null> = {};
  const isolatedChildIds = new Set<string>();
  for (const [childKey, rawParent] of Object.entries(plainObj.data)) {
    if (!z.uuid().safeParse(childKey).success) {
      warnInvalidKvPref({
        namespaceId: ns,
        scopeId: courseId,
        prefKey: 'course_item_parents',
        reason: 'entry_invalid',
        childKey,
      });
      isolatedChildIds.add(childKey);
      continue;
    }
    if (rawParent === null) {
      teacherParents[childKey] = null;
      continue;
    }
    const parentUuid = z.uuid().safeParse(rawParent);
    if (!parentUuid.success) {
      warnInvalidKvPref({
        namespaceId: ns,
        scopeId: courseId,
        prefKey: 'course_item_parents',
        reason: 'entry_invalid',
        childKey,
      });
      isolatedChildIds.add(childKey);
      teacherParents[childKey] = null;
      continue;
    }
    if (parentUuid.data === childKey || (validSectionIds !== undefined && !validSectionIds.has(parentUuid.data))) {
      warnInvalidKvPref({
        namespaceId: ns,
        scopeId: courseId,
        prefKey: 'course_item_parents',
        reason: 'entry_invalid',
        childKey,
      });
      isolatedChildIds.add(childKey);
      teacherParents[childKey] = null;
      continue;
    }
    teacherParents[childKey] = parentUuid.data;
  }

  return { wholeInvalid: false, teacherParents, isolatedChildIds };
}

export function getKvPref<T>(db: Database.Database, ns: string, scope: string, key: string, fallback: T): T {
  const row = kvPrefRowSchema.safeParse(
    db
      .prepare('SELECT value_json FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?')
      .get(ns, scope, key),
  );
  if (!row.success || !row.data) return fallback;
  try {
    const parsed: unknown = JSON.parse(row.data.value_json);
    return (parsed === null && fallback !== null && typeof fallback === 'object' ? fallback : parsed) as T;
  } catch {
    return fallback;
  }
}

export function setKvPref(db: Database.Database, ns: string, scope: string, key: string, value: unknown, nowIso: string): void {
  db.prepare(
    `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(ns, scope, key, JSON.stringify(value), nowIso);
}
