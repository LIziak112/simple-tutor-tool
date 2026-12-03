/**
 * Layer 1 V2-A Subsystems:
 * - Nested Discrete Privacy-Tier Cohort Projector (k=5,s=4 | k=12,s=8 | k=24,s=16)
 * - Async EvalJob Queue with Fencing Token (executionId) & failed_permanent -> unscorable fallback
 * - Re-openable Deadline Scanner bound strictly to `deadlineRevision`
 * - Two-Stage Compliance Erasure (O(1) Tombstone + Batched Physical Cleanup) & `settleRun`
 */
import type {
  CandidateVerdictDraft,
  CohortId,
  CohortPrivacyTier,
  CohortSummary,
  DeliveryId,
  Fact,
  FactId,
  KernelLifecycleAdmin,
  LifecycleEvent,
  NamespaceId,
  NodeId,
  OperationId,
  PrincipalId,
  Result,
  RunId,
  SpecId,
  VerdictFact,
  VerdictOutcome,
} from '@learning-kernel/core';
import { computeJcsDigest } from '@learning-kernel/core';
import type { TransactionalKernelEngine } from './kernel-engine.js';

export interface TierSpec {
  readonly tier: CohortPrivacyTier;
  readonly rank: number;
  readonly minK: number;
  readonly bucketStep: number;
  readonly minTagCount: number;
}

/** Nested tiers: higher step is an exact integer multiple of lower step (4 -> 8 -> 16). */
export const PRIVACY_TIERS: Readonly<Record<CohortPrivacyTier, TierSpec>> = {
  tier_standard: { tier: 'tier_standard', rank: 1, minK: 5, bucketStep: 4, minTagCount: 5 },
  tier_strict: { tier: 'tier_strict', rank: 2, minK: 12, bucketStep: 8, minTagCount: 8 },
  tier_high: { tier: 'tier_high', rank: 3, minK: 24, bucketStep: 16, minTagCount: 12 },
};

export function pickStricterTier(a: CohortPrivacyTier, b?: CohortPrivacyTier): CohortPrivacyTier {
  if (!b) return a;
  return PRIVACY_TIERS[b].rank > PRIVACY_TIERS[a].rank ? b : a;
}

export interface EvalJobRecord {
  readonly jobId: string;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly attemptId: string;
  readonly triggerDeliveryId: DeliveryId;
  readonly deliveryWatermarkRunSeq: number;
  readonly producesLane: string;
  readonly driverId: string;
  readonly driverVersion: string;
  status: 'queued' | 'leased' | 'completed' | 'failed_retryable' | 'failed_permanent';
  executionId?: string;
  attempts: number;
  readonly maxAttempts: number;
}

/**
 * V2-A Runtime Controller attached to a TransactionalKernelEngine instance.
 */
export class V2RuntimeSubsystems implements KernelLifecycleAdmin {
  private readonly engine: TransactionalKernelEngine;
  private readonly jobs = new Map<string, EvalJobRecord>();
  private readonly committedExecutionIds = new Set<string>();
  private readonly erasedRunQueue: { namespaceId: NamespaceId; runId: RunId }[] = [];
  private readonly erasedRunSet = new Set<RunId>();
  private readonly settledSnapshots = new Map<RunId, { settledAt: string; summary: unknown }>();
  private readonly frozenCohortSnapshots = new Map<string, CohortSummary>();
  private readonly tombstonedBindings = new Map<string, { actorOpaqueId: string; tombstonedAt: string }>();
  private jobCounter = 0;
  private execCounter = 0;
  private restoreIncarnation = 1;
  private useIncarnationPrefix = false;

  setRestoreIncarnation(inc: number, enablePrefix = true): void {
    this.restoreIncarnation = inc;
    if (enablePrefix) this.useIncarnationPrefix = true;
  }

  private formatId(prefix: string, seq: number): string {
    return this.useIncarnationPrefix ? `i${this.restoreIncarnation}:${prefix}_${seq}` : `${prefix}_${seq}`;
  }

  constructor(engine: TransactionalKernelEngine) {
    this.engine = engine;
  }

  // --------------------------------------------------------------------------
  // 1. Async EvalJob Queue + Fencing Token (executionId) + failed_permanent
  // --------------------------------------------------------------------------

  enqueueEvalJob(input: {
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly attemptId: string;
    readonly triggerDeliveryId: DeliveryId;
    readonly deliveryWatermarkRunSeq: number;
    readonly producesLane: string;
    readonly driverId: string;
    readonly driverVersion: string;
    readonly maxAttempts?: number;
  }): EvalJobRecord {
    const jobId = this.formatId('job', ++this.jobCounter);
    const rec: EvalJobRecord = {
      jobId,
      runId: input.runId,
      nodeId: input.nodeId,
      attemptId: input.attemptId,
      triggerDeliveryId: input.triggerDeliveryId,
      deliveryWatermarkRunSeq: input.deliveryWatermarkRunSeq,
      producesLane: input.producesLane,
      driverId: input.driverId,
      driverVersion: input.driverVersion,
      status: 'queued',
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 2,
    };
    this.jobs.set(jobId, rec);
    this.engine._markDeliveryPending(input.runId, input.triggerDeliveryId, true);
    return rec;
  }

  /** Leases a queued or failed_retryable job with a fresh Fencing Token (executionId). */
  leaseJob(jobId: string): { readonly job: EvalJobRecord; readonly executionId: string } | undefined {
    const rec = this.jobs.get(jobId);
    if (!rec) return undefined;
    if (rec.status !== 'queued' && rec.status !== 'failed_retryable') return undefined;
    const executionId = this.formatId('exec', ++this.execCounter);
    rec.status = 'leased';
    rec.executionId = executionId;
    rec.attempts += 1;
    return { job: rec, executionId };
  }

  /** Simulates lease expiry reassignment to a new Worker (rotates executionId Fencing Token). */
  reclaimTimedOutLease(jobId: string): { readonly job: EvalJobRecord; readonly executionId: string } | undefined {
    const rec = this.jobs.get(jobId);
    if (!rec || rec.status !== 'leased') return undefined;
    const newExec = this.formatId('exec', ++this.execCounter);
    rec.executionId = newExec;
    rec.attempts += 1;
    return { job: rec, executionId: newExec };
  }

  /**
   * Commits Worker results inside single-writer lock:
   * - If Run was erased in-flight -> silent terminal discard (0 ghost verdicts, no retry loop).
   * - If executionId Fencing Token mismatches -> rejected (zombie Worker blocked).
   */
  async commitJobResult(
    jobId: string,
    executionId: string,
    drafts: readonly CandidateVerdictDraft[]
  ): Promise<Result<{ readonly status: 'committed' | 'terminal_discarded'; readonly writtenCount: number }>> {
    return this.engine._withWriteLock(jobId, () => {
      const rec = this.jobs.get(jobId);
      // P1-2: Run erased or job missing -> silent terminal discard
      if (!rec || this.erasedRunSet.has(rec.runId) || !this.engine._hasActiveRun(rec.runId)) {
        if (rec) this.jobs.delete(jobId);
        return { ok: true, value: { status: 'terminal_discarded', writtenCount: 0 } };
      }
      // Fencing Token check
      if (rec.status !== 'leased' || rec.executionId !== executionId) {
        return {
          ok: false,
          error: {
            code: 'CONCURRENCY_CONFLICT',
            message: `Stale Fencing Token executionId="${executionId}" rejected (active="${rec.executionId}").`,
            retryable: false,
          },
        };
      }
      if (this.committedExecutionIds.has(executionId)) {
        return { ok: true, value: { status: 'committed', writtenCount: 0 } };
      }

      let count = 0;
      for (let i = 0; i < drafts.length; i++) {
        const d = drafts[i]!;
        const target =
          d.slotId !== undefined
            ? {
                scope: 'slot' as const,
                deliveryId: rec.triggerDeliveryId,
                slotId: d.slotId,
                unitId: d.unitId,
                ...(d.objectiveId ? { objectiveId: d.objectiveId } : {}),
              }
            : {
                scope: 'attempt_joint' as const,
                attemptId: rec.attemptId as VerdictFact['target'] extends { attemptId: infer A } ? A : never,
                triggerDeliveryId: rec.triggerDeliveryId,
                deliveryWatermarkRunSeq: rec.deliveryWatermarkRunSeq,
                unitId: d.unitId,
                ...(d.objectiveId ? { objectiveId: d.objectiveId } : {}),
              };
        this.engine._appendSystemVerdict({
          runId: rec.runId,
          operationId: `sys_eval_${jobId}_${executionId}_${i}` as OperationId,
          target,
          lane: rec.producesLane,
          outcome: d.outcome,
          ...(d.score !== undefined ? { score: d.score } : {}),
          ...(d.grade !== undefined ? { grade: d.grade } : {}),
          ...(d.diagnosticTags ? { diagnosticTags: d.diagnosticTags } : {}),
          ...(d.rationale ? { rationale: d.rationale } : {}),
          executionId: `${executionId}_${i}`,
          producer: { driverId: rec.driverId, driverVersion: rec.driverVersion },
        });
        count += 1;
      }

      this.committedExecutionIds.add(executionId);
      rec.status = 'completed';
      this.engine._markDeliveryPending(rec.runId, rec.triggerDeliveryId, false);
      return { ok: true, value: { status: 'committed', writtenCount: count } };
    });
  }

  /**
   * Handles Worker failure: retries up to maxAttempts, then marks `failed_permanent`
   * AND writes fallback `unscorable` verdict so `hasPendingEval` flips cleanly to false.
   */
  async failJob(
    jobId: string,
    executionId: string,
    retryable: boolean,
    fallbackSlotId?: string
  ): Promise<Result<{ readonly status: EvalJobRecord['status'] }>> {
    return this.engine._withWriteLock(jobId, () => {
      const rec = this.jobs.get(jobId);
      if (!rec || this.erasedRunSet.has(rec.runId) || !this.engine._hasActiveRun(rec.runId)) {
        if (rec) this.jobs.delete(jobId);
        return { ok: true, value: { status: 'failed_permanent' } };
      }
      if (rec.status !== 'leased' || rec.executionId !== executionId) {
        return {
          ok: false,
          error: { code: 'CONCURRENCY_CONFLICT', message: 'Stale executionId on failJob.', retryable: false },
        };
      }
      if (retryable && rec.attempts < rec.maxAttempts) {
        rec.status = 'failed_retryable';
        return { ok: true, value: { status: 'failed_retryable' } };
      }

      rec.status = 'failed_permanent';
      const target = fallbackSlotId
        ? { scope: 'slot' as const, deliveryId: rec.triggerDeliveryId, slotId: fallbackSlotId as never, unitId: 'fallback' }
        : {
            scope: 'attempt_joint' as const,
            attemptId: rec.attemptId as never,
            triggerDeliveryId: rec.triggerDeliveryId,
            deliveryWatermarkRunSeq: rec.deliveryWatermarkRunSeq,
            unitId: 'fallback',
          };
      this.engine._appendSystemVerdict({
        runId: rec.runId,
        operationId: `sys_eval_permfail_${jobId}` as OperationId,
        target,
        lane: rec.producesLane,
        outcome: 'unscorable',
        executionId: `${executionId}_permfail`,
        producer: { driverId: rec.driverId, driverVersion: rec.driverVersion },
        rationale: 'Evaluator retries exhausted; fallback unscorable.',
      });
      this.engine._markDeliveryPending(rec.runId, rec.triggerDeliveryId, false);
      return { ok: true, value: { status: 'failed_permanent' } };
    });
  }

  // --------------------------------------------------------------------------
  // 2. Re-Openable Deadline Scanner (strictly keyed on deadlineRevision!)
  // --------------------------------------------------------------------------

  async scanExpiredDeadlines(): Promise<readonly { readonly runId: RunId; readonly deadlineRevision: number }[]> {
    return this.engine._withWriteLock('__deadline_scanner__', () => {
      return this.engine._scanAndRecordExpiredDeadlines();
    });
  }

  // --------------------------------------------------------------------------
  // 3. Two-Stage Compliance Erasure (O(1) Tombstone + Batched Cleanup) & settleRun
  // --------------------------------------------------------------------------

  async eraseRun(
    namespaceId: NamespaceId,
    runId: RunId,
    _reason: string
  ): Promise<Result<{ readonly cursor: string }>> {
    return this.engine._withWriteLock(runId, () => {
      const info = this.engine._markRunErasingStage1(namespaceId, runId);
      if (!info) {
        return { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Run not found.', retryable: false } };
      }
      this.erasedRunSet.add(runId);
      this.erasedRunQueue.push({ namespaceId, runId });
      // Drop any queued jobs for this run immediately
      for (const [jid, j] of this.jobs.entries()) {
        if (j.runId === runId) this.jobs.delete(jid);
      }
      const ev: LifecycleEvent = {
        schemaVersion: 1,
        eventType: 'run_erased',
        runId,
        learnerId: info.learnerId,
        ...(info.cohortId ? { affectedCohortId: info.cohortId } : {}),
      };
      const cursor = this.engine._appendLifecycleOutbox(namespaceId, ev);
      return { ok: true, value: { cursor } };
    });
  }

  async eraseLearner(
    namespaceId: NamespaceId,
    learnerId: PrincipalId,
    _reason: string
  ): Promise<Result<{ readonly cursor: string }>> {
    return this.engine._withWriteLock(`__erase_${learnerId}`, () => {
      const res = this.engine._eraseLearnerStage1(namespaceId, learnerId);
      for (const rid of res.erasedRunIds) {
        this.erasedRunSet.add(rid);
        this.erasedRunQueue.push({ namespaceId, runId: rid });
        for (const [jid, j] of this.jobs.entries()) {
          if (j.runId === rid) this.jobs.delete(jid);
        }
      }
      if (res.actorOpaqueId) {
        this.tombstonedBindings.set(`${namespaceId}|${learnerId}`, {
          actorOpaqueId: res.actorOpaqueId,
          tombstonedAt: this.engine._nowIso(),
        });
      }
      const ev: LifecycleEvent = {
        schemaVersion: 1,
        eventType: 'learner_erased',
        learnerId,
        erasedRunIds: res.erasedRunIds,
        affectedCohortIds: res.affectedCohortIds,
      };
      const cursor = this.engine._appendLifecycleOutbox(namespaceId, ev);
      return { ok: true, value: { cursor } };
    });
  }

  /** Stage 2 background coroutine: physically purges erased run facts & outbox fact rows in bounded batches. */
  async runBackgroundErasureBatch(batchSize = 500): Promise<{ readonly purgedRuns: number; readonly purgedOutboxRows: number }> {
    return this.engine._withWriteLock('__bg_erasure__', () => {
      let purgedRuns = 0;
      let purgedOutboxRows = 0;
      while (this.erasedRunQueue.length > 0 && purgedOutboxRows < batchSize) {
        const next = this.erasedRunQueue.shift()!;
        const deleted = this.engine._purgeErasedRunStage2(next.runId);
        purgedRuns += 1;
        purgedOutboxRows += deleted;
      }
      return { purgedRuns, purgedOutboxRows };
    });
  }

  async settleRun(
    namespaceId: NamespaceId,
    runId: RunId
  ): Promise<Result<{ readonly settledAt: string }>> {
    return this.engine._withWriteLock(runId, () => {
      const res = this.engine._settleRun(namespaceId, runId);
      if (!res.ok) return res;
      this.settledSnapshots.set(runId, { settledAt: res.value.settledAt, summary: res.value.summary });
      return { ok: true, value: { settledAt: res.value.settledAt } };
    });
  }

  getSettledArchive(runId: RunId): { readonly settledAt: string; readonly summary: unknown } | undefined {
    return this.settledSnapshots.get(runId);
  }

  // --------------------------------------------------------------------------
  // 4. Nested Discrete Privacy-Tier CohortSummary Projector (Check #12)
  // --------------------------------------------------------------------------

  projectCohortSummary(input: {
    readonly namespaceId: NamespaceId;
    readonly cohortId: CohortId;
    readonly specId: SpecId;
    readonly aggregationScope: 'exact_spec_version' | 'spec_major';
    readonly specVersionOrMajor: string;
    readonly effectiveTier: CohortPrivacyTier;
    readonly requireAfterFixedDeadline: boolean;
    readonly maxDeadlineHoldbackHours?: number;
  }): Result<CohortSummary> {
    const tierSpec = PRIVACY_TIERS[input.effectiveTier];
    const snapKey = `${input.namespaceId}|${input.cohortId}|${input.specId}|${input.aggregationScope}|${input.specVersionOrMajor}|${input.effectiveTier}`;

    const cohortStats = this.engine._collectCohortStats({
      namespaceId: input.namespaceId,
      cohortId: input.cohortId,
      specId: input.specId,
      aggregationScope: input.aggregationScope,
      specVersionOrMajor: input.specVersionOrMajor,
      ...(input.maxDeadlineHoldbackHours !== undefined ? { maxDeadlineHoldbackHours: input.maxDeadlineHoldbackHours } : {}),
    });

    // Deadline release gate (bounded by maxDeadlineHoldbackHours so 1 extended student cannot lock class forever)
    if (input.requireAfterFixedDeadline && cohortStats.effectiveReleaseAt) {
      if (Date.parse(this.engine._nowIso()) < Date.parse(cohortStats.effectiveReleaseAt)) {
        return {
          ok: false,
          error: {
            code: 'PRIVACY_THRESHOLD_UNMET',
            message: `Cohort release gated until ${cohortStats.effectiveReleaseAt}.`,
            retryable: true,
          },
        };
      }
    }

    const n = cohortStats.resolvedLearners;
    if (n < tierSpec.minK) {
      // Retract snapshot if erasure dropped resolved learners below k
      this.frozenCohortSnapshots.delete(snapKey);
      return {
        ok: false,
        error: {
          code: 'PRIVACY_THRESHOLD_UNMET',
          message: `Resolved learners (${n}) below tier "${tierSpec.tier}" minimum (${tierSpec.minK}).`,
          retryable: true,
        },
      };
    }

    // Discrete frozen milestone: N_frozen = minK + floor((n - minK) / bucketStep) * bucketStep
    const milestone = tierSpec.minK + Math.floor((n - tierSpec.minK) / tierSpec.bucketStep) * tierSpec.bucketStep;
    const prev = this.frozenCohortSnapshots.get(snapKey);
    if (prev && prev.frozenResolvedLearners === milestone) {
      // Between milestones (delta = 0): return previous frozen snapshot without erroring!
      return { ok: true, value: prev };
    }

    // Materialize new frozen snapshot (suppress rare diagnosticTags < minTagCount into '__other__')
    const nodeDistributions: Record<
      NodeId,
      {
        readonly outcomeCounts: Readonly<Record<VerdictOutcome, number>>;
        readonly diagnosticTagCounts: Readonly<Record<string, number>>;
      }
    > = {} as never;

    for (const [nid, raw] of Object.entries(cohortStats.nodes) as [NodeId, typeof cohortStats.nodes[NodeId]][]) {
      const tagCounts: Record<string, number> = {};
      let otherCount = 0;
      for (const [tag, cnt] of Object.entries(raw.tagCounts)) {
        if (cnt < tierSpec.minTagCount) otherCount += cnt;
        else tagCounts[tag] = cnt;
      }
      if (otherCount > 0) tagCounts['__other__'] = otherCount;
      nodeDistributions[nid] = {
        outcomeCounts: {
          correct: raw.outcomeCounts.correct ?? 0,
          incorrect: raw.outcomeCounts.incorrect ?? 0,
          partial: raw.outcomeCounts.partial ?? 0,
          incomplete: raw.outcomeCounts.incomplete ?? 0,
          uncertain: raw.outcomeCounts.uncertain ?? 0,
          unscorable: raw.outcomeCounts.unscorable ?? 0,
        },
        diagnosticTagCounts: tagCounts,
      };
    }

    const summary: CohortSummary = {
      cohortId: input.cohortId,
      specId: input.specId,
      aggregationScope: input.aggregationScope,
      specVersionOrMajor: input.specVersionOrMajor,
      appliedTier: input.effectiveTier,
      frozenResolvedLearners: milestone,
      ...(cohortStats.effectiveReleaseAt ? { effectiveReleaseAt: cohortStats.effectiveReleaseAt } : {}),
      projectedThroughCursor: cohortStats.latestCursor,
      nodeDistributions,
    };
    this.frozenCohortSnapshots.set(snapKey, summary);
    return { ok: true, value: summary };
  }

  /** @internal Export EvalJob & erasure queue state for SqliteKernelStore persistence. */
  forceEraseRuns(runIds: readonly RunId[]): void {
    const targets = new Set(runIds);
    for (const [id, job] of this.jobs) {
      if (!targets.has(job.runId)) continue;
      this.jobs.delete(id);
      if (job.executionId) this.committedExecutionIds.delete(job.executionId);
    }
    for (const runId of targets) this.settledSnapshots.delete(runId);
    for (let i = this.erasedRunQueue.length - 1; i >= 0; i--) {
      const entry = this.erasedRunQueue[i];
      if (entry && targets.has(entry.runId)) this.erasedRunQueue.splice(i, 1);
    }
  }

  exportPersistenceSnapshot() {
    return {
      jobs: Array.from(this.jobs.values()).map((j) => ({ ...j })),
      committedExecutionIds: Array.from(this.committedExecutionIds),
      erasedRuns: Array.from(this.erasedRunSet),
      erasedRunQueue: this.erasedRunQueue.map((q) => ({ ...q })),
      settledSnapshots: [...this.settledSnapshots],
      jobCounter: this.jobCounter,
      execCounter: this.execCounter,
    };
  }

  /** @internal Hydrate EvalJob & erasure queue state from SqliteKernelStore on process restart. */
  hydrateFromPersistenceSnapshot(
    snap: Omit<ReturnType<V2RuntimeSubsystems['exportPersistenceSnapshot']>, 'erasedRunQueue' | 'settledSnapshots'> & {
      readonly erasedRunQueue?: readonly { readonly namespaceId: NamespaceId; readonly runId: RunId }[];
      readonly settledSnapshots?: ReturnType<V2RuntimeSubsystems['exportPersistenceSnapshot']>['settledSnapshots'];
    }
  ): void {
    this.jobs.clear();
    for (const j of snap.jobs) {
      this.jobs.set(j.jobId, { ...j });
      if (j.status === 'queued' || j.status === 'leased' || j.status === 'failed_retryable') {
        this.engine._markDeliveryPending(j.runId, j.triggerDeliveryId, true);
      }
    }
    this.committedExecutionIds.clear();
    for (const eid of snap.committedExecutionIds) {
      this.committedExecutionIds.add(eid);
    }
    this.erasedRunSet.clear();
    for (const rid of snap.erasedRuns) {
      this.erasedRunSet.add(rid);
    }
    this.erasedRunQueue.length = 0;
    if (snap.erasedRunQueue) {
      for (const item of snap.erasedRunQueue) {
        this.erasedRunQueue.push({ namespaceId: item.namespaceId, runId: item.runId });
      }
    }
    this.settledSnapshots.clear();
    for (const [id, settled] of snap.settledSnapshots ?? []) this.settledSnapshots.set(id, settled);
    this.jobCounter = snap.jobCounter;
    this.execCounter = snap.execCounter;
  }
}
