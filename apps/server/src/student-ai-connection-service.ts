import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { Clock, NamespaceId } from '@learning-kernel/core';
import { STUDENT_SESSION_COOKIE } from '@ownclass/plugins';
import {
  AI_MCP_TOKEN_BYTES,
  AI_SHARE_DEFAULT_VALID_HOURS,
  AI_SHARE_MAX_VALID_HOURS,
  aiConnectionCreateRequestSchema,
  aiConnectionModelsRequestSchema,
  aiConnectionPatchRequestSchema,
  aiConnectionProbeRequestSchema,
  aiConnectionPublicSchema,
  aiConnectionVerifyStatusSchema,
  aiImageCapabilitySchema,
  type AiConnectionCreateData,
  type AiConnectionPatchData,
  type AiConnectionProbeData,
  type AiConnectionPublic,
  type AiConnectionTestData,
} from '@tutor/contract';
import { fetchDiagnosticModels, isAllowedHttpsUrl, testDiagnosticModel } from './ai-provider-diagnostics.js';
import { decryptSecret, encryptSecret, readCookieValue } from './host-crypto-primitives.js';
import { ensureStageCSchema, registerInitializedSqliteTables } from './host-stagec-kv.js';
import { computeMcpTokenHash, ensureMcpAuthSchema } from './mcp-auth.js';
import type { SqliteSessionStore } from './sqlite-session-store.js';

const STUDENT_AI_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS host_student_ai_connections (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  label TEXT NOT NULL,
  base_url TEXT NOT NULL,
  model_name TEXT NOT NULL,
  api_key_ciphertext TEXT NOT NULL,
  mcp_token_hash TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hsac_owner ON host_student_ai_connections(namespace_id, student_id);
`;

const studentAiInitializedDbs = new WeakSet<Database.Database>();

export function ensureStudentAiSchema(db: Database.Database): void {
  if (studentAiInitializedDbs.has(db)) {
    return;
  }
  ensureStageCSchema(db);
  db.exec(STUDENT_AI_SCHEMA_SQL);
  ensureMcpAuthSchema(db);
  studentAiInitializedDbs.add(db);
  registerInitializedSqliteTables(db, ['host_student_ai_connections']);
}

const storedAiConnectionMetaSchema = z.object({
  channel: z.enum(['inapp', 'mcp', 'link']).optional(),
  isDefault: z.boolean().optional(),
  defaultValidHours: z.number().int().min(1).max(AI_SHARE_MAX_VALID_HOURS).optional(),
  ttlMinutes: z.number().int().positive().optional(),
  liveContextEnabled: z.boolean().optional(),
  tokenFingerprint: z.string().min(1).optional(),
  keyFingerprint: z.string().min(1).optional(),
  imageCapability: aiImageCapabilitySchema.optional(),
  verifyStatus: aiConnectionVerifyStatusSchema.optional(),
  verifiedAt: z.string().nullable().optional(),
});
type StoredAiConnectionMeta = z.infer<typeof storedAiConnectionMetaSchema>;

const storedAiConnectionRowSchema = z
  .object({
    id: z.uuid(),
    label: z.string(),
    base_url: z.string(),
    model_name: z.string(),
    api_key_ciphertext: z.string(),
    mcp_token_hash: z.string().nullable().optional(),
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
  })
  .strict();
type StoredAiConnectionRow = z.infer<typeof storedAiConnectionRowSchema>;

function readOwnedAiConnection(
  db: Database.Database,
  namespaceId: string,
  studentId: string,
  id: string,
): StoredAiConnectionRow | undefined {
  return storedAiConnectionRowSchema.optional().parse(
    db
      .prepare(
        `SELECT id, label, base_url, model_name, api_key_ciphertext, mcp_token_hash, created_at, updated_at
         FROM host_student_ai_connections WHERE id = ? AND namespace_id = ? AND student_id = ?`,
      )
      .get(id, namespaceId, studentId),
  );
}

function sameDiagnosticBaseUrl(left: string, right: string): boolean {
  if (!isAllowedHttpsUrl(left) || !isAllowedHttpsUrl(right)) return false;
  return new URL(left).href.replace(/\/+$/, '') === new URL(right).href.replace(/\/+$/, '');
}

function storedAiConnectionChannel(
  row: Pick<StoredAiConnectionRow, 'base_url'>,
): AiConnectionPublic['channel'] {
  if (row.base_url === 'channel://mcp') return 'mcp';
  if (row.base_url === 'channel://link') return 'link';
  return 'inapp';
}

function parseStoredAiConnectionMeta(
  row: Pick<StoredAiConnectionRow, 'base_url' | 'label' | 'model_name'>,
): StoredAiConnectionMeta {
  const encoded = storedAiConnectionChannel(row) === 'inapp' ? row.label : row.model_name;
  try {
    const parsedJson: unknown = JSON.parse(encoded);
    const parsed = storedAiConnectionMetaSchema.safeParse(parsedJson);
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function defaultValidHoursFromMeta(meta: StoredAiConnectionMeta): number {
  if (meta.defaultValidHours !== undefined) return meta.defaultValidHours;
  if (meta.ttlMinutes !== undefined) {
    return Math.max(1, Math.min(AI_SHARE_MAX_VALID_HOURS, Math.ceil(meta.ttlMinutes / 60)));
  }
  return AI_SHARE_DEFAULT_VALID_HOURS;
}

function projectStoredAiConnection(row: StoredAiConnectionRow): AiConnectionPublic {
  const channel = storedAiConnectionChannel(row);
  const meta = parseStoredAiConnectionMeta(row);
  if (channel === 'mcp') {
    return aiConnectionPublicSchema.parse({
      id: row.id,
      channel,
      tokenFingerprint: meta.tokenFingerprint ?? '********',
      liveContextEnabled: meta.liveContextEnabled ?? false,
      isDefault: meta.isDefault ?? false,
      verifyStatus: meta.verifyStatus ?? 'unverified',
      verifiedAt: meta.verifiedAt ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
  if (channel === 'link') {
    return aiConnectionPublicSchema.parse({
      id: row.id,
      channel,
      defaultValidHours: defaultValidHoursFromMeta(meta),
      isDefault: meta.isDefault ?? false,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
  return aiConnectionPublicSchema.parse({
    id: row.id,
    channel,
    baseUrl: row.base_url,
    model: row.model_name,
    keyFingerprint: meta.keyFingerprint ?? '********',
    imageCapability: meta.imageCapability ?? 'unknown',
    isDefault: meta.isDefault ?? false,
    verifyStatus: meta.verifyStatus ?? 'unverified',
    verifiedAt: meta.verifiedAt ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function clearDefaultStudentAiConnections(
  db: Database.Database,
  namespaceId: string,
  studentId: string,
  exceptId: string,
  nowIso: string,
): void {
  const rows = storedAiConnectionRowSchema.array().parse(
    db
      .prepare(
        `SELECT id, label, base_url, model_name, api_key_ciphertext, mcp_token_hash, created_at, updated_at
         FROM host_student_ai_connections
         WHERE namespace_id = ? AND student_id = ? AND id <> ?`,
      )
      .all(namespaceId, studentId, exceptId),
  );
  const updateInapp = db.prepare(
    'UPDATE host_student_ai_connections SET label = ?, updated_at = ? WHERE id = ? AND namespace_id = ? AND student_id = ?',
  );
  const updateChannel = db.prepare(
    'UPDATE host_student_ai_connections SET model_name = ?, updated_at = ? WHERE id = ? AND namespace_id = ? AND student_id = ?',
  );
  for (const row of rows) {
    const meta = parseStoredAiConnectionMeta(row);
    if (meta.isDefault !== true) continue;
    const nextMeta = JSON.stringify({
      ...meta,
      channel: storedAiConnectionChannel(row),
      isDefault: false,
    });
    if (storedAiConnectionChannel(row) === 'inapp') {
      updateInapp.run(nextMeta, nowIso, row.id, namespaceId, studentId);
    } else {
      updateChannel.run(nextMeta, nowIso, row.id, namespaceId, studentId);
    }
  }
}

export function listDecryptedStudentAiConnections(
  db: Database.Database,
  namespaceId: string,
  studentId: string,
): AiConnectionPublic[] {
  ensureStudentAiSchema(db);
  const rows = storedAiConnectionRowSchema.array().parse(
    db
      .prepare(
        `SELECT id, label, base_url, model_name, api_key_ciphertext, mcp_token_hash, created_at, updated_at
         FROM host_student_ai_connections
         WHERE namespace_id = ? AND student_id = ?
         ORDER BY created_at DESC`,
      )
      .all(namespaceId, studentId),
  );
  return rows.map(projectStoredAiConnection);
}

type MountStudentAiConnectionDeps = {
  readonly app: Hono;
  readonly getDb: () => Database.Database;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly readJsonBounded: (
    req: Request,
  ) => Promise<
    | { readonly ok: true; readonly data: Record<string, unknown> }
    | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }
  >;
};

export function mountStudentAiConnectionRoutes(deps: MountStudentAiConnectionDeps): void {
  const { app, getDb, sessionStore, clock, readJsonBounded } = deps;

  const requireStudent = (c: { req: { header: (name: string) => string | undefined } }) => {
    const token = readCookieValue(c.req.header('cookie'), STUDENT_SESSION_COOKIE);
    if (!token) return null;
    const sess = sessionStore.findByToken(token, clock.nowIso());
    if (!sess || sess.subjectType !== 'student') return null;
    return { principalId: sess.subjectId, namespaceId: sess.namespaceId as NamespaceId };
  };

  const connectionsPath = '/api/student/ai/connections';

  app.post(connectionsPath, async (c) => {
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = aiConnectionCreateRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '连接参数无效。' },
        400,
      );
    }
    if (parsed.data.channel === 'inapp' && !isAllowedHttpsUrl(parsed.data.baseUrl)) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: 'baseUrl must be a public https:// URL.' },
        400,
      );
    }

    const db = getDb();
    ensureStudentAiSchema(db);
    const id = crypto.randomUUID();
    const nowIso = clock.nowIso();
    const isDefault = parsed.data.isDefault ?? false;
    let storedRow: StoredAiConnectionRow;
    let credential: AiConnectionCreateData['credential'] = null;

    switch (parsed.data.channel) {
      case 'inapp': {
        const keyFingerprint = crypto
          .createHash('sha256')
          .update(parsed.data.apiKey)
          .digest('hex')
          .slice(0, 8);
        storedRow = {
          id,
          label: JSON.stringify({
            channel: 'inapp',
            keyFingerprint,
            imageCapability: parsed.data.imageCapability ?? 'unknown',
            isDefault,
            verifyStatus: 'unverified',
            verifiedAt: null,
          }),
          base_url: parsed.data.baseUrl,
          model_name: parsed.data.model,
          api_key_ciphertext: encryptSecret(parsed.data.apiKey),
          mcp_token_hash: null,
          created_at: nowIso,
          updated_at: nowIso,
        };
        break;
      }
      case 'mcp': {
        const token = `stai_${crypto.randomBytes(AI_MCP_TOKEN_BYTES).toString('base64url')}`;
        storedRow = {
          id,
          label: 'mcp',
          base_url: 'channel://mcp',
          model_name: JSON.stringify({
            channel: 'mcp',
            tokenFingerprint: crypto.createHash('sha256').update(token).digest('hex').slice(0, 8),
            liveContextEnabled: false,
            isDefault,
            verifyStatus: 'unverified',
            verifiedAt: null,
          }),
          api_key_ciphertext: encryptSecret(token),
          mcp_token_hash: computeMcpTokenHash(token),
          created_at: nowIso,
          updated_at: nowIso,
        };
        credential = { token };
        break;
      }
      case 'link': {
        storedRow = {
          id,
          label: 'link',
          base_url: 'channel://link',
          model_name: JSON.stringify({
            channel: 'link',
            defaultValidHours: parsed.data.defaultValidHours ?? AI_SHARE_DEFAULT_VALID_HOURS,
            isDefault,
          }),
          api_key_ciphertext: '',
          mcp_token_hash: null,
          created_at: nowIso,
          updated_at: nowIso,
        };
        break;
      }
      default: {
        const _exhaustive: never = parsed.data;
        throw new Error(`Unsupported AI connection request: ${String(_exhaustive)}`);
      }
    }

    db.transaction(() => {
      if (isDefault) {
        clearDefaultStudentAiConnections(db, auth.namespaceId, auth.principalId, id, nowIso);
      }
      db.prepare(
        `INSERT INTO host_student_ai_connections
         (id, namespace_id, student_id, label, base_url, model_name, api_key_ciphertext, mcp_token_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        storedRow.id,
        auth.namespaceId,
        auth.principalId,
        storedRow.label,
        storedRow.base_url,
        storedRow.model_name,
        storedRow.api_key_ciphertext,
        storedRow.mcp_token_hash ?? null,
        storedRow.created_at,
        storedRow.updated_at,
      );
    }).immediate();

    const data: AiConnectionCreateData = {
      connection: projectStoredAiConnection(storedRow),
      credential,
    };
    return c.json({ ok: true, data }, 201);
  });

  app.post(`${connectionsPath}/:id/test`, async (c) => {
    c.header('Cache-Control', 'no-store');
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '连接 ID 无效。' }, 400);
    const db = getDb();
    ensureStudentAiSchema(db);
    const row = readOwnedAiConnection(db, auth.namespaceId, auth.principalId, id.data);
    if (!row) return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 连接不存在。' }, 404);
    if (storedAiConnectionChannel(row) !== 'inapp') {
      return c.json({ ok: false, error: 'AI_CONNECTION_INVALID', message: '只支持测试页内 AI 连接。' }, 400);
    }

    const apiKey = decryptSecret(row.api_key_ciphertext);
    const verified = apiKey !== null && (await testDiagnosticModel(row.base_url, apiKey, row.model_name));
    const testedAt = clock.nowIso();
    const data: AiConnectionTestData =
      apiKey === null
        ? { verifyStatus: 'needs_rekey', verifiedAt: null, message: '请重新保存 API Key 后再测试。' }
        : verified
          ? { verifyStatus: 'verified', verifiedAt: testedAt, message: '连接成功，已收到模型回复。' }
          : { verifyStatus: 'failed', verifiedAt: null, message: '连接失败，请检查接口地址、密钥和模型。' };

    const applied = db
      .transaction(() => {
        const current = readOwnedAiConnection(db, auth.namespaceId, auth.principalId, id.data);
        if (!current) return 'missing';
        const meta = parseStoredAiConnectionMeta(current);
        if (
          current.base_url !== row.base_url ||
          current.model_name !== row.model_name ||
          current.api_key_ciphertext !== row.api_key_ciphertext ||
          meta.imageCapability !== parseStoredAiConnectionMeta(row).imageCapability
        ) {
          return 'changed';
        }
        db.prepare(
          `UPDATE host_student_ai_connections SET label = ?, updated_at = ?
           WHERE id = ? AND namespace_id = ? AND student_id = ?`,
        ).run(
          JSON.stringify({ ...meta, verifyStatus: data.verifyStatus, verifiedAt: data.verifiedAt }),
          testedAt,
          id.data,
          auth.namespaceId,
          auth.principalId,
        );
        return 'saved';
      })
      .immediate();
    if (applied === 'missing') return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 连接不存在。' }, 404);
    if (applied === 'changed') {
      return c.json({ ok: false, error: 'CONCURRENCY_CONFLICT', message: '测试期间配置已更改，请重新测试。' }, 409);
    }
    return c.json({ ok: true, data });
  });

  const draftDiagnostic = (probe: boolean) => async (c: Context) => {
    c.header('Cache-Control', 'no-store');
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = (probe ? aiConnectionProbeRequestSchema : aiConnectionModelsRequestSchema).safeParse(body.data);
    if (!parsed.success || !isAllowedHttpsUrl(parsed.data.baseUrl)) {
      return c.json({ ok: false, error: 'AI_CONNECTION_INVALID', message: '请填写公开 HTTPS 接口和有效的连接配置。' }, 400);
    }

    const input = parsed.data;
    let apiKey = input.apiKey;
    if (input.connectionId !== undefined) {
      const db = getDb();
      ensureStudentAiSchema(db);
      const row = readOwnedAiConnection(db, auth.namespaceId, auth.principalId, input.connectionId);
      if (!row) return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 连接不存在。' }, 404);
      if (storedAiConnectionChannel(row) !== 'inapp') {
        return c.json({ ok: false, error: 'AI_CONNECTION_INVALID', message: '请选择页内 AI 连接。' }, 400);
      }
      if (apiKey === undefined && sameDiagnosticBaseUrl(input.baseUrl, row.base_url)) {
        apiKey = decryptSecret(row.api_key_ciphertext) ?? undefined;
      }
    }
    if (apiKey === undefined) {
      return c.json({ ok: false, error: 'AI_CONNECTION_INVALID', message: '请重新填写此接口地址的 API Key。' }, 400);
    }

    if ('model' in input && typeof input.model === 'string') {
      const start = performance.now();
      const verified = await testDiagnosticModel(input.baseUrl, apiKey, input.model);
      const data: AiConnectionProbeData = {
        verifyStatus: verified ? 'verified' : 'failed',
        verifiedAt: verified ? clock.nowIso() : null,
        message: verified ? '已收到模型回复，当前配置尚未保存。' : '连接失败，请检查接口地址、密钥和模型。',
        durationMs: Math.max(0, Math.floor(performance.now() - start)),
      };
      return c.json({ ok: true, data });
    }

    try {
      const models = await fetchDiagnosticModels(input.baseUrl, apiKey);
      return c.json({ ok: true, data: { models, fetchedAt: clock.nowIso() } });
    } catch {
      return c.json({ ok: false, error: 'AI_OUTBOUND_FAILED', message: '无法读取模型列表，请检查接口地址和密钥。' }, 502);
    }
  };
  app.post(`${connectionsPath}/models`, draftDiagnostic(false));
  app.post(`${connectionsPath}/probe`, draftDiagnostic(true));

  app.patch(`${connectionsPath}/:id`, async (c) => {
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = aiConnectionPatchRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '连接参数无效。' },
        400,
      );
    }

    const db = getDb();
    ensureStudentAiSchema(db);
    const targetId = c.req.param('id');
    type PatchOutcome =
      | { readonly ok: true; readonly data: AiConnectionPatchData }
      | { readonly ok: false; readonly status: 400 | 404; readonly error: string; readonly message: string };

    const outcome = db
      .transaction((): PatchOutcome => {
        const row = readOwnedAiConnection(db, auth.namespaceId, auth.principalId, targetId);
        if (!row) {
          return { ok: false, status: 404, error: 'NOT_FOUND', message: 'AI 连接不存在。' };
        }
        const storedChannel = storedAiConnectionChannel(row);
        if (parsed.data.channel !== storedChannel) {
          return { ok: false, status: 400, error: 'VALIDATION_ERROR', message: '连接类型不可修改。' };
        }

        const currentMeta = parseStoredAiConnectionMeta(row);
        const nowIso = clock.nowIso();
        let nextRow: StoredAiConnectionRow;
        let credential: AiConnectionPatchData['credential'] = null;

        switch (parsed.data.channel) {
          case 'inapp': {
            const baseUrl = parsed.data.baseUrl ?? row.base_url;
            if (!isAllowedHttpsUrl(baseUrl)) {
              return {
                ok: false,
                status: 400,
                error: 'VALIDATION_ERROR',
                message: 'baseUrl must be a public https:// URL.',
              };
            }
            if (
              parsed.data.baseUrl !== undefined &&
              !sameDiagnosticBaseUrl(baseUrl, row.base_url) &&
              parsed.data.apiKey === undefined
            ) {
              return {
                ok: false,
                status: 400,
                error: 'AI_CONNECTION_INVALID',
                message: '接口地址已更改，请重新填写 API Key。',
              };
            }
            const model = parsed.data.model ?? row.model_name;
            const imageCapability = parsed.data.imageCapability ?? currentMeta.imageCapability ?? 'unknown';
            const isDefault = parsed.data.isDefault ?? currentMeta.isDefault ?? false;
            const connectionChanged =
              baseUrl !== row.base_url ||
              model !== row.model_name ||
              parsed.data.apiKey !== undefined ||
              imageCapability !== (currentMeta.imageCapability ?? 'unknown');
            const keyFingerprint =
              parsed.data.apiKey === undefined
                ? currentMeta.keyFingerprint ?? '********'
                : crypto.createHash('sha256').update(parsed.data.apiKey).digest('hex').slice(0, 8);
            nextRow = {
              ...row,
              label: JSON.stringify({
                channel: 'inapp',
                keyFingerprint,
                imageCapability,
                isDefault,
                verifyStatus: connectionChanged ? 'unverified' : currentMeta.verifyStatus ?? 'unverified',
                verifiedAt: connectionChanged ? null : currentMeta.verifiedAt ?? null,
              }),
              base_url: baseUrl,
              model_name: model,
              api_key_ciphertext:
                parsed.data.apiKey === undefined ? row.api_key_ciphertext : encryptSecret(parsed.data.apiKey),
              mcp_token_hash: null,
              updated_at: nowIso,
            };
            break;
          }
          case 'mcp': {
            const resetToken = parsed.data.resetToken === true;
            const token = resetToken
              ? `stai_${crypto.randomBytes(AI_MCP_TOKEN_BYTES).toString('base64url')}`
              : null;
            nextRow = {
              ...row,
              model_name: JSON.stringify({
                channel: 'mcp',
                tokenFingerprint:
                  token === null
                    ? currentMeta.tokenFingerprint ?? '********'
                    : crypto.createHash('sha256').update(token).digest('hex').slice(0, 8),
                liveContextEnabled: parsed.data.liveContextEnabled ?? currentMeta.liveContextEnabled ?? false,
                isDefault: parsed.data.isDefault ?? currentMeta.isDefault ?? false,
                verifyStatus: resetToken ? 'unverified' : currentMeta.verifyStatus ?? 'unverified',
                verifiedAt: resetToken ? null : currentMeta.verifiedAt ?? null,
              }),
              api_key_ciphertext: token === null ? row.api_key_ciphertext : encryptSecret(token),
              mcp_token_hash:
                token === null ? row.mcp_token_hash ?? null : computeMcpTokenHash(token),
              updated_at: nowIso,
            };
            if (token !== null) credential = { token };
            break;
          }
          case 'link': {
            nextRow = {
              ...row,
              model_name: JSON.stringify({
                channel: 'link',
                defaultValidHours: parsed.data.defaultValidHours ?? defaultValidHoursFromMeta(currentMeta),
                isDefault: parsed.data.isDefault ?? currentMeta.isDefault ?? false,
              }),
              mcp_token_hash: null,
              updated_at: nowIso,
            };
            break;
          }
          default: {
            const _exhaustive: never = parsed.data;
            throw new Error(`Unsupported AI connection patch: ${String(_exhaustive)}`);
          }
        }

        if (parseStoredAiConnectionMeta(nextRow).isDefault === true) {
          clearDefaultStudentAiConnections(db, auth.namespaceId, auth.principalId, nextRow.id, nowIso);
        }
        db.prepare(
          `UPDATE host_student_ai_connections
           SET label = ?, base_url = ?, model_name = ?, api_key_ciphertext = ?, mcp_token_hash = ?, updated_at = ?
           WHERE id = ? AND namespace_id = ? AND student_id = ?`,
        ).run(
          nextRow.label,
          nextRow.base_url,
          nextRow.model_name,
          nextRow.api_key_ciphertext,
          nextRow.mcp_token_hash ?? null,
          nextRow.updated_at,
          nextRow.id,
          auth.namespaceId,
          auth.principalId,
        );
        return {
          ok: true,
          data: {
            connection: projectStoredAiConnection(nextRow),
            credential,
          },
        };
      })
      .immediate();

    if (!outcome.ok) {
      return c.json({ ok: false, error: outcome.error, message: outcome.message }, outcome.status);
    }
    return c.json({ ok: true, data: outcome.data });
  });

  app.delete(`${connectionsPath}/:id`, (c) => {
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '连接 ID 无效。' }, 400);
    }
    const db = getDb();
    ensureStudentAiSchema(db);
    const deleted = db
      .prepare('DELETE FROM host_student_ai_connections WHERE id = ? AND namespace_id = ? AND student_id = ?')
      .run(id.data, auth.namespaceId, auth.principalId);
    if (deleted.changes === 0) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 连接不存在。' }, 404);
    }
    return c.json({ ok: true, data: { id: id.data } });
  });
}
