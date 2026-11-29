import { z } from 'zod';
import { KERNEL_ID_PATTERN, type CohortId, type HostAnchor, type OperationId, type PolicyBundle, type StartRunSpecInput } from '@learning-kernel/core';

const id = z.string().min(1).max(128).regex(KERNEL_ID_PATTERN);
const version = z.string().min(1).max(64);
const count = z.number().int().nonnegative();
const strings = z.array(z.string());
const feedbackRule = z.strictObject({
  verdictFields: z.array(z.enum(['outcome', 'score', 'grade', 'diagnostic_tags', 'rationale'])), assetKeys: strings,
});
const policies = z.strictObject({
  presetId: z.string().optional(),
  retry: z.strictObject({
    maxAttempts: z.union([count, z.literal('unlimited')]), lockOn: z.array(z.enum(['correct', 'revealed', 'any_submit'])),
    allowAmendOnIncomplete: z.boolean(), maxAmendmentsPerAttempt: count, allowPostRevealPractice: z.boolean(),
  }),
  reveal: z.strictObject({ allowWhen: z.enum(['never', 'after_wrong', 'after_any_submit', 'anytime']), allowHintBeforeSubmit: z.boolean(), allowedScaffolds: strings }),
  feedback: z.strictObject({
    mode: z.enum(['progressive', 'immediate_full', 'run_summary_only', 'manual_release']),
    onWrongOrIncomplete: feedbackRule, onCorrectOrRevealed: feedbackRule,
    progressiveHintAssetKeys: strings.optional(), allowPerNodeBreakdown: z.boolean(),
  }),
  rollup: z.strictObject({
    lanePrecedence: strings, objectiveLanes: strings, excludeSelfAuthoredFromObjective: z.boolean(), fallbackToSelfAuthoredOnRevoke: z.boolean(),
    unitAggregation: z.enum(['all_correct', 'mean_score', 'worst_outcome']),
    attemptAggregation: z.enum(['first_attempt', 'latest_attempt', 'best_attempt', 'first_pre_reveal']),
    summaryBasis: z.enum(['objective_only', 'objective_and_self_combined', 'split_display']),
    allowQuerySummaryBasisSwitch: z.boolean().optional(), denominatorPolicy: z.enum(['evaluated_only', 'all_required_nodes']).optional(),
  }),
  timing: z.strictObject({
    mode: z.enum(['none', 'hard_deadline', 'soft_target']), limitSeconds: z.number().finite().nonnegative().optional(),
    fixedDeadlineAt: z.iso.datetime().optional(), sharedClockScope: z.enum(['node', 'run']).optional(),
    blockAmendAfterDeadline: z.boolean().optional(), gracePeriodSeconds: z.number().finite().nonnegative().optional(),
  }),
  customPlugin: z.strictObject({ pluginId: z.string().min(1), version, params: z.record(z.string(), z.unknown()).optional() }).optional(),
}).partial();
const registeredStart = z.object({
  operationId: id,
  spec: z.strictObject({ kind: z.literal('registered'), specId: id, specVersion: version }),
  policyOverrides: policies.optional(), cohortId: id.optional(),
  hostAnchor: z.strictObject({ containerType: z.string().min(1).max(128), containerId: id, locator: z.unknown().optional() }).optional(),
});

interface RegisteredKernelStart {
  readonly operationId: OperationId;
  readonly spec: Extract<StartRunSpecInput, { readonly kind: 'registered' }>;
  readonly policyOverrides?: Partial<PolicyBundle>;
  readonly cohortId?: CohortId;
  readonly hostAnchor?: HostAnchor;
}

export function isRegisteredKernelStart(value: unknown): value is RegisteredKernelStart {
  return registeredStart.safeParse(value).success;
}
