import { createHash, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { ActorContext, NamespaceId, PrincipalId } from '@learning-kernel/core';
import { decryptSecret } from './host-crypto-primitives.js';

const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_:@.\-]{1,256}$/.test(value);
const namespaceIdSchema = z.custom<NamespaceId>((value): value is NamespaceId => validId(value));
export const principalIdSchema = z.custom<PrincipalId>((value): value is PrincipalId => validId(value));
const prefSchema = z.object({ value_json: z.string() });
const teacherTokenMetaSchema = z.object({
  hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  mcpTokenHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  enc: z.string().optional(),
});
const teacherMatchRowSchema = z.object({
  account_id: principalIdSchema,
  namespace_id: namespaceIdSchema,
  value_json: z.string(),
});
const connectionMatchRowSchema = z.object({
  id: z.string(),
  namespace_id: namespaceIdSchema,
  student_id: principalIdSchema,
  mcp_token_hash: z.string(),
  model_name: z.string(),
  owner_account_id: principalIdSchema,
});
const connectionMetaSchema = z.object({
  channel: z.literal('mcp'),
  liveContextEnabled: z.boolean().default(false),
});
const studentMetaSchema = z.object({ archived: z.boolean().optional() });
const legacyMcpTokenHashRe = /^v2-mcp-sha256:([a-f0-9]{64})$/;

export type McpEndpoint = 'teacher' | 'student' | 'personal';
export interface McpIdentity {
  readonly actor: ActorContext;
  readonly endpoint: McpEndpoint;
  readonly connectionId?: string;
  readonly liveContextEnabled: boolean;
}

export function computeMcpTokenHash(rawToken: string): string {
  return createHash('sha256').update(`ai-mcp-token:${rawToken}`, 'utf8').digest('hex');
}

function sha256Hex(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function sameHexDigest(actualHex: string, expectedHex: string): boolean {
  if (actualHex.length !== 64 || expectedHex.length !== 64) return false;
  const actual = Buffer.from(actualHex, 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === 32 && expected.length === 32 && timingSafeEqual(expected, actual);
}

function jsonValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function pref(db: Database.Database, namespaceId: string, principalId: string, key: string): unknown {
  const row = prefSchema
    .optional()
    .parse(
      db
        .prepare('SELECT value_json FROM host_kv_prefs WHERE namespace_id=? AND scope_id=? AND pref_key=?')
        .get(namespaceId, principalId, key),
    );
  return row ? jsonValue(row.value_json) : null;
}

function hasTable(db: Database.Database, tableName: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName),
  );
}

const mcpAuthInitializedDbs = new WeakSet<Database.Database>();

export function backfillStudentMcpTokenHashes(db: Database.Database): void {
  if (!hasTable(db, 'host_student_ai_connections')) return;
  const rows = db
    .prepare(
      `SELECT id, api_key_ciphertext
       FROM host_student_ai_connections
       WHERE base_url = 'channel://mcp' AND mcp_token_hash IS NULL`,
    )
    .all() as { id: string; api_key_ciphertext: string }[];
  if (rows.length === 0) return;

  const updateStmt = db.prepare(
    'UPDATE host_student_ai_connections SET mcp_token_hash = ? WHERE id = ?',
  );
  db.transaction(() => {
    for (const row of rows) {
      const legacyHex = legacyMcpTokenHashRe.exec(row.api_key_ciphertext)?.[1];
      let nextHash = '';
      if (legacyHex) {
        nextHash = legacyHex;
      } else if (row.api_key_ciphertext.length > 0) {
        const decrypted = decryptSecret(row.api_key_ciphertext);
        if (decrypted) {
          nextHash = computeMcpTokenHash(decrypted);
        }
      }
      updateStmt.run(nextHash, row.id);
    }
  }).immediate();
}

export function backfillTeacherMcpTokenHashes(db: Database.Database): void {
  if (!hasTable(db, 'host_kv_prefs')) return;
  const rows = db
    .prepare(
      `SELECT namespace_id, scope_id, value_json
       FROM host_kv_prefs
       WHERE pref_key = 'api_token'
         AND json_valid(value_json)
         AND json_extract(value_json, '$.mcpTokenHash') IS NULL`,
    )
    .all() as { namespace_id: string; scope_id: string; value_json: string }[];
  if (rows.length === 0) return;

  const updateStmt = db.prepare(
    `UPDATE host_kv_prefs SET value_json = ?
     WHERE namespace_id = ? AND scope_id = ? AND pref_key = 'api_token'`,
  );
  db.transaction(() => {
    for (const row of rows) {
      const parsed = jsonValue(row.value_json);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const record = parsed as Record<string, unknown>;
      const enc = typeof record['enc'] === 'string' ? record['enc'] : null;
      const rawToken = enc ? decryptSecret(enc) : null;
      if (!rawToken) continue;
      const nextJson = JSON.stringify({
        ...record,
        mcpTokenHash: computeMcpTokenHash(rawToken),
      });
      updateStmt.run(nextJson, row.namespace_id, row.scope_id);
    }
  }).immediate();
}

export function ensureMcpAuthSchema(
  db: Database.Database,
  options?: { readonly forceBackfill?: boolean },
): void {
  const alreadyInitialized = mcpAuthInitializedDbs.has(db);
  if (!alreadyInitialized) {
    let connectionsReady = false;
    let prefsReady = false;

    if (hasTable(db, 'host_student_ai_connections')) {
      const hasCol = db
        .prepare("SELECT 1 FROM pragma_table_info('host_student_ai_connections') WHERE name = 'mcp_token_hash'")
        .get();
      if (!hasCol) {
        db.exec('ALTER TABLE host_student_ai_connections ADD COLUMN mcp_token_hash TEXT');
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_hsac_mcp_token_hash
          ON host_student_ai_connections(mcp_token_hash)
          WHERE base_url = 'channel://mcp' AND mcp_token_hash IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_hsac_mcp_unbackfilled
          ON host_student_ai_connections(id)
          WHERE base_url = 'channel://mcp' AND mcp_token_hash IS NULL;
      `);
      backfillStudentMcpTokenHashes(db);
      connectionsReady = true;
    }

    if (hasTable(db, 'host_kv_prefs')) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_host_kv_prefs_api_token_mcp_hash
          ON host_kv_prefs(json_extract(value_json, '$.mcpTokenHash'))
          WHERE pref_key = 'api_token' AND json_valid(value_json);
        CREATE INDEX IF NOT EXISTS idx_host_kv_prefs_api_token_legacy_hash
          ON host_kv_prefs(json_extract(value_json, '$.hash'))
          WHERE pref_key = 'api_token' AND json_valid(value_json);
      `);
      backfillTeacherMcpTokenHashes(db);
      prefsReady = true;
    }

    if (connectionsReady && prefsReady) {
      mcpAuthInitializedDbs.add(db);
    }
    return;
  }

  if (options?.forceBackfill) {
    backfillStudentMcpTokenHashes(db);
    backfillTeacherMcpTokenHashes(db);
  }
}

function resolveTeacherMcpToken(db: Database.Database, token: string): McpIdentity | null {
  if (!hasTable(db, 'host_kv_prefs') || !hasTable(db, 'host_accounts')) return null;
  const domainHash = computeMcpTokenHash(token);

  let row = teacherMatchRowSchema.optional().parse(
    db
      .prepare(
        `SELECT a.account_id, a.namespace_id, p.value_json
         FROM host_kv_prefs p
         JOIN host_accounts a
           ON a.account_id = p.scope_id AND a.namespace_id = p.namespace_id
         WHERE p.pref_key = 'api_token'
           AND json_valid(p.value_json)
           AND json_extract(p.value_json, '$.mcpTokenHash') = ?
           AND a.role = 'teacher'
           AND NOT EXISTS (SELECT 1 FROM host_disabled_accounts d WHERE d.account_id = a.account_id)
         LIMIT 1`,
      )
      .get(domainHash),
  );

  let matchedViaDomainHash = row !== undefined;
  let legacyHash = '';
  if (!row) {
    legacyHash = sha256Hex(token);
    row = teacherMatchRowSchema.optional().parse(
      db
        .prepare(
          `SELECT a.account_id, a.namespace_id, p.value_json
           FROM host_kv_prefs p
           JOIN host_accounts a
             ON a.account_id = p.scope_id AND a.namespace_id = p.namespace_id
           WHERE p.pref_key = 'api_token'
             AND json_valid(p.value_json)
             AND json_extract(p.value_json, '$.hash') = ?
             AND a.role = 'teacher'
             AND NOT EXISTS (SELECT 1 FROM host_disabled_accounts d WHERE d.account_id = a.account_id)
           LIMIT 1`,
        )
        .get(legacyHash),
    );
    matchedViaDomainHash = false;
  }

  if (!row) return null;
  if (pref(db, row.namespace_id, row.account_id, 'account_kind') === 'personal') return null;
  const meta = teacherTokenMetaSchema.safeParse(jsonValue(row.value_json));
  if (!meta.success) return null;
  const verified = matchedViaDomainHash
    ? meta.data.mcpTokenHash !== undefined && sameHexDigest(domainHash, meta.data.mcpTokenHash)
    : meta.data.hash !== undefined && sameHexDigest(legacyHash, meta.data.hash);
  if (!verified) return null;

  return {
    endpoint: 'teacher',
    liveContextEnabled: true,
    actor: {
      namespaceId: row.namespace_id,
      principalId: row.account_id,
      principalKind: 'human',
      auditPurpose: 'mcp-teacher',
      hostMeta: { role: 'teacher' },
    },
  };
}

function queryStudentConnectionByTokenHash(db: Database.Database, tokenHash: string) {
  return z
    .array(connectionMatchRowSchema)
    .parse(
      db
        .prepare(
          `SELECT c.id, c.namespace_id, c.student_id, c.mcp_token_hash, c.model_name, a.account_id AS owner_account_id
           FROM host_student_ai_connections c
           JOIN host_students s
             ON s.student_id = c.student_id AND s.namespace_id = c.namespace_id
           JOIN host_accounts a
             ON a.namespace_id = c.namespace_id AND a.role = 'teacher'
           WHERE c.base_url = 'channel://mcp'
             AND c.mcp_token_hash = ?
             AND NOT EXISTS (SELECT 1 FROM host_disabled_accounts d WHERE d.account_id = a.account_id)`,
        )
        .all(tokenHash),
    );
}

function resolveLearnerMcpToken(
  db: Database.Database,
  token: string,
  expectedEndpoint?: 'student' | 'personal',
): McpIdentity | null {
  if (!hasTable(db, 'host_student_ai_connections') || !hasTable(db, 'host_accounts')) return null;
  const tokenHash = computeMcpTokenHash(token);
  let matches = queryStudentConnectionByTokenHash(db, tokenHash);

  if (matches.length === 0) {
    const hasUnbackfilled = db
      .prepare(
        `SELECT 1 FROM host_student_ai_connections
         WHERE base_url = 'channel://mcp' AND mcp_token_hash IS NULL
         LIMIT 1`,
      )
      .get();
    if (hasUnbackfilled) {
      backfillStudentMcpTokenHashes(db);
      matches = queryStudentConnectionByTokenHash(db, tokenHash);
    }
  }

  for (const connection of matches) {
    if (!sameHexDigest(tokenHash, connection.mcp_token_hash)) continue;
    const personal =
      pref(db, connection.namespace_id, connection.owner_account_id, 'account_kind') === 'personal';
    const actualEndpoint: 'student' | 'personal' = personal ? 'personal' : 'student';
    if (expectedEndpoint !== undefined && actualEndpoint !== expectedEndpoint) continue;
    if (personal) {
      const bound = z
        .object({ student_id: principalIdSchema })
        .optional()
        .parse(
          db
            .prepare('SELECT student_id FROM host_students WHERE namespace_id=? ORDER BY created_at ASC LIMIT 1')
            .get(connection.namespace_id),
        );
      if (bound?.student_id !== connection.student_id) continue;
    }
    const meta = connectionMetaSchema.safeParse(jsonValue(connection.model_name));
    if (!meta.success) continue;
    const studentMeta = studentMetaSchema.safeParse(
      pref(db, connection.namespace_id, connection.student_id, 'student_meta'),
    );
    if (studentMeta.success && studentMeta.data.archived) continue;
    return {
      endpoint: actualEndpoint,
      connectionId: connection.id,
      liveContextEnabled: meta.data.liveContextEnabled,
      actor: {
        namespaceId: connection.namespace_id,
        principalId: connection.student_id,
        learnerId: connection.student_id,
        principalKind: 'human',
        auditPurpose: `mcp-${actualEndpoint}`,
        hostMeta: personal
          ? { role: 'personal', teacherId: connection.owner_account_id }
          : { role: 'student' },
      },
    };
  }
  return null;
}

export function extractMcpBearerToken(authorization: string | undefined): string | null {
  const match = /^Bearer ([A-Za-z0-9_-]{20,256})$/i.exec(authorization ?? '');
  return match?.[1] ?? null;
}

export function resolveMcpIdentity(
  db: Database.Database,
  authorization: string | undefined,
  endpoint: McpEndpoint,
): McpIdentity | null {
  const token = extractMcpBearerToken(authorization);
  if (!token) return null;
  ensureMcpAuthSchema(db);
  if (endpoint === 'teacher') {
    return resolveTeacherMcpToken(db, token);
  }
  return resolveLearnerMcpToken(db, token, endpoint);
}

export function resolveAnyMcpIdentity(
  db: Database.Database,
  authorization: string | undefined,
): McpIdentity | null {
  const token = extractMcpBearerToken(authorization);
  if (!token) return null;
  ensureMcpAuthSchema(db);
  return resolveLearnerMcpToken(db, token) ?? resolveTeacherMcpToken(db, token);
}
