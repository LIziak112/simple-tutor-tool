/**
 * OwnClass Declarative SpecPreset Registry
 */
import type { PolicyBundle, Result } from '@learning-kernel/core';

export interface SpecPresetOptions {
  readonly dueAt?: string;
  readonly gracePeriodSeconds?: number;
  readonly denominatorPolicy?: 'evaluated_only' | 'all_required_nodes';
  readonly progressiveHintAssetKeys?: readonly string[];
}

export interface SpecPreset {
  readonly presetId: string;
  readonly description: string;
  readonly lockedPolicyKeys: readonly (keyof PolicyBundle)[];
  readonly startRunOverridableKeys: readonly (keyof PolicyBundle)[];
  readonly maxDisclosableAssetKeys: readonly string[];
  buildPolicies(options?: SpecPresetOptions): PolicyBundle;
}

export const BUILTIN_PRESETS: readonly SpecPreset[] = [
  {
    presetId: 'instant_practice',
    description: '即时练习：答完即判即看解析，允许重试直至做对，支持学生自评。',
    lockedPolicyKeys: [],
    startRunOverridableKeys: ['retry', 'timing'],
    maxDisclosableAssetKeys: ['hint_1', 'hint_2', 'hint_3', 'answer', 'solution'],
    buildPolicies(opts) {
      return {
        retry: { maxAttempts: 5, lockOn: ['correct'], allowAmendOnIncomplete: true, maxAmendmentsPerAttempt: 3, allowPostRevealPractice: true },
        reveal: { allowWhen: 'after_any_submit', allowHintBeforeSubmit: true, allowedScaffolds: ['hint'] },
        feedback: {
          mode: 'progressive',
          onWrongOrIncomplete: { verdictFields: ['outcome', 'diagnostic_tags'], assetKeys: [] },
          onCorrectOrRevealed: { verdictFields: ['outcome', 'score'], assetKeys: ['answer', 'solution'] },
          ...(opts?.progressiveHintAssetKeys ? { progressiveHintAssetKeys: opts.progressiveHintAssetKeys } : {}),
          allowPerNodeBreakdown: true,
        },
        rollup: {
          lanePrecedence: ['manual', 'ta', 'auto', 'self'],
          objectiveLanes: ['manual', 'ta', 'auto'],
          excludeSelfAuthoredFromObjective: true,
          fallbackToSelfAuthoredOnRevoke: false,
          unitAggregation: 'all_correct',
          attemptAggregation: 'latest_attempt',
          summaryBasis: 'objective_only',
          denominatorPolicy: opts?.denominatorPolicy ?? 'evaluated_only',
        },
        timing: { mode: 'none' },
      };
    },
  },
  {
    presetId: 'timed_exam',
    description: '限时盲审测验：单次提交、交卷/放榜前严格零泄露、支持可配宽限期与全题分母口径。',
    lockedPolicyKeys: ['retry', 'reveal', 'feedback', 'rollup'],
    startRunOverridableKeys: ['timing'],
    maxDisclosableAssetKeys: ['answer', 'solution'],
    buildPolicies(opts) {
      return {
        retry: { maxAttempts: 1, lockOn: ['any_submit'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
        reveal: { allowWhen: 'never', allowHintBeforeSubmit: false, allowedScaffolds: [] },
        feedback: {
          mode: 'manual_release',
          onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
          onCorrectOrRevealed: { verdictFields: ['outcome', 'score'], assetKeys: ['answer', 'solution'] },
          allowPerNodeBreakdown: false,
        },
        rollup: {
          lanePrecedence: ['manual', 'ta', 'auto', 'self'],
          objectiveLanes: ['manual', 'ta', 'auto'],
          excludeSelfAuthoredFromObjective: true,
          fallbackToSelfAuthoredOnRevoke: false,
          unitAggregation: 'all_correct',
          attemptAggregation: 'first_attempt',
          summaryBasis: 'objective_only',
          denominatorPolicy: opts?.denominatorPolicy ?? 'all_required_nodes',
        },
        timing: opts?.dueAt
          ? {
              mode: 'hard_deadline',
              fixedDeadlineAt: opts.dueAt,
              ...(opts.gracePeriodSeconds !== undefined ? { gracePeriodSeconds: opts.gracePeriodSeconds } : {}),
            }
          : { mode: 'none' },
      };
    },
  },
  {
    presetId: 'lesson_live_step',
    description: '课中逐题讲练：支持分步提示（SPI-1），允许提交前看提示，每题独立反馈。',
    lockedPolicyKeys: ['rollup'],
    startRunOverridableKeys: ['retry'],
    maxDisclosableAssetKeys: ['hint_1', 'hint_2', 'hint_3', 'answer', 'solution'],
    buildPolicies(opts) {
      return {
        retry: { maxAttempts: 3, lockOn: ['correct'], allowAmendOnIncomplete: true, maxAmendmentsPerAttempt: 2, allowPostRevealPractice: true },
        reveal: { allowWhen: 'after_wrong', allowHintBeforeSubmit: true, allowedScaffolds: ['hint'] },
        feedback: {
          mode: 'progressive',
          onWrongOrIncomplete: { verdictFields: ['outcome', 'diagnostic_tags'], assetKeys: [] },
          onCorrectOrRevealed: { verdictFields: ['outcome', 'score'], assetKeys: ['answer', 'solution'] },
          progressiveHintAssetKeys: opts?.progressiveHintAssetKeys ?? ['hint_1', 'hint_2', 'hint_3'],
          allowPerNodeBreakdown: true,
        },
        rollup: {
          lanePrecedence: ['manual', 'ta', 'auto', 'self'],
          objectiveLanes: ['manual', 'ta', 'auto'],
          excludeSelfAuthoredFromObjective: true,
          fallbackToSelfAuthoredOnRevoke: false,
          unitAggregation: 'all_correct',
          attemptAggregation: 'latest_attempt',
          summaryBasis: 'objective_only',
          denominatorPolicy: opts?.denominatorPolicy ?? 'evaluated_only',
        },
        timing: { mode: 'none' },
      };
    },
  },
  {
    presetId: 'wrong_book_drill',
    description: '错题重练：允许重复作答、要求全部必做题正确结算、记录客观与自评双轨迹。',
    lockedPolicyKeys: [],
    startRunOverridableKeys: ['retry'],
    maxDisclosableAssetKeys: ['hint_1', 'hint_2', 'answer', 'solution'],
    buildPolicies(opts) {
      return {
        retry: { maxAttempts: 10, lockOn: ['correct'], allowAmendOnIncomplete: true, maxAmendmentsPerAttempt: 5, allowPostRevealPractice: true },
        reveal: { allowWhen: 'after_wrong', allowHintBeforeSubmit: true, allowedScaffolds: ['hint'] },
        feedback: {
          mode: 'progressive',
          onWrongOrIncomplete: { verdictFields: ['outcome', 'diagnostic_tags'], assetKeys: [] },
          onCorrectOrRevealed: { verdictFields: ['outcome', 'score'], assetKeys: ['answer', 'solution'] },
          progressiveHintAssetKeys: opts?.progressiveHintAssetKeys ?? ['hint_1', 'hint_2'],
          allowPerNodeBreakdown: true,
        },
        rollup: {
          lanePrecedence: ['manual', 'ta', 'auto', 'self'],
          objectiveLanes: ['manual', 'ta', 'auto'],
          excludeSelfAuthoredFromObjective: true,
          fallbackToSelfAuthoredOnRevoke: false,
          unitAggregation: 'all_correct',
          attemptAggregation: 'latest_attempt',
          summaryBasis: 'objective_only',
          denominatorPolicy: opts?.denominatorPolicy ?? 'all_required_nodes',
        },
        timing: { mode: 'none' },
      };
    },
  },
];

export class SpecPresetRegistry {
  private readonly presets = new Map<string, SpecPreset>();

  constructor(initial: readonly SpecPreset[] = BUILTIN_PRESETS) {
    for (const p of initial) {
      this.presets.set(p.presetId, p);
    }
  }

  register(preset: SpecPreset): void {
    this.presets.set(preset.presetId, preset);
  }

  get(presetId: string): Result<SpecPreset> {
    const p = this.presets.get(presetId);
    if (!p) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `Unknown SpecPreset "${presetId}".`, retryable: false },
      };
    }
    return { ok: true, value: p };
  }

  list(): readonly SpecPreset[] {
    return Array.from(this.presets.values());
  }
}
