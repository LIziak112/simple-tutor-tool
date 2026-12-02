/**
 * Compile-time contract & isolation assertions (checked via `tsc --noEmit`).
 */
import type {
  Clock,
  CustomPolicyPlugin,
  FactEnvelope,
  KernelCapability,
  KernelCommand,
  PolicyEvalInput,
  PublicContentItem,
  RunAnchor,
} from '../src/contracts.js';
import { KERNEL_CAPABILITIES } from '../src/contracts.js';

type AssertTrue<T extends true> = T;
type IsExact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
  ? true
  : false;

// 1. PublicContentItem must NEVER expose restrictedAssets
type _NoRestrictedOnPublic = AssertTrue<
  'restrictedAssets' extends keyof PublicContentItem ? false : true
>;

// 2. CustomPolicyPlugin receives only PublicContentItem in PolicyEvalInput
const _pluginGuard: CustomPolicyPlugin = {
  pluginId: 'test-plugin',
  version: '1.0.0',
  evaluateTransition(input: PolicyEvalInput) {
    for (const item of input.publicItems.values()) {
      // @ts-expect-error restrictedAssets must not exist on PublicContentItem
      void item.restrictedAssets;
    }
    return {};
  },
};
void _pluginGuard;

// 3. FactEnvelope uses runSeq + envelopeVersion + payloadVersion, never outboxSeq
type _HasRunSeq = AssertTrue<'runSeq' extends keyof FactEnvelope ? true : false>;
type _NoOutboxSeq = AssertTrue<'outboxSeq' extends keyof FactEnvelope ? false : true>;
type _HasEnvelopeVer = AssertTrue<'envelopeVersion' extends keyof FactEnvelope ? true : false>;
type _HasPayloadVer = AssertTrue<'payloadVersion' extends keyof FactEnvelope ? true : false>;

// 4. RunAnchor freezes rollupRuleVersion and separates deadlineRevision from policyRevision
type _HasRollupVer = AssertTrue<'rollupRuleVersion' extends keyof RunAnchor ? true : false>;
type _HasDeadlineRev = AssertTrue<'deadlineRevision' extends keyof RunAnchor ? true : false>;

// 5. Exactly 19 atomic capabilities; removed custom_override must be rejected
type _CapCount = AssertTrue<IsExact<(typeof KERNEL_CAPABILITIES)['length'], 19>>;
// @ts-expect-error run:mutate_custom_override was removed in v2.7 YAGNI trim
const _removedCap: KernelCapability = 'run:mutate_custom_override';
void _removedCap;

// 6. Revoke command must NOT accept target or lane (single-source revokedFactId)
type RevokeCmd = Extract<KernelCommand, { readonly kind: 'record_verdict'; readonly action: 'revoke' }>;
type _RevokeNoTarget = AssertTrue<'target' extends keyof RevokeCmd ? false : true>;
type _RevokeNoLane = AssertTrue<'lane' extends keyof RevokeCmd ? false : true>;

// 7. Clock interface exposes deterministic ISO and monotonic accessors
declare const _clock: Clock;
const _iso: string = _clock.nowIso();
const _ms: number = _clock.monotonicMs();
void _iso;
void _ms;
