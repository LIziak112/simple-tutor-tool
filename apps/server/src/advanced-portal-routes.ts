/**
 * Stage C Item 4: Advanced Outer Business Routes on Hono v3 + SQLite
 *
 * Covers:
 * - Student AI Connections (SSRF-guarded HTTPS + AES-256-GCM at rest + masked on read) & Async Task Queue
 * - Tenant-Isolated Attachments (bounded PDF/docx upload, authorized file download, legacy adapter)
 * - Learning-Pack / CSV Export (with CSV formula-injection neutralization)
 * - Multi-Teacher Admin Console (`/api/admin/overview`, `/api/admin/teachers/*`, `/api/admin/settings`)
 */
import crypto from 'node:crypto';
import { HostAttachmentService, ensureHostAttachmentSchema } from './host-attachment-service.js';
import { mountHostAttachmentRoutes } from './host-attachment-routes.js';
import type Database from 'better-sqlite3';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { ActorContext, ActorOpaqueId, Clock, NamespaceId, PrincipalId } from '@learning-kernel/core';
import type { SqliteAuthorityStore } from '@ownclass/authority-store';
import type { SqliteCognitiveStore } from '@ownclass/cognitive-core';
import {
  AI_MCP_TOKEN_BYTES,
  AI_SHARE_DEFAULT_VALID_HOURS,
  AI_SHARE_MAX_VALID_HOURS,
  adminTeacherCreateRequestSchema,
  adminTeacherListQuerySchema,
  adminTeacherResetPasswordRequestSchema,
  adminTeacherUpdateRequestSchema,
  type AdminTeacherSummary,
  aiConnectionCreateRequestSchema,
  aiConnectionModelsRequestSchema,
  aiConnectionProbeRequestSchema,
  aiConnectionPatchRequestSchema,
  aiConnectionPublicSchema,
  aiConnectionVerifyStatusSchema,
  aiImageCapabilitySchema,
  learningPackExportRequestSchema,
  type AiConnectionCreateData,
  type AiConnectionPatchData,
  type AiConnectionProbeData,
  type AiConnectionTestData,
  type AiConnectionPublic,
} from '@tutor/contract';
import {
  STUDENT_SESSION_COOKIE,
  TEACHER_SESSION_COOKIE,
  type RestartableOwnClassKernel,
} from '@ownclass/plugins';
import { SharedContentService } from './shared-content-service.js';
import { mountAdminSharedRoutes } from './shared-content-routes.js';
import { prepareLearningPack } from './learning-pack-export.js';
import { createLearningPackZip } from './learning-pack-zip.js';
import { publicHostId } from './contract-dto-builders.js';
import { hashHostPassword } from './password-auth.js';
import type { SqliteSessionStore } from './sqlite-session-store.js';
import { ensureStageCSchema } from './teacher-portal-routes.js';
import { fetchDiagnosticModels, isAllowedHttpsUrl, testDiagnosticModel } from './ai-provider-diagnostics.js';

export { isAllowedHttpsUrl } from './ai-provider-diagnostics.js';

export const ADVANCED_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS host_student_ai_connections (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  label TEXT NOT NULL,
  base_url TEXT NOT NULL,
  model_name TEXT NOT NULL,
  api_key_ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hsac_owner ON host_student_ai_connections(namespace_id, student_id);

CREATE TABLE IF NOT EXISTS host_student_ai_tasks (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  connection_id TEXT,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  result_text TEXT NOT NULL DEFAULT '',
  opened_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hsat_owner ON host_student_ai_tasks(namespace_id, student_id);

CREATE TABLE IF NOT EXISTS host_attachments (
  id TEXT PRIMARY KEY,
  namespace_id TEXT NOT NULL,
  course_id TEXT,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  storage_rel_path TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hatt_ns ON host_attachments(namespace_id);

CREATE TABLE IF NOT EXISTS host_admin_accounts (
      account_id TEXT PRIMARY KEY,
      granted_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS host_disabled_accounts (
  account_id TEXT PRIMARY KEY,
  disabled_at TEXT NOT NULL
);
`;

export function ensureAdvancedSchema(db: Database.Database): void {
  ensureStageCSchema(db);
  db.exec(ADVANCED_SCHEMA_SQL);
  ensureHostAttachmentSchema(db);
}

const EPHEMERAL_DEV_SECRET = crypto.randomBytes(32).toString('hex');

export function getSecretMaterialForBackup(): string {
  const envKey = process.env['OWNCLASS_SECRET_KEY'];
  if (process.env['NODE_ENV'] === 'production' && (!envKey || envKey.length < 32)) {
    throw new Error('OWNCLASS_SECRET_KEY must be set (>= 32 chars) in production.');
  }
  return envKey && envKey.length >= 16 ? envKey : EPHEMERAL_DEV_SECRET;
}

function deriveSecretKey(): Buffer {
  const ikm = getSecretMaterialForBackup();
  return Buffer.from(crypto.hkdfSync('sha256', ikm, 'ownclass-v3-ai-secret-salt', 'student-ai-api-key-v1', 32));
}

export function encryptSecret(plaintext: string): string {
  const key = deriveSecretKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptSecret(encoded: string): string | null {
  const parts = encoded.split('.');
  if (parts.length !== 3) return null;
  try {
    const key = deriveSecretKey();
    const iv = Buffer.from(parts[0]!, 'base64url');
    const tag = Buffer.from(parts[1]!, 'base64url');
    const ciphertext = Buffer.from(parts[2]!, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function readCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Neutralizes Excel/Sheets CSV formula injection (=, +, -, @, tab, CR). */
export function escapeCsvCell(raw: string | number): string {
  const s = String(raw);
  const safe = /^[\t\r\n]|^\s*[=+\-@]/.test(s) ? `'${s}` : s;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

const storedAiConnectionMetaSchema = z
  .object({
    channel: z.enum(['inapp', 'mcp', 'link']).optional(),
    isDefault: z.boolean().optional(),
    defaultValidHours: z.number().int().min(1).max(AI_SHARE_MAX_VALID_HOURS).optional(),
    // Backward-compatible read of the pre-contract link preference.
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
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
  })
  .strict();
type StoredAiConnectionRow = z.infer<typeof storedAiConnectionRowSchema>;

function readOwnedAiConnection(
  db: Database.Database, namespaceId: string, studentId: string, id: string,
): StoredAiConnectionRow | undefined {
  return storedAiConnectionRowSchema.optional().parse(db.prepare(
    `SELECT id, label, base_url, model_name, api_key_ciphertext, created_at, updated_at
     FROM host_student_ai_connections WHERE id = ? AND namespace_id = ? AND student_id = ?`,
  ).get(id, namespaceId, studentId));
}

function sameDiagnosticBaseUrl(left: string, right: string): boolean {
  if (!isAllowedHttpsUrl(left) || !isAllowedHttpsUrl(right)) return false;
  return new URL(left).href.replace(/\/+$/, '') === new URL(right).href.replace(/\/+$/, '');
}

function storedAiConnectionChannel(
  row: Pick<StoredAiConnectionRow, 'base_url'>
): AiConnectionPublic['channel'] {
  if (row.base_url === 'channel://mcp') return 'mcp';
  if (row.base_url === 'channel://link') return 'link';
  return 'inapp';
}

function parseStoredAiConnectionMeta(
  row: Pick<StoredAiConnectionRow, 'base_url' | 'label' | 'model_name'>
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
  nowIso: string
): void {
  const rows = storedAiConnectionRowSchema.array().parse(
    db
      .prepare(
        `SELECT id, label, base_url, model_name, api_key_ciphertext, created_at, updated_at
         FROM host_student_ai_connections
         WHERE namespace_id = ? AND student_id = ? AND id <> ?`
      )
      .all(namespaceId, studentId, exceptId)
  );
  const updateInapp = db.prepare(
    'UPDATE host_student_ai_connections SET label = ?, updated_at = ? WHERE id = ? AND namespace_id = ? AND student_id = ?'
  );
  const updateChannel = db.prepare(
    'UPDATE host_student_ai_connections SET model_name = ?, updated_at = ? WHERE id = ? AND namespace_id = ? AND student_id = ?'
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

const createAiTaskSchema = z.object({
  connectionId: z.string().max(128).optional().nullable(),
  prompt: z.string().trim().min(1).max(4000),
});

const adminSettingsPatchSchema = z.object({
  allowRegistration: z.boolean().optional(),
  personalInviteCode: z.string().max(64).optional().nullable(),
});

export interface MountAdvancedPortalDeps {
  readonly app: Hono;
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly blobDir: string;
  readonly sharedDir?: string;
  readonly adminPrincipalIds: ReadonlySet<string>;
  readonly readJsonBounded: (
    req: Request
  ) => Promise<{ readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }>;
  readonly cognitiveStore?: SqliteCognitiveStore;
  readonly authorityStore?: SqliteAuthorityStore;
  readonly resolveActorOpaqueId?: (actor: ActorContext) => ActorOpaqueId;
}

export function mountAdvancedPortalRoutes(deps: MountAdvancedPortalDeps): void {
  const { app, getDb, handle, sessionStore, clock, blobDir, adminPrincipalIds, readJsonBounded, cognitiveStore, authorityStore, resolveActorOpaqueId } = deps;
  const studentActorOpaqueId = (namespaceId: NamespaceId, principalId: string): ActorOpaqueId => {
    if (resolveActorOpaqueId) {
      return resolveActorOpaqueId({
        namespaceId,
        principalId: principalId as PrincipalId,
        principalKind: 'human',
        auditPurpose: 'student_ai',
        hostMeta: { role: 'student' },
      });
    }
    return principalId as ActorOpaqueId;
  };
  ensureAdvancedSchema(getDb());

  const attachments = new HostAttachmentService(getDb, clock, blobDir);
  mountHostAttachmentRoutes({ app, attachments, sessionStore, clock });

  const requireTeacher = (c: { req: { header: (name: string) => string | undefined } }) => {
    const token = readCookieValue(c.req.header('cookie'), TEACHER_SESSION_COOKIE);
    if (!token) return null;
    const sess = sessionStore.findByToken(token, clock.nowIso());
    if (!sess || sess.subjectType !== 'teacher') return null;
    return { principalId: sess.subjectId, namespaceId: sess.namespaceId as NamespaceId };
  };

  const requireStudent = (c: { req: { header: (name: string) => string | undefined } }) => {
    const token = readCookieValue(c.req.header('cookie'), STUDENT_SESSION_COOKIE);
    if (!token) return null;
    const sess = sessionStore.findByToken(token, clock.nowIso());
    if (!sess || sess.subjectType !== 'student') return null;
    return { principalId: sess.subjectId, namespaceId: sess.namespaceId as NamespaceId };
  };

  const isAdminPrincipal = (accountId: string): boolean => {
    if (adminPrincipalIds.has(accountId)) return true;
    const db = getDb();
    ensureAdvancedSchema(db);
    return Boolean(db.prepare('SELECT 1 FROM host_admin_accounts WHERE account_id = ?').get(accountId));
  };

  const requireAdmin = (c: { req: { header: (name: string) => string | undefined } }) => {
    const t = requireTeacher(c);
    if (!t) return null;
    if (!isAdminPrincipal(t.principalId)) return null;
    return t;
  };

  // ==================== 1. Student AI Connections & Async Task Queue ====================
  app.post('/api/student/ai/connections', async (c) => {
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = aiConnectionCreateRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '连接参数无效。' },
        400
      );
    }
    if (parsed.data.channel === 'inapp' && !isAllowedHttpsUrl(parsed.data.baseUrl)) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: 'baseUrl must be a public https:// URL.' },
        400
      );
    }

    const db = getDb();
    ensureAdvancedSchema(db);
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

    if (isDefault) {
      clearDefaultStudentAiConnections(db, auth.namespaceId, auth.principalId, id, nowIso);
    }
    db.prepare(
      `INSERT INTO host_student_ai_connections
       (id, namespace_id, student_id, label, base_url, model_name, api_key_ciphertext, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      storedRow.id,
      auth.namespaceId,
      auth.principalId,
      storedRow.label,
      storedRow.base_url,
      storedRow.model_name,
      storedRow.api_key_ciphertext,
      storedRow.created_at,
      storedRow.updated_at
    );
    const data: AiConnectionCreateData = {
      connection: projectStoredAiConnection(storedRow),
      credential,
    };
    return c.json({ ok: true, data }, 201);
  });

  const connectionsPath = '/api/student/ai/connections';
  app.post(`${connectionsPath}/:id/test`, async (c) => {
    c.header('Cache-Control', 'no-store');
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '连接 ID 无效。' }, 400);
    const row = readOwnedAiConnection(getDb(), auth.namespaceId, auth.principalId, id.data);
    if (!row) return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 连接不存在。' }, 404);
    if (storedAiConnectionChannel(row) !== 'inapp') {
      return c.json({ ok: false, error: 'AI_CONNECTION_INVALID', message: '只支持测试页内 AI 连接。' }, 400);
    }

    const apiKey = decryptSecret(row.api_key_ciphertext);
    const verified = apiKey !== null && await testDiagnosticModel(row.base_url, apiKey, row.model_name);
    const testedAt = clock.nowIso();
    const data: AiConnectionTestData = apiKey === null
      ? { verifyStatus: 'needs_rekey', verifiedAt: null, message: '请重新保存 API Key 后再测试。' }
      : verified
        ? { verifyStatus: 'verified', verifiedAt: testedAt, message: '连接成功，已收到模型回复。' }
        : { verifyStatus: 'failed', verifiedAt: null, message: '连接失败，请检查接口地址、密钥和模型。' };

    const db = getDb();
    const applied = db.transaction(() => {
      const current = readOwnedAiConnection(db, auth.namespaceId, auth.principalId, id.data);
      if (!current) return 'missing';
      const meta = parseStoredAiConnectionMeta(current);
      if (current.base_url !== row.base_url || current.model_name !== row.model_name ||
          current.api_key_ciphertext !== row.api_key_ciphertext ||
          meta.imageCapability !== parseStoredAiConnectionMeta(row).imageCapability) {
        return 'changed';
      }
      db.prepare(
        `UPDATE host_student_ai_connections SET label = ?, updated_at = ?
         WHERE id = ? AND namespace_id = ? AND student_id = ?`,
      ).run(
        JSON.stringify({ ...meta, verifyStatus: data.verifyStatus, verifiedAt: data.verifiedAt }),
        testedAt, id.data, auth.namespaceId, auth.principalId,
      );
      return 'saved';
    }).immediate();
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
      const row = readOwnedAiConnection(getDb(), auth.namespaceId, auth.principalId, input.connectionId);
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

  app.patch('/api/student/ai/connections/:id', async (c) => {
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = aiConnectionPatchRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json(
        { ok: false, error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '连接参数无效。' },
        400
      );
    }

    const db = getDb();
    ensureAdvancedSchema(db);
    const row = readOwnedAiConnection(db, auth.namespaceId, auth.principalId, c.req.param('id'));
    if (!row) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 连接不存在。' }, 404);
    }
    const storedChannel = storedAiConnectionChannel(row);
    if (parsed.data.channel !== storedChannel) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '连接类型不可修改。' }, 400);
    }

    const currentMeta = parseStoredAiConnectionMeta(row);
    const nowIso = clock.nowIso();
    let nextRow: StoredAiConnectionRow;
    let credential: AiConnectionPatchData['credential'] = null;

    switch (parsed.data.channel) {
      case 'inapp': {
        const baseUrl = parsed.data.baseUrl ?? row.base_url;
        if (!isAllowedHttpsUrl(baseUrl)) {
          return c.json(
            { ok: false, error: 'VALIDATION_ERROR', message: 'baseUrl must be a public https:// URL.' },
            400
          );
        }
        if (parsed.data.baseUrl !== undefined && !sameDiagnosticBaseUrl(baseUrl, row.base_url) && parsed.data.apiKey === undefined) {
          return c.json({ ok: false, error: 'AI_CONNECTION_INVALID', message: '接口地址已更改，请重新填写 API Key。' }, 400);
        }
        const model = parsed.data.model ?? row.model_name;
        const imageCapability = parsed.data.imageCapability ?? currentMeta.imageCapability ?? 'unknown';
        const isDefault = parsed.data.isDefault ?? currentMeta.isDefault ?? false;
        const connectionChanged =
          baseUrl !== row.base_url ||
          model !== row.model_name ||
          parsed.data.apiKey !== undefined ||
          imageCapability !== (currentMeta.imageCapability ?? 'unknown');
        const keyFingerprint = parsed.data.apiKey === undefined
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
            parsed.data.apiKey === undefined
              ? row.api_key_ciphertext
              : encryptSecret(parsed.data.apiKey),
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
            liveContextEnabled:
              parsed.data.liveContextEnabled ?? currentMeta.liveContextEnabled ?? false,
            isDefault: parsed.data.isDefault ?? currentMeta.isDefault ?? false,
            verifyStatus: resetToken ? 'unverified' : currentMeta.verifyStatus ?? 'unverified',
            verifiedAt: resetToken ? null : currentMeta.verifiedAt ?? null,
          }),
          api_key_ciphertext: token === null ? row.api_key_ciphertext : encryptSecret(token),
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
            defaultValidHours:
              parsed.data.defaultValidHours ?? defaultValidHoursFromMeta(currentMeta),
            isDefault: parsed.data.isDefault ?? currentMeta.isDefault ?? false,
          }),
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
      clearDefaultStudentAiConnections(
        db,
        auth.namespaceId,
        auth.principalId,
        nextRow.id,
        nowIso
      );
    }
    db.prepare(
      `UPDATE host_student_ai_connections
       SET label = ?, base_url = ?, model_name = ?, api_key_ciphertext = ?, updated_at = ?
       WHERE id = ? AND namespace_id = ? AND student_id = ?`
    ).run(
      nextRow.label,
      nextRow.base_url,
      nextRow.model_name,
      nextRow.api_key_ciphertext,
      nextRow.updated_at,
      nextRow.id,
      auth.namespaceId,
      auth.principalId
    );
    const data: AiConnectionPatchData = {
      connection: projectStoredAiConnection(nextRow),
      credential,
    };
    return c.json({ ok: true, data });
  });

  app.delete('/api/student/ai/connections/:id', (c) => {
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) {
      return c.json({ ok: false, error: 'VALIDATION_ERROR', message: '连接 ID 无效。' }, 400);
    }
    const deleted = getDb()
      .prepare('DELETE FROM host_student_ai_connections WHERE id = ? AND namespace_id = ? AND student_id = ?')
      .run(id.data, auth.namespaceId, auth.principalId);
    if (deleted.changes === 0) {
      return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 连接不存在。' }, 404);
    }
    return c.json({ ok: true, data: { id: id.data } });
  });

  app.post('/api/student/ai/companion-tasks', async (c) => {
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = createAiTaskSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '请输入有效的提问内容。' }, 400);
    const db = getDb();
    ensureAdvancedSchema(db);
    if (parsed.data.connectionId) {
      const conn = db
        .prepare('SELECT 1 FROM host_student_ai_connections WHERE id = ? AND namespace_id = ? AND student_id = ?')
        .get(parsed.data.connectionId, auth.namespaceId, auth.principalId);
      if (!conn) {
        return c.json({ ok: false, error: 'NOT_FOUND', message: '指定的 AI 连接不存在。' }, 404);
      }
    }
    const id = crypto.randomUUID();
    const nowIso = clock.nowIso();
    if (cognitiveStore) {
      const learnerOpaqueId = studentActorOpaqueId(auth.namespaceId, auth.principalId);
      const originErasureSeq = (authorityStore?.getLatestErasureSeq() ?? 0) + 1;
      cognitiveStore.saveChatTranscript({
        transcriptId: `ai_task_${id}`,
        namespaceId: auth.namespaceId,
        learnerOpaqueId,
        originErasureSeq,
        content: {
          kind: 'student_ai_task',
          id,
          connectionId: parsed.data.connectionId ?? null,
          prompt: parsed.data.prompt,
          status: 'queued',
          resultText: '',
          openedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        createdAt: nowIso,
      });
    } else {
      db.prepare(
        `INSERT INTO host_student_ai_tasks (id, namespace_id, student_id, connection_id, prompt, status, result_text, opened_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'queued', '', NULL, ?, ?)`
      ).run(id, auth.namespaceId, auth.principalId, parsed.data.connectionId ?? null, parsed.data.prompt, nowIso, nowIso);
    }
    return c.json({ ok: true, data: { id, status: 'queued', prompt: parsed.data.prompt, createdAt: nowIso } }, 201);
  });

  app.get('/api/student/ai/companion-tasks/:id', (c) => {
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const taskId = c.req.param('id');
    if (cognitiveStore) {
      const learnerOpaqueId = studentActorOpaqueId(auth.namespaceId, auth.principalId);
      const item = cognitiveStore.getChatTranscript(auth.namespaceId, learnerOpaqueId, `ai_task_${taskId}`);
      if (!item || !item.content || typeof item.content !== 'object') {
        return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 任务不存在。' }, 404);
      }
      const d = item.content as Record<string, unknown>;
      if (d['kind'] !== 'student_ai_task') {
        return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 任务不存在。' }, 404);
      }
      return c.json({
        ok: true,
        data: {
          id: String(d['id'] ?? taskId),
          prompt: String(d['prompt'] ?? ''),
          status: String(d['status'] ?? 'queued'),
          resultText: String(d['resultText'] ?? ''),
          openedAt: (d['openedAt'] as string | null) ?? null,
          createdAt: String(d['createdAt'] ?? item.createdAt),
        },
      });
    }
    const db = getDb();
    ensureAdvancedSchema(db);
    const row = db
      .prepare('SELECT id, prompt, status, result_text, opened_at, created_at FROM host_student_ai_tasks WHERE id = ? AND namespace_id = ? AND student_id = ?')
      .get(taskId, auth.namespaceId, auth.principalId) as
      | { id: string; prompt: string; status: string; result_text: string; opened_at: string | null; created_at: string }
      | undefined;
    if (!row) return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 任务不存在。' }, 404);
    return c.json({
      ok: true,
      data: { id: row.id, prompt: row.prompt, status: row.status, resultText: row.result_text, openedAt: row.opened_at, createdAt: row.created_at },
    });
  });

  app.post('/api/student/ai/companion-tasks/:id/opened', (c) => {
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const taskId = c.req.param('id');
    if (cognitiveStore) {
      const learnerOpaqueId = studentActorOpaqueId(auth.namespaceId, auth.principalId);
      const item = cognitiveStore.getChatTranscript(auth.namespaceId, learnerOpaqueId, `ai_task_${taskId}`);
      if (item && item.content && typeof item.content === 'object') {
        const nowIso = clock.nowIso();
        const d = item.content as Record<string, unknown>;
        if (d['kind'] !== 'student_ai_task') {
          return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 任务不存在。' }, 404);
        }
        cognitiveStore.saveChatTranscript({
          transcriptId: `ai_task_${taskId}`,
          namespaceId: auth.namespaceId,
          learnerOpaqueId,
          originErasureSeq: (authorityStore?.getLatestErasureSeq() ?? 0) + 1,
          content: { ...d, openedAt: nowIso, updatedAt: nowIso },
          createdAt: item.createdAt,
        });
      }
      return c.json({ ok: true, data: null });
    }
    getDb()
      .prepare('UPDATE host_student_ai_tasks SET opened_at = ? WHERE id = ? AND namespace_id = ? AND student_id = ?')
      .run(clock.nowIso(), taskId, auth.namespaceId, auth.principalId);
    return c.json({ ok: true, data: null });
  });

  // ==================== 3. Formal Learning-Pack Export ====================
  const prepareLearningPackRequest = async (
    request: Request,
    auth: { readonly namespaceId: NamespaceId; readonly principalId: string },
  ) => {
    const body = await readJsonBounded(request);
    if (!body.ok) {
      return {
        ok: false as const,
        error: {
          status: body.status,
          code: 'VALIDATION_ERROR' as const,
          message: body.message,
        },
      };
    }
    const parsed = learningPackExportRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return {
        ok: false as const,
        error: {
          status: 400 as const,
          code: 'VALIDATION_ERROR' as const,
          message: parsed.error.issues[0]?.message ?? '学情数据包导出参数无效。',
        },
      };
    }
    return prepareLearningPack({
      handle,
      db: getDb(),
      actor: {
        namespaceId: auth.namespaceId,
        principalId: auth.principalId as PrincipalId,
        principalKind: 'human',
        auditPurpose: 'learning-pack-export',
        hostMeta: { role: 'teacher' },
      },
      namespaceId: auth.namespaceId,
      request: parsed.data,
      generatedAt: clock.nowIso(),
      blobDir,
    });
  };

  app.post('/api/teacher/export/learning-pack/preview', async (c) => {
    const auth = requireTeacher(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const prepared = await prepareLearningPackRequest(c.req.raw, auth);
    if (!prepared.ok) {
      return c.json(
        { ok: false, error: prepared.error.code, message: prepared.error.message },
        prepared.error.status,
      );
    }
    return c.json({ ok: true, data: prepared.value.preview });
  });

  app.post('/api/teacher/export/learning-pack', async (c) => {
    const auth = requireTeacher(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    const prepared = await prepareLearningPackRequest(c.req.raw, auth);
    if (!prepared.ok) {
      return c.json(
        { ok: false, error: prepared.error.code, message: prepared.error.message },
        prepared.error.status,
      );
    }
    if (prepared.value.preview.overLimit) {
      return c.json(
        {
          ok: false,
          error: 'EXPORT_TOO_LARGE',
          message: prepared.value.preview.hint ?? '学情数据包超过 50MB 上限，请精简后重试。',
        },
        413,
      );
    }
    const zip = createLearningPackZip(prepared.value.files, prepared.value.generatedAt);
    c.header('Content-Type', 'application/zip');
    c.header('Content-Disposition', 'attachment; filename="ownclass-learning-pack.zip"');
    c.header('Content-Length', String(zip.byteLength));
    c.header('X-Content-Type-Options', 'nosniff');
    const archiveBytes = new Uint8Array(zip.byteLength);
    archiveBytes.set(zip);
    return c.body(archiveBytes.buffer);
  });

  // ==================== 4. Multi-Teacher Admin Console (`/api/admin/*`) ====================
  const readAdminSettingsTop = (db: Database.Database): { allowRegistration: boolean; personalInviteCode: string | null } => {
    const row = db
      .prepare("SELECT value_json FROM host_kv_prefs WHERE namespace_id = '__system__' AND scope_id = '__admin__' AND pref_key = 'settings'")
      .get() as { value_json: string } | undefined;
    let settings = { allowRegistration: true, personalInviteCode: null as string | null };
    if (row) {
      try {
        const parsedObj = JSON.parse(row.value_json) as Record<string, unknown>;
        if (typeof parsedObj['allowRegistration'] === 'boolean') settings.allowRegistration = parsedObj['allowRegistration'];
        if (typeof parsedObj['personalInviteCode'] === 'string' || parsedObj['personalInviteCode'] === null) {
          settings.personalInviteCode = parsedObj['personalInviteCode'] as string | null;
        }
      } catch { /* fallback */ }
    }
    return settings;
  };

  const adminShared = new SharedContentService(getDb, clock, deps.sharedDir);

  app.get('/api/admin/overview', (c) => {
    const auth = requireAdmin(c);
    if (!auth) return c.json({ ok: false, error: 'ADMIN_ONLY', message: '需要系统管理员权限。' }, 403);
    const db = getDb();
    ensureAdvancedSchema(db);
    const teacherCount = (db.prepare("SELECT COUNT(1) AS cnt FROM host_accounts WHERE role = 'teacher'").get() as { cnt: number })?.cnt ?? 0;
    const disabledCount = (db.prepare('SELECT COUNT(1) AS cnt FROM host_disabled_accounts').get() as { cnt: number })?.cnt ?? 0;
    const studentCount = (db.prepare('SELECT COUNT(1) AS cnt FROM host_students').get() as { cnt: number })?.cnt ?? 0;
    const snap = handle.app.kernel.engine.exportPersistenceSnapshot();
    const settings = readAdminSettingsTop(db);
    return c.json({
      ok: true,
      data: {
        teacherCount,
        activeTeacherCount: Math.max(0, teacherCount - disabledCount),
        studentCount,
        attemptCount: snap.runs.length,
        sharedFileCount: adminShared.list(auth.principalId, true).files.length,
        registrationOpen: settings.allowRegistration,
      },
    });
  });

  const teacherSelect = `
    SELECT a.account_id, a.username, a.created_at, d.disabled_at, adm.account_id AS admin_id,
           kv.value_json AS account_kind_json,
           (SELECT COUNT(*) FROM host_students s WHERE s.namespace_id = a.namespace_id) AS student_count
    FROM host_accounts a
    LEFT JOIN host_disabled_accounts d ON a.account_id = d.account_id
    LEFT JOIN host_admin_accounts adm ON a.account_id = adm.account_id
    LEFT JOIN host_kv_prefs kv
      ON kv.namespace_id = a.namespace_id AND kv.scope_id = a.account_id AND kv.pref_key = 'account_kind'
    WHERE a.role = 'teacher'`;
  const teacherRow = z.object({
    account_id: z.string(), username: z.string(), created_at: z.string(), disabled_at: z.string().nullable(),
    admin_id: z.string().nullable(), account_kind_json: z.string().nullable(), student_count: z.number(),
  });
  const teacherSummary = (row: z.infer<typeof teacherRow>): AdminTeacherSummary => {
    const isPersonal = row.account_kind_json === '"personal"';
    return {
      id: publicHostId(row.account_id), loginName: row.username, createdAt: row.created_at,
      isAdmin: row.admin_id !== null || adminPrincipalIds.has(row.account_id),
      accountKind: isPersonal ? 'personal' : 'class',
      disabledAt: row.disabled_at, studentCount: row.student_count,
    };
  };
  const readTeacher = (db: Database.Database, id: string) => {
    const row = teacherRow.optional().parse(db.prepare(teacherSelect + ' AND a.account_id = ?').get(id));
    return row && teacherSummary(row);
  };
  const resolveTeacherId = (db: Database.Database, id: string): string | undefined => {
    const teacherIds = z.object({ account_id: z.string() });
    const exact = db.prepare("SELECT account_id FROM host_accounts WHERE role = 'teacher' AND account_id = ?").get(id);
    if (exact) return teacherIds.parse(exact).account_id;
    // SDK-created accounts predate UUID route IDs. Match their public alias without modifying the account or its namespace.
    const rows = teacherIds.array().parse(db.prepare("SELECT account_id FROM host_accounts WHERE role = 'teacher'").all());
    return rows.find((row) => publicHostId(row.account_id) === id)?.account_id;
  };
  const activeAdmins = (db: Database.Database) => {
    const rows = z.array(z.object({ account_id: z.string(), admin_id: z.string().nullable() })).parse(db.prepare(
      `SELECT a.account_id, adm.account_id AS admin_id FROM host_accounts a
       LEFT JOIN host_admin_accounts adm ON a.account_id = adm.account_id
       WHERE a.role = 'teacher' AND NOT EXISTS
         (SELECT 1 FROM host_disabled_accounts d WHERE d.account_id = a.account_id)`
    ).all());
    return rows.filter((row) => row.admin_id !== null || adminPrincipalIds.has(row.account_id)).length;
  };
  const adminDenied = (c: Context) =>
    requireTeacher(c) || requireStudent(c)
      ? c.json({ ok: false, error: 'ADMIN_ONLY', message: '需要系统管理员权限。' }, 403)
      : c.json({ ok: false, error: 'UNAUTHORIZED', message: '请先登录。' }, 401);
  const teacherMissing = (c: Context) =>
    c.json({ ok: false, error: 'TEACHER_NOT_FOUND', message: '教师账号不存在。' }, 404);
  const loginNameConflict = (c: Context) =>
    c.json({ ok: false, error: 'TEACHER_LOGIN_EXISTS', message: '登录名已存在。' }, 409);
  const lastAdmin = (c: Context) =>
    c.json({ ok: false, error: 'LAST_ADMIN', message: '必须保留至少一位活跃管理员。' }, 409);

  app.get('/api/admin/teachers', (c) => {
    if (!requireAdmin(c)) return adminDenied(c);
    const query = adminTeacherListQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '无效的账号状态筛选。' }, 400);
    const { status } = query.data;
    const rows = teacherRow.array().parse(getDb().prepare(teacherSelect + ' ORDER BY a.created_at DESC').all());
    const teachers = rows.filter((row) =>
      status === 'all' || (status === 'disabled') === (row.disabled_at !== null),
    ).map(teacherSummary);
    return c.json({ ok: true, data: { teachers } });
  });

  mountAdminSharedRoutes({ app, shared: adminShared, resolveAdmin: requireAdmin });

  app.post('/api/admin/teachers', async (c) => {
    if (!requireAdmin(c)) return adminDenied(c);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = adminTeacherCreateRequestSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '教师参数无效。' }, 400);
    const { loginName, password } = parsed.data;
    const db = getDb();
    return db.transaction(() => {
      if (!requireAdmin(c)) return adminDenied(c);
      if (db.prepare('SELECT 1 FROM host_accounts WHERE username = ?').get(loginName)) return loginNameConflict(c);

      const accountId = crypto.randomUUID();
      const namespaceId = `ns_${accountId.replace(/-/g, '').slice(0, 16)}`;
      const effectivePassword = password ?? crypto.randomBytes(9).toString('base64url');
      const initialPassword = password === undefined ? effectivePassword : null;
      const salt = crypto.randomBytes(16).toString('hex');
      const pwHash = hashHostPassword(effectivePassword, salt);
      db.prepare(
        `INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at)
         VALUES (?, ?, 'teacher', ?, ?, ?, ?, ?)`
      ).run(accountId, namespaceId, loginName, salt, pwHash, loginName, clock.nowIso());
      c.header('Cache-Control', 'no-store');
      return c.json({ ok: true, data: { teacher: readTeacher(db, accountId), initialPassword } }, 201);
    }).immediate();
  });

  app.patch('/api/admin/teachers/:id', async (c) => {
    if (!requireAdmin(c)) return adminDenied(c);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = adminTeacherUpdateRequestSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '教师参数无效。' }, 400);
    const { loginName, isAdmin } = parsed.data;
    const db = getDb();
    return db.transaction(() => {
      if (!requireAdmin(c)) return adminDenied(c);
      const id = resolveTeacherId(db, c.req.param('id'));
      if (!id) return teacherMissing(c);
      const target = readTeacher(db, id);
      if (!target) return teacherMissing(c);
      if (isAdmin !== undefined && target.accountKind === 'personal') {
        return c.json({ ok: false, error: 'PERSONAL_ACCOUNT_RESTRICTED', message: '个人账号不能更改管理员权限。' }, 409);
      }
      if (isAdmin === false && target.isAdmin) {
        if (adminPrincipalIds.has(id)) {
          return c.json({ ok: false, error: 'ADMIN_ONLY', message: '不能撤销由主机配置授予的管理员权限。' }, 403);
        }
        if (target.disabledAt === null && activeAdmins(db) <= 1) return lastAdmin(c);
      }
      if (loginName !== undefined && loginName !== target.loginName) {
        if (db.prepare('SELECT 1 FROM host_accounts WHERE username = ?').get(loginName)) return loginNameConflict(c);
        db.prepare('UPDATE host_accounts SET username = ? WHERE account_id = ?').run(loginName, id);
      }
      if (isAdmin === true) {
        db.prepare('INSERT OR IGNORE INTO host_admin_accounts (account_id, granted_at) VALUES (?, ?)').run(id, clock.nowIso());
      } else if (isAdmin === false) {
        db.prepare('DELETE FROM host_admin_accounts WHERE account_id = ?').run(id);
      }
      return c.json({ ok: true, data: readTeacher(db, id) });
    }).immediate();
  });

  app.post('/api/admin/teachers/:id/reset-password', async (c) => {
    if (!requireAdmin(c)) return adminDenied(c);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = adminTeacherResetPasswordRequestSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '密码参数无效。' }, 400);
    const db = getDb();
    return db.transaction(() => {
      if (!requireAdmin(c)) return adminDenied(c);
      const id = resolveTeacherId(db, c.req.param('id'));
      if (!id) return teacherMissing(c);
      if (adminPrincipalIds.has(id)) {
        return c.json({ ok: false, error: 'BACKUP_OPERATOR_PASSWORD_PROTECTED', message: '主机配置的备份操作员密码受保护。' }, 403);
      }
      const password = parsed.data.password ?? crypto.randomBytes(9).toString('base64url');
      const salt = crypto.randomBytes(16).toString('hex');
      db.prepare('UPDATE host_accounts SET password_salt = ?, password_hash = ? WHERE account_id = ?')
        .run(salt, hashHostPassword(password, salt), id);
      sessionStore.revokeBySubject('teacher', id);
      c.header('Cache-Control', 'no-store');
      return c.json({ ok: true, data: { password } });
    }).immediate();
  });

  app.post('/api/admin/teachers/:id/disable', (c) => {
    const db = getDb();
    return db.transaction(() => {
      const auth = requireAdmin(c);
      if (!auth) return adminDenied(c);
      const id = resolveTeacherId(db, c.req.param('id'));
      if (!id) return teacherMissing(c);
      if (id === auth.principalId) {
        return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '不能禁用当前登录的管理员账号。' }, 400);
      }
      const target = readTeacher(db, id);
      if (!target) return teacherMissing(c);
      if (target.isAdmin && target.disabledAt === null && activeAdmins(db) <= 1) return lastAdmin(c);
      db.prepare('INSERT OR IGNORE INTO host_disabled_accounts (account_id, disabled_at) VALUES (?, ?)').run(id, clock.nowIso());
      sessionStore.revokeBySubject('teacher', id);
      return c.json({ ok: true, data: readTeacher(db, id) });
    }).immediate();
  });

  app.post('/api/admin/teachers/:id/enable', (c) => {
    const db = getDb();
    return db.transaction(() => {
      if (!requireAdmin(c)) return adminDenied(c);
      const id = resolveTeacherId(db, c.req.param('id'));
      if (!id) return teacherMissing(c);
      db.prepare('DELETE FROM host_disabled_accounts WHERE account_id = ?').run(id);
      return c.json({ ok: true, data: readTeacher(db, id) });
    }).immediate();
  });

  const readAdminSettings = (db: Database.Database): { allowRegistration: boolean; personalInviteCode: string | null } => {
    const row = db
      .prepare("SELECT value_json FROM host_kv_prefs WHERE namespace_id = '__system__' AND scope_id = '__admin__' AND pref_key = 'settings'")
      .get() as { value_json: string } | undefined;
    let settings = { allowRegistration: true, personalInviteCode: null as string | null };
    if (row) {
      try {
        const parsedObj = JSON.parse(row.value_json) as Record<string, unknown>;
        if (typeof parsedObj['allowRegistration'] === 'boolean') settings.allowRegistration = parsedObj['allowRegistration'];
        if (typeof parsedObj['personalInviteCode'] === 'string' || parsedObj['personalInviteCode'] === null) {
          settings.personalInviteCode = parsedObj['personalInviteCode'] as string | null;
        }
      } catch { /* fallback default */ }
    }
    return settings;
  };

  app.get('/api/admin/settings', (c) => {
    const auth = requireAdmin(c);
    if (!auth) return c.json({ ok: false, error: 'FORBIDDEN', message: '需要系统管理员权限。' }, 403);
    const db = getDb();
    ensureAdvancedSchema(db);
    return c.json({ ok: true, data: readAdminSettings(db) });
  });

  app.patch('/api/admin/settings', async (c) => {
    const auth = requireAdmin(c);
    if (!auth) return c.json({ ok: false, error: 'FORBIDDEN', message: '需要系统管理员权限。' }, 403);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = adminSettingsPatchSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '设置参数无效。' }, 400);
    const db = getDb();
    ensureAdvancedSchema(db);
    const current = readAdminSettings(db);
    const next = {
      allowRegistration: parsed.data.allowRegistration !== undefined ? parsed.data.allowRegistration : current.allowRegistration,
      personalInviteCode: parsed.data.personalInviteCode !== undefined ? parsed.data.personalInviteCode : current.personalInviteCode,
    };
    db.prepare(
      `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
       VALUES ('__system__', '__admin__', 'settings', ?, ?)
       ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    ).run(JSON.stringify(next), clock.nowIso());
    return c.json({ ok: true, data: next });
  });
}

export function listDecryptedStudentAiConnections(
  db: Database.Database,
  namespaceId: string,
  studentId: string
): AiConnectionPublic[] {
  ensureAdvancedSchema(db);
  const rows = storedAiConnectionRowSchema.array().parse(
    db
      .prepare(
        `SELECT id, label, base_url, model_name, api_key_ciphertext, created_at, updated_at
         FROM host_student_ai_connections
         WHERE namespace_id = ? AND student_id = ?
         ORDER BY created_at DESC`
      )
      .all(namespaceId, studentId)
  );
  return rows.map(projectStoredAiConnection);
}
