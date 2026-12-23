/**
 * Learning Kernel Layer-0 Primitive Identifiers, Content Assets, Specs & Run Anchors (v2.7)
 *
 * Layer 0 (Pure Core): Zero runtime dependencies, zero I/O, zero global outboxSeq.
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

export type VerdictOutcome =
  | 'correct'
  | 'incorrect'
  | 'partial'
  | 'incomplete'
  | 'uncertain'
  | 'unscorable';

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
