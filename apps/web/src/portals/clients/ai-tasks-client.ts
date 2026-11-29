import {
  type AiAttemptReviewAction,
  aiAttemptReviewCreateDataSchema,
  type AiAttemptReviewCreateData,
  type AiAttemptReviewCreateRequest,
  aiAttemptReviewListDataSchema,
  type AiAttemptReviewListData,
  aiAttemptReviewPreviewDataSchema,
  type AiAttemptReviewPreviewData,
  aiAttemptReviewTaskPublicSchema,
  type AiAttemptReviewTaskPublic,
  aiBatchCreateDataSchema,
  type AiBatchCreateData,
  type AiBatchReviewCreateRequest,
  aiConnectionModelsDataSchema,
  type AiConnectionModelsData,
  type AiConnectionModelsRequest,
  aiConnectionProbeDataSchema,
  type AiConnectionProbeData,
  type AiConnectionProbeRequest,
  aiShareAccessStatusDataSchema,
  type AiShareAccessStatusData,
  aiStatusDataSchema,
  type AiStatusData,
  type AiTaskCreateRequest,
  aiTaskDetailDataSchema,
  type AiTaskDetailData,
  aiTaskListDataSchema,
  type AiTaskListData,
  type AiTaskListQuery,
  aiTaskPublicSchema,
  type AiTaskPublic,
} from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createAiTasksClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchStudentAiConnectionModelsApi(
    request: AiConnectionModelsRequest,
  ): Promise<AiConnectionModelsData> {
    return api.request(
      aiConnectionModelsDataSchema,
      "/api/student/ai/connections/models",
      { method: "POST", json: request },
    );
  }
  function fetchStudentAiShareAccessStatusApi(
    taskId: string,
  ): Promise<AiShareAccessStatusData> {
    return api.request(
      aiShareAccessStatusDataSchema,
      `/api/student/ai/tasks/${encodeURIComponent(taskId)}/share/status`,
    );
  }
  function probeStudentAiConnectionApi(
    request: AiConnectionProbeRequest,
  ): Promise<AiConnectionProbeData> {
    return api.request(
      aiConnectionProbeDataSchema,
      "/api/student/ai/connections/probe",
      { method: "POST", json: request },
    );
  }
  function fetchStudentAiStatusApi(
    attemptId: string,
    questionId: string,
  ): Promise<AiStatusData> {
    return api.request(aiStatusDataSchema, "/api/student/ai/status", {
      query: { attemptId, questionId },
    });
  }
  function createStudentAiTaskApi(
    request: AiTaskCreateRequest,
  ): Promise<AiTaskPublic> {
    return api.request(aiTaskPublicSchema, "/api/student/ai/tasks", {
      method: "POST",
      json: request,
    });
  }
  function fetchStudentAiAttemptReviewPreviewApi(
    attemptId: string,
  ): Promise<AiAttemptReviewPreviewData> {
    return api.request(
      aiAttemptReviewPreviewDataSchema,
      "/api/student/ai/attempt-reviews/preview",
      { query: { attemptId } },
    );
  }
  function listStudentAiAttemptReviewsApi(
    attemptId: string,
  ): Promise<AiAttemptReviewListData> {
    return api.request(
      aiAttemptReviewListDataSchema,
      "/api/student/ai/attempt-reviews",
      { query: { attemptId, limit: 50 } },
    );
  }
  function createStudentAiAttemptReviewApi(
    request: AiAttemptReviewCreateRequest,
  ): Promise<AiAttemptReviewCreateData> {
    return api.request(
      aiAttemptReviewCreateDataSchema,
      "/api/student/ai/attempt-reviews",
      { method: "POST", json: request },
    );
  }
  function postStudentAiAttemptReviewActionApi(
    taskId: string,
    action: AiAttemptReviewAction,
  ): Promise<AiAttemptReviewTaskPublic> {
    return api.request(
      aiAttemptReviewTaskPublicSchema,
      `/api/student/ai/attempt-reviews/${encodeURIComponent(taskId)}/actions`,
      { method: "POST", json: { action } },
    );
  }
  function createStudentAiBatchReviewApi(
    request: AiBatchReviewCreateRequest,
  ): Promise<AiBatchCreateData> {
    return api.request(
      aiBatchCreateDataSchema,
      "/api/student/ai/batch-review",
      { method: "POST", json: request },
    );
  }
  function listStudentAiTasksApi(
    query: Pick<AiTaskListQuery, "attemptId" | "questionId">,
  ): Promise<AiTaskListData> {
    return api.request(aiTaskListDataSchema, "/api/student/ai/tasks", {
      query: {
        attemptId: query.attemptId,
        questionId: query.questionId,
      },
    });
  }
  function fetchStudentAiTaskApi(taskId: string): Promise<AiTaskDetailData> {
    return api.request(
      aiTaskDetailDataSchema,
      `/api/student/ai/tasks/${encodeURIComponent(taskId)}`,
    );
  }
  function openStudentAiReplyApi(taskId: string): Promise<AiTaskPublic> {
    return api.request(
      aiTaskPublicSchema,
      `/api/student/ai/tasks/${encodeURIComponent(taskId)}/opened`,
      { method: "POST" },
    );
  }
  return {
    fetchStudentAiConnectionModelsApi,
    fetchStudentAiShareAccessStatusApi,
    probeStudentAiConnectionApi,
    fetchStudentAiStatusApi,
    createStudentAiTaskApi,
    fetchStudentAiAttemptReviewPreviewApi,
    listStudentAiAttemptReviewsApi,
    createStudentAiAttemptReviewApi,
    postStudentAiAttemptReviewActionApi,
    createStudentAiBatchReviewApi,
    listStudentAiTasksApi,
    fetchStudentAiTaskApi,
    openStudentAiReplyApi,
  };
}
