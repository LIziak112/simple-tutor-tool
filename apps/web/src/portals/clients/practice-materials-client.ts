import {
  type AttemptContextData,
  attemptContextDataSchema,
} from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createPracticeMaterialsClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchAttemptContextApi(
    attemptId: string,
  ): Promise<AttemptContextData> {
    return api.request(
      attemptContextDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/context`,
    );
  }
  return {
    fetchAttemptContextApi,
  };
}
