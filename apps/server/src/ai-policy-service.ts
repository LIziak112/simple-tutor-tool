import type Database from 'better-sqlite3';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { ActorContext, Clock } from '@learning-kernel/core';
import {
  DEFAULT_AI_PROMPT_TEMPLATES,
  DEFAULT_AI_TEACHER_MODE,
  aiPolicyInheritableModeSchema,
  aiPolicyOverridePutRequestSchema,
  aiTeacherSettingsPutRequestSchema,
  type AiPolicyInheritableMode,
  type AiPolicyResolution,
  type AiTeacherSettingsData,
  type AiTeachingMode,
} from '@tutor/contract';
import { setKvPref } from './teacher-portal-routes.js';

const INITIAL_REVISION = new Date(0).toISOString();
const malformed = Symbol('malformed AI settings');
const prefRowSchema = z.object({ value_json: z.string(), updated_at: z.iso.datetime({ offset: true }) });
const storedSettingsSchema = aiTeacherSettingsPutRequestSchema.extend({
  updatedAt: z.string().min(1).optional(),
  enabled: z.boolean().optional(),
  allowStudentAi: z.boolean().optional(),
}).strict();

function readPolicyPreference(db: Database.Database, namespaceId: string, scope: string, key: string) {
  const row = prefRowSchema.optional().parse(db.prepare(
    'SELECT value_json, updated_at FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?'
  ).get(namespaceId, scope, key));
  if (!row) return undefined;
  let value: unknown;
  try { value = JSON.parse(row.value_json); }
  catch { value = malformed; }
  return { value, updatedAt: row.updated_at };
}

function readSettings(db: Database.Database, namespaceId: string): AiTeacherSettingsData {
  const row = readPolicyPreference(db, namespaceId, '__ns__', 'ai_settings');
  const stored = storedSettingsSchema.safeParse(row === undefined ? {} : row.value);
  const settings = stored.data;
  return {
    defaultMode: !stored.success || stored.data.allowStudentAi === false
      ? 'post_submit_only'
      : stored.data.defaultMode ?? DEFAULT_AI_TEACHER_MODE,
    promptsOpen: settings?.promptsOpen ?? null,
    promptsGuided: settings?.promptsGuided ?? null,
    promptsReview: settings?.promptsReview ?? null,
    updatedAt: row?.updatedAt ?? INITIAL_REVISION,
  };
}

function readStudentOverride(db: Database.Database, namespaceId: string, studentId: string): AiPolicyInheritableMode {
  const row = readPolicyPreference(db, namespaceId, studentId, 'ai_policy_override');
  return row === undefined ? 'inherit' : aiPolicyInheritableModeSchema.safeParse(row.value).data ?? 'post_submit_only';
}

// The student/default branches of the established teaching-policy resolver.
export function resolveAiPolicy(
  teacherDefault: AiTeachingMode,
  studentMode: AiPolicyInheritableMode,
  completed: boolean,
): AiPolicyResolution {
  if (completed) return { usable: true, mode: 'open_study', reason: 'completed' };
  if (studentMode === 'post_submit_only') return { usable: false, reason: 'student_closed' };
  if (studentMode !== 'inherit') return { usable: true, mode: studentMode, reason: 'student_override' };
  if (teacherDefault === 'post_submit_only') return { usable: false, reason: 'teacher_default_closed' };
  return { usable: true, mode: teacherDefault, reason: 'teacher_default' };
}

export function readStudentAiPolicy(
  db: Database.Database,
  actor: ActorContext,
  completed: boolean,
) {
  const settings = readSettings(db, actor.namespaceId);
  const resolution = resolveAiPolicy(
    settings.defaultMode, readStudentOverride(db, actor.namespaceId, actor.principalId), completed,
  );
  const prompt = completed
    ? settings.promptsReview ?? DEFAULT_AI_PROMPT_TEMPLATES.review
    : resolution.mode === 'guided_only'
      ? `${settings.promptsGuided ?? DEFAULT_AI_PROMPT_TEMPLATES.guided}\n\n只给启发，不可直接给出最终答案或以其他形式透露等价答案。`
      : settings.promptsOpen ?? DEFAULT_AI_PROMPT_TEMPLATES.open;
  return { resolution, prompt };
}

interface AiPolicyRoutes {
  readonly app: Hono;
  readonly getDb: () => Database.Database;
  readonly clock: Clock;
  readonly resolveTeacher: (c: Context) => ActorContext | null;
  readonly readJsonBounded: (req: Request) => Promise<
    { readonly ok: true; readonly data: Record<string, unknown> } |
    { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }
  >;
}

export function mountAiPolicyRoutes({ app, getDb, clock, resolveTeacher, readJsonBounded }: AiPolicyRoutes): void {
  app.get('/api/teacher/ai/settings', (c) => {
    const actor = resolveTeacher(c);
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    return c.json({ ok: true, data: readSettings(getDb(), actor.namespaceId) });
  });

  app.put('/api/teacher/ai/settings', async (c) => {
    const actor = resolveTeacher(c);
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = aiTeacherSettingsPutRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: 'AI 教学设置无效。' }, 400);
    }
    const { baseUpdatedAt, ...changes } = parsed.data;
    const db = getDb();
    const settings = db.transaction(() => {
      const current = readSettings(db, actor.namespaceId);
      if (baseUpdatedAt !== undefined && baseUpdatedAt !== current.updatedAt) return null;
      if (Object.keys(changes).length === 0) return current;
      const updatedAt = new Date(Math.max(Date.parse(clock.nowIso()), Date.parse(current.updatedAt) + 1)).toISOString();
      const next = { ...current, ...changes, updatedAt };
      setKvPref(db, actor.namespaceId, '__ns__', 'ai_settings', next, updatedAt);
      return next;
    }).immediate();
    if (!settings) return c.json({ ok: false, error: 'AI_SETTINGS_STALE', message: '设置已更新，请刷新后再保存。' }, 409);
    return c.json({ ok: true, data: settings });
  });

  function studentBelongsTo(db: Database.Database, namespaceId: string, studentId: string): boolean {
    return Boolean(db.prepare(
      'SELECT 1 FROM host_students WHERE namespace_id = ? AND student_id = ?'
    ).get(namespaceId, studentId));
  }

  function overrideData(db: Database.Database, namespaceId: string, mode: AiPolicyInheritableMode) {
    return { mode, resolution: resolveAiPolicy(readSettings(db, namespaceId).defaultMode, mode, false) };
  }

  const overridePath = '/api/teacher/students/:id/ai-policy';
  app.get(overridePath, (c) => {
    const actor = resolveTeacher(c);
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const studentId = c.req.param('id');
    const db = getDb();
    if (!studentBelongsTo(db, actor.namespaceId, studentId)) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: '学生不存在。' }, 404);
    }
    const mode = readStudentOverride(db, actor.namespaceId, studentId);
    return c.json({ ok: true, data: overrideData(db, actor.namespaceId, mode) });
  });

  app.put(overridePath, async (c) => {
    const actor = resolveTeacher(c);
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = aiPolicyOverridePutRequestSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'AI_POLICY_INVALID', message: 'AI 覆盖模式无效。' }, 400);
    const studentId = c.req.param('id');
    const { mode } = parsed.data;
    const db = getDb();
    const data = db.transaction(() => {
      if (!studentBelongsTo(db, actor.namespaceId, studentId)) return null;
      setKvPref(db, actor.namespaceId, studentId, 'ai_policy_override', mode, clock.nowIso());
      return overrideData(db, actor.namespaceId, mode);
    }).immediate();
    if (!data) return c.json({ ok: false, error: 'NOT_FOUND', message: '学生不存在。' }, 404);
    return c.json({ ok: true, data });
  });
}
