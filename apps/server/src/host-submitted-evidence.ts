import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  KERNEL_ID_PATTERN,
  computeJcsDigest,
  type ActorContext,
  type ArtifactRef,
  type DeliveryFact,
  type KernelCommand,
  type KernelError,
  type RunAnchor,
  type RunId,
} from '@learning-kernel/core';
import { InkArtifactDriver, deriveInkArtifactId, type RestartableOwnClassKernel } from '@ownclass/plugins';
import { noteDocSchema, scratchEvidenceSchema, type ScratchEvidence } from '@tutor/contract';
import { z } from 'zod';
import { hasCachedSqliteTable, registerInitializedSqliteTables } from './host-memo-store.js';

export const inkArtifactRefSchema = z.object({
  schemaVersion: z.literal(1),
  artifactId: z.custom<ArtifactRef['artifactId']>(value => typeof value === 'string' && KERNEL_ID_PATTERN.test(value)),
  revision: z.number().int().positive(),
  driverId: z.literal('ownclass.ink'),
  driverVersion: z.string(),
  contentHash: z.custom<ArtifactRef['contentHash']>(value => typeof value === 'string' && /^sha256:jcs-v1:[0-9a-f]{64}$/.test(value)),
  mimeType: z.string(),
});
const strictInkArtifactRefSchema = inkArtifactRefSchema.strict();
const artifactRow = z.object({ namespace_id: z.string(), run_id: z.string(), delivery_id: z.string(), ink_ref_json: z.string() });
const evidenceRow = z.object({ scratch_json: z.string(), ink_ref_json: z.string().nullable(), ink_unverified: z.union([z.literal(0), z.literal(1)]) });
const renderedInk = z.object({ hasPng: z.literal(true), strokeCount: z.number().int().nonnegative(),
  pngSize: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }) });

interface Scope {
  readonly namespaceId: string;
  readonly runId: string;
  readonly nodeId: string;
}
const key = (scope: Scope) => [scope.namespaceId, scope.runId, scope.nodeId] as const;

export function ensureSubmittedEvidenceSchema(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS host_submitted_evidence (
    namespace_id TEXT NOT NULL, run_id TEXT NOT NULL, node_id TEXT NOT NULL, delivery_id TEXT NOT NULL,
    scratch_json TEXT NOT NULL, ink_ref_json TEXT, ink_unverified INTEGER NOT NULL,
    PRIMARY KEY(namespace_id, run_id, node_id, delivery_id)
  );
  CREATE TABLE IF NOT EXISTS host_native_submission_scratch (
    namespace_id TEXT NOT NULL, run_id TEXT NOT NULL, node_id TEXT NOT NULL, operation_id TEXT NOT NULL,
    command_hash TEXT NOT NULL, scratch_json TEXT NOT NULL,
    PRIMARY KEY(namespace_id, run_id, node_id, operation_id, command_hash)
  )`);
  registerInitializedSqliteTables(db, ['host_submitted_evidence', 'host_native_submission_scratch']);
}

export function restoreSubmittedEvidence(db: Database.Database, scope: Scope, deliveryId: string, input: {
  scratch: ScratchEvidence; ink?: ArtifactRef; inkUnverified: boolean;
}) {
  const scratch = scratchEvidenceSchema.parse(input.scratch);
  const ink = input.ink && inkArtifactRefSchema.parse(input.ink);
  db.prepare('INSERT OR IGNORE INTO host_submitted_evidence VALUES (?,?,?,?,?,?,?)')
    .run(...key(scope), deliveryId, JSON.stringify(scratch), ink ? JSON.stringify(ink) : null, Number(input.inkUnverified));
}

export function sealScratchSnapshot(
  scope: Scope,
  draft: { readonly revision: number; readonly draft: unknown } | undefined,
): ScratchEvidence {
  const document = draft ? noteDocSchema.parse(draft.draft) : null;
  const bodySha256 = document && createHash('sha256').update(JSON.stringify(document)).digest('hex');
  return scratchEvidenceSchema.parse(draft && bodySha256 && document?.ink.strokes.length ? {
    state: 'frozen',
    versionId: createHash('sha256').update(JSON.stringify([...key(scope), draft.revision, bodySha256])).digest('hex'),
    revision: draft.revision, bodySha256, document,
  } : { state: 'none' });
}

/** Seal the scratch snapshot inside the SQLite transaction that persists its delivery. */
function stageNativeSubmissionScratch(
  db: Database.Database, scope: Scope,
  command: Extract<KernelCommand, { kind: 'submit_delivery' }>,
  draft: { readonly revision: number; readonly draft: unknown } | undefined,
) {
  const scratch = sealScratchSnapshot(scope, draft);
  db.prepare(`INSERT INTO host_native_submission_scratch VALUES (?,?,?,?,?,?)
    ON CONFLICT(namespace_id,run_id,node_id,operation_id,command_hash) DO UPDATE SET scratch_json=excluded.scratch_json`)
    .run(...key(scope), command.operationId, computeJcsDigest(command), JSON.stringify(scratch));
}

function commandErr(status: 400 | 403 | 409 | 503, code: KernelError['code'], message: string) {
  return { ok: false as const, status, body: { ok: false as const, error: { code, message, retryable: status === 503 } } };
}

export function unwrapCommandCompanionInk(
  rawBody: unknown,
  validateCommand: (value: unknown) => value is KernelCommand,
):
  | { readonly ok: true; readonly cmd: KernelCommand; readonly companionInk: ArtifactRef | undefined }
  | ReturnType<typeof commandErr> {
  if (typeof rawBody === 'object' && rawBody !== null && !Array.isArray(rawBody) && 'companionInk' in rawBody) {
    const { companionInk: rawCompanion, ...pure } = rawBody as Record<string, unknown>;
    if (!validateCommand(pure) || pure.kind !== 'submit_delivery') {
      return commandErr(400, 'VALIDATION_FAILED', 'Invalid command payload.');
    }
    if (rawCompanion === undefined) return { ok: true, cmd: pure, companionInk: undefined };
    const parsed = strictInkArtifactRefSchema.safeParse(rawCompanion);
    if (!parsed.success) return commandErr(400, 'VALIDATION_FAILED', 'Invalid companionInk payload.');
    return { ok: true, cmd: pure, companionInk: parsed.data };
  }
  if (!validateCommand(rawBody)) return commandErr(400, 'VALIDATION_FAILED', 'Invalid command payload.');
  return { ok: true, cmd: rawBody, companionInk: undefined };
}

export async function prepareNativeSubmissionEvidence(input: {
  readonly handle: RestartableOwnClassKernel;
  readonly db: Database.Database;
  readonly actor: ActorContext;
  readonly anchor: RunAnchor | undefined;
  readonly runId: RunId;
  readonly command: Extract<KernelCommand, { readonly kind: 'submit_delivery' }>;
  readonly companionInk: ArtifactRef | undefined;
  readonly readScratchDraft: (learnerOpaqueId: string, nodeId: string) => { readonly revision: number; readonly draft: unknown } | undefined;
  readonly hasBoundFrozenDraft: (scope: Scope, ref: ArtifactRef) => boolean;
}): Promise<
  | { readonly ok: true; readonly writeCompanion: ((delivery: DeliveryFact) => void) | undefined }
  | ReturnType<typeof commandErr>
> {
  const { handle, db, actor, anchor, runId, command, companionInk, readScratchDraft, hasBoundFrozenDraft } = input;
  if (!anchor || anchor.namespaceId !== actor.namespaceId || anchor.learnerId !== actor.principalId) {
    if (companionInk !== undefined) {
      return commandErr(403, 'UNAUTHORIZED', 'Companion handwriting requires the run learner.');
    }
    return { ok: true, writeCompanion: undefined };
  }

  const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, runId);
  if (!boot.ok) {
    const status = boot.error.code === 'UNAUTHORIZED' ? 403 : boot.error.code === 'CAPABILITY_UNAVAILABLE' ? 503
      : boot.error.code === 'CONCURRENCY_CONFLICT' || boot.error.code === 'IDEMPOTENCY_CONFLICT' ? 409 : 400;
    return { ok: false, status, body: boot };
  }

  const scope: Scope = { namespaceId: actor.namespaceId, runId, nodeId: command.nodeId };
  const projectedNode = boot.value.view.nodes?.[command.nodeId];
  const priorDelivery = projectedNode?.attempts?.flatMap(a => a.deliveries).find(d => d.operationId === command.operationId);
  if (priorDelivery) {
    const priorRow = importedEvidence(db, scope, priorDelivery.factId);
    const priorInk = priorRow?.ink_ref_json ? inkArtifactRefSchema.parse(JSON.parse(priorRow.ink_ref_json)) : undefined;
    const sameCompanion =
      (priorInk === undefined && companionInk === undefined) ||
      (priorInk !== undefined && companionInk !== undefined && computeJcsDigest(priorInk) === computeJcsDigest(companionInk));
    if (!sameCompanion) {
      return commandErr(409, 'IDEMPOTENCY_CONFLICT', '伴随手写引用与原提交操作不一致。');
    }
    return { ok: true, writeCompanion: undefined };
  }

  if (companionInk !== undefined) {
    if (handle.app.kernel.engine._hasRecordedOperation(runId, command.operationId)) {
      return commandErr(409, 'IDEMPOTENCY_CONFLICT', '操作 ID 已被其他命令占用。');
    }
    const specNode = boot.value.spec.nodes.find(n => n.nodeId === command.nodeId);
    const hasPrimaryInk = command.entries.some(({ payload }) => {
      const direct = payload.kind === 'reuse_delivery' ? payload.frozenPayload : payload;
      return direct?.kind === 'artifact_ref' && direct.ref.driverId === 'ownclass.ink';
    });
    const hybridSlot = specNode?.slots.find(
      s => s.acceptKinds.includes('scalar') && s.acceptKinds.includes('artifact_ref') && s.artifactDriverId === 'ownclass.ink',
    );
    const hasScalarOnHybrid = hybridSlot !== undefined && command.entries.some(e => {
      const direct = e.payload.kind === 'reuse_delivery' ? e.payload.frozenPayload : e.payload;
      return e.slotId === hybridSlot.slotId && direct?.kind === 'scalar';
    });
    if (!projectedNode || !specNode || hasPrimaryInk || !hasScalarOnHybrid) {
      return commandErr(400, 'VALIDATION_FAILED', '当前提交不支持携带伴随手写工件。');
    }
    const validOwner =
      companionInk.driverVersion === '1.0.0' &&
      (hasBoundFrozenDraft(scope, companionInk) || companionInk.artifactId === deriveInkArtifactId(actor.namespaceId, companionInk.contentHash));
    if (!validOwner) {
      return commandErr(400, 'VALIDATION_FAILED', '伴随手写工件不属于当前租户或题目会话。');
    }
    const driver = handle.app.artifactDrivers.get(`${companionInk.driverId}@${companionInk.driverVersion}`);
    const rendered = driver instanceof InkArtifactDriver ? await driver.renderReadOnly(companionInk) : undefined;
    if (!rendered?.ok || !renderedInk.safeParse(rendered.value.representation).success) {
      return commandErr(400, 'VALIDATION_FAILED', '无法核验伴随手写作答的只读快照。');
    }
  }

  if (!projectedNode) return { ok: true, writeCompanion: undefined };
  const draft = readScratchDraft(anchor.learnerOpaqueId, command.nodeId);
  return {
    ok: true,
    writeCompanion: (delivery: DeliveryFact) => {
      if (companionInk) {
        restoreSubmittedEvidence(db, scope, delivery.factId, {
          scratch: sealScratchSnapshot(scope, draft),
          ink: companionInk,
          inkUnverified: false,
        });
      } else {
        stageNativeSubmissionScratch(db, scope, command, draft);
      }
    },
  };
}

function readNativeSubmissionScratch(db: Database.Database, scope: Scope, delivery: DeliveryFact) {
  const row = z.object({ scratch_json: z.string() }).optional().parse(db.prepare(`SELECT scratch_json FROM host_native_submission_scratch
    WHERE namespace_id=? AND run_id=? AND node_id=? AND operation_id=? AND command_hash=?`)
    .get(...key(scope), delivery.operationId, delivery.payloadHash));
  return row ? scratchEvidenceSchema.parse(JSON.parse(row.scratch_json)) : undefined;
}

function importedEvidence(db: Database.Database, scope: Scope, deliveryId: string) {
  return evidenceRow.optional().parse(db.prepare(`SELECT scratch_json, ink_ref_json, ink_unverified FROM host_submitted_evidence
    WHERE namespace_id=? AND run_id=? AND node_id=? AND delivery_id=?`).get(...key(scope), deliveryId));
}

export function submittedInkRefs(db: Database.Database, scope: Scope, delivery: DeliveryFact): readonly ArtifactRef[] {
  const refs = delivery.entries.flatMap(({ payload }) => {
    const direct = payload.kind === 'reuse_delivery' ? payload.frozenPayload : payload;
    return direct?.kind === 'artifact_ref' && direct.ref.driverId === 'ownclass.ink' ? [direct.ref] : [];
  });
  const imported = importedEvidence(db, scope, delivery.factId);
  return imported?.ink_ref_json ? [...refs, inkArtifactRefSchema.parse(JSON.parse(imported.ink_ref_json))] : refs;
}

/** An authorized effective delivery is the only read input. Draft/latest artifacts have no role here. */
export async function readSubmittedEvidence(handle: RestartableOwnClassKernel, db: Database.Database, scope: Scope, delivery?: DeliveryFact) {
  const imported = delivery && importedEvidence(db, scope, delivery.factId);
  const scratchEvidence = imported ? scratchEvidenceSchema.parse(JSON.parse(imported.scratch_json))
    : delivery ? readNativeSubmissionScratch(db, scope, delivery) ?? { state: 'legacy_unverified' as const }
      : { state: 'none' as const };
  const inkRefs = delivery ? submittedInkRefs(db, scope, delivery) : [];
  const inkRef = inkRefs.length === 1 ? inkRefs[0] : undefined;
  const driver = inkRef && handle.app.artifactDrivers.get(`${inkRef.driverId}@${inkRef.driverVersion}`);
  const projection = driver instanceof InkArtifactDriver && inkRef ? await driver.renderReadOnly(inkRef) : undefined;
  const image = projection?.ok ? renderedInk.safeParse(projection.value.representation).data : undefined;
  const inkState = image ? 'frozen' : inkRefs.length > 0 || imported?.ink_unverified ? 'legacy_unverified' : 'none';
  return { scratchEvidence, inkState, ink: image && inkRef ? { ref: inkRef, ...image } : null } as const;
}

export function eraseSubmittedEvidence(db: Database.Database, namespaceId: string, runId: string) {
  for (const table of ['host_submitted_evidence', 'host_native_submission_scratch']) {
    if (hasCachedSqliteTable(db, table)) db.prepare(`DELETE FROM ${table} WHERE namespace_id=? AND run_id=?`).run(namespaceId, runId);
  }
}


export function importedInkOwnership(db: Database.Database) {
  if (!hasCachedSqliteTable(db, 'host_submitted_evidence')) return [];
  return z.array(artifactRow).parse(db.prepare(
    'SELECT namespace_id, run_id, delivery_id, ink_ref_json FROM host_submitted_evidence WHERE ink_ref_json IS NOT NULL',
  ).all()).map(row => ({ ...row, ref: inkArtifactRefSchema.parse(JSON.parse(row.ink_ref_json)) }));
}

export function formatSubmittedInk(evidence: Awaited<ReturnType<typeof readSubmittedEvidence>>, scope: Scope, toUuid: (id: string) => string) {
  const { ink } = evidence;
  if (!ink) return null;
  const { ref, pngSize, strokeCount } = ink;
  const query = new URLSearchParams({ runId: scope.runId, nodeId: scope.nodeId });
  const documentUrl = `/api/kernel/artifacts/${ref.driverId}/${ref.artifactId}/${ref.revision}?${query}`;
  return { inkId: toUuid(`${ref.artifactId}@${ref.revision}`), pngUrl: `${documentUrl}&format=png`, documentUrl,
    hasStrokes: strokeCount > 0, ...pngSize };
}
