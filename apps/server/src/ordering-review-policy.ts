import type Database from 'better-sqlite3';
import type { RunAnchor } from '@learning-kernel/core';
import {
  teacherPracticeFeedbackSettingsSchema,
  type PracticeFeedbackMode,
  type QuestionPublic,
  type TeacherPracticeFeedbackPolicy,
} from '@tutor/contract';
import { z } from 'zod';
import { getKvPref } from './host-stagec-kv.js';

const UNSET_PRACTICE_UPDATED_AT = '1970-01-01T00:00:00.000Z';
const practiceFallback = {
  practiceFeedbackPolicy: null,
  studentSelfReviewEnabled: false,
} as const;
const hostPolicy = z.object({ orderingSelfReviewEnabled: z.boolean() });

export function readPracticeFeedbackSettings(db: Database.Database, namespaceId: string) {
  try {
    const raw = getKvPref<unknown>(db, namespaceId, '__ns__', 'practice_feedback', practiceFallback);
    const settings = teacherPracticeFeedbackSettingsSchema.safeParse(raw).data ?? practiceFallback;
    const row = z
      .object({ updated_at: z.iso.datetime() })
      .optional()
      .parse(
        db
          .prepare(`SELECT updated_at FROM host_kv_prefs WHERE namespace_id=? AND scope_id='__ns__' AND pref_key='practice_feedback'`)
          .get(namespaceId),
      );
    return {
      practiceFeedbackPolicy: settings.practiceFeedbackPolicy,
      studentSelfReviewEnabled: settings.studentSelfReviewEnabled,
      updatedAt: row?.updated_at ?? UNSET_PRACTICE_UPDATED_AT,
    };
  } catch {
    return { ...practiceFallback, updatedAt: UNSET_PRACTICE_UPDATED_AT };
  }
}

export function resolvePracticeFeedbackMode(input: {
  readonly policy: TeacherPracticeFeedbackPolicy | null;
  readonly studentFeedbackMode?: PracticeFeedbackMode | undefined;
  readonly fallbackMode: PracticeFeedbackMode;
}): { readonly feedbackMode: PracticeFeedbackMode; readonly allowPerQuestionFeedback: boolean } {
  if (input.policy === 'after_attempt') {
    return { feedbackMode: 'after_attempt', allowPerQuestionFeedback: false };
  }
  return {
    feedbackMode: input.studentFeedbackMode ?? input.fallbackMode,
    allowPerQuestionFeedback: true,
  };
}

export function orderingReviewLocator(db: Database.Database, namespaceId: string) {
  return {
    orderingSelfReviewEnabled: readPracticeFeedbackSettings(db, namespaceId).studentSelfReviewEnabled,
  };
}

export function frozenOrderingReview(anchor: RunAnchor | undefined): boolean | undefined {
  if (!anchor) return undefined;
  const host = anchor.hostAnchor;
  // Direct client opens cannot supply a protected learning container type.
  if (!host || !['assignment', 'course', 'wrong'].includes(host.containerType)) return undefined;
  const result = hostPolicy.safeParse(host.locator);
  if (!result.success) return undefined;
  // Earlier native course rounds could freeze the preference even in a blind preset.
  if (host.containerType === 'course' && !anchor.frozenPolicies.feedback.onWrongOrIncomplete.assetKeys.includes('answer')) return false;
  return result.data.orderingSelfReviewEnabled;
}

/** Shared binding between ordering questions and the host's frozen self-review policy. */
export function isOrderingQuestion(question: QuestionPublic | null | undefined): question is QuestionPublic & { type: 'ordering' } {
  return question?.type === 'ordering';
}

export function effectiveOrderingQuestion(question: QuestionPublic, anchor: RunAnchor | undefined): QuestionPublic {
  if (!isOrderingQuestion(question) || anchor?.specId.startsWith('v2_frozen_')) return question;
  const enabled = frozenOrderingReview(anchor);
  if (enabled === undefined && question.gradingPolicy === undefined) return question;
  return {
    ...question,
    gradingPolicy: enabled && question.gradingPolicy === 'reference_self' ? 'reference_self' : 'manual_only',
  };
}
