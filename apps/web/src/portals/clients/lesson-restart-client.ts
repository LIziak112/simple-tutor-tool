import {
  type LessonRestartRequest,
  type LessonStartData,
  lessonStartDataSchema,
} from "@tutor/contract";
import { SNAPSHOT_PROOF_CLIENT } from "./attempt-write-activation";
import type { HttpRuntime } from "./http-runtime";

export function createLessonRestartClient(http: HttpRuntime) {
  const { api } = http;
  function restartLessonAttemptApi(
    lectureId: string,
    request?: LessonRestartRequest,
  ): Promise<LessonStartData> {
    return api.request(
      lessonStartDataSchema,
      `/api/student/lectures/${encodeURIComponent(lectureId)}/lesson/restart`,
      {
        method: "POST",
        ...(request !== undefined ? { json: request } : {}),
        headers: SNAPSHOT_PROOF_CLIENT.headers,
      },
    );
  }
  return { restartLessonAttemptApi };
}
