import { reportDetailSchema, reportListDataSchema } from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";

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
