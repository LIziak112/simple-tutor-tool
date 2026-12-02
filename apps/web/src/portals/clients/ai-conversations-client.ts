import {
  aiMaterialUploadReceiptDataSchema,
  type AiMaterialUploadReceiptData,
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
  aiTaskShareDataSchema,
  type AiTaskShareData,
  aiTaskShareRevokeDataSchema,
} from "@tutor/contract";
import { callApiData } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createAiConversationsClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api, fetch } = http;
  function createStudentAiShareTicketApi(
    taskId: string,
    request: { validHours?: number } = {},
  ): Promise<AiTaskShareData> {
    return api.request(
      aiTaskShareDataSchema,
      `/api/student/ai/tasks/${encodeURIComponent(taskId)}/share`,
      { method: "POST", json: request },
    );
  }
  function revokeStudentAiShareTicketsApi(
    taskId: string,
  ): Promise<{ revokedCount: number }> {
    return api.request(
      aiTaskShareRevokeDataSchema,
      `/api/student/ai/tasks/${encodeURIComponent(taskId)}/share`,
      { method: "DELETE" },
    );
  }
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
  function uploadStudentAiTaskMaterialsApi(
    taskId: string,
    pages: readonly {
      kind: "annotation" | "draft" | "formal_ink";
      pageIndex: number;
      pixelWidth: number;
      pixelHeight: number;
      png: Blob;
    }[],
  ): Promise<AiMaterialUploadReceiptData> {
    const form = new FormData();
    form.append(
      "manifest",
      JSON.stringify(
        pages.map((page) => ({
          kind: page.kind,
          pageIndex: page.pageIndex,
          pixelWidth: page.pixelWidth,
          pixelHeight: page.pixelHeight,
        })),
      ),
    );
    pages.forEach((page, index) => {
      form.append(`page-${index}`, page.png, `page-${index}.png`);
    });
    return callApiData(aiMaterialUploadReceiptDataSchema, () =>
      fetch(`/api/student/ai/tasks/${encodeURIComponent(taskId)}/materials`, {
        method: "POST",
        body: form,
      }),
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
    createStudentAiShareTicketApi,
    revokeStudentAiShareTicketsApi,
    followupStudentAiTaskApi,
    uploadStudentAiTaskMaterialsApi,
    fetchStudentAiQueueSummaryApi,
    listStudentAiQueueApi,
    studentAiTaskActionApi,
  };
}
