import {
  type RubricFinalRequest,
  rubricReviewSchema,
  type RubricReview,
  type RubricSelfRequest,
} from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";

export function createRubricClient(http: HttpRuntime) {
  const { api } = http;
  function saveRubricSelfApi(
    attemptId: string,
    questionId: string,
    request: RubricSelfRequest,
  ): Promise<RubricReview> {
    return api.request(
      rubricReviewSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(questionId)}/rubric/self`,
      { method: "PUT", json: request },
    );
  }
  function saveRubricFinalApi(
    attemptId: string,
    questionId: string,
    request: RubricFinalRequest,
  ): Promise<RubricReview> {
    return api.request(
      rubricReviewSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(questionId)}/rubric/final`,
      { method: "PUT", json: request },
    );
  }
  return { saveRubricSelfApi, saveRubricFinalApi };
}
