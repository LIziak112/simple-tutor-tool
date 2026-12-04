import {
  type AttemptEvent,
  type LearningContext,
  type LearningContextRequest,
  learningContextSchema,
  learningEventBatchDataSchema,
  type LearningEventBatchData,
  type LectureEvent,
  type LessonRestartRequest,
  type LessonStartData,
  lessonStartDataSchema,
  reportDetailSchema,
  type ReportDetail,
  reportListDataSchema,
  type ReportListData,
} from "@tutor/contract";
import { parseUploadResponse } from "@/lib/api-response";
import { withRequestDeadline } from "@/lib/request-deadline";
import { SNAPSHOT_PROOF_CLIENT } from "./attempt-write-activation";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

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

export function createLearningSourceClient(http: HttpRuntime) {
  const deviceFetch = http.fetch;
  async function resolveLearningContext(
    reference: LearningContextRequest,
    signal?: AbortSignal,
  ): Promise<LearningContext> {
    const response = await deviceFetch(
      "/api/student/learning-context/resolve",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reference),
        ...(signal ? { signal } : {}),
      },
    );
    return parseUploadResponse(
      response.status,
      await response.text(),
      learningContextSchema,
      "来源信息读取失败",
    );
  }
  return { resolveLearningContext };
}

export function createReportsClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchStudentReports(studentId: string): Promise<ReportListData> {
    return api.request(
      reportListDataSchema,
      `/api/teacher/students/${encodeURIComponent(studentId)}/reports`,
    );
  }
  function fetchReportDetail(reportId: string): Promise<ReportDetail> {
    return api.request(
      reportDetailSchema,
      `/api/teacher/reports/${encodeURIComponent(reportId)}`,
    );
  }
  return { fetchStudentReports, fetchReportDetail };
}

export function createLearnerReportsClient(http: HttpRuntime) {
  return {
    fetchMyReports: () =>
      http.api.request(reportListDataSchema, "/api/student/reports", {
        cache: "no-store",
      }),
    fetchMyReport: (reportId: string) =>
      http.api.request(
        reportDetailSchema,
        `/api/student/reports/${encodeURIComponent(reportId)}`,
        { cache: "no-store" },
      ),
  };
}
