import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import {
  AI_PROMPT_SLOTS,
  aiPromptSettingsPutRequestSchema,
  defaultAiPromptBodyOf,
  inkProfileSchema,
  type AiPromptSettingsData,
  type InkProfile,
  type InkProfileUpdate,
} from '@tutor/contract';
import { z } from 'zod';
import { getValidatedKvPref, setKvPref, warnInvalidKvPref } from './host-stagec-kv.js';

const UNSET_REVISION = '1970-01-01T00:00:00.000Z';
const PROMPTS_KEY = 'ai_prompts_slots';
const preferenceRow = z.object({ value_json: z.string(), updated_at: z.string() });
const promptOverride = z.object({ body: z.string(), updatedAt: z.string().optional() });
const storedOverrides = z.record(z.string(), z.unknown());
const teacherInkContainerSchema = z.object({ profiles: z.array(z.unknown()) });
const studentInkListSchema = z.array(z.unknown());
const inkItemRecordSchema = z.record(z.string(), z.unknown());

function readPreference(db: Database.Database, ns: string, scope: string, key: string) {
  const row = preferenceRow.optional().safeParse(
    db
      .prepare('SELECT value_json, updated_at FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?')
      .get(ns, scope, key),
  );
  if (!row.success || !row.data) {
    return { value: undefined, updatedAt: UNSET_REVISION };
  }
  let value: unknown;
  try {
    value = JSON.parse(row.data.value_json);
  } catch {
    warnInvalidKvPref({ namespaceId: ns, scopeId: scope, prefKey: key, reason: 'invalid_json' });
  }
  return { value, updatedAt: row.data.updated_at || UNSET_REVISION };
}

function advanceRevision(current: string, now: string): string {
  const last = Date.parse(current);
  return last >= Date.parse(now) ? new Date(last + 1).toISOString() : now;
}

function projectPrompts(audience: 'teacher' | 'student', overrides: Record<string, unknown>, updatedAt: string): AiPromptSettingsData {
  const slots = AI_PROMPT_SLOTS.filter((slot) => slot.audience === audience).map((slot) => {
    const defaultBody = defaultAiPromptBodyOf(slot.key);
    const override = promptOverride.safeParse(overrides[slot.key]);
    return {
      key: slot.key,
      title: slot.title,
      description: slot.description,
      group: slot.group,
      body: override.data?.body ?? defaultBody,
      defaultBody,
      isCustom: override.success,
      updatedAt: override.data?.updatedAt ?? updatedAt,
    };
  });
  return { slots, updatedAt };
}

export function buildAiPromptSettings(db: Database.Database, ns: string, scope: string, audience: 'teacher' | 'student'): AiPromptSettingsData {
  const current = readPreference(db, ns, scope, PROMPTS_KEY);
  return projectPrompts(audience, storedOverrides.safeParse(current.value).data ?? {}, current.updatedAt);
}

export function saveAiPromptSettings(
  db: Database.Database, ns: string, scope: string, audience: 'teacher' | 'student', body: unknown, now: string,
): AiPromptSettingsData | 'invalid' | 'stale' {
  const input = aiPromptSettingsPutRequestSchema.safeParse(body);
  if (!input.success) return 'invalid';
  const { updates, baseUpdatedAt } = input.data;
  if (updates.some(({ key }) => !AI_PROMPT_SLOTS.some((slot) => slot.key === key && slot.audience === audience))) {
    return 'invalid';
  }
  return db.transaction(() => {
    const current = readPreference(db, ns, scope, PROMPTS_KEY);
    if (baseUpdatedAt !== undefined && baseUpdatedAt !== current.updatedAt) return 'stale' as const;
    const updatedAt = advanceRevision(current.updatedAt, now);
    const overrides = storedOverrides.safeParse(current.value).data ?? {};
    for (const update of updates) {
      if (update.body === null) delete overrides[update.key];
      else overrides[update.key] = { body: update.body, updatedAt };
    }
    setKvPref(db, ns, scope, PROMPTS_KEY, overrides, updatedAt);
    return projectPrompts(audience, overrides, updatedAt);
  }).immediate();
}

/** Fail-safe reader for `ink_profiles` (teacher) and `student_ink_profiles` (student), filtering out non-object items. */
export function readStoredInkProfiles(
  db: Database.Database,
  ns: string,
  scope: string,
  role: 'teacher' | 'student',
): Record<string, unknown>[] {
  const rawItems =
    role === 'teacher'
      ? getValidatedKvPref(db, ns, scope, 'ink_profiles', teacherInkContainerSchema, {
          missing: { profiles: [] },
          invalid: { profiles: [] },
        }).profiles
      : getValidatedKvPref(db, ns, scope, 'student_ink_profiles', studentInkListSchema, {
          missing: [],
          invalid: [],
        });
  const validItems: Record<string, unknown>[] = [];
  for (const item of rawItems) {
    const parsed = inkItemRecordSchema.safeParse(item);
    if (parsed.success) {
      validItems.push(parsed.data);
    } else {
      warnInvalidKvPref({
        namespaceId: ns,
        scopeId: scope,
        prefKey: role === 'teacher' ? 'ink_profiles' : 'student_ink_profiles',
        reason: 'entry_invalid',
      });
    }
  }
  return validItems;
}

export function writeStoredInkProfiles(
  db: Database.Database,
  ns: string,
  scope: string,
  role: 'teacher' | 'student',
  profiles: readonly unknown[],
  nowIso: string,
): void {
  if (role === 'teacher') {
    setKvPref(db, ns, scope, 'ink_profiles', { profiles }, nowIso);
  } else {
    setKvPref(db, ns, scope, 'student_ink_profiles', profiles, nowIso);
  }
}

export function updateInkProfile(
  db: Database.Database, ns: string, scope: string, role: 'teacher' | 'student',
  id: string, input: InkProfileUpdate, now: string,
): InkProfile | 'missing' | 'stale' {
  return db.transaction(() => {
    const list: unknown[] = readStoredInkProfiles(db, ns, scope, role);
    const index = list.findIndex((profile) => inkProfileSchema.safeParse(profile).data?.id === id);
    if (index < 0) return 'missing' as const;
    const current = inkProfileSchema.parse(list[index]);
    if (current.revision !== input.revision) return 'stale' as const;
    const next = { ...input, id, revision: current.revision + 1, updatedAt: now };
    list[index] = next;
    writeStoredInkProfiles(db, ns, scope, role, list, now);
    return next;
  }).immediate();
}

export function writeInkProfileSnapshot(
  db: Database.Database, ns: string, scope: string, role: 'teacher' | 'student',
  profiles: unknown[], now: string,
): boolean {
  return db.transaction(() => {
    const current = readStoredInkProfiles(db, ns, scope, role);
    const savedPresets = current.map((profile) => inkProfileSchema.safeParse(profile).data).filter((profile) => profile !== undefined);
    const submitted = profiles.map((profile) => inkProfileSchema.safeParse(profile).data).filter((profile) => profile !== undefined);
    // A legacy snapshot may round-trip formal presets, including IDs and revisions, without editing them.
    if (submitted.length !== savedPresets.length) return false;
    for (const saved of savedPresets) {
      const matches = submitted.filter((candidate) => candidate.id === saved.id);
      if (matches.length !== 1 || !isDeepStrictEqual(matches[0], saved)) return false;
    }
    writeStoredInkProfiles(db, ns, scope, role, profiles, now);
    return true;
  }).immediate();
}
