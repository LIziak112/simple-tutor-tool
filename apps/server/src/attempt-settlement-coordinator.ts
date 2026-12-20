/**
 * Attempt settlement coordinator, business-clock release reconciler & minimal submission forensics.
 *
 * Enforces one canonical write order across assignments, course units, lessons, and wrong-practice:
 * 1) Capture a single `submittedAt = clock.nowIso()`.
 * 2) Persist `host_learning_attempts.submitted_at` and `host_submission_audit` atomically in `ownclass.db`.
 * 3) Inside a per-run exclusive lock (`__settle_attempt__:${namespaceId}:${runId}`):
 *    - `settleAttempt` idempotently advances Kernel `runtimeOverrides.reviewReleased` (`false -> true` only)
 *      when feedback is eligible for release at submission time;
 *    - `syncReviewRelease` reconciles `runtimeOverrides.reviewReleased` to `expectedRelease` against the
 *      authoritative business clock (covering offline migration / restore clock drift), while business
 *      command entrypoints (`AssignmentService.update`) forbid retracting already-released feedback.
 */
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  KERNEL_ID_PATTERN,
  type ActorContext,
  type Clock,
  type CompiledSpec,
  type OperationId,
  type ProjectedView,
  type RunAnchor,
  type RunId,
} from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import { ensureAssignmentSchema } from './assignment-schema.js';
import { isGradeableDelivery, selectEffectiveNodeDelivery } from './learning-attempt-projector.js';

const opIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(KERNEL_ID_PATTERN)
  .transform((value) => value as OperationId);

const existingSubmitSchema = z.object({
  submitted_at: z.string().nullable(),
});

const hashHex = (input: string): string =>
  crypto.createHash('sha256').update(input, 'utf8').digest('hex');

const MAX_RUNTIME_OVERRIDE_CAS_ATTEMPTS = 4;

export function recordHostRunOrigin(
  db: Database.Database,
  run: Pick<RunAnchor, 'namespaceId' | 'runId' | 'learnerOpaqueId'>,
  originErasureSeq: number,
  createdAtMs: number,
): void {
  ensureAssignmentSchema(db);
  db.prepare(
    `INSERT OR IGNORE INTO host_run_origins
      (namespace_id, run_id, learner_opaque_id, origin_erasure_seq, created_at_ms)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(run.namespaceId, run.runId, run.learnerOpaqueId, originErasureSeq, createdAtMs);
}

export function countViewDeliveryProgress(
  view: ProjectedView,
  spec?: CompiledSpec | undefined,
): { readonly answeredCount: number; readonly requiredCount: number } {
  if (spec) {
    const activeRequired = spec.nodes.filter(
      (node) =>
        (node.completionRole === 'required' || node.completionRole === 'conditional_required') &&
        Boolean(view.nodes?.[node.nodeId]?.active),
    );
    const answeredCount = activeRequired.filter((node) =>
      isGradeableDelivery(selectEffectiveNodeDelivery(view.nodes?.[node.nodeId])),
    ).length;
    return { answeredCount, requiredCount: activeRequired.length };
  }
  const activeNodes = Object.values(view.nodes ?? {}).filter((node) => node.active);
  const activeGradeableCount = activeNodes.filter((node) =>
    isGradeableDelivery(selectEffectiveNodeDelivery(node)),
  ).length;
  const requiredCount = view.progress?.totalRequiredNodes ?? activeNodes.length;
  // When `spec` is omitted, clamp by `view.progress.submittedNodes` (computed by RollupPolicy
  // strictly over active required/conditional_required nodes) so answered `optional_scaffold`
  // nodes cannot inflate `answeredCount`.
  const boundedAnswered =
    view.progress !== undefined
      ? Math.min(activeGradeableCount, view.progress.submittedNodes)
      : activeGradeableCount;
  return {
    answeredCount: Math.min(requiredCount, boundedAnswered),
    requiredCount,
  };
}

export interface EnsureReviewReleasedInput {
  readonly namespaceId: ActorContext['namespaceId'];
  readonly runId: RunId;
  readonly policyActor: ActorContext;
  readonly operationPrefix: string;
}

export interface SyncReviewReleaseInput extends EnsureReviewReleasedInput {
  readonly expectedRelease: boolean;
}

export interface SettleAttemptInput {
  readonly namespaceId: ActorContext['namespaceId'];
  readonly runId: RunId;
  readonly studentId: string;
  readonly sourceType: 'assignment' | 'course' | 'wrong';
  readonly releasePolicy: string;
  readonly answeredCount: number;
  readonly requiredCount: number;
  readonly policyActor: ActorContext;
  readonly operationPrefix: string;
  readonly shouldRelease: (submittedAt: string) => boolean;
  readonly requestId?: string | undefined;
}

export class AttemptSettlementCoordinator {
  constructor(
    private readonly getDb: () => Database.Database,
    private readonly handle: RestartableOwnClassKernel,
    private readonly clock: Clock,
  ) {}

  private lockKey(namespaceId: string, runId: string): string {
    return `__settle_attempt__:${namespaceId}:${runId}`;
  }

  private async resolvePolicyRevision(input: SyncReviewReleaseInput): Promise<number> {
    const anchor = this.handle.app.kernel.engine.getRunAnchor(input.runId);
    if (anchor && typeof anchor.policyRevision === 'number') {
      return anchor.policyRevision;
    }
    const viewRes = await this.handle.app.kernel.engine.getView(input.policyActor, input.runId);
    if (!viewRes.ok) {
      throw new Error(viewRes.error.message);
    }
    return viewRes.value.policyRevision;
  }

  private async syncWithinLock(input: SyncReviewReleaseInput): Promise<void> {
    const engine = this.handle.app.kernel.engine;
    let lastError = 'Failed to synchronize runtime reviewReleased override.';

    for (let attempt = 0; attempt < MAX_RUNTIME_OVERRIDE_CAS_ATTEMPTS; attempt += 1) {
      const anchor = engine.getRunAnchor(input.runId);
      if (!anchor || Boolean(anchor.runtimeOverrides.reviewReleased) === input.expectedRelease) {
        return;
      }
      const policyRevision = await this.resolvePolicyRevision(input);
      if (
        Boolean(engine.getRunAnchor(input.runId)?.runtimeOverrides.reviewReleased) ===
        input.expectedRelease
      ) {
        return;
      }
      const targetFlag = input.expectedRelease ? '1' : '0';
      const operationId = opIdSchema.parse(
        `${input.operationPrefix}_${hashHex(`${input.runId}:${policyRevision}:${targetFlag}`).slice(0, 32)}`,
      );
      const updated = await this.handle.app.kernel.executeCommand(input.policyActor, {
        kind: 'update_runtime_override',
        operationId,
        runId: input.runId,
        expectedPolicyRevision: policyRevision,
        patch: { reviewReleased: input.expectedRelease },
      });
      if (updated.ok) {
        return;
      }
      const postAnchor = engine.getRunAnchor(input.runId);
      if (Boolean(postAnchor?.runtimeOverrides.reviewReleased) === input.expectedRelease) {
        return;
      }
      lastError = updated.error.message;
      const revisionAdvanced =
        postAnchor !== undefined &&
        typeof postAnchor.policyRevision === 'number' &&
        postAnchor.policyRevision !== policyRevision;
      if (!revisionAdvanced && updated.error.code !== 'CONCURRENCY_CONFLICT') {
        throw new Error(lastError);
      }
    }

    if (
      Boolean(engine.getRunAnchor(input.runId)?.runtimeOverrides.reviewReleased) ===
      input.expectedRelease
    ) {
      return;
    }
    throw new Error(lastError);
  }

  async syncReviewRelease(input: SyncReviewReleaseInput): Promise<void> {
    const anchor = this.handle.app.kernel.engine.getRunAnchor(input.runId);
    if (!anchor || Boolean(anchor.runtimeOverrides.reviewReleased) === input.expectedRelease) {
      return;
    }
    await this.handle.app.kernel.engine._withWriteLock(
      this.lockKey(input.namespaceId, input.runId),
      () => this.syncWithinLock(input),
    );
  }

  async ensureReviewReleased(input: EnsureReviewReleasedInput): Promise<void> {
    await this.syncReviewRelease({ ...input, expectedRelease: true });
  }

  async settleAttempt(input: SettleAttemptInput): Promise<{ readonly submittedAt: string }> {
    return this.handle.app.kernel.engine._withWriteLock(
      this.lockKey(input.namespaceId, input.runId),
      async () => {
        const db = this.getDb();
        ensureAssignmentSchema(db);
        const nowIso = this.clock.nowIso();
        const requestId = input.requestId?.trim() || crypto.randomUUID();
        const submittedAt = db.transaction(() => {
          const existing = existingSubmitSchema
            .optional()
            .parse(
              db
                .prepare(
                  'SELECT submitted_at FROM host_learning_attempts WHERE namespace_id = ? AND run_id = ?',
                )
                .get(input.namespaceId, input.runId),
            );
          if (!existing) {
            throw new Error('Attempt origin row missing during settlement.');
          }
          const effectiveSubmittedAt = existing.submitted_at ?? nowIso;
          if (existing.submitted_at === null) {
            db.prepare(
              'UPDATE host_learning_attempts SET submitted_at = ? WHERE namespace_id = ? AND run_id = ? AND submitted_at IS NULL',
            ).run(effectiveSubmittedAt, input.namespaceId, input.runId);
          }
          db.prepare(
            `INSERT OR IGNORE INTO host_submission_audit
              (namespace_id, run_id, student_id, source_type, request_id, submitted_at, answered_count, required_count, release_policy)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            input.namespaceId,
            input.runId,
            input.studentId,
            input.sourceType,
            requestId,
            effectiveSubmittedAt,
            Math.max(0, input.answeredCount),
            Math.max(0, input.requiredCount),
            input.releasePolicy,
          );
          return effectiveSubmittedAt;
        }).immediate();

        if (input.shouldRelease(submittedAt)) {
          await this.syncWithinLock({
            namespaceId: input.namespaceId,
            runId: input.runId,
            policyActor: input.policyActor,
            operationPrefix: input.operationPrefix,
            expectedRelease: true,
          });
        }
        return { submittedAt };
      },
    );
  }
}
