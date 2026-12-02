import {
  type MarkRequest,
  markResponseDataSchema,
  type MarkResponseData,
  pendingMarkListDataSchema,
  type PendingMarkListData,
  teacherAttemptDetailDataSchema,
  type TeacherAttemptDetailData,
  teacherAttemptListDataSchema,
  type TeacherAttemptListData,
  teacherAttemptReplayDataSchema,
  type TeacherAttemptReplayData,
} from "@tutor/contract";
import type {
  PendingMarkListParams,
  TeacherAttemptListParams,
  TeacherExportCsvParams,
} from "@/features/runtime/client-types";
import { throwShellError } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createTeacherRecordsClient(
  http: HttpRuntime,
  deps: () => ClientServices,
) {
  const { api, fetch } = http;
  function fetchTeacherAttemptsApi(
    params: TeacherAttemptListParams,
  ): Promise<TeacherAttemptListData> {
    return api.request(
      teacherAttemptListDataSchema,
      "/api/teacher/attempts",
      {
        query: {
          studentId: params.studentId,
          courseId: params.courseId,
          assignmentId: params.assignmentId,
          unitId: params.unitId,
          sourceType: params.sourceType,
          status: params.status,
          from: params.from,
          to: params.to,
          limit: params.limit,
          offset: params.offset,
        },
      },
    );
  }
  function fetchTeacherAttemptDetailApi(
    attemptId: string,
  ): Promise<TeacherAttemptDetailData> {
    return api.request(
      teacherAttemptDetailDataSchema,
      `/api/teacher/attempts/${encodeURIComponent(attemptId)}`,
    );
  }
  function fetchTeacherAttemptReplayApi(
    attemptId: string,
  ): Promise<TeacherAttemptReplayData> {
    return api.request(
      teacherAttemptReplayDataSchema,
      `/api/teacher/attempts/${encodeURIComponent(attemptId)}/replay`,
    );
  }
  function fetchPendingMarksApi(
    params: PendingMarkListParams,
  ): Promise<PendingMarkListData> {
    return api.request(
      pendingMarkListDataSchema,
      "/api/teacher/pending-marks",
      {
        query: {
          courseId: params.courseId,
          assignmentId: params.assignmentId,
          studentId: params.studentId,
        },
      },
    );
  }
  function markResponseApi(
    responseId: string,
    request: MarkRequest,
  ): Promise<MarkResponseData> {
    return api.request(
      markResponseDataSchema,
      `/api/teacher/responses/${encodeURIComponent(responseId)}/mark`,
      { method: "POST", json: request },
    );
  }
  async function downloadTeacherExportCsv(
    params: TeacherExportCsvParams,
  ): Promise<void> {
    const query = new URLSearchParams();
    if (params.studentId !== undefined)
      query.set("studentId", params.studentId);
    if (params.courseId !== undefined) query.set("courseId", params.courseId);
    if (params.assignmentId !== undefined) {
      query.set("assignmentId", params.assignmentId);
    }
    if (params.sourceType !== undefined) {
      query.set("sourceType", params.sourceType);
    }
    if (params.from !== undefined) query.set("from", params.from);
    if (params.to !== undefined) query.set("to", params.to);
    const qs = query.toString();
    let res: Response;
    try {
      res = await fetch(`/api/teacher/export/csv${qs ? `?${qs}` : ""}`);
    } catch {
      throw new Error(
        "连不上服务器，请确认后端已启动（pnpm --filter server dev）后重试",
      );
    }
    if (!res.ok) await throwShellError(res);
    const filename = deps().filenameFromDisposition(res, "tutor-export.csv");
    deps().saveBlobAs(await res.blob(), filename);
  }
  return {
    fetchTeacherAttemptsApi,
    fetchTeacherAttemptDetailApi,
    fetchTeacherAttemptReplayApi,
    fetchPendingMarksApi,
    markResponseApi,
    downloadTeacherExportCsv,
  };
}
