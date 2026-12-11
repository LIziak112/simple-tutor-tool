import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { ActorContext, NamespaceId, PrincipalId } from '@learning-kernel/core';
import {
  completeProviderPrompt,
  type AiProviderPromptImage,
  type AiProviderPromptInput,
} from './ai-provider-diagnostics.js';
import { decryptSecret } from './host-crypto-primitives.js';
import { isAccountDisabled, personalAccountOwner } from './sqlite-session-store.js';
import { readStudentLoginSettings } from './student-login-settings.js';

export function activeAiLearner(db: Database.Database, namespaceId: string, learnerOpaqueId: string): ActorContext | null {
  const row = z.object({ principal_id: z.string().min(1) }).optional().parse(db.prepare(`
    SELECT b.principal_id FROM principal_bindings b JOIN host_students s
      ON s.namespace_id = b.namespace_id AND s.student_id = b.principal_id
    WHERE b.namespace_id = ? AND b.actor_opaque_id = ? AND b.tombstoned_at IS NULL`).get(namespaceId, learnerOpaqueId));
  if (!row) return null;
  const settings = readStudentLoginSettings(db, namespaceId, row.principal_id);
  const owner = personalAccountOwner(db, namespaceId);
  if (!settings || settings.archived || (owner ? isAccountDisabled(db, owner) : !settings.linkEnabled && !settings.passwordEnabled)) return null;
  const learner = row.principal_id as PrincipalId;
  return { principalKind: 'human', namespaceId: namespaceId as NamespaceId, principalId: learner, learnerId: learner,
    auditPurpose: 'student AI task', hostMeta: { role: 'student' } };
}

export async function completeStudentAiTask(
  db: Database.Database,
  actor: Pick<ActorContext, 'namespaceId' | 'principalId'>,
  connectionId: string | null,
  prompt: AiProviderPromptInput,
  signal: AbortSignal,
  images?: readonly AiProviderPromptImage[],
): Promise<string> {
  const provider = z.object({ base_url: z.string(), model_name: z.string().min(1), api_key_ciphertext: z.string() }).optional()
    .parse(db.prepare(`SELECT base_url, model_name, api_key_ciphertext FROM host_student_ai_connections
      WHERE namespace_id = ? AND student_id = ? AND base_url LIKE 'https://%' AND (? IS NULL OR id = ?)
      ORDER BY CASE WHEN json_valid(label) THEN json_extract(label, '$.isDefault') IS TRUE ELSE 0 END DESC,
        created_at DESC, id LIMIT 1`).get(actor.namespaceId, actor.principalId, connectionId, connectionId));
  const apiKey = provider && decryptSecret(provider.api_key_ciphertext);
  if (!provider || !apiKey) throw new Error('AI provider connection unavailable');
  const reply = await completeProviderPrompt(provider.base_url, apiKey, provider.model_name, prompt, signal, images);
  return apiKey.length >= 3 ? reply.replaceAll(apiKey, '[已隐藏的凭证]') : reply;
}
