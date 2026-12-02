/**
 * Learning Kernel Reference Contracts (v2.7 · Phase 0 Locked Baseline)
 *
 * Layer 0 (Pure Core): Zero runtime dependencies, zero I/O, zero global outboxSeq.
 * Any modification to this file requires an approved Contract Change Request (CCR)
 * and regeneration of LOCKED_MANIFEST.sha256.
 */

// ============================================================================
// 0. Clock Abstraction (Injected across Layer 1; passed as FactSnapshot.now to Layer 0)
// ============================================================================

export interface Clock {
  nowIso(): string;
  monotonicMs(): number;
}

// ============================================================================
// 3.0 Semantic Branded Identifiers, Actor Context & Unified Errors
// ============================================================================

/** All externally supplied IDs must conform to this charset in SpecCompiler / Guard. */
export const KERNEL_ID_PATTERN = /^[a-zA-Z0-9._:-]+$/;

export type NamespaceId = string & { readonly __brand: 'NamespaceId' };
export type SpecId = string & { readonly __brand: 'SpecId' };
export type SpecVersion = string & { readonly __brand: 'SpecVersion' };
export type ItemId = string & { readonly __brand: 'ItemId' };
export type ItemVersion = string & { readonly __brand: 'ItemVersion' };
export type RunId = string & { readonly __brand: 'RunId' };
export type NodeId = string & { readonly __brand: 'NodeId' };
export type SlotId = string & { readonly __brand: 'SlotId' };
export type AttemptId = string & { readonly __brand: 'AttemptId' };
export type FactId = string & { readonly __brand: 'FactId' };
export type DeliveryId = FactId & { readonly __factKind: 'delivery' };
export type ArtifactId = string & { readonly __brand: 'ArtifactId' };
export type OperationId = string & { readonly __brand: 'OperationId' };
export type PrincipalId = string & { readonly __brand: 'PrincipalId' };
export type ActorOpaqueId = string & { readonly __brand: 'ActorOpaqueId' };
export type ObjectiveId = string & { readonly __brand: 'ObjectiveId' };
export type CohortId = string & { readonly __brand: 'CohortId' };

/** Digest with algorithm + canonicalization version prefix, e.g. 'sha256:jcs-v1:<64-hex>' */
export type VersionedDigest = `${string}:${string}:${string}`;

export type PrincipalKind = 'human' | 'ai_agent' | 'system';

export interface ActorContext {
  readonly namespaceId: NamespaceId;
  readonly principalId: PrincipalId;
  readonly principalKind: PrincipalKind;
  readonly learnerId?: PrincipalId;
  readonly auditPurpose: string;
  readonly hostMeta?: Readonly<Record<string, unknown>>;
}

export type KernelErrorCode =
  | 'VALIDATION_FAILED'
  | 'UNAUTHORIZED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'CONCURRENCY_CONFLICT'
  | 'STATE_NOT_ALLOWED'
  | 'CAPABILITY_UNAVAILABLE'
  | 'PRIVACY_THRESHOLD_UNMET';

export interface KernelError {
  readonly code: KernelErrorCode;
  readonly message: string;
  readonly targetPath?: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: KernelError };

// ============================================================================
// 3.1 Decoupled Content Asset Model (ContentItem & PublicContentItem)
// ============================================================================

export type ContentVisibility = 'owner_only' | 'host_managed' | 'public';

export interface GroundingSnapshot {
  readonly authoringSource: 'human' | 'ai_generated' | 'imported';
  readonly sourceDocRef?: {
    readonly resourceId: string;
    readonly versionOrHash: string;
    readonly locator?: unknown;
  };
  readonly frozenExcerpt?: string;
}

/** Restricted-asset-free public content view visible to TransitionPolicy / RollupPolicy / CustomPolicyPlugin. */
export interface PublicContentItem {
  readonly schemaVersion: number;
  readonly namespaceId: NamespaceId;
  readonly itemId: ItemId;
  readonly version: ItemVersion;
  readonly kind: string;
  readonly visibility: ContentVisibility;
  readonly ownerPrincipalId: PrincipalId;
  readonly publicPayload: unknown;
  readonly restrictedAssetKeys?: readonly string[];
  readonly grounding?: GroundingSnapshot;
  readonly createdAt: string;
}

export interface ContentItem extends PublicContentItem {
  readonly restrictedAssets?: Readonly<Record<string, unknown>>;
}

export interface ContentStore {
  getItem(
    namespaceId: NamespaceId,
    itemId: ItemId,
    version: ItemVersion
  ): Promise<Result<ContentItem>>;
  putImmutableItem(item: ContentItem): Promise<Result<void>>;
}

// ============================================================================
// 3.2 Primitive 1: Immutable Spec, Declarative Policies & Restricted Policy Plugin
// ============================================================================

export interface RetryPolicyConfig {
  readonly maxAttempts: number | 'unlimited';
  readonly lockOn: readonly ('correct' | 'revealed' | 'any_submit')[];
  readonly allowAmendOnIncomplete: boolean;
  readonly maxAmendmentsPerAttempt: number;
  readonly allowPostRevealPractice: boolean;
}

export interface RevealPolicyConfig {
  readonly allowWhen: 'never' | 'after_wrong' | 'after_any_submit' | 'anytime';
  readonly allowHintBeforeSubmit: boolean;
  readonly allowedScaffolds: readonly string[];
}

export type VerdictField = 'outcome' | 'score' | 'grade' | 'diagnostic_tags' | 'rationale';

export interface FeedbackProjectionRule {
  readonly verdictFields: readonly VerdictField[];
  readonly assetKeys: readonly string[];
}

export interface FeedbackPolicyConfig {
  readonly mode: 'progressive' | 'immediate_full' | 'run_summary_only' | 'manual_release';
  readonly onWrongOrIncomplete: FeedbackProjectionRule;
  readonly onCorrectOrRevealed: FeedbackProjectionRule;
  readonly progressiveHintAssetKeys?: readonly string[];
  readonly allowPerNodeBreakdown: boolean;
}

export interface RollupPolicyConfig {
  readonly lanePrecedence: readonly string[];
  readonly objectiveLanes: readonly string[];
  readonly excludeSelfAuthoredFromObjective: boolean;
  readonly fallbackToSelfAuthoredOnRevoke: boolean;
  readonly unitAggregation: 'all_correct' | 'mean_score' | 'worst_outcome';
  readonly attemptAggregation: 'first_attempt' | 'latest_attempt' | 'best_attempt' | 'first_pre_reveal';
  readonly summaryBasis: 'objective_only' | 'objective_and_self_combined' | 'split_display';
  readonly allowQuerySummaryBasisSwitch?: boolean;
  /** CCR-001: 'evaluated_only' (默认，跳过无评估器且未评节点) | 'all_required_nodes' (所有必填活跃节点恒计分母) */
  readonly denominatorPolicy?: 'evaluated_only' | 'all_required_nodes';
}

export interface TimingPolicyConfig {
  readonly mode: 'none' | 'hard_deadline' | 'soft_target';
  readonly limitSeconds?: number;
  readonly fixedDeadlineAt?: string;
  readonly sharedClockScope?: 'node' | 'run';
  readonly blockAmendAfterDeadline?: boolean;
  /** CCR-001: 可选宽限期（秒，默认 0）。hard_deadline 下硬锁时刻顺延至 effectiveDeadline + gracePeriodSeconds */
  readonly gracePeriodSeconds?: number;
}

export interface PolicyBundle {
  readonly presetId?: string;
  readonly retry: RetryPolicyConfig;
  readonly reveal: RevealPolicyConfig;
  readonly feedback: FeedbackPolicyConfig;
  readonly rollup: RollupPolicyConfig;
  readonly timing: TimingPolicyConfig;
  readonly customPlugin?: {
    readonly pluginId: string;
    readonly version: string;
    readonly params?: Readonly<Record<string, unknown>>;
  };
}

export interface SlotSpec {
  readonly slotId: SlotId;
  readonly itemRef?: { readonly itemId: ItemId; readonly version: ItemVersion };
  readonly acceptKinds: readonly ('scalar' | 'explicit_blank' | 'artifact_ref' | 'reuse_delivery')[];
  readonly artifactDriverId?: string;
  readonly requireVerifiedSource?: boolean;
  readonly evaluatorDriverId?: string;
  readonly evidenceTier: string;
  readonly objectiveIds: readonly ObjectiveId[];
  readonly weight?: number;
  readonly referenceSlot?: {
    readonly fromNodeId: NodeId;
    readonly fromSlotId: SlotId;
  };
}

export type ActivationCondition =
  | { readonly kind: 'always' }
  | { readonly kind: 'on_upstream_outcome'; readonly nodeId: NodeId; readonly outcomes: readonly VerdictOutcome[] }
  | {
      readonly kind: 'on_diagnostic_tag';
      readonly nodeId: NodeId;
      readonly tags: readonly string[];
      readonly matchMode?: 'any' | 'all';
      readonly source?: 'latest_resolved_attempt' | 'rollup_effective';
    }
  | { readonly kind: 'on_scaffold_used'; readonly nodeId: NodeId; readonly scaffoldId: string };

export type NodeActivationMode = 'sticky_on_delivery' | 'dynamic';
export type NodeCompletionRole = 'required' | 'conditional_required' | 'optional_scaffold';

export interface NodeSpec {
  readonly nodeId: NodeId;
  readonly materialRefs: readonly { readonly itemId: ItemId; readonly version: ItemVersion }[];
  readonly slots: readonly SlotSpec[];
  readonly submissionMode: 'atomic_all_slots' | 'per_slot_incremental';
  readonly nodeEvaluatorDriverId?: string;
  readonly nodeEvalTrigger?: 'on_all_slots_present' | 'on_every_delivery';
  readonly slotAggregation?: 'all_correct_required' | 'weighted_average' | 'pass_threshold';
  readonly slotPassThreshold?: number;
  readonly retrySlotCarryOver?: 'none' | 'carry_correct_slots';
  readonly dependsOn: readonly NodeId[];
  readonly completionRole: NodeCompletionRole;
  readonly activationCondition?: ActivationCondition;
  readonly activationMode?: NodeActivationMode;
  readonly policyOverrides?: Partial<PolicyBundle>;
}

export interface SpecDocument {
  readonly schemaVersion: number;
  readonly namespaceId: NamespaceId;
  readonly specId: SpecId;
  readonly version: SpecVersion;
  readonly parentSpecRef?: { readonly specId: SpecId; readonly version: SpecVersion };
  readonly ephemeral: boolean;
  readonly driverVersionPolicy?: 'exact' | 'compatible_minor';
  readonly nodes: readonly NodeSpec[];
  readonly defaultPolicies: PolicyBundle;
  readonly lockedPolicyKeys: readonly (keyof PolicyBundle)[];
  readonly startRunOverridableKeys?: readonly (keyof PolicyBundle)[];
  readonly maxDisclosableAssetKeys?: readonly string[];
}

export interface CompiledSpec extends SpecDocument {
  readonly compiledAt: string;
  readonly integrityDigest: VersionedDigest;
  readonly resolvedMaxDisclosableAssetKeys: readonly string[];
  readonly resolvedDriverVersions: Readonly<Record<string, string>>;
  readonly topologicalOrder: readonly NodeId[];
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

// ============================================================================
// 3.3 Primitive 2: RunAnchor & AttemptAnchor
// ============================================================================

export interface HostAnchor {
  readonly containerType: string;
  readonly containerId: string;
  readonly locator?: unknown;
}

export interface RunAnchor {
  readonly schemaVersion: number;
  readonly namespaceId: NamespaceId;
  readonly runId: RunId;
  readonly specId: SpecId;
  readonly specVersion: SpecVersion;
  readonly specIntegrityDigest: VersionedDigest;
  readonly learnerId: PrincipalId;
  readonly learnerOpaqueId: ActorOpaqueId;
  readonly cohortId?: CohortId;
  readonly hostAnchor?: HostAnchor;
  readonly frozenPolicies: PolicyBundle;
  readonly rollupRuleVersion: number;
  readonly policyRevision: number;
  readonly deadlineRevision: number;
  readonly runtimeOverrides: {
    readonly deadlineExtendedTo?: string;
    readonly reviewReleased: boolean;
  };
  readonly settledAt?: string;
  readonly createdAt: string;
}

export interface AttemptAnchor {
  readonly attemptId: AttemptId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly sequence: number;
  readonly createdAt: string;
}

// ============================================================================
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

export type VerdictOutcome =
  | 'correct'
  | 'incorrect'
  | 'partial'
  | 'incomplete'
  | 'uncertain'
  | 'unscorable';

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
