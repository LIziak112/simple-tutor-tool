import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { DirectDeliveryPayload } from '@learning-kernel/core';
import { kernelAnswerDraftSchema, type KernelAnswerDraft, type WriteKernelAnswerDraft } from '@tutor/contract';

interface Scope {
  readonly namespaceId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly slotId: string;
}

const storedDraft = z.object({ revision: z.number().int().positive(), value_json: z.string(), saved_at: z.string() });
const scopeParams = (scope: Scope) => [scope.namespaceId, scope.runId, scope.nodeId, scope.slotId] as const;

function read(db: Database.Database, scope: Scope) {
  const row = storedDraft.optional().parse(db.prepare(
    'SELECT revision, value_json, saved_at FROM host_learning_answer_drafts WHERE namespace_id=? AND run_id=? AND node_id=? AND slot_id=?',
  ).get(...scopeParams(scope)));
  if (!row) return undefined;
  return { draft: kernelAnswerDraftSchema.parse({ revision: row.revision, value: JSON.parse(row.value_json) }), savedAt: row.saved_at };
}

export function readAnswerDraft(db: Database.Database, scope: Scope): KernelAnswerDraft {
  return read(db, scope)?.draft ?? { revision: 0, value: null };
}

export function recoverAnswerDraft(db: Database.Database, scope: Scope, input: KernelAnswerDraft, savedAt: string) {
  const draft = kernelAnswerDraftSchema.parse(input);
  if (draft.revision === 0 || draft.value === null) throw new Error('A restored draft must have a positive revision and an answer');
  db.prepare(`INSERT INTO host_learning_answer_drafts(namespace_id, run_id, node_id, slot_id, revision, value_json, saved_at)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(...scopeParams(scope), draft.revision, JSON.stringify(draft.value), savedAt);
}

export function saveAnswerDraft(db: Database.Database, scope: Scope, request: WriteKernelAnswerDraft, savedAt: string) {
  return db.transaction(() => {
    const current = readAnswerDraft(db, scope);
    if (current.revision !== request.expectedRevision) return { status: 'conflict' as const, draft: current };
    const draft = kernelAnswerDraftSchema.parse({ revision: current.revision + 1, value: request.value });
    db.prepare(`INSERT INTO host_learning_answer_drafts(namespace_id, run_id, node_id, slot_id, revision, value_json, saved_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(namespace_id, run_id, node_id, slot_id) DO UPDATE SET
      revision=excluded.revision, value_json=excluded.value_json, saved_at=excluded.saved_at`)
      .run(...scopeParams(scope), draft.revision, JSON.stringify(draft.value), savedAt);
    return { status: 'saved' as const, draft };
  }).immediate();
}

export function wasSavedByDeadline(db: Database.Database, scope: Scope, payload: DirectDeliveryPayload, deadline: string): boolean {
  const stored = read(db, scope);
  return payload.kind === 'scalar' && stored !== undefined && Date.parse(stored.savedAt) <= Date.parse(deadline)
    && JSON.stringify(stored.draft.value) === JSON.stringify(payload.value);
}
