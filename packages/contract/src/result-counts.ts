import { z } from "zod";

/** 本次冻结题目结果；未做仍进总数，待批与待自评独立保留。
 * 学生端只在整卷提交并按既有规则公布后下发，草稿/未公布为 null。
 * 旧响应允许缺省；客户端不得从兼容保留的百分比分数反推计数。
 */
export const attemptResultCountsSchema = z
  .object({
    correctCount: z.number().int().min(0),
    totalCount: z.number().int().min(0),
    pendingCount: z.number().int().min(0),
    pendingSelfReviewCount: z.number().int().min(0),
    wrongCount: z.number().int().min(0).optional(),
    unansweredCount: z.number().int().min(0).optional(),
  })
  .refine(
    (counts) =>
      counts.correctCount +
        (counts.wrongCount ?? 0) +
        counts.pendingCount +
        counts.pendingSelfReviewCount <=
        counts.totalCount &&
      (counts.unansweredCount ?? 0) <= counts.totalCount,
    "已确认与待判题数不能超过总题数",
  );

export type AttemptResultCounts = z.infer<typeof attemptResultCountsSchema>;

/** 仅公开作答进度，不携带判定或答案。 */
export const attemptAnswerProgressSchema = z
  .object({
    answeredCount: z.number().int().min(0),
    totalCount: z.number().int().min(0),
  })
  .refine(
    (value) => value.answeredCount <= value.totalCount,
    "已做题数不能超过总题数",
  );
export type AttemptAnswerProgress = z.infer<typeof attemptAnswerProgressSchema>;

export interface GradeableDirectDeliveryPayloadLike {
  readonly kind: "scalar" | "explicit_blank" | "artifact_ref";
  readonly value?: unknown;
}

export type GradeableDeliveryPayloadLike =
  | GradeableDirectDeliveryPayloadLike
  | {
      readonly kind: "reuse_delivery";
      readonly frozenPayload?: GradeableDirectDeliveryPayloadLike | undefined;
    };

export interface GradeableDeliveryEntryLike {
  readonly slotId: string;
  readonly payload: GradeableDeliveryPayloadLike;
}

export interface GradeableDeliveryFactLike {
  readonly factId: string;
  readonly entries: readonly GradeableDeliveryEntryLike[];
}

export interface ProjectedNodeViewDeliveryLike<
  TDelivery extends GradeableDeliveryFactLike = GradeableDeliveryFactLike,
> {
  readonly attempts?:
    | readonly {
        readonly deliveries: readonly TDelivery[];
      }[]
    | undefined;
  readonly feedback?:
    | {
        readonly unitVerdicts?:
          | readonly {
              readonly status: string;
              readonly target: {
                readonly scope: string;
                readonly deliveryId?: string | undefined;
              };
            }[]
          | undefined;
      }
    | undefined;
}

export function isNonBlankScalarDeliveryValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

export function isGradeableDeliveryPayload(
  payload: GradeableDeliveryPayloadLike | undefined,
): boolean {
  if (!payload || payload.kind === "explicit_blank") return false;
  if (payload.kind === "reuse_delivery") {
    return (
      payload.frozenPayload !== undefined &&
      isGradeableDeliveryPayload(payload.frozenPayload)
    );
  }
  if (payload.kind === "artifact_ref") return true;
  return isNonBlankScalarDeliveryValue(payload.value);
}

export function isGradeableDelivery(
  delivery: GradeableDeliveryFactLike | undefined,
): boolean {
  return (
    delivery !== undefined &&
    delivery.entries.length > 0 &&
    delivery.entries.some((entry) => isGradeableDeliveryPayload(entry.payload))
  );
}

export function selectEffectiveNodeDelivery<
  TDelivery extends GradeableDeliveryFactLike,
>(
  projected: ProjectedNodeViewDeliveryLike<TDelivery> | undefined,
): TDelivery | undefined {
  if (!projected) return undefined;
  const deliveries =
    projected.attempts?.flatMap((attempt) => attempt.deliveries) ?? [];
  const winningTarget = projected.feedback?.unitVerdicts?.find(
    (verdict) => verdict.status === "resolved",
  )?.target;
  return winningTarget?.scope === "slot" &&
    typeof winningTarget.deliveryId === "string"
    ? deliveries.find((delivery) => delivery.factId === winningTarget.deliveryId)
    : deliveries.at(-1);
}
