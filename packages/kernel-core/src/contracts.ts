/**
 * Learning Kernel Reference Contracts & SPI Surface (v2.7)
 *
 * Layer 0 (Pure Core): Zero runtime dependencies, zero I/O, zero global outboxSeq.
 */

export * from './contracts-primitives.js';
export * from './contracts-ledger.js';

import type {
  ActorContext,
  ActorOpaqueId,
  ArtifactId,
  AttemptId,
  CohortId,
  CompiledSpec,
  ContentItem,
  ContentVisibility,
  DeliveryId,
  FactId,
  HostAnchor,
  ItemId,
  NamespaceId,
  NodeId,
  NodeSpec,
  ObjectiveId,
  OperationId,
  PolicyBundle,
  PrincipalId,
  Result,
  RollupPolicyConfig,
  RunAnchor,
  RunId,
  SlotId,
  SlotSpec,
  SpecDocument,
  SpecId,
  SpecVersion,
  VerdictOutcome,
} from './contracts-primitives.js';
import type {
  ArtifactRef,
  CustomPolicyPlugin,
  DeliveryFact,
  Fact,
  ObservationFact,
  ObservationType,
  OutboxEntry,
  PolicyEvalInput,
  ProjectedView,
  RunRollupDetail,
  SlotDeliveryEntry,
  TransitionDecision,
  VerdictTarget,
} from './contracts-ledger.js';

export interface SpecCompiler {
  validatePolicyConsistency(
    bundle: PolicyBundle,
    maxDisclosableAssetKeys: readonly string[]
  ): Result<void>;
  compileAndValidate(
    raw: SpecDocument,
    deps: {
      readonly parentSpec?: CompiledSpec;
      readonly items: ReadonlyMap<string, ContentItem>;
      readonly artifactDrivers: ReadonlyMap<string, ArtifactDriver>;
      readonly evaluatorDrivers: ReadonlyMap<string, EvaluatorDriver>;
      readonly policyPlugins: ReadonlyMap<string, CustomPolicyPlugin>;
    }
  ): Result<CompiledSpec>;
}

/** Always executes the latest security-hardened version; never frozen per Run. */
export interface ProjectionPolicy {
  project(
    input: PolicyEvalInput,
    transition: TransitionDecision,
    rollup: RunRollupDetail,
    grant: KernelGrant,
    restrictedAssetsByItem: ReadonlyMap<string, Readonly<Record<string, unknown>>>
  ): ProjectedView;
}

// ============================================================================
// 3.6 Primitive 5: Driver SPI & Guard (19 Atomic Capabilities)
// ============================================================================

export interface ArtifactDriver {
  readonly driverId: string;
  readonly version: string;
  validateBinding?(slot: SlotSpec, item?: ContentItem): Result<void>;
  freezeAndVerify(input: {
    readonly actor: ActorContext;
    readonly rawContent: unknown;
    readonly claimedSource?: {
      readonly resourceId: string;
      readonly version: string;
      readonly locator: unknown;
    };
  }): Promise<Result<ArtifactRef>>;
  renderReadOnly(ref: ArtifactRef): Promise<Result<{
    readonly mimeType: string;
    readonly representation: unknown;
    readonly generatedFromRevision: number;
  }>>;
}

export interface EvalJobPayload {
  readonly schemaVersion: number;
  readonly jobId: string;
  readonly executionId: string;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly attemptId: AttemptId;
  readonly triggerDeliveryId: DeliveryId;
  readonly deliveryWatermarkRunSeq: number;
  readonly deliveryChainBySlot: Readonly<Record<SlotId, readonly DeliveryFact[]>>;
  readonly restrictedAssetsBySlot: Readonly<Record<SlotId, Readonly<Record<string, unknown>>>>;
  readonly restrictedAssetsByMaterial: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly ruleVersion: string;
}

export interface CandidateVerdictDraft {
  readonly slotId?: SlotId;
  readonly unitId: string;
  readonly objectiveId?: ObjectiveId;
  readonly outcome: VerdictOutcome;
  readonly score?: number;
  readonly grade?: string;
  readonly diagnosticTags?: readonly string[];
  readonly rationale?: string;
}

export interface EvaluatorDriver {
  readonly driverId: string;
  readonly version: string;
  readonly producesLane: string;
  validateBinding?(
    target: SlotSpec | NodeSpec,
    itemsBySlot: Readonly<Record<SlotId, ContentItem>>,
    materialItems?: readonly ContentItem[]
  ): Result<void>;
  evaluate(job: EvalJobPayload): Promise<Result<readonly CandidateVerdictDraft[]>>;
}

export const KERNEL_CAPABILITIES = [
  // Write & orchestration (10)
  'content:write',
  'spec:publish',
  'spec:author_ad_hoc',
  'run:start',
  'delivery:write',
  'observation:write',
  'verdict:assert',
  'verdict:revoke',
  'run:extend_deadline',
  'run:toggle_review',
  // Read (9)
  'read:run_status',
  'read:deliveries',
  'read:observations',
  'read:verdicts_gated',
  'read:verdicts_raw',
  'read:restricted_assets',
  'read:learner_history',
  'read:cohort_summary',
  'read:outbox',
] as const;

export type KernelCapability = (typeof KERNEL_CAPABILITIES)[number];

export type CohortPrivacyTier = 'tier_standard' | 'tier_strict' | 'tier_high';

export interface CohortPrivacyFloor {
  readonly minTier: CohortPrivacyTier;
  readonly requireAfterFixedDeadline: boolean;
  readonly maxDeadlineHoldbackHours?: number;
}

export interface KernelGrant {
  readonly capabilities: ReadonlySet<KernelCapability>;
  readonly readableNamespaces?: readonly NamespaceId[];
  readonly assertableVerdictLanes?: readonly string[];
  readonly revocableVerdictLanes?: readonly string[];
  readonly allowedObservationTypes?: readonly ObservationType[];
  readonly allowAssetDisclosure?: boolean;
  readonly cohortPrivacyFloor?: CohortPrivacyFloor;
}

export interface HostAuthResolver {
  resolveGrant(input: {
    readonly actor: ActorContext;
    readonly resource: {
      readonly namespaceId: NamespaceId;
      readonly runId?: RunId;
      readonly learnerId?: PrincipalId;
      readonly specId?: SpecId;
      readonly cohortId?: CohortId;
      readonly itemId?: ItemId;
      readonly itemOwnerId?: PrincipalId;
      readonly itemVisibility?: ContentVisibility;
      readonly referencedItemIds?: readonly ItemId[];
    };
  }): Promise<KernelGrant>;
}

export interface Guard {
  authorize(input: {
    readonly actor: ActorContext;
    readonly required: readonly KernelCapability[];
    readonly verdictLaneCheck?: { readonly action: 'assert' | 'revoke'; readonly lane: string };
    readonly observationTypeCheck?: ObservationType;
    readonly requireAssetDisclosure?: boolean;
    readonly resource: {
      readonly namespaceId: NamespaceId;
      readonly run?: RunAnchor;
      readonly spec?: CompiledSpec;
      readonly cohortId?: CohortId;
      readonly item?: ContentItem;
      readonly referencedItemIds?: readonly ItemId[];
    };
  }): Promise<Result<KernelGrant>>;
}

// ============================================================================
// 4.1 Public Data-Plane KernelEngine & Compliance Control-Plane Admin
// ============================================================================

export type StartRunSpecInput =
  | { readonly kind: 'registered'; readonly specId: SpecId; readonly specVersion: SpecVersion }
  | { readonly kind: 'ad_hoc'; readonly document: SpecDocument };

export type AttemptIntent =
  | { readonly mode: 'continue'; readonly attemptId: AttemptId }
  | { readonly mode: 'start_new'; readonly expectedAttemptCount: number };

export type KernelCommand =
  | {
      readonly kind: 'submit_delivery';
      readonly operationId: OperationId;
      readonly runId: RunId;
      readonly nodeId: NodeId;
      readonly attemptIntent: AttemptIntent;
      readonly entries: readonly SlotDeliveryEntry[];
      readonly clientElapsedMs?: number;
    }
  | {
      readonly kind: 'record_observation';
      readonly operationId: OperationId;
      readonly runId: RunId;
      readonly nodeId?: NodeId;
      readonly attemptId?: AttemptId;
      readonly observationType: Exclude<
        ObservationType,
        'review_toggle' | 'deadline_extended' | 'deadline_expired'
      >;
      readonly meta: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: 'record_verdict';
      readonly action: 'assert';
      readonly operationId: OperationId;
      readonly runId: RunId;
      readonly target: VerdictTarget;
      readonly lane: string;
      readonly expectedRevision: number | 'append_only';
      readonly outcome: VerdictOutcome;
      readonly score?: number;
      readonly grade?: string;
      readonly diagnosticTags?: readonly string[];
      readonly rationale?: string;
    }
  | {
      readonly kind: 'record_verdict';
      readonly action: 'revoke';
      readonly operationId: OperationId;
      readonly runId: RunId;
      readonly revokedFactId: FactId;
      readonly expectedRevision: number;
      readonly rationale?: string;
    }
  | {
      readonly kind: 'update_runtime_override';
      readonly operationId: OperationId;
      readonly runId: RunId;
      readonly expectedPolicyRevision: number;
      readonly expectedDeadlineRevision?: number;
      readonly patch: {
        readonly reviewReleased?: boolean;
        readonly deadlineExtendedTo?: string;
      };
    };

export interface TelemetryEventInput {
  readonly runId: RunId;
  readonly nodeId?: NodeId;
  readonly eventType: string;
  readonly clientAt: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface CohortSummary {
  readonly cohortId: CohortId;
  readonly specId: SpecId;
  readonly aggregationScope: 'exact_spec_version' | 'spec_major';
  readonly specVersionOrMajor: string;
  readonly appliedTier: CohortPrivacyTier;
  readonly frozenResolvedLearners: number;
  readonly effectiveReleaseAt?: string;
  readonly projectedThroughCursor: string;
  readonly nodeDistributions: Readonly<
    Record<
      NodeId,
      {
        readonly outcomeCounts: Readonly<Record<VerdictOutcome, number>>;
        readonly diagnosticTagCounts: Readonly<Record<string, number>>;
      }
    >
  >;
}

export interface KernelEngine {
  putContentItem(actor: ActorContext, item: ContentItem): Promise<Result<void>>;
  registerSpec(actor: ActorContext, document: SpecDocument): Promise<Result<CompiledSpec>>;
  startRun(input: {
    readonly actor: ActorContext;
    readonly operationId: OperationId;
    readonly spec: StartRunSpecInput;
    readonly policyOverrides?: Partial<PolicyBundle>;
    readonly cohortId?: CohortId;
    readonly hostAnchor?: HostAnchor;
  }): Promise<Result<{ readonly run: RunAnchor; readonly view: ProjectedView }>>;
  executeCommand(
    actor: ActorContext,
    command: KernelCommand
  ): Promise<Result<{ readonly fact: Fact; readonly view: ProjectedView }>>;
  recordTelemetry(
    actor: ActorContext,
    events: readonly TelemetryEventInput[]
  ): Promise<Result<{ readonly acceptedCount: number }>>;
  getView(
    actor: ActorContext,
    runId: RunId,
    options?: { readonly summaryBasis?: RollupPolicyConfig['summaryBasis'] }
  ): Promise<Result<ProjectedView>>;
  queryRunObservations(
    actor: ActorContext,
    query: {
      readonly runId: RunId;
      readonly nodeId?: NodeId;
      readonly types?: readonly ObservationType[];
      readonly cursor?: string;
      readonly limit: number;
    }
  ): Promise<Result<{ readonly observations: readonly ObservationFact[]; readonly nextCursor?: string }>>;
  queryLearnerFacts(
    actor: ActorContext,
    filter: {
      readonly learnerId: PrincipalId;
      readonly objectiveIds?: readonly ObjectiveId[];
      readonly since?: string;
      readonly cursor?: string;
      readonly limit: number;
    }
  ): Promise<Result<{ readonly facts: readonly Fact[]; readonly nextCursor?: string }>>;
  pollOutboxSince(
    actor: ActorContext,
    query: { readonly cursor?: string; readonly limit: number }
  ): Promise<Result<{ readonly entries: readonly OutboxEntry[]; readonly nextCursor: string }>>;
  subscribeOutboxWakeup(
    actor: ActorContext,
    handler: (latestCursor: string) => void
  ): Promise<Result<() => void>>;
  getCohortSummary(
    actor: ActorContext,
    query: {
      readonly cohortId: CohortId;
      readonly specId: SpecId;
      readonly aggregationScope: 'exact_spec_version' | 'spec_major';
      readonly specVersionOrMajor: string;
      readonly stricterTier?: CohortPrivacyTier;
      readonly onlyAfterDeadline?: boolean;
    }
  ): Promise<Result<CohortSummary>>;
}

export interface KernelLifecycleAdmin {
  eraseLearner(
    namespaceId: NamespaceId,
    learnerId: PrincipalId,
    reason: string
  ): Promise<Result<{ readonly cursor: string }>>;
  eraseRun(
    namespaceId: NamespaceId,
    runId: RunId,
    reason: string
  ): Promise<Result<{ readonly cursor: string }>>;
  settleRun(
    namespaceId: NamespaceId,
    runId: RunId
  ): Promise<Result<{ readonly settledAt: string }>>;
}
