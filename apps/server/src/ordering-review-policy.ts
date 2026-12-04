import type Database from 'better-sqlite3';
import type { RunAnchor } from '@learning-kernel/core';
import { teacherPracticeFeedbackSettingsSchema, type QuestionPublic } from '@tutor/contract';
import { z } from 'zod';
import { getKvPref } from './host-stagec-kv.js';

const hostPolicy = z.object({ orderingSelfReviewEnabled: z.boolean() });

export function orderingReviewLocator(db: Database.Database, namespaceId: string) {
  const settings = teacherPracticeFeedbackSettingsSchema.safeParse(
    getKvPref<unknown>(db, namespaceId, '__ns__', 'practice_feedback', null),
  );
  return { orderingSelfReviewEnabled: settings.success && settings.data.studentSelfReviewEnabled };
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
