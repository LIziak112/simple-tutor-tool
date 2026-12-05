import {
  lessonLandingDataSchema,
  type LessonLandingData,
} from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createLessonClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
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
  return {
    fetchLessonLandingApi,
  };
}
