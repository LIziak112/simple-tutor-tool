import type { AiAttemptReviewStatus } from "@tutor/contract";
import type { PortalRoutes } from "@/features/runtime/portal-runtime";

export const ATTEMPT_REVIEW_PARAM = "aiReview";
export const ATTEMPT_REVIEW_PANEL_TARGET = "panel";
export const attemptReviewQueueKey = ["student", "ai", "attempt-review-queue"] as const;
export const attemptReviewListKey = (attemptId: string) =>
  ["student", "ai", "attempt-reviews", attemptId] as const;
export const attemptReviewPreviewKey = (attemptId: string) =>
  ["student", "ai", "attempt-review-preview", attemptId] as const;

export const ATTEMPT_REVIEW_STATUS_LABEL: Record<AiAttemptReviewStatus, string> = {
  created: "等待领取",
  claimed: "处理中",
  replied: "报告已出",
  paused: "已暂停",
  failed: "生成失败",
  cancelled: "已取消",
};

export function attemptReviewHref(
  routes: PortalRoutes,
  attemptId: string,
  target: string,
  from?: string,
): string {
  const params = new URLSearchParams({ [ATTEMPT_REVIEW_PARAM]: target });
  if (from !== undefined) params.set("aiFrom", from);
  return routes.learning(`attempts/${encodeURIComponent(attemptId)}?${params}`);
}
