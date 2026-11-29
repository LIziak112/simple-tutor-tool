import {
  reportDetailSchema,
  type ReportDetail,
  reportListDataSchema,
  type ReportListData,
} from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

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
