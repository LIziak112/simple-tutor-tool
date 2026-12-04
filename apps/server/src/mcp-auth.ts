import { createHash, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { ActorContext, NamespaceId, PrincipalId } from '@learning-kernel/core';
import { decryptSecret } from './advanced-portal-routes.js';

const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_:@.\-]{1,256}$/.test(value);
export const namespaceIdSchema = z.custom<NamespaceId>((value): value is NamespaceId => validId(value));
export const principalIdSchema = z.custom<PrincipalId>((value): value is PrincipalId => validId(value));
const ownerSchema = z.object({ account_id: principalIdSchema, namespace_id: namespaceIdSchema });
const prefSchema = z.object({ value_json: z.string() });
const teacherTokenSchema = z.object({ hash: z.string().regex(/^[a-f0-9]{64}$/) });
const connectionSchema = z.object({ id: z.string(), namespace_id: namespaceIdSchema, student_id: principalIdSchema, api_key_ciphertext: z.string(), model_name: z.string() });
const connectionMetaSchema = z.object({ channel: z.literal('mcp'), liveContextEnabled: z.boolean().default(false) });
const studentMetaSchema = z.object({ archived: z.boolean().optional() });
const legacyMcpTokenHash = /^v2-mcp-sha256:([a-f0-9]{64})$/;
export type McpEndpoint = 'teacher' | 'student' | 'personal';
export interface McpIdentity {
  readonly actor: ActorContext;
  readonly endpoint: McpEndpoint;
  readonly connectionId?: string;
  readonly liveContextEnabled: boolean;
}
function jsonValue(value: string): unknown { try { return JSON.parse(value); } catch { return null; } }
function pref(db: Database.Database, namespaceId: string, principalId: string, key: string): unknown {
  const row = prefSchema.optional().parse(db.prepare('SELECT value_json FROM host_kv_prefs WHERE namespace_id=? AND scope_id=? AND pref_key=?').get(namespaceId, principalId, key));
  return row ? jsonValue(row.value_json) : null;
}
function sameToken(token: string, expectedHash: string): boolean {
  const actual = createHash('sha256').update(token).digest(); const expected = Buffer.from(expectedHash, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function resolveMcpIdentity(db: Database.Database, authorization: string | undefined, endpoint: McpEndpoint): McpIdentity | null {
  const match = /^Bearer ([A-Za-z0-9_-]{20,256})$/i.exec(authorization ?? '');
  const token = match?.[1]; if (!token) return null;
  const owners = z.array(ownerSchema).parse(db.prepare(`SELECT a.account_id, a.namespace_id FROM host_accounts a
    WHERE a.role='teacher' AND NOT EXISTS (SELECT 1 FROM host_disabled_accounts d WHERE d.account_id=a.account_id)`).all());
  if (endpoint === 'teacher') {
    for (const owner of owners) {
      if (pref(db, owner.namespace_id, owner.account_id, 'account_kind') === 'personal') continue;
      const meta = teacherTokenSchema.safeParse(pref(db, owner.namespace_id, owner.account_id, 'api_token'));
      if (!meta.success || !sameToken(token, meta.data.hash)) continue;
      return { endpoint, liveContextEnabled: true, actor: { namespaceId: owner.namespace_id, principalId: owner.account_id, principalKind: 'human', auditPurpose: 'mcp-teacher', hostMeta: { role: 'teacher' } } };
    }
    return null;
  }
  const connections = z.array(connectionSchema).parse(db.prepare(`SELECT c.id,c.namespace_id,c.student_id,c.api_key_ciphertext,c.model_name
    FROM host_student_ai_connections c JOIN host_students s ON s.student_id=c.student_id AND s.namespace_id=c.namespace_id WHERE c.base_url='channel://mcp'`).all());
  for (const connection of connections) {
    const owner = owners.find(o => o.namespace_id === connection.namespace_id); if (!owner) continue;
    const personal = pref(db, owner.namespace_id, owner.account_id, 'account_kind') === 'personal';
    if ((endpoint === 'personal') !== personal) continue;
    if (personal) {
      const bound = z.object({ student_id: principalIdSchema }).optional().parse(db.prepare('SELECT student_id FROM host_students WHERE namespace_id=? ORDER BY created_at ASC LIMIT 1').get(owner.namespace_id));
      if (bound?.student_id !== connection.student_id) continue;
    }
    const meta = connectionMetaSchema.safeParse(jsonValue(connection.model_name)); if (!meta.success) continue;
    const studentMeta = studentMetaSchema.safeParse(pref(db, owner.namespace_id, connection.student_id, 'student_meta'));
    if (studentMeta.success && studentMeta.data.archived) continue;
    const legacyHash = legacyMcpTokenHash.exec(connection.api_key_ciphertext)?.[1];
    const stored = legacyHash ? null : decryptSecret(connection.api_key_ciphertext);
    if (legacyHash ? !sameToken(`ai-mcp-token:${token}`, legacyHash)
      : !stored || !sameToken(token, createHash('sha256').update(stored).digest('hex'))) continue;
    return { endpoint, connectionId: connection.id, liveContextEnabled: meta.data.liveContextEnabled, actor: {
      namespaceId: connection.namespace_id, principalId: connection.student_id, learnerId: connection.student_id,
      principalKind: 'human', auditPurpose: `mcp-${endpoint}`, hostMeta: personal ? { role: 'personal', teacherId: owner.account_id } : { role: 'student' },
    } };
  }
  return null;
}
