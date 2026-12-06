import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { Clock, NamespaceId, PrincipalId } from '@learning-kernel/core';
import {
  DEVICE_ID_HEADER,
  DEVICE_INFO_HEADER,
  deviceMergeSchema,
  deviceRegisterSchema,
  deviceRenameSchema,
  deviceSchema,
  inkProfileUpdateSchema,
  inkProfileWriteSchema,
  type Device,
} from '@tutor/contract';
import { updateInkProfile, writeInkProfileSnapshot } from './host-account-preferences.js';
import { ensureOuterSchema, ensureStageCSchema, getKvPref, setKvPref } from './host-stagec-kv.js';
import type { SqliteSessionStore } from './sqlite-session-store.js';

const kvValueRowSchema = z.object({ value_json: z.string() }).optional();

function readStoredDevices(db: Database.Database, namespaceId: string, scopeId: string): Device[] {
  ensureOuterSchema(db);
  try {
    const row = kvValueRowSchema.parse(
      db
        .prepare('SELECT value_json FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ? AND pref_key = ?')
        .get(namespaceId, scopeId, 'registered_devices'),
    );
    if (row) {
      const parsed: unknown = JSON.parse(row.value_json);
      if (Array.isArray(parsed)) {
        return parsed.flatMap((item) => {
          const v = deviceSchema.safeParse(item);
          return v.success ? [v.data] : [];
        });
      }
    }
  } catch {
    /* Malformed stored JSON falls back to empty device list. */
  }
  return [];
}

function writeStoredDevices(
  db: Database.Database,
  namespaceId: string,
  scopeId: string,
  devices: readonly Device[],
  nowIso: string,
): void {
  ensureOuterSchema(db);
  db.prepare(
    `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
     VALUES (?, ?, 'registered_devices', ?, ?)
     ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(namespaceId, scopeId, JSON.stringify(devices), nowIso);
}

function buildDeviceList(
  db: Database.Database,
  namespaceId: string,
  scopeId: string,
  nowIso: string,
  headerGetter: (name: string) => string | undefined,
  subjectType: 'teacher' | 'student',
  bindDevice: (deviceId: string | undefined) => string | null,
): { devices: Device[]; unassignedSessionCount: number; currentDeviceId: string | null } {
  ensureOuterSchema(db);
  const ts = nowIso;
  const rawId = headerGetter?.(DEVICE_ID_HEADER)?.trim();
  const rawInfo = headerGetter?.(DEVICE_INFO_HEADER);
  const currentDeviceId = bindDevice(rawId);

  let devices: Device[] | null = null;
  if (rawInfo) {
    try {
      const parsedInfo = deviceRegisterSchema.safeParse(JSON.parse(rawInfo));
      if (parsedInfo.success && parsedInfo.data.deviceId === currentDeviceId) {
        const info = parsedInfo.data;
        const autoName = [info.os, info.browser].filter(Boolean).join(' · ') || '当前浏览器';
        devices = db
          .transaction(() => {
            const current = readStoredDevices(db, namespaceId, scopeId);
            const idx = current.findIndex((d) => d.deviceId === info.deviceId);
            let next: Device[];
            if (idx >= 0) {
              const prev = current[idx]!;
              next = [...current];
              next[idx] = {
                ...prev,
                type: info.type,
                os: info.os ?? prev.os,
                browser: info.browser ?? prev.browser,
                standalone: info.standalone ?? prev.standalone,
                automaticName: autoName,
                displayName: prev.name ?? autoName,
                lastSeenAt: ts,
                activeSessionCount: Math.max(1, prev.activeSessionCount),
              };
            } else {
              next = [
                {
                  deviceId: info.deviceId,
                  type: info.type,
                  os: info.os ?? null,
                  browser: info.browser ?? null,
                  standalone: Boolean(info.standalone),
                  automaticName: autoName,
                  name: null,
                  displayName: autoName,
                  firstSeenAt: ts,
                  lastSeenAt: ts,
                  activeSessionCount: 1,
                },
                ...current,
              ];
            }
            writeStoredDevices(db, namespaceId, scopeId, next, ts);
            return next;
          })
          .immediate();
      }
    } catch {
      /* Ignore malformed device info header. */
    }
  }
  const resolvedDevices = devices ?? readStoredDevices(db, namespaceId, scopeId);

  const counts = z
    .array(z.object({ device_id: z.string().nullable(), count: z.number() }))
    .parse(
      db
        .prepare(
          `SELECT device_id, count(*) AS count FROM host_sessions
           WHERE namespace_id = ? AND subject_id = ? AND subject_type = ? AND expires_at > ? GROUP BY device_id`,
        )
        .all(namespaceId, scopeId, subjectType, nowIso),
    );
  const byDevice = new Map(counts.map((row) => [row.device_id, row.count]));

  return {
    devices: resolvedDevices.map((device) => ({ ...device, activeSessionCount: byDevice.get(device.deviceId) ?? 0 })),
    unassignedSessionCount: byDevice.get(null) ?? 0,
    currentDeviceId,
  };
}

function renameStoredDevice(
  db: Database.Database,
  namespaceId: string,
  scopeId: string,
  deviceId: string,
  rawBody: unknown,
  nowIso: string,
): { ok: true; data: Device } | { ok: false; status: 400 | 404; error: string; message: string } {
  const parsed = deviceRenameSchema.safeParse(rawBody);
  if (!parsed.success) return { ok: false, status: 400, error: 'VALIDATION_ERROR', message: '设备名称格式无效。' };
  ensureOuterSchema(db);
  return db
    .transaction(
      (): { ok: true; data: Device } | { ok: false; status: 404; error: string; message: string } => {
        const devices = readStoredDevices(db, namespaceId, scopeId);
        const idx = devices.findIndex((d) => d.deviceId === deviceId);
        if (idx < 0) return { ok: false, status: 404, error: 'NOT_FOUND', message: '设备记录不存在。' };
        const cur = devices[idx]!;
        const updated: Device = {
          ...cur,
          name: parsed.data.name,
          displayName: parsed.data.name ?? cur.automaticName,
          lastSeenAt: nowIso,
        };
        devices[idx] = updated;
        writeStoredDevices(db, namespaceId, scopeId, devices, nowIso);
        return { ok: true, data: updated };
      },
    )
    .immediate();
}

function mergeStoredDevices(
  db: Database.Database,
  namespaceId: string,
  scopeId: string,
  sourceId: string,
  rawBody: unknown,
  nowIso: string,
  subjectType: 'teacher' | 'student',
): { ok: true; data: Device } | { ok: false; status: 400 | 404; error: string; message: string } {
  const parsed = deviceMergeSchema.safeParse(rawBody);
  if (!parsed.success) return { ok: false, status: 400, error: 'VALIDATION_ERROR', message: '设备合并参数无效。' };
  const targetId = parsed.data.targetDeviceId;
  if (sourceId === targetId) return { ok: false, status: 400, error: 'VALIDATION_ERROR', message: '不能将设备合并到自身。' };
  ensureOuterSchema(db);
  return db
    .transaction(
      (): { ok: true; data: Device } | { ok: false; status: 404; error: string; message: string } => {
        const devices = readStoredDevices(db, namespaceId, scopeId);
        const src = devices.find((d) => d.deviceId === sourceId);
        const dstIdx = devices.findIndex((d) => d.deviceId === targetId);
        if (!src || dstIdx < 0) return { ok: false, status: 404, error: 'NOT_FOUND', message: '待合并的设备记录不存在。' };
        const dst = devices[dstIdx]!;
        const merged: Device = {
          ...dst,
          firstSeenAt: src.firstSeenAt < dst.firstSeenAt ? src.firstSeenAt : dst.firstSeenAt,
          lastSeenAt: src.lastSeenAt > dst.lastSeenAt ? src.lastSeenAt : dst.lastSeenAt,
          activeSessionCount: dst.activeSessionCount + src.activeSessionCount,
        };
        db.prepare(
          'UPDATE host_sessions SET device_id = ? WHERE namespace_id = ? AND subject_id = ? AND subject_type = ? AND device_id = ?',
        ).run(targetId, namespaceId, scopeId, subjectType, sourceId);
        const { count } = z
          .object({ count: z.number() })
          .parse(
            db
              .prepare(
                `SELECT count(*) AS count FROM host_sessions
                 WHERE namespace_id = ? AND subject_id = ? AND subject_type = ? AND device_id = ? AND expires_at > ?`,
              )
              .get(namespaceId, scopeId, subjectType, targetId, nowIso),
          );
        const resultDevice: Device = { ...merged, activeSessionCount: count };
        const next = devices.filter((d) => d.deviceId !== sourceId).map((d) => (d.deviceId === targetId ? resultDevice : d));
        writeStoredDevices(db, namespaceId, scopeId, next, nowIso);
        return { ok: true, data: resultDevice };
      },
    )
    .immediate();
}

function revokeStoredDeviceSessions(
  db: Database.Database,
  namespaceId: string,
  scopeId: string,
  deviceId: string | null,
  nowIso: string,
  subjectType: 'teacher' | 'student',
): { ok: true; data: { revoked: number } } | { ok: false; status: 404; error: string; message: string } {
  ensureOuterSchema(db);
  return db
    .transaction(() => {
      const devices = readStoredDevices(db, namespaceId, scopeId);
      const { changes } = db
        .prepare(
          `DELETE FROM host_sessions
           WHERE namespace_id = ? AND subject_id = ? AND subject_type = ? AND device_id IS ? AND expires_at > ?`,
        )
        .run(namespaceId, scopeId, subjectType, deviceId, nowIso);
      if (deviceId !== null) {
        const next = devices.filter((d) => d.deviceId !== deviceId);
        if (next.length === devices.length && changes === 0) {
          return { ok: false, status: 404, error: 'NOT_FOUND', message: '设备记录不存在。' } as const;
        }
        writeStoredDevices(db, namespaceId, scopeId, next, nowIso);
      }
      return { ok: true, data: { revoked: changes } } as const;
    })
    .immediate();
}

type PortalDeviceAuth =
  | { readonly ok: true; readonly namespaceId: NamespaceId; readonly principalId: PrincipalId; readonly token: string }
  | { readonly ok: false };

type MountPortalDeviceInkDeps = {
  readonly app: Hono;
  readonly portal: 'teacher' | 'student';
  readonly getDb: () => Database.Database;
  readonly sessionStore: Pick<SqliteSessionStore, 'bindDevice'>;
  readonly clock: Clock;
  readonly readJsonBounded: (
    req: Request,
  ) => Promise<
    | { readonly ok: true; readonly data: Record<string, unknown> }
    | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }
  >;
  readonly requireAuth: (c: Context) => PortalDeviceAuth;
};

export function mountPortalDeviceInkRoutes(deps: MountPortalDeviceInkDeps): void {
  const { app, portal, getDb, sessionStore, clock, readJsonBounded, requireAuth } = deps;
  const unauthorizedMessage = portal === 'teacher' ? '未登录教师账号。' : '未登录学生账号。';
  const devicesBase = `/api/${portal}/devices`;
  const inkBase = `/api/${portal}/ink-profiles`;

  app.get(devicesBase, (c) => {
    const auth = requireAuth(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: unauthorizedMessage }, 401);
    return c.json({
      ok: true,
      data: buildDeviceList(
        getDb(),
        auth.namespaceId,
        auth.principalId,
        clock.nowIso(),
        (h) => c.req.header(h),
        portal,
        (id) => sessionStore.bindDevice(auth.token, id),
      ),
    });
  });

  app.post(`${devicesBase}/register`, (c) => {
    const auth = requireAuth(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: unauthorizedMessage }, 401);
    buildDeviceList(
      getDb(),
      auth.namespaceId,
      auth.principalId,
      clock.nowIso(),
      (h) => c.req.header(h),
      portal,
      (id) => sessionStore.bindDevice(auth.token, id),
    );
    return c.json({ ok: true, data: null });
  });

  app.patch(`${devicesBase}/:id`, async (c) => {
    const auth = requireAuth(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: unauthorizedMessage }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const res = renameStoredDevice(getDb(), auth.namespaceId, auth.principalId, c.req.param('id'), body.data, clock.nowIso());
    if (!res.ok) return c.json({ ok: false, error: res.error, message: res.message }, res.status);
    return c.json({ ok: true, data: res.data });
  });

  app.post(`${devicesBase}/:id/merge`, async (c) => {
    const auth = requireAuth(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: unauthorizedMessage }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const res = mergeStoredDevices(
      getDb(),
      auth.namespaceId,
      auth.principalId,
      c.req.param('id'),
      body.data,
      clock.nowIso(),
      portal,
    );
    if (!res.ok) return c.json({ ok: false, error: res.error, message: res.message }, res.status);
    return c.json({ ok: true, data: res.data });
  });

  app.post(`${devicesBase}/:id/revoke-sessions`, (c) => {
    const auth = requireAuth(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: unauthorizedMessage }, 401);
    const res = revokeStoredDeviceSessions(
      getDb(),
      auth.namespaceId,
      auth.principalId,
      c.req.param('id'),
      clock.nowIso(),
      portal,
    );
    if (!res.ok) return c.json({ ok: false, error: res.error, message: res.message }, res.status);
    return c.json({ ok: true, data: res.data });
  });

  app.post(`${devicesBase}/unassigned-sessions/revoke`, (c) => {
    const auth = requireAuth(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: unauthorizedMessage }, 401);
    const res = revokeStoredDeviceSessions(getDb(), auth.namespaceId, auth.principalId, null, clock.nowIso(), portal);
    if (!res.ok) return c.json({ ok: false, error: res.error, message: res.message }, res.status);
    return c.json({ ok: true, data: res.data });
  });

  app.get(inkBase, (c) => {
    const auth = requireAuth(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: unauthorizedMessage }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    if (portal === 'teacher') {
      return c.json({ ok: true, data: getKvPref(db, auth.namespaceId, auth.principalId, 'ink_profiles', { profiles: [] }) });
    }
    const profiles = getKvPref<unknown[]>(db, auth.namespaceId, auth.principalId, 'student_ink_profiles', []);
    return c.json({ ok: true, data: { profiles } });
  });

  app.post(inkBase, async (c) => {
    const auth = requireAuth(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: unauthorizedMessage }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = inkProfileWriteSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '笔迹预设参数无效。' }, 400);
    const db = getDb();
    ensureStageCSchema(db);
    const profile = db
      .transaction(() => {
        const nowIso = clock.nowIso();
        const created = { id: crypto.randomUUID(), ...parsed.data, revision: 1, updatedAt: nowIso };
        if (portal === 'teacher') {
          const cur = getKvPref(db, auth.namespaceId, auth.principalId, 'ink_profiles', { profiles: [] as unknown[] });
          setKvPref(db, auth.namespaceId, auth.principalId, 'ink_profiles', { profiles: [...cur.profiles, created] }, nowIso);
        } else {
          const list = getKvPref<unknown[]>(db, auth.namespaceId, auth.principalId, 'student_ink_profiles', []);
          setKvPref(db, auth.namespaceId, auth.principalId, 'student_ink_profiles', [...list, created], nowIso);
        }
        return created;
      })
      .immediate();
    return c.json({ ok: true, data: profile }, 201);
  });

  app.put(`${inkBase}/:id`, async (c) => {
    const auth = requireAuth(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: unauthorizedMessage }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = inkProfileUpdateSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '笔迹预设参数无效。' }, 400);
    const db = getDb();
    ensureStageCSchema(db);
    const updated = updateInkProfile(db, auth.namespaceId, auth.principalId, portal, c.req.param('id'), parsed.data, clock.nowIso());
    if (updated === 'missing') return c.json({ ok: false, error: 'NOT_FOUND', message: '配置不存在。' }, 404);
    if (updated === 'stale') return c.json({ ok: false, error: 'INK_PROFILE_STALE', message: '配置已在其他页面被修改。' }, 409);
    return c.json({ ok: true, data: updated });
  });

  app.delete(`${inkBase}/:id`, (c) => {
    const auth = requireAuth(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: unauthorizedMessage }, 401);
    const db = getDb();
    ensureStageCSchema(db);
    db.transaction(() => {
      const targetId = c.req.param('id');
      if (portal === 'teacher') {
        const cur = getKvPref<{ profiles: Array<Record<string, unknown>> }>(
          db,
          auth.namespaceId,
          auth.principalId,
          'ink_profiles',
          { profiles: [] },
        );
        setKvPref(
          db,
          auth.namespaceId,
          auth.principalId,
          'ink_profiles',
          { profiles: cur.profiles.filter((p) => p?.['id'] !== targetId) },
          clock.nowIso(),
        );
      } else {
        const list = getKvPref<Array<Record<string, unknown>>>(db, auth.namespaceId, auth.principalId, 'student_ink_profiles', []);
        setKvPref(
          db,
          auth.namespaceId,
          auth.principalId,
          'student_ink_profiles',
          list.filter((p) => p?.['id'] !== targetId),
          clock.nowIso(),
        );
      }
    }).immediate();
    return c.json({ ok: true, data: null });
  });

  app.put(inkBase, async (c) => {
    const auth = requireAuth(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: unauthorizedMessage }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const profiles = Array.isArray(body.data['profiles']) ? body.data['profiles'] : [];
    const db = getDb();
    ensureStageCSchema(db);
    if (!writeInkProfileSnapshot(db, auth.namespaceId, auth.principalId, portal, profiles, clock.nowIso())) {
      return c.json({ ok: false, error: 'INK_PROFILE_STALE', message: '请重新载入后逐项修改配置。' }, 409);
    }
    return c.json({ ok: true, data: { profiles } });
  });
}
