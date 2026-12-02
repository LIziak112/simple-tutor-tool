import {
  aiConnectionCreateDataSchema,
  type AiConnectionCreateData,
  type AiConnectionCreateRequest,
  aiConnectionDeleteDataSchema,
  type AiConnectionDeleteData,
  aiConnectionListDataSchema,
  type AiConnectionListData,
  aiConnectionPatchDataSchema,
  type AiConnectionPatchData,
  type AiConnectionPatchRequest,
  aiConnectionTestDataSchema,
  type AiConnectionTestData,
} from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createAiConnectionsClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchStudentAiConnectionsApi(): Promise<AiConnectionListData> {
    return api.request(
      aiConnectionListDataSchema,
      "/api/student/ai/connections",
    );
  }
  function createStudentAiConnectionApi(
    request: AiConnectionCreateRequest,
  ): Promise<AiConnectionCreateData> {
    return api.request(
      aiConnectionCreateDataSchema,
      "/api/student/ai/connections",
      { method: "POST", json: request },
    );
  }
  function patchStudentAiConnectionApi(
    connectionId: string,
    request: AiConnectionPatchRequest,
  ): Promise<AiConnectionPatchData> {
    return api.request(
      aiConnectionPatchDataSchema,
      `/api/student/ai/connections/${encodeURIComponent(connectionId)}`,
      { method: "PATCH", json: request },
    );
  }
  function deleteStudentAiConnectionApi(
    connectionId: string,
  ): Promise<AiConnectionDeleteData> {
    return api.request(
      aiConnectionDeleteDataSchema,
      `/api/student/ai/connections/${encodeURIComponent(connectionId)}`,
      { method: "DELETE" },
    );
  }
  function testStudentAiConnectionApi(
    connectionId: string,
  ): Promise<AiConnectionTestData> {
    return api.request(
      aiConnectionTestDataSchema,
      `/api/student/ai/connections/${encodeURIComponent(connectionId)}/test`,
      { method: "POST" },
    );
  }
  return {
    fetchStudentAiConnectionsApi,
    createStudentAiConnectionApi,
    patchStudentAiConnectionApi,
    deleteStudentAiConnectionApi,
    testStudentAiConnectionApi,
  };
}
