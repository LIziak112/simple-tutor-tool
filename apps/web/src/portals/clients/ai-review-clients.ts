import {
  aiAttemptReviewDetailDataSchema,
  type AiAttemptReviewDetailData,
  aiAttemptReviewListDataSchema,
  type AiAttemptReviewListData,
  type ReviewV2Create,
  reviewV2DetailSchema,
  reviewV2PreviewSchema,
  reviewV2RunPublicSchema,
} from "@tutor/contract";
import { z } from "zod";
import { callApiData } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";

const reviewRunListDataSchema = z.object({
  runs: z.array(reviewV2RunPublicSchema),
});
const reviewRunDataSchema = z.object({ run: reviewV2RunPublicSchema });
const reviewRunCancelledDataSchema = z.object({ cancelled: z.literal(true) });

export function createReviewQueueClient(http: HttpRuntime) {
  const { fetch } = http;
  function listStudentAiAttemptReviewQueueApi(
    archived: "exclude" | "only",
    attemptId?: string,
  ): Promise<AiAttemptReviewListData> {
    const params = new URLSearchParams({ archived, limit: "50" });
    if (attemptId !== undefined) {
      params.set("attemptId", attemptId);
      params.set("includeOrigins", "1");
    }
    return callApiData(aiAttemptReviewListDataSchema, () =>
      fetch(`/api/student/ai/attempt-reviews?${params}`),
    );
  }
  function fetchStudentAiAttemptReviewDetailApi(
    taskId: string,
    signal: AbortSignal,
  ): Promise<AiAttemptReviewDetailData> {
    return callApiData(aiAttemptReviewDetailDataSchema, () =>
      fetch(`/api/student/ai/attempt-reviews/${encodeURIComponent(taskId)}`, {
        cache: "no-store",
        signal,
      }),
    );
  }
  return {
    listStudentAiAttemptReviewQueueApi,
    fetchStudentAiAttemptReviewDetailApi,
  };
}

export function createReviewV2Client(http: HttpRuntime) {
  const { fetch } = http;
  const path = (attemptId: string) =>
    `/api/student/ai/review-v2/attempts/${encodeURIComponent(attemptId)}`;
  async function listReviewRuns(attemptId: string, signal: AbortSignal) {
    return (
      await callApiData(reviewRunListDataSchema, () =>
        fetch(path(attemptId), { cache: "no-store", signal }),
      )
    ).runs;
  }
  async function previewReviewRun(
    attemptId: string,
    input: ReviewV2Create,
    signal: AbortSignal,
  ) {
    return callApiData(reviewV2PreviewSchema, () =>
      fetch(`${path(attemptId)}/preview`, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
    );
  }
  async function createReviewRun(
    attemptId: string,
    input: ReviewV2Create,
    signal: AbortSignal,
  ) {
    return (
      await callApiData(reviewRunDataSchema, () =>
        fetch(path(attemptId), {
          method: "POST",
          signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        }),
      )
    ).run;
  }
  async function readReviewRun(runId: string, signal: AbortSignal) {
    return callApiData(reviewV2DetailSchema, () =>
      fetch(`/api/student/ai/review-v2/runs/${encodeURIComponent(runId)}`, {
        cache: "no-store",
        signal,
      }),
    );
  }
  async function cancelReviewRun(runId: string, signal: AbortSignal) {
    return callApiData(reviewRunCancelledDataSchema, () =>
      fetch(
        `/api/student/ai/review-v2/runs/${encodeURIComponent(runId)}/cancel`,
        {
          method: "POST",
          signal,
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      ),
    );
  }
  return {
    listReviewRuns,
    previewReviewRun,
    createReviewRun,
    readReviewRun,
    cancelReviewRun,
  };
}
