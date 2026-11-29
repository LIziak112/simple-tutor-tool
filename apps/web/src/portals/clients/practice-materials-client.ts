import {
  type AttemptContextData,
  attemptContextDataSchema,
  type AttemptMaterialRevisions,
  attemptMaterialRevisionsSchema,
  type AttemptWriteProof,
  type HintOpenData,
  hintOpenDataSchema,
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
  function fetchAttemptMaterialRevisionsApi(
    attemptId: string,
  ): Promise<AttemptMaterialRevisions> {
    return readMaterialWithDeadline((signal) =>
      api.request(
        attemptMaterialRevisionsSchema,
        `/api/student/attempts/${encodeURIComponent(attemptId)}/materials`,
        { signal },
      ),
    );
  }
  function fetchAttemptContextApi(
    attemptId: string,
  ): Promise<AttemptContextData> {
    return api.request(
      attemptContextDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/context`,
    );
  }
  function openAttemptHintApi(
    attemptId: string,
    questionId: string,
    index: number,
    proof?: AttemptWriteProof,
  ): Promise<HintOpenData> {
    return api.request(
      hintOpenDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/hints`,
      { method: "POST", json: { questionId, index, ...proof } },
    );
  }
  return {
    fetchAttemptMaterialRevisionsApi,
    fetchAttemptContextApi,
    openAttemptHintApi,
    readMaterialWithDeadline,
  };
}
