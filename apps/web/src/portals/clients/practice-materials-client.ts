import {
  type AttemptContextData,
  attemptContextDataSchema,
} from "@tutor/contract";
import { withRequestDeadline } from "@/lib/request-deadline";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createPracticeMaterialsClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function readMaterialWithDeadline<T>(
    read: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return withRequestDeadline(read, "材料读取", signal);
  }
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
    readMaterialWithDeadline,
  };
}
