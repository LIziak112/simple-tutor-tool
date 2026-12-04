import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import {
  AI_PROMPT_SLOTS,
  DEFAULT_QUICK_BUTTONS,
  aiPromptSettingsPutRequestSchema,
  defaultAiPromptBodyOf,
  inkProfileSchema,
  studentQuickButtonsDataSchema,
  studentQuickButtonsPutRequestSchema,
  type AiPromptSettingsData,
  type InkProfile,
  type InkProfileUpdate,
  type StudentQuickButtonsData,
} from '@tutor/contract';
import { z } from 'zod';
import { getKvPref, setKvPref } from './host-stagec-kv.js';

const UNSET_REVISION = '1970-01-01T00:00:00.000Z';
const PROMPTS_KEY = 'ai_prompts_slots';
const BUTTONS_KEY = 'student_ai_quick_buttons';
const preferenceRow = z.object({ value_json: z.string(), updated_at: z.string() });
const promptOverride = z.object({ body: z.string(), updatedAt: z.string().optional() });
const storedOverrides = z.record(z.string(), z.unknown());

function readPreference(db: Database.Database, ns: string, scope: string, key: string) {
  const row = preferenceRow.optional().parse(db.prepare(
    'SELECT value_json, updated_at FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?',
  ).get(ns, scope, key));
  let value: unknown;
  try { if (row) value = JSON.parse(row.value_json); } catch { /* retain the row's version */ }
  return { value, updatedAt: row?.updated_at || UNSET_REVISION };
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

export function buildStudentQuickButtons(db: Database.Database, ns: string, studentId: string): StudentQuickButtonsData {
  const { value, updatedAt } = readPreference(db, ns, studentId, BUTTONS_KEY);
  const buttons = Array.isArray(value) ? value : z.object({ buttons: z.unknown() }).safeParse(value).data?.buttons;
  const stored = studentQuickButtonsDataSchema.safeParse({ buttons, updatedAt });
  return stored.data ?? { buttons: [...DEFAULT_QUICK_BUTTONS], updatedAt };
}

export function saveStudentQuickButtons(
  db: Database.Database, ns: string, studentId: string, body: unknown, now: string,
): StudentQuickButtonsData | 'invalid' | 'stale' {
  const input = studentQuickButtonsPutRequestSchema.safeParse(body);
  if (!input.success) return 'invalid';
  const { buttons, baseUpdatedAt } = input.data;
  return db.transaction(() => {
    const current = readPreference(db, ns, studentId, BUTTONS_KEY);
    if (baseUpdatedAt !== undefined && baseUpdatedAt !== current.updatedAt) return 'stale' as const;
    const updatedAt = advanceRevision(current.updatedAt, now);
    const sorted = [...buttons].sort((a, b) => a.orderIndex - b.orderIndex);
    setKvPref(db, ns, studentId, BUTTONS_KEY, sorted, updatedAt);
    return { buttons: sorted, updatedAt };
  }).immediate();
}

export function updateInkProfile(
  db: Database.Database, ns: string, scope: string, role: 'teacher' | 'student',
  id: string, input: InkProfileUpdate, now: string,
): InkProfile | 'missing' | 'stale' {
  return db.transaction(() => {
    const key = role === 'teacher' ? 'ink_profiles' : 'student_ink_profiles';
    const list = role === 'teacher'
      ? getKvPref<{ profiles: unknown[] }>(db, ns, scope, key, { profiles: [] }).profiles
      : getKvPref<unknown[]>(db, ns, scope, key, []);
    const index = list.findIndex((profile) => inkProfileSchema.safeParse(profile).data?.id === id);
    if (index < 0) return 'missing' as const;
    const current = inkProfileSchema.parse(list[index]);
    if (current.revision !== input.revision) return 'stale' as const;
    const next = { ...input, id, revision: current.revision + 1, updatedAt: now };
    list[index] = next;
    setKvPref(db, ns, scope, key, role === 'teacher' ? { profiles: list } : list, now);
    return next;
  }).immediate();
}

export function writeInkProfileSnapshot(
  db: Database.Database, ns: string, scope: string, role: 'teacher' | 'student',
  profiles: unknown[], now: string,
): boolean {
  return db.transaction(() => {
    const key = role === 'teacher' ? 'ink_profiles' : 'student_ink_profiles';
    const current = role === 'teacher'
      ? getKvPref<{ profiles: unknown[] }>(db, ns, scope, key, { profiles: [] }).profiles
      : getKvPref<unknown[]>(db, ns, scope, key, []);
    const savedPresets = current.map((profile) => inkProfileSchema.safeParse(profile).data).filter((profile) => profile !== undefined);
    const submitted = profiles.map((profile) => inkProfileSchema.safeParse(profile).data).filter((profile) => profile !== undefined);
    // A legacy snapshot may round-trip formal presets, including IDs and revisions, without editing them.
    if (submitted.length !== savedPresets.length) return false;
    for (const saved of savedPresets) {
      const matches = submitted.filter((candidate) => candidate.id === saved.id);
      if (matches.length !== 1 || !isDeepStrictEqual(matches[0], saved)) return false;
    }
    setKvPref(db, ns, scope, key, role === 'teacher' ? { profiles } : profiles, now);
    return true;
  }).immediate();
}
