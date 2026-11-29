import type { ArtifactRef, KernelCommand, OperationId } from '@learning-kernel/core';
import type { ScopeKey } from './brands.js';

/**
 * Pure Layer 0 immutable record for an in-flight delivery submission.
 * Actual IndexedDB persistence and network retry live in Layer 1 runtime shell (Step 3).
 */
export interface PendingFrozenSubmission {
  readonly scopeKey: ScopeKey;
  readonly operationId: OperationId;
  readonly frozenArtifactRef: ArtifactRef;
  readonly command: Extract<KernelCommand, { readonly kind: 'submit_delivery' }>;
  readonly createdAtMs: number;
}

/** Storage port implemented by Layer 1 IndexedDB runtime shell. */
export interface FrozenReplayStorePort {
  readonly loadPending: (scopeKey: ScopeKey) => Promise<PendingFrozenSubmission | undefined>;
  readonly savePending: (record: PendingFrozenSubmission) => Promise<void>;
  readonly clearPending: (scopeKey: ScopeKey, operationId: OperationId) => Promise<void>;
}

export type SubmissionActionPlan =
  | { readonly mode: 'replay_existing_frozen'; readonly record: PendingFrozenSubmission }
  | { readonly mode: 'freeze_and_submit_new' };

/**
 * Pure Layer 0 decision separating two distinct flows:
 * - Scenario A (allow another attempt after server confirmation): no pending unacked record -> freeze new draft with NEW operationId.
 * - Scenario B (retry after lost ACK): pending record exists -> MUST replay original operationId, command, and frozenArtifactRef
 *   WITHOUT re-reading or re-freezing any subsequent user draft edits!
 */
export function selectSubmissionPlan(pending: PendingFrozenSubmission | undefined): SubmissionActionPlan {
  if (pending) {
    return { mode: 'replay_existing_frozen', record: pending };
  }
  return { mode: 'freeze_and_submit_new' };
}
