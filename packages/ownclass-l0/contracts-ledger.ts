/**
 * Learning Kernel Layer-0 Fact Ledger, Policy Evaluation & Projection Contracts (v2.7)
 *
 * Layer 0 (Pure Core): Pure immutable ledger envelopes, transition decisions, and rollup views.
 */

import type {
  ActorContext,
  ActorOpaqueId,
  ArtifactId,
  AttemptAnchor,
  AttemptId,
  CohortId,
  CompiledSpec,
  DeliveryId,
  FactId,
  NamespaceId,
  NodeId,
  NodeSpec,
  ObjectiveId,
  OperationId,
  PolicyBundle,
  PrincipalId,
  PrincipalKind,
  PublicContentItem,
  Result,
  RollupPolicyConfig,
  RunAnchor,
  RunId,
  SlotId,
  SpecDocument,
  VerdictField,
  VerdictOutcome,
  VersionedDigest,
} from './contracts-primitives.js';

// 3.4 Primitive 3: Append-Only Fact Ledger (runSeq-scoped) & OutboxEntry
// ============================================================================

export interface FactEnvelope {
  readonly envelopeVersion: number;
  readonly payloadVersion: number;
  readonly factId: FactId;
  readonly runSeq: number;
  readonly runId: RunId;
  readonly operationId: OperationId;
  readonly payloadHash: VersionedDigest;
  readonly actorOpaqueId: ActorOpaqueId;
  readonly actorKind: PrincipalKind;
  readonly recordedAt: string;
}

export type SourceVerificationLevel = 'verified_by_driver' | 'client_declared' | 'unverified';

export interface ArtifactRef {
  readonly schemaVersion: number;
  readonly artifactId: ArtifactId;
  readonly revision: number;
  readonly driverId: string;
  readonly driverVersion: string;
  readonly contentHash: VersionedDigest;
  readonly mimeType: string;
  readonly sourceRef?: {
    readonly resourceId: string;
    readonly resourceVersion: string;
    readonly locator: unknown;
    readonly verificationLevel: SourceVerificationLevel;
  };
}

export type DirectDeliveryPayload =
  | { readonly kind: 'scalar'; readonly value: string | number | boolean | readonly string[] }
  | { readonly kind: 'explicit_blank' }
  | { readonly kind: 'artifact_ref'; readonly ref: ArtifactRef };

export type DeliveryPayload =
  | DirectDeliveryPayload
  | {
      readonly kind: 'reuse_delivery';
      readonly sourceRunId?: RunId;
      readonly sourceDeliveryId: DeliveryId;
      readonly sourceSlotId: SlotId;
      readonly frozenPayload?: DirectDeliveryPayload;
    };

export interface SlotDeliveryEntry {
  readonly slotId: SlotId;
  readonly payload: DeliveryPayload;
  readonly amendsDeliveryId?: DeliveryId;
}

export interface DeliveryFact extends FactEnvelope {
  readonly factId: DeliveryId;
  readonly kind: 'delivery';
  readonly nodeId: NodeId;
  readonly attemptId: AttemptId;
  readonly entries: readonly SlotDeliveryEntry[];
  readonly clientElapsedMs?: number;
  readonly isPostReveal: boolean;
}

export type StateBearingObservationType =
  | 'reveal'
  | 'hint'
  | 'scaffold_used'
  | 'timer_span'
  | 'review_toggle'
  | 'deadline_extended'
  | 'deadline_expired';

export type ObservationType = StateBearingObservationType | `custom:${string}`;

export interface ObservationFact extends FactEnvelope {
  readonly kind: 'observation';
  readonly nodeId?: NodeId;
  readonly attemptId?: AttemptId;
  readonly observationType: ObservationType;
  readonly meta: Readonly<Record<string, unknown>>;
}

export type VerdictTarget =
  | {
      readonly scope: 'slot';
      readonly deliveryId: DeliveryId;
      readonly slotId: SlotId;
      readonly unitId: string;
      readonly objectiveId?: ObjectiveId;
    }
  | {
      readonly scope: 'attempt_joint';
      readonly attemptId: AttemptId;
      readonly triggerDeliveryId: DeliveryId;
      readonly deliveryWatermarkRunSeq: number;
      readonly unitId: string;
      readonly objectiveId?: ObjectiveId;
    };

export interface VerdictFact extends FactEnvelope {
  readonly kind: 'verdict';
  readonly target: VerdictTarget;
  readonly lane: string;
  readonly isSelfAuthored: boolean;
  readonly action: 'assert' | 'revoke';
  readonly casRevision: number;
  readonly expectedRevision: number | 'append_only';
  readonly executionId?: string;
  readonly producer?: { readonly driverId: string; readonly driverVersion: string };
  readonly outcome?: VerdictOutcome;
  readonly score?: number;
  readonly grade?: string;
  readonly diagnosticTags?: readonly string[];
  readonly revokedFactId?: FactId;
  readonly rationale?: string;
}

export type Fact = DeliveryFact | ObservationFact | VerdictFact;

export type LifecycleEvent =
  | {
      readonly schemaVersion: number;
      readonly eventType: 'learner_erased';
      readonly learnerId: PrincipalId;
      readonly erasedRunIds: readonly RunId[];
      readonly affectedCohortIds: readonly CohortId[];
    }
  | {
      readonly schemaVersion: number;
      readonly eventType: 'run_erased';
      readonly runId: RunId;
      readonly learnerId: PrincipalId;
      readonly affectedCohortId?: CohortId;
    }
  | {
      readonly schemaVersion: number;
      readonly eventType: 'actor_tombstoned';
      readonly actorOpaqueId: ActorOpaqueId;
      readonly affectedRunIds: readonly RunId[];
    };

export type OutboxEntry =
  | {
      readonly schemaVersion: number;
      readonly cursor: string;
      readonly namespaceId: NamespaceId;
      readonly recordedAt: string;
      readonly kind: 'fact';
      readonly fact: Fact;
    }
  | {
      readonly schemaVersion: number;
      readonly cursor: string;
      readonly namespaceId: NamespaceId;
      readonly recordedAt: string;
      readonly kind: 'lifecycle';
      readonly event: LifecycleEvent;
    };

/** CCR-003: Cross-restore, context-scoped monotonic projection version */
export interface ServerProjectionVersion {
  readonly restoreIncarnation: number;
  readonly runSeq: number;
  readonly policyRevision: number;
  readonly deadlineRevision: number;
  readonly authContextEpoch: number;
}

/** CCR-004: Outbox v2 4-branch discriminated union (strictly separates authorityErasureSeq vs erasedThroughSeq) */
export type OutboxEnvelopeV2 =
  | {
      readonly outboxVersion: 2;
      readonly cursor: string;
      readonly namespaceId: NamespaceId;
      readonly recordedAt: string;
      readonly kind: 'fact';
      readonly runContext: {
        readonly runId: RunId;
        readonly learnerOpaqueId: ActorOpaqueId;
        readonly authorityErasureSeq: number;
        readonly specId: string;
        readonly specVersion: string;
      };
      readonly fact: Fact;
    }
  | {
      readonly outboxVersion: 2;
      readonly cursor: string;
      readonly namespaceId: NamespaceId;
      readonly recordedAt: string;
      readonly kind: 'run_erased';
      readonly runId: RunId;
      readonly learnerOpaqueId: ActorOpaqueId;
      readonly authorityErasureSeq: number;
    }
  | {
      readonly outboxVersion: 2;
      readonly cursor: string;
      readonly namespaceId: NamespaceId;
      readonly recordedAt: string;
      readonly kind: 'learner_erased';
      readonly learnerOpaqueId: ActorOpaqueId;
      readonly erasedThroughSeq: number;
      readonly affectedRunIds: readonly RunId[];
    }
  | {
      readonly outboxVersion: 2;
      readonly cursor: string;
      readonly namespaceId: NamespaceId;
      readonly recordedAt: string;
      readonly kind: 'actor_tombstoned';
      readonly actorOpaqueId: ActorOpaqueId;
    };

/** CCR-006: Read-only handle for streaming/media evaluation drivers */
export interface ArtifactReadHandle {
  readonly uri: string;
  readonly expectedContentHash: string;
  readonly expiresAt?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** CCR-006: Verdict evidence attachment extension (follows blind-grading stripping) */
export interface VerdictEvidenceExtension {
  readonly objectiveIds?: readonly ObjectiveId[];
  readonly evidenceArtifactRef?: ArtifactRef;
}

// ============================================================================
// 3.5 Primitive 4: Pure Policy Evaluation & Non-Interfering Projection
// ============================================================================

export interface FactSnapshot {
  readonly run: RunAnchor;
  readonly attemptsByNode: Readonly<Record<NodeId, readonly AttemptAnchor[]>>;
  readonly deliveriesByNode: Readonly<Record<NodeId, readonly DeliveryFact[]>>;
  readonly stateObservationsByNode: Readonly<Record<NodeId, readonly ObservationFact[]>>;
  readonly runStateObservations: readonly ObservationFact[];
  readonly verdictsByDelivery: Readonly<Record<DeliveryId, readonly VerdictFact[]>>;
  readonly jointVerdictsByAttempt: Readonly<Record<AttemptId, readonly VerdictFact[]>>;
  readonly pendingEvalDeliveryIds: ReadonlySet<DeliveryId>;
  readonly now: string;
}

export interface PolicyEvalInput {
  readonly spec: CompiledSpec;
  readonly publicItems: ReadonlyMap<string, PublicContentItem>;
  readonly snapshot: FactSnapshot;
  readonly actor: ActorContext;
}

export type AllowedCommandKind =
  | 'submit_delivery'
  | 'amend_delivery'
  | 'request_reveal'
  | 'request_hint'
  | 'activate_scaffold'
  | 'record_verdict';

export interface NodeTransitionState {
  readonly nodeId: NodeId;
  readonly active: boolean;
  readonly unlocked: boolean;
  readonly completed: boolean;
  readonly revealed: boolean;
  readonly attemptCount: number;
  readonly allowedCommands: readonly AllowedCommandKind[];
  readonly currentOpenAttemptId?: AttemptId;
  readonly canStartNewAttempt: boolean;
  readonly activeAmendTargetsBySlot?: Readonly<Record<SlotId, DeliveryId>>;
}

export interface TransitionDecision {
  readonly runCompleted: boolean;
  readonly runTerminatedEarly: boolean;
  readonly terminateReason?: string;
  readonly deadlinePassed: boolean;
  readonly effectiveDeadline?: string;
  readonly nodes: Readonly<Record<NodeId, NodeTransitionState>>;
}

export interface TransitionPolicy {
  evaluate(input: PolicyEvalInput): TransitionDecision;
}

export interface UnitEffectiveVerdict {
  readonly target: VerdictTarget;
  readonly status: 'resolved' | 'pending' | 'unscored';
  readonly outcome?: VerdictOutcome;
  readonly score?: number;
  readonly grade?: string;
  readonly diagnosticTags: readonly string[];
  readonly rationale?: string;
  readonly winningLane?: string;
  readonly winningIsSelfAuthored?: boolean;
  readonly winningFactId?: FactId;
  readonly latestCasRevision: number;
}

export interface EffectiveVerdict {
  readonly status: 'resolved' | 'pending' | 'unscored';
  readonly outcome?: VerdictOutcome;
  readonly score?: number;
  readonly grade?: string;
  readonly diagnosticTags: readonly string[];
  readonly winningLane?: string;
  readonly winningIsSelfAuthored?: boolean;
  readonly unitVerdicts: readonly UnitEffectiveVerdict[];
}

export interface AttemptRollupResult {
  readonly attemptId: AttemptId;
  readonly sequence: number;
  readonly effective: EffectiveVerdict;
  readonly slotResults: Readonly<
    Record<SlotId, EffectiveVerdict & { readonly carriedOverFromAttemptId?: AttemptId }>
  >;
}

export interface NodeRollupResult {
  readonly nodeId: NodeId;
  readonly basis: RollupPolicyConfig['attemptAggregation'];
  readonly selectedAttemptId?: AttemptId;
  readonly effective: EffectiveVerdict;
  readonly evidenceTiers: readonly string[];
  readonly attemptHistoryCount: number;
  readonly hadPostRevealOnly: boolean;
}

export interface RunProgressSummary {
  readonly totalRequiredNodes: number;
  readonly submittedNodes: number;
  readonly explicitBlankNodes: number;
  readonly unansweredNodes: number;
}

export interface RunAggregateSummary {
  readonly summaryBasis: RollupPolicyConfig['summaryBasis'];
  readonly numerator: number;
  readonly denominator: number;
  readonly breakdown: {
    readonly objectiveCorrect: number;
    readonly selfAuthoredPassed: number;
    readonly pendingEval: number;
    readonly postRevealOnly: number;
    readonly explicitBlank: number;
    readonly unanswered: number;
  };
  readonly customMetrics?: Readonly<Record<string, unknown>>;
}

export interface RunRollupDetail extends RunAggregateSummary {
  readonly progress: RunProgressSummary;
  readonly nodes: Readonly<Record<NodeId, NodeRollupResult>>;
}

export interface RollupPolicy {
  resolveEffectiveVerdict(
    verdicts: readonly VerdictFact[],
    hasPendingJob: boolean,
    config: RollupPolicyConfig
  ): EffectiveVerdict;
  evaluateAttempt(
    node: NodeSpec,
    attempt: AttemptAnchor,
    allNodeDeliveries: readonly DeliveryFact[],
    priorAttemptResult: AttemptRollupResult | undefined,
    snapshot: FactSnapshot,
    config: RollupPolicyConfig
  ): AttemptRollupResult;
  evaluateRun(
    input: PolicyEvalInput,
    customBasis?: RollupPolicyConfig['summaryBasis']
  ): RunRollupDetail;
}

export interface ProjectedNodeView {
  readonly nodeId: NodeId;
  readonly active: boolean;
  readonly unlocked: boolean;
  readonly completed: boolean;
  readonly hasPendingEval: boolean;
  readonly attemptCount: number;
  readonly currentOpenAttemptId?: AttemptId;
  readonly canStartNewAttempt: boolean;
  readonly activeAmendTargetsBySlot?: Readonly<Record<SlotId, DeliveryId>>;
  readonly allowedCommands: readonly AllowedCommandKind[];
  readonly attempts?: readonly {
    readonly attemptId: AttemptId;
    readonly sequence: number;
    readonly deliveries: readonly DeliveryFact[];
  }[];
  readonly observations?: readonly ObservationFact[];
  readonly feedback?: {
    readonly verdictFields?: Partial<Record<VerdictField, unknown>>;
    readonly assets?: Readonly<Record<string, unknown>>;
    readonly unitVerdicts?: readonly UnitEffectiveVerdict[];
  };
}

export interface ProjectedView {
  readonly runId: RunId;
  readonly runCompleted: boolean;
  readonly deadlinePassed: boolean;
  readonly effectiveDeadline?: string;
  readonly policyRevision: number;
  readonly deadlineRevision: number;
  /** CCR-003: Cross-restore, context-scoped monotonic server projection version */
  readonly projectionVersion?: ServerProjectionVersion;
  readonly progress?: RunProgressSummary;
  readonly summary?: RunAggregateSummary;
  readonly nodes?: Readonly<Record<NodeId, ProjectedNodeView>>;
}

export interface TransitionPluginPatch {
  readonly nodeOverrides?: Readonly<Record<NodeId, {
    readonly forceActivate?: boolean;
    readonly extraLockReason?: string;
    readonly removeCommands?: readonly AllowedCommandKind[];
  }>>;
  readonly terminateEarly?: { readonly reason: string };
}

export interface RollupPluginPatch {
  readonly customMetrics?: Readonly<Record<string, unknown>>;
}

export interface CustomPolicyPlugin {
  readonly pluginId: string;
  readonly version: string;
  readonly subscribedCustomObservations?: readonly `custom:${string}`[];
  validateParams?(params: Readonly<Record<string, unknown>> | undefined, spec: SpecDocument): Result<void>;
  evaluateTransition?(input: PolicyEvalInput, baseDecision: TransitionDecision): TransitionPluginPatch;
  evaluateRollup?(input: PolicyEvalInput, baseRollup: RunRollupDetail): RollupPluginPatch;
}
