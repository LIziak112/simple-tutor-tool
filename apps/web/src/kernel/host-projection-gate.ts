import type {
  ActorOpaqueId,
  ArtifactRef,
  KernelCommand,
  NamespaceId,
  OperationId,
  PrincipalId,
  ProjectedView,
  RunId,
  ServerProjectionVersion,
} from '@learning-kernel/core';
import {
  type ScopeKey,
  ScopeKeySchema,
  evaluateProjectionAcceptance,
  formatProjectionContextKey,
  selectSubmissionPlan,
  type PendingFrozenSubmission,
  type ProjectionContextKey,
} from '@ownclass/workspace-shell/core';
import type { AnswerDraftOfflineStoragePort } from './indexeddb-offline-adapter.js';

export interface FrozenSubmissionPersistenceContext {
  readonly store: AnswerDraftOfflineStoragePort;
  readonly namespaceId: NamespaceId;
  readonly principalId: PrincipalId;
  readonly runId: RunId;
}

interface StoredFrozenSubmissionEnvelope {
  readonly kind: 'frozen_submission_v1';
  readonly lockKey: string;
  readonly pending: PendingFrozenSubmission | null;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function makeFrozenStoragePrefix(ctx: {
  readonly namespaceId: NamespaceId;
  readonly principalId: PrincipalId;
  readonly runId: RunId;
}): string {
  return `frozen_sub:v1|${ctx.namespaceId}|${ctx.principalId}|${ctx.runId}|`;
}

function makeFrozenStorageScopeKey(
  ctx: {
    readonly namespaceId: NamespaceId;
    readonly principalId: PrincipalId;
    readonly runId: RunId;
  },
  lockKey: string
): ScopeKey {
  return ScopeKeySchema.parse(`${makeFrozenStoragePrefix(ctx)}${lockKey}`);
}

/**
 * Single mandatory frontend gateway for accepting ProjectedView updates (W-A1 / W-4).
 * Replaces scattered raw `setView(...)` calls across KernelAttemptWorkspace.tsx.
 */
export class HostProjectionGate {
  private readonly acceptedByContext = new Map<string, ServerProjectionVersion>();

  private deriveVersion(view: ProjectedView, fallbackAuthEpoch = 1): ServerProjectionVersion {
    if (view.projectionVersion) return view.projectionVersion;
    let maxRunSeq = 0;
    if (view.nodes) {
      for (const node of Object.values(view.nodes)) {
        for (const att of node.attempts ?? []) {
          for (const del of att.deliveries) {
            if (del.runSeq > maxRunSeq) maxRunSeq = del.runSeq;
          }
        }
      }
    }
    return {
      restoreIncarnation: 1,
      runSeq: maxRunSeq,
      policyRevision: view.policyRevision,
      deadlineRevision: view.deadlineRevision,
      authContextEpoch: fallbackAuthEpoch,
    };
  }

  acceptServerProjection(input: {
    readonly contextKey: ProjectionContextKey;
    readonly view: ProjectedView;
    readonly fallbackAuthEpoch?: number;
  }): { readonly accepted: boolean; readonly version: ServerProjectionVersion; readonly reason: string } {
    const ctxStr = formatProjectionContextKey(input.contextKey);
    const incoming = this.deriveVersion(input.view, input.fallbackAuthEpoch ?? 1);
    const current = this.acceptedByContext.get(ctxStr);
    const decision = evaluateProjectionAcceptance(current, incoming);
    if (!decision.accept) {
      return { accepted: false, version: incoming, reason: decision.reason };
    }
    this.acceptedByContext.set(ctxStr, incoming);
    return { accepted: true, version: incoming, reason: decision.reason };
  }

  resetForContext(contextKey: ProjectionContextKey): void {
    this.acceptedByContext.delete(formatProjectionContextKey(contextKey));
  }

  resetAll(): void {
    this.acceptedByContext.clear();
  }
}

/**
 * Frontend host queue separating Scenario A (new attempt after server confirmation)
 * from Scenario B (retry after lost ACK: replays exact original operationId, command & frozen ArtifactRef
 * WITHOUT re-freezing subsequent user draft edits, even across full page reload!).
 */
export class HostFrozenSubmissionQueue {
  private readonly pending = new Map<string, PendingFrozenSubmission>();

  getPlan(scopeKey: string) {
    return selectSubmissionPlan(this.pending.get(scopeKey));
  }

  async hydrateFromStore(ctx: FrozenSubmissionPersistenceContext): Promise<void> {
    try {
      const rows = await ctx.store.listDraftsByPrefix(makeFrozenStoragePrefix(ctx));
      for (const row of rows) {
        if (!isPlainRecord(row.draft) || row.draft['kind'] !== 'frozen_submission_v1') continue;
        const lockKey = row.draft['lockKey'];
        const pending = row.draft['pending'] as PendingFrozenSubmission | null | undefined;
        if (typeof lockKey !== 'string' || !lockKey) continue;
        if (pending && isPlainRecord(pending) && typeof pending.operationId === 'string') {
          if (!this.pending.has(lockKey)) {
            this.pending.set(lockKey, pending);
          }
        }
      }
    } catch {
      // Best-effort durable queue recovery; in-memory fallback remains active
    }
  }

  stageFrozenSubmission(input: {
    readonly scopeKey: string;
    readonly operationId: OperationId;
    readonly frozenArtifactRef?: ArtifactRef;
    readonly command: Extract<KernelCommand, { readonly kind: 'submit_delivery' }>;
    readonly nowMs: number;
    readonly persistence?: FrozenSubmissionPersistenceContext;
  }): PendingFrozenSubmission {
    const rec: PendingFrozenSubmission = {
      scopeKey: ScopeKeySchema.parse(input.scopeKey),
      operationId: input.operationId,
      frozenArtifactRef: input.frozenArtifactRef ?? {
        schemaVersion: 1,
        artifactId: 'scalar_inline' as ArtifactRef['artifactId'],
        revision: 1,
        driverId: 'scalar',
        driverVersion: '1.0.0',
        contentHash: 'sha256:jcs-v1:scalar',
        mimeType: 'text/plain',
      },
      command: input.command,
      createdAtMs: input.nowMs,
    };
    this.pending.set(input.scopeKey, rec);
    if (input.persistence) {
      const env: StoredFrozenSubmissionEnvelope = {
        kind: 'frozen_submission_v1',
        lockKey: input.scopeKey,
        pending: rec,
      };
      void input.persistence.store
        .saveDraft({
          scopeKey: makeFrozenStorageScopeKey(input.persistence, input.scopeKey),
          draft: env,
          meta: {
            runId: input.persistence.runId,
            learnerOpaqueId: input.persistence.principalId as unknown as ActorOpaqueId,
            originErasureSeq: 0,
          },
        })
        .catch(() => {});
    }
    return rec;
  }

  async stageFrozenSubmissionDurable(input: {
    readonly scopeKey: string;
    readonly operationId: OperationId;
    readonly frozenArtifactRef?: ArtifactRef;
    readonly command: Extract<KernelCommand, { readonly kind: 'submit_delivery' }>;
    readonly nowMs: number;
    readonly persistence: FrozenSubmissionPersistenceContext;
  }): Promise<PendingFrozenSubmission> {
    const rec = this.stageFrozenSubmission({
      scopeKey: input.scopeKey,
      operationId: input.operationId,
      ...(input.frozenArtifactRef ? { frozenArtifactRef: input.frozenArtifactRef } : {}),
      command: input.command,
      nowMs: input.nowMs,
    });
    const env: StoredFrozenSubmissionEnvelope = {
      kind: 'frozen_submission_v1',
      lockKey: input.scopeKey,
      pending: rec,
    };
    try {
      await input.persistence.store.saveDraft({
        scopeKey: makeFrozenStorageScopeKey(input.persistence, input.scopeKey),
        draft: env,
        meta: {
          runId: input.persistence.runId,
          learnerOpaqueId: input.persistence.principalId as unknown as ActorOpaqueId,
          originErasureSeq: 0,
        },
      });
    } catch {
      // Keep in-memory pending record when offline storage throws QuotaExceededError
    }
    return rec;
  }

  clearCommitted(
    scopeKey: string,
    operationId: OperationId,
    persistence?: FrozenSubmissionPersistenceContext
  ): void {
    const cur = this.pending.get(scopeKey);
    if (cur && cur.operationId === operationId) {
      this.pending.delete(scopeKey);
      if (persistence) {
        const env: StoredFrozenSubmissionEnvelope = {
          kind: 'frozen_submission_v1',
          lockKey: scopeKey,
          pending: null,
        };
        void persistence.store
          .saveDraft({
            scopeKey: makeFrozenStorageScopeKey(persistence, scopeKey),
            draft: env,
            meta: {
              runId: persistence.runId,
              learnerOpaqueId: persistence.principalId as unknown as ActorOpaqueId,
              originErasureSeq: 0,
            },
          })
          .catch(() => {});
      }
    }
  }

  clearAll(): void {
    this.pending.clear();
  }
}

export function makeHostProjectionContext(input: {
  readonly runId: RunId;
  readonly namespaceId?: NamespaceId;
  readonly principalId?: PrincipalId;
}): ProjectionContextKey {
  return {
    namespaceId: input.namespaceId ?? ('default' as NamespaceId),
    runId: input.runId,
    principalId: input.principalId ?? ('current_actor' as PrincipalId),
  };
}
