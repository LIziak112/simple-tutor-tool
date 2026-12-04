/**
 * Stage 4: Outer Module Bridges (AI Async EvalJob Worker + Outbox Wrong-Book / Analytics)
 *
 * Demonstrates how OwnClass's AI Companion, Wrong-Question Book, and Teacher Analytics
 * attach cleanly to v2.7 Kernel primitives (EvalJob Fencing Token + Outbox cursor +
 * Nested Privacy-Tier CohortSummary) with ZERO legacy table coupling.
 */
import type {
  ActorContext,
  ActorOpaqueId,
  CandidateVerdictDraft,
  NamespaceId,
  NodeId,
  OutboxEntry,
  OutboxEnvelopeV2,
  Result,
  RunId,
  SlotId,
} from '@learning-kernel/core';
import { isValidOutboxEnvelopeV2, upgradeOutboxV1ToV2 } from '@learning-kernel/runtime';
import type { OwnClassKernelApp } from '../server/kernel-app.js';

export interface AiGraderProvider {
  gradeSubjective(input: {
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly stemMd: string;
    readonly studentTextOrInkSummary: string;
    readonly referenceSolution?: string;
  }): Promise<{ readonly outcome: 'correct' | 'incorrect' | 'partial'; readonly score: number; readonly diagnosticTags: readonly string[] }>;
}

/**
 * Consumes queued EvalJobs via v2.7 Fencing Token (`executionId`):
 * - Zombie/timed-out workers are rejected automatically by kernel fencing.
 * - Permanent AI provider failures fall back cleanly to `unscorable` (Check #8).
 */
export async function processNextAiEvalJob(
  app: OwnClassKernelApp,
  jobId: string,
  provider: AiGraderProvider,
  context: { readonly stemMd: string; readonly studentSummary: string; readonly referenceSolution?: string }
): Promise<Result<{ readonly committed: boolean }>> {
  const leaseResult = await app.kernel.withCommitVisiblePersistence(() => ({
    ok: true as const,
    value: app.kernel.subsystems.leaseJob(jobId),
  }));
  const lease = leaseResult.value;
  if (!lease) {
    return {
      ok: false,
      error: { code: 'CONCURRENCY_CONFLICT', message: `EvalJob "${jobId}" cannot be leased.`, retryable: true },
    };
  }

  const snap = app.kernel.subsystems.exportPersistenceSnapshot();
  const job = snap.jobs.find((j) => j.jobId === jobId);
  if (!job) {
    return { ok: false, error: { code: 'VALIDATION_FAILED', message: `EvalJob "${jobId}" missing.`, retryable: false } };
  }

  try {
    const aiOut = await provider.gradeSubjective({
      runId: job.runId,
      nodeId: job.nodeId,
      stemMd: context.stemMd,
      studentTextOrInkSummary: context.studentSummary,
      ...(context.referenceSolution !== undefined ? { referenceSolution: context.referenceSolution } : {}),
    });
    const drafts: CandidateVerdictDraft[] = [
      {
        slotId: 'response' as SlotId,
        unitId: 'ai_rubric',
        outcome: aiOut.outcome,
        score: aiOut.score,
        diagnosticTags: aiOut.diagnosticTags,
      },
    ];
    const commit = await app.kernel.commitJobResult(jobId, lease.executionId, drafts);
    if (!commit.ok) return commit;
    return { ok: true, value: { committed: true } };
  } catch (err) {
    // Permanent failure -> kernel records unscorable fallback & clears hasPendingEval
    await app.kernel.withCommitVisiblePersistence(() => app.kernel.subsystems.failJob(jobId, lease.executionId, true));
    return { ok: true, value: { committed: false } };
  }
}

export interface WrongBookEntry {
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly deliveryId: string;
  readonly lane: string;
  readonly diagnosticTags: readonly string[];
  readonly recordedAt: string;
}

/**
 * Pure incremental Outbox projection for OwnClass Wrong-Question Book.
 * Consumes `pollOutboxSince` cursor without touching any internal kernel table.
 */
export class OutboxWrongBookProjector {
  private cursor = 'seq:0';
  private readonly deliveryToNode = new Map<string, NodeId>();
  private readonly deliveryToRun = new Map<string, RunId>();
  private readonly activeVerdictsByNode = new Map<
    string,
    Map<string, { readonly deliveryId: string; readonly lane: string; readonly outcome: string; readonly diagnosticTags: readonly string[]; readonly recordedAt: string }>
  >();
  private readonly verdictKeyByFactId = new Map<string, string>();
  private readonly wrongByRunNode = new Map<string, WrongBookEntry>();
  private readonly erasedLearnerThroughSeq = new Map<string, number>();
  private readonly tombstonedActors = new Set<string>();
  private readonly quarantinedCursors: string[] = [];

  async sync(
    app: OwnClassKernelApp,
    teacherActor: ActorContext,
    options?: {
      readonly lookupAuthorityErasureSeq?: (namespaceId: NamespaceId, learnerOpaqueId: ActorOpaqueId, runId?: RunId) => number;
    }
  ): Promise<{ readonly processed: number; readonly cursor: string; readonly quarantined: number }> {
    let totalProcessed = 0;
    let totalQuarantined = 0;
    const limit = 200;
    while (true) {
      const prevCursor = this.cursor;
      const polled = await app.kernel.engine.pollOutboxSince(teacherActor, { cursor: this.cursor, limit });
      if (!polled.ok) {
        throw new Error(`Outbox poll failed: ${polled.error.message}`);
      }
      if (polled.value.entries.length > 0) {
        const snap = app.kernel.engine.exportPersistenceSnapshot();
        const runById = new Map(snap.runs.map((r) => [r.anchor.runId, r.anchor]));
        const { upgraded, quarantined } = upgradeOutboxV1ToV2(polled.value.entries, (runId) => {
          const anchor = runById.get(runId);
          if (!anchor) return undefined;
          const authorityErasureSeq =
            options?.lookupAuthorityErasureSeq?.(anchor.namespaceId, anchor.learnerOpaqueId, runId) ?? 0;
          return {
            learnerOpaqueId: anchor.learnerOpaqueId,
            authorityErasureSeq,
            specId: anchor.specId,
            specVersion: anchor.specVersion,
          };
        });
        for (const env of upgraded) {
          this.applyEnvelopeV2(env);
        }
        for (const q of quarantined) {
          totalQuarantined += 1;
          this.quarantinedCursors.push(q.cursor);
          // Safety net: legacy v1 lifecycle erasure events still purge local wrong-book state
          // while remaining audited in quarantinedCursors until native v2 emission.
          if (q.raw.kind === 'lifecycle') {
            if (q.raw.event.eventType === 'run_erased') {
              this.purgeRun(q.raw.event.runId);
            } else if (q.raw.event.eventType === 'learner_erased') {
              for (const rid of q.raw.event.erasedRunIds) {
                this.purgeRun(rid);
              }
            }
          }
        }
      }
      totalProcessed += polled.value.entries.length;
      this.cursor = polled.value.nextCursor;
      if (polled.value.entries.length < limit || this.cursor === prevCursor) break;
    }
    return { processed: totalProcessed, cursor: this.cursor, quarantined: totalQuarantined };
  }

  private purgeRun(rid: RunId): void {
    for (const key of Array.from(this.wrongByRunNode.keys())) {
      if (key.startsWith(`${rid}|`)) this.wrongByRunNode.delete(key);
    }
    for (const key of Array.from(this.activeVerdictsByNode.keys())) {
      if (key.startsWith(`${rid}|`)) this.activeVerdictsByNode.delete(key);
    }
    for (const [factId, targetKey] of Array.from(this.verdictKeyByFactId.entries())) {
      if (targetKey.startsWith(`${rid}|`)) this.verdictKeyByFactId.delete(factId);
    }
    for (const [delId, delRunId] of Array.from(this.deliveryToRun.entries())) {
      if (delRunId === rid) {
        this.deliveryToRun.delete(delId);
        this.deliveryToNode.delete(delId);
      }
    }
  }

  private recomputeNodeWrongState(nodeKey: string, runId: RunId, nodeId: NodeId): void {
    const map = this.activeVerdictsByNode.get(nodeKey);
    if (!map || map.size === 0) {
      this.wrongByRunNode.delete(nodeKey);
      return;
    }
    const latest = Array.from(map.values()).at(-1)!;
    if (latest.outcome === 'incorrect' || latest.outcome === 'partial') {
      this.wrongByRunNode.set(nodeKey, {
        runId,
        nodeId,
        deliveryId: latest.deliveryId,
        lane: latest.lane,
        diagnosticTags: latest.diagnosticTags,
        recordedAt: latest.recordedAt,
      });
    } else {
      this.wrongByRunNode.delete(nodeKey);
    }
  }

  /**
   * CCR-004 OutboxEnvelopeV2 consumer:
   * - Validates envelope structure via `isValidOutboxEnvelopeV2`.
   * - Handles all 4 branches: `fact`, `run_erased`, `learner_erased`, `actor_tombstoned`.
   * - Enforces INV-3 / A5 erasure watermark (`authorityErasureSeq <= erasedThroughSeq` facts dropped).
   */
  applyEnvelopeV2(entry: OutboxEnvelopeV2): void {
    if (!isValidOutboxEnvelopeV2(entry)) {
      this.quarantinedCursors.push(String((entry as { cursor?: unknown })?.cursor ?? 'invalid'));
      return;
    }

    switch (entry.kind) {
      case 'run_erased': {
        this.purgeRun(entry.runId);
        return;
      }
      case 'learner_erased': {
        const prevSeq = this.erasedLearnerThroughSeq.get(entry.learnerOpaqueId) ?? -1;
        if (entry.erasedThroughSeq > prevSeq) {
          this.erasedLearnerThroughSeq.set(entry.learnerOpaqueId, entry.erasedThroughSeq);
        }
        for (const rid of entry.affectedRunIds) {
          this.purgeRun(rid);
        }
        return;
      }
      case 'actor_tombstoned': {
        this.tombstonedActors.add(entry.actorOpaqueId);
        return;
      }
      case 'fact': {
        const erasedThrough = this.erasedLearnerThroughSeq.get(entry.runContext.learnerOpaqueId);
        if (erasedThrough !== undefined && entry.runContext.authorityErasureSeq <= erasedThrough) {
          return;
        }
        this.applyFact(entry.fact);
        return;
      }
    }
  }

  private applyFact(fact: Extract<OutboxEntry, { readonly kind: 'fact' }>['fact']): void {
    if (fact.kind === 'delivery') {
      this.deliveryToNode.set(fact.factId, fact.nodeId);
      this.deliveryToRun.set(fact.factId, fact.runId);
      return;
    }

    if (fact.kind !== 'verdict') return;

    if (fact.action === 'revoke') {
      if (!fact.revokedFactId) return;
      const targetKey = this.verdictKeyByFactId.get(fact.revokedFactId);
      if (!targetKey) return;
      const map = this.activeVerdictsByNode.get(targetKey);
      map?.delete(fact.revokedFactId);
      const [rid, nid] = targetKey.split('|') as [RunId, NodeId];
      this.recomputeNodeWrongState(targetKey, rid, nid);
      return;
    }

    if (fact.target.scope !== 'slot' || !fact.outcome) return;
    const nodeId = this.deliveryToNode.get(fact.target.deliveryId);
    if (!nodeId) return;

    const nodeKey = `${fact.runId}|${nodeId}|${fact.target.slotId}`;
    let map = this.activeVerdictsByNode.get(nodeKey);
    if (!map) {
      map = new Map();
      this.activeVerdictsByNode.set(nodeKey, map);
    }
    map.set(fact.factId, {
      deliveryId: fact.target.deliveryId,
      lane: fact.lane,
      outcome: fact.outcome,
      diagnosticTags: fact.diagnosticTags ?? [],
      recordedAt: fact.recordedAt,
    });
    this.verdictKeyByFactId.set(fact.factId, nodeKey);
    this.recomputeNodeWrongState(nodeKey, fact.runId, nodeId);
  }

  listWrongEntries(): readonly WrongBookEntry[] {
    return Array.from(this.wrongByRunNode.values());
  }

  listQuarantinedCursors(): readonly string[] {
    return [...this.quarantinedCursors];
  }

  isActorTombstoned(actorOpaqueId: ActorOpaqueId): boolean {
    return this.tombstonedActors.has(actorOpaqueId);
  }
}
