import { z } from 'zod';
import { KERNEL_ID_PATTERN, type KernelCommand, type TelemetryEventInput } from '@learning-kernel/core';

const id = z.string().min(1).max(128).regex(KERNEL_ID_PATTERN);
const revision = z.number().int().nonnegative();
const envelope = { operationId: id, runId: id };
const artifact = z.strictObject({
  schemaVersion: z.number().int().positive(), artifactId: id, revision: z.number().int().positive(),
  driverId: z.string().min(1), driverVersion: z.string().min(1), contentHash: z.string().min(1), mimeType: z.string().min(1),
  sourceRef: z.strictObject({ resourceId: z.string(), resourceVersion: z.string(), locator: z.unknown(), verificationLevel: z.enum(['verified_by_driver', 'client_declared', 'unverified']) }).optional(),
});
const scalar = z.strictObject({ kind: z.literal('scalar'), value: z.union([z.string(), z.number().finite(), z.boolean(), z.array(z.string())]) });
const blank = z.strictObject({ kind: z.literal('explicit_blank') });
const ref = z.strictObject({ kind: z.literal('artifact_ref'), ref: artifact });
const direct = z.discriminatedUnion('kind', [scalar, blank, ref]);
const payload = z.discriminatedUnion('kind', [scalar, blank, ref, z.strictObject({
  kind: z.literal('reuse_delivery'), sourceRunId: id.optional(), sourceDeliveryId: id, sourceSlotId: id, frozenPayload: direct.optional(),
})]);
const target = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('slot'), deliveryId: id, slotId: id, unitId: z.string().min(1), objectiveId: id.optional() }),
  z.strictObject({ scope: z.literal('attempt_joint'), attemptId: id, triggerDeliveryId: id, deliveryWatermarkRunSeq: revision, unitId: z.string().min(1), objectiveId: id.optional() }),
]);
const observationType = z.union([z.enum(['reveal', 'hint', 'scaffold_used', 'timer_span']), z.string().regex(/^custom:.+$/)]);
const schema = z.union([
  z.strictObject({ ...envelope, kind: z.literal('submit_delivery'), nodeId: id,
    attemptIntent: z.discriminatedUnion('mode', [z.strictObject({ mode: z.literal('continue'), attemptId: id }), z.strictObject({ mode: z.literal('start_new'), expectedAttemptCount: revision })]),
    entries: z.array(z.strictObject({ slotId: id, payload, amendsDeliveryId: id.optional() })).min(1), clientElapsedMs: z.number().finite().nonnegative().optional(),
  }),
  z.strictObject({ ...envelope, kind: z.literal('record_observation'), nodeId: id.optional(), attemptId: id.optional(), observationType, meta: z.record(z.string(), z.unknown()) }),
  z.strictObject({ ...envelope, kind: z.literal('record_verdict'), action: z.literal('assert'), target,
    lane: z.string().min(1), expectedRevision: z.union([revision, z.literal('append_only')]),
    outcome: z.enum(['correct', 'incorrect', 'partial', 'incomplete', 'uncertain', 'unscorable']), score: z.number().finite().optional(),
    grade: z.string().optional(), diagnosticTags: z.array(z.string()).optional(), rationale: z.string().optional(),
  }),
  z.strictObject({ ...envelope, kind: z.literal('record_verdict'), action: z.literal('revoke'), revokedFactId: id, expectedRevision: revision, rationale: z.string().optional() }),
  z.strictObject({ ...envelope, kind: z.literal('update_runtime_override'), expectedPolicyRevision: revision, expectedDeadlineRevision: revision.optional(),
    patch: z.strictObject({ reviewReleased: z.boolean().optional(), deadlineExtendedTo: z.iso.datetime().optional() }),
  }),
]);

export function isKernelCommand(value: unknown): value is KernelCommand {
  return schema.safeParse(value).success;
}

const telemetryBody = z.strictObject({
  events: z.array(z.strictObject({
    runId: id, nodeId: id.optional(), eventType: z.string().min(1).max(128),
    clientAt: z.iso.datetime({ offset: true }), payload: z.record(z.string(), z.unknown()),
  })).max(200),
});

export function isKernelTelemetryBody(value: unknown): value is { readonly events: readonly TelemetryEventInput[] } {
  return telemetryBody.safeParse(value).success;
}
