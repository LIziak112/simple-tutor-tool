import type {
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
  ScopeKeySchema,
  evaluateProjectionAcceptance,
  formatProjectionContextKey,
  selectSubmissionPlan,
  type PendingFrozenSubmission,
  type ProjectionContextKey,
} from '@ownclass/workspace-shell/core';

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
 * WITHOUT re-freezing subsequent user draft edits!).
 */
export class HostFrozenSubmissionQueue {
  private readonly pending = new Map<string, PendingFrozenSubmission>();

  getPlan(scopeKey: string) {
    return selectSubmissionPlan(this.pending.get(scopeKey));
  }

  stageFrozenSubmission(input: {
    readonly scopeKey: string;
    readonly operationId: OperationId;
    readonly frozenArtifactRef?: ArtifactRef;
    readonly command: Extract<KernelCommand, { readonly kind: 'submit_delivery' }>;
    readonly nowMs: number;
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
    return rec;
  }

  clearCommitted(scopeKey: string, operationId: OperationId): void {
    const cur = this.pending.get(scopeKey);
    if (cur && cur.operationId === operationId) {
      this.pending.delete(scopeKey);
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
