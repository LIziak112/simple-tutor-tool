import type { AttemptId, NodeId, OperationId, RunId } from './contracts-primitives.js';
import type { SlotDeliveryEntry } from './contracts-ledger.js';

export type {
  ActorOpaqueId, ItemId, ItemVersion, NamespaceId, NodeId, ObjectiveId, OperationId, PrincipalId,
  PublicContentItem, RunId, SlotId, VersionedDigest,
} from './contracts-primitives.js';
export type { ArtifactRef, FieldRegistry, ImmutableCausalSkeleton, RedactablePayload } from './contracts-ledger.js';

export interface ServerProjectionVersion {
  readonly restoreIncarnation: number;
  readonly runSeq: number;
  readonly policyRevision: number;
  readonly deadlineRevision: number;
  readonly authContextEpoch: number;
}

// 工作台离线重播使用的交付命令。其余命令不属于此包的公开接口。
export interface KernelCommand {
  readonly kind: 'submit_delivery';
  readonly operationId: OperationId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly attemptIntent:
    | { readonly mode: 'continue'; readonly attemptId: AttemptId }
    | { readonly mode: 'start_new'; readonly expectedAttemptCount: number };
  readonly entries: readonly SlotDeliveryEntry[];
  readonly clientElapsedMs?: number;
}
