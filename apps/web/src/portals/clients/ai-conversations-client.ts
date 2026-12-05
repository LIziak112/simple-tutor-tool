import {
  aiQueueSummaryDataSchema,
  type AiQueueSummaryData,
  aiTaskFollowupDataSchema,
  type AiTaskFollowupData,
  type AiTaskFollowupRequest,
  aiTaskListDataSchema,
  type AiTaskListData,
  type AiTaskListQuery,
  aiTaskPublicSchema,
  type AiTaskPublic,
} from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createAiConversationsClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function followupStudentAiTaskApi(
    taskId: string,
    request: AiTaskFollowupRequest,
  ): Promise<AiTaskFollowupData> {
    return api.request(
      aiTaskFollowupDataSchema,
      `/api/student/ai/tasks/${encodeURIComponent(taskId)}/followup`,
      { method: "POST", json: request },
    );
  }
  function fetchStudentAiQueueSummaryApi(): Promise<AiQueueSummaryData> {
    return api.request(
      aiQueueSummaryDataSchema,
      "/api/student/ai/queue-summary",
    );
  }
  function listStudentAiQueueApi(
    query: Pick<AiTaskListQuery, "archived" | "limit" | "cursor">,
  ): Promise<AiTaskListData> {
    return api.request(aiTaskListDataSchema, "/api/student/ai/tasks", {
      query: {
        archived: query.archived,
        limit: query.limit,
        cursor: query.cursor,
      },
    });
  }
  function studentAiTaskActionApi(
    taskId: string,
    action: "cancel" | "resume" | "retry" | "archive",
  ): Promise<AiTaskPublic> {
    return api.request(
      aiTaskPublicSchema,
      `/api/student/ai/tasks/${encodeURIComponent(taskId)}/${action}`,
      { method: "POST" },
    );
  }
  return {
    followupStudentAiTaskApi,
    fetchStudentAiQueueSummaryApi,
    listStudentAiQueueApi,
    studentAiTaskActionApi,
  };
}
