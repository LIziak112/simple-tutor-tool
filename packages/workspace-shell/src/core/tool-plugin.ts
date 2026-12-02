import type { ActorOpaqueId, ArtifactRef, NodeId, PublicContentItem, RunId, SlotId } from '@learning-kernel/core';
import type { BlockHostSurface } from './host-surface.js';
import type { HostApprovedCodecId, LeaseEpoch, MutationId, PluginSemVer, ScopeKey } from './brands.js';

export interface ItemRenderer<TOutput = unknown> {
  readonly rendererId: string;
  readonly supportedKinds: readonly string[];
  readonly supportsAnnotations?: boolean;
  readonly render: (input: {
    readonly item: PublicContentItem;
    readonly mode: 'interactive' | 'readonly' | 'print';
    readonly evidenceArtifactRef?: ArtifactRef;
    readonly renderBlock: (childItem: PublicContentItem) => TOutput;
  }) => TOutput;
}

export type ClientTombstoneSignal =
  | { readonly kind: 'run_erased'; readonly runId: RunId }
  | { readonly kind: 'subject_erased'; readonly learnerOpaqueId: ActorOpaqueId; readonly erasedThroughSeq: number };

export type DeliveryWriteLease = {
  readonly kind: 'slot_delivery';
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly slotId: SlotId;
  readonly scopeKey: ScopeKey;
  readonly leaseEpoch: LeaseEpoch;
  readonly originErasureSeq: number;
};

export type AnnotationWriteLease = {
  readonly kind: 'node_annotation';
  readonly learnerOpaqueId: ActorOpaqueId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly scopeKey: ScopeKey;
  readonly leaseEpoch: LeaseEpoch;
  readonly originErasureSeq: number;
};

export type SlotDeliveryMountContext<TDraft> =
  | {
      readonly mode: 'slot_delivery_writable';
      readonly scopeKey: ScopeKey;
      readonly initialDraft: TDraft;
      readonly lease: DeliveryWriteLease;
      readonly saveLocalDraft: (input: { readonly draft: TDraft }) => Promise<void>;
      readonly commitDelivery: (input: { readonly draft: TDraft; readonly payloadSchemaVersion: number }) => Promise<
        | { readonly status: 'committed'; readonly artifactId: string }
        | { readonly status: 'stale_lease_dropped' }
        | { readonly status: 'tombstoned'; readonly signal: ClientTombstoneSignal }
        | { readonly status: 'server_rejected'; readonly reason: string }
      >;
    }
  | {
      readonly mode: 'slot_delivery_locked';
      readonly scopeKey: ScopeKey;
      readonly initialDraft: TDraft;
      readonly lockedAtMs: number;
    };

export type NodeAnnotationMountContext<TDraft> =
  | {
      readonly mode: 'node_annotation_writable';
      readonly scopeKey: ScopeKey;
      readonly initialDraft: TDraft;
      readonly hostSurface: BlockHostSurface;
      readonly baseRevision: number;
      readonly lease: AnnotationWriteLease;
      readonly saveAnnotation: (input: {
        readonly draft: TDraft;
        readonly expectedRevision: number;
        readonly mutationId: MutationId;
        readonly payloadSchemaVersion: number;
      }) => Promise<
        | { readonly status: 'saved'; readonly newRevision: number; readonly replayed: boolean }
        | { readonly status: 'idempotency_conflict' }
        | { readonly status: 'revision_conflict'; readonly latestRevision: number }
        | { readonly status: 'tombstoned'; readonly signal: ClientTombstoneSignal }
      >;
    }
  | {
      readonly mode: 'node_annotation_readonly';
      readonly scopeKey: ScopeKey;
      readonly initialDraft: TDraft;
      readonly hostSurface: BlockHostSurface;
    };

export type LocalOnlyMountContext<TDraft> = {
  readonly mode: 'local_only';
  readonly scopeKey: ScopeKey;
  readonly initialDraft: TDraft;
  readonly saveLocalDraft: (input: { readonly draft: TDraft }) => Promise<void>;
};

interface DescriptorMeta {
  readonly toolId: string;
  readonly version: PluginSemVer;
  readonly payloadSchemaVersion: number;
  readonly keepAlive?: boolean;
  readonly exclusiveGroup?: string;
  readonly draftFormatCodecId: HostApprovedCodecId;
}

/**
 * Compile-time paired discriminated union with readonly function properties (W-A2).
 * Under strictFunctionTypes, passing a plugin that only handles writable contexts triggers TS2322.
 */
export type WorkspaceToolDescriptor<TDraft = unknown> =
  | (DescriptorMeta & {
      readonly persistenceMode: 'slot_delivery';
      readonly pairedArtifactDriverId: string;
      readonly renderInstance: (ctx: SlotDeliveryMountContext<TDraft>) => () => void;
    })
  | (DescriptorMeta & {
      readonly persistenceMode: 'node_annotation';
      readonly pairedArtifactDriverId: string;
      readonly renderInstance: (ctx: NodeAnnotationMountContext<TDraft>) => () => void;
    })
  | (DescriptorMeta & {
      readonly persistenceMode: 'local_only';
      readonly renderInstance: (ctx: LocalOnlyMountContext<TDraft>) => () => void;
    });
