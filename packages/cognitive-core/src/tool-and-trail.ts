import { z } from 'zod';
import type { PrincipalId, VersionedDigest } from '@learning-kernel/core';
import type { SqliteAuthorityStore } from '@ownclass/authority-store';
import {
  NodeIdSchema,
  PluginSemVerSchema,
  RunIdSchema,
  TrailIdSchema,
} from '@ownclass/workspace-shell/core';

/** V-17: ExplorationTrail with strict loop-visit budget and unique runId enforcement */
export const TrailNodeEntrySchema = z.object({
  runId: RunIdSchema,
  nodeId: NodeIdSchema,
  skillVersion: PluginSemVerSchema,
  checkpointDigest: z.string().min(1),
});

export const ExplorationTrailViewSchema = z
  .object({
    trailId: TrailIdSchema,
    state: z.enum(['RUNNING', 'PAUSED', 'HALTED_VERSION_REVOKED', 'TRUNCATED_BY_ERASURE', 'COMPLETED']),
    maxLoopVisitsPerNode: z.number().int().min(1).max(10).default(3),
    entries: z.array(TrailNodeEntrySchema),
  })
  .superRefine((trail, ctx) => {
    const seenRuns = new Set<string>();
    const nodeCounts = new Map<string, number>();
    for (const [idx, entry] of trail.entries.entries()) {
      if (seenRuns.has(entry.runId)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['entries', idx, 'runId'], message: 'Duplicate runId' });
      }
      seenRuns.add(entry.runId);
      const nextCount = (nodeCounts.get(entry.nodeId) ?? 0) + 1;
      nodeCounts.set(entry.nodeId, nextCount);
      if (nextCount > trail.maxLoopVisitsPerNode) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['entries', idx, 'nodeId'],
          message: 'Exceeded maxLoopVisitsPerNode',
        });
      }
    }
  });

/**
 * V-10: Authority-backed At-Most-Once Tool Executor.
 * Explicitly distinguishes `executed`, `already_consumed`, `invalidated_by_restore`,
 * `denied_or_expired`, and `uncertain_requires_reconcile` (NEVER blindly retries after crash/lost ACK).
 */
export class AuthorityBackedToolExecutor {
  private readonly authority: SqliteAuthorityStore;

  constructor(authority: SqliteAuthorityStore) {
    this.authority = authority;
  }

  async executeApproved(input: {
    readonly invocationId: string;
    readonly principalId: PrincipalId;
    readonly exactToolId: string;
    readonly exactVersion: string;
    readonly argsDigest: VersionedDigest;
    readonly nowMs: number;
    readonly runExternal: () => Promise<unknown>;
  }): Promise<
    | { readonly status: 'executed'; readonly output: unknown }
    | { readonly status: 'already_consumed' }
    | { readonly status: 'uncertain_requires_reconcile'; readonly reason: string }
    | { readonly status: 'invalidated_by_restore' }
    | { readonly status: 'denied_or_expired' }
  > {
    const claimed = this.authority.claimToolInvocation({
      invocationId: input.invocationId,
      principalId: input.principalId,
      exactToolId: input.exactToolId,
      exactVersion: input.exactVersion,
      argsDigest: input.argsDigest,
      nowMs: input.nowMs,
    });
    if (claimed.status !== 'claimed') {
      if (claimed.status === 'uncertain_requires_reconcile') {
        return {
          status: 'uncertain_requires_reconcile',
          reason: 'Prior invocation entered uncertain window; blind auto-retry forbidden.',
        };
      }
      return claimed;
    }

    try {
      const output = await input.runExternal();
      this.authority.markToolInvocationConsumed(input.invocationId, input.nowMs);
      return { status: 'executed', output };
    } catch (err) {
      // Leave status as `uncertain_requires_reconcile` in authority.db so non-idempotent tools are NEVER blindly retried
      return {
        status: 'uncertain_requires_reconcile',
        reason: err instanceof Error ? err.message : 'External call failed in uncertain window',
      };
    }
  }
}

/**
 * V-12 / P-A8: 2D Isolated Read-Only Evaluator J Promotion Gate.
 * Strictly requires sufficient ITT denominator, bounded dropout, non-inferiority margin, AND explicit human approval.
 */
export function evaluateIttPromotionGate(input: {
  readonly totalAssigned: number;
  readonly totalStartedTraces: number;
  readonly minRequiredSampleSize: number;
  readonly maxAllowedDropoutRate: number;
  readonly canaryMinusControlLowerBound: number;
  readonly nonInferiorityMargin: number;
  readonly humanApproved: boolean;
}): { readonly allowPromotion: boolean; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  const validCounts =
    Number.isInteger(input.totalAssigned) &&
    Number.isInteger(input.totalStartedTraces) &&
    input.totalAssigned >= 0 &&
    input.totalStartedTraces >= 0 &&
    input.totalStartedTraces <= input.totalAssigned;
  if (!validCounts) {
    reasons.push(
      `INVALID_ITT_TRACE_COUNTS (started=${input.totalStartedTraces}, assigned=${input.totalAssigned})`,
    );
  }
  const dropoutRate =
    !validCounts || input.totalAssigned === 0
      ? 1
      : (input.totalAssigned - input.totalStartedTraces) / input.totalAssigned;

  if (!(input.totalAssigned >= input.minRequiredSampleSize)) {
    reasons.push(`INSUFFICIENT_ITT_SAMPLE (${input.totalAssigned} < ${input.minRequiredSampleSize})`);
  }
  if (validCounts && !(dropoutRate <= input.maxAllowedDropoutRate)) {
    reasons.push(`EXCESSIVE_DROPOUT_RATE (${dropoutRate.toFixed(2)} > ${input.maxAllowedDropoutRate})`);
  }
  if (!(input.canaryMinusControlLowerBound >= -input.nonInferiorityMargin)) {
    reasons.push('FAILED_NON_INFERIORITY_BOUND');
  }
  if (!input.humanApproved) {
    reasons.push('HUMAN_APPROVAL_REQUIRED');
  }
  return { allowPromotion: reasons.length === 0, reasons };
}
