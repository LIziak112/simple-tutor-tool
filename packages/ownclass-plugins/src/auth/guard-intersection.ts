import { z } from 'zod';
import type {
  CohortPrivacyFloor,
  CohortPrivacyTier,
  KernelCapability,
  KernelGrant,
} from '@learning-kernel/core';

export const BridgeSessionModeSchema = z.enum(['PRACTICE', 'EXAM', 'BLIND_GRADING']);
export type BridgeSessionMode = z.infer<typeof BridgeSessionModeSchema>;

export interface TrustedAgentDelegation {
  readonly actingViaAgentId: string;
  readonly pinnedSkillRef: `${string}@${string}`;
  readonly sessionMode: BridgeSessionMode;
  readonly skillGrantCeiling: KernelGrant;
}

const FORBIDDEN_IN_RESTRICTED_MODE: ReadonlySet<KernelCapability> = new Set<KernelCapability>([
  'read:restricted_assets',
  'read:verdicts_raw',
]);

const PRIVACY_TIER_RANK: Readonly<Record<CohortPrivacyTier, number>> = {
  tier_standard: 1,
  tier_strict: 2,
  tier_high: 3,
};

/** Guard semantic A (omitted === empty []): readableNamespaces / assertableVerdictLanes / revocableVerdictLanes */
function intersectDefaultEmpty<T>(a: readonly T[] | undefined, b: readonly T[] | undefined): readonly T[] {
  if (!a || a.length === 0 || !b || b.length === 0) return [];
  const setB = new Set(b);
  return a.filter((x) => setB.has(x));
}

/** Guard semantic B (omitted === unrestricted, [] === forbid all): allowedObservationTypes */
function intersectDefaultUnrestricted<T>(
  a: readonly T[] | undefined,
  b: readonly T[] | undefined
): readonly T[] | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const setB = new Set(b);
  return a.filter((x) => setB.has(x));
}

/** Privacy floor only tightens: larger maxDeadlineHoldbackHours releases later (Math.max). */
function stricterPrivacyFloor(
  a: CohortPrivacyFloor | undefined,
  b: CohortPrivacyFloor | undefined
): CohortPrivacyFloor | undefined {
  if (!a) return b;
  if (!b) return a;
  const minTier = PRIVACY_TIER_RANK[a.minTier] >= PRIVACY_TIER_RANK[b.minTier] ? a.minTier : b.minTier;
  const requireAfterFixedDeadline = a.requireAfterFixedDeadline || b.requireAfterFixedDeadline;
  const holdback =
    a.maxDeadlineHoldbackHours !== undefined && b.maxDeadlineHoldbackHours !== undefined
      ? Math.max(a.maxDeadlineHoldbackHours, b.maxDeadlineHoldbackHours)
      : undefined;
  return {
    minTier,
    requireAfterFixedDeadline,
    ...(holdback !== undefined ? { maxDeadlineHoldbackHours: holdback } : {}),
  };
}

/**
 * CCR-005: Full-dimension tightening intersection at Plane 1 Guard -> HostAuthResolver.
 * Guarantees allowed(final) ⊆ allowed(user) ∩ allowed(skill) ∩ allowed(mode).
 */
export function intersectFullKernelGrants(input: {
  readonly userGrant: KernelGrant;
  readonly skillGrantCeiling: KernelGrant;
  readonly sessionMode: BridgeSessionMode;
}): KernelGrant {
  const effectiveCaps = new Set<KernelCapability>();
  for (const cap of input.userGrant.capabilities) {
    if (!input.skillGrantCeiling.capabilities.has(cap)) continue;
    if (input.sessionMode !== 'PRACTICE' && FORBIDDEN_IN_RESTRICTED_MODE.has(cap)) continue;
    effectiveCaps.add(cap);
  }

  const allowedObs = intersectDefaultUnrestricted(
    input.userGrant.allowedObservationTypes,
    input.skillGrantCeiling.allowedObservationTypes
  );
  const privacyFloor = stricterPrivacyFloor(
    input.userGrant.cohortPrivacyFloor,
    input.skillGrantCeiling.cohortPrivacyFloor
  );

  return {
    capabilities: effectiveCaps,
    readableNamespaces: intersectDefaultEmpty(
      input.userGrant.readableNamespaces,
      input.skillGrantCeiling.readableNamespaces
    ),
    assertableVerdictLanes: intersectDefaultEmpty(
      input.userGrant.assertableVerdictLanes,
      input.skillGrantCeiling.assertableVerdictLanes
    ),
    revocableVerdictLanes: intersectDefaultEmpty(
      input.userGrant.revocableVerdictLanes,
      input.skillGrantCeiling.revocableVerdictLanes
    ),
    ...(allowedObs !== undefined ? { allowedObservationTypes: allowedObs } : {}),
    allowAssetDisclosure:
      input.sessionMode === 'PRACTICE' &&
      input.userGrant.allowAssetDisclosure === true &&
      input.skillGrantCeiling.allowAssetDisclosure === true,
    ...(privacyFloor !== undefined ? { cohortPrivacyFloor: privacyFloor } : {}),
  };
}
