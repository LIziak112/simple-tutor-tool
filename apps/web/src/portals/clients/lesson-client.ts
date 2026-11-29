import {
  lessonLandingDataSchema,
  type LessonLandingData,
  lessonQuestionSubmitDataSchema,
  type LessonQuestionSubmitData,
  type LessonQuestionSubmitRequest,
  lessonStartDataSchema,
  type LessonStartData,
  practiceQuestionFeedbackDataSchema,
  type PracticeQuestionFeedbackData,
  practiceQuestionSubmitDataSchema,
  type PracticeQuestionSubmitData,
  type PracticeQuestionSubmitRequest,
  selfReviewDataSchema,
  type SelfReviewData,
  type SelfReviewRequest,
} from "@tutor/contract";
import {
  assertDraftEpoch,
  protectOpenedDraft,
} from "@/features/persistence/attempt-local-session";
import { getDraftSessionEpoch } from "@/features/persistence/draft-store";
import { SNAPSHOT_PROOF_CLIENT } from "./attempt-write-activation";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createLessonClient(
  http: HttpRuntime,
  deps: () => ClientServices,
) {
  const { api } = http;
  function fetchLessonLandingApi(
    lectureId: string,
    courseId?: string | undefined,
  ): Promise<LessonLandingData> {
    return api.request(
      lessonLandingDataSchema,
      `/api/student/lectures/${encodeURIComponent(lectureId)}/lesson/landing`,
      { query: { courseId } },
    );
  }
  async function startLessonAttemptApi(
    lectureId: string,
    courseId?: string | undefined,
  ): Promise<LessonStartData> {
    const epoch = getDraftSessionEpoch();
    const clients = deps();
    const opened = await clients.fetchOpenedAttemptApi({
      sourceType: "lesson",
      lectureId,
      ...(courseId ? { courseId } : {}),
    });
    assertDraftEpoch(epoch);
    await protectOpenedDraft(
      opened.attempt,
      clients.activateAttemptApi,
      clients.fetchAttemptApi,
    );
    assertDraftEpoch(epoch);
    return api.request(
      lessonStartDataSchema,
      `/api/student/lectures/${encodeURIComponent(lectureId)}/lesson/start`,
      {
        method: "POST",
        query: { courseId },
        headers: SNAPSHOT_PROOF_CLIENT.headers,
      },
    );
  }
  function submitLessonQuestionApi(
    attemptId: string,
    questionId: string,
    request: LessonQuestionSubmitRequest,
  ): Promise<LessonQuestionSubmitData> {
    return api.request(
      lessonQuestionSubmitDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(questionId)}/submit`,
      { method: "POST", json: request },
    );
  }
  function submitPracticeQuestionApi(
    attemptId: string,
    questionId: string,
    request: PracticeQuestionSubmitRequest,
  ): Promise<PracticeQuestionSubmitData> {
    return api.request(
      practiceQuestionSubmitDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(questionId)}/submit`,
      { method: "POST", json: request },
    );
  }
  function fetchPracticeQuestionFeedbackApi(
    attemptId: string,
    questionId: string,
  ): Promise<PracticeQuestionFeedbackData> {
    return api.request(
      practiceQuestionFeedbackDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(questionId)}/feedback`,
    );
  }
  function saveSelfReviewApi(
    attemptId: string,
    questionId: string,
    request: SelfReviewRequest,
  ): Promise<SelfReviewData> {
    return api.request(
      selfReviewDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(questionId)}/self-review`,
      { method: "POST", json: request },
    );
  }
  return {
    fetchLessonLandingApi,
    startLessonAttemptApi,
    submitLessonQuestionApi,
    submitPracticeQuestionApi,
    fetchPracticeQuestionFeedbackApi,
    saveSelfReviewApi,
  };
}
