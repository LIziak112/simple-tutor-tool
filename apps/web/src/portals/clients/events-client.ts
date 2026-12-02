import {
  type AttemptEvent,
  learningEventBatchDataSchema,
  type LearningEventBatchData,
  type LectureEvent,
} from "@tutor/contract";
import { withRequestDeadline } from "@/lib/request-deadline";
import type { HttpRuntime } from "./http-runtime";

export function createEventsClient(http: HttpRuntime) {
  const { api } = http;
  function postAttemptEventsApi(
    attemptId: string,
    events: readonly AttemptEvent[],
    viewId?: string,
  ): Promise<LearningEventBatchData> {
    return withRequestDeadline(
      (signal) =>
        api.request(
          learningEventBatchDataSchema,
          `/api/student/attempts/${encodeURIComponent(attemptId)}/events`,
          {
            method: "POST",
            json: { events: [...events], ...(viewId ? { viewId } : {}) },
            signal,
          },
        ),
      "上报作答过程",
    );
  }
  function postLectureEventsApi(
    events: readonly LectureEvent[],
  ): Promise<LearningEventBatchData> {
    return withRequestDeadline(
      (signal) =>
        api.request(learningEventBatchDataSchema, "/api/student/events", {
          method: "POST",
          json: { events: [...events] },
          signal,
        }),
      "上报阅读过程",
    );
  }
  return { postAttemptEventsApi, postLectureEventsApi };
}
