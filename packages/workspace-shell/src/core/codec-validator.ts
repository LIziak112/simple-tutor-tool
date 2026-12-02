import type { HostApprovedCodecId } from './brands.js';

export interface CodecBudget {
  readonly maxBytes: number;
  readonly maxNodes: number;
}

export const DEFAULT_CODEC_BUDGET: CodecBudget = {
  maxBytes: 256 * 1024, // 256 KiB
  maxNodes: 20_000,
};

export type CodecValidationResult =
  | { readonly ok: true; readonly estimatedBytes: number; readonly visitedNodes: number }
  | { readonly ok: false; readonly reason: 'SIZE_BUDGET_EXCEEDED' | 'NODE_BUDGET_EXCEEDED' | 'MALFORMED_DRAFT' };

/**
 * W-14: Bounded pre-submission format validation using HostApprovedCodecId.
 * Strictly zero dependency on hidden answers; rejects oversized or deeply malformed drafts within bounded work.
 */
export function validateDraftWithApprovedCodec(
  codecId: HostApprovedCodecId,
  draft: unknown,
  budget: CodecBudget = DEFAULT_CODEC_BUDGET
): CodecValidationResult {
  let visitedNodes = 0;
  let estimatedBytes = 0;

  const walk = (val: unknown, depth: number): 'ok' | 'SIZE_BUDGET_EXCEEDED' | 'NODE_BUDGET_EXCEEDED' => {
    if (depth > 32) return 'NODE_BUDGET_EXCEEDED';
    visitedNodes += 1;
    if (visitedNodes > budget.maxNodes) return 'NODE_BUDGET_EXCEEDED';

    if (typeof val === 'string') {
      estimatedBytes += val.length * 2;
      return estimatedBytes > budget.maxBytes ? 'SIZE_BUDGET_EXCEEDED' : 'ok';
    }
    if (typeof val === 'number' || typeof val === 'boolean' || val === null || val === undefined) {
      estimatedBytes += 8;
      return estimatedBytes > budget.maxBytes ? 'SIZE_BUDGET_EXCEEDED' : 'ok';
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        const res = walk(item, depth + 1);
        if (res !== 'ok') return res;
      }
      return 'ok';
    }
    if (typeof val === 'object') {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        estimatedBytes += k.length * 2;
        if (estimatedBytes > budget.maxBytes) return 'SIZE_BUDGET_EXCEEDED';
        const res = walk(v, depth + 1);
        if (res !== 'ok') return res;
      }
      return 'ok';
    }
    return 'ok';
  };

  const budgetCheck = walk(draft, 0);
  if (budgetCheck !== 'ok') {
    return { ok: false, reason: budgetCheck };
  }

  switch (codecId) {
    case 'codec.scalar_text.v1':
      if (typeof draft !== 'string' && typeof draft !== 'number' && typeof draft !== 'boolean') {
        return { ok: false, reason: 'MALFORMED_DRAFT' };
      }
      return { ok: true, estimatedBytes, visitedNodes };
    case 'codec.ink_strokes.v1':
    case 'codec.scratchpad_local.v1': {
      const obj = draft as { readonly strokes?: unknown } | null;
      if (!obj || typeof obj !== 'object' || !Array.isArray(obj.strokes)) {
        return { ok: false, reason: 'MALFORMED_DRAFT' };
      }
      return { ok: true, estimatedBytes, visitedNodes };
    }
    case 'codec.annotation_marks.v1': {
      const obj = draft as { readonly anchorTargetId?: unknown; readonly marks?: unknown } | null;
      if (!obj || typeof obj !== 'object' || typeof obj.anchorTargetId !== 'string' || !Array.isArray(obj.marks)) {
        return { ok: false, reason: 'MALFORMED_DRAFT' };
      }
      return { ok: true, estimatedBytes, visitedNodes };
    }
  }
}
