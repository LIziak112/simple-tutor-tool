import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { KERNEL_ID_PATTERN, computeJcsDigest, type ArtifactRef, type DeliveryFact, type KernelCommand } from '@learning-kernel/core';
import { InkArtifactDriver, type RestartableOwnClassKernel } from '@ownclass/plugins';
import { noteDocSchema, scratchEvidenceSchema, type ScratchEvidence } from '@tutor/contract';
import { z } from 'zod';

export const inkArtifactRefSchema = z.object({
  schemaVersion: z.literal(1),
  artifactId: z.custom<ArtifactRef['artifactId']>(value => typeof value === 'string' && KERNEL_ID_PATTERN.test(value)),
  revision: z.number().int().positive(),
  driverId: z.literal('ownclass.ink'),
  driverVersion: z.string(),
  contentHash: z.custom<ArtifactRef['contentHash']>(value => typeof value === 'string' && /^sha256:jcs-v1:[0-9a-f]{64}$/.test(value)),
  mimeType: z.string(),
});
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
}

export function restoreSubmittedEvidence(db: Database.Database, scope: Scope, deliveryId: string, input: {
  scratch: ScratchEvidence; ink?: ArtifactRef; inkUnverified: boolean;
}) {
  const scratch = scratchEvidenceSchema.parse(input.scratch);
  const ink = input.ink && inkArtifactRefSchema.parse(input.ink);
  db.prepare('INSERT OR IGNORE INTO host_submitted_evidence VALUES (?,?,?,?,?,?,?)')
    .run(...key(scope), deliveryId, JSON.stringify(scratch), ink ? JSON.stringify(ink) : null, Number(input.inkUnverified));
}

/** Seal the scratch snapshot inside the SQLite transaction that persists its delivery. */
export function stageNativeSubmissionScratch(
  db: Database.Database, scope: Scope,
  command: Extract<KernelCommand, { kind: 'submit_delivery' }>,
  draft: { readonly revision: number; readonly draft: unknown } | undefined,
) {
  const document = draft ? noteDocSchema.parse(draft.draft) : null;
  const bodySha256 = document && createHash('sha256').update(JSON.stringify(document)).digest('hex');
  const scratch = scratchEvidenceSchema.parse(draft && bodySha256 && document?.ink.strokes.length ? {
    state: 'frozen',
    versionId: createHash('sha256').update(JSON.stringify([...key(scope), draft.revision, bodySha256])).digest('hex'),
    revision: draft.revision, bodySha256, document,
  } : { state: 'none' });
  db.prepare(`INSERT INTO host_native_submission_scratch VALUES (?,?,?,?,?,?)
    ON CONFLICT(namespace_id,run_id,node_id,operation_id,command_hash) DO UPDATE SET scratch_json=excluded.scratch_json`)
    .run(...key(scope), command.operationId, computeJcsDigest(command), JSON.stringify(scratch));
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
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  for (const table of ['host_submitted_evidence', 'host_native_submission_scratch']) {
    if (exists.get(table)) db.prepare(`DELETE FROM ${table} WHERE namespace_id=? AND run_id=?`).run(namespaceId, runId);
  }
}


export function importedInkOwnership(db: Database.Database) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_submitted_evidence'").get()) return [];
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
