import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import {
  KERNEL_ID_PATTERN,
  mergePolicyBundle,
  type ActorContext,
  type ArtifactId,
  type CompiledSpec,
  type CohortId,
  type HostAnchor,
  type KernelErrorCode,
  type NodeId,
  type OperationId,
  type PolicyBundle,
  type ProjectedNodeView,
  type ProjectedView,
  type RunId,
  type StartRunSpecInput,
} from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import { AssignmentError, type AssignmentService } from './assignment-service.js';
import { recordHostRunOrigin } from './attempt-settlement-coordinator.js';
import type { CourseLearningService } from './course-learning-service.js';
import { bindFrozenDraftInk, isHistoricalTimedRun, projectHistoricalGraceView } from './host-answer-drafts.js';
import { inkArtifactRefSchema } from './host-submitted-evidence.js';
import type { MultiKernelHostBundle } from './multikernel-coordinator.js';
import type { WrongPracticeService } from './wrong-practice-service.js';

const kernelId = z.string().min(1).max(128).regex(KERNEL_ID_PATTERN);
const specVer = z.string().min(1).max(64);
const nonNegCount = z.number().int().nonnegative();
const stringList = z.array(z.string());
const feedbackRuleSchema = z.strictObject({
  verdictFields: z.array(
    z.enum(['outcome', 'score', 'grade', 'diagnostic_tags', 'rationale']),
  ),
  assetKeys: stringList,
});

export const policyOverridesSchema = z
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
  hostAnchor: z
    .strictObject({ containerType: z.string().min(1).max(128), containerId: kernelId, locator: z.unknown().optional() })
    .optional(),
});

export type RegisteredKernelStart = {
  readonly operationId: OperationId;
  readonly spec: Extract<StartRunSpecInput, { readonly kind: 'registered' }>;
  readonly policyOverrides?: Partial<PolicyBundle>;
  readonly cohortId?: CohortId;
  readonly hostAnchor?: HostAnchor;
};

export function isRegisteredKernelStart(value: unknown): value is RegisteredKernelStart {
  return registeredStartSchema.safeParse(value).success;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isValidRunId(raw: string): raw is RunId {
  return raw.length > 0 && raw.length <= 128 && KERNEL_ID_PATTERN.test(raw);
}

export function deriveScopedAnnotationArtifactId(namespaceId: string, runId: string, nodeId: string): ArtifactId {
  const digest = crypto.createHash('sha256').update(`${namespaceId}\0${runId}\0${nodeId}`, 'utf8').digest('hex').slice(0, 32);
  return `ann_${digest}` as ArtifactId;
}

export function isValidArtifactId(raw: string): raw is ArtifactId {
  return /^[a-zA-Z0-9._-]{1,64}$/.test(raw) && !raw.includes('..');
}

export function isClassTeacherActor(actor: ActorContext): boolean {
  return actor.hostMeta?.['role'] === 'teacher' && actor.hostMeta?.['accountKind'] !== 'personal';
}

export function isLibraryUnitSpec(db: Database.Database, namespaceId: string, specId: string): boolean {
  if (specId.startsWith('unit_')) return true;
  return Boolean(
    db.prepare('SELECT 1 FROM host_library_units WHERE namespace_id = ? AND spec_id = ? LIMIT 1').get(namespaceId, specId),
  );
}

/**
 * M2-06 view sanitizer: when the caller lacks class-teacher raw verdict privileges and a node's
 * effective policy sets `feedback.mode === 'run_summary_only' && feedback.allowPerNodeBreakdown === false`,
 * preserve run-level `summary` while stripping per-node `nodes[nodeId].feedback` (verdictFields, answer, solution).
 */
export async function sanitizeProjectedViewForActor(
  handle: RestartableOwnClassKernel,
  actor: ActorContext,
  runId: RunId,
  view: ProjectedView,
  knownSpec?: CompiledSpec,
): Promise<ProjectedView> {
  if (isClassTeacherActor(actor) || !view.nodes) return view;
  if (!Object.values(view.nodes).some((n) => n.feedback !== undefined)) return view;
  const anchor = handle.app.kernel.engine.getRunAnchor(runId);
  if (!anchor) return view;
  let spec = knownSpec;
  if (!spec) {
    const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, runId);
    if (!boot.ok) return view;
    spec = boot.value.spec;
  }
  let changed = false;
  const nextNodes: Record<NodeId, ProjectedNodeView> = { ...view.nodes };
  for (const nodeSpec of spec.nodes) {
    const current = nextNodes[nodeSpec.nodeId];
    if (!current || current.feedback === undefined) continue;
    const effective = mergePolicyBundle(anchor.frozenPolicies, nodeSpec.policyOverrides);
    if (
      effective.feedback.mode === 'run_summary_only' &&
      effective.feedback.allowPerNodeBreakdown === false
    ) {
      const { feedback: _omitted, ...redacted } = current;
      nextNodes[nodeSpec.nodeId] = redacted;
      changed = true;
    }
  }
  return changed ? { ...view, nodes: nextNodes } : view;
}

type PortalAuthResolver = (c: { req: { header: (name: string) => string | undefined } }) =>
  | { readonly ok: true; readonly actor: ActorContext }
  | { readonly ok: false; readonly status: 400 | 401; readonly message: string };

export interface KernelHostGuardContext {
  readonly handle: RestartableOwnClassKernel;
  readonly multiKernel: MultiKernelHostBundle;
  readonly clock: { readonly nowIso: () => string };
  readonly assignments: AssignmentService;
  readonly courseLearning: CourseLearningService;
  readonly wrongPractice: WrongPracticeService;
  readonly authorizeLearningRun: (actor: ActorContext, runId: string, commandKind?: string, manualGrade?: boolean) => Promise<void>;
  readonly resolvePortalAndActor: PortalAuthResolver;
  readonly statusForKernelError: (code: KernelErrorCode) => ContentfulStatusCode;
}

export async function handleGuardedArtifactFreeze(
  c: Context,
  guard: KernelHostGuardContext,
  actor: ActorContext,
  b: Record<string, unknown>,
): Promise<Response> {
  const { handle, multiKernel, authorizeLearningRun, statusForKernelError } = guard;
  const driverKey = String(b['driverKey'] ?? '');
  const classTeacher = isClassTeacherActor(actor);

  if (driverKey === 'ownclass.ink@1.0.0' && (!classTeacher || b['runId'] !== undefined || b['nodeId'] !== undefined)) {
    const runId = b['runId'];
    const nodeId = b['nodeId'];
    if (typeof runId !== 'string' || !isValidRunId(runId) || typeof nodeId !== 'string' || !KERNEL_ID_PATTERN.test(nodeId)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid ink scope: runId and nodeId are required.', retryable: false } }, 400);
    }
    return handle.app.kernel.engine._withWriteLock(runId, async () => {
      const anchor = handle.app.kernel.engine.getRunAnchor(runId);
      await authorizeLearningRun(actor, runId, 'freeze_artifact');
      if (!anchor || anchor.namespaceId !== actor.namespaceId || anchor.learnerId !== actor.principalId || multiKernel.getWritableRunOrigin(actor, runId, anchor) === undefined) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid ink owner.', retryable: false } }, 403);
      }
      const db = handle.app.kernel.store.db;
      if (
        db.prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id = ? AND run_id = ? AND submitted_at IS NOT NULL').get(actor.namespaceId, runId)
      ) {
        return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'Run is already submitted.', retryable: false } }, 409);
      }
      const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, runId);
      if (!boot.ok) return c.json(boot, statusForKernelError(boot.error.code));
      if (!boot.value.spec.nodes.some((node) => node.nodeId === nodeId && node.slots.some((slot) => slot.artifactDriverId === 'ownclass.ink'))) {
        return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Node has no ink slot.', retryable: false } }, 400);
      }
      const effectiveView = isHistoricalTimedRun(db, anchor)
        ? projectHistoricalGraceView(db, actor.namespaceId, boot.value)
        : boot.value.view;
      const nodeView = effectiveView.nodes?.[nodeId as NodeId];
      if (
        !nodeView ||
        !nodeView.active ||
        !nodeView.unlocked ||
        !(nodeView.allowedCommands.includes('submit_delivery') || nodeView.allowedCommands.includes('amend_delivery'))
      ) {
        return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'Target node is locked or closed.', retryable: false } }, 409);
      }
      const out = await handle.app.freezeArtifact(actor, driverKey, b['rawContent']);
      if (out.ok) {
        bindFrozenDraftInk(db, { namespaceId: actor.namespaceId, runId, nodeId }, inkArtifactRefSchema.parse(out.value));
      }
      return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
    });
  }

  let serverDerivedId: string | undefined;
  if (driverKey.startsWith('ownclass.annotation@')) {
    const rawRunId = typeof b['runId'] === 'string' ? b['runId'] : '';
    const rawNodeId = typeof b['nodeId'] === 'string' ? b['nodeId'] : '';
    if (!isValidRunId(rawRunId) || !rawNodeId || !KERNEL_ID_PATTERN.test(rawNodeId)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Annotation freeze requires valid runId and nodeId.', retryable: false } }, 400);
    }
    await authorizeLearningRun(actor, rawRunId, 'freeze_artifact');
    const viewRes = await handle.app.kernel.engine.getView(actor, rawRunId);
    if (!viewRes.ok) return c.json(viewRes, statusForKernelError(viewRes.error.code));
    if (!viewRes.value.nodes?.[rawNodeId as keyof typeof viewRes.value.nodes]) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'nodeId does not belong to run.', retryable: false } }, 400);
    }
    serverDerivedId = deriveScopedAnnotationArtifactId(actor.namespaceId, rawRunId, rawNodeId);
  }

  const out = await handle.app.freezeArtifact(actor, driverKey, b['rawContent'], serverDerivedId);
  return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
}

export async function handleGuardedStartRun(
  c: Context,
  guard: KernelHostGuardContext,
  actor: ActorContext,
  b: Record<string, unknown>,
): Promise<Response> {
  const { handle, multiKernel, clock, assignments, courseLearning, wrongPractice, resolvePortalAndActor, statusForKernelError } = guard;
  if (isPlainObject(b) && isPlainObject(b['spec']) && b['spec']['kind'] === 'ad_hoc') {
    return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: '临时试卷编写不对门户会话开放。', retryable: false } }, 403);
  }
  if (!isRegisteredKernelStart(b)) {
    return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid registered startRun payload.', retryable: false } }, 400);
  }
  const db = handle.app.kernel.store.db;
  const startGuardInput = { spec: b.spec, ...(b.hostAnchor ? { hostAnchor: { ...b.hostAnchor } } : {}) };
  const blockedUnitSpec = !isClassTeacherActor(actor) && isLibraryUnitSpec(db, actor.namespaceId, b.spec.specId);
  if (
    blockedUnitSpec ||
    b.spec.specId.startsWith('v2_frozen_') ||
    assignments.blocksDirectStart(actor.namespaceId, startGuardInput) ||
    courseLearning.blocksDirectStart(actor.namespaceId, startGuardInput) ||
    wrongPractice.blocksDirectStart(startGuardInput)
  ) {
    throw new AssignmentError('UNAUTHORIZED', '请通过作业或课程入口开卷，不能绕过名单与策略。', 403);
  }
  return handle.app.kernel.engine._withWriteLock('__host_start_run__', async () => {
    if (!resolvePortalAndActor(c).ok) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Session expired.', retryable: false } }, 401);
    }
    const expectedOriginSeq = multiKernel.authorityStore.getLatestErasureSeq() + 1;
    const nowMs = Date.parse(clock.nowIso()) || Date.now();
    const out = await handle.app.startRun(
      {
        actor,
        operationId: b.operationId,
        spec: b.spec,
        ...(b.policyOverrides !== undefined ? { policyOverrides: b.policyOverrides } : {}),
        ...(b.cohortId !== undefined ? { cohortId: b.cohortId } : {}),
        ...(b.hostAnchor !== undefined ? { hostAnchor: b.hostAnchor } : {}),
      },
      (run) => {
        recordHostRunOrigin(db, run, expectedOriginSeq, nowMs);
      },
    );
    if (out.ok) {
      multiKernel.authorityStore.recordRunOriginErasureSeq({
        runId: out.value.run.runId,
        namespaceId: out.value.run.namespaceId,
        learnerOpaqueId: out.value.run.learnerOpaqueId,
        originErasureSeq: expectedOriginSeq,
        nowMs,
      });
    }
    return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
  });
}
