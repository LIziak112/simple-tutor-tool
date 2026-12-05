import {
  type AttemptStartData,
  attemptStartDataSchema,
  type PracticeWorkflowStartOptions,
  type WrongPracticeScope,
} from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createPracticeClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function startWrongPracticeApi(
    questionIds: string[],
    options?: PracticeWorkflowStartOptions,
    scope?: WrongPracticeScope,
    operationId?: string,
  ): Promise<AttemptStartData> {
    return api.request(attemptStartDataSchema, "/api/student/wrong-practice", {
      method: "POST",
      json: {
        questionIds,
        ...(options !== undefined ? { ...options } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(operationId !== undefined ? { operationId } : {}),
      },
    });
  }
  return {
    startWrongPracticeApi,
  };
}
