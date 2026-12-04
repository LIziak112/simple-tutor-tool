import type Database from 'better-sqlite3';
import { z } from 'zod';

const rowSchema = z.object({ value_json: z.string() }).optional();
const metadataSchema = z.object({
  loginName: z.string().min(1).optional(),
  linkEnabled: z.boolean().optional(),
  passwordEnabled: z.boolean().optional(),
  archived: z.boolean().optional(),
});
const passwordSchema = z.object({ login_name: z.string().min(1) }).optional();

export interface StudentLoginSettings {
  readonly loginName: string | null;
  readonly linkEnabled: boolean;
  readonly passwordEnabled: boolean;
  readonly archived: boolean;
}

export function readStudentLoginSettings(
  db: Database.Database,
  namespaceId: string,
  studentId: string,
): StudentLoginSettings | null {
  const hasTable = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  let metadata: z.infer<typeof metadataSchema> = {};
  let legacyLoginName: string | null = null;
  if (hasTable('host_kv_prefs')) {
    const row = rowSchema.safeParse(db.prepare("SELECT value_json FROM host_kv_prefs WHERE namespace_id=? AND scope_id=? AND pref_key='student_meta'").get(namespaceId, studentId));
    if (!row.success) return null;
    if (row.data) {
      let value: unknown;
      try { value = JSON.parse(row.data.value_json); } catch { return null; }
      const parsed = metadataSchema.safeParse(value);
      if (!parsed.success) return null;
      metadata = parsed.data;
    }
    const legacy = rowSchema.safeParse(db.prepare("SELECT value_json FROM host_kv_prefs WHERE namespace_id=? AND scope_id=? AND pref_key='login_name'").get(namespaceId, studentId));
    if (legacy.success && legacy.data) {
      try {
        const parsed = z.string().min(1).safeParse(JSON.parse(legacy.data.value_json));
        if (parsed.success) legacyLoginName = parsed.data;
      } catch { /* A legacy display name does not authorize a login method. */ }
    }
  }
  const password = passwordSchema.safeParse(hasTable('host_student_passwords')
    ? db.prepare('SELECT login_name FROM host_student_passwords WHERE namespace_id=? AND student_id=?').get(namespaceId, studentId)
    : undefined);
  if (!password.success) return null;
  return {
    loginName: password.data?.login_name ?? metadata.loginName ?? legacyLoginName,
    linkEnabled: metadata.linkEnabled !== false,
    passwordEnabled: Boolean(password.data) && metadata.passwordEnabled !== false,
    archived: metadata.archived === true,
  };
}
