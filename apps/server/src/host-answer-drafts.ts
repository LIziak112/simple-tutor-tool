import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { ActorContext, CompiledSpec, KernelCommand, NodeSpec, ProjectedView, PublicContentItem, RunAnchor, RunId, SlotId } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import { dispatchIsAnswered, kernelAnswerDraftSchema, questionPublicSchema, studentAnswerFromScalar, type KernelAnswerDraft, type WriteKernelAnswerDraft } from '@tutor/contract';

import { recordDraftLearning } from './host-question-learning.js';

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
    recordDraftLearning(db, scope, current.revision, JSON.stringify(current.value) !== JSON.stringify(draft.value), draft.value !== null, request.studentFlag);
    db.prepare(`INSERT INTO host_learning_answer_drafts(namespace_id, run_id, node_id, slot_id, revision, value_json, saved_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(namespace_id, run_id, node_id, slot_id) DO UPDATE SET
      revision=excluded.revision, value_json=excluded.value_json, saved_at=excluded.saved_at`)
      .run(...scopeParams(scope), draft.revision, JSON.stringify(draft.value), savedAt);
    return { status: 'saved' as const, draft };
  }).immediate();
}

interface HistoricalBootstrap {
  readonly spec: CompiledSpec;
  readonly publicItems: readonly PublicContentItem[];
  readonly view: ProjectedView;
}

export function isHistoricalTimedRun(db: Database.Database, anchor: RunAnchor): boolean {
  const timing = anchor.frozenPolicies.timing;
  // Imported host attempts restore an absolute cutoff. Native host attempts use a relative
  // limit or no timer, and standalone Kernel runs do not have a host attempt row.
  if (timing.mode !== 'hard_deadline' || timing.fixedDeadlineAt === undefined) return false;
  return Boolean(db.prepare(
    'SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND run_id=? AND student_id=?',
  ).get(anchor.namespaceId, anchor.runId, anchor.learnerId));
}

function draftEligibleForGrace(
  db: Database.Database, ns: string, boot: HistoricalBootstrap, node: NodeSpec, slotId: SlotId, deadline: string,
) {
  const slot = node.slots.find(s => s.slotId === slotId && s.acceptKinds.includes('scalar'));
  const ref = slot?.itemRef;
  const item = ref && boot.publicItems.find(i => i.itemId === ref.itemId && i.version === ref.version);
  const question = questionPublicSchema.safeParse(item?.publicPayload);
  if (!question.success) return undefined;
  const stored = read(db, { namespaceId: ns, runId: boot.view.runId, nodeId: node.nodeId, slotId });
  if (!stored || !(Date.parse(stored.savedAt) <= Date.parse(deadline))) return undefined;
  const answer = studentAnswerFromScalar(question.data.type, stored.draft.value);
  return answer && dispatchIsAnswered(answer) ? { answer, questionType: question.data.type } : undefined;
}

export function allowsHistoricalGraceDelivery(
  db: Database.Database, ns: string, boot: HistoricalBootstrap, command: Extract<KernelCommand, { kind: 'submit_delivery' }>,
): boolean {
  const deadline = boot.view.effectiveDeadline;
  if (!boot.view.deadlinePassed || !deadline) return true;
  const node = boot.spec.nodes.find(n => n.nodeId === command.nodeId);
  return node !== undefined && command.entries.every(({ slotId, payload }) => {
    if (payload.kind !== 'scalar') return false;
    const saved = draftEligibleForGrace(db, ns, boot, node, slotId, deadline);
    return saved !== undefined && JSON.stringify(saved.answer) === JSON.stringify(studentAnswerFromScalar(saved.questionType, payload.value));
  });
}

export function projectHistoricalGraceView(db: Database.Database, ns: string, boot: HistoricalBootstrap): ProjectedView {
  const { view } = boot;
  const { effectiveDeadline: deadline } = view;
  if (!view.nodes || !view.deadlinePassed || !deadline) return view;
  const nodes = { ...view.nodes };
  for (const node of boot.spec.nodes) {
    const projected = nodes[node.nodeId];
    if (!projected?.allowedCommands.includes('submit_delivery')) continue;
    const eligible = (slot: NodeSpec['slots'][number]) => draftEligibleForGrace(db, ns, boot, node, slot.slotId, deadline) !== undefined;
    const hasDraft = node.submissionMode === 'atomic_all_slots' ? node.slots.every(eligible) : node.slots.some(eligible);
    if (!hasDraft) {
      nodes[node.nodeId] = { ...projected, canStartNewAttempt: false,
        allowedCommands: projected.allowedCommands.filter(kind => kind !== 'submit_delivery') };
    }
  }
  return { ...view, nodes };
}

export async function readHistoricalGraceView(handle: RestartableOwnClassKernel, db: Database.Database, actor: ActorContext, runId: RunId) {
  const { engine } = handle.app.kernel;
  const anchor = engine.getRunAnchor(runId);
  if (!anchor || anchor.learnerId !== actor.principalId || !isHistoricalTimedRun(db, anchor)) return engine.getView(actor, runId);
  const boot = await engine.getAuthorizedRunBootstrap(actor, runId);
  if (!boot.ok) return boot;
  return { ok: true as const, value: projectHistoricalGraceView(db, actor.namespaceId, boot.value) };
}
