import { sanitizeProjectedViewForActor } from './learning-review-projection.js';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { computeJcsDigest, type ActorContext, type ArtifactRef, type CompiledSpec, type KernelCommand, type NodeSpec, type ProjectedView, type PublicContentItem, type RunAnchor, type RunId, type SlotId } from '@learning-kernel/core';
import { computeInkPayloadDigest, deriveInkArtifactId, type RestartableOwnClassKernel } from '@ownclass/plugins';
import { dispatchIsAnswered, kernelAnswerDraftSchema, parseFrozenKernelInkDraft, parseKernelInkDraftString, questionPublicSchema, serializeKernelInkDoc, studentAnswerFromScalar, type KernelAnswerDraft, type WriteKernelAnswerDraft } from '@tutor/contract';
import { ensureAssignmentSchema } from './assignment-schema.js';
import { projectPreSubmitHints } from './course-lesson-policy.js';
import { inkArtifactRefSchema } from './host-submitted-evidence.js';
import { recordDraftLearning } from './host-question-learning.js';

interface Scope {
  readonly namespaceId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly slotId: string;
}

const storedDraft = z.object({
  revision: z.number().int().positive(),
  value_json: z.string(),
  saved_at: z.string(),
  last_client_mutation_id: z.string().nullable().optional(),
});
const scopeParams = (scope: Scope) => [scope.namespaceId, scope.runId, scope.nodeId, scope.slotId] as const;

function read(db: Database.Database, scope: Scope) {
  ensureAssignmentSchema(db);
  const row = storedDraft.optional().parse(db.prepare(
    'SELECT revision, value_json, saved_at, last_client_mutation_id FROM host_learning_answer_drafts WHERE namespace_id=? AND run_id=? AND node_id=? AND slot_id=?',
  ).get(...scopeParams(scope)));
  if (!row) return undefined;
  return {
    draft: kernelAnswerDraftSchema.parse({ revision: row.revision, value: JSON.parse(row.value_json) }),
    savedAt: row.saved_at,
    lastClientMutationId: row.last_client_mutation_id ?? null,
  };
}

export function readAnswerDraft(db: Database.Database, scope: Scope): KernelAnswerDraft {
  return read(db, scope)?.draft ?? { revision: 0, value: null };
}

export function recoverAnswerDraft(db: Database.Database, scope: Scope, input: KernelAnswerDraft, savedAt: string, frozenInk = false) {
  ensureAssignmentSchema(db);
  const draft = kernelAnswerDraftSchema.parse(input);
  if (draft.revision === 0) throw new Error('A restored draft must have a positive revision');
  if (frozenInk) {
    if (draft.value === null) throw new Error('A frozen ink draft requires a serialized reference');
    bindFrozenDraftInk(db, scope, inkArtifactRefSchema.parse(parseFrozenKernelInkDraft(draft.value)));
  }
  db.prepare(`INSERT INTO host_learning_answer_drafts(namespace_id, run_id, node_id, slot_id, revision, value_json, saved_at, last_client_mutation_id)
    VALUES (?,?,?,?,?,?,?,NULL) ON CONFLICT DO NOTHING`).run(...scopeParams(scope), draft.revision, JSON.stringify(draft.value), savedAt);
}

export function bindFrozenDraftInk(db: Database.Database, scope: Omit<Scope, 'slotId'>, ref: z.infer<typeof inkArtifactRefSchema>) {
  ensureAssignmentSchema(db);
  db.prepare('INSERT OR IGNORE INTO host_frozen_draft_ink VALUES (?,?,?,?,?,?)')
    .run(scope.namespaceId, scope.runId, scope.nodeId, ref.artifactId, ref.revision, JSON.stringify(ref));
}

export function boundFrozenDraftInk(db: Database.Database, scope: Omit<Scope, 'slotId'>, artifactId: string, revision: number) {
  ensureAssignmentSchema(db);
  const raw = db.prepare(`SELECT ref_json FROM host_frozen_draft_ink
    WHERE namespace_id=? AND run_id=? AND node_id=? AND artifact_id=? AND revision=?`).pluck()
    .get(scope.namespaceId, scope.runId, scope.nodeId, artifactId, revision);
  return typeof raw === 'string' ? inkArtifactRefSchema.parse(JSON.parse(raw)) : undefined;
}

export function saveAnswerDraft(
  db: Database.Database,
  scope: Scope,
  request: WriteKernelAnswerDraft,
  savedAt: string,
  studentId?: string,
) {
  ensureAssignmentSchema(db);
  return db.transaction(() => {
    const stored = read(db, scope);
    const current = stored?.draft ?? { revision: 0, value: null };
    const incomingValueJson = JSON.stringify(request.value);
    const storedValueJson = JSON.stringify(current.value);
    if (
      request.clientMutationId !== undefined &&
      stored?.lastClientMutationId === request.clientMutationId &&
      incomingValueJson === storedValueJson &&
      (request.expectedRevision === current.revision - 1 || request.expectedRevision === current.revision)
    ) {
      if (request.studentFlag !== undefined) {
        recordDraftLearning(db, scope, current.revision, false, current.value !== null, request.studentFlag);
      }
      return { status: 'saved' as const, draft: current };
    }
    if (current.revision !== request.expectedRevision) {
      const resolvedStudentId =
        studentId ??
        (db
          .prepare('SELECT student_id FROM host_learning_attempts WHERE namespace_id=? AND run_id=?')
          .pluck()
          .get(scope.namespaceId, scope.runId) as string | undefined) ??
        null;
      db.prepare(`INSERT INTO host_answer_draft_conflicts(
        namespace_id, run_id, student_id, node_id, slot_id,
        stored_revision, stored_value_json, stored_client_mutation_id,
        incoming_expected_revision, incoming_value_json, incoming_client_mutation_id, recorded_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        scope.namespaceId,
        scope.runId,
        resolvedStudentId,
        scope.nodeId,
        scope.slotId,
        current.revision,
        storedValueJson,
        stored?.lastClientMutationId ?? null,
        request.expectedRevision,
        incomingValueJson,
        request.clientMutationId ?? null,
        savedAt,
      );
      return { status: 'conflict' as const, draft: current };
    }
    const draft = kernelAnswerDraftSchema.parse({ revision: current.revision + 1, value: request.value });
    recordDraftLearning(db, scope, current.revision, storedValueJson !== incomingValueJson, draft.value !== null, request.studentFlag);
    db.prepare(`INSERT INTO host_learning_answer_drafts(namespace_id, run_id, node_id, slot_id, revision, value_json, saved_at, last_client_mutation_id)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(namespace_id, run_id, node_id, slot_id) DO UPDATE SET
      revision=excluded.revision, value_json=excluded.value_json, saved_at=excluded.saved_at,
      last_client_mutation_id=excluded.last_client_mutation_id`)
      .run(...scopeParams(scope), draft.revision, incomingValueJson, savedAt, request.clientMutationId ?? null);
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
  kind: 'scalar' | 'artifact_ref',
) {
  const slot = node.slots.find(s => s.slotId === slotId);
  if (!slot) return undefined;
  const scalar = slot.acceptKinds.includes('scalar');
  const stored = read(db, {
    namespaceId: ns, runId: boot.view.runId, nodeId: node.nodeId,
    slotId: kind === 'artifact_ref' && scalar ? slotId + '__ink' : slotId,
  });
  if (!stored || !(Date.parse(stored.savedAt) <= Date.parse(deadline))) return undefined;
  if (kind === 'artifact_ref') {
    if (slot.artifactDriverId !== 'ownclass.ink' || !slot.acceptKinds.includes('artifact_ref')) return undefined;
    const frozen = parseFrozenKernelInkDraft(stored.draft.value);
    if (frozen) {
      const bound = boundFrozenDraftInk(db, { namespaceId: ns, runId: boot.view.runId, nodeId: node.nodeId }, frozen.artifactId, frozen.revision);
      return bound && computeJcsDigest(bound) === computeJcsDigest(frozen) ? { kind: 'frozen' as const, ref: frozen } : undefined;
    }
    const doc = parseKernelInkDraftString(stored.draft.value);
    const artifact = doc && serializeKernelInkDoc(doc);
    const contentHash = artifact ? computeInkPayloadDigest(artifact) : undefined;
    return contentHash ? { kind: 'ink' as const, contentHash } : undefined;
  }
  if (!scalar) return undefined;
  const ref = slot?.itemRef;
  const item = ref && boot.publicItems.find(i => i.itemId === ref.itemId && i.version === ref.version);
  const question = questionPublicSchema.safeParse(item?.publicPayload);
  if (!question.success) return undefined;
  const answer = studentAnswerFromScalar(question.data.type, stored.draft.value);
  return answer && dispatchIsAnswered(answer) ? { kind: 'scalar' as const, answer, questionType: question.data.type } : undefined;
}

function matchesSavedGraceInk(ns: string, saved: ReturnType<typeof draftEligibleForGrace>, ref: ArtifactRef): boolean {
  if (saved?.kind === 'frozen') return computeJcsDigest(saved.ref) === computeJcsDigest(ref);
  if (saved?.kind === 'ink') {
    return ref.driverId === 'ownclass.ink' && ref.driverVersion === '1.0.0' &&
      ref.contentHash === saved.contentHash && ref.artifactId === deriveInkArtifactId(ns, saved.contentHash);
  }
  return false;
}

export function allowsHistoricalGraceDelivery(
  db: Database.Database, ns: string, boot: HistoricalBootstrap, command: Extract<KernelCommand, { kind: 'submit_delivery' }>,
  companionInk?: ArtifactRef,
): boolean {
  const deadline = boot.view.effectiveDeadline;
  if (!boot.view.deadlinePassed || !deadline) return true;
  const node = boot.spec.nodes.find(n => n.nodeId === command.nodeId);
  if (!node) return false;
  const entriesOk = command.entries.every(({ slotId, payload }) => {
    if (payload.kind !== 'scalar' && payload.kind !== 'artifact_ref') return false;
    const saved = draftEligibleForGrace(db, ns, boot, node, slotId, deadline, payload.kind);
    if (payload.kind === 'artifact_ref') return matchesSavedGraceInk(ns, saved, payload.ref);
    return saved?.kind === 'scalar' &&
      computeJcsDigest(saved.answer) === computeJcsDigest(studentAnswerFromScalar(saved.questionType, payload.value));
  });
  if (!entriesOk) return false;
  if (!companionInk) return true;
  const hybridSlot = node.slots.find(
    s => s.acceptKinds.includes('scalar') && s.acceptKinds.includes('artifact_ref') && s.artifactDriverId === 'ownclass.ink',
  );
  return hybridSlot !== undefined &&
    matchesSavedGraceInk(ns, draftEligibleForGrace(db, ns, boot, node, hybridSlot.slotId, deadline, 'artifact_ref'), companionInk);
}

export function projectHistoricalGraceView(db: Database.Database, ns: string, boot: HistoricalBootstrap): ProjectedView {
  const { view } = boot;
  const { effectiveDeadline: deadline } = view;
  if (!view.nodes || !view.deadlinePassed || !deadline) return view;
  const nodes = { ...view.nodes };
  for (const node of boot.spec.nodes) {
    const projected = nodes[node.nodeId];
    if (!projected?.allowedCommands.includes('submit_delivery')) continue;
    const eligible = (slot: NodeSpec['slots'][number]) =>
      draftEligibleForGrace(db, ns, boot, node, slot.slotId, deadline, 'scalar') !== undefined ||
      draftEligibleForGrace(db, ns, boot, node, slot.slotId, deadline, 'artifact_ref') !== undefined;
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
  if (!anchor || anchor.learnerId !== actor.principalId || !isHistoricalTimedRun(db, anchor)) {
    const raw = await engine.getView(actor, runId);
    if (!raw.ok) return raw;
    const hinted = await projectPreSubmitHints(handle, actor, runId, raw.value);
    return { ok: true as const, value: await sanitizeProjectedViewForActor(handle, actor, runId, hinted) };
  }
  const boot = await engine.getAuthorizedRunBootstrap(actor, runId);
  if (!boot.ok) return boot;
  const graceView = projectHistoricalGraceView(db, actor.namespaceId, boot.value);
  const hinted = await projectPreSubmitHints(handle, actor, runId, graceView);
  return { ok: true as const, value: await sanitizeProjectedViewForActor(handle, actor, runId, hinted, boot.value.spec) };
}
