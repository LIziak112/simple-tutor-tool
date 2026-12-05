import crypto from 'node:crypto';
import type { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import {
  noteDocSchema, parseFrozenKernelInkDraft, parseKernelInkDraftString, questionPublicSchema,
  writeKernelAnswerDraftSchema, writeKernelScratchDraftSchema,
} from '@tutor/contract';
import {
  KERNEL_ID_PATTERN,
  type ActorContext,
  type ArtifactId,
  type ArtifactRef,
  type Clock,
  type CohortId,
  type HostAnchor,
  type KernelCommand,
  type KernelErrorCode,
  type NamespaceId,
  type NodeId,
  type OperationId,
  type PolicyBundle,
  type PublicContentItem,
  type RunId,
  type StartRunSpecInput,
  type TelemetryEventInput,
} from '@learning-kernel/core';
import {
  AnnotationArtifactDriver,
  InkArtifactDriver,
  OutboxWrongBookProjector,
  type RestartableOwnClassKernel,
} from '@ownclass/plugins';
import { AssignmentError, type AssignmentService } from './assignment-service.js';
import type { CourseLearningService } from './course-learning-service.js';
import { projectPreSubmitHints } from './course-lesson-policy.js';
import {
  allowsHistoricalGraceDelivery, bindFrozenDraftInk, boundFrozenDraftInk, isHistoricalTimedRun,
  projectHistoricalGraceView, readAnswerDraft, readHistoricalGraceView, saveAnswerDraft,
} from './host-answer-drafts.js';
import { inkArtifactRefSchema, stageNativeSubmissionScratch, submittedInkRefs } from './host-submitted-evidence.js';
import { historicalSelfRevision, readReleasedHistoricalReview } from './learning-review-projection.js';
import type { MultiKernelHostBundle } from './multikernel-coordinator.js';
import { effectiveOrderingQuestion, frozenOrderingReview } from './ordering-review-policy.js';
import type { WrongPracticeService } from './wrong-practice-service.js';

const kernelId = z.string().min(1).max(128).regex(KERNEL_ID_PATTERN);
const specVer = z.string().min(1).max(64);
const nonNegCount = z.number().int().nonnegative();
const stringList = z.array(z.string());
const envelope = { operationId: kernelId, runId: kernelId };

const artifactSchema = z.strictObject({
  schemaVersion: z.number().int().positive(),
  artifactId: kernelId,
  revision: z.number().int().positive(),
  driverId: z.string().min(1),
  driverVersion: z.string().min(1),
  contentHash: z.string().min(1),
  mimeType: z.string().min(1),
  sourceRef: z
    .strictObject({
      resourceId: z.string(),
      resourceVersion: z.string(),
      locator: z.unknown(),
      verificationLevel: z.enum(['verified_by_driver', 'client_declared', 'unverified']),
    })
    .optional(),
});
const scalarPayload = z.strictObject({
  kind: z.literal('scalar'),
  value: z.union([z.string(), z.number().finite(), z.boolean(), z.array(z.string())]),
});
const blankPayload = z.strictObject({ kind: z.literal('explicit_blank') });
const refPayload = z.strictObject({ kind: z.literal('artifact_ref'), ref: artifactSchema });
const directPayload = z.discriminatedUnion('kind', [scalarPayload, blankPayload, refPayload]);
const deliveryPayload = z.discriminatedUnion('kind', [
  scalarPayload,
  blankPayload,
  refPayload,
  z.strictObject({
    kind: z.literal('reuse_delivery'), sourceRunId: kernelId.optional(), sourceDeliveryId: kernelId,
    sourceSlotId: kernelId, frozenPayload: directPayload.optional(),
  }),
]);
const verdictTarget = z.discriminatedUnion('scope', [
  z.strictObject({
    scope: z.literal('slot'), deliveryId: kernelId, slotId: kernelId, unitId: z.string().min(1),
    objectiveId: kernelId.optional(),
  }),
  z.strictObject({
    scope: z.literal('attempt_joint'), attemptId: kernelId, triggerDeliveryId: kernelId,
    deliveryWatermarkRunSeq: nonNegCount, unitId: z.string().min(1), objectiveId: kernelId.optional(),
  }),
]);
const observationType = z.union([
  z.enum(['reveal', 'hint', 'scaffold_used', 'timer_span']),
  z.string().regex(/^custom:.+$/),
]);
const kernelCommandSchema = z.union([
  z.strictObject({
    ...envelope,
    kind: z.literal('submit_delivery'),
    nodeId: kernelId,
    attemptIntent: z.discriminatedUnion('mode', [
      z.strictObject({ mode: z.literal('continue'), attemptId: kernelId }),
      z.strictObject({ mode: z.literal('start_new'), expectedAttemptCount: nonNegCount }),
    ]),
    entries: z.array(z.strictObject({ slotId: kernelId, payload: deliveryPayload, amendsDeliveryId: kernelId.optional() })).min(1),
    clientElapsedMs: z.number().finite().nonnegative().optional(),
  }),
  z.strictObject({
    ...envelope,
    kind: z.literal('record_observation'),
    nodeId: kernelId.optional(),
    attemptId: kernelId.optional(),
    observationType,
    meta: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    ...envelope,
    kind: z.literal('record_verdict'),
    action: z.literal('assert'),
    target: verdictTarget,
    lane: z.string().min(1),
    expectedRevision: z.union([nonNegCount, z.literal('append_only')]),
    outcome: z.enum(['correct', 'incorrect', 'partial', 'incomplete', 'uncertain', 'unscorable']),
    score: z.number().finite().optional(),
    grade: z.string().optional(),
    diagnosticTags: z.array(z.string()).optional(),
    rationale: z.string().optional(),
  }),
  z.strictObject({
    ...envelope,
    kind: z.literal('record_verdict'),
    action: z.literal('revoke'),
    revokedFactId: kernelId,
    expectedRevision: nonNegCount,
    rationale: z.string().optional(),
  }),
  z.strictObject({
    ...envelope,
    kind: z.literal('update_runtime_override'),
    expectedPolicyRevision: nonNegCount,
    expectedDeadlineRevision: nonNegCount.optional(),
    patch: z.strictObject({ reviewReleased: z.boolean().optional(), deadlineExtendedTo: z.iso.datetime().optional() }),
  }),
]);

function isKernelCommand(value: unknown): value is KernelCommand {
  return kernelCommandSchema.safeParse(value).success;
}

const telemetryBodySchema = z.strictObject({
  events: z
    .array(
      z.strictObject({
        runId: kernelId,
        nodeId: kernelId.optional(),
        eventType: z.string().min(1).max(128),
        clientAt: z.iso.datetime({ offset: true }),
        payload: z.record(z.string(), z.unknown()),
      }),
    )
    .max(200),
});

function isKernelTelemetryBody(value: unknown): value is { readonly events: readonly TelemetryEventInput[] } {
  return telemetryBodySchema.safeParse(value).success;
}

const feedbackRuleSchema = z.strictObject({
  verdictFields: z.array(z.enum(['outcome', 'score', 'grade', 'diagnostic_tags', 'rationale'])),
  assetKeys: stringList,
});
const policyOverridesSchema = z
  .strictObject({
    presetId: z.string().optional(),
    retry: z.strictObject({
      maxAttempts: z.union([nonNegCount, z.literal('unlimited')]),
      lockOn: z.array(z.enum(['correct', 'revealed', 'any_submit'])),
      allowAmendOnIncomplete: z.boolean(),
      maxAmendmentsPerAttempt: nonNegCount,
      allowPostRevealPractice: z.boolean(),
    }),
    reveal: z.strictObject({
      allowWhen: z.enum(['never', 'after_wrong', 'after_any_submit', 'anytime']),
      allowHintBeforeSubmit: z.boolean(),
      allowedScaffolds: stringList,
    }),
    feedback: z.strictObject({
      mode: z.enum(['progressive', 'immediate_full', 'run_summary_only', 'manual_release']),
      onWrongOrIncomplete: feedbackRuleSchema,
      onCorrectOrRevealed: feedbackRuleSchema,
      progressiveHintAssetKeys: stringList.optional(),
      allowPerNodeBreakdown: z.boolean(),
    }),
    rollup: z.strictObject({
      lanePrecedence: stringList,
      objectiveLanes: stringList,
      excludeSelfAuthoredFromObjective: z.boolean(),
      fallbackToSelfAuthoredOnRevoke: z.boolean(),
      unitAggregation: z.enum(['all_correct', 'mean_score', 'worst_outcome']),
      attemptAggregation: z.enum(['first_attempt', 'latest_attempt', 'best_attempt', 'first_pre_reveal']),
      summaryBasis: z.enum(['objective_only', 'objective_and_self_combined', 'split_display']),
      allowQuerySummaryBasisSwitch: z.boolean().optional(),
      denominatorPolicy: z.enum(['evaluated_only', 'all_required_nodes']).optional(),
    }),
    timing: z.strictObject({
      mode: z.enum(['none', 'hard_deadline', 'soft_target']),
      limitSeconds: z.number().finite().nonnegative().optional(),
      fixedDeadlineAt: z.iso.datetime().optional(),
      sharedClockScope: z.enum(['node', 'run']).optional(),
      blockAmendAfterDeadline: z.boolean().optional(),
      gracePeriodSeconds: z.number().finite().nonnegative().optional(),
    }),
    customPlugin: z
      .strictObject({ pluginId: z.string().min(1), version: specVer, params: z.record(z.string(), z.unknown()).optional() })
      .optional(),
  })
  .partial();
const registeredStartSchema = z.object({
  operationId: kernelId,
  spec: z.strictObject({ kind: z.literal('registered'), specId: kernelId, specVersion: specVer }),
  policyOverrides: policyOverridesSchema.optional(),
  cohortId: kernelId.optional(),
  hostAnchor: z.strictObject({ containerType: z.string().min(1).max(128), containerId: kernelId, locator: z.unknown().optional() }).optional(),
});

type RegisteredKernelStart = {
  readonly operationId: OperationId;
  readonly spec: Extract<StartRunSpecInput, { readonly kind: 'registered' }>;
  readonly policyOverrides?: Partial<PolicyBundle>;
  readonly cohortId?: CohortId;
  readonly hostAnchor?: HostAnchor;
};

function isRegisteredKernelStart(value: unknown): value is RegisteredKernelStart {
  return registeredStartSchema.safeParse(value).success;
}

const specPresetOptionsSchema = z.strictObject({
  dueAt: z.string().optional(),
  gracePeriodSeconds: z.number().finite().nonnegative().optional(),
  denominatorPolicy: z.enum(['evaluated_only', 'all_required_nodes']).optional(),
  progressiveHintAssetKeys: stringList.optional(),
});

type PublishSpecInput = Parameters<RestartableOwnClassKernel['app']['compileAndPublish']>[1];

function toSpecPresetOptions(
  raw: z.infer<typeof specPresetOptionsSchema>,
): NonNullable<PublishSpecInput['presetOptions']> {
  return {
    ...(raw.dueAt !== undefined ? { dueAt: raw.dueAt } : {}),
    ...(raw.gracePeriodSeconds !== undefined ? { gracePeriodSeconds: raw.gracePeriodSeconds } : {}),
    ...(raw.denominatorPolicy !== undefined ? { denominatorPolicy: raw.denominatorPolicy } : {}),
    ...(raw.progressiveHintAssetKeys !== undefined
      ? { progressiveHintAssetKeys: raw.progressiveHintAssetKeys }
      : {}),
  };
}

const publishDocumentBodySchema = z.object({
  documentKind: z.string().trim().min(1).max(128),
  specId: z.string().trim().min(1).max(128).regex(KERNEL_ID_PATTERN),
  specVersion: z.string().trim().min(1).max(64),
  presetId: z.string().trim().min(1).max(128),
  presetOptions: specPresetOptionsSchema.optional(),
  source: z.unknown(),
});

export function statusForKernelError(code: KernelErrorCode): ContentfulStatusCode {
  switch (code) {
    case 'UNAUTHORIZED':
      return 403;
    case 'CONCURRENCY_CONFLICT':
    case 'IDEMPOTENCY_CONFLICT':
      return 409;
    case 'CAPABILITY_UNAVAILABLE':
      return 503;
    default:
      return 400;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidRunId(raw: string): raw is RunId {
  return raw.length > 0 && raw.length <= 128 && KERNEL_ID_PATTERN.test(raw);
}

function deriveScopedAnnotationArtifactId(namespaceId: string, runId: string, nodeId: string): ArtifactId {
  const digest = crypto.createHash('sha256').update(`${namespaceId}\0${runId}\0${nodeId}`, 'utf8').digest('hex').slice(0, 32);
  return `ann_${digest}` as ArtifactId;
}

function isValidArtifactId(raw: string): raw is ArtifactId {
  return /^[a-zA-Z0-9._-]{1,64}$/.test(raw) && !raw.includes('..');
}

type PortalHeaderReader = { req: { header: (name: string) => string | undefined } };

type KernelRuntimeRouteDeps = {
  readonly app: Hono;
  readonly handle: RestartableOwnClassKernel;
  readonly multiKernel: MultiKernelHostBundle;
  readonly clock: Clock;
  readonly assignments: AssignmentService;
  readonly courseLearning: CourseLearningService;
  readonly wrongPractice: WrongPracticeService;
  readonly wrongBookByNamespace: Map<NamespaceId, OutboxWrongBookProjector>;
  readonly isMaintenanceBusy: () => boolean;
  readonly authorizeLearningRun: (actor: ActorContext, runId: string, commandKind?: string, manualGrade?: boolean) => Promise<void>;
  readonly resolvePortalAndActor: (c: PortalHeaderReader) =>
    | { readonly ok: true; readonly actor: ActorContext }
    | { readonly ok: false; readonly status: 400 | 401; readonly message: string };
  readonly readJsonBounded: (req: Request) => Promise<
    | { readonly ok: true; readonly data: Record<string, unknown> }
    | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }
  >;
};

export function mountKernelRuntimeRoutes(deps: KernelRuntimeRouteDeps): void {
  const {
    app, handle, multiKernel, clock, assignments, courseLearning, wrongPractice, wrongBookByNamespace,
    isMaintenanceBusy, authorizeLearningRun, resolvePortalAndActor, readJsonBounded,
  } = deps;

  async function releasedHistoricalReview(
    actor: ActorContext,
    runId: RunId,
    boot: Parameters<typeof readReleasedHistoricalReview>[3],
  ) {
    if (actor.hostMeta?.['role'] !== 'student' || boot.view.summary === undefined) return;
    const nativeOrdering =
      frozenOrderingReview(handle.app.kernel.engine.getRunAnchor(runId)) === true &&
      boot.publicItems.some((item) => item.kind === 'ownclass.question.ordering');
    if (!boot.spec.specId.startsWith('v2_frozen_') && !nativeOrdering) return;
    const submitted = handle.app.kernel.store.db
      .prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND run_id=? AND student_id=? AND submitted_at IS NOT NULL')
      .get(actor.namespaceId, runId, actor.principalId);
    if (submitted) return readReleasedHistoricalReview(handle, actor, runId, boot);
  }

  function getRunTombstone(actor: ActorContext, runId: RunId) {
    const opaqueId = handle.app.kernel.engine.getPrincipalOpaqueId(actor.namespaceId, actor.principalId);
    return opaqueId ? multiKernel.authorityStore.getRunTombstone(actor.namespaceId, runId, opaqueId) : undefined;
  }

  app.post('/api/kernel/documents/publish', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const parsedPub = publishDocumentBodySchema.safeParse(body.data);
    if (!parsedPub.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: parsedPub.error.issues[0]?.message ?? 'Invalid publish payload.', retryable: false } }, 400);
    }
    const { documentKind, specId, specVersion, presetId, presetOptions, source } = parsedPub.data;
    const out = await handle.app.compileAndPublish(auth.actor, {
      documentKind,
      specId,
      specVersion,
      presetId,
      source,
      ...(presetOptions !== undefined ? { presetOptions: toSpecPresetOptions(presetOptions) } : {}),
    });
    return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
  });

  app.post('/api/kernel/artifacts/freeze', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const b = body.data;
    const driverKey = String(b['driverKey'] ?? '');

    let serverDerivedId: string | undefined;
    if (driverKey === 'ownclass.ink@1.0.0' && (b['runId'] !== undefined || b['nodeId'] !== undefined)) {
      const runId = b['runId'];
      const nodeId = b['nodeId'];
      if (typeof runId !== 'string' || !isValidRunId(runId) || typeof nodeId !== 'string' || !KERNEL_ID_PATTERN.test(nodeId)) {
        return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid ink scope.', retryable: false } }, 400);
      }
      return handle.app.kernel.engine._withWriteLock(runId, async () => {
        const anchor = handle.app.kernel.engine.getRunAnchor(runId);
        await authorizeLearningRun(auth.actor, runId, 'freeze_artifact');
        if (!anchor || anchor.learnerId !== auth.actor.principalId || multiKernel.getWritableRunOrigin(auth.actor, runId, anchor) === undefined) {
          return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid ink owner.', retryable: false } }, 403);
        }
        const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(auth.actor, runId);
        if (!boot.ok) return c.json(boot, statusForKernelError(boot.error.code));
        if (!boot.value.spec.nodes.some((node) => node.nodeId === nodeId && node.slots.some((slot) => slot.artifactDriverId === 'ownclass.ink'))) {
          return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Node has no ink slot.', retryable: false } }, 400);
        }
        const out = await handle.app.freezeArtifact(auth.actor, driverKey, b['rawContent']);
        if (out.ok) bindFrozenDraftInk(handle.app.kernel.store.db, { namespaceId: auth.actor.namespaceId, runId, nodeId }, inkArtifactRefSchema.parse(out.value));
        return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
      });
    }
    if (driverKey.startsWith('ownclass.annotation@')) {
      const rawRunId = typeof b['runId'] === 'string' ? b['runId'] : '';
      const rawNodeId = typeof b['nodeId'] === 'string' ? b['nodeId'] : '';
      if (!isValidRunId(rawRunId) || !rawNodeId || !KERNEL_ID_PATTERN.test(rawNodeId)) {
        return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Annotation freeze requires valid runId and nodeId.', retryable: false } }, 400);
      }
      await authorizeLearningRun(auth.actor, rawRunId, 'freeze_artifact');
      const viewRes = await handle.app.kernel.engine.getView(auth.actor, rawRunId);
      if (!viewRes.ok) return c.json(viewRes, statusForKernelError(viewRes.error.code));
      if (!viewRes.value.nodes?.[rawNodeId as keyof typeof viewRes.value.nodes]) {
        return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'nodeId does not belong to run.', retryable: false } }, 400);
      }
      serverDerivedId = deriveScopedAnnotationArtifactId(auth.actor.namespaceId, rawRunId, rawNodeId);
    }

    const out = await handle.app.freezeArtifact(auth.actor, driverKey, b['rawContent'], serverDerivedId);
    return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
  });

  app.post('/api/kernel/runs', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const b = body.data;
    if (isPlainObject(b) && isPlainObject(b['spec']) && b['spec']['kind'] === 'ad_hoc') {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: '临时试卷编写不对门户会话开放。', retryable: false } }, 403);
    }
    if (!isRegisteredKernelStart(b)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid registered startRun payload.', retryable: false } }, 400);
    }
    const startGuardInput = { spec: b.spec, ...(b.hostAnchor ? { hostAnchor: { ...b.hostAnchor } } : {}) };
    if (
      b.spec.specId.startsWith('v2_frozen_') ||
      assignments.blocksDirectStart(auth.actor.namespaceId, startGuardInput) ||
      courseLearning.blocksDirectStart(auth.actor.namespaceId, startGuardInput) ||
      wrongPractice.blocksDirectStart(startGuardInput)
    ) {
      throw new AssignmentError('UNAUTHORIZED', '请通过作业或课程入口开卷，不能绕过名单与策略。', 403);
    }
    return handle.app.kernel.engine._withWriteLock('__host_start_run__', async () => {
      if (!resolvePortalAndActor(c).ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Session expired.', retryable: false } }, 401);
      const out = await handle.app.kernel.startRun({
        actor: auth.actor,
        operationId: b.operationId,
        spec: b.spec,
        ...(b.policyOverrides !== undefined ? { policyOverrides: b.policyOverrides } : {}),
        ...(b.cohortId !== undefined ? { cohortId: b.cohortId } : {}),
        ...(b.hostAnchor !== undefined ? { hostAnchor: b.hostAnchor } : {}),
      });
      if (out.ok) {
        multiKernel.authorityStore.recordRunOriginErasureSeq({
          runId: out.value.run.runId, namespaceId: out.value.run.namespaceId,
          learnerOpaqueId: out.value.run.learnerOpaqueId, nowMs: Date.parse(clock.nowIso()) || Date.now(),
        });
      }
      return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
    });
  });

  app.post('/api/kernel/runs/:runId/commands', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const urlRunId = c.req.param('runId');
    if (!isValidRunId(urlRunId)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid runId format.', retryable: false } }, 400);
    }
    const cmd = body.data;
    if (!isKernelCommand(cmd)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid command payload.', retryable: false } }, 400);
    }
    if (cmd.runId !== urlRunId) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'URL runId does not match command.runId.', retryable: false } }, 400);
    }
    return handle.app.kernel.engine._withWriteLock(urlRunId, async () => {
      const anchor = handle.app.kernel.engine.getRunAnchor(urlRunId);
      if (
        anchor &&
        multiKernel.authorityStore.isRunErased({
          namespaceId: anchor.namespaceId, runId: urlRunId, learnerOpaqueId: anchor.learnerOpaqueId,
          originErasureSeq: multiKernel.authorityStore.getRunOriginErasureSeq(urlRunId) ?? 0,
        })
      ) {
        return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'This run was erased.', retryable: false } }, 409);
      }
      const frozenSelfReview =
        cmd.kind === 'record_verdict' &&
        cmd.action === 'assert' &&
        cmd.lane === 'self' &&
        (anchor?.specId.startsWith('v2_frozen_') || frozenOrderingReview(anchor) !== undefined) &&
        auth.actor.hostMeta?.['role'] === 'student';
      const manualGrade = cmd.kind === 'record_verdict' && cmd.action === 'assert' && cmd.lane === 'manual';
      await authorizeLearningRun(auth.actor, urlRunId, frozenSelfReview ? undefined : cmd.kind, manualGrade);
      if (frozenSelfReview) {
        const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(auth.actor, urlRunId);
        if (!boot.ok) return c.json(boot, statusForKernelError(boot.error.code));
        const released = await releasedHistoricalReview(auth.actor, urlRunId, boot.value);
        const { target } = cmd;
        const response =
          target.scope === 'slot' && target.objectiveId === undefined
            ? released?.outcomes.find(
                (row) =>
                  row.target.deliveryId === target.deliveryId &&
                  row.target.slotId === target.slotId &&
                  row.target.unitId === target.unitId,
              )
            : undefined;
        if (!response?.public.selfReviewAllowed || (cmd.outcome !== 'correct' && cmd.outcome !== 'incorrect') || cmd.expectedRevision === 'append_only') {
          return c.json({ ok: false, error: 'SELF_REVIEW_NOT_ALLOWED' }, 409);
        }
        const previous = response.related.find((v) => v.operationId === cmd.operationId && v.lane === 'self' && v.isSelfAuthored);
        const retry = previous && historicalSelfRevision(previous.grade) === cmd.expectedRevision + 1 && previous.outcome === cmd.outcome;
        if (!retry && (response.public.selfReview?.revision ?? 0) !== cmd.expectedRevision) {
          return c.json({ ok: false, error: 'SELF_REVIEW_REVISION_CONFLICT' }, 409);
        }
        const out = await handle.app.kernel.executeCommand(auth.actor, {
          kind: 'record_verdict',
          action: 'assert',
          lane: 'self',
          runId: cmd.runId,
          operationId: cmd.operationId,
          target: response.target,
          expectedRevision: retry ? previous.expectedRevision : response.casRevision,
          outcome: cmd.outcome,
          score: cmd.outcome === 'correct' ? 1 : 0,
          grade: `legacy-self:${cmd.expectedRevision + 1}`,
        });
        return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
      }
      const db = handle.app.kernel.store.db;
      let writeScratch: (() => void) | undefined;
      if (cmd.kind === 'submit_delivery' && anchor?.namespaceId === auth.actor.namespaceId && anchor.learnerId === auth.actor.principalId) {
        const view = await handle.app.kernel.engine.getView(auth.actor, urlRunId);
        if (!view.ok) return c.json(view, statusForKernelError(view.error.code));
        const node = view.value.nodes?.[cmd.nodeId];
        const prior = node?.attempts?.some((attempt) => attempt.deliveries.some((delivery) => delivery.operationId === cmd.operationId));
        if (node && !prior) {
          const scope = { namespaceId: auth.actor.namespaceId, runId: urlRunId, nodeId: cmd.nodeId };
          const scratchKey = [scope.namespaceId, anchor.learnerOpaqueId, scope.runId, scope.nodeId, 'scratch'].join('|');
          const draft = multiKernel.annotationStore.getAnnotation(scratchKey);
          writeScratch = () => stageNativeSubmissionScratch(db, scope, cmd, draft);
        }
      }
      if (cmd.kind === 'submit_delivery' && anchor && isHistoricalTimedRun(db, anchor)) {
        const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(auth.actor, urlRunId);
        if (!boot.ok) return c.json(boot, statusForKernelError(boot.error.code));
        const alreadyRecorded = handle.app.kernel.engine._hasRecordedOperation(urlRunId, cmd.operationId);
        if (!alreadyRecorded && !allowsHistoricalGraceDelivery(db, auth.actor.namespaceId, boot.value, cmd)) {
          return c.json({ ok: false, error: { code: 'DRAFT_REQUIRED', message: '只能补传截止前保存的答案。', retryable: false } }, 409);
        }
        if (!alreadyRecorded && boot.value.view.deadlinePassed) {
          for (const { payload } of cmd.entries) {
            if (payload.kind !== 'artifact_ref') continue;
            const driver = handle.app.artifactDrivers.get(payload.ref.driverId + '@' + payload.ref.driverVersion);
            if (!(await driver?.renderReadOnly?.(payload.ref))?.ok) {
              return c.json({ ok: false, error: { code: 'DRAFT_REQUIRED', message: '无法核验补传的手写作答。', retryable: false } }, 409);
            }
          }
        }
        const result = await handle.app.submitAndAutoGrade(auth.actor, cmd, writeScratch);
        if (!result.ok) return c.json(result, statusForKernelError(result.error.code));
        const baseView =
          anchor.learnerId === auth.actor.principalId
            ? projectHistoricalGraceView(db, auth.actor.namespaceId, { ...boot.value, view: result.value.view })
            : result.value.view;
        const view = await projectPreSubmitHints(handle, auth.actor, urlRunId, baseView);
        return c.json({ ok: true, value: { ...result.value, view } });
      }
      const out =
        cmd.kind === 'submit_delivery'
          ? await handle.app.submitAndAutoGrade(auth.actor, cmd, writeScratch)
          : await handle.app.kernel.executeCommand(auth.actor, cmd);
      if (!out.ok) return c.json(out, statusForKernelError(out.error.code));
      const view = await projectPreSubmitHints(handle, auth.actor, urlRunId, out.value.view);
      return c.json({ ok: true, value: { ...out.value, view } });
    });
  });

  app.on(['GET', 'PUT'], '/api/kernel/runs/:runId/answer-drafts/:nodeId/:slotId', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: 'CAPABILITY_UNAVAILABLE' }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: auth.message }, auth.status);
    const { runId, nodeId, slotId } = c.req.param();
    if (!isValidRunId(runId)) return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
    const writing = c.req.method === 'PUT';
    const body = writing ? await readJsonBounded(c.req.raw) : undefined;
    if (body && !body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const actor = auth.actor;
    const handleDraft = async () => {
      const anchor = handle.app.kernel.engine.getRunAnchor(runId);
      if (!anchor || anchor.namespaceId !== actor.namespaceId || anchor.learnerId !== actor.principalId) {
        return c.json({ ok: false, error: 'UNAUTHORIZED' }, 403);
      }
      await authorizeLearningRun(actor, runId, writing ? 'submit_delivery' : undefined);
      const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, runId);
      if (!boot.ok) return c.json(boot, statusForKernelError(boot.error.code));
      const node = boot.value.spec.nodes.find((n) => n.nodeId === nodeId);
      const slot = node?.slots.find((s) => s.slotId === slotId);
      const inkAlias =
        !slot &&
        node?.slots.some(
          (s) =>
            s.slotId + '__ink' === slotId &&
            s.acceptKinds.includes('scalar') &&
            s.artifactDriverId === 'ownclass.ink' &&
            s.acceptKinds.includes('artifact_ref'),
        );
      const inkDraft =
        inkAlias || (slot?.artifactDriverId === 'ownclass.ink' && slot.acceptKinds.includes('artifact_ref') && !slot.acceptKinds.includes('scalar'));
      if (!node || (!inkDraft && !slot?.acceptKinds.includes('scalar'))) {
        return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
      }
      const db = handle.app.kernel.store.db;
      const scope = { namespaceId: actor.namespaceId, runId, nodeId, slotId };
      c.header('Cache-Control', 'private, no-store');
      if (multiKernel.getWritableRunOrigin(actor, runId, anchor) === undefined) {
        return c.json({ ok: false, error: 'UNAUTHORIZED' }, 403);
      }
      if (!writing) return c.json({ ok: true, data: readAnswerDraft(db, scope) });
      const savedAt = clock.nowIso();
      const commands = boot.value.view.nodes?.[node.nodeId]?.allowedCommands;
      const deadline = boot.value.view.effectiveDeadline;
      if (
        db.prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND run_id=? AND student_id=? AND submitted_at IS NOT NULL').get(actor.namespaceId, runId, actor.principalId) ||
        boot.value.view.deadlinePassed ||
        (deadline && Date.parse(savedAt) >= Date.parse(deadline)) ||
        !(commands?.includes('submit_delivery') || commands?.includes('amend_delivery'))
      ) {
        return c.json({ ok: false, error: 'DRAFT_LOCKED' }, 409);
      }
      const input = writeKernelAnswerDraftSchema.safeParse(body?.data);
      if (!input.success) return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
      const frozen = inkDraft && parseFrozenKernelInkDraft(input.data.value);
      if (frozen) {
        const bound = boundFrozenDraftInk(db, scope, frozen.artifactId, frozen.revision);
        if (!bound || bound.contentHash !== frozen.contentHash) return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
      } else if (inkDraft && input.data.value !== null && !parseKernelInkDraftString(input.data.value)) {
        return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
      }
      const result = saveAnswerDraft(db, scope, input.data, savedAt);
      return c.json({ ok: result.status === 'saved', data: result.draft }, result.status === 'saved' ? 200 : 409);
    };
    return writing ? handle.app.kernel.engine._withWriteLock(runId, handleDraft) : handleDraft();
  });

  app.on(['GET', 'PUT'], '/api/v3/scratch-drafts/:runId/:nodeId', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: 'CAPABILITY_UNAVAILABLE' }, 503);
    const authentication = resolvePortalAndActor(c);
    if (!authentication.ok) return c.json({ ok: false, error: 'UNAUTHORIZED' }, authentication.status);
    const actor = authentication.actor;
    if (actor.hostMeta?.['role'] !== 'student') return c.json({ ok: false, error: 'UNAUTHORIZED' }, 403);
    const writing = c.req.method === 'PUT';
    const runId = c.req.param('runId');
    const rawNode = c.req.param('nodeId');
    if (!isValidRunId(runId) || !KERNEL_ID_PATTERN.test(rawNode)) return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
    const body = writing ? await readJsonBounded(c.req.raw) : undefined;
    if (body && !body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    return handle.app.kernel.engine._withWriteLock(runId, async () => {
      const anchor = handle.app.kernel.engine.getRunAnchor(runId);
      if (!anchor || anchor.namespaceId !== actor.namespaceId || anchor.learnerId !== actor.principalId) {
        return c.json({ ok: false, error: 'UNAUTHORIZED' }, 403);
      }
      await authorizeLearningRun(actor, runId, writing ? 'submit_delivery' : undefined);
      const view = await handle.app.kernel.engine.getView(actor, runId);
      if (!view.ok) return c.json(view, statusForKernelError(view.error.code));
      const nodeId = rawNode as NodeId;
      const node = view.value.nodes?.[nodeId];
      if (!node) return c.json({ ok: false, error: 'NOT_FOUND' }, 404);
      const originErasureSeq = multiKernel.getWritableRunOrigin(actor, runId, anchor);
      if (originErasureSeq === undefined) return c.json({ ok: false, error: 'NOT_FOUND' }, 404);
      const scopeKey = [actor.namespaceId, anchor.learnerOpaqueId, runId, nodeId, 'scratch'].join('|');
      const store = multiKernel.annotationStore;
      c.header('Cache-Control', 'private, no-store');
      if (!writing) {
        const draft = store.getAnnotation(scopeKey);
        return c.json({
          ok: true,
          value: draft ? { revision: draft.revision, document: noteDocSchema.parse(draft.draft) } : { revision: 0, document: null },
        });
      }
      const nowMs = Date.parse(clock.nowIso());
      const deadline = view.value.effectiveDeadline;
      if (
        view.value.deadlinePassed ||
        (deadline && nowMs >= Date.parse(deadline)) ||
        !(node.allowedCommands.includes('submit_delivery') || node.allowedCommands.includes('amend_delivery')) ||
        handle.app.kernel.store.db.prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND run_id=? AND submitted_at IS NOT NULL').get(actor.namespaceId, runId)
      ) {
        return c.json({ ok: false, error: 'DRAFT_LOCKED' }, 409);
      }
      const write = writeKernelScratchDraftSchema.safeParse(body?.data);
      if (!write.success) return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
      const result = store.saveAnnotation({
        scopeKey, namespaceId: actor.namespaceId, learnerOpaqueId: anchor.learnerOpaqueId, runId, nodeId,
        originErasureSeq, expectedRevision: write.data.expectedRevision, mutationId: write.data.mutationId,
        payloadSchemaVersion: 1, draft: write.data.document, nowMs,
      });
      return c.json({ ok: result.status === 'saved', value: result }, result.status === 'saved' ? 200 : 409);
    });
  });

  app.get('/api/kernel/runs/:runId/view', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const rawRunId = c.req.param('runId');
    if (!isValidRunId(rawRunId)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid runId format.', retryable: false } }, 400);
    }
    c.header('Cache-Control', 'private, no-store');
    const tombstone = getRunTombstone(auth.actor, rawRunId);
    if (tombstone) return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'This run was erased.', retryable: false }, tombstone }, 404);
    await authorizeLearningRun(auth.actor, rawRunId);
    const out = await readHistoricalGraceView(handle, handle.app.kernel.store.db, auth.actor, rawRunId);
    if (!out.ok) return c.json(out, statusForKernelError(out.error.code));
    const value = await projectPreSubmitHints(handle, auth.actor, rawRunId, out.value);
    return c.json({ ok: true, value });
  });

  app.get('/api/kernel/runs/:runId/bootstrap', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const rawRunId = c.req.param('runId');
    if (!isValidRunId(rawRunId)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid runId format.', retryable: false } }, 400);
    }
    c.header('Cache-Control', 'private, no-store');
    const tombstone = getRunTombstone(auth.actor, rawRunId);
    if (tombstone) return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'This run was erased.', retryable: false }, tombstone }, 404);
    await authorizeLearningRun(auth.actor, rawRunId);
    const bootRes = await handle.app.kernel.engine.getAuthorizedRunBootstrap(auth.actor, rawRunId);
    if (!bootRes.ok) return c.json(bootRes, statusForKernelError(bootRes.error.code));
    const { spec, publicItems: rawPublicItems } = bootRes.value;
    const anchor = handle.app.kernel.engine.getRunAnchor(rawRunId);
    const db = handle.app.kernel.store.db;
    const baseView =
      anchor && anchor.learnerId === auth.actor.principalId && isHistoricalTimedRun(db, anchor)
        ? projectHistoricalGraceView(db, auth.actor.namespaceId, bootRes.value)
        : bootRes.value.view;
    const view = await projectPreSubmitHints(handle, auth.actor, rawRunId, baseView);
    const review = await releasedHistoricalReview(auth.actor, rawRunId, bootRes.value);
    const originErasureSeq = multiKernel.authorityStore.getRunOriginErasureSeq(rawRunId) ?? 0;
    if (
      !anchor ||
      handle.app.kernel.engine.getRunAnchor(rawRunId) !== anchor ||
      multiKernel.authorityStore.isRunErased({
        namespaceId: anchor.namespaceId, runId: rawRunId, learnerOpaqueId: anchor.learnerOpaqueId,
        originErasureSeq,
      })
    ) {
      return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'This run was erased.', retryable: false } }, 404);
    }

    const publicSpec = {
      specId: spec.specId,
      version: spec.version,
      nodes: spec.nodes.map((n) => ({
        nodeId: n.nodeId,
        materialRefs: n.materialRefs,
        slots: n.slots.map((s) => ({
          slotId: s.slotId,
          ...(s.itemRef !== undefined ? { itemRef: s.itemRef } : {}),
          acceptKinds: s.acceptKinds,
          ...(s.artifactDriverId !== undefined ? { artifactDriverId: s.artifactDriverId } : {}),
        })),
      })),
    };

    const publicItems: Omit<PublicContentItem, 'ownerPrincipalId' | 'restrictedAssetKeys'>[] = rawPublicItems.map((ci) => {
      const ordering = ci.kind === 'ownclass.question.ordering' ? questionPublicSchema.safeParse(ci.publicPayload) : undefined;
      return {
        schemaVersion: ci.schemaVersion,
        namespaceId: ci.namespaceId,
        itemId: ci.itemId,
        version: ci.version,
        kind: ci.kind,
        visibility: ci.visibility,
        publicPayload: ordering?.success ? effectiveOrderingQuestion(ordering.data, anchor) : ci.publicPayload,
        createdAt: ci.createdAt,
      };
    });

    return c.json({
      ok: true,
      value: {
        runId: rawRunId,
        namespaceId: auth.actor.namespaceId,
        principalId: auth.actor.principalId,
        learnerOpaqueId: anchor.learnerOpaqueId,
        originErasureSeq,
        spec: publicSpec,
        publicItems,
        initialView: view,
        ...(anchor?.frozenPolicies.timing.mode === 'hard_deadline' && anchor.frozenPolicies.timing.fixedDeadlineAt
          ? {
              historicalDeadline: {
                at: anchor.frozenPolicies.timing.fixedDeadlineAt,
                graceSeconds: anchor.frozenPolicies.timing.gracePeriodSeconds ?? 0,
              },
            }
          : {}),
        ...(review
          ? {
              historicalReview: review.publicFeedback,
              ...(Object.keys(review.orderingReferences).length ? { orderingReferences: review.orderingReferences } : {}),
            }
          : {}),
      },
    });
  });

  app.get('/api/kernel/artifacts/:driverId/:artifactId/:revision', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);

    const rawRunId = c.req.query('runId') ?? '';
    const rawNodeId = c.req.query('nodeId') ?? '';
    const driverId = c.req.param('driverId');
    const rawArtifactId = c.req.param('artifactId');
    const rawRev = c.req.param('revision');
    const isLatestReq = rawRev === 'latest';
    const parsedRev = isLatestReq ? 0 : Number(rawRev);

    if (!isValidRunId(rawRunId) || (!isLatestReq && (!Number.isInteger(parsedRev) || parsedRev < 1))) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid runId or revision.', retryable: false } }, 400);
    }

    await authorizeLearningRun(auth.actor, rawRunId);
    const viewRes = await handle.app.kernel.engine.getView(auth.actor, rawRunId);
    if (!viewRes.ok) return c.json(viewRes, statusForKernelError(viewRes.error.code));

    let driver;
    for (const d of handle.app.artifactDrivers.values()) {
      if (d.driverId === driverId) {
        driver = d;
        break;
      }
    }
    if (!driver) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: `ArtifactDriver "${driverId}" not registered.`, retryable: false } }, 404);
    }

    if (driverId === 'ownclass.annotation') {
      if (!rawNodeId || !KERNEL_ID_PATTERN.test(rawNodeId) || !viewRes.value.nodes?.[rawNodeId as keyof typeof viewRes.value.nodes]) {
        return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Annotation read requires valid nodeId belonging to run.', retryable: false } }, 400);
      }
      const derivedId = deriveScopedAnnotationArtifactId(auth.actor.namespaceId, rawRunId, rawNodeId);
      if (rawArtifactId !== 'by-node' && rawArtifactId !== derivedId) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Artifact does not belong to authorized run/node.', retryable: false } }, 403);
      }
      const revToRead = isLatestReq ? (driver instanceof AnnotationArtifactDriver ? driver.getLatestRevision(derivedId) : 1) : parsedRev;
      if (revToRead < 1) {
        return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'No annotation revision exists yet.', retryable: false } }, 404);
      }
      const rendered = await driver.renderReadOnly({
        schemaVersion: 1, artifactId: derivedId, revision: revToRead, driverId: driver.driverId,
        driverVersion: driver.version, contentHash: 'sha256:jcs-v1:derived',
        mimeType: 'application/vnd.ownclass.annotation+json',
      });
      return c.json(rendered, rendered.ok ? 200 : statusForKernelError(rendered.error.code));
    }

    if (!isValidArtifactId(rawArtifactId) || isLatestReq) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid artifactId or revision.', retryable: false } }, 400);
    }
    const db = handle.app.kernel.store.db;
    const matchesArtifact = (ref: ArtifactRef) => ref.driverId === driverId && ref.artifactId === rawArtifactId && ref.revision === parsedRev;
    let foundRef: ArtifactRef | undefined;
    if (driverId === 'ownclass.ink' && rawNodeId) {
      const anchor = handle.app.kernel.engine.getRunAnchor(rawRunId);
      if (anchor && anchor.learnerId === auth.actor.principalId && multiKernel.getWritableRunOrigin(auth.actor, rawRunId, anchor) !== undefined) {
        foundRef = boundFrozenDraftInk(db, { namespaceId: auth.actor.namespaceId, runId: rawRunId, nodeId: rawNodeId }, rawArtifactId, parsedRev);
      }
    }
    for (const [nodeId, nv] of Object.entries(viewRes.value.nodes ?? {})) {
      if (rawNodeId && rawNodeId !== nodeId) continue;
      for (const att of nv.attempts ?? []) {
        for (const del of att.deliveries) {
          if (driverId === 'ownclass.ink') {
            foundRef ??= submittedInkRefs(db, { namespaceId: auth.actor.namespaceId, runId: rawRunId, nodeId }, del).find(matchesArtifact);
          } else {
            for (const entry of del.entries) {
              const p = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
              if (p?.kind === 'artifact_ref' && matchesArtifact(p.ref)) foundRef ??= p.ref;
            }
          }
        }
      }
    }
    if (!foundRef) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Artifact not bound to authorized run.', retryable: false } }, 403);
    }
    const rendered = await driver.renderReadOnly(foundRef);
    c.header('Cache-Control', 'private, no-store');
    if (rendered.ok && driver instanceof InkArtifactDriver && c.req.query('format') === 'png') {
      const verified = z.object({ pngSha256: z.string().regex(/^[0-9a-f]{64}$/) }).safeParse(rendered.value.representation);
      const png = verified.success ? driver.readSnapshot(foundRef, verified.data.pngSha256) : null;
      return png
        ? c.body(new Uint8Array(png), 200, { 'Content-Type': 'image/png' })
        : c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Verified ink PNG is missing.', retryable: false } }, 404);
    }
    return c.json(rendered, rendered.ok ? 200 : statusForKernelError(rendered.error.code));
  });

  app.post('/api/kernel/telemetry', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const input = body.data;
    if (!isKernelTelemetryBody(input)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid telemetry events.', retryable: false } }, 400);
    }
    const nodesByRun = new Map<RunId, ReadonlySet<string>>();
    for (const runId of new Set(input.events.map((event) => event.runId))) {
      await authorizeLearningRun(auth.actor, runId);
      const bootstrap = await handle.app.kernel.engine.getAuthorizedRunBootstrap(auth.actor, runId);
      if (!bootstrap.ok) return c.json(bootstrap, statusForKernelError(bootstrap.error.code));
      nodesByRun.set(runId, new Set(bootstrap.value.spec.nodes.map((node) => node.nodeId)));
    }
    if (input.events.some((event) => event.nodeId !== undefined && !nodesByRun.get(event.runId)?.has(event.nodeId))) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Telemetry node does not belong to the run.', retryable: false } }, 400);
    }
    const out = await handle.app.kernel.recordTelemetry(auth.actor, input.events);
    return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
  });

  app.get('/api/wrong-book', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok || auth.actor.hostMeta?.['role'] !== 'teacher') {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Teacher session required.', retryable: false } }, 401);
    }
    let projector = wrongBookByNamespace.get(auth.actor.namespaceId);
    if (!projector) {
      projector = new OutboxWrongBookProjector();
      wrongBookByNamespace.set(auth.actor.namespaceId, projector);
    }
    await projector.sync(handle.app, auth.actor, {
      lookupAuthorityErasureSeq: (_ns, _opq, runId) => (runId ? (multiKernel.authorityStore.getRunOriginErasureSeq(runId) ?? 0) : 0),
    });
    return c.json({ ok: true, value: projector.listWrongEntries() });
  });
}
