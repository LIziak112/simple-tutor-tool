import {
  type LearningContext,
  type LearningContextRequest,
  learningContextSchema,
  reportDetailSchema,
  type ReportDetail,
  reportListDataSchema,
  type ReportListData,
} from "@tutor/contract";
import { parseUploadResponse } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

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
